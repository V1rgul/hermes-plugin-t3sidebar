
from contextlib import closing
from concurrent.futures import ThreadPoolExecutor
import importlib
import importlib.util
import json
from pathlib import Path
import queue
import sqlite3
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
from typing import Any
import unittest
from unittest.mock import patch

from native_fixture import NativeWriter, native_fixture


ROOT = Path(__file__).resolve().parents[1]
# A real deadline only guards against a hang: under concurrent load a worker can take seconds to be scheduled.
HANG_GUARD_S = 60
SPEC = importlib.util.spec_from_file_location("t3sidebar_hook_test", ROOT / "__init__.py", submodule_search_locations=[str(ROOT)])
assert SPEC is not None and SPEC.loader is not None
plugin = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = plugin
SPEC.loader.exec_module(plugin)
hooks = importlib.import_module("t3sidebar_hook_test.completion_hooks")
CompletionStore = importlib.import_module("t3sidebar_hook_test.completion_state").CompletionStore
API_SPEC = importlib.util.spec_from_file_location("t3sidebar_hook_test_api", ROOT / "dashboard/plugin_api.py")
assert API_SPEC is not None and API_SPEC.loader is not None


def sidebar_api():
	"""The dashboard owns the metadata schema the hooks write to; load it only where the native runtime is present."""
	assert API_SPEC is not None and API_SPEC.loader is not None
	if API_SPEC.name not in sys.modules:
		module = importlib.util.module_from_spec(API_SPEC)
		sys.modules[API_SPEC.name] = module
		API_SPEC.loader.exec_module(module)
	return sys.modules[API_SPEC.name]


class CompletionHookTests(unittest.TestCase):
	def setUp(self):
		try:
			from hermes_constants import set_hermes_home_override, reset_hermes_home_override
			from hermes_cli.plugins import PluginContext, PluginManager, PluginManifest
		except ImportError as exc:
			self.skipTest(f"Native Hermes test runtime unavailable: {exc}")
		self.temp = tempfile.TemporaryDirectory(prefix="t3sidebar-native-hooks-")
		self.addCleanup(self.temp.cleanup)
		self.home = Path(self.temp.name).resolve()
		self.token = set_hermes_home_override(self.home)
		self.addCleanup(reset_hermes_home_override, self.token)
		self.db = native_fixture(self.home / "state.db")
		self.addCleanup(self.db.close)
		self.db.create_session("human", "cli")
		self.manager = PluginManager(scope_key=str(self.home))
		self.context = PluginContext(PluginManifest(name="hermes-t3sidebar", path=str(ROOT)), self.manager)
		plugin.register(self.context)
		self.observer = getattr(self.manager._hooks["on_session_end"][0], "__self__")
		self.addCleanup(self.manager.unload, self.context.manifest)
		self.timeout_patch = patch("hermes_cli.plugins._resolve_hook_callback_timeout", return_value=HANG_GUARD_S)
		self.timeout_patch.start()
		self.addCleanup(self.timeout_patch.stop)
		self.ledger_path = self.home / "plugin-data/hermes-t3sidebar/state.sqlite3"

	def payload(self, session="human", turn="human:task:turn1", **updates) -> dict[str, Any]:
		result: dict[str, Any] = dict(session_id=session, task_id="task", turn_id=turn, platform="cli", model="test-model", telemetry_schema_version=1)
		result.update(updates)
		return result

	def begin(self, session="human", turn="human:task:turn1", **updates):
		return self.manager.invoke_hook("pre_llm_call", **self.payload(session, turn, **updates))

	def end(self, session="human", turn="human:task:turn1", **updates):
		payload = self.payload(session, turn, completed=True, failed=False, interrupted=False, turn_exit_reason="text_response(stop)")
		payload.update(updates)
		return self.manager.invoke_hook("on_session_end", **payload)

	def markers(self):
		if not self.ledger_path.exists():
			return {}
		with closing(sqlite3.connect(self.ledger_path)) as connection:
			return CompletionStore.read(connection)

	def runs(self):
		if not self.ledger_path.exists():
			return {}
		with closing(sqlite3.connect(self.ledger_path)) as connection:
			try:
				return CompletionStore.read_runs(connection, 0)
			except sqlite3.OperationalError:
				return {}

	def pin_epoch(self, start=1800000000.0):
		epoch = SimpleNamespace(now=start)
		clock = lambda: epoch.now
		for patcher in (patch.object(hooks, "time", SimpleNamespace(time=clock)), patch.object(self.observer.store, "clock", clock),
				patch.object(self.observer, "clock", lambda: epoch.now - start)):
			patcher.start()
			self.addCleanup(patcher.stop)
		return epoch

	def delegate(self, name="deleg_1", session="human", state="running", owner="parent_session_id", delivery="pending", home=None, at=None):
		at = time.time() if at is None else at
		with closing(sqlite3.connect((home or self.home) / "state.db")) as connection:
			connection.execute(f"INSERT INTO async_delegations (delegation_id, origin_session, {owner}, state, dispatched_at, updated_at, delivery_state) VALUES (?, '', ?, ?, ?, ?, ?)", (name, session, state, at, at, delivery))
			connection.commit()

	def clear_delegation(self, name):
		with closing(sqlite3.connect(self.home / "state.db")) as connection, connection:
			connection.execute("DELETE FROM async_delegations WHERE delegation_id = ?", (name,))

	def owe(self, name="waiting", unit="waiting-unit", state="resumable", home=None, **fields):
		# An automatic-resume promise outlives its silently delivered unit: the scheduler still owes the parent a result or failure.
		from agent.subagents.resumable import AUTO_AT, _upsert
		record = dict(owners=["human"], auto_promised=True, resume_mode=AUTO_AT, next_attempt_at=time.time() + 3600, unit_id=unit)
		record.update(fields)
		with closing(NativeWriter((home or self.home) / "state.db")) as db:
			ledger = db.store.coordination
			self.assertTrue(_upsert(ledger, name, record, state=state, pinned=False, expires_at=time.time() + 3600, expected=ledger.get_subagent(subagent_id=name)))

	def test_registered_hooks_are_native_observers_only(self):
		self.assertEqual(set(self.manager._hooks), {"pre_llm_call", "on_session_end", "on_human_input_resolved"})
		self.assertEqual(self.manager._middleware, {})
		self.assertEqual(self.manager._plugin_tool_names, set())

	def test_native_pre_turn_helper_supplies_matching_turn_receipt(self):
		from agent.turn_context import _collect_pre_llm_call_context
		agent = SimpleNamespace(session_id="human", model="test", platform="cli")
		with patch("hermes_cli.lifecycle.invoke_hook", self.manager.invoke_hook):
			context = _collect_pre_llm_call_context(agent, effective_task_id="task", turn_id="native-turn", original_user_message="ignored", messages=[], conversation_history=[])
		self.assertEqual(context, "")
		self.end(turn="native-turn")
		self.assertEqual(self.markers()["human"]["done_token"], "native-turn")

	def test_native_early_return_records_only_successful_codex_turns(self):
		from agent.turn_context import _collect_pre_llm_call_context
		from agent.turn_observer_lifecycle import observe_turn_completion

		agent = SimpleNamespace(session_id="human", model="test", platform="cli", api_mode="codex_app_server")
		for turn, result in [("failed", {"completed": False, "error": "fixture"}), ("success", {"completed": True})]:
			with patch("hermes_cli.lifecycle.invoke_hook", self.manager.invoke_hook), observe_turn_completion(agent) as observation:
				_collect_pre_llm_call_context(agent, effective_task_id="task", turn_id=turn, original_user_message="fixture", messages=[], conversation_history=[])
				observation.result = result
			self.assertEqual(self.markers().get("human", {}).get("done_token"), turn if result["completed"] else None)

	def test_success_records_without_desktop_then_dedupes_after_ack(self):
		self.assertEqual(self.begin(), [])
		self.assertEqual(self.end(), [])
		marker = self.markers()["human"]
		self.assertEqual(marker["done_token"], "human:task:turn1")
		self.assertGreater(marker["done_at"], 0)
		with closing(sqlite3.connect(self.ledger_path)) as connection:
			self.assertTrue(CompletionStore.acknowledge(connection, "human", marker["done_token"]))
			connection.commit()
		self.end()
		self.assertEqual(self.markers(), {})
		other = hooks.CompletionObserver(self.home)
		self.addCleanup(other.close)
		other.on_pre_llm_call(**self.payload())
		other.on_session_end(**self.payload(completed=True, failed=False, interrupted=False))
		self.assertEqual(self.markers(), {})
		self.begin(turn="human:task:turn2")
		self.end(turn="human:task:turn2")
		self.assertEqual(self.markers()["human"]["done_token"], "human:task:turn2")

	def test_native_pre_hook_receipt_survives_following_preflight_rotation(self):
		from agent.turn_context import _collect_pre_llm_call_context

		agent = SimpleNamespace(session_id="human", model="test", platform="cli")
		with patch("hermes_cli.lifecycle.invoke_hook", self.manager.invoke_hook):
			_collect_pre_llm_call_context(agent, effective_task_id="task", turn_id="preflight-turn", original_user_message="fixture", messages=[], conversation_history=[])
		self.assertIsNone(self.runs()["human"]["ended_at"])
		self.db.end_session("human", "compression")
		self.db.create_session("preflight-tip", "cli", parent_session_id="human")
		self.end("preflight-tip", "preflight-turn")
		self.assertEqual(self.markers()["human"]["done_token"], "preflight-turn")

	def test_native_veto_receipt_does_not_require_inference(self):
		from agent.conversation_loop import _turn_without_loop
		from agent.turn_context import _collect_pre_llm_call_context, PRE_LLM_BLOCK_EXIT_REASON

		self.context.register_hook("pre_llm_call", lambda **kwargs: {"action": "block", "message": "Blocked fixture"})
		agent = SimpleNamespace(session_id="human", model="test", platform="cli", api_mode="codex_app_server", thinking_callback=None)
		blocks = []
		with patch("hermes_cli.lifecycle.invoke_hook", self.manager.invoke_hook):
			context = _collect_pre_llm_call_context(agent, effective_task_id="task", turn_id="veto-turn", original_user_message="fixture", messages=[], conversation_history=[], blocks=blocks)
		self.assertEqual(context, "")
		self.assertEqual(blocks, ["Blocked fixture"])
		self.assertIsNone(self.runs()["human"]["ended_at"])
		state: Any = SimpleNamespace(thinking_spinner=None)
		with patch("agent.conversation_loop._finalize_from_state", return_value=None):
			_turn_without_loop(agent, state, blocks[0])
		self.assertEqual(state._turn_exit_reason, PRE_LLM_BLOCK_EXIT_REASON)
		self.end(turn="veto-turn", turn_exit_reason=state._turn_exit_reason)
		self.assertEqual({sid: marker["done_token"] for sid, marker in self.markers().items()}, {"human": "veto-turn"})

	def test_flags_must_be_present_and_exact_booleans(self):
		cases = [dict(completed=False), dict(completed=1), dict(completed=None), dict(failed=True), dict(failed=0), dict(failed=None), dict(interrupted=True), dict(interrupted=0), dict(interrupted=None)]
		for index, flags in enumerate(cases):
			with self.subTest(flags=flags):
				turn = f"flags-{index}"
				self.begin(turn=turn)
				self.end(turn=turn, **flags)
		self.assertEqual(self.markers(), {})
		for field in ("completed", "failed", "interrupted"):
			turn = "missing-" + field
			self.begin(turn=turn)
			payload = self.payload(turn=turn, completed=True, failed=False, interrupted=False)
			del payload[field]
			self.assertEqual(self.manager.invoke_hook("on_session_end", **payload), [])
		self.assertEqual(self.markers(), {})

	def test_missing_or_malformed_identity_never_falls_back(self):
		for index, updates in enumerate((dict(turn_id=None), dict(turn_id=""), dict(turn_id="bad/turn"), dict(turn_id=" x "), dict(turn_id="a" * 257), dict(session_id="../human"), dict(session_id="hum"), dict(task_id=None), dict(task_id="wrong"))):
			with self.subTest(updates=updates):
				turn = f"invalid-{index}"
				self.begin(turn=turn)
				self.end(turn=turn, **updates)
		self.end(turn="no-begin")
		self.assertEqual(self.markers(), {})

	def test_source_and_worker_platform_filters(self):
		for index, source in enumerate(("cron", "kanban", "tool", "oneshot", "subagent", "internal", "unknown", "")):
			sid = f"nonhuman-{index}"
			self.stored_session(sid, source)
			self.begin(sid, f"source-{index}")
			self.end(sid, f"source-{index}")
		for platform in ("cron", "subagent", "kanban", "internal"):
			self.begin(turn=platform, platform=platform)
			self.end(turn=platform, platform=platform)
		self.db.create_session("child", "cli", parent_session_id="human", model_config={"_delegate_from": "human"})
		self.begin("child", "child-turn")
		self.end("child", "child-turn")
		self.assertEqual(self.markers(), {})

	def stored_session(self, sid, source):
		# Older Hermes stores may have source-less rows that native creates no longer permit.
		if source:
			self.db.create_session(sid, source)
		else:
			self.db._conn.execute("INSERT INTO sessions(id, source, started_at) VALUES (?, '', ?)", (sid, time.time()))

	def test_source_changed_after_begin_is_rejected(self):
		self.begin()
		with closing(sqlite3.connect(self.home / "state.db")) as connection:
			connection.execute("UPDATE sessions SET source = 'cron' WHERE id = 'human'")
			connection.commit()
		self.end()
		self.assertEqual(self.markers(), {})

	def test_other_home_cannot_record_or_poison_begin(self):
		from hermes_constants import set_hermes_home_override, reset_hermes_home_override
		self.begin()
		other_home = self.home / "other-profile"
		other_home.mkdir()
		token = set_hermes_home_override(other_home)
		try:
			self.begin()
			self.end()
			self.assertFalse((other_home / "plugin-data").exists())
		finally:
			reset_hermes_home_override(token)
		self.assertEqual(self.markers(), {})
		self.end()
		self.assertIn("human", self.markers())

	def test_two_profile_observers_with_colliding_ids_stay_separate(self):
		from hermes_constants import set_hermes_home_override, reset_hermes_home_override
		other_home = self.home / "other-profile"
		other_home.mkdir()
		token = set_hermes_home_override(other_home)
		try:
			with closing(native_fixture(other_home / "state.db")) as db:
				db.create_session("human", "cli")
			other = hooks.CompletionObserver(other_home)
			self.addCleanup(other.close)
			other.on_pre_llm_call(**self.payload())
			self.begin()
			self.end()
			other.on_session_end(**self.payload(completed=True, failed=False, interrupted=False))
		finally:
			reset_hermes_home_override(token)
		self.assertEqual(self.markers(), {})
		self.begin()
		self.end()
		self.assertIn("human", self.markers())
		with closing(sqlite3.connect(other.store.path)) as connection:
			self.assertIn("human", CompletionStore.read(connection))

	def test_exact_alias_maps_compression_but_not_branch(self):
		self.db.end_session("human", "compression")
		self.db.create_session("human-tip", "cli", parent_session_id="human")
		self.db.create_session("branch", "cli", parent_session_id="human", model_config={"_branched_from": "human"})
		self.begin("human-tip", "compressed")
		self.end("human-tip", "compressed")
		self.assertEqual(set(self.markers()), {"human"})
		self.begin("branch", "branch-response")
		self.end("branch", "branch-response")
		self.assertEqual(set(self.markers()), {"human", "branch"})
		self.assertEqual(self.markers()["branch"]["done_token"], "branch-response")

	def test_mid_turn_compression_preserves_identity(self):
		self.begin()
		self.db.end_session("human", "compression")
		self.db.create_session("tip", "cli", parent_session_id="human")
		self.end("tip")
		self.assertEqual(set(self.markers()), {"human"})

	def test_ref_mismatch_and_substring_are_not_success(self):
		self.db.create_session("human-other", "cli")
		self.begin()
		self.end("human-other")
		self.begin("huma", "prefix")
		self.end("huma", "prefix")
		self.assertEqual(self.markers(), {})

	def test_live_dispatch_and_already_finished_dispatch_are_suppressed(self):
		epoch = self.pin_epoch()
		cases = [(state, "delivered", True) for state in ("running", "finalizing", "stalling", "unknown")]
		cases += [("completed", "delivered", False), ("completed", "pending", True)]
		for state, delivery, pending in cases:
			with self.subTest(state=state, delivery=delivery):
				turn = f"dispatch-{state}-{delivery}"
				self.begin(turn=turn)
				epoch.now += 1
				self.delegate(turn, state=state, delivery=delivery, at=epoch.now)
				self.end(turn=turn)
				self.assertEqual(self.markers(), {})
				self.assertEqual(self.runs()["human"]["pending"], pending)
			epoch.now += 1
			if delivery == "delivered":
				self.clear_delegation(turn)
		self.db.create_session("child", "cli", parent_session_id="human", model_config={"_delegate_from": "human"})
		self.begin("child", "child-result", platform="subagent")
		self.end("child", "child-result", platform="subagent")
		self.assertEqual(self.manager.invoke_hook("subagent_stop", parent_session_id="human", child_status="completed"), [])
		self.assertEqual(self.markers(), {})
		self.begin(turn="aggregation")
		self.end(turn="aggregation")
		self.assertEqual(self.markers()["human"]["done_token"], "aggregation")

	def test_existing_live_child_blocks_until_later_parent_response(self):
		self.delegate()
		self.begin()
		self.end()
		self.assertEqual(self.markers(), {})

	def test_delegation_scope_uses_compression_aliases_not_other_conversations(self):
		self.db.end_session("human", "compression")
		self.db.create_session("tip", "cli", parent_session_id="human")
		self.db.create_session("other", "cli")
		epoch = self.pin_epoch()
		self.delegate("other-child", session="other", at=epoch.now - 1)
		self.begin("tip")
		self.end("tip")
		expected = {"human": {"done_token": "human:task:turn1", "done_at": epoch.now}}
		self.assertEqual(self.markers(), expected)
		for owner in ("parent_session_id", "origin_session_id", "origin_ui_session_id"):
			with self.subTest(owner=owner):
				turn = "alias-" + owner
				epoch.now += 1
				self.begin("tip", turn)
				self.delegate(turn, session="human", owner=owner, at=epoch.now)
				self.end("tip", turn)
				self.assertEqual(self.markers(), expected)
			self.clear_delegation(turn)

	def test_observer_does_not_write_native_database(self):
		with closing(sqlite3.connect(self.home / "state.db")) as connection:
			before = "\n".join(connection.iterdump())
		self.begin()
		self.end()
		with closing(sqlite3.connect(self.home / "state.db")) as connection:
			self.assertEqual("\n".join(connection.iterdump()), before)

	def test_content_payloads_never_break_the_hook_and_are_never_retained(self):
		class ContentTrap:
			def __str__(self):
				raise AssertionError("content consumed")
			def __iter__(self):
				raise AssertionError("content consumed")
		trap = ContentTrap()
		prompt = "private-staged-fixture-prompt"
		def assert_content_free(phase):
			with closing(sqlite3.connect(self.ledger_path)) as connection:
				dump = "\n".join(connection.iterdump())
			self.assertNotIn(prompt, dump, phase)
			self.assertNotIn(prompt.encode().hex(), dump.lower(), phase)
		for turn, history in (("staged", self.staged(prompt)), ("poison", trap)):
			with self.subTest(turn=turn):
				self.begin(turn=turn, user_message=trap, conversation_history=history, result=trap)
				self.assertIsNone(self.runs()["human"]["ended_at"])
				open_receipt = repr(self.observer._receipts[("task", turn)])
				self.assertNotIn(prompt, open_receipt)
				self.assertNotIn("ContentTrap", open_receipt)
				if turn == "staged":
					assert_content_free("ledger after start")
				self.end(turn=turn, final_response=prompt if turn == "staged" else trap, result=trap, messages=trap)
				self.assertEqual(self.markers()["human"]["done_token"], turn)
				self.assertNotIn("ContentTrap", repr(self.observer._receipts))
				if turn == "staged":
					assert_content_free("ledger before acknowledgment")
					with closing(sqlite3.connect(self.ledger_path)) as connection:
						self.assertTrue(CompletionStore.acknowledge(connection, "human", turn))
						connection.commit()
					assert_content_free("ledger after acknowledgment")

	def test_unknown_schema_and_io_errors_fail_open(self):
		with patch.object(hooks, "native_snapshot", side_effect=RuntimeError("unavailable")):
			self.begin()
		self.end()
		self.assertEqual(self.markers(), {})
		self.begin(turn="write-error")
		with patch.object(self.observer.store, "record", side_effect=OSError("unwritable")) as record:
			self.end(turn="write-error")
		record.assert_called_once_with("human", "write-error", current_only=True)
		self.assertEqual(self.markers(), {})
		with closing(sqlite3.connect(self.home / "state.db")) as connection:
			connection.execute("DROP TABLE async_delegations")
			connection.commit()
		self.begin(turn="unknown-schema")
		self.end(turn="unknown-schema")
		self.assertEqual(self.markers(), {})

	def test_late_begin_cannot_rearm_ended_turn(self):
		entered, release = threading.Event(), threading.Event()
		snapshot = hooks.native_snapshot(self.home, "human")
		def delayed(*args, **kwargs):
			entered.set()
			self.assertTrue(release.wait(HANG_GUARD_S))
			return snapshot
		with patch.object(hooks, "native_snapshot", side_effect=delayed):
			from contextvars import copy_context
			with ThreadPoolExecutor(max_workers=1) as executor:
				future = executor.submit(copy_context().run, self.observer.on_pre_llm_call, **self.payload())
				self.assertTrue(entered.wait(HANG_GUARD_S))
				self.assertIsNone(self.observer.on_session_end(**self.payload(completed=True, failed=False, interrupted=False)))
				release.set()
				self.assertIsNone(future.result(timeout=HANG_GUARD_S))
		self.end()
		self.assertEqual(self.markers(), {})
		self.assertEqual(self.runs(), {})

	def test_turn_start_is_recorded_for_the_root_and_every_outcome_ends_it(self):
		for index, outcome in enumerate((dict(), dict(completed=False, failed=True), dict(completed=False, interrupted=True))):
			with self.subTest(outcome=outcome):
				before, turn = time.time(), f"timed-{index}"
				self.begin(turn=turn)
				run = self.runs()["human"]
				self.assertTrue(before <= run["started_at"] <= time.time())
				self.assertIsNone(run["ended_at"])
				self.end(turn=turn, **outcome)
				ended = self.runs()["human"]
				self.assertEqual(ended["started_at"], run["started_at"])
				self.assertTrue(run["started_at"] <= ended["ended_at"] <= time.time())

	def test_next_turn_replaces_start_and_a_late_end_of_the_previous_turn_keeps_it_open(self):
		epoch = self.pin_epoch()
		self.begin(turn="first")
		self.assertEqual(self.runs()["human"]["started_at"], 1800000000.0)
		epoch.now = 1800000001.0
		self.begin(turn="second")
		self.assertEqual(self.runs()["human"]["started_at"], 1800000001.0)
		epoch.now = 1800000002.0
		self.end(turn="first")
		self.assertEqual(self.runs(), {"human": {"started_at": 1800000001.0, "ended_at": None, "pending": False}})
		epoch.now = 1800000003.0
		self.end(turn="second")
		self.assertEqual(self.runs()["human"]["ended_at"], 1800000003.0)

	def test_wake_ups_keep_the_user_work_start_until_the_next_user_turn(self):
		start = 1800000000.0
		epoch = self.pin_epoch(start)
		self.begin(turn="user")
		self.assertEqual(self.runs()["human"]["started_at"], start)
		self.delegate(at=start + 1)
		epoch.now = start + 2
		self.end(turn="user")
		self.assertTrue(self.runs()["human"]["pending"])
		epoch.now = start + 3
		self.begin(turn="subagent-result")
		self.assertEqual(self.runs()["human"]["started_at"], start)
		with closing(sqlite3.connect(self.home / "state.db")) as connection:
			connection.execute("UPDATE async_delegations SET state = 'completed', delivery_state = 'delivered', updated_at = ?", (start + 4,))
			connection.commit()
		epoch.now = start + 5
		with patch.object(hooks, "awaits_processes", return_value=True) as awaits:
			self.end(turn="subagent-result")
		awaits.assert_called_once_with({"human", "task"})
		epoch.now = start + 6
		self.begin(turn="process-notice")
		self.assertEqual(self.runs()["human"]["started_at"], start)
		epoch.now = start + 7
		self.end(turn="process-notice")
		self.assertFalse(self.runs()["human"]["pending"])
		self.db.set_meta("heartbeat:human", json.dumps({"status": "active", "last_fired_at": start + 8}))
		epoch.now = start + 9
		self.begin(turn="heartbeat")
		self.assertEqual(self.runs()["human"]["started_at"], start)
		epoch.now = start + 10
		self.end(turn="heartbeat")
		epoch.now = start + 11
		self.begin(turn="next-user")
		self.assertEqual(self.runs()["human"]["started_at"], start + 11)

	def test_a_result_still_undelivered_continues_only_if_it_finished_during_the_turn(self):
		self.delegate("stale", state="completed")
		self.begin(turn="user")
		start = self.runs()["human"]["started_at"]
		self.delegate("fast", state="completed")
		self.end(turn="user")
		self.assertTrue(self.runs()["human"]["pending"])
		self.begin(turn="fast-result")
		self.assertEqual(self.runs()["human"]["started_at"], start)
		self.end(turn="fast-result")
		self.assertFalse(self.runs()["human"]["pending"])

	def test_in_a_gateway_a_process_is_owed_until_its_watcher_admits_the_completion_turn(self):
		# Gateway watchers deliver immediately, but the registry drains its duplicate queue every two seconds.
		from terminal_backends.process_registry import ProcessSession, process_registry

		watchers, completions = set(), queue.Queue()
		process = ProcessSession(id="proc_build", command="build", owner_task_id="task", session_key="route", started_at=1, notify_on_complete=True)
		for patcher in (patch.object(process_registry, "_running", {"proc_build": process}), patch.object(process_registry, "_finished", {}),
				patch.object(process_registry, "completion_queue", completions),
				patch.object(hooks, "gateway_runner", return_value=SimpleNamespace(_live_process_watchers=watchers))):
			patcher.start()
			self.addCleanup(patcher.stop)
		process_registry._running["proc_other"] = ProcessSession(id="proc_other", command="serve", owner_task_id="other-task", session_key="other-route", started_at=1, notify_on_complete=True)
		watchers.update({"proc_build", "proc_other"})
		start = 1800000000.0
		epoch = self.pin_epoch(start)
		self.begin(turn="user")
		epoch.now = start + 1
		self.end(turn="user")
		self.assertTrue(self.runs()["human"]["pending"])
		self.assertEqual(self.markers(), {})
		process.exited = True
		process._completion_event.set()
		completions.put({"type": "completion", "session_id": "proc_build", "owner_task_id": "task"})
		watchers.discard("proc_build")
		epoch.now = start + 2
		self.begin(turn="process-notice")
		self.assertEqual(self.runs()["human"]["started_at"], start)
		epoch.now = start + 3
		self.end(turn="process-notice")
		self.assertFalse(self.runs()["human"]["pending"])
		self.assertEqual(self.markers()["human"]["done_token"], "process-notice")
		epoch.now = start + 4
		self.begin(turn="next-user")
		self.assertEqual(self.runs()["human"]["started_at"], start + 4)
		# Outside the gateway, the queue is the delivery signal.
		with patch.object(hooks, "gateway_runner", return_value=None):
			self.assertTrue(hooks.awaits_processes({"task"}))

	def test_done_waits_for_work_that_reports_back(self):
		self.begin(turn="user")
		with patch.object(hooks, "awaits_processes", return_value=True):
			self.end(turn="user")
		self.assertEqual(self.markers(), {})
		self.begin(turn="process-notice")
		with patch.object(hooks, "awaits_processes", return_value=False):
			self.end(turn="process-notice")
		self.assertEqual(self.markers()["human"]["done_token"], "process-notice")
		self.delegate("slow")
		self.begin(turn="meanwhile")
		with closing(sqlite3.connect(self.home / "state.db")) as connection:
			connection.execute("UPDATE async_delegations SET state = 'completed', delivery_state = 'pending' WHERE delegation_id = 'slow'")
			connection.commit()
		self.end(turn="meanwhile")
		self.assertEqual(self.markers()["human"]["done_token"], "process-notice")

	def test_a_promised_automatic_resume_keeps_the_work_open_until_its_report(self):
		self.delegate("waiting-unit", state="completed", delivery="delivered")
		self.owe()
		self.begin(turn="user")
		start = self.runs()["human"]["started_at"]
		self.end(turn="user")
		self.assertEqual(self.markers(), {})
		self.assertTrue(self.runs()["human"]["pending"])
		self.owe(state="running", auto_promised=False)
		self.delegate("resumed-unit", state="completed")
		self.begin(turn="report")
		self.assertEqual(self.runs()["human"]["started_at"], start)
		with closing(sqlite3.connect(self.home / "state.db")) as connection:
			connection.execute("UPDATE async_delegations SET delivery_state = 'delivered' WHERE delegation_id = 'resumed-unit'")
			connection.commit()
		self.end(turn="report")
		self.assertEqual(self.markers()["human"]["done_token"], "report")
		self.assertFalse(self.runs()["human"]["pending"])

	def admit(self, request, principal="automation:agent:main:local:dm:human", session="human", status="queued", payload=None):
		# The session authority's own ledger row for a turn it will start once the session is free.
		with closing(sqlite3.connect(self.home / "state.db")) as connection, connection:
			connection.execute(
				"INSERT INTO session_admissions (admission_id, request_id, principal_id, target_session_id, lineage_json, "
				"payload_json, payload_digest, intent, status, owner_epoch, generation) VALUES (?, ?, ?, ?, '[]', ?, '', 'queue', ?, ?, ?)",
				(f"{principal}:{request}", request, principal, session, json.dumps(payload or {}), status,
				 1 if status == "started" else None, 1 if status == "started" else None))

	def start_admission(self, request):
		with closing(sqlite3.connect(self.home / "state.db")) as connection, connection:
			connection.execute("UPDATE session_admissions SET status = 'started', owner_epoch = 1, generation = 1 WHERE request_id = ?", (request,))

	def test_a_result_admitted_while_the_turn_runs_keeps_the_work_open_until_its_report(self):
		self.begin(turn="user")
		start = self.runs()["human"]["started_at"]
		# The fan-out finishes mid-turn: the gateway queues its wake-up and acknowledges the result at once.
		self.delegate("fan-out", state="completed", delivery="delivered")
		self.admit("fan-out-report", payload={"local_automation_v1": {"identity": json.dumps(["async_delegation", "fan-out", ""])}})
		self.end(turn="user")
		self.assertEqual(self.markers(), {})
		self.assertTrue(self.runs()["human"]["pending"])
		self.start_admission("fan-out-report")
		self.begin(turn="report")
		self.assertEqual(self.runs()["human"]["started_at"], start)
		self.end(turn="report")
		self.assertEqual(self.markers()["human"]["done_token"], "report")
		self.assertFalse(self.runs()["human"]["pending"])

	def test_a_prompt_queued_while_the_turn_runs_continues_the_same_work(self):
		self.begin(turn="user")
		start = self.runs()["human"]["started_at"]
		self.admit("follow-up", principal="uid:1001")
		self.end(turn="user")
		self.assertEqual(self.markers(), {})
		self.assertTrue(self.runs()["human"]["pending"])
		self.start_admission("follow-up")
		self.begin(turn="follow-up")
		self.assertEqual(self.runs()["human"]["started_at"], start)
		self.end(turn="follow-up")
		self.assertEqual(self.markers()["human"]["done_token"], "follow-up")

	def test_only_a_turn_still_queued_for_this_conversation_keeps_the_work_open(self):
		self.db.create_session("other", "cli")
		cases = dict(
			other_conversation=lambda: self.admit("elsewhere", principal="automation:agent:main:local:dm:other", session="other"),
			already_started=lambda: self.admit("running", status="started"),
			settled=lambda: self.admit("settled", status="terminal"),
			# Native writes these as notes without running a turn.
			cron_note=lambda: self.admit("cron", payload={"local_automation_v1": {"identity": json.dumps(["cron", "job", ""])}}),
			local_card=lambda: self.admit("local-card", payload={"local_automation_v1": {"identity": json.dumps(["plugin-card", "card", ""])}}),
			plugin_card=lambda: self.admit("card", payload={"native_text_v1": {"automation": {"identity": json.dumps(["plugin-card", "card", ""])}}}))
		for name, admit in cases.items():
			with self.subTest(name):
				with closing(sqlite3.connect(self.home / "state.db")) as connection, connection:
					connection.execute("DELETE FROM session_admissions")
				admit()
				self.begin(turn=name)
				self.end(turn=name)
				self.assertEqual(self.markers()["human"]["done_token"], name)
				self.assertFalse(self.runs()["human"]["pending"])

	def test_a_wake_queued_on_an_older_lineage_id_counts_and_stores_without_admissions_complete(self):
		self.db.end_session("human", "compression")
		self.db.create_session("tip", "cli", parent_session_id="human")
		self.admit("report")
		self.begin("tip", "user")
		self.end("tip", "user")
		self.assertEqual(self.markers(), {})
		self.assertTrue(self.runs()["human"]["pending"])
		# Hermes before the session authority has no admission ledger.
		with closing(sqlite3.connect(self.home / "state.db")) as connection, connection:
			connection.execute("DROP TABLE session_admissions")
		self.begin("tip", "older")
		self.end("tip", "older")
		self.assertEqual(self.markers()["human"]["done_token"], "older")

	def test_a_child_that_stops_with_a_promise_during_the_turn_is_still_owed_across_compression(self):
		self.db.end_session("human", "compression")
		self.db.create_session("tip", "cli", parent_session_id="human")
		self.delegate("waiting-unit")
		self.begin("tip", "user")
		with closing(sqlite3.connect(self.home / "state.db")) as connection:
			connection.execute("UPDATE async_delegations SET state = 'completed', delivery_state = 'delivered'")
			connection.commit()
		self.owe()
		self.end("tip", "user")
		self.assertEqual(self.markers(), {})
		self.assertTrue(self.runs()["human"]["pending"])

	def test_a_resume_that_starts_between_the_end_reads_is_still_seen(self):
		self.delegate("waiting-unit", state="completed", delivery="delivered")
		self.owe()
		self.begin()
		connect, started = sqlite3.connect, []
		test = self
		class Interleaved:
			def __init__(self, *args, **kwargs):
				self.connection = connect(*args, **kwargs)
			def execute(self, sql, *args):
				rows = self.connection.execute(sql, *args).fetchall()
				if sql.startswith("SELECT delegation_id, state, dispatched_at") and not started:
					# Native resume dispatch records the new unit before the run record clears the promise.
					started.append(True)
					test.delegate("resumed-unit")
					test.owe(state="running", auto_promised=False)
				return SimpleNamespace(fetchall=lambda: rows, fetchone=lambda: rows[0] if rows else None)
			def close(self):
				self.connection.close()
		with patch.object(hooks, "sqlite3", SimpleNamespace(connect=Interleaved)):
			self.end()
		self.assertEqual(started, [True])
		self.assertEqual(self.markers(), {})
		self.assertTrue(self.runs()["human"]["pending"])

	def test_every_owed_resume_state_blocks_done(self):
		from agent.subagents import auto_resume as auto
		self.delegate("waiting-unit", state="completed", delivery="delivered")
		for index, state in enumerate(("resumable", "expired", "claimed")):
			with self.subTest(state=state):
				self.owe(state="expired" if state == "expired" else "resumable")
				if state == "claimed":
					claimed, superseded = auto._claim(auto._candidates(time.time())[0], "human")
					self.assertIsNotNone(claimed, superseded)
				turn = f"owed-{index}"
				self.begin(turn=turn)
				self.end(turn=turn)
				self.assertEqual(self.markers(), {})

	def test_settled_foreign_or_other_profile_resume_debts_allow_done(self):
		from agent.subagents import auto_resume as auto
		from terminal_backends.process_registry import process_registry
		self.db.create_session("other", "cli")
		self.delegate("waiting-unit", state="completed", delivery="delivered")
		self.delegate("other-unit", session="other", state="completed", delivery="delivered")
		def cancelled():
			self.owe()
			self.assertEqual(auto.supersede_for_session(parent_session_id="human", reason="user_stop"), 1)
		def gave_up():
			self.owe()
			with patch.object(process_registry, "completion_queue", queue.Queue()):
				self.assertTrue(auto._give_up(auto._candidates(time.time(), owed_only=True)[0], auto.TURNED_OFF))
		def other_profile():
			other = self.home / "other-profile"
			other.mkdir()
			with closing(native_fixture(other / "state.db")) as db:
				db.create_session("human", "cli")
			self.delegate("waiting-unit", state="completed", delivery="delivered", home=other)
			self.owe(home=other)
		cases = dict(cancelled=cancelled, gave_up=gave_up, never_promised=lambda: self.owe(auto_promised=False),
			foreign=lambda: self.owe(unit="other-unit", owners=["other"]), other_profile=other_profile)
		for name, settle in cases.items():
			with self.subTest(name):
				with closing(sqlite3.connect(self.home / "state.db")) as connection:
					connection.execute("DELETE FROM resumable_subagents")
					connection.commit()
				settle()
				self.begin(turn=name)
				self.end(turn=name)
				self.assertEqual(self.markers()["human"]["done_token"], name)

	def test_stores_without_resume_records_complete_and_unreadable_ones_do_not(self):
		self.delegate("waiting-unit", state="completed", delivery="delivered")
		self.owe()
		with closing(sqlite3.connect(self.home / "state.db")) as connection:
			connection.execute("UPDATE resumable_subagents SET record_json = '{'")
			connection.commit()
		self.begin(turn="unreadable")
		self.end(turn="unreadable")
		self.assertEqual(self.markers(), {})
		# Hermes without automatic resume has no native record of resume debt.
		with closing(sqlite3.connect(self.home / "state.db")) as connection:
			connection.execute("DROP TABLE resumable_subagents")
			connection.commit()
		self.begin(turn="older")
		self.end(turn="older")
		self.assertEqual(self.markers()["human"]["done_token"], "older")

	def test_processes_spawned_before_compression_still_count(self):
		self.db.end_session("human", "compression")
		self.db.create_session("tip", "cli", parent_session_id="human")
		self.begin(session="tip", turn="tip-turn", task_id="tip")
		with patch.object(hooks, "awaits_processes", return_value=False) as awaits:
			self.end(session="tip", turn="tip-turn", task_id="tip")
		awaits.assert_called_once_with({"human", "tip"})

	def test_stop_does_not_carry_pending_work_into_the_next_turn(self):
		start = 1800000000.0
		epoch = self.pin_epoch(start)
		self.begin(turn="user")
		self.assertEqual(self.runs()["human"]["started_at"], start)
		self.delegate(at=start + 1)
		epoch.now = start + 2
		with patch.object(hooks, "awaits_processes", return_value=True):
			self.end(turn="user", completed=False, interrupted=True)
		self.assertFalse(self.runs()["human"]["pending"])
		epoch.now = start + 3
		self.begin(turn="next-user")
		self.assertEqual(self.runs()["human"]["started_at"], start + 3)

	def test_non_human_turns_and_timer_write_failures_never_affect_done(self):
		self.begin(turn="worker", platform="cron")
		self.assertEqual(self.runs(), {})
		with patch.object(self.observer.store, "begin_run", side_effect=OSError("unwritable")):
			self.assertEqual(self.begin(), [])
		with patch.object(self.observer.store, "end_run", side_effect=OSError("unwritable")):
			self.assertEqual(self.end(), [])
		self.assertEqual(self.runs(), {})
		self.assertEqual(self.markers()["human"]["done_token"], "human:task:turn1")

	def test_slow_begin_worker_cannot_absorb_new_finished_dispatch(self):
		start = 1800000000.0
		epoch = self.pin_epoch(start)
		entered, release = threading.Event(), threading.Event()
		native_snapshot, snapshots = hooks.native_snapshot, []
		def delayed(*args, **kwargs):
			entered.set()
			release.wait()
			snapshot = native_snapshot(*args, **kwargs)
			snapshots.append(snapshot)
			return snapshot
		with patch.object(hooks, "native_snapshot", side_effect=delayed):
			from contextvars import copy_context
			with ThreadPoolExecutor(max_workers=1) as executor:
				future = executor.submit(copy_context().run, self.observer.on_pre_llm_call, **self.payload())
				try:
					self.assertTrue(entered.wait(30), "begin did not reach the native snapshot")
					# A timed-out hook can outlive native tool admission.
					epoch.now = start + 1
					self.delegate(state="completed", at=epoch.now)
				finally:
					release.set()
				future.result(timeout=30)
		self.assertEqual([getattr(snapshot, "root", None) for snapshot in snapshots], ["human"])
		self.assertEqual(self.runs(), {"human": {"started_at": start, "ended_at": None, "pending": False}})
		epoch.now = start + 2
		self.end()
		self.assertEqual(self.markers(), {})
		self.assertEqual(self.runs(), {"human": {"started_at": start, "ended_at": start + 2, "pending": True}})

	def archive(self, session="human"):
		self.assertTrue(self.db.set_session_archived(session, True, notify=False))

	def native_flags(self):
		with closing(sqlite3.connect(self.home / "state.db")) as connection:
			return dict(connection.execute("SELECT id, archived FROM sessions"))

	def test_plain_view_and_resume_notifications_leave_archived_history_untouched(self):
		self.archive()
		with closing(sqlite3.connect(self.home / "state.db")) as connection:
			before = "\n".join(connection.iterdump())
		self.assertTrue(hooks.native_snapshot(self.home, "human").archived)
		self.assertEqual(self.manager.invoke_hook("on_session_start", **self.payload()), [])
		self.assertEqual(self.manager.invoke_hook("session:resume", **self.payload()), [])
		with closing(sqlite3.connect(self.home / "state.db")) as connection:
			self.assertEqual("\n".join(connection.iterdump()), before)
		self.assertEqual(self.native_flags(), {"human": 1})
		self.assertEqual(self.markers(), {})

	def test_real_native_pre_turn_restores_without_history_or_recency_changes(self):
		from agent.turn_context import _collect_pre_llm_call_context
		from persistence.sqlite.conversation.sessions import SQLiteSessionRepository
		self.db.append_message("human", "user", "Existing scratch history")
		self.db.append_message("human", "assistant", "Existing scratch reply")
		self.db.set_session_pinned("human", True)
		self.db.set_session_read("human", True)
		self.db.set_session_hidden("human", True)
		self.archive()
		with closing(sqlite3.connect(self.home / "state.db")) as connection:
			connection.execute("UPDATE sessions SET archived = 0 WHERE id = 'human'")
			expected = "\n".join(connection.iterdump())
			connection.rollback()
		agent = SimpleNamespace(session_id="human", model="test", platform="cli")
		with patch.object(SQLiteSessionRepository, "get", side_effect=AssertionError("history read")):
			with patch("hermes_cli.lifecycle.invoke_hook", self.manager.invoke_hook):
				context = _collect_pre_llm_call_context(agent, effective_task_id="task", turn_id="resumed-turn", original_user_message="new real activity", messages=[], conversation_history=[])
		self.assertEqual(context, "")
		self.assertEqual(self.native_flags(), {"human": 0})
		with closing(sqlite3.connect(self.home / "state.db")) as connection:
			self.assertEqual("\n".join(connection.iterdump()), expected)
		self.assertEqual(self.markers(), {})
		self.end(turn="resumed-turn")
		self.assertEqual(self.markers()["human"]["done_token"], "resumed-turn")

	def test_restore_compression_lineage_without_touching_other_sessions(self):
		self.db.end_session("human", "compression")
		self.db.create_session("tip", "cli", parent_session_id="human")
		self.db.end_session("tip", "compression")
		self.db.create_session("tip2", "cli", parent_session_id="tip")
		self.db.create_session("human-other", "cli")
		self.archive()
		self.archive("human-other")
		self.begin("tip2")
		self.assertEqual(self.native_flags(), {"human": 0, "tip": 0, "tip2": 0, "human-other": 1})
		self.end("tip2")
		self.assertEqual(set(self.markers()), {"human"})

	def test_independent_branch_reset_and_delegate_do_not_restore_parent(self):
		self.archive()
		for marker in ("_branched_from", "_reset_from", "_delegate_from"):
			sid = "fork-" + marker
			self.db.create_session(sid, "cli", parent_session_id="human", model_config={marker: "human"})
			self.archive(sid)
			self.begin(sid, sid)
			self.end(sid, sid)
			self.assertEqual(self.native_flags()["human"], 1)
			self.assertEqual(self.native_flags()[sid], int(marker == "_delegate_from"))
		self.assertNotIn("human", self.markers())

	def test_restore_compressed_conversation_keeps_independent_forks_archived(self):
		self.db.end_session("human", "compression")
		self.db.create_session("tip", "cli", parent_session_id="human")
		forks = {"branch": "_branched_from", "reset": "_reset_from", "delegate": "_delegate_from"}
		for sid, marker in forks.items():
			self.db.create_session(sid, "cli", parent_session_id="human", model_config={marker: "human"})
			self.archive(sid)
		self.archive()
		self.begin("tip", "tip-activity")
		self.assertEqual(self.native_flags(), {"human": 0, "tip": 0, **{sid: 1 for sid in forks}})
		self.end("tip", "tip-activity")
		self.assertEqual(set(self.markers()), {"human"})

	def test_archived_end_and_archive_during_turn_never_record_done(self):
		self.archive()
		self.end()
		self.assertEqual(self.native_flags(), {"human": 1})
		self.assertEqual(self.markers(), {})
		self.begin(turn="active")
		self.assertEqual(self.native_flags(), {"human": 0})
		self.archive()
		self.end(turn="active")
		self.assertEqual(self.native_flags(), {"human": 1})
		self.assertEqual(self.markers(), {})

	def test_duplicate_begin_cannot_override_a_subsequent_manual_archive(self):
		from persistence.sqlite.conversation.sessions import SQLiteSessionRepository
		self.archive()
		setter = SQLiteSessionRepository.set_archived
		calls = []
		def counted(repository, *args, **kwargs):
			calls.append((args, kwargs))
			return setter(repository, *args, **kwargs)
		with patch.object(SQLiteSessionRepository, "set_archived", counted):
			self.begin()
			self.begin()
		self.assertEqual(calls, [(("human", False), {"notify": False})])
		self.archive()
		self.begin()
		self.end()
		self.assertEqual(self.native_flags(), {"human": 1})
		self.assertEqual(self.markers(), {})

	def test_resumed_activity_restores_even_if_the_turn_later_fails(self):
		for index, flags in enumerate((dict(completed=False, failed=True), dict(completed=False, interrupted=True))):
			self.archive()
			turn = f"real-but-unsuccessful-{index}"
			self.begin(turn=turn)
			self.assertEqual(self.native_flags(), {"human": 0})
			payload = self.payload(turn=turn, completed=True, failed=False, interrupted=False)
			payload.update(flags)
			self.manager.invoke_hook("on_session_end", **payload)
			self.assertEqual(self.markers(), {})

	def test_archived_compression_segment_blocks_done_even_if_root_is_visible(self):
		self.db.end_session("human", "compression")
		self.db.create_session("tip", "cli", parent_session_id="human")
		self.begin("tip")
		with closing(sqlite3.connect(self.home / "state.db")) as connection:
			connection.execute("UPDATE sessions SET archived = 1 WHERE id = 'tip'")
			connection.commit()
		self.end("tip")
		self.assertEqual(self.markers(), {})

	def test_restore_failure_false_success_and_unverified_readback_skip_done(self):
		from persistence.conversation.sessions import ArchiveChange
		from persistence.sqlite.conversation.sessions import SQLiteSessionRepository
		for index, failure in enumerate((OSError("unwritable"), False, True)):
			self.archive()
			turn = f"restore-error-{index}"
			mock_setter = (patch.object(SQLiteSessionRepository, "set_archived", side_effect=failure)
				if isinstance(failure, Exception) else patch.object(SQLiteSessionRepository, "set_archived", return_value=ArchiveChange(changed=failure)))
			with mock_setter:
				self.assertEqual(self.begin(turn=turn), [])
			self.assertEqual(self.end(turn=turn), [])
			self.assertEqual(self.native_flags(), {"human": 1})
			self.assertEqual(self.markers(), {})

	def test_invalid_and_nonhuman_activity_cannot_restore(self):
		self.archive()
		for index, updates in enumerate((dict(session_id="hum"), dict(session_id="../human"), dict(task_id=None), dict(turn_id=None), dict(platform="cron"), dict(platform="subagent"))):
			payload = self.payload(turn=f"invalid-restore-{index}")
			payload.update(updates)
			self.observer.on_pre_llm_call(**payload)
		self.assertEqual(self.native_flags(), {"human": 1})
		for index, source in enumerate(("cron", "subagent", "internal", "unknown", "")):
			sid = f"archived-worker-{index}"
			self.stored_session(sid, source)
			self.archive(sid)
			self.begin(sid, sid)
			self.end(sid, sid)
			self.assertEqual(self.native_flags()[sid], 1)
		self.assertEqual(self.markers(), {})

	def test_restore_is_profile_home_exact_with_colliding_ids(self):
		from hermes_constants import set_hermes_home_override, reset_hermes_home_override
		self.archive()
		other_home = self.home / "another-profile"
		other_home.mkdir()
		token = set_hermes_home_override(other_home)
		try:
			with closing(native_fixture(other_home / "state.db")) as db:
				db.create_session("human", "cli")
				db.set_session_archived("human", True, notify=False)
			other = hooks.CompletionObserver(other_home)
			self.addCleanup(other.close)
			self.begin()
			self.assertEqual(self.native_flags(), {"human": 1})
			other.on_pre_llm_call(**self.payload())
			with closing(sqlite3.connect(other_home / "state.db")) as connection:
				self.assertEqual(connection.execute("SELECT archived FROM sessions WHERE id = 'human'").fetchone()[0], 0)
			self.assertEqual(self.native_flags(), {"human": 1})
		finally:
			reset_hermes_home_override(token)
		self.begin()
		self.assertEqual(self.native_flags(), {"human": 0})

	def test_late_or_duplicate_begin_cannot_restore_after_end_or_unload(self):
		from contextvars import copy_context
		for stop in ("end", "unload"):
			with self.subTest(stop=stop):
				self.archive()
				observer = hooks.CompletionObserver(self.home)
				self.addCleanup(observer.close)
				entered, release = threading.Event(), threading.Event()
				snapshot = hooks.native_snapshot(self.home, "human")
				calls = []
				def delayed(*args, **kwargs):
					calls.append(args)
					entered.set()
					self.assertTrue(release.wait(HANG_GUARD_S))
					return snapshot
				with patch.object(hooks, "native_snapshot", side_effect=delayed):
					with ThreadPoolExecutor(max_workers=1) as executor:
						future = executor.submit(copy_context().run, observer.on_pre_llm_call, **self.payload())
						self.assertTrue(entered.wait(HANG_GUARD_S))
						observer.on_pre_llm_call(**self.payload())
						if stop == "end":
							observer.on_session_end(**self.payload(completed=True, failed=False, interrupted=False))
						else:
							observer.close()
						release.set()
						self.assertIsNone(future.result(timeout=HANG_GUARD_S))
				self.assertEqual(len(calls), 1)
				self.assertEqual(self.native_flags(), {"human": 1})
				self.assertEqual(self.markers(), {})

	def test_fresh_receipts_are_not_swept_on_begin_and_end(self):
		epoch = self.pin_epoch()
		self.observer._capacity = 2
		self.begin(turn="first")
		epoch.now += self.observer._ttl
		receipts = self.observer._receipts
		with patch.object(receipts, "items", wraps=receipts.items) as sweep:
			self.begin(turn="second")
			self.end(turn="second")
			self.assertEqual(self.markers()["human"]["done_token"], "second")
			sweep.assert_not_called()

	def test_a_delayed_begin_expires_before_the_receipt_inserted_ahead_of_it(self):
		epoch = self.pin_epoch()
		self.db.create_session("other", "cli")
		self.begin(turn="recent")
		# A worker can take its timestamp before another worker acquires the lock.
		epoch.now -= 1
		self.begin("other", "delayed")
		epoch.now += self.observer._ttl + 1
		self.end("other", "delayed")
		self.assertEqual(self.markers(), {})
		self.end(turn="recent")
		self.assertIn("human", self.markers())

	def test_receipts_are_bounded_expire_and_cleanup_fences_workers(self):
		self.observer._capacity = 2
		for turn in ("one", "two", "three"):
			self.begin(turn=turn)
		self.assertEqual(len(self.observer._receipts), 2)
		self.end(turn="one")
		self.assertEqual(self.markers(), {})
		self.observer.clock = lambda: 10 ** 12
		self.end(turn="three")
		self.assertEqual(self.markers(), {})
		self.observer.close()
		self.begin(turn="after-unload")
		self.end(turn="after-unload")
		self.assertEqual(len(self.observer._receipts), 0)
		self.assertEqual(self.markers(), {})

	def organize(self, action, session="human", **fields):
		api = sidebar_api()
		return api.HermesT3SidebarStore(self.ledger_path).mutate(session, api.SessionAction(action=action, **fields))["sessions"][session]

	def organized(self, session="human"):
		return sidebar_api().HermesT3SidebarStore(self.ledger_path).state()["sessions"][session]

	def put_aside(self, how, session="human"):
		return self.organize("park", session) if how == "park" else self.organize("snooze", session, wake_at=time.time() + 3600)

	def assert_put_aside(self, how, session="human"):
		meta = self.organized(session)
		self.assertEqual((meta["state"], meta["parked_at"] is not None), ("active", True) if how == "park" else ("snoozed", False))

	def assert_resumed(self, session="human"):
		meta = self.organized(session)
		self.assertEqual((meta["state"], meta["wake_at"], meta["parked_at"], meta["woke_at"]), ("active", None, None, None))

	@staticmethod
	def staged(content, display_kind=None):
		"""What Hermes passes `pre_llm_call`: the history, then this turn's user row, not yet in SQLite."""
		current = {"role": "user", "content": content, **({"display_kind": display_kind} if display_kind else {})}
		return [{"role": "user", "content": "an earlier prompt"}, {"role": "assistant", "content": "a reply"}, current]

	def test_a_typed_prompt_ends_a_snooze_or_park_without_a_woke_marker(self):
		for index, how in enumerate(("snooze", "park")):
			with self.subTest(how=how):
				self.organize("pin")
				self.put_aside(how)
				# The last persisted row is a notice: the staged prompt, not SQLite, decides.
				self.db.append_message("human", "user", "a background report", display_kind="process_complete")
				self.begin(turn=f"typed-{index}", conversation_history=self.staged(f"typed prompt {index}"))
				self.assert_resumed()
				self.assertTrue(self.organized()["pinned"])

	def test_the_native_pre_turn_helper_passes_the_staged_prompt_that_ends_a_park(self):
		from agent.turn_context import _collect_pre_llm_call_context
		self.put_aside("park")
		agent = SimpleNamespace(session_id="human", model="test", platform="cli")
		with patch("hermes_cli.lifecycle.invoke_hook", self.manager.invoke_hook):
			_collect_pre_llm_call_context(agent, effective_task_id="task", turn_id="native-typed", original_user_message="native typed prompt",
				messages=self.staged("native typed prompt"), conversation_history=[])
		self.assert_resumed()

	def test_gateway_producer_not_plain_display_text_decides_whether_to_resume(self):
		from gateway.platforms.event import MessageEvent
		from gateway.session_context import clear_session_vars, set_session_vars

		# A gateway wake need not have a display receipt. The same text from a person must still resume the chat.
		self.put_aside("park")
		for origin in ("kanban_wake", "process_notification", "delegation_result"):
			event = MessageEvent(text="The job finished", internal=True)
			event.set_turn_origin(origin)
			tokens = set_session_vars(turn_event=event)
			try:
				self.begin(turn=origin, conversation_history=self.staged(event.text))
				self.assert_put_aside("park")
				self.end(turn=origin)
				self.assertEqual(self.markers()["human"]["done_token"], origin)
			finally:
				clear_session_vars(tokens)
		self.begin(turn="typed", conversation_history=self.staged("The job finished"))
		self.assert_resumed()

	def test_heartbeats_notices_and_delegation_results_leave_it_put_aside(self):
		from agent.conversation_compression_scaffolding import _SYNTHETIC_USER_PREFIXES
		from hermes_cli.heartbeat import HEARTBEAT_PROMPT_TEMPLATE
		turns = [self.staged("report", kind) for kind in ("internal_notification", "process_complete", "async_delegation_complete", "auto_continue")]
		turns.append([{"role": "user", "content": "recovery", "_empty_recovery_synthetic": True}])
		# Desktop's own backend sends a heartbeat tick as a plain prompt; older notices carry no display kind.
		turns += [self.staged(HEARTBEAT_PROMPT_TEMPLATE.format(interval="30m", prompt="check the build")), self.staged(f"{_SYNTHETIC_USER_PREFIXES[0]} finished")]
		for index, staged in enumerate(turns):
			for how in ("snooze", "park"):
				with self.subTest(turn=staged[-1], how=how):
					self.put_aside(how)
					self.db.append_message("human", "user", "an earlier typed prompt")
					self.begin(turn=f"synthetic-{index}-{how}", conversation_history=staged)
					self.assert_put_aside(how)

	def test_a_steer_typed_during_a_turn_ends_it_at_the_turn_end(self):
		start = 1800000000.0
		epoch = self.pin_epoch(start)
		api = sidebar_api()
		store = api.HermesT3SidebarStore
		with patch.object(api, "HermesT3SidebarStore", lambda path: store(path, lambda: epoch.now)):
			self.db.append_message("human", "user", "a steer from an earlier turn", display_kind="steer", timestamp=start - 2)
			self.put_aside("park")
			self.begin(turn="quiet", conversation_history=self.staged("report", "process_complete"))
			epoch.now = start + 1
			self.end(turn="quiet")
			self.assert_put_aside("park")
			epoch.now = start + 2
			self.begin(turn="steered", conversation_history=self.staged("report", "process_complete"))
			self.db.append_message("human", "user", "a steer", display_kind="steer", timestamp=start + 3)
			self.assert_put_aside("park")
			epoch.now = start + 4
			self.end(turn="steered")
			self.assert_resumed()

	def test_no_user_row_nonhuman_platform_or_another_session_leave_it_put_aside(self):
		self.stored_session("other", "cli")
		self.put_aside("snooze")
		self.put_aside("park", "other")
		self.begin(turn="no-row", conversation_history=[])
		self.begin(turn="cron", conversation_history=self.staged("typed"), platform="cron")
		self.assert_put_aside("snooze")
		self.begin(turn="typed", conversation_history=self.staged("typed"))
		self.assert_resumed()
		self.assert_put_aside("park", "other")

	def test_a_prompt_on_a_compression_tip_resumes_the_lineage_root(self):
		self.put_aside("park")
		self.db.end_session("human", "compression")
		self.db.create_session("tip", "cli", parent_session_id="human")
		self.begin("tip", "tip-turn", conversation_history=self.staged("continued"))
		self.assert_resumed()

	def test_only_an_answered_question_resumes(self):
		self.put_aside("park")
		answer = lambda **updates: self.manager.invoke_hook("on_human_input_resolved", **{
			"kind": "clarify", "outcome": "submitted", "request_id": "r", "session_id": "human", "session_key": "", "platform": "cli", "prompt": "", **updates})
		for updates in (dict(kind="approval"), dict(kind="sudo"), dict(kind="elicitation"), dict(outcome="cancelled"), dict(outcome="timed_out"),
				dict(outcome="undelivered"), dict(outcome="error"), dict(platform="cron"), dict(session_id="missing"), dict(session_id="../human")):
			with self.subTest(**updates):
				answer(**updates)
				self.assert_put_aside("park")
		answer()
		self.assert_resumed()

	def test_a_real_clarify_answer_resumes_through_the_native_human_input_hook(self):
		from approval.context import reset_current_observability_context, set_current_observability_context
		from tools.clarify_tool import clarify_tool
		self.put_aside("snooze")
		tokens = set_current_observability_context(session_id="human")
		try:
			with patch("hermes_cli.lifecycle.invoke_hook", self.manager.invoke_hook):
				clarify_tool([{"question": "Proceed?"}], callback=lambda questions: {"answers": {}, "outcome": "cancelled"})
				self.assert_put_aside("snooze")
				result = json.loads(clarify_tool([{"question": "Proceed?"}], callback=lambda questions: {"answers": {questions[0]["qid"]: "yes"}, "outcome": "submitted"}))
		finally:
			reset_current_observability_context(tokens)
		self.assertEqual(result["outcome"], "submitted")
		self.assert_resumed()

	def test_resume_clears_a_snooze_in_metadata_written_before_parking_existed(self):
		self.ledger_path.parent.mkdir(parents=True)
		with closing(sqlite3.connect(self.ledger_path)) as connection:
			connection.execute("""CREATE TABLE session_metadata (session_id TEXT PRIMARY KEY, state TEXT NOT NULL, settled_at REAL, wake_at REAL,
				pinned INTEGER NOT NULL, updated_at REAL NOT NULL, woke_at REAL)""")
			connection.execute("INSERT INTO session_metadata VALUES ('human', 'snoozed', NULL, 4000000000, 0, 1, NULL)")
			connection.commit()
		self.assertTrue(CompletionStore(self.ledger_path, lambda: 5.0).resume("human"))
		with closing(sqlite3.connect(self.ledger_path)) as connection:
			self.assertEqual(connection.execute("SELECT state, wake_at, updated_at FROM session_metadata").fetchall(), [("active", None, 5.0)])
		self.assertFalse(CompletionStore(self.ledger_path, lambda: 6.0).resume("human"))

	def test_resume_without_metadata_creates_nothing(self):
		self.assertFalse(CompletionStore(self.ledger_path).resume("human"))
		self.assertFalse(self.ledger_path.exists())


if __name__ == "__main__":
	unittest.main()
