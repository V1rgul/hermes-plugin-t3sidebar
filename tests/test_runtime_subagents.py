import asyncio
from contextlib import closing
from pathlib import Path
import tempfile
from threading import RLock
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from gateway.config import Platform
from gateway.session_contract import SessionActor, SessionRef
from hermes_constants import set_hermes_home_override, reset_hermes_home_override
from persistence import AuthorityRefusal
from persistence_assembly import open_persistence, profile_scope
import gateway.session_ancillary as ancillary
from agent.subagents import registry
from terminal_backends.process_registry import ProcessSession, process_registry

from test_backend import backend
from native_fixture import NativeWriter, native_fixture


class AuthoritySubagents(unittest.TestCase):
	def setUp(self):
		self.temp = tempfile.TemporaryDirectory(prefix="flow-subagents-")
		self.addCleanup(self.temp.cleanup)
		self.home = Path(self.temp.name)
		token = set_hermes_home_override(str(self.home))
		self.addCleanup(reset_hermes_home_override, token)
		with closing(native_fixture(self.home / "state.db")) as db:
			db.create_session("durable", "cli")
		# Hermes binds the authority and its agents to a storage-interface handle.
		self.db = open_persistence(profile_scope(home=self.home), eager=True)
		self.addCleanup(self.db.close)
		self.parent = SimpleNamespace(session_id="durable", _session_db=self.db)
		self.actor = SessionActor("owner", str(self.home), frozenset({"session:read", "session:control"}), "http")
		self.live = SimpleNamespace(route="runtime-route", source=SimpleNamespace(platform=Platform.TELEGRAM),
			event_stream=SimpleNamespace(lock=RLock()))
		self.entry = SimpleNamespace(session_id="durable")
		store = SimpleNamespace(_lock=RLock(), _entries={"runtime-route": self.entry})
		# GatewayRunner indexes its live notify watchers by process ID.
		self.watchers = set()
		self.authority = SimpleNamespace(profile_id=str(self.home), sessions={"durable": self.live},
			persistence=self.db, runner=SimpleNamespace(session_store=store, _live_process_watchers=self.watchers), agent=lambda ref: self.parent,
			authorize=self.authorize)
		self.authorizations = []
		self.rows: list[dict] = [{"id": "durable", "session_key": "durable", "status": "idle", "source": "cli"}]
		self.children = {}
		self.processes = {}
		self.start_patch(patch.object(process_registry, "_running", self.processes))
		self.start_patch(patch.object(process_registry, "_finished", {}))
		self.start_patch(patch.object(registry, "_active_subagents", self.children))
		self.start_patch(patch.object(registry, "_active_subagents_lock", RLock()))
		self.start_patch(patch("hermes_cli.web_server_sessions._session_mutation_context", return_value=(self.authority, self.actor)))
		self.start_patch(patch("gateway.session_active_list.active_list", self.active_list))
		self.start_patch(patch("gateway.session_managed_worker.managed_policy", return_value=None))
		self.start_patch(patch("hermes_cli.profiles.profile_matches_home", side_effect=lambda name, home: name == "exact-profile" and home == self.home))

	def start_patch(self, patcher):
		value = patcher.start()
		self.addCleanup(patcher.stop)
		return value

	def authorize(self, actor, ref, capability):
		self.assertEqual(actor.capabilities, frozenset({"session:read"}))
		self.assertEqual((actor.subject, actor.transport_id), ("owner", "http"))
		self.assertEqual(ref, SessionRef(str(self.home), "durable"))
		self.assertEqual(capability, "session:read")
		self.authorizations.append(ref)

	async def active_list(self, connection, ref, params):
		self.assertIs(connection.authority, self.authority)
		return {"sessions": [dict(row) for row in self.rows]}

	def child(self, name, *, status="running", db=None, parent=None, durable: str | None="durable"):
		agent = SimpleNamespace(_session_db=db or self.db, _delegate_parent_ref=lambda: parent)
		self.children[name] = {"subagent_id": name, "agent": agent, "status": status,
			"owner_agent_session_id": durable, "owner_session_id": "old-runtime",
			"goal": "private-goal", "owner_transport": object()}
		return agent

	def runtime(self):
		return asyncio.run(backend.native_runtime(SimpleNamespace(state=SimpleNamespace()), "exact-profile"))

	def count(self):
		value = self.runtime()
		self.assertNotIn("private-goal", str(value))
		self.assertNotIn("subagents", value)
		return value["sessions"][0]["running_subagents"]

	def test_native_read_counts_idle_parent_live_nodes_not_delegations_or_completed_children(self):
		self.child("one", parent=self.parent)
		self.child("nested", parent=self.children["one"]["agent"])
		self.child("completed", status="completed")
		self.child("cancelled", status="cancelled")
		before = (self.home / "state.db").read_bytes()
		with patch.object(ancillary, "read", wraps=ancillary.read) as read:
			self.assertEqual(self.count(), 2)
			self.assertEqual(read.call_args.kwargs, {"kind": "subagents"})
			self.assertEqual(read.call_args.args[2], {"session_id": "durable", "profile": "exact-profile"})
			self.children.pop("one")
			self.assertEqual(self.count(), 1)
			self.children["nested"]["status"] = "completed"
			self.assertEqual(self.count(), 0)
			self.children.clear()
			self.assertEqual(self.count(), 0)
		self.assertEqual(len(self.authorizations), 4)
		self.assertEqual((self.home / "state.db").read_bytes(), before)

	def test_durable_fallback_does_not_include_same_id_in_foreign_database(self):
		self.child("owned")
		self.child("foreign", db=SimpleNamespace(db_path=self.home / "foreign" / "state.db"))
		self.child("runtime-only", durable=None)
		self.assertEqual(self.count(), 1)

	def test_unsupported_failed_missing_or_malformed_projection_is_unknown(self):
		self.child("one", parent=self.parent)
		self.assertEqual(self.count(), 1)
		for reason in ("unsupported_projection", "permission_denied", "not_found", "stale_generation", "storage_unavailable"):
			with self.subTest(reason=reason), patch.object(ancillary, "read", AsyncMock(side_effect=AuthorityRefusal(reason))):
				self.assertIsNone(self.count())
		for response in ({}, {"subagents": None}, {"subagents": [{"status": None}]}, {"subagents": [object()]}):
			with self.subTest(response=response), patch.object(ancillary, "read", AsyncMock(return_value=response)):
				self.assertIsNone(self.count())
		with patch.object(ancillary, "read", None):
			self.assertIsNone(self.count())
		with patch("gateway.session_managed_worker.managed_policy", return_value=object()):
			self.assertIsNone(self.count())

	def test_real_native_stale_route_guard_reports_unknown(self):
		self.child("one", parent=self.parent)
		self.assertEqual(self.count(), 1)
		self.entry.session_id = "replacement-conversation"
		self.assertIsNone(self.count())

	def test_cancellation_or_another_fatal_error_propagates_instead_of_returning_old_or_zero_count(self):
		class Abort(BaseException):
			pass

		ids = self.drafts(3)
		for error in (asyncio.CancelledError(), Abort()):
			events = []

			async def read(connection, ref, params, *, kind):
				events.append(("read", ref.session_id))
				if ref.session_id == ids[1]:
					raise error
				return {"subagents": []}

			def authority_activity(authority, ref, owed, db_path):
				events.append(("activity", ref.session_id))
				return False, False, None
			with self.subTest(error=type(error).__name__), patch.object(ancillary, "read", read), patch.object(backend, "authority_activity", authority_activity):
				with self.assertRaises(type(error)) as raised:
					self.runtime()
				self.assertIs(raised.exception, error)
				self.assertEqual(events, [("read", ids[0]), ("activity", ids[0]), ("read", ids[1])])

	def drafts(self, count):
		self.rows[:] = [{"id": f"live-{index}", "session_key": f"live-{index}", "status": "idle", "source": "desktop", "message_count": 0} for index in range(count)]
		return [row["id"] for row in self.rows]

	def test_activity_is_read_only_after_its_own_row_was_admitted_by_the_native_read(self):
		ids = self.drafts(3)
		counts = dict(zip(ids, (0, None, 2)))
		events = []

		async def read(connection, ref, params, *, kind):
			count = counts[ref.session_id]
			if count is None:
				events.append(("refused", ref.session_id))
				raise AuthorityRefusal("permission_denied")
			events.append(("admitted", ref.session_id))
			return {"subagents": [{"status": "running"}] * count}

		def authority_activity(authority, ref, owed, db_path):
			events.append(("activity", ref.session_id))
			return True, False, None
		with patch.object(ancillary, "read", read), patch.object(backend, "authority_activity", authority_activity):
			rows = self.runtime()["sessions"]
		self.assertEqual([row["id"] for row in rows], ids)
		self.assertEqual([row["awaiting_processes"] for row in rows], [True, None, True])
		self.assertEqual([(row["running_subagents"], row["compacting"]) for row in rows], [(0, False), (None, None), (2, False)])
		activity = [sid for kind, sid in events if kind == "activity"]
		self.assertCountEqual(activity, [ids[0], ids[2]])
		for sid in activity:
			self.assertLess(events.index(("admitted", sid)), events.index(("activity", sid)))

	def test_rows_are_read_one_after_another(self):
		# Concurrent row offloads are unsafe: a worker thread cannot be cancelled when another row raises.
		ids = self.drafts(3)
		events = []

		async def read(connection, ref, params, *, kind):
			events.append(("read", ref.session_id))
			return {"subagents": []}

		def authority_activity(authority, ref, owed, db_path):
			events.append(("activity", ref.session_id))
			return False, False, None

		real = asyncio.to_thread

		async def to_thread(fn, *args, **kwargs):
			value = await real(fn, *args, **kwargs)
			if fn is authority_activity:
				events.append(("returned", args[1].session_id))
			return value
		with patch.object(ancillary, "read", read), patch.object(backend, "authority_activity", authority_activity), patch.object(asyncio, "to_thread", to_thread):
			self.runtime()
		self.assertEqual(events, [(kind, sid) for sid in ids for kind in ("read", "activity", "returned")])

	def test_cancelling_the_request_cancels_every_row_in_flight(self):
		self.drafts(6)

		async def scenario():
			entered = asyncio.Event()
			park = asyncio.get_running_loop().create_future()
			started, cancelled, pending = [], [], set()

			async def read(connection, ref, params, *, kind):
				sid = ref.session_id
				started.append(sid)
				pending.add(sid)
				entered.set()
				try:
					return await park
				except asyncio.CancelledError:
					cancelled.append(sid)
					raise
				finally:
					pending.remove(sid)

			with patch.object(ancillary, "read", read), patch.object(backend, "authority_activity", return_value=(False, False, None)) as activity:
				task = asyncio.create_task(backend.native_runtime(SimpleNamespace(state=SimpleNamespace()), "exact-profile"))
				try:
					await entered.wait()
					self.assertTrue(pending)
					task.cancel()
					with self.assertRaises(asyncio.CancelledError):
						await task
					self.assertCountEqual(cancelled, started)
					self.assertEqual(pending, set())
					activity.assert_not_called()
				finally:
					park.cancel()
					task.cancel()
					await asyncio.gather(task, return_exceptions=True)
		asyncio.run(asyncio.wait_for(scenario(), 30))

	def test_retired_ghost_is_excluded_before_ancillary_read_but_absent_draft_is_not_deleted(self):
		with closing(NativeWriter(self.home / "state.db")) as db:
			db.create_session("retired", "desktop")
			self.assertTrue(db.delete_session("retired"))
		self.rows.extend([
			{"id": "stale-route", "session_key": "retired", "source": "desktop", "message_count": 0},
			{"id": "draft", "session_key": "never-persisted", "source": "desktop", "message_count": 0},
		])
		before = (self.home / "state.db").read_bytes()
		with patch.object(ancillary, "read", AsyncMock(return_value={"subagents": []})) as read:
			for _ in range(2):
				rows = self.runtime()["sessions"]
				self.assertEqual([row["id"] for row in rows], ["durable", "draft"])
				self.assertEqual(rows[1]["message_count"], 0)
				self.assertIsNone(rows[1]["project"])
				self.assertIsNone(rows[1]["provider"])
			self.assertEqual([call.args[1].session_id for call in read.call_args_list], ["durable", "draft"] * 2)
		self.assertEqual((self.home / "state.db").read_bytes(), before)

	def test_runtime_route_serves_authority_rows_and_drops_natively_deleted_ids(self):
		# On Hermes 0.23.3, the retired module broke authority-backed runtime polls at the HTTP route.
		with closing(NativeWriter(self.home / "state.db")) as db:
			db.create_session("deleted", "desktop")
			self.assertTrue(db.delete_session("deleted"))
		with backend.native_store.NativeStore(self.home / "state.db") as reader:
			self.assertTrue(reader.retired_session("deleted"))
			self.assertFalse(reader.retired_session("durable"))
		self.rows.append({"id": "deleted", "session_key": "deleted", "source": "desktop", "message_count": 0})
		app = FastAPI()
		app.include_router(backend.create_router(self.home / "flow.sqlite3", profile_reader=lambda: "exact-profile"))
		with TestClient(app) as client, patch.object(ancillary, "read", AsyncMock(return_value={"subagents": []})):
			response = client.get("/runtime?profile=exact-profile")
		self.assertEqual(response.status_code, 200, response.text)
		self.assertEqual([row["id"] for row in response.json()["sessions"]], ["durable"])

	def test_authority_zero_message_stored_metadata_is_allowlisted_and_never_borrows_registry(self):
		from hermes_cli import projects_db

		with closing(NativeWriter(self.home / "state.db")) as db:
			db.update_session_cwd("durable", "/repo/sub")
			assert db._conn is not None
			with db._conn:
				db._conn.execute("UPDATE sessions SET model_config=? WHERE id='durable'",
					('{"provider":"openai-codex","secret":"private-config"}',))
		with closing(projects_db.connect(self.home / "projects.db")) as conn:
			pid = projects_db.create_project(conn, name="Native project", folders=["/repo"], icon="tools", color="#abcdef")
		self.rows[0].update(message_count=0, preview="private-prompt", model_config={"secret": "private-config"})
		before = {path: path.read_bytes() for path in [self.home / "state.db", self.home / "projects.db"]}
		with patch.object(backend, "standalone_runtime", side_effect=AssertionError("no unrelated registry")), patch.object(projects_db, "connect", side_effect=AssertionError("no schema write")):
			row = self.runtime()["sessions"][0]
		self.assertEqual(row["message_count"], 0)
		self.assertEqual(row["cwd"], "/repo/sub")
		self.assertEqual(row["project"], {"id": pid, "name": "Native project", "cwd": "/repo", "icon": "tools", "color": "#abcdef", "is_home": False})
		self.assertEqual(row["provider"], "openai-codex")
		self.assertEqual(row["preview"], "")
		self.assertNotIn("private-", str(row))
		self.assertNotIn("model_config", row)
		for path, content in before.items():
			self.assertEqual(path.read_bytes(), content)

	def test_authority_rows_report_stored_state_and_archive_flag(self):
		with closing(NativeWriter(self.home / "state.db")) as db:
			self.assertTrue(db.set_session_archived("durable", True, notify=False))
			db.end_session("durable", "compression")
			db.create_session("tip", "cli", parent_session_id="durable")
			self.assertFalse(db.get_session("tip")["archived"])
		self.rows.append({"id": "tip", "session_key": "tip", "source": "cli", "message_count": 0})
		self.rows.append({"id": "draft", "session_key": "never-persisted", "source": "desktop", "message_count": 0})
		store = backend.native_store.NativeStore
		with patch.object(ancillary, "read", AsyncMock(return_value={"subagents": []})), \
				patch.object(store, "get_session", autospec=True, side_effect=store.get_session) as reads:
			rows = self.runtime()["sessions"]
		self.assertEqual([(row["id"], row["stored"], row["archived"], row["root_id"]) for row in rows],
			[("durable", True, True, "durable"), ("tip", True, True, "durable"), ("draft", False, False, None)])
		self.assertCountEqual([call.args[1] for call in reads.call_args_list], ["durable", "tip", "never-persisted"])

	def test_persisted_history_is_not_erased_by_authority_runtime_zero(self):
		with closing(NativeWriter(self.home / "state.db")) as db:
			db.append_message("durable", "user", "private-history")
		self.rows[0]["message_count"] = 0
		self.assertEqual(self.runtime()["sessions"][0]["message_count"], 1)

	def test_active_listing_failure_does_not_return_partial_snapshot(self):
		with patch("gateway.session_active_list.active_list", AsyncMock(side_effect=AuthorityRefusal("permission_denied"))), patch.object(ancillary, "read", AsyncMock()) as read:
			with self.assertRaises(AuthorityRefusal):
				self.runtime()
			read.assert_not_called()

	def test_cron_source_is_excluded_before_ancillary_read(self):
		self.rows.append({"id": "cron", "source": "cron"})
		with patch.object(ancillary, "read", wraps=ancillary.read) as read:
			self.assertEqual(len(self.runtime()["sessions"]), 1)
			self.assertEqual(read.call_count, 1)

	def activity(self):
		row = self.runtime()["sessions"][0]
		return row["awaiting_processes"], row["compacting"]

	def process(self, name, owner, *, route="runtime-route", watched=True, **fields):
		process = ProcessSession(id=name, command="private-" + name, owner_task_id=owner, session_key=route, started_at=1, notify_on_complete=True, **fields)
		self.processes[name] = process
		if watched:
			self.watchers.add(name)
		return process

	def point_at(self, sid):
		self.rows[:] = [{"id": sid, "session_key": sid, "status": "idle", "source": "cli"}]
		self.authority.sessions = {sid: self.live}
		self.entry.session_id = sid
		self.authority.agent = lambda ref: None
		self.authority.authorize = lambda actor, ref, capability: self.assertEqual((ref.session_id, capability), (sid, "session:read"))

	def test_local_activity_reads_binding_outside_event_lock_and_rechecks_ownership(self):
		from gateway.session_events import SessionEvents
		from persistence.core import io_guard

		stream = self.live.event_stream = SessionEvents()
		self.live.source.platform = Platform.LOCAL
		ref = SessionRef(str(self.home), "durable")
		reads = []

		def receipt(sid):
			io_guard.check_storage_io("binding receipt")
			reads.append(sid)
			if len(reads) == 1:
				stream.durable_sequence += 1
				return SimpleNamespace(current_target="old")
			return SimpleNamespace(current_target=sid)

		self.addCleanup(io_guard.set_mode, io_guard.set_mode("raise"))
		with patch.object(type(self.db.bindings), "receipt", side_effect=receipt):
			self.assertEqual(backend.authority_activity(self.authority, ref, [], self.home / "state.db"), (False, False, self.parent))
			self.assertEqual(reads, ["durable", "durable"])
			self.authority.agent = lambda ref: None
			self.entry.session_id = "other"
			with self.assertRaises(AuthorityRefusal):
				backend.authority_activity(self.authority, ref, [], self.home / "state.db")

	def test_owed_completions_follow_the_gateway_process_watchers(self):
		self.parent._process_owner_task_ids = {"pre-compression-task"}
		self.assertEqual(self.activity(), (False, False))
		build = self.process("proc_build", "durable", watched=False)
		self.assertEqual(self.activity(), (False, False))
		self.watchers.add("proc_build")
		self.assertEqual(self.activity(), (True, False))
		self.assertNotIn("private-", str(self.runtime()))
		build.exited = True
		build._completion_event.set()
		self.assertEqual(self.activity(), (True, False))
		self.watchers.discard("proc_build")
		self.assertEqual(self.activity(), (False, False))
		# Task ownership survives a compression-driven session ID rotation.
		self.process("proc_rotated", "pre-compression-task")
		self.assertEqual(self.activity(), (True, False))
		self.watchers.discard("proc_rotated")
		self.process("proc_other", "someone-else")
		self.process("proc_foreign", "durable", route="other-profile-route")
		self.assertEqual(self.activity(), (False, False))
		# The gateway does not arm a completion watcher for watch-only processes.
		self.processes["proc_tail"] = ProcessSession(id="proc_tail", command="tail", owner_task_id="durable", session_key="runtime-route", started_at=1, watch_patterns=["ERROR"])
		self.assertEqual(self.activity(), (False, False))

	def test_evicted_agent_keeps_processes_of_its_compression_lineage_but_not_of_a_reset(self):
		from persistence.conversation.sessions import SessionLineageKind

		with closing(NativeWriter(self.home / "state.db")) as db:
			db.end_session("durable", "compression")
			db.create_session("continued", "cli", parent_session_id="durable")
			db.create_session("after-reset", "cli", parent_session_id="durable", lineage_kind=SessionLineageKind.RESET)
		self.process("proc_build", "durable")
		self.point_at("continued")
		self.assertEqual(self.activity(), (True, False))
		self.point_at("after-reset")
		self.assertEqual(self.activity(), (False, False))

	def test_process_keyed_by_a_compressed_stored_id_stays_owned_but_not_after_a_reset(self):
		# Hermes 0.23.6 process.list accepts lineage routing keys because a process retains its spawn session ID.
		from persistence.conversation.sessions import SessionLineageKind

		with closing(NativeWriter(self.home / "state.db")) as db:
			db.end_session("durable", "compression")
			db.create_session("continued", "cli", parent_session_id="durable")
			db.create_session("after-reset", "cli", parent_session_id="durable", lineage_kind=SessionLineageKind.RESET)
		self.process("proc_build", "durable", route="durable")
		self.point_at("continued")
		self.assertEqual(self.activity(), (True, False))
		self.point_at("after-reset")
		self.assertEqual(self.activity(), (False, False))

	def test_activity_is_unknown_without_authorization_a_matching_agent_or_the_watcher_read(self):
		self.process("proc_build", "durable")
		self.assertEqual(self.activity(), (True, False))
		with patch.object(ancillary, "read", AsyncMock(side_effect=AuthorityRefusal("permission_denied"))):
			self.assertEqual(self.activity(), (None, None), "only a session the native read admitted is inspected")
		with patch("gateway.session_managed_worker.managed_policy", return_value=object()):
			self.assertEqual(self.activity(), (None, None))
		self.entry.session_id = "replacement-conversation"
		self.assertEqual(self.activity(), (None, None))
		self.entry.session_id = "durable"
		self.parent.session_id = "another-conversation"
		with patch.object(ancillary, "read", AsyncMock(return_value={"subagents": []})):
			self.assertEqual(self.activity(), (None, None), "a cached agent of another conversation lends nothing")
		self.parent.session_id = "durable"
		with patch("gateway.restart_when_idle.process_units", side_effect=RuntimeError):
			self.assertEqual(self.activity(), (None, False))
		self.assertEqual(self.activity(), (True, False))

	def test_compacting_follows_the_native_compaction_heartbeat_on_the_live_agent(self):
		from agent.conversation_compression import _CompressionActivityHeartbeat
		from agent.session_activity import ActivityProvenance

		self.assertEqual(self.activity(), (False, False))
		self.parent._touch_activity = lambda desc, provenance=None, force_persist=False: (
			setattr(self.parent, "_last_activity_desc", desc), setattr(self.parent, "_last_activity_provenance", provenance or ActivityProvenance.UNKNOWN))
		heartbeat = _CompressionActivityHeartbeat(self.parent, interval_seconds=3600).start()
		try:
			self.assertEqual(self.activity(), (False, True))
		finally:
			heartbeat.stop()
		self.assertEqual(self.activity(), (False, False), "its stop stamp is not a running compaction")

	def test_rows_find_child_retry_waits_through_the_registry_and_pause_only_when_nothing_moves(self):
		from test_retry_waits import native_retry_stamps

		waiting = native_retry_stamps()[0]

		def facts():
			row = self.runtime()["sessions"][0]
			return row["retrying_main"], row["retrying_subagents"], row["retry_paused"]
		self.assertEqual(facts(), (False, 0, False))
		child = self.child("one", parent=self.parent)
		child._last_activity_desc = waiting
		self.assertEqual(facts(), (False, 1, True), "an idle parent's only child waits")
		self.child("two", parent=self.parent)
		self.assertEqual(facts(), (False, 1, False), "a sibling still works")
		self.children.pop("two")
		self.rows[0]["status"] = "working"
		self.parent._last_activity_desc = "calling the model"
		self.assertEqual(facts(), (False, 1, False), "the main agent still works")
		self.parent._current_tool = "delegate_task"
		self.assertEqual(facts(), (False, 1, True), "the main agent only waits for its child")
		self.parent._current_tool, self.parent._last_activity_desc = None, waiting
		self.assertEqual(facts(), (True, 1, True))
		self.process("proc_build", "durable")
		self.assertEqual(facts(), (True, 1, False), "a background command still works")
		self.processes.clear()
		with patch.object(ancillary, "read", AsyncMock(return_value={"subagents": [{"subagent_id": "gone", "status": "running"}]})):
			self.assertEqual(facts(), (True, None, None), "a child the registry no longer holds is unknown")
		self.parent.session_id = "another-conversation"
		with patch.object(ancillary, "read", AsyncMock(return_value={"subagents": []})):
			self.assertEqual(facts(), (None, None, None), "a cached agent of another conversation lends nothing")
