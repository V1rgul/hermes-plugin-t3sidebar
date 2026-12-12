from contextlib import closing
from datetime import datetime
import hashlib
import importlib.util
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from zoneinfo import ZoneInfo


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("usage_history_test", ROOT / "usage_history.py")
assert SPEC is not None and SPEC.loader is not None
history = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(history)

PARIS = ZoneInfo("Europe/Paris")
NEW_YORK = ZoneInfo("America/New_York")
SCHEMA = """
CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, parent_session_id TEXT, title TEXT, started_at REAL NOT NULL, model_config TEXT);
CREATE TABLE messages (
	id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, tool_calls TEXT,
	reasoning TEXT, reasoning_content TEXT, tool_name TEXT, timestamp REAL NOT NULL, token_count INTEGER, active INTEGER NOT NULL DEFAULT 1,
	compacted INTEGER NOT NULL DEFAULT 0, display_kind TEXT, _compressed_summary INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_messages_session ON messages(session_id, timestamp);
CREATE TABLE session_model_usage (
	session_id TEXT NOT NULL, model TEXT NOT NULL, billing_provider TEXT NOT NULL DEFAULT '', billing_base_url TEXT NOT NULL DEFAULT '',
	billing_mode TEXT NOT NULL DEFAULT '', task TEXT NOT NULL DEFAULT '', api_call_count INTEGER NOT NULL DEFAULT 0,
	input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
	cache_write_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0, estimated_cost_usd REAL NOT NULL DEFAULT 0,
	actual_cost_usd REAL NOT NULL DEFAULT 0, cost_status TEXT, cost_source TEXT, first_seen REAL, last_seen REAL,
	PRIMARY KEY (session_id, model, billing_provider, billing_base_url, billing_mode, task)
);
"""
# Distinct per-token prices expose attribution to the wrong class.
RATES = {"input_tokens": 1e-3, "output_tokens": 4e-3, "cache_read_tokens": 1e-4, "cache_write_tokens": 2e-3}


def linear_price(provider, model, usage):
	return sum(usage[name] * rate for name, rate in RATES.items())


def local(zone, *parts):
	return datetime(*parts, tzinfo=zone).timestamp()


class Fixture:
	def __init__(self, directory):
		self.path = Path(directory) / "state.db"
		with closing(sqlite3.connect(self.path)) as conn:
			conn.executescript(SCHEMA)

	def run(self, sql, *args):
		with closing(sqlite3.connect(self.path)) as conn, conn:
			conn.execute(sql, args)

	def session(self, session_id, source="desktop", parent=None, started_at=1.0, model_config=None):
		self.run("INSERT INTO sessions (id, source, parent_session_id, started_at, model_config) VALUES (?, ?, ?, ?, ?)", session_id, source, parent, started_at, model_config)

	def message(self, session_id, role, timestamp, content="", tool_calls=None, reasoning=None, display_kind=None, compressed=0, tool_name=None):
		self.run(
			"INSERT INTO messages (session_id, role, content, tool_calls, reasoning, reasoning_content, tool_name, timestamp, display_kind, _compressed_summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			session_id, role, content, tool_calls, reasoning, reasoning, tool_name, timestamp, display_kind, compressed,
		)

	def usage(self, session_id, model, provider, first_seen, last_seen, *, task="", calls=1, input=0, output=0, cache_read=0, cache_write=0, reasoning=0):
		self.run(
			"INSERT INTO session_model_usage (session_id, model, billing_provider, task, api_call_count, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			session_id, model, provider, task, calls, input, output, cache_read, cache_write, reasoning, first_seen, last_seen,
		)


def series(payload, key, view="by_model"):
	return next(entry for entry in payload[view] if entry["key"] == key)


def daily(payload, values):
	zone = ZoneInfo(payload["tz"])
	totals = {}
	for start, value in zip(payload["buckets"], values):
		day = datetime.fromtimestamp(start, zone).date()
		totals[day] = totals.get(day, 0) + value
	return list(totals.values())


class UsageHistoryTests(unittest.TestCase):
	def setUp(self):
		history.clear_cache()
		self.tmp = tempfile.TemporaryDirectory()
		self.db = Fixture(self.tmp.name)
		self.now = local(PARIS, 2026, 10, 14, 12, 30)
		self.day = [local(PARIS, 2026, 10, day) for day in range(8, 16)]

	def tearDown(self):
		history.clear_cache()
		self.tmp.cleanup()

	def payload(self, days=7, tz="Europe/Paris", now=None, pricing=linear_price):
		return history.history_payload(self.db.path, days=days, tz=tz, now=self.now if now is None else now, pricing=pricing)

	def test_input_follows_context_and_output_follows_reply_size(self):
		first, second = self.day[5] + 3600, self.day[6] + 3600
		self.db.session("s1")
		self.db.message("s1", "user", first - 10, "u" * 9)
		self.db.message("s1", "assistant", first, "a" * 20, reasoning="r" * 10)
		self.db.message("s1", "tool", first + 1, "t" * 60)
		self.db.message("s1", "assistant", second, "", tool_calls="c" * 9)
		self.db.usage("s1", "gpt-x", "openai-codex", first, second, calls=2, input=1100, cache_read=2200, output=410, reasoning=41)
		payload = self.payload()
		entry = series(payload, "gpt-x")
		self.assertEqual(daily(payload, entry["input"])[5:7], [100, 1000])
		self.assertEqual(daily(payload, entry["cache_read"])[5:7], [200, 2000])
		self.assertEqual(daily(payload, entry["output"])[5:7], [310, 100])
		self.assertEqual(daily(payload, entry["reasoning"])[5:7], [31, 10])
		self.assertEqual(daily(payload, entry["tokens"])[5:7], [610, 3100])
		self.assertEqual(entry["label"], "gpt-x")
		self.assertEqual(entry["provider"], "openai-codex")
		self.assertAlmostEqual(daily(payload, entry["cost_usd"])[5], 100e-3 + 200e-4 + 310 * 4e-3, places=6)
		self.assertAlmostEqual(daily(payload, entry["cost_usd"])[6], 1000e-3 + 2000e-4 + 100 * 4e-3, places=6)
		self.assertEqual(payload["totals"]["tokens"], 3710)
		self.assertEqual((payload["resolution"], payload["bucket_minutes"], len(payload["buckets"])), ("60m", 60, 6 * 24 + 13))
		self.assertEqual(payload["window_end"], int(local(PARIS, 2026, 10, 14, 13)))
		self.assertTrue(payload["approximate"])
		for name in ("tokens", "input", "output", "cache_read", "cache_write", "reasoning", "cost_usd", "user_messages"):
			self.assertEqual(len(entry[name]), 6 * 24 + 13)

	def test_compaction_copies_are_counted_once(self):
		call = self.day[6] + 60
		self.db.session("s1")
		self.db.message("s1", "user", call - 5, "u" * 9)
		self.db.message("s1", "assistant", call, "a" * 20)
		# In-place compaction can reassign message row IDs.
		self.db.message("s1", "user", call - 5, "u" * 9)
		self.db.message("s1", "assistant", call, "a" * 20)
		self.db.message("s1", "assistant", call + 600, "b" * 20)
		self.db.usage("s1", "m", "p", call, call + 600, calls=2, input=40)
		payload = self.payload()
		entry = series(payload, "m")
		self.assertEqual(daily(payload, entry["input"])[6], 40)
		self.assertEqual(daily(payload, entry["user_messages"])[6], 1)
		layout = history._layouts[(str(self.db.path.resolve()), "s1")][1]
		self.assertEqual(layout[0][0][1], [0.25, 0.75])

	def test_tied_replies_share_only_prior_context_and_copies_do_not_inflate_the_next_reply(self):
		first, second = self.day[5] + 60, self.day[6] + 60
		self.db.session("s1")
		self.db.message("s1", "user", first - 5, "u" * 9)
		self.db.message("s1", "assistant", first, "a" * 30)
		self.db.message("s1", "tool", first, "t" * 50)
		self.db.message("s1", "assistant", first, "b" * 10)
		self.db.message("s1", "assistant", first, "a" * 30)
		self.db.message("s1", "assistant", second, "c" * 20)
		self.db.usage("s1", "m", "p", first, second, calls=3, input=1200, output=630)
		payload = self.payload()
		entry = series(payload, "m")
		# Both tied replies see nine bytes; the next sees all 99 distinct bytes, including the tool result.
		self.assertEqual(daily(payload, entry["input"])[5:7], [200, 1000])
		self.assertEqual(daily(payload, entry["output"])[5:7], [420, 210])

	def test_model_switch_inside_a_session(self):
		early, late = self.day[3] + 1000, self.day[5] + 1000
		self.db.session("s1")
		self.db.message("s1", "user", early - 5, "hello")
		self.db.message("s1", "assistant", early, "a" * 10)
		self.db.message("s1", "assistant", early + 100, "a" * 10)
		self.db.message("s1", "user", late - 5, "switch")
		self.db.message("s1", "assistant", late, "b" * 10)
		self.db.usage("s1", "alpha", "anthropic", early, early + 100, calls=2, input=500, output=50)
		self.db.usage("s1", "beta", "openai-codex", late, late, calls=1, input=70, output=7)
		payload = self.payload()
		alpha, beta = series(payload, "alpha"), series(payload, "beta")
		self.assertEqual(sum(alpha["input"]), 500)
		self.assertEqual(daily(payload, alpha["input"])[3], 500)
		self.assertEqual(daily(payload, beta["input"]), [0, 0, 0, 0, 0, 70, 0])
		self.assertEqual(daily(payload, alpha["user_messages"])[3], 1)
		self.assertEqual(daily(payload, beta["user_messages"])[5], 1)
		self.assertEqual([entry["key"] for entry in payload["by_provider"]], ["anthropic", "openai-codex"])

	def test_model_view_merges_one_model_across_providers(self):
		self.db.session("s1")
		times = [self.day[6] + 100, self.day[6] + 200, self.day[6] + 300]
		for timestamp in times:
			self.db.message("s1", "assistant", timestamp, "x")
		self.db.usage("s1", "gpt", "openai-codex", times[0], times[0], calls=1, input=40)
		self.db.usage("s1", "gpt", "openrouter", times[1], times[1], calls=1, input=2)
		self.db.usage("s1", "solo", "openrouter", times[2], times[2], calls=1, input=5)
		payload = self.payload()
		self.assertEqual([(entry["key"], entry["label"], entry["model"]) for entry in payload["by_model"]], [("gpt", "gpt", "gpt"), ("solo", "solo", "solo")])
		self.assertEqual([entry["provider"] for entry in payload["by_model"]], [None, "openrouter"])
		self.assertEqual(sum(series(payload, "gpt")["input"]), 42)
		self.assertEqual(sum(series(payload, "openrouter", "by_provider")["input"]), 7)

	def test_auxiliary_and_unmatched_rows_spread_evenly(self):
		self.db.session("s1")
		self.db.message("s1", "assistant", self.day[6] + 10, "main")
		self.db.usage("s1", "luna", "openai-codex", self.day[4] + 3600, self.day[6] + 3600, task="title_generation", calls=3, input=300, output=30)
		self.db.session("s2")
		self.db.usage("s2", "sol", "openai-codex", self.day[2] + 7200, self.day[3] + 7200, calls=2, input=50)
		payload = self.payload()
		self.assertEqual(daily(payload, series(payload, "luna")["input"]), [0, 0, 0, 0, 100, 100, 100])
		self.assertEqual(daily(payload, series(payload, "luna")["output"]), [0, 0, 0, 0, 10, 10, 10])
		self.assertEqual(daily(payload, series(payload, "sol")["input"]), [0, 0, 25, 25, 0, 0, 0])
		self.assertEqual(daily(payload, series(payload, "openai-codex", "by_provider")["input"]), [0, 0, 25, 25, 100, 100, 100])

	def test_message_groups_are_processed_before_the_batch_ends_even_with_empty_sessions(self):
		call = self.day[6] + 60
		for session in ("a", "b", "c", "d", "e"):
			self.db.session(session)
			self.db.usage(session, session, "p", call, call, input=10)
		for session in ("b", "d"):
			self.db.message(session, "user", call - 5, "go")
			self.db.message(session, "user", call - 5, "xx", display_kind="process_complete")
			self.db.message(session, "assistant", call, "ok")
		# The identical prompts tie on reply time. The first session and the first row ID win.
		processed_before_last_row = []
		with patch.object(history, "is_human_user_row", wraps=history.is_human_user_row) as classify:
			def observe(cursor, row):
				if row[:2] == ("d", "assistant"):
					processed_before_last_row.append(classify.called)
				return row

			reader = history._connect(self.db.path)
			reader.conn.row_factory = observe
			with patch.object(history, "_connect", return_value=reader):
				payload = self.payload()
		self.assertEqual(processed_before_last_row, [True])
		self.assertEqual(payload["totals"]["tokens"], 50)
		self.assertEqual(payload["totals"]["user_messages"], 1)
		self.assertEqual(sum(series(payload, "b")["user_messages"]), 1)

	def test_rows_straddling_the_window_keep_full_session_weights(self):
		before, inside = self.day[0] - 3600, self.day[6] + 60
		self.db.session("s1")
		self.db.message("s1", "user", before - 5, "u" * 9)
		self.db.message("s1", "assistant", before, "a" * 20)
		self.db.message("s1", "assistant", inside, "b")
		self.db.usage("s1", "m", "p", before, inside, calls=2, input=400)
		entry = series(self.payload(), "m")
		self.assertEqual(sum(entry["input"]), 300)
		self.db.session("s2")
		self.db.usage("s2", "old", "p", before - 86400 * 3, before - 86400 * 2, calls=1, input=999)
		history.clear_cache()
		self.assertNotIn("old", [entry["key"] for entry in self.payload()["by_model"]])

	def test_sub_day_buckets_follow_local_wall_clock_across_dst_in_paris_and_new_york(self):
		self.db.session("s1")
		paris_now = local(PARIS, 2026, 10, 27, 9)
		payload = self.payload(now=paris_now)
		expected = [int(local(PARIS, 2026, 10, day, hour)) for day in range(21, 27) for hour in range(24)] + [int(local(PARIS, 2026, 10, 27, hour)) for hour in range(10)]
		self.assertEqual(payload["buckets"], expected)
		self.assertEqual(payload["window_end"], int(local(PARIS, 2026, 10, 27, 10)))
		gaps = [b - a for a, b in zip(payload["buckets"], payload["buckets"][1:])]
		# On fall-back, the first 02:00 bucket spans both occurrences of the hour.
		self.assertEqual(sorted(set(gaps)), [3600, 7200])
		self.assertEqual(gaps.count(7200), 1)
		ny_now = local(NEW_YORK, 2026, 11, 3, 20)
		payload = self.payload(tz="America/New_York", now=ny_now)
		self.assertEqual(payload["buckets"][0], int(local(NEW_YORK, 2026, 10, 28)))
		self.assertEqual(payload["buckets"][-1], int(local(NEW_YORK, 2026, 11, 3, 20)))
		self.assertEqual(payload["window_end"], int(local(NEW_YORK, 2026, 11, 3, 21)))
		self.assertTrue(all(datetime.fromtimestamp(start, NEW_YORK).minute == 0 for start in payload["buckets"]))
		self.assertEqual(payload["tz"], "America/New_York")
		spring = self.payload(tz="America/New_York", now=local(NEW_YORK, 2027, 3, 16, 1), days=30)
		self.assertEqual((spring["resolution"], len(spring["buckets"])), ("360m", 29 * 4 + 1))
		self.assertEqual(spring["window_end"], int(local(NEW_YORK, 2027, 3, 16, 6)))
		self.assertIn(5 * 3600, [b - a for a, b in zip(spring["buckets"], spring["buckets"][1:])])
		quarter = self.payload(days=90, now=paris_now)
		self.assertEqual((quarter["resolution"], len(quarter["buckets"])), ("1440m", 90))
		self.assertEqual(quarter["window_end"], int(local(PARIS, 2026, 10, 28)))

	def test_bucket_edges_assign_to_the_later_bucket_and_drop_outside_points(self):
		# Cron's synthetic user rows bound individual calls; without them the intervening idle days look like agent work.
		self.db.session("s1", "cron")
		edge = self.day[3]
		for call in (edge, self.day[0] - 0.001, self.day[7]):
			self.db.message("s1", "user", call, "go")
			self.db.message("s1", "assistant", call, "x")
		self.db.usage("s1", "a", "p", edge, edge, calls=1, input=10)
		self.db.usage("s1", "b", "p", self.day[0] - 0.001, self.day[0] - 0.001, calls=1, input=10)
		self.db.usage("s1", "c", "p", self.day[7], self.day[7], calls=1, input=10)
		history.clear_cache()
		payload = self.payload(now=self.day[7] - 1)
		self.assertEqual(daily(payload, series(payload, "a")["input"]), [0, 0, 0, 10, 0, 0, 0])
		self.assertEqual(payload["buckets"][3 * 24], int(edge))
		self.assertEqual(series(payload, "a")["input"][3 * 24], 10)
		keys = [entry["key"] for entry in payload["by_model"]]
		self.assertNotIn("b", keys)
		self.assertNotIn("c", keys)

	def test_24h_mode_across_spring_forward(self):
		now = local(PARIS, 2026, 3, 29, 12, 40)
		self.db.session("s1")
		call = local(PARIS, 2026, 3, 29, 3, 15)
		self.db.message("s1", "assistant", call, "x")
		self.db.usage("s1", "m", "p", call, call, calls=1, input=5, output=1)
		payload = self.payload(days=1, now=now)
		self.assertEqual((payload["resolution"], payload["bucket_minutes"]), ("10m", 10))
		self.assertEqual(len(payload["buckets"]), 144)
		self.assertEqual(payload["window_end"], int(local(PARIS, 2026, 3, 29, 12, 50)))
		self.assertEqual(payload["buckets"][-1], int(local(PARIS, 2026, 3, 29, 12, 40)))
		self.assertEqual({b - a for a, b in zip(payload["buckets"], payload["buckets"][1:])}, {600})
		entry = series(payload, "m")
		index = payload["buckets"].index(int(local(PARIS, 2026, 3, 29, 3, 10)))
		self.assertEqual(entry["tokens"][index], 6)
		self.assertEqual(payload["buckets"][index - 1], int(local(PARIS, 2026, 3, 29, 3)))
		previous = datetime.fromtimestamp(payload["buckets"][index - 2], PARIS)
		self.assertEqual((previous.hour, previous.minute), (1, 50))
		kathmandu = ZoneInfo("Asia/Kathmandu")
		offset = history.history_payload(self.db.path, days=1, tz=kathmandu.key, now=local(kathmandu, 2026, 3, 29, 16, 27), pricing=linear_price)
		self.assertEqual(offset["buckets"][-1], local(kathmandu, 2026, 3, 29, 16, 20))

	def test_user_messages_count_only_human_rows(self):
		call = self.day[6] + 600
		for session_id, source in (("human", "desktop"), ("cron", "cron"), ("sub", "subagent"), ("kanban", "kanban"), ("tool", "tool")):
			self.db.session(session_id, source)
			self.db.message(session_id, "user", call - 60, "please do it")
			self.db.message(session_id, "assistant", call, "ok")
			self.db.usage(session_id, "m", "p", call, call, calls=1, input=1)
		self.db.message("human", "user", call - 50, "change of plan", display_kind="steer")
		self.db.message("human", "user", call - 40, "[IMPORTANT: Background process proc_1 completed normally]")
		self.db.message("human", "user", call - 30, "done", display_kind="process_complete")
		self.db.message("human", "user", call - 20, "[CONTEXT COMPACTION — REFERENCE ONLY] summary")
		self.db.message("human", "user", call - 10, "summary", compressed=1)
		self.db.message("human", "user", call - 9, "✔ [default] @default Kanban t_123 done — x")
		self.db.message("human", "user", call - 8, "[Heartbeat — recurring instruction, fires every 1h]")
		self.db.message("human", "user", call - 7, "[IMPORTANT: The user has invoked the \"plan\" skill]")
		# A continuation can copy an earlier human message verbatim.
		self.db.session("child", "desktop", parent="human")
		self.db.message("child", "user", call - 60, "please do it")
		self.db.message("child", "user", call + 100, "next question")
		self.db.message("child", "assistant", call + 200, "answer")
		self.db.usage("child", "m2", "p", call + 200, call + 200, calls=1, input=1)
		payload = self.payload()
		self.assertEqual(daily(payload, series(payload, "m")["user_messages"])[6], 3)
		self.assertEqual(daily(payload, series(payload, "m2")["user_messages"])[6], 1)
		self.assertEqual(payload["totals"]["user_messages"], 4)
		self.assertEqual(daily(payload, series(payload, "p", "by_provider")["user_messages"])[6], 4)

	def test_delegated_runs_with_interactive_sources_are_not_user_messages(self):
		call = self.day[6] + 600
		# Delegated children can inherit desktop/tui source; only the native marker distinguishes them.
		for offset, (session_id, config) in enumerate((("parent", '{"provider": "p"}'), ("delegated", '{"_delegate_from": "parent"}'), ("broken", "{not json"))):
			self.db.session(session_id, "desktop", model_config=config)
			self.db.message(session_id, "user", call - 60 - offset, f"prompt for {session_id}")
			self.db.message(session_id, "assistant", call, "ok")
			self.db.usage(session_id, "m", "p", call, call, calls=1, input=10)
		payload = self.payload()
		self.assertEqual(payload["totals"]["user_messages"], 2)
		self.assertEqual(payload["totals"]["tokens"], 30)

	def test_parallel_agents_are_the_mean_running_count_per_bucket(self):
		hour = self.day[6] + 3600
		self.db.session("parent")
		self.db.message("parent", "user", hour, "go")
		self.db.message("parent", "assistant", hour + 600, "", tool_calls="delegate")
		self.db.message("parent", "tool", hour + 1800, "result", tool_name="delegate_task")
		self.db.message("parent", "assistant", hour + 2400, "done")
		self.db.message("parent", "user", hour + 3000, "[IMPORTANT: Background process proc_1 completed normally]")
		self.db.message("parent", "assistant", hour + 3300, "", tool_calls="ask")
		self.db.message("parent", "tool", hour + 3500, "answer", tool_name="clarify")
		self.db.message("parent", "assistant", hour + 3540, "", tool_calls="run")
		self.db.message("parent", "tool", hour + 4200, "output", tool_name="terminal")
		self.db.usage("parent", "main", "p", hour + 600, hour + 3540, calls=4, input=10)
		self.db.session("child", "desktop", parent="parent", model_config='{"_delegate_from": "parent"}')
		self.db.message("child", "user", hour + 600.5, "task")
		self.db.message("child", "assistant", hour + 1200, "", tool_calls="run")
		self.db.message("child", "tool", hour + 1500, "output", tool_name="terminal")
		self.db.message("child", "assistant", hour + 1799.5, "report")
		self.db.usage("child", "sub", "p", hour + 1200, hour + 1799.5, calls=2, input=10)
		payload = self.payload()
		index = payload["buckets"].index(int(hour))
		self.assertEqual(series(payload, "main")["agents"][index:index + 2], [round(1600 / 3600, 6), round(600 / 3600, 6)])
		self.assertEqual(series(payload, "sub")["agents"][index], round(1199 / 3600, 6))
		self.assertAlmostEqual(series(payload, "p", "by_provider")["agents"][index], 2799 / 3600, places=6)
		self.assertEqual(sum(1 for value in series(payload, "p", "by_provider")["agents"] if value), 2)

	def test_parallel_agents_follow_the_model_of_each_call(self):
		early = self.day[6] + 3600
		self.db.session("s1")
		self.db.message("s1", "user", early, "hello")
		self.db.message("s1", "assistant", early + 1800, "a")
		self.db.message("s1", "user", early + 3600, "switch")
		self.db.message("s1", "assistant", early + 3600 + 900, "b")
		self.db.usage("s1", "alpha", "p", early + 1800, early + 1800, calls=1, input=500)
		self.db.usage("s1", "beta", "p", early + 4500, early + 4500, calls=1, input=10)
		payload = self.payload()
		index = payload["buckets"].index(int(early))
		self.assertEqual(series(payload, "alpha")["agents"][index:index + 2], [0.5, 0])
		self.assertEqual(series(payload, "beta")["agents"][index:index + 2], [0, 0.25])

	def test_fork_copies_count_their_agent_time_once(self):
		hour = self.day[6] + 3600
		self.db.session("b-original", started_at=hour - 1)
		self.db.message("b-original", "user", hour, "go")
		self.db.message("b-original", "assistant", hour + 600, "", tool_calls="delegate")
		self.db.message("b-original", "tool", hour + 1200, "result", tool_name="delegate_task")
		self.db.message("b-original", "assistant", hour + 1500, "", tool_calls="run")
		self.db.message("b-original", "tool", hour + 1560, "output", tool_name="terminal")
		self.db.message("b-original", "assistant", hour + 1800, "done")
		self.db.usage("b-original", "orig", "p", hour + 600, hour + 1800, calls=3, input=10)
		self.db.session("a-fork", parent="b-original", started_at=hour + 1900)
		self.db.message("a-fork", "user", hour, "go")
		self.db.message("a-fork", "assistant", hour + 600, "", tool_calls="delegate")
		self.db.message("a-fork", "assistant", hour + 1500, "", tool_calls="run")
		self.db.message("a-fork", "user", hour + 2400, "more")
		self.db.message("a-fork", "assistant", hour + 3000, "again")
		self.db.usage("a-fork", "forked", "p", hour + 3000, hour + 3000, calls=1, input=10)
		payload = self.payload()
		index = payload["buckets"].index(int(hour))
		self.assertEqual(series(payload, "orig")["agents"][index], round(1200 / 3600, 6))
		self.assertEqual(series(payload, "forked")["agents"][index], round(600 / 3600, 6))

	def test_a_steer_does_not_end_the_agent_run(self):
		hour = self.day[6] + 3600
		self.db.session("s1")
		self.db.message("s1", "user", hour, "go")
		self.db.message("s1", "assistant", hour + 600, "", tool_calls="run")
		self.db.message("s1", "user", hour + 1200, "also check the logs", display_kind="steer")
		self.db.message("s1", "tool", hour + 1800, "output", tool_name="terminal")
		self.db.message("s1", "assistant", hour + 2400, "done")
		self.db.usage("s1", "m", "p", hour + 600, hour + 2400, calls=2, input=10)
		payload = self.payload()
		self.assertEqual(series(payload, "m")["agents"][payload["buckets"].index(int(hour))], round(2400 / 3600, 6))

	def test_short_runs_survive_daily_buckets_and_both_splits_agree(self):
		start = self.day[6] + 3600
		for offset, model in enumerate(("m1", "m2")):
			session = f"s{offset}"
			self.db.session(session)
			self.db.message(session, "user", start + 100 * offset, "go")
			self.db.message(session, "assistant", start + 100 * offset + 3, "ok")
			self.db.usage(session, model, "p", start + 100 * offset + 3, start + 100 * offset + 3, calls=1, input=10)
		payload = self.payload(days=90)
		index = payload["buckets"].index(int(self.day[6]))
		models = [series(payload, model)["agents"][index] for model in ("m1", "m2")]
		self.assertTrue(all(value > 0 for value in models))
		self.assertAlmostEqual(series(payload, "p", "by_provider")["agents"][index], sum(models), delta=2e-6)

	def test_agent_peaks_are_the_most_running_at_once_per_series_and_in_total(self):
		hour = self.day[6] + 3600
		# s2 ends the instant s3 starts, so the total never reaches three; s0 ends on the bucket edge, so it leaves the next bucket alone.
		for session, model, provider, begin, end in (("s0", "m0", "r", -1800, 0), ("s1", "m1", "p", 0, 1800), ("s2", "m2", "p", 600, 1200), ("s3", "m1", "q", 1200, 4000)):
			self.db.session(session)
			self.db.message(session, "user", hour + begin, "go")
			self.db.message(session, "assistant", hour + end, "done")
			self.db.usage(session, model, provider, hour + end, hour + end, calls=1, input=10)
		payload = self.payload()
		index = payload["buckets"].index(int(hour))
		window = slice(index - 1, index + 3)
		self.assertEqual(payload["agents_peak"][window], [1, 2, 1, 0])
		self.assertEqual(series(payload, "p", "by_provider")["agents_peak"][window], [0, 2, 0, 0])
		self.assertEqual(series(payload, "r", "by_provider")["agents_peak"][window], [1, 0, 0, 0])
		self.assertEqual(series(payload, "m0")["agents_peak"][window], [1, 0, 0, 0])
		self.assertEqual(series(payload, "q", "by_provider")["agents_peak"][window], [0, 1, 1, 0])
		self.assertEqual(series(payload, "m1")["agents_peak"][window], [0, 2, 1, 0], "the same model on two providers overlaps in the model split")
		self.assertEqual(series(payload, "m2")["agents_peak"][window], [0, 1, 0, 0])
		self.assertEqual(series(payload, "p", "by_provider")["agents"][index], round(2400 / 3600, 6), "peaks leave the means unchanged")
		self.assertEqual(len(payload["agents_peak"]), len(payload["buckets"]))

	def test_unanswered_user_message_goes_to_the_dominant_main_model(self):
		call = self.day[6] + 600
		self.db.session("s1")
		self.db.message("s1", "assistant", call, "ok")
		self.db.message("s1", "user", call + 50, "still there?")
		self.db.usage("s1", "small", "p", call, call, calls=1, input=1)
		self.db.usage("s1", "big", "p", call - 9000, call - 8000, calls=1, input=100)
		self.db.usage("s1", "aux", "p", call, call, task="title_generation", calls=1, input=1000)
		payload = self.payload()
		self.assertEqual(sum(series(payload, "big")["user_messages"]), 1)
		self.assertEqual(payload["totals"]["user_messages"], 1)

	def test_pricing_maps_subscription_providers_and_reports_missing(self):
		seen = []

		def pricing(provider, model, usage):
			seen.append(provider)
			return None if model == "mystery" else linear_price(provider, model, usage)

		call = self.day[6] + 60
		self.db.session("s1")
		self.db.message("s1", "assistant", call, "x")
		self.db.usage("s1", "sol", "openai-codex", call, call, calls=1, input=10)
		self.db.usage("s1", "opus", "anthropic", call, call, calls=1, output=10)
		self.db.usage("s1", "mystery", "copilot", call, call, calls=1, input=10)
		self.db.usage("s1", "nameless", "", call, call, calls=1, input=7)
		payload = self.payload(pricing=pricing)
		self.assertIn("openai", seen)
		self.assertIn("anthropic", seen)
		self.assertIn("copilot", seen)
		self.assertNotIn("openai-codex", seen)
		self.assertIn(None, seen)
		self.assertEqual(payload["pricing_missing"], ["copilot/mystery"])
		self.assertEqual(daily(payload, series(payload, "mystery")["cost_usd"])[6], 0.0)
		self.assertAlmostEqual(daily(payload, series(payload, "sol")["cost_usd"])[6], 0.01)
		unknown = series(payload, "unknown", "by_provider")
		self.assertEqual(daily(payload, unknown["tokens"])[6], 7)
		self.assertEqual(series(payload, "nameless")["provider"], "unknown")
		self.assertAlmostEqual(payload["totals"]["cost_usd"], 0.01 + 0.04 + 0.007, places=6)

	def test_class_costs_keep_tiered_total_and_probe_proportions(self):
		def tiered(provider, model, usage):
			# The class probes must cancel the flat fee even when the whole request enters the higher tier.
			calls = usage["request_count"]
			prompt = (usage["input_tokens"] + usage["cache_read_tokens"] + usage["cache_write_tokens"]) / calls
			return linear_price(provider, model, usage) * (2 if prompt > 1500 else 1) + 0.5 * calls

		row = history._Row(("s", "m", "p", "", 2, 1000, 500, 3000, 0, 0, 1.0, 2.0))
		costs, priced = history.row_class_costs(tiered, "p", row)
		self.assertTrue(priced)
		total = tiered("p", "m", {"input_tokens": 1000, "output_tokens": 500, "cache_read_tokens": 3000, "cache_write_tokens": 0, "reasoning_tokens": 0, "request_count": 2})
		self.assertAlmostEqual(sum(costs.values()), total)
		scale = 7.6 / 6.6
		self.assertAlmostEqual(costs["input"], 2 * 1.0 * scale)
		self.assertAlmostEqual(costs["output"], 2 * 2.0 * scale)
		self.assertAlmostEqual(costs["cache_read"], 2 * 0.3 * scale)
		self.assertEqual(costs["cache_write"], 0.0)
		costs, priced = history.row_class_costs(lambda provider, model, usage: None, "p", row)
		self.assertFalse(priced)
		self.assertEqual(sum(costs.values()), 0.0)

	def test_cache_hits_until_the_data_changes(self):
		calls = []

		def counting(provider, model, usage):
			calls.append(model)
			return linear_price(provider, model, usage)

		call = self.day[6] + 60
		self.db.session("s1")
		self.db.message("s1", "assistant", call, "x")
		self.db.usage("s1", "m", "p", call, call, calls=1, input=10)
		first = self.payload(pricing=counting)
		priced = len(calls)
		self.assertGreater(priced, 0)
		later = self.payload(pricing=counting, now=self.now + 60)
		self.assertEqual(len(calls), priced)
		self.assertEqual(later["generated_at"], self.now + 60)
		self.assertEqual(later["by_model"], first["by_model"])
		self.db.run("UPDATE session_model_usage SET input_tokens = 30, last_seen = ?", call + 1)
		fresh = self.payload(pricing=counting)
		self.assertEqual(daily(fresh, series(fresh, "m")["input"])[6], 30)
		self.db.message("s1", "user", call - 5, "a new human message")
		self.assertEqual(self.payload(pricing=counting)["totals"]["user_messages"], 1)

	def test_full_layout_cache_rebuilds_only_changed_and_evicted_sessions(self):
		call = self.day[6] + 60
		for session, when in (("a", call), ("b", call), ("c", call), ("older", self.day[0] - 86400)):
			self.db.session(session)
			self.db.message(session, "assistant", when, "ok")
			self.db.usage(session, "m", "p", when, when, input=10)
		with patch.object(history, "_LAYOUT_LIMIT", 3), patch.object(history, "_layout", wraps=history._layout) as build:
			self.assertEqual(self.payload()["totals"]["tokens"], 30)
			self.db.message("a", "user", call - 5, "new")
			self.assertEqual(self.payload()["totals"]["user_messages"], 1)
			self.assertEqual(self.payload(days=30)["totals"]["tokens"], 40)
			self.assertEqual(build.call_count, 5, "three initial layouts, one replacement and one new session")
			self.payload(days=90)
			self.assertEqual(build.call_count, 6, "only one layout should have been evicted")

	def test_database_is_opened_read_only(self):
		call = self.day[6] + 60
		self.db.session("s1")
		self.db.message("s1", "user", call - 1, "hi")
		self.db.message("s1", "assistant", call, "x")
		self.db.usage("s1", "m", "p", call, call, calls=1, input=10)
		before = (hashlib.sha256(self.db.path.read_bytes()).hexdigest(), os.stat(self.db.path).st_mtime_ns, sorted(os.listdir(self.tmp.name)))
		self.payload()
		history.clear_cache()
		self.payload(days=90)
		after = (hashlib.sha256(self.db.path.read_bytes()).hexdigest(), os.stat(self.db.path).st_mtime_ns, sorted(os.listdir(self.tmp.name)))
		self.assertEqual(before, after)
		with history._connect(self.db.path) as conn:
			with self.assertRaises(sqlite3.OperationalError):
				conn.execute("INSERT INTO sessions (id, source, started_at) VALUES ('x', 'desktop', 1)")

	def test_missing_tables_and_empty_windows_are_empty(self):
		empty = Path(self.tmp.name) / "empty.db"
		with closing(sqlite3.connect(empty)) as conn:
			conn.execute("CREATE TABLE unrelated (x)")
		payload = history.history_payload(empty, days=30, tz="UTC", now=self.now, pricing=linear_price)
		self.assertEqual((payload["by_model"], payload["by_provider"], payload["pricing_missing"]), ([], [], []))
		self.assertEqual(payload["totals"], {"tokens": 0, "cost_usd": 0.0, "user_messages": 0})
		self.assertEqual(len(payload["buckets"]), 29 * 4 + 2)

	def test_rejects_bad_arguments(self):
		for days in (0, 2, 365, True, "7", 7.0):
			with self.assertRaises(ValueError):
				self.payload(days=days)
		for tz in ("Mars/Base", "", "../etc/passwd", None):
			with self.assertRaises(ValueError):
				self.payload(tz=tz)
		with self.assertRaises(ValueError):
			self.payload(now=float("nan"))

	def test_series_sorted_by_tokens_and_rounding_preserves_totals(self):
		self.db.session("s1")
		times = [self.day[index] + 100 for index in range(7)]
		for timestamp in times:
			self.db.message("s1", "assistant", timestamp, "x")
		self.db.usage("s1", "small", "p", times[0], times[-1], calls=7, input=10)
		self.db.usage("s1", "large", "q", times[0], times[-1], calls=7, input=1000)
		payload = self.payload()
		self.assertEqual([entry["key"] for entry in payload["by_model"]], ["large", "small"])
		self.assertEqual(sum(series(payload, "small")["input"]), 10)
		self.assertEqual(payload["totals"]["tokens"], 1010)
		for entry in payload["by_model"]:
			self.assertTrue(all(type(value) is int for value in entry["tokens"]))
			self.assertTrue(all(type(value) is float for value in entry["cost_usd"]))
			self.assertIsInstance(entry["model"], str)
		self.assertIsNone(payload["by_provider"][0]["model"])

	def messages_marker(self):
		with closing(sqlite3.connect(self.db.path)) as conn:
			marker = history._change_marker(conn, {"messages"})
			return marker[1], conn.execute("SELECT MAX(id), COUNT(*) FROM messages").fetchone()

	def test_the_messages_marker_reads_the_newest_id_and_the_row_count_through_every_change(self):
		self.assertEqual(self.messages_marker(), ((None, 0), (None, 0)))
		self.db.session("s1")
		for index in range(5):
			self.db.message("s1", "user", self.now - 100 + index)
		self.assertEqual(self.messages_marker(), ((5, 5), (5, 5)))
		self.db.run("DELETE FROM messages WHERE id = 2")
		self.assertEqual(self.messages_marker(), ((5, 4), (5, 4)))
		self.db.run("DELETE FROM messages WHERE id = 5")
		self.assertEqual(self.messages_marker(), ((4, 3), (4, 3)))
		self.db.run("DELETE FROM messages")
		self.assertEqual(self.messages_marker(), ((None, 0), (None, 0)))

	def test_the_messages_marker_does_not_visit_every_message(self):
		self.db.session("s1")
		with closing(sqlite3.connect(self.db.path)) as conn, conn:
			conn.executemany("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('s1', 'user', '', ?)", [(self.now - index,) for index in range(5000)])
		with closing(sqlite3.connect(self.db.path)) as conn:
			steps = [0]

			def step():
				steps[0] += 1
				return 0
			conn.set_progress_handler(step, 1)
			marker = history._change_marker(conn, {"messages"})
		self.assertEqual(marker[1], (5000, 5000))
		# A seek and b-tree count take a few dozen VM steps; a combined aggregate steps through each row.
		self.assertLess(steps[0], 200)


@unittest.skipUnless(importlib.util.find_spec("agent") is not None, "Hermes agent package not importable")
class HermesPricingTests(unittest.TestCase):
	def setUp(self):
		history.clear_cache()

	def test_codex_rows_are_priced_at_openai_list_price_per_request(self):
		from agent.usage_pricing import CanonicalUsage, estimate_usage_cost
		# The GPT-6 272K tier applies to individual requests, not to the total stored in a usage row.
		row = {"input_tokens": 1_000_000, "output_tokens": 100_000, "cache_read_tokens": 0, "cache_write_tokens": 0, "reasoning_tokens": 0, "request_count": 10}
		expected = estimate_usage_cost("gpt-6.1-sol", CanonicalUsage(input_tokens=100_000, output_tokens=10_000), provider="openai")
		self.assertIsNotNone(expected.amount_usd)
		self.assertAlmostEqual(history._hermes_price("openai", "gpt-6.1-sol", row), float(expected.amount_usd) * 10)
		self.assertIsNone(history._hermes_price("openai-codex", "gpt-6.1-sol", row))
		self.assertIsNone(history._hermes_price(None, "gpt-6.1-sol", row))


if __name__ == "__main__":
	unittest.main()
