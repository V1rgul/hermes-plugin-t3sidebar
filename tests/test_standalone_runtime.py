from contextlib import contextmanager, closing
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
from threading import RLock
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient
from gateway.session_contract import SessionActor
from hermes_constants import get_hermes_home, set_hermes_home_override, reset_hermes_home_override
from persistence.conversation.sessions import INTERNAL_LISTING_SOURCES
import hermes_cli.web_server_sessions as native_sessions
# Importing the native server loads the user's ~/.hermes/.env into os.environ; drop it so credentials never reach tests or the fixtures they spawn.
_environment = dict(os.environ)
import tui_gateway.server as native_server  # noqa: E402
os.environ.clear()
os.environ.update(_environment)
import tui_gateway.server_requests as server_requests  # noqa: E402
import tui_gateway.ws_legacy_fallback as legacy  # noqa: E402
import gateway.session_ancillary as ancillary
from agent.subagents import registry as subagent_registry
from terminal_backends.process_registry import ProcessSession, process_registry

from test_backend import backend
from native_fixture import NativeWriter, native_fixture

NativeStore = backend.native_store.NativeStore

NATIVE_PROFILE_HOME = native_server._profile_home


class StandaloneRuntime(unittest.TestCase):
	def setUp(self):
		self.temp = tempfile.TemporaryDirectory(prefix="flow-standalone-")
		self.addCleanup(self.temp.cleanup)
		self.root = Path(self.temp.name)
		self.homes = {name: self.root / name for name in ("exact-profile", "other-profile")}
		for home in self.homes.values():
			home.mkdir()
			with closing(native_fixture(home / "state.db")) as db:
				db.create_session("collision", "cli", system_prompt="private-system-prompt", model_config={"secret": "private-model-config"})
				for source in INTERNAL_LISTING_SOURCES:
					db.create_session(f"internal-{source}", source)
		self.current = self.homes["exact-profile"]
		self.grant_home = self.current
		self.lookups = []
		self.registry = {
			"runtime-a": self.session("collision", None),
			"runtime-b": self.session("collision", self.homes["other-profile"]),
			"finalized": {**self.session("collision", self.current), "_finalized": True},
			**{f"runtime-{source}": self.session(f"internal-{source}", self.current) for source in INTERNAL_LISTING_SOURCES},
		}
		waiting = server_requests.ServerRequest("runtime-a", "approval.request", {"secret": "private-approval"})
		self.start_patch(patch.object(native_server, "_sessions", self.registry))
		self.start_patch(patch.object(native_server, "_sessions_lock", RLock()))
		self.start_patch(patch.object(native_server, "_launch_home", lambda: self.homes["exact-profile"]))
		self.start_patch(patch.object(native_server, "_profile_home", lambda name: self.homes.get(name)))
		self.start_patch(patch.object(server_requests, "_open", {waiting.id: waiting}))
		self.start_patch(patch("hermes_constants.profile_name_for_home", side_effect=lambda home: next((n for n, h in self.homes.items() if h.resolve() == Path(home).resolve()), None)))
		self.start_patch(patch("hermes_cli.web_server_cron._cron_profile_home", side_effect=lambda profile: (profile, self.homes[profile])))
		self.start_patch(patch.object(backend, "open_session_db", self.open_db))
		# Native title projection normally borrows the server's owner DB.
		self.start_patch(patch.object(native_server, "_session_db", self.session_db))
		self.token = set_hermes_home_override(str(self.current))
		self.addCleanup(reset_hermes_home_override, self.token)
		app = FastAPI()
		@app.middleware("http")
		async def authenticated(request, call_next):
			request.state.native_http_principal = {"subject": "synthetic-authenticated-owner", "profile_id": str(self.grant_home)}
			return await call_next(request)
		app.include_router(backend.create_router(self.root / "flow.sqlite3"))
		self.client = TestClient(app)
		self.addCleanup(self.client.close)

	def start_patch(self, patcher):
		result = patcher.start()
		self.addCleanup(patcher.stop)
		return result

	def session(self, key, home):
		return {"session_key": key, "profile_home": str(home) if home else None, "running": True,
			"agent": SimpleNamespace(session_id=key, model="synthetic-model"),
			"history": [{"role": "user", "content": "private-live-prompt"}], "created_at": 1}

	def open_db(self, profile):
		self.lookups.append(profile)
		return NativeStore(self.homes[profile] / "state.db")

	@contextmanager
	def session_db(self, session):
		home = Path(session.get("profile_home") or self.homes["exact-profile"])
		with closing(NativeStore(home / "state.db")) as db:
			yield db

	def test_native_scoped_helper_and_real_waiting_mapper_keep_colliding_owners_separate(self):
		before = {home: (home / "state.db").read_bytes() for home in self.homes.values()}
		for profile, runtime_id, status in (("exact-profile", "runtime-a", "waiting"), ("other-profile", "runtime-b", "working")):
			with self.subTest(profile=profile):
				self.grant_home = self.homes[profile]
				token = set_hermes_home_override(str(self.grant_home))
				try:
					response = self.client.get(f"/runtime?profile={profile}")
				finally:
					reset_hermes_home_override(token)
				self.assertEqual(response.status_code, 200, response.text)
				data = response.json()
				self.assertEqual(data["profile"], profile, data)
				self.assertEqual([(r["id"], r["session_key"], r["status"]) for r in data["sessions"]], [(runtime_id, "collision", status)])
				self.assertNotIn("private-", response.text)
				self.assertEqual(response.headers["cache-control"], "no-store")
		self.assertEqual(self.lookups, ["exact-profile", "other-profile"])
		for home in self.homes.values():
			self.assertEqual((home / "state.db").read_bytes(), before[home])

	def attach_subagents(self):
		from persistence_assembly import open_persistence, profile_scope

		# Hermes gives agents a persistence handle with no db_path.
		db = open_persistence(profile_scope(home=self.current), eager=True)
		self.addCleanup(db.close)
		parent = self.registry["runtime-a"]["agent"]
		parent._session_db = db
		parent.gateway_session_key = "runtime-a"
		self.children = {}
		self.start_patch(patch.object(subagent_registry, "_active_subagents", self.children))
		self.start_patch(patch.object(subagent_registry, "_active_subagents_lock", RLock()))
		return parent, db

	def child(self, name, parent, db, *, durable: str | None="collision", status="running", runtime="runtime-a"):
		agent = SimpleNamespace(_delegate_parent_ref=lambda: parent, _session_db=db)
		self.children[name] = {"subagent_id": name, "agent": agent, "status": status,
			"owner_session_id": runtime, "owner_agent_session_id": durable,
			"goal": "private-child-goal", "owner_transport": object()}
		return agent

	def runtime_row(self):
		response = self.client.get("/runtime?profile=exact-profile")
		self.assertEqual(response.status_code, 200, response.text)
		self.assertNotIn("private-", response.text)
		return response.json()["sessions"][0]

	def test_runtime_rows_carry_only_the_native_in_flight_turn_start(self):
		self.assertIsNone(self.runtime_row()["turn_started_at"])
		self.registry["runtime-a"]["inflight_turn"] = {"started_at": 1234.5, "user": "private-live-prompt", "assistant": "", "streaming": True}
		row = self.runtime_row()
		self.assertEqual(row["turn_started_at"], 1234.5)
		self.assertNotIn("private-live-prompt", repr(row))
		self.registry["runtime-a"]["inflight_turn"] = {"started_at": 1234.5, "status": "error"}
		self.assertIsNone(self.runtime_row()["turn_started_at"])
		for invalid in (0, -1, float("nan"), float("inf"), True, "1234.5"):
			self.registry["runtime-a"]["inflight_turn"] = {"started_at": invalid}
			self.assertIsNone(self.runtime_row()["turn_started_at"], invalid)

	def test_manual_compaction_is_timed_from_first_observation_and_never_replaces_a_native_turn(self):
		# Native /compress sets running without a turn or hook.
		session = self.registry["runtime-a"]
		native_turn = {"started_at": 4000.0, "user": "private-live-prompt"}
		self.start_patch(patch.dict(backend._compression_seen, clear=True))
		session["_manual_compress_active"] = True
		with patch.object(backend.time, "time", return_value=5000.0):
			self.assertEqual(self.runtime_row()["turn_started_at"], 5000.0)
		with patch.object(backend.time, "time", return_value=5030.0):
			self.assertEqual(self.runtime_row()["turn_started_at"], 5000.0)
			session["inflight_turn"] = native_turn
			self.assertEqual(self.runtime_row()["turn_started_at"], 4000.0)
			session["inflight_turn"] = None
			self.assertEqual(self.runtime_row()["turn_started_at"], 5000.0)
			session["inflight_turn"] = native_turn
			session.pop("_manual_compress_active")
			self.assertEqual(self.runtime_row()["turn_started_at"], 4000.0)
		session["inflight_turn"] = None
		session["_manual_compress_active"] = True
		with patch.object(backend.time, "time", return_value=6000.0):
			self.assertEqual(self.runtime_row()["turn_started_at"], 6000.0, "the next compaction must not inherit the one cleared during the native turn")
			session.pop("_manual_compress_active")
			self.assertIsNone(self.runtime_row()["turn_started_at"])
		session["_manual_compress_active"] = True
		with patch.object(backend.time, "time", return_value=6050.0):
			self.assertEqual(self.runtime_row()["turn_started_at"], 6050.0)
		self.registry["runtime-a"] = {**session}
		with patch.object(backend.time, "time", return_value=6100.0):
			self.assertEqual(self.runtime_row()["turn_started_at"], 6100.0)
		del self.registry["runtime-a"]
		response = self.client.get("/runtime?profile=exact-profile")
		self.assertEqual(response.status_code, 200, response.text)
		self.assertEqual(response.json()["sessions"], [])
		self.assertNotIn((str(self.current), "runtime-a"), backend._compression_seen)

	def test_compacting_reports_manual_compress_and_a_running_automatic_compaction_heartbeat(self):
		from agent.conversation_compression import _CompressionActivityHeartbeat
		from agent.session_activity import ActivityProvenance

		session, agent = self.registry["runtime-a"], self.registry["runtime-a"]["agent"]
		self.assertIs(self.runtime_row()["compacting"], False)
		session["_manual_compress_active"] = True
		self.assertIs(self.runtime_row()["compacting"], True)
		session.pop("_manual_compress_active")
		agent._touch_activity = lambda desc, provenance=None, force_persist=False: (
			setattr(agent, "_last_activity_desc", desc), setattr(agent, "_last_activity_provenance", provenance or ActivityProvenance.UNKNOWN))
		heartbeat = _CompressionActivityHeartbeat(agent, interval_seconds=3600).start()
		try:
			self.assertIs(self.runtime_row()["compacting"], True)
			heartbeat._touch("context compression in progress")
			self.assertIs(self.runtime_row()["compacting"], True)
		finally:
			heartbeat.stop()
		self.assertEqual(agent._last_activity_provenance, ActivityProvenance.AGENT_COMPRESSION)
		self.assertIs(self.runtime_row()["compacting"], False)
		agent._touch_activity("context compression in progress", provenance=ActivityProvenance.AGENT_COMPRESSION_TIMEOUT)
		self.assertIs(self.runtime_row()["compacting"], False, "a terminal timeout stamp is not a running compaction")
		agent._touch_activity("calling the model")
		self.assertIs(self.runtime_row()["compacting"], False)
		self.assertNotIn("compression", self.client.get("/runtime?profile=exact-profile").text)

	def test_awaited_background_processes_use_the_native_notification_predicate(self):
		running = {}
		self.start_patch(patch.object(process_registry, "_running", running))
		self.registry["runtime-a"]["running"] = False
		self.assertIs(self.runtime_row()["awaiting_processes"], False)
		running["proc_server"] = ProcessSession(id="proc_server", command="serve", owner_task_id="collision", started_at=1)
		self.assertIs(self.runtime_row()["awaiting_processes"], False)
		running["proc_build"] = ProcessSession(id="proc_build", command="build", owner_task_id="collision", started_at=1, notify_on_complete=True)
		self.assertIs(self.runtime_row()["awaiting_processes"], True)
		self.assertNotIn("build", self.client.get("/runtime?profile=exact-profile").text)
		running["proc_build"].exited = True
		running["proc_build"]._completion_event.set()
		self.assertIs(self.runtime_row()["awaiting_processes"], False)
		running["proc_other"] = ProcessSession(id="proc_other", command="build", owner_task_id="someone-else", started_at=1, notify_on_complete=True)
		self.assertIs(self.runtime_row()["awaiting_processes"], False)
		with patch("tui_gateway.session_notifications._session_owns_pending_process_notification", side_effect=RuntimeError):
			self.assertIsNone(self.runtime_row()["awaiting_processes"])

	def test_idle_parent_counts_live_children_and_clears_after_last_child_finishes(self):
		parent, db = self.attach_subagents()
		self.registry["runtime-a"]["running"] = False
		self.start_patch(patch.object(server_requests, "_open", {}))
		self.child("one", parent, db)
		self.child("nested", self.children["one"]["agent"], db)
		self.child("completed", parent, db, status="completed")
		self.child("cancelled", parent, db, status="cancelled")
		before = (self.current / "state.db").read_bytes()
		with patch.object(ancillary, "subagent_records", wraps=ancillary.subagent_records) as read:
			self.assertEqual((self.runtime_row()["status"], self.runtime_row()["running_subagents"]), ("idle", 2))
			self.assertIs(read.call_args.args[0], parent)
			self.assertEqual(read.call_args.kwargs["session_id"], "collision")
			self.assertEqual(read.call_args.kwargs["route"], "runtime-a")
			self.assertIs(read.call_args.kwargs["session_db"], db)
			self.children.pop("one")
			self.assertEqual(self.runtime_row()["running_subagents"], 1)
			self.children["nested"]["status"] = "completed"
			self.assertEqual(self.runtime_row()["running_subagents"], 0)
			self.children.clear()
			self.assertEqual(self.runtime_row()["running_subagents"], 0)
		self.assertEqual((self.current / "state.db").read_bytes(), before)

	def test_rows_report_retry_waits_and_pause_only_when_nothing_else_moves(self):
		from test_retry_waits import native_retry_stamps

		waiting = native_retry_stamps()[0]
		parent, db = self.attach_subagents()
		self.start_patch(patch.object(server_requests, "_open", {}))

		def facts():
			row = self.runtime_row()
			return row["status"], row["retrying_main"], row["retrying_subagents"], row["retry_paused"]
		self.assertEqual(facts(), ("working", False, 0, False))
		parent._last_activity_desc = waiting
		self.assertEqual(facts(), ("working", True, 0, True))
		child = self.child("one", parent, db)
		self.assertEqual(facts(), ("working", True, 0, False), "a working child keeps the session working")
		child._last_activity_desc = waiting
		parent._last_activity_desc, parent._current_tool = "delegate_task: subagent 1 working", "delegate_task"
		self.assertEqual(facts(), ("working", False, 1, True))
		self.registry["runtime-a"]["running"] = False
		self.assertEqual(facts(), ("idle", False, 1, True), "only the children remain")
		self.child("two", parent, db)
		self.assertEqual(facts(), ("idle", False, 1, False))
		with patch.object(ancillary, "subagent_records", return_value=None):
			self.assertEqual(facts(), ("idle", False, None, None))

	def test_reminted_runtime_uses_durable_owner_and_rejects_same_id_foreign_database(self):
		parent, db = self.attach_subagents()
		old_parent = SimpleNamespace(session_id="collision", _session_db=db, gateway_session_key="old-runtime")
		self.child("owned", old_parent, db, runtime="old-runtime")
		foreign_db = SimpleNamespace(db_path=self.homes["other-profile"] / "state.db")
		foreign_parent = SimpleNamespace(session_id="collision", _session_db=foreign_db)
		self.child("foreign", foreign_parent, foreign_db, runtime="runtime-a")
		self.child("runtime-only", None, db, durable=None)
		self.registry["runtime-reminted"] = self.registry.pop("runtime-a")
		parent.gateway_session_key = "runtime-reminted"
		row = self.runtime_row()
		self.assertEqual(row["id"], "runtime-reminted")
		self.assertEqual(row["running_subagents"], 1)

	def test_fallback_evicted_ancestor_is_qualified_by_native_route_and_database(self):
		parent, db = self.attach_subagents()
		old = SimpleNamespace(session_id="collision", _session_db=db, _evicted_on_fallback="runtime-a")
		self.child("fallback", old, db, durable=None)
		wrong = SimpleNamespace(session_id="collision", _session_db=db, _evicted_on_fallback="other-runtime")
		self.child("wrong-route", wrong, db, durable=None)
		self.assertEqual(self.runtime_row()["running_subagents"], 1)

	def test_unavailable_or_failed_subagent_projection_is_unknown_and_never_reuses_count(self):
		parent, db = self.attach_subagents()
		self.child("one", parent, db)
		self.assertEqual(self.runtime_row()["running_subagents"], 1)
		for helper in (None, Mock(return_value=None)):
			with self.subTest(helper=helper), patch.object(ancillary, "subagent_records", helper):
				self.assertIsNone(self.runtime_row()["running_subagents"])
		secret = "private-subagent-projection-message"
		with self.assertLogs(backend.__name__, "DEBUG") as logs, patch.object(ancillary, "subagent_records", side_effect=RuntimeError(secret)):
			self.assertIsNone(self.runtime_row()["running_subagents"])
		self.assertIn("Running subagent count unavailable (RuntimeError)", [record.getMessage() for record in logs.records])
		self.assertNotIn(secret, "\n".join(logs.output))
		parent_db = parent._session_db
		del parent._session_db
		self.assertIsNone(self.runtime_row()["running_subagents"])
		parent._session_db = parent_db
		# Hermes can route standalone agents by exact home alone.
		del parent.gateway_session_key
		self.assertEqual(self.runtime_row()["running_subagents"], 1)
		parent.gateway_session_key = "foreign-runtime"
		self.assertIsNone(self.runtime_row()["running_subagents"])
		parent.gateway_session_key = "runtime-a"
		parent._session_db = SimpleNamespace(db_path=self.homes["other-profile"] / "state.db")
		self.assertIsNone(self.runtime_row()["running_subagents"])
		self.registry["runtime-a"]["agent"] = None
		self.assertIsNone(self.runtime_row()["running_subagents"])

	def test_blocking_native_projection_releases_global_lock_and_revalidates_identity(self):
		from concurrent.futures import ThreadPoolExecutor
		from threading import Event
		parent, db = self.attach_subagents()
		row = {"id": "runtime-a", "session_key": "collision"}
		session = self.registry["runtime-a"]
		request_snapshot = (session, parent)
		changes = {
			"registry": lambda: self.registry.__setitem__("runtime-a", self.session("collision", self.current)),
			"finalized": lambda: session.__setitem__("_finalized", True),
			"agent": lambda: session.__setitem__("agent", SimpleNamespace(session_id="collision")),
			"home": lambda: session.__setitem__("profile_home", str(self.homes["other-profile"])),
			"durable": lambda: setattr(parent, "session_id", "changed"),
			"route": lambda: setattr(parent, "gateway_session_key", "changed"),
			"db_object": lambda: setattr(parent, "_session_db", SimpleNamespace(db_path=self.current / "state.db")),
		}
		for name, change in changes.items():
			with self.subTest(change=name):
				self.registry["runtime-a"] = session
				session.update(_finalized=False, agent=parent, profile_home=str(self.current))
				parent.session_id, parent.gateway_session_key, parent._session_db = "collision", "runtime-a", db
				entered, release, returned = Event(), Event(), Event()
				def blocked(actual_parent, **kwargs):
					self.assertIs(actual_parent, parent)
					self.assertIs(kwargs["session_db"], db)
					entered.set()
					release.wait()
					returned.set()
					return [{"status": "running", "goal": "private-never-publish"}]
				with patch.object(ancillary, "subagent_records", blocked), ThreadPoolExecutor(max_workers=1) as pool:
					future = pool.submit(backend.standalone_subagents, native_server, row, request_snapshot, db, self.current)
					try:
						self.assertTrue(entered.wait(30), "native projection did not start")
						acquired = native_server._sessions_lock.acquire(blocking=False)
						try:
							self.assertTrue(acquired, "native projection must not hold the global sessions lock")
							change()
						finally:
							if acquired:
								native_server._sessions_lock.release()
					finally:
						release.set()
					self.assertIsNone(future.result(timeout=30))
					self.assertTrue(returned.is_set())

	def test_snapshot_parent_replacement_cannot_lend_stale_subagent_count(self):
		from test_retry_waits import native_retry_stamps

		parent, db = self.attach_subagents()
		self.child("one", parent, db)
		parent._last_activity_desc = native_retry_stamps()[0]
		read = legacy._own_profile_read
		def replaced(*args):
			result = read(*args)
			self.registry["runtime-a"] = self.session("collision", self.current)
			return result
		with patch.object(legacy, "_own_profile_read", replaced):
			row = self.runtime_row()
		self.assertEqual([row[key] for key in ("running_subagents", "retrying_main", "retrying_subagents", "retry_paused")], [None, None, None, None])

	def test_internal_sources_are_filtered_before_subagent_projection(self):
		_, parent_db = self.attach_subagents()
		with closing(NativeWriter(self.current / "state.db")) as db:
			db.create_session("cron-job", "cron")
		self.registry["runtime-cron"] = self.session("cron-job", self.current)
		for route in [*(f"runtime-{source}" for source in INTERNAL_LISTING_SOURCES), "runtime-cron"]:
			agent = self.registry[route]["agent"]
			agent._session_db = parent_db
			agent.gateway_session_key = route
		with patch.object(ancillary, "subagent_records", wraps=ancillary.subagent_records) as read:
			response = self.client.get("/runtime?profile=exact-profile")
		self.assertEqual(response.status_code, 200, response.text)
		self.assertNotIn("private-", response.text)
		self.assertEqual([row["id"] for row in response.json()["sessions"]], ["runtime-a"])
		self.assertEqual([call.kwargs["session_id"] for call in read.call_args_list], ["collision"])

	def test_watched_subagent_runs_are_not_sidebar_rows(self):
		# Desktop's lazy watch session registers a delegated child as a runtime even though native listings hide it.
		with closing(NativeWriter(self.current / "state.db")) as db:
			db.create_session("delegate-child", "desktop", model_config={"_delegate_from": "collision"})
			db.create_session("worker-child", "subagent", model_config={"_delegate_from": "collision"})
		self.registry["runtime-delegate"] = {**self.session("delegate-child", self.current), "running": False}
		self.registry["runtime-worker"] = {**self.session("worker-child", self.current), "running": False}
		response = self.client.get("/runtime?profile=exact-profile")
		self.assertEqual(response.status_code, 200, response.text)
		self.assertEqual([row["id"] for row in response.json()["sessions"]], ["runtime-a"])

	def test_real_launch_profile_none_sentinel_keeps_current_runtime_readable(self):
		with patch.object(native_server, "_profile_home", NATIVE_PROFILE_HOME), patch.object(native_server, "_hermes_home", self.current), patch.object(native_server, "_canonical_profile_request", side_effect=lambda name: name), patch("hermes_cli.profiles.get_profile_dir", side_effect=lambda name: self.homes[name]):
			self.assertIsNone(native_server._profile_home("exact-profile"))
			response = self.client.get("/runtime?profile=exact-profile")
		self.assertEqual(response.status_code, 200, response.text)
		self.assertEqual(response.json()["sessions"][0]["status"], "waiting")

	def test_unsent_drafts_use_scoped_native_source_without_disabling_other_rows(self):
		self.registry["draft"] = {**self.session("unpersisted-draft", None), "agent": None, "history": [], "running": False, "source": "cli"}
		self.registry["internal-draft"] = {**self.registry["draft"], "session_key": "internal-draft", "source": "tool"}
		self.registry["foreign-draft"] = {**self.registry["draft"], "profile_home": str(self.homes["other-profile"])}
		response = self.client.get("/runtime?profile=exact-profile")
		self.assertEqual(response.status_code, 200, response.text)
		self.assertEqual({(row["id"], row["status"]) for row in response.json()["sessions"]}, {("runtime-a", "waiting"), ("draft", "idle")})
		with closing(NativeStore(self.current / "state.db")) as db:
			self.assertIsNone(db.get_session("unpersisted-draft"))

	def test_runtime_rows_report_stored_state_and_the_lineage_root_archive_flag(self):
		# An archived compression lineage still open in a tab, its tip's own flag disagreeing with the root's: the root's wins.
		with closing(NativeWriter(self.current / "state.db")) as db:
			db.create_session("archived-root", "desktop")
			db.end_session("archived-root", "compression")
			db.create_session("archived-tip", "desktop", parent_session_id="archived-root")
			self.assertTrue(db.set_session_archived("archived-root", True, notify=False))
		with closing(sqlite3.connect(self.current / "state.db")) as raw, raw:
			raw.execute("UPDATE sessions SET archived = 0 WHERE id = 'archived-tip'")
		self.registry.clear()
		self.registry["stored"] = {**self.session("archived-tip", None), "source": "desktop"}
		self.registry["draft"] = {**self.session("never-persisted", None), "source": "desktop", "history": [], "agent": None, "running": False}
		self.registry["plain"] = self.session("collision", None)
		before = (self.current / "state.db").read_bytes()
		with patch.object(NativeStore, "get_session", autospec=True, side_effect=NativeStore.get_session) as reads:
			response = self.client.get("/runtime?profile=exact-profile")
		self.assertEqual(response.status_code, 200, response.text)
		self.assertNotIn("archived-root", [call.args[1] for call in reads.call_args_list])
		facts = {row["id"]: (row["stored"], row["archived"], row["root_id"]) for row in response.json()["sessions"]}
		self.assertEqual(facts, {"stored": (True, True, "archived-root"), "draft": (False, False, None), "plain": (True, False, "collision")})
		self.assertEqual((self.current / "state.db").read_bytes(), before)

	def test_retired_runtime_ghosts_stay_excluded_but_absent_drafts_survive_polling(self):
		with closing(NativeWriter(self.current / "state.db")) as db:
			db.create_session("deleted", "desktop")
			self.assertTrue(db.delete_session("deleted"))
			self.assertTrue(db.store.runtime.retired_session("deleted"))
			self.assertIsNone(db.get_session("deleted"))
		self.registry["ghost"] = {**self.session("deleted", None), "source": "desktop", "history": [], "agent": None}
		self.registry["draft"] = {**self.registry["ghost"], "session_key": "never-persisted"}
		self.registry["deleted"] = {**self.registry["draft"], "session_key": "another-draft"}
		before = (self.current / "state.db").read_bytes()
		with patch.object(NativeStore, "retired_session", autospec=True, side_effect=NativeStore.retired_session) as retired:
			for _ in range(2):
				response = self.client.get("/runtime")
				self.assertEqual(response.status_code, 200, response.text)
				self.assertEqual({row["id"] for row in response.json()["sessions"]}, {"runtime-a", "draft"})
			self.assertTrue(retired.called)
		self.assertEqual((self.current / "state.db").read_bytes(), before)
		with closing(NativeWriter(self.homes["other-profile"] / "state.db")) as db:
			db.create_session("never-persisted", "desktop")
			self.assertTrue(db.delete_session("never-persisted"))
			self.assertTrue(db.store.runtime.retired_session("never-persisted"))
		self.assertEqual({row["id"] for row in self.client.get("/runtime").json()["sessions"]}, {"runtime-a", "draft"})

	def test_zero_message_runtime_project_and_override_are_scoped_allowlisted_and_read_only(self):
		from hermes_cli import projects_db

		with closing(projects_db.connect(self.current / "projects.db")) as conn:
			outer = projects_db.create_project(conn, name="Outer", folders=["/repo"], icon="tools", color="#123456")
			inner = projects_db.create_project(conn, name="Chosen project", folders=["/repo/nested", "/second"], icon="beaker", color="#abcdef")
		with closing(projects_db.connect(self.homes["other-profile"] / "projects.db")) as conn:
			projects_db.create_project(conn, name="Wrong profile project", folders=["/repo/nested"], icon="bug")
		self.registry.clear()
		self.registry["draft"] = {**self.session("unsaved", None), "source": "desktop", "history": [], "agent": None,
			"running": False, "cwd": "/repo/nested/src", "explicit_cwd": True,
			"model_override": {"model": "picked-model", "provider": " OpenAI-Codex ", "api_key": "private-key"},
			"system_prompt": "private-system", "queued_prompt": "private-composer"}
		before = {path: path.read_bytes() for path in [self.current / "state.db", self.current / "projects.db"]}
		with patch.object(projects_db, "connect", side_effect=AssertionError("no schema writes")), patch.object(native_server, "_session_default_route", side_effect=AssertionError("override must win")), patch.object(backend, "card_projects", wraps=backend.card_projects) as catalog, patch.object(native_server, "_live_session_identity", wraps=native_server._live_session_identity) as identity:
			row = self.runtime_row()
			catalog.assert_called_once()
			captured = identity.call_args.args[0]
			self.assertNotIn("private-", str(captured))
			self.assertEqual(set(captured["model_override"]), {"model", "provider"})
			self.assertEqual(set(vars(captured["agent"])), {"model", "provider"})
		self.assertEqual(row["message_count"], 0)
		self.assertEqual(row["cwd"], "/repo/nested/src")
		self.assertEqual(row["project"], {"id": inner, "name": "Chosen project", "icon": "beaker", "color": "#abcdef", "cwd": "/repo/nested", "is_home": False})
		self.assertNotEqual(row["project"]["id"], outer)
		self.assertEqual(row["provider"], "openai-codex")
		self.assertEqual(row["preview"], "")
		for path, content in before.items():
			self.assertEqual(path.read_bytes(), content)
		with closing(NativeStore(self.current / "state.db")) as db:
			self.assertIsNone(db.get_session("unsaved"))

	def test_native_provider_precedence_and_default_route_evidence_before_first_message(self):
		self.registry.clear()
		draft = {**self.session("draft", self.current), "source": "desktop", "history": [], "agent": None, "running": False}
		self.registry["draft"] = draft
		observed = []
		@contextmanager
		def profile_scope(session, *, hydrate_secrets):
			self.assertFalse(hydrate_secrets)
			observed.append(session["profile_home"])
			yield
		with patch.object(native_server, "_session_profile_runtime_scope", profile_scope), patch.object(native_server, "_resolve_startup_runtime", return_value=("native-default", None)), patch("hermes_cli.anon_auth.free_tier_route", return_value=True):
			self.assertEqual(self.runtime_row()["provider"], "nous")
		self.assertEqual(observed, [str(self.current)])
		with patch.object(native_server, "_session_default_route", side_effect=AssertionError("picked model must not borrow global default")):
			draft["model_override"] = {"model": "anthropic/not-evidence"}
			self.assertIsNone(self.runtime_row()["provider"])
			draft["model_override"]["provider"] = "composer-provider"
			self.assertEqual(self.runtime_row()["provider"], "composer-provider")
			draft["agent"] = SimpleNamespace(session_id="draft", model="built-model", provider="agent-provider")
			self.assertEqual(self.runtime_row()["provider"], "agent-provider")
			draft["_metadata_mirror"] = {"model": "mirror", "provider": "mirror-provider", "system_prompt": "private-mirror"}
			self.assertEqual(self.runtime_row()["provider"], "mirror-provider")
			draft["pending_model_switch"] = {"display_model": "queued", "display_provider": "pending-provider", "api_key": "private-switch"}
			self.assertEqual(self.runtime_row()["provider"], "pending-provider")
			draft["pending_model_switch"]["display_provider"] = "auto"
			self.assertIsNone(self.runtime_row()["provider"])

	def test_missing_provider_helper_keeps_precedence_and_voice_route_preserves_session_provider(self):
		self.registry.clear()
		draft = {**self.session("draft", None), "source": "desktop", "history": [], "running": False,
			"agent": SimpleNamespace(session_id="draft", model="voice-model", provider="voice-provider",
				_voice_route_state={"snapshot": {"model": "chat-model", "provider": "chat-provider", "base_url": "private-endpoint"}}),
			"model_override": {"model": "override", "provider": "override-provider"}}
		self.registry["draft"] = draft
		self.assertEqual(self.runtime_row()["provider"], "chat-provider")
		with patch.object(native_server, "_live_session_identity", None):
			self.assertEqual(self.runtime_row()["provider"], "chat-provider")
			draft["pending_model_switch"] = {"display_provider": "auto"}
			self.assertIsNone(self.runtime_row()["provider"])
			draft["agent"], draft["model_override"], draft["pending_model_switch"] = None, {}, {}
			self.assertIsNone(self.runtime_row()["provider"])

	def test_runtime_poll_flattens_the_project_catalog_once_whatever_its_number_of_rows(self):
		from test_listing_work import CountedProject

		catalog = [CountedProject("outer", "/repo", "/second"), CountedProject("inner", "/repo/nested")]
		folders = ["/repo/nested/src", "/second/x", "/repository", None]
		self.registry.clear()
		for index in range(24):
			self.registry[f"draft-{index}"] = {**self.session(f"unsaved-{index}", None), "source": "desktop", "history": [], "agent": None,
				"running": False, "cwd": folders[index % len(folders)], "explicit_cwd": True, "model_override": {"model": "m", "provider": "auto"}}
		CountedProject.reads = 0
		with patch.object(backend, "card_projects", return_value=catalog):
			response = self.client.get("/runtime?profile=exact-profile")
		self.assertEqual(response.status_code, 200, response.text)
		self.assertEqual(CountedProject.reads, len(catalog))
		projects = {row["session_key"]: row["project"] for row in response.json()["sessions"]}
		self.assertEqual(len(projects), 24)
		self.assertEqual([(projects[f"unsaved-{index}"]["id"], projects[f"unsaved-{index}"]["cwd"], projects[f"unsaved-{index}"]["is_home"]) for index in range(4)],
			[("inner", "/repo/nested", False), ("outer", "/second", False), ("/repository", "/repository", False), ("__no_project__", None, True)])

	def test_detached_home_and_missing_workspace_remain_distinct_without_global_cwd(self):
		self.registry.clear()
		draft = {**self.session("draft", None), "source": "desktop", "history": [], "agent": None, "running": False,
			"model_override": {"model": "model", "provider": "auto"}}
		self.registry["draft"] = draft
		with patch.object(native_server, "_completion_cwd", side_effect=AssertionError("global cwd forbidden")), patch.object(native_server, "_session_info", side_effect=AssertionError("broad projection forbidden")):
			row = self.runtime_row()
			self.assertIsNone(row["cwd"])
			self.assertIsNone(row["project"])
			for cwd, explicit in [(None, True), ("", True), ("/launch-artifact", False)]:
				draft.update(cwd=cwd, explicit_cwd=explicit)
				row = self.runtime_row()
				self.assertIsNone(row["cwd"])
				self.assertTrue(row["project"]["is_home"])
				draft.update(cwd="/chosen", explicit_cwd=True)
				row = self.runtime_row()
				self.assertEqual(row["project"]["name"], "chosen")
				self.assertFalse(row["project"]["is_home"])

	def test_persisted_positive_history_survives_lazy_runtime_zero_and_unknown_is_not_empty(self):
		with closing(NativeWriter(self.current / "state.db")) as db:
			db.append_message("collision", "user", "private-stored-content")
		self.registry["runtime-a"]["history"] = []
		self.assertEqual(self.runtime_row()["message_count"], 1)
		self.registry.clear()
		self.registry["unknown"] = {"session_key": "unsaved", "source": "desktop", "agent": None}
		self.assertIsNone(self.runtime_row()["message_count"])

	def test_failed_retirement_read_fails_unavailable_instead_of_resurrecting_unknown_ids(self):
		with patch.object(NativeStore, "retired_session", side_effect=RuntimeError("retirement unreadable")):
			response = self.client.get("/runtime")
		self.assertEqual(response.status_code, 503, response.text)

	def test_wrong_opened_store_is_refused_before_retirement_or_catalog_reads(self):
		with patch.object(backend, "open_session_db", side_effect=lambda *args, **kwargs: NativeStore(self.homes["other-profile"] / "state.db")), patch.object(backend, "runtime_retired") as retired, patch.object(backend, "card_projects") as projects:
			response = self.client.get("/runtime")
		self.assertEqual(response.status_code, 403, response.text)
		retired.assert_not_called()
		projects.assert_not_called()

	def test_metadata_io_releases_lock_and_revalidates_snapshot_before_publication(self):
		from concurrent.futures import ThreadPoolExecutor
		from threading import Event

		self.registry.clear()
		draft = {**self.session("draft", self.current), "source": "desktop", "history": [], "agent": None, "running": False,
			"cwd": "/chosen", "explicit_cwd": True, "model_override": {"model": "selected", "provider": "provider"}}
		self.registry["draft"] = draft
		actor = SessionActor("owner", str(self.current), frozenset({"session:read"}), "http")
		request = SimpleNamespace(state=SimpleNamespace())
		for seam in ("mapper", "catalog", "provider", "retirement", "stored"):
			with self.subTest(seam=seam):
				self.registry["draft"] = draft
				entered, release, returned = Event(), Event(), Event()
				def blocked(fn):
					def read(*args, **kwargs):
						entered.set()
						release.wait()
						result = fn(*args, **kwargs)
						returned.set()
						return result
					return read
				owner, name = {"mapper": (native_server, "_session_live_item"), "catalog": (backend, "card_projects"),
					"provider": (native_server, "_live_session_identity"), "retirement": (backend, "runtime_retired"),
					"stored": (NativeStore, "get_session")}[seam]
				def run():
					token = set_hermes_home_override(str(self.current))
					try:
						return backend.standalone_runtime(request, "exact-profile", actor)
					finally:
						reset_hermes_home_override(token)
				with patch.object(owner, name, blocked(getattr(owner, name))), ThreadPoolExecutor(max_workers=1) as pool:
					future = pool.submit(run)
					try:
						self.assertTrue(entered.wait(30), f"{seam} IO did not start")
						acquired = native_server._sessions_lock.acquire(blocking=False)
						try:
							self.assertTrue(acquired, f"{seam} IO held global sessions lock")
							self.registry["draft"] = {**draft, "cwd": "/replacement"}
						finally:
							if acquired:
								native_server._sessions_lock.release()
					finally:
						release.set()
					row = future.result(timeout=30)["sessions"][0]
					if seam == "mapper":
						# Nothing was published from the replaced session, so the read starts over.
						self.assertEqual(row["cwd"], "/replacement")
					else:
						self.assertIsNone(row["project"])
						self.assertIsNone(row["provider"])
						self.assertIsNone(row["cwd"])
					self.assertTrue(returned.is_set())

	def test_a_session_closing_during_the_read_leaves_the_others_readable(self):
		mapper = native_server._session_live_item
		self.registry["closing"] = self.session("closing", None)
		def closes(sid, session, current):
			if sid == "closing":
				self.registry.pop(sid)
			return mapper(sid, session, current)
		with patch.object(native_server, "_session_live_item", closes):
			response = self.client.get("/runtime")
		self.assertEqual(response.status_code, 200, response.text)
		self.assertEqual([row["id"] for row in response.json()["sessions"]], ["runtime-a"])

	def test_a_session_that_never_settles_stays_unavailable_instead_of_looping(self):
		mapper, reads = native_server._session_live_item, []
		def changes(sid, session, current):
			reads.append(sid)
			session["cwd"] = f"/moved-{len(reads)}"
			return mapper(sid, session, current)
		with patch.object(native_server, "_session_live_item", changes):
			response = self.client.get("/runtime")
		self.assertEqual((response.status_code, response.json()["detail"]), (503, "standalone_snapshot_changed"))
		self.assertEqual(len(reads), 3)

	def test_missing_loaded_server_does_not_import_or_infer_idle(self):
		with patch.dict(sys.modules, {"tui_gateway.server": None}), patch.object(legacy, "_own_profile_read") as read:
			response = self.client.get("/runtime")
		self.assertEqual(response.status_code, 503, response.text)
		read.assert_not_called()

	def test_standalone_native_grant_cannot_name_foreign_profile(self):
		# Hermes validates native profile_id only with an authority.
		self.grant_home = self.homes["other-profile"]
		with patch.object(legacy, "_own_profile_read") as read:
			response = self.client.get("/runtime")
		self.assertEqual(response.status_code, 403, response.text)
		read.assert_not_called()

	def test_native_read_capability_is_required_before_snapshot(self):
		actor = SessionActor("synthetic-owner", str(self.current), frozenset(), "http")
		with patch.object(native_sessions, "_session_mutation_context", return_value=(None, actor)), patch.object(legacy, "_own_profile_read") as read:
			response = self.client.get("/runtime")
		self.assertEqual(response.status_code, 403, response.text)
		read.assert_not_called()

	def test_legacy_helper_missing_on_older_core_is_unavailable(self):
		with patch.object(legacy, "_own_profile_read", None):
			response = self.client.get("/runtime")
		self.assertEqual(response.status_code, 503, response.text)

	def test_native_empty_scoped_registry_is_a_known_empty_snapshot(self):
		self.registry.clear()
		response = self.client.get("/runtime")
		self.assertEqual(response.status_code, 200, response.text)
		self.assertEqual(response.json(), {"sessions": [], "profile": "exact-profile"})
		self.assertEqual(self.lookups, [])

	def test_missing_source_record_cannot_hide_unknown_runtime_as_idle(self):
		self.registry["unknown"] = self.session("unpersisted", self.current)
		response = self.client.get("/runtime")
		self.assertEqual(response.status_code, 503, response.text)

	def test_native_scope_refusal_stays_unavailable(self):
		with patch.object(native_server, "_profile_home", return_value=self.homes["other-profile"]):
			response = self.client.get("/runtime")
		self.assertEqual(response.status_code, 503, response.text)

	def test_hosted_admission_is_not_a_native_actor(self):
		app = FastAPI()
		@app.middleware("http")
		async def hosted(request, call_next):
			request.state.hosted_http_authenticated = True
			return await call_next(request)
		app.include_router(backend.create_router(self.root / "hosted-flow.sqlite3"))
		with TestClient(app) as client, patch.object(legacy, "_own_profile_read") as read:
			response = client.get("/runtime")
		self.assertEqual(response.status_code, 503, response.text)
		read.assert_not_called()

	def test_unauthenticated_request_stays_unauthorized(self):
		app = FastAPI()
		app.include_router(backend.create_router(self.root / "anonymous-flow.sqlite3"))
		with TestClient(app) as client, patch("hermes_cli.web_server._has_valid_session_token", return_value=False), patch.object(legacy, "_own_profile_read") as read:
			response = client.get("/runtime")
		self.assertEqual(response.status_code, 401, response.text)
		read.assert_not_called()

	def test_production_mount_dependency_establishes_home_before_plugin_handler(self):
		from hermes_cli.web_server_dashboard import _plugin_route_secret_scope
		@contextmanager
		def synthetic_scope(profile):
			home = self.homes[profile or "exact-profile"]
			token = set_hermes_home_override(str(home))
			try:
				yield home
			finally:
				reset_hermes_home_override(token)
		async def runtime(request, profile):
			self.assertEqual(get_hermes_home(), self.homes[profile])
			self.assertEqual(backend.default_state_path(), self.homes[profile] / "plugin-data/hermes-t3sidebar/state.sqlite3")
			return {"sessions": []}
		def sessions(profile, offset, limit, ids):
			self.assertEqual(get_hermes_home(), self.homes[profile])
			return {"sessions": [], "has_more": False}
		app = FastAPI()
		app.include_router(backend.create_router(runtime_reader=runtime, sessions_reader=sessions), prefix="/api/plugins/hermes-t3sidebar", dependencies=[Depends(_plugin_route_secret_scope)])
		with patch("hermes_cli.web_server_profiles._config_profile_scope", synthetic_scope), patch("hermes_cli.web_server_profiles._is_current_profile", return_value=True), patch("hermes_cli.web_server_plugin_profiles.in_process_router_refused", return_value=False), TestClient(app) as client:
			for endpoint in ("runtime", "sessions"):
				response = client.get(f"/api/plugins/hermes-t3sidebar/{endpoint}?profile=other-profile")
				self.assertEqual(response.status_code, 200, response.text)
				self.assertEqual(response.json()["profile"], "other-profile")
				response = client.get(f"/api/plugins/hermes-t3sidebar/{endpoint}?profile=exact-profile&profile=other-profile")
				self.assertEqual(response.status_code, 422, response.text)
		self.assertEqual(get_hermes_home(), self.current)
