from types import SimpleNamespace
import unittest
from unittest.mock import patch

from agent.chat_completion_wait_notice import wait_notice_text
from agent.session_activity import bound_activity_description
from agent.status_output import StatusOutputMixin
from agent.turn_api_error import interruptible_backoff_sleep
from agent.turn_recovery import compute_error_backoff
from agent.turn_recovery_autorecover import ladder_notice

from test_backend import backend


class RetryProbe(StatusOutputMixin):
	"""An agent whose retry announcements run through Hermes's own code; only the activity stamp is recorded instead of persisted."""

	def __init__(self):
		self._interrupt_requested = False
		self._last_activity_desc = ""
		self.stamps = []

	def _touch_activity(self, desc, provenance=None, force_persist=False):
		self._last_activity_desc = bound_activity_description(desc)
		self.stamps.append(self._last_activity_desc)

	def _buffer_diagnostic_status(self, message):
		pass

	def _client_log_context(self):
		return "synthetic"

	def _adopt_nous_key_before_expiry(self):
		pass


class Throttled(RuntimeError):
	response = SimpleNamespace(headers={"retry-after": "31"})


def announce_backoff(agent, *, reset=""):
	with patch("hermes_cli.anon_auth.on_free_model", return_value=False), patch("agent.turn_recovery.reset_hint", return_value=reset), patch("agent.turn_recovery.logger"):
		return compute_error_backoff(agent, Throttled("synthetic"), retry_count=1, max_retries=3, is_rate_limited=True,
			is_zai_coding_overload=False, base_url="https://invalid.example", model="fixture")


def sleep_through(agent, wait, label):
	"""Runs the real backoff sleep on a fake clock, so its 30 s heartbeat stamps without waiting."""
	clock = SimpleNamespace(now=0.0)
	fake = SimpleNamespace(time=lambda: clock.now, sleep=lambda seconds: setattr(clock, "now", clock.now + seconds))
	# Patch the clock where the API error handler's sleep is defined, including before Hermes moved it to turn_interrupt_exit.
	with patch(f"{interruptible_backoff_sleep.__module__}.time", fake):
		return interruptible_backoff_sleep(agent, wait, None, messages=[], conversation_history=None, api_call_count=1,
			abort_message="synthetic", interrupt_text="synthetic", activity_label=label)


def native_retry_stamps():
	"""Every activity stamp Hermes writes during a provider retry wait, produced by its own code."""
	agent = RetryProbe()
	announce_backoff(agent)
	announce_backoff(agent, reset="~10m")
	agent._emit_diagnostic_wait(ladder_notice(agent, wait_s=600, cycle=1, total=3))
	assert sleep_through(agent, 31, "error retry backoff (1/3)") is None
	# turn_response_check's label for invalid responses, which announce no wait notice of their own.
	assert sleep_through(agent, 31, "retry backoff (1/3)") is None
	assert sleep_through(agent, 31, "auto-recovery wait (1/3)") is None
	return agent.stamps


def agent(desc="", tool=None):
	return SimpleNamespace(_last_activity_desc=desc, _current_tool=tool)


class RetryWaits(unittest.TestCase):
	@classmethod
	def setUpClass(cls):
		cls.waiting = native_retry_stamps()[0]

	def test_every_native_retry_wait_stamp_reads_as_a_retry_wait(self):
		stamps = native_retry_stamps()
		self.assertEqual(len(stamps), 6, stamps)
		self.assertIn("rate limited — resets in ~10m", stamps[1])
		self.assertIn("(cycle 1/3)", stamps[2])
		self.assertEqual(stamps[3:], ["error retry backoff (1/3), 1s remaining", "retry backoff (1/3), 1s remaining", "auto-recovery wait (1/3), 1s remaining"])
		for stamp in stamps:
			with self.subTest(stamp=stamp):
				self.assertIs(backend.retry_waiting(agent(stamp)), True)

	def test_live_requests_and_other_activity_are_not_retry_waits(self):
		for stamp in (wait_notice_text("fixture", 45, "first_chunk"), wait_notice_text("fixture", 45, "post_chunk", ("TTFB", 30)),
				"⚠ no output from provider for 90s — reconnecting...", "empty response retry backoff (1/3), 1s remaining",
				"delegate_task: subagent 1 working", "context compression in progress", "", None):
			with self.subTest(stamp=stamp):
				self.assertIs(backend.retry_waiting(agent(stamp)), False)

	def facts(self, parent, children, *, main_turn=True, awaiting=False):
		return backend.runtime_retry(parent, main_turn, children, awaiting)

	def test_the_session_pauses_only_when_no_agent_can_progress_before_a_retry(self):
		waiting, working, delegating = agent(self.waiting), agent("calling the model"), agent("delegate_task: subagent 1 working", "delegate_task")
		cases = {
			"main waits alone": (waiting, [], True, {"retrying_main": True, "retrying_subagents": 0, "retry_paused": True}),
			"main waits, a child works": (waiting, [working], True, {"retrying_main": True, "retrying_subagents": 0, "retry_paused": False}),
			"main works, a child waits": (working, [waiting], True, {"retrying_main": False, "retrying_subagents": 1, "retry_paused": False}),
			"main blocked on its only child, which waits": (delegating, [waiting], True, {"retrying_main": False, "retrying_subagents": 1, "retry_paused": True}),
			"main blocked, one of two children waits": (delegating, [waiting, working], True, {"retrying_main": False, "retrying_subagents": 1, "retry_paused": False}),
			"main blocked, nobody waits": (delegating, [working], True, {"retrying_main": False, "retrying_subagents": 0, "retry_paused": False}),
			"no main turn, the only child waits": (working, [waiting], False, {"retrying_main": False, "retrying_subagents": 1, "retry_paused": True}),
			"no main turn, a sibling still works": (None, [waiting, working], False, {"retrying_main": False, "retrying_subagents": 1, "retry_paused": False}),
			"a stale retry stamp without a main turn": (waiting, [], False, {"retrying_main": False, "retrying_subagents": 0, "retry_paused": False}),
		}
		for name, (parent, children, main_turn, expected) in cases.items():
			with self.subTest(name):
				self.assertEqual(self.facts(parent, children, main_turn=main_turn), expected)
		concurrent = agent("executing 2 tools concurrently: delegate_task, terminal", "delegate_task, terminal")
		self.assertIs(self.facts(concurrent, [waiting])["retry_paused"], False, "another tool runs beside the delegation")

	def test_a_background_command_keeps_the_session_working_and_unknowns_make_no_claim(self):
		waiting = agent(self.waiting)
		self.assertIs(self.facts(waiting, [], awaiting=True)["retry_paused"], False)
		self.assertIsNone(self.facts(waiting, [], awaiting=None)["retry_paused"])
		self.assertIs(self.facts(agent(), [], awaiting=None)["retry_paused"], False, "nothing waits, so nothing is claimed")
		self.assertEqual(self.facts(waiting, None), {"retrying_main": True, "retrying_subagents": None, "retry_paused": None})
		self.assertEqual(self.facts(waiting, [None]), {"retrying_main": True, "retrying_subagents": None, "retry_paused": None})
		self.assertEqual(self.facts(None, []), {"retrying_main": None, "retrying_subagents": None, "retry_paused": None})
		self.assertEqual(self.facts(None, [], main_turn=False), {"retrying_main": False, "retrying_subagents": 0, "retry_paused": False})

	def test_running_children_follow_the_running_count_validation(self):
		child = agent()
		self.assertEqual(backend.running_children([{"status": "running", "agent": child}, {"status": "completed", "agent": agent()}]), [child])
		self.assertIsNone(backend.running_children(None))
		self.assertIsNone(backend.running_children([{"agent": child}]))


if __name__ == "__main__":
	unittest.main()
