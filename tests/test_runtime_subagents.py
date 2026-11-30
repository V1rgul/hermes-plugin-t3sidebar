"""Read-only ancillary counts: native roster/route guard, synthetic authority and children."""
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
import tools.delegate_tool_registry as registry
from tools.process_registry import ProcessSession, process_registry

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
		# The authority and its agents hold the profile's store as a storage interface handle, as Hermes builds them.
		self.db = open_persistence(profile_scope(home=self.home), eager=True)
		self.addCleanup(self.db.close)
		self.parent = SimpleNamespace(session_id="durable", _session_db=self.db)
		self.actor = SessionActor("owner", str(self.home), frozenset({"session:read", "session:control"}), "http")
		self.live = SimpleNamespace(route="runtime-route", source=SimpleNamespace(platform=Platform.TELEGRAM),
			event_stream=SimpleNamespace(lock=RLock()))
		self.entry = SimpleNamespace(session_id="durable")
		store = SimpleNamespace(_lock=RLock(), _entries={"runtime-route": self.entry})
		# The gateway's live notify watchers (process ids), as GatewayRunner keeps them.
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
		# No local receipts/config or worker construction: the synthetic source is in process.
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

	def test_cancellation_propagates_instead_of_returning_old_or_zero_count(self):
		with patch.object(ancillary, "read", AsyncMock(side_effect=asyncio.CancelledError())):
			with self.assertRaises(asyncio.CancelledError):
				self.runtime()

	def drafts(self, count):
		# Live rows without stored history: the authority lists them and each gets its own native read.
		self.rows[:] = [{"id": f"live-{index}", "session_key": f"live-{index}", "status": "idle", "source": "desktop", "message_count": 0} for index in range(count)]
		return [row["id"] for row in self.rows]

	def test_live_rows_are_read_concurrently_within_the_bound_and_keep_their_order(self):
		ids = self.drafts(10)
		running, peak, activity = [0], [0], []

		async def read(connection, ref, params, *, kind):
			running[0] += 1
			peak[0] = max(peak[0], running[0])
			try:
				await asyncio.sleep(0.05)
			finally:
				running[0] -= 1
			return {"subagents": [{"status": "running"}] * int(ref.session_id.rsplit("-", 1)[1])}

		def authority_activity(authority, ref, owed, db_path):
			activity.append(ref.session_id)
			return False, False
		with patch.object(ancillary, "read", read), patch.object(backend, "authority_activity", authority_activity):
			rows = self.runtime()["sessions"]
		self.assertEqual([row["id"] for row in rows], ids)
		# Each row carries its own count: no row wrote into another's dict.
		self.assertEqual([row["running_subagents"] for row in rows], list(range(10)))
		self.assertEqual(sorted(activity), sorted(ids))
		self.assertEqual(peak[0], backend.RUNTIME_ROW_CONCURRENCY)

	def test_activity_is_read_only_after_its_own_row_was_admitted_by_the_native_read(self):
		self.drafts(6)
		events = []

		async def read(connection, ref, params, *, kind):
			index = int(ref.session_id.rsplit("-", 1)[1])
			# Uneven delays interleave the rows; odd rows are refused.
			await asyncio.sleep(0.01 * (6 - index))
			if index % 2:
				events.append(("refused", ref.session_id))
				raise AuthorityRefusal("permission_denied")
			events.append(("admitted", ref.session_id))
			return {"subagents": []}

		def authority_activity(authority, ref, owed, db_path):
			events.append(("activity", ref.session_id))
			return True, False
		with patch.object(ancillary, "read", read), patch.object(backend, "authority_activity", authority_activity):
			rows = self.runtime()["sessions"]
		self.assertEqual([row["awaiting_processes"] for row in rows], [True, None] * 3)
		self.assertEqual([(row["running_subagents"], row["compacting"]) for row in rows], [(0, False), (None, None)] * 3)
		activity = [sid for kind, sid in events if kind == "activity"]
		self.assertEqual(sorted(activity), ["live-0", "live-2", "live-4"])
		for sid in activity:
			self.assertLess(events.index(("admitted", sid)), events.index(("activity", sid)))

	def in_flight_reads(self, cancel_from):
		"""Rows whose reads hang until cancelled; ``cancel_from`` row's own read raises CancelledError instead."""
		started, pending = [], set()

		async def read(connection, ref, params, *, kind):
			started.append(ref.session_id)
			pending.add(ref.session_id)
			try:
				if ref.session_id == cancel_from:
					await asyncio.sleep(0.05)
					raise asyncio.CancelledError()
				await asyncio.sleep(30)
				return {"subagents": []}
			finally:
				pending.discard(ref.session_id)
		return read, started, pending

	def test_a_row_cancelled_while_others_are_in_flight_cancels_the_whole_request(self):
		self.drafts(6)
		read, started, pending = self.in_flight_reads("live-1")

		async def scenario():
			with self.assertRaises(asyncio.CancelledError):
				await backend.native_runtime(SimpleNamespace(state=SimpleNamespace()), "exact-profile")
			for _ in range(3):
				await asyncio.sleep(0)
			return set(pending)
		with patch.object(ancillary, "read", read), patch.object(backend, "authority_activity", side_effect=AssertionError("no activity")):
			left = asyncio.run(asyncio.wait_for(scenario(), 5))
		self.assertEqual(left, set(), "no row keeps reading after the request failed")
		self.assertIn("live-1", started)

	def test_cancelling_the_request_cancels_every_row_in_flight(self):
		self.drafts(6)
		read, started, pending = self.in_flight_reads(None)

		async def scenario():
			task = asyncio.ensure_future(backend.native_runtime(SimpleNamespace(state=SimpleNamespace()), "exact-profile"))
			while not started:
				await asyncio.sleep(0.01)
			await asyncio.sleep(0.05)
			task.cancel()
			with self.assertRaises(asyncio.CancelledError):
				await task
			for _ in range(3):
				await asyncio.sleep(0)
			return set(pending)
		with patch.object(ancillary, "read", read), patch.object(backend, "authority_activity", side_effect=AssertionError("no activity")):
			left = asyncio.run(asyncio.wait_for(scenario(), 5))
		self.assertEqual(left, set())
		self.assertTrue(started)

	def test_four_activities_are_admitted_at_once_while_the_first_is_still_held(self):
		self.drafts(10)
		held, first_wave, release = [], [], asyncio.Event()
		real = asyncio.to_thread

		async def read(connection, ref, params, *, kind):
			return {"subagents": []}

		async def to_thread(fn, *args, **kwargs):
			if fn is not backend.authority_activity:
				return await real(fn, *args, **kwargs)
			held.append(args[1].session_id)
			if len(held) == 1:
				# Every row able to start has run once by the time this callback runs: the semaphore holds the others.
				def snapshot():
					first_wave.extend(held)
					release.set()
				asyncio.get_running_loop().call_soon(snapshot)
			await release.wait()
			return False, False
		with patch.object(ancillary, "read", read), patch.object(asyncio, "to_thread", to_thread):
			self.runtime()
		# The specified bound, written out rather than read from the constant it checks.
		self.assertEqual(len(first_wave), 4, first_wave)

	def unwinding_rows(self, request_failure):
		"""Eight rows whose reads hang; once four have started, the request fails (``request_failure`` is "row": live-0 raises a BaseException, "parent": the request itself is cancelled). live-1's cancellation cleanup suspends until the test releases it."""
		self.drafts(8)
		started, done, second_cancel = [], [], []
		failed, cleanup, cleaning = asyncio.Event(), asyncio.Event(), asyncio.Event()
		request = []

		class Abort(BaseException):
			pass

		async def read(connection, ref, params, *, kind):
			sid = ref.session_id
			started.append(sid)
			if len(started) == 4:
				if request_failure == "parent":
					asyncio.get_running_loop().call_soon(request[0].cancel)
				else:
					failed.set()
			try:
				if sid == "live-0" and request_failure == "row":
					await failed.wait()
					raise Abort()
				await asyncio.Future()
			except asyncio.CancelledError:
				if sid == "live-1":
					cleaning.set()
					try:
						await cleanup.wait()
					except asyncio.CancelledError:
						second_cancel.append(sid)
						await cleanup.wait()
				raise
			finally:
				done.append(sid)

		def rows_left():
			return [task for task in asyncio.all_tasks() if task.get_coro().__qualname__.endswith("native_runtime.<locals>.project")]

		async def scenario():
			boundary = []

			async def call():
				try:
					await backend.native_runtime(SimpleNamespace(state=SimpleNamespace()), "exact-profile")
				except (Abort, asyncio.CancelledError) as error:
					# Observed where the request ends, before the loop runs anything else.
					boundary.append((type(error).__name__, len(rows_left()), sorted(set(started) - set(done))))
					raise
			request.append(asyncio.ensure_future(call()))
			await cleaning.wait()
			for _ in range(5):
				await asyncio.sleep(0)
			# The cleanup still waits: the request must not have ended ahead of it.
			ended_early = request[0].done()
			cleanup.set()
			with self.assertRaises((Abort, asyncio.CancelledError)):
				await request[0]
			return ended_early, boundary
		with patch.object(ancillary, "read", read), patch.object(backend, "authority_activity", side_effect=AssertionError("no activity")):
			ended_early, boundary = asyncio.run(asyncio.wait_for(scenario(), 5))
		return ended_early, boundary, second_cancel

	def test_a_fatal_row_ends_the_request_only_after_every_other_row_finished_unwinding(self):
		ended_early, boundary, second_cancel = self.unwinding_rows("row")
		self.assertEqual((ended_early, boundary, second_cancel), (False, [("Abort", 0, [])], []))

	def test_a_cancelled_request_ends_only_after_every_row_finished_unwinding_and_cancels_none_twice(self):
		ended_early, boundary, second_cancel = self.unwinding_rows("parent")
		self.assertEqual((ended_early, boundary, second_cancel), (False, [("CancelledError", 0, [])], []))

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
		# On Hermes 0.23.3 the retired legacy retirement module made every authority-backed /runtime poll a 503 native_runtime_unavailable; the route itself is exercised here, not only its reader.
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

	def test_authority_actor_store_and_native_grant_must_match_exact_home_before_read(self):
		for mismatch in ("actor", "authority", "store", "grant", "capabilities"):
			with self.subTest(mismatch=mismatch):
				foreign = str(self.home / "foreign")
				actor = self.actor
				authority = SimpleNamespace(**vars(self.authority))
				request = SimpleNamespace(state=SimpleNamespace())
				if mismatch == "actor":
					actor = SessionActor("owner", foreign, frozenset({"session:read"}), "http")
				elif mismatch == "authority":
					authority.profile_id = foreign
				elif mismatch == "store":
					authority.persistence = SimpleNamespace(scope=profile_scope(home=Path(foreign)))
				elif mismatch == "grant":
					request.state.native_http_principal = {"profile_id": foreign}
				else:
					actor = SessionActor("owner", str(self.home), frozenset({"session:control"}), "http")
				with patch("hermes_cli.web_server_sessions._session_mutation_context", return_value=(authority, actor)), patch("gateway.session_active_list.active_list", AsyncMock()) as read:
					with self.assertRaises(backend.HTTPException) as exc:
						asyncio.run(backend.native_runtime(request, "exact-profile"))
					self.assertEqual((exc.exception.status_code, exc.exception.detail), (403, "permission_denied" if mismatch == "capabilities" else "profile_mismatch"))
					read.assert_not_called()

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
		# A notify process as the gateway tracks it: registered in the registry and, while its completion is owed, in the runner's live watcher set.
		process = ProcessSession(id=name, command="private-" + name, owner_task_id=owner, session_key=route, started_at=1, notify_on_complete=True, **fields)
		self.processes[name] = process
		if watched:
			self.watchers.add(name)
		return process

	def point_at(self, sid):
		# The live conversation now runs as sid on the same route, its agent evicted.
		self.rows[:] = [{"id": sid, "session_key": sid, "status": "idle", "source": "cli"}]
		self.authority.sessions = {sid: self.live}
		self.entry.session_id = sid
		self.authority.agent = lambda ref: None
		self.authority.authorize = lambda actor, ref, capability: self.assertEqual((ref.session_id, capability), (sid, "session:read"))

	def test_owed_completions_follow_the_gateway_process_watchers(self):
		self.parent._process_owner_task_ids = {"pre-compression-task"}
		self.assertEqual(self.activity(), (False, False))
		# A completion already delivered (or never watched) is owed nothing, running or not.
		build = self.process("proc_build", "durable", watched=False)
		self.assertEqual(self.activity(), (False, False))
		self.watchers.add("proc_build")
		self.assertEqual(self.activity(), (True, False))
		self.assertNotIn("private-", str(self.runtime()))
		# Exited, its follow-up turn not admitted yet: the watcher still owes it.
		build.exited = True
		build._completion_event.set()
		self.assertEqual(self.activity(), (True, False))
		self.watchers.discard("proc_build")
		self.assertEqual(self.activity(), (False, False))
		# Owned through a task id the live agent recorded before compression rotated its session id.
		self.process("proc_rotated", "pre-compression-task")
		self.assertEqual(self.activity(), (True, False))
		self.watchers.discard("proc_rotated")
		# Another owner, or the same session id on another profile's route, lends nothing.
		self.process("proc_other", "someone-else")
		self.process("proc_foreign", "durable", route="other-profile-route")
		self.assertEqual(self.activity(), (False, False))
		# A watch-only process delivers a turn only on a match: the gateway arms no watcher for it.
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
