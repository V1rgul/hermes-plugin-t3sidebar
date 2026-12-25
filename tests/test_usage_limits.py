
from concurrent.futures import Future
from contextlib import closing
import asyncio
import base64
import contextvars
from datetime import UTC, datetime
import importlib.util
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from weakref import ref


ROOT = Path(__file__).resolve().parents[1]
NOW = 1800000000.0
WATCHDOG_S = 30


def load_limits():
	spec = importlib.util.spec_from_file_location("t3sidebar_usage_limits_test", ROOT / "usage_limits.py")
	assert spec is not None and spec.loader is not None
	module = importlib.util.module_from_spec(spec)
	spec.loader.exec_module(module)
	return module


limits = load_limits()


def window(key, used, resets_at=None, label=None, seconds=None, scope="account", model=None):
	return {"key": key, "label": label, "window_seconds": seconds, "scope": scope, "model": model, "used_percent": used, "resets_at": resets_at}


def account(account_id, fetched_at, windows, label=None, priority: "int | None" = 0, plan: "str | None" = "Pro", banked=None, error=None):
	snapshot = None if fetched_at is None else {"fetched_at": fetched_at, "plan": plan, "banked_resets": banked, "windows": windows}
	return {"id": account_id, "label": label or f"acct-{account_id}", "priority": priority, "error": error, "snapshot": snapshot}


def codex(*accounts, error=None):
	return [{"provider": "openai-codex", "error": error, "accounts": list(accounts)}]


def dt(epoch):
	return datetime.fromtimestamp(epoch, UTC)


def compaction_fixture(store):
	old, new, session = NOW - 2250, NOW + 7200, NOW + 3600
	weekly_times = list(range(-3000, -599, 300))
	other_times = [-2850, -1650, -450]
	seats = []
	for offset, used, reset, short_used in zip(weekly_times, [10] * 3 + [0] * 3 + [33.333] * 3, [old] * 3 + [new] * 6, [40] * 6 + [50] * 3, strict=True):
		reset_fraction = .1 if offset in (-2700, -1800, -900) else .2
		seats.append(account("7ad3ca", NOW + offset + .4, [window("weekly", used, reset + reset_fraction), window("five_hour", short_used, session)], plan="prolite"))
	for offset, used in zip(other_times, (20, 25, 30)):
		seats.append(account("7c202b", NOW + offset, [window("weekly", used, new)], priority=1, plan="prolite"))
	store.record(codex(*sorted(seats, key=lambda a: a["snapshot"]["fetched_at"])), checked_at=NOW)
	wire = limits.limits_payload(store, hours=2, now=NOW)
	(provider,) = wire["providers"]
	# Give the consumer every sample at wire precision without using the compactor as the oracle.
	week = [int(NOW) + offset for offset in weekly_times]
	raw_history = [
		{"account": "7ad3ca", "window": "five_hour", "t": week, "remaining_percent": [60] * 6 + [50] * 3, "resets_at": [int(session)] * 9},
		{"account": "7ad3ca", "window": "weekly", "t": week, "remaining_percent": [90] * 3 + [100] * 3 + [66.7] * 3, "resets_at": [int(old)] * 3 + [int(new)] * 6},
		{"account": "7c202b", "window": "weekly", "t": [int(NOW) + offset for offset in other_times], "remaining_percent": [80, 75, 70], "resets_at": [int(new)] * 3},
	]
	return {"raw": {**wire, "providers": [{**provider, "history": [{**series, "plan": "prolite"} for series in raw_history]}]}, "wire": wire}


class StoreTests(unittest.TestCase):
	def setUp(self):
		self.temp = tempfile.TemporaryDirectory(prefix="t3sidebar-limits-")
		self.addCleanup(self.temp.cleanup)
		self.path = Path(self.temp.name) / "plugin-data/hermes-t3sidebar/usage-limits.sqlite3"
		self.store = limits.LimitsStore(self.path, clock=lambda: NOW)

	def rows(self):
		with closing(sqlite3.connect(self.path)) as connection:
			return connection.execute("SELECT t, account_id, window_key, error FROM limit_samples ORDER BY t, rowid").fetchall()

	def test_unchanged_fetched_at_is_not_recorded_twice(self):
		reading = codex(account("7ad3ca", NOW - 60, [window("weekly", 40.0, NOW + 1000, "Weekly", 604800)]))
		self.assertEqual(self.store.record(reading, checked_at=NOW), 1)
		self.assertEqual(self.store.record(reading, checked_at=NOW + 300), 0)
		older = codex(account("7ad3ca", NOW - 120, [window("weekly", 39.0, NOW + 1000)]))
		self.assertEqual(self.store.record(older, checked_at=NOW + 600), 0)
		newer = codex(account("7ad3ca", NOW + 250, [window("weekly", 41.0, NOW + 1000)]))
		self.assertEqual(self.store.record(newer, checked_at=NOW + 900), 1)
		self.assertEqual([row[0] for row in self.rows()], [NOW - 60, NOW + 250])

	def test_the_payload_reads_samples_extras_and_status_from_one_snapshot(self):
		self.store.record(codex(account("7ad3ca", NOW - 60, [window("weekly", 40.0, NOW + 1000)])), checked_at=NOW)
		self.store.write_status({"interval_s": 300.0, "started_at": NOW - 600, "last_run_at": NOW - 60, "last_error": None})
		connect, opened = sqlite3.connect, []

		def write_meanwhile(statement):
			if statement.startswith("SELECT provider, error FROM limit_provider_status"):
				with closing(connect(self.path, timeout=WATCHDOG_S)) as writer, writer:
					writer.execute("UPDATE limit_sampler_status SET last_error = 'store_failed:OperationalError'")

		def reader(*args, **kwargs):
			connection = connect(*args, **kwargs)
			opened.append(args)
			connection.set_trace_callback(write_meanwhile)
			return connection
		with patch.object(limits.sqlite3, "connect", reader):
			payload = limits.limits_payload(self.store, hours=24, now=NOW, sampler_status=None)
		self.assertEqual(len(opened), 1, "one reader")
		self.assertIsNone(payload["sampler"]["last_error"], "the status of the snapshot the samples came from")
		self.assertEqual(self.store.read_status()["last_error"], "store_failed:OperationalError")

	def test_multi_account_pool_payload(self):
		self.store.record(codex(
			account("7ad3ca", NOW - 100, [window("five_hour", 10.0, NOW + 3600, "Session", 18000), window("weekly", 42.0, NOW + 9000, "Weekly", 604800)],
				label="codex-pro", priority=1, banked=2),
			account("7c202b", NOW - 50, [window("weekly", 80.0, NOW + 5000, "Weekly", 604800)], label="codex-team", priority=0, banked=0),
		), checked_at=NOW)
		payload = limits.limits_payload(self.store, hours=168, now=NOW, sampler_status=None)
		(provider,) = payload["providers"]
		self.assertEqual((provider["provider"], provider["label"], provider["error"]), ("openai-codex", "OpenAI Codex", None))
		self.assertEqual([a["id"] for a in provider["accounts"]], ["7c202b", "7ad3ca"])
		second = provider["accounts"][1]
		self.assertEqual((second["label"], second["priority"], second["plan"], second["banked_resets"]), ("codex-pro", 1, "Pro", 2))
		self.assertEqual([w["key"] for w in second["windows"]], ["five_hour", "weekly"])
		self.assertEqual(second["windows"][1]["remaining_percent"], 58.0)
		self.assertEqual(provider["accounts"][0]["banked_resets"], 0)
		self.assertEqual([(h["account"], h["window"], h["t"]) for h in provider["history"]],
			[("7ad3ca", "five_hour", [NOW - 100]), ("7ad3ca", "weekly", [NOW - 100]), ("7c202b", "weekly", [NOW - 50])])

	def test_removing_a_seat_ends_its_history_without_rewriting_the_pool(self):
		kept = account("live01", NOW - 900, [window("weekly", 20)], plan="team")
		seat = account("gone01", NOW - 900, [window("weekly", 10)], plan="prolite")
		self.store.record(codex(kept, seat), checked_at=NOW - 900)
		self.store.record(codex(error="pool_unreadable"), checked_at=NOW - 800)
		self.store.record(codex(kept, account("gone01", None, [], error="timeout")), checked_at=NOW - 700)
		self.assertEqual(len(limits.limits_payload(self.store, hours=1, now=NOW)["providers"][0]["accounts"]), 2)
		self.store.record(codex(kept), checked_at=NOW - 600)
		self.store.record(codex(kept), checked_at=NOW - 300)
		(provider,) = limits.limits_payload(self.store, hours=1, now=NOW)["providers"]
		self.assertEqual([a["id"] for a in provider["accounts"]], ["live01"])
		(gone,) = [h for h in provider["history"] if h["account"] == "gone01"]
		self.assertEqual((gone["plan"], gone["remaining_percent"], gone["ended_at"]), ("prolite", [90], NOW - 600))
		self.store.record(codex(error="logged_out"), checked_at=NOW)
		(provider,) = limits.limits_payload(self.store, hours=1, now=NOW)["providers"]
		self.assertEqual((provider["auth"], provider["accounts"]), ("logged_out", []))

	def test_removal_just_inside_the_chart_keeps_the_balance_at_its_left_edge(self):
		self.store.record(codex(account("gone01", NOW - 3700, [window("weekly", 89)], plan="prolite")), checked_at=NOW - 3700)
		self.store.record(codex(account("live01", NOW - 3500, [window("weekly", 20)])), checked_at=NOW - 3500)
		(provider,) = limits.limits_payload(self.store, hours=1, now=NOW)["providers"]
		self.assertEqual([(h["t"], h["remaining_percent"], h["ended_at"]) for h in provider["history"] if h["account"] == "gone01"],
			[([NOW - 3700], [11], NOW - 3500)])
		(later,) = limits.limits_payload(self.store, hours=1, now=NOW + 300)["providers"]
		self.assertEqual([h["account"] for h in later["history"] if h["account"] == "gone01"], [])

	def test_history_tracks_plan_changes_and_windows_that_disappear_then_return(self):
		for offset, plan, key in [(900, "prolite", "weekly"), (600, "team", "weekly"), (300, "free", "w2592000"), (0, "team", "weekly")]:
			self.store.record(codex(account("seat01", NOW - offset, [window(key, 10)], plan=plan)), checked_at=NOW - offset)
		(provider,) = limits.limits_payload(self.store, hours=1, now=NOW)["providers"]
		self.assertEqual([(h["plan"], h["t"], h.get("ended_at")) for h in provider["history"] if h["window"] == "weekly"], [
			("prolite", [NOW - 900], NOW - 600), ("team", [NOW - 600], NOW - 300), ("team", [NOW], None)])

	def test_model_scoped_windows_keep_model(self):
		self.store.record([{"provider": "anthropic", "error": None, "accounts": [account("a1b2c3", NOW - 10, [
			window("weekly", 20.0, None, "Current week"), window("weekly:opus", 90.0, None, "Opus week", scope="model", model="opus"),
		])]}], checked_at=NOW)
		(provider,) = limits.limits_payload(self.store, hours=1, now=NOW)["providers"]
		opus = provider["accounts"][0]["windows"][1]
		self.assertEqual((opus["key"], opus["scope"], opus["model"]), ("weekly:opus", "model", "opus"))
		self.assertEqual([w["window_seconds"] for w in provider["accounts"][0]["windows"]], [604800, 604800])
		self.assertEqual(provider["label"], "Anthropic")

	def test_unknown_fields_stay_null(self):
		self.store.record(codex(account("7ad3ca", NOW - 10, [window("w3600", None, None)], plan=None, priority=None)), checked_at=NOW)
		(provider,) = limits.limits_payload(self.store, hours=1, now=NOW)["providers"]
		(acct,) = provider["accounts"]
		self.assertIsNone(acct["plan"])
		self.assertIsNone(acct["priority"])
		self.assertIsNone(acct["banked_resets"])
		self.assertEqual(acct["windows"], [{"key": "w3600", "label": None, "window_seconds": None, "scope": "account", "model": None,
			"used_percent": None, "remaining_percent": None, "resets_at": None}])
		self.assertEqual(provider["history"], [{"account": "7ad3ca", "window": "w3600", "plan": None, "t": [NOW - 10], "remaining_percent": [None], "resets_at": [None]}])

	def test_history_is_compacted_and_rounded_for_the_wire(self):
		fixture = compaction_fixture(self.store)
		(provider,) = fixture["wire"]["providers"]
		raw = fixture["raw"]["providers"][0]["history"]
		expected = []
		for series, keep in zip(raw, ((0, 5, 6, 8), (0, 2, 3, 5, 6, 8), (0, 1, 2)), strict=True):
			expected.append({**series, **{key: [series[key][i] for i in keep] for key in ("t", "remaining_percent", "resets_at")}})
		self.assertEqual(provider["history"], expected)
		for series in provider["history"]:
			self.assertEqual([type(value) for value in series["t"] + series["resets_at"]], [int] * (2 * len(series["t"])), series)
		weekly = next(w for w in provider["accounts"][0]["windows"] if w["key"] == "weekly")
		self.assertEqual(weekly["remaining_percent"], 100.0 - 33.333)

	def test_interleaved_history_keeps_reset_only_changes_and_equal_time_endpoints(self):
		reset = NOW + 1000
		seats = [account("7ad3ca", NOW - offset, [window("weekly", 12.31), window("five_hour", None)]) for offset in (3, 2, 1)]
		seats.append(account("7ad3ca", NOW, [window("weekly", 12.32, reset + .1), window("five_hour", None), window("weekly", 12.34, reset + .2)],
			plan="team", banked=1, error="refresh_failed"))
		self.store.record(codex(*seats), checked_at=NOW)
		(provider,) = limits.limits_payload(self.store, hours=1, now=NOW)["providers"]
		self.assertEqual(provider["history"], [
			{"account": "7ad3ca", "window": "five_hour", "plan": "Pro", "ended_at": NOW, "t": [NOW - 3, NOW - 1], "remaining_percent": [None, None], "resets_at": [None, None]},
			{"account": "7ad3ca", "window": "five_hour", "plan": "team", "t": [NOW], "remaining_percent": [None], "resets_at": [None]},
			{"account": "7ad3ca", "window": "weekly", "plan": "Pro", "ended_at": NOW, "t": [NOW - 3, NOW - 1], "remaining_percent": [87.7] * 2, "resets_at": [None, None]},
			{"account": "7ad3ca", "window": "weekly", "plan": "team", "t": [NOW, NOW], "remaining_percent": [87.7] * 2, "resets_at": [reset, reset]},
		])
		(acct,) = provider["accounts"]
		self.assertEqual((acct["plan"], acct["banked_resets"], acct["error"]), ("team", 1, "refresh_failed"))
		self.assertEqual([(w["key"], w["used_percent"], w["resets_at"]) for w in acct["windows"]],
			[("weekly", 12.32, reset + .1), ("five_hour", None, None), ("weekly", 12.34, reset + .2)])

	def test_retention_prunes_on_write(self):
		self.store.record(codex(account("7ad3ca", NOW - 36 * 86400, [window("weekly", 1.0)])), checked_at=NOW - 36 * 86400)
		self.store.record(codex(account("7ad3ca", NOW - 34 * 86400, [window("weekly", 2.0)])), checked_at=NOW - 34 * 86400)
		self.store.record(codex(account("7ad3ca", NOW - 5, [window("weekly", 3.0)])), checked_at=NOW)
		self.assertEqual([row[0] for row in self.rows()], [NOW - 34 * 86400, NOW - 5])

	def test_history_window_and_staleness(self):
		for offset, used in ((7200, 10.0), (1800, 20.0)):
			self.store.record(codex(account("7ad3ca", NOW - offset, [window("weekly", used, NOW + 100)])), checked_at=NOW - offset)
		payload = limits.limits_payload(self.store, hours=1, now=NOW, sampler_status={"interval_s": 300, "started_at": 1.0, "last_run_at": 2.0, "last_error": None, "secret": "x"})
		(provider,) = payload["providers"]
		self.assertEqual([h["t"] for h in provider["history"]], [[NOW - 7200, NOW - 1800]], "include the account balance in effect at the left edge")
		self.assertEqual(provider["accounts"][0]["windows"][0]["used_percent"], 20.0)
		self.assertTrue(provider["accounts"][0]["stale"])
		self.assertEqual(payload["sampler"], {"interval_s": 300.0, "started_at": 1.0, "last_run_at": 2.0, "last_error": None, "last_collect_at": None, "next_collect_at": None})
		self.assertEqual(payload["generated_at"], NOW)
		fresh = limits.limits_payload(self.store, hours=2, now=NOW - 1800 + 899)["providers"][0]
		self.assertFalse(fresh["accounts"][0]["stale"])
		self.assertEqual([h["t"] for h in fresh["history"]], [[NOW - 7200, NOW - 1800]])
		for hours in (0, 841, True, 1.5, "24"):
			with self.assertRaises(ValueError):
				limits.limits_payload(self.store, hours=hours, now=NOW)

	def test_errors_are_recorded_once_per_streak_and_cleared_by_new_sample(self):
		self.store.record(codex(account("7ad3ca", NOW - 10, [window("weekly", 5.0)])), checked_at=NOW)
		failed = codex(account("7ad3ca", NOW - 10, [window("weekly", 5.0)], error="refresh_failed"))
		self.store.record(failed, checked_at=NOW + 300)
		self.store.record(failed, checked_at=NOW + 600)
		self.assertEqual([row[3] for row in self.rows()], [None, "refresh_failed"])
		acct = limits.limits_payload(self.store, hours=1, now=NOW + 600)["providers"][0]["accounts"][0]
		self.assertEqual((acct["error"], acct["fetched_at"], acct["stale"]), ("refresh_failed", NOW - 10, False))
		self.store.record(codex(account("7ad3ca", NOW + 650, [window("weekly", 6.0)])), checked_at=NOW + 700)
		acct = limits.limits_payload(self.store, hours=1, now=NOW + 700)["providers"][0]["accounts"][0]
		self.assertIsNone(acct["error"])
		self.store.record(codex(account("dead01", None, [], label="me@example.com", error="Bearer abc"), error="whatever"), checked_at=NOW + 800)
		provider = limits.limits_payload(self.store, hours=1, now=NOW + 800)["providers"][0]
		dead = next(a for a in provider["accounts"] if a["id"] == "dead01")
		self.assertEqual((dead["error"], dead["label"], dead["windows"], dead["stale"]), ("internal_error", "account dead01", [], True))
		self.assertEqual(provider["error"], "internal_error")

	def test_an_http_status_and_provider_code_are_stored_while_free_text_is_not(self):
		for stored, expected in (("http_401:token_expired", "http_401:token_expired"), ("credential_dead:invalid_grant", "credential_dead:invalid_grant"),
				("http_401:expired token", "internal_error"), ("http_401:sk-proj-Secret9x", "internal_error"), ("http_99", "internal_error"), ("credential_dead:", "internal_error")):
			with self.subTest(stored):
				self.store.record(codex(account("7ad3ca", NOW - 10, [window("weekly", 5.0)], error=stored)), checked_at=NOW)
				acct = limits.limits_payload(self.store, hours=1, now=NOW)["providers"][0]["accounts"][0]
				self.assertEqual(acct["error"], expected)

	def test_one_long_stopped_account_does_not_widen_the_read_of_active_accounts(self):
		with self.store._writer() as connection:
			for step in range(12 * 96, 1, -1):
				at = NOW - step * 900
				self.store._record_account(connection, "openai-codex", account("live01", at, [window("weekly", step % 100, NOW + 1000), window("five_hour", step % 7, at + 3600)], label=f"Seat {step % 3}"), at)
				self.store._record_account(connection, "openai-codex", account("live02", at, [window("weekly", 50.0, NOW + 2000)], priority=1), at)
		at = NOW - 900
		self.store.record(codex(account("live01", at, [window("weekly", 1, NOW + 1000), window("five_hour", 1, at + 3600)], label="Seat 1"),
			account("live02", at, [window("weekly", 50.0, NOW + 2000)], priority=1)), checked_at=at)
		self.store.record(codex(account("gone01", NOW - 11 * 86400, [window("weekly", 30.0, NOW - 3600), window("five_hour", 3.0, NOW - 9 * 86400)], label="Old seat")), checked_at=NOW - 11 * 86400)
		self.store.record(codex(account("gone01", NOW - 11 * 86400, [window("weekly", 30.0, NOW - 3600)], label="Renamed seat", error="refresh_failed")), checked_at=NOW - 10 * 86400)
		self.store.record(codex(account("dead01", None, [], error="refresh_failed")), checked_at=NOW - 11.5 * 86400)
		self.store.record(codex(account("live01", NOW - 30, [window("weekly", 99.0, NOW + 1000)]), account("live02", NOW - 30, [window("weekly", 51.0, NOW + 2000)], error="refresh_failed"),
			account("gone01", None, [], error="refresh_failed"), account("dead01", None, [], error="refresh_failed")), checked_at=NOW - 30)
		full, payload = self.store.read_rows, self.store.read_payload
		for hours in (1, 6, 24, 168):
			with self.subTest(hours=hours):
				windowed = limits.limits_payload(self.store, hours=hours, now=NOW)
				with patch.object(self.store, "read_payload", lambda since, **kwargs: payload(None, **kwargs)):
					self.assertEqual(windowed, limits.limits_payload(self.store, hours=hours, now=NOW))
				provider = windowed["providers"][0]
				accounts = {a["id"]: a for a in provider["accounts"]}
				self.assertEqual((accounts["gone01"]["label"], accounts["gone01"]["error"], [(w["key"], w["used_percent"]) for w in accounts["gone01"]["windows"]]),
					("Renamed seat", "refresh_failed", [("weekly", 30.0), ("five_hour", 3.0)]))
				self.assertEqual((accounts["dead01"]["error"], accounts["dead01"]["windows"]), ("refresh_failed", []))
				self.assertEqual(accounts["live02"]["error"], "refresh_failed")
				if hours == 1:
					(weekly,) = [h for h in provider["history"] if (h["account"], h["window"]) == ("live01", "weekly")]
					self.assertEqual(weekly["t"][0], NOW - 3600, weekly)
		since = NOW - 3600
		rows = full(since)[0]
		# Last-row-wins assembly requires ordering by provider, account ID, time and row ID.
		self.assertEqual([row[1:3] + (row[0],) for row in rows], sorted(row[1:3] + (row[0],) for row in rows))
		self.assertEqual(len(rows), sum(1 for row in full(None)[0] if row[0] >= since) + 3 + 1)

		def steps(since):
			counted = [0]
			connect = sqlite3.connect

			def counting(*args, **kwargs):
				connection = connect(*args, **kwargs)
				connection.set_progress_handler(lambda: counted.__setitem__(0, counted[0] + 1), 100)
				return connection
			with patch.object(limits.sqlite3, "connect", counting):
				self.store.read_rows(since)
			return counted[0]
		# Count SQLite VM steps to detect scans that return few rows but still read all history.
		self.assertLess(steps(since) * 2, steps(None))

	def test_missing_store_reads_empty_without_creating(self):
		payload = limits.limits_payload(self.store, hours=24, now=NOW)
		self.assertEqual(payload["providers"], [])
		self.assertEqual(payload["sampler"], {"interval_s": None, "started_at": None, "last_run_at": None, "last_error": None, "last_collect_at": None, "next_collect_at": None})
		self.assertFalse(self.path.exists())


class NormalizeTests(unittest.TestCase):
	def snap(self, windows, raw=None, plan: "str | None" = "Pro", fetched=NOW):
		return SimpleNamespace(fetched_at=dt(fetched), plan=plan, windows=tuple(windows), raw=raw, identity="codex:acct:sub", details=("x",))

	def test_window_keys(self):
		self.assertEqual(limits.window_key("Session", 18000), ("five_hour", None))
		self.assertEqual(limits.window_key("Weekly", 604800), ("weekly", None))
		self.assertEqual(limits.window_key("Session", 3600), ("w3600", None))
		self.assertEqual(limits.window_key("Current session"), ("five_hour", None))
		self.assertEqual(limits.window_key("7d"), ("weekly", None))
		self.assertEqual(limits.window_key("API key quota"), ("api_key_quota", None))
		self.assertEqual(limits.window_key("Sonnet week", None, "model"), ("weekly:sonnet", "sonnet"))
		self.assertEqual(limits.window_key("Opus", 604800, "model"), ("weekly:opus", "opus"))

	def test_codex_durations_come_from_raw_numbers_only(self):
		W = SimpleNamespace
		raw = {"rate_limit": {"primary_window": {"used_percent": 12, "limit_window_seconds": 18000, "reset_at": 1},
			"secondary_window": {"used_percent": 40, "limit_window_seconds": 604800}}, "rate_limit_reset_credits": {"available_count": 2},
			"email": "me@example.com"}
		out = limits.normalize_snapshot("openai-codex", self.snap([
			W(label="Session", used_percent=12.0, reset_at=dt(NOW + 60), scope="account"),
			W(label="Weekly", used_percent=40.0, reset_at=None, scope="account")], raw=raw))
		self.assertEqual([(w["key"], w["window_seconds"]) for w in out["windows"]], [("five_hour", 18000), ("weekly", 604800)])
		self.assertEqual(out["windows"][0]["resets_at"], NOW + 60)
		self.assertEqual((out["fetched_at"], out["plan"]), (NOW, "Pro"))
		self.assertEqual(set(out), {"fetched_at", "plan", "banked_resets", "banked_applicable", "windows"})
		# The page uses Codex's raw plan enum for capacity weights, not Hermes's display label.
		raw_plan = limits.normalize_snapshot("openai-codex", self.snap([W(label="Weekly", used_percent=5.0, reset_at=None, scope="account")], raw={"plan_type": "prolite"}, plan="Prolite"))
		self.assertEqual(raw_plan["plan"], "prolite")
		self.assertNotIn("example.com", repr(out))
		self.assertNotIn("codex:acct", repr(out))
		# A weekly-only Codex payload can put that window in primary_window.
		weekly_only = {"rate_limit": {"primary_window": {"used_percent": 5, "limit_window_seconds": 604800}}}
		out = limits.normalize_snapshot("openai-codex", self.snap([W(label="Weekly", used_percent=5.0, reset_at=None, scope="account")], raw=weekly_only))
		self.assertEqual((out["windows"][0]["key"], out["windows"][0]["window_seconds"], out["banked_resets"]), ("weekly", 604800, None))
		mismatch = {"rate_limit": {"primary_window": {"used_percent": 5, "limit_window_seconds": 18000}}}
		out = limits.normalize_snapshot("openai-codex", self.snap([W(label="Weekly", used_percent=5.0, reset_at=None, scope="account")], raw=mismatch))
		self.assertEqual((out["windows"][0]["key"], out["windows"][0]["window_seconds"]), ("weekly", None))
		# Hermes keeps the slot name "Session" for a primary window of unrecognized length, such as a Free plan's 30 days.
		monthly = {"rate_limit": {"primary_window": {"used_percent": 0, "limit_window_seconds": 2592000}}}
		out = limits.normalize_snapshot("openai-codex", self.snap([W(label="Session", used_percent=0.0, reset_at=None, scope="account")], raw=monthly))
		self.assertEqual([(w["key"], w["label"], w["window_seconds"]) for w in out["windows"]], [("w2592000", None, 2592000)])

	def test_label_only_and_null_values(self):
		W = SimpleNamespace
		out = limits.normalize_snapshot("anthropic", self.snap([
			W(label="Current session", used_percent=None, reset_at=None, scope="account"),
			W(label="Opus week", used_percent=float("nan"), reset_at=None, scope="model"),
			W(label="Opus week", used_percent=1.0, reset_at=None, scope="model")], plan=None))
		self.assertEqual([w["key"] for w in out["windows"]], ["five_hour", "weekly:opus", "weekly:opus_2"])
		# Anthropic omits durations, including for model-scoped windows.
		self.assertEqual([w["window_seconds"] for w in out["windows"]], [18000, 604800, 604800])
		codex = limits.normalize_snapshot("openai-codex", self.snap([W(label="Weekly", used_percent=1.0, reset_at=None, scope="account")]))
		self.assertIsNone(codex["windows"][0]["window_seconds"])
		self.assertIsNone(out["windows"][0]["used_percent"])
		self.assertIsNone(out["windows"][1]["used_percent"])
		self.assertIsNone(out["plan"])
		self.assertIsNone(out["banked_resets"])
		self.assertIsNone(limits.normalize_snapshot("anthropic", None))
		self.assertIsNone(limits.normalize_snapshot("anthropic", SimpleNamespace(fetched_at=None, windows=())))

	def test_real_hermes_snapshot_types(self):
		try:
			from agent.account_usage import AccountUsageSnapshot, AccountUsageWindow
		except Exception as exc:
			self.skipTest(f"Hermes not importable: {type(exc).__name__}")
		snapshot = AccountUsageSnapshot(provider="openai-codex", source="usage_api", fetched_at=dt(NOW), plan="Plus",
			windows=(AccountUsageWindow(label="Weekly", used_percent=30.0, reset_at=dt(NOW + 10)),),
			identity="codex:a:b", raw={"rate_limit": {"primary_window": {"used_percent": 30, "limit_window_seconds": 604800}},
				"rate_limit_reset_credits": {"available_count": 3}})
		out = limits.normalize_snapshot("openai-codex", snapshot)
		self.assertEqual((out["banked_resets"], out["windows"][0]["key"], out["windows"][0]["window_seconds"]), (3, "weekly", 604800))
		counts = [limits.normalize_snapshot("openai-codex", SimpleNamespace(fetched_at=dt(NOW), plan=None, windows=(), raw=raw))["banked_resets"] for raw in (
			{"rate_limit_reset_credits": {"available_count": 2.0}}, {"rate_limit_reset_credits": {"available_count": "2"}}, {"rate_limit_reset_credits": None},
			{"rate_limit_reset_credits": {"available_count": True}}, {"rate_limit_reset_credits": {"available_count": -1}}, {"other": 1})]
		self.assertEqual(counts, [2, 0, 0, 0, 0, None])


class FakeEntry:
	def __init__(self, provider, row):
		self.provider = provider
		self.id = row["id"]
		self.label = row.get("label")
		self.priority = row.get("priority", 0)
		self.last_status = row.get("last_status")
		self.last_error_reason = row.get("last_error_reason")
		self.auth_type = row.get("auth_type", "api_key")
		self.runtime_api_key = row.get("access_token", "")
		self.runtime_base_url = row.get("base_url")

	@classmethod
	def from_dict(cls, provider, row):
		return cls(provider, row)


def guard_credential_side_effects(test):
	from agent import account_usage, credential_pool
	from hermes_cli import auth, auth_xai
	import httpx

	attempts = []

	def deny(owner, name):
		def blocked(*args, **kwargs):
			attempts.append(f"{owner.__name__}.{name}")
			raise AssertionError(attempts[-1])
		return blocked

	# Catch attempted writes and spends even when the collector handles the exception.
	for owner, names in (
		(account_usage, "redeem_codex_reset_credit resolve_codex_runtime_credentials resolve_anthropic_token"),
		(credential_pool, "load_pool persist_pool_entries"),
		(credential_pool.CredentialPool, "select _persist try_refresh_matching"),
		(auth, "_save_auth_store"),
		(auth_xai, "resolve_xai_oauth_runtime_credentials _refresh_xai_oauth_tokens refresh_xai_oauth_pure _save_xai_oauth_tokens"),
		(httpx.Client, "send"),
	):
		for name in names.split():
			if hasattr(owner, name):
				test.enterContext(patch.object(owner, name, deny(owner, name)))
	return attempts


class CollectorTests(unittest.TestCase):
	passed = None

	def setUp(self):
		limits._CREDITS_READ.clear()

	def symbols(self, pool, fetched=None):
		def fetch(provider, **kwargs):
			if fetched is not None:
				fetched.append((provider, kwargs))
			token = kwargs.get("api_key", "")
			if token == "fails":
				return None
			windows = () if token == "nowin" else (SimpleNamespace(label="Weekly", used_percent=50.0, reset_at=None, scope="account"),)
			# Distinct Codex credentials can resolve to one provider account.
			identity = {"tok-a": "codex:acct-a", "tok-a2": "codex:acct-a", "tok-b": "codex:acct-b"}.get(token)
			return SimpleNamespace(fetched_at=dt(NOW), plan="Pro", raw=None, windows=windows, identity=identity)

		return {
			"fetch_account_usage": fetch,
			"PooledCredential": FakeEntry,
			"STATUS_DEAD": "dead",
			"read_credential_pool": lambda: pool,
			"_pool_entry_route_base_url": lambda provider, entry: "https://example.invalid/backend-api/codex",
			"_pool_entry_host": lambda provider, entry: "example.invalid",
			"destination_bound": lambda provider, base, token: True,
		}

	def test_collects_vetted_pools_read_only_without_keeping_tokens(self):
		pool = {
			"openai-codex": [
				{"id": "7c202b", "label": "codex-team", "priority": 0, "access_token": "tok-a"},
				{"id": "7ad3ca", "label": "codex-pro", "priority": 1, "access_token": "tok-b"},
				{"id": "dup001", "label": "dup", "priority": 2, "access_token": "tok-a"},
				{"id": "dead01", "label": "me@example.com", "priority": 3, "access_token": "tok-d", "last_status": "dead"},
				{"id": "empty1", "priority": 4},
				{"id": "fail01", "priority": 5, "access_token": "fails"},
				{"id": "nowin1", "priority": 6, "access_token": "nowin"},
				{"id": "alias1", "priority": 7, "access_token": "tok-a2"},
			],
			"openrouter": [{"id": "or0001", "access_token": "tok-or"}],
			"custom-provider": [{"id": "oth001", "access_token": "tok-other"}],
			"anthropic": [],
		}
		fetched = []
		with patch.object(limits, "native_symbols", return_value=self.symbols(pool, fetched)):
			readings = limits.collect_native(claude_login=NO_CLAUDE, join_timeout=HANG_GUARD_S)
		self.assertEqual([(r["provider"], r["error"], r["accounts"]) for r in readings[:1]], [("anthropic", "logged_out", [])])
		reading = readings[1]
		self.assertEqual([r["provider"] for r in readings], ["anthropic", "openai-codex"])
		by_id = {a["id"]: a for a in reading["accounts"]}
		self.assertEqual(list(by_id), ["7c202b", "7ad3ca", "dead01", "empty1", "fail01", "nowin1"])
		route = "https://example.invalid/backend-api/codex"
		self.assertEqual(sorted((provider, kwargs["api_key"]) for provider, kwargs in fetched), [("openai-codex", token) for token in ("fails", "nowin", "tok-a", "tok-a2", "tok-b")])
		for provider, kwargs in fetched:
			self.assertEqual((kwargs["base_url"], kwargs["read_only"], kwargs["identity_id"]), (route, True, limits._token_fingerprint(kwargs["api_key"])))
		self.assertEqual(by_id["dead01"]["error"], "credential_dead")
		self.assertEqual(by_id["dead01"]["label"], "account dead01")
		self.assertEqual(by_id["empty1"]["error"], "no_credential")
		self.assertEqual(by_id["fail01"]["error"], "refresh_failed")
		self.assertEqual(by_id["nowin1"]["error"], "no_data")
		self.assertIsNone(by_id["7ad3ca"]["error"])
		self.assertEqual(by_id["7ad3ca"]["snapshot"]["windows"][0]["key"], "weekly")
		self.assertNotIn("tok-", repr(readings))
		self.assertNotIn("fp:", repr(readings))
		self.assertNotIn("acct-", repr(readings))
		with tempfile.TemporaryDirectory() as temp:
			path = Path(temp) / "limits.sqlite3"
			store = limits.LimitsStore(path)
			store.record(readings, checked_at=NOW)
			payload = limits.limits_payload(store, hours=24, now=NOW)
			self.assertEqual({p["provider"]: (p["auth"], p["error"], len(p["accounts"])) for p in payload["providers"]}, {"anthropic": ("logged_out", None, 0), "openai-codex": ("ok", None, 6)})
			self.assertNotIn(b"tok-", path.read_bytes())
			self.assertNotIn(b"example", path.read_bytes())

	def test_a_failed_read_names_its_http_status_and_provider_code_but_no_message(self):
		class Response:
			def __init__(self, status, body):
				self.status_code, self.body = status, body

			def json(self):
				if self.body is None:
					raise ValueError("not JSON")
				return self.body
		failures = {
			"expired": SimpleNamespace(response=Response(401, {"error": {"code": "token_expired", "message": "Provided token tok-secret is expired"}})),
			"grant": SimpleNamespace(response=Response(400, {"error": "invalid_grant", "error_description": "see https://secret.invalid"})),
			"html": SimpleNamespace(response=Response(503, None)),
			"prose": SimpleNamespace(response=Response(401, {"detail": {"code": "not a code tok-secret"}})),
			"token": SimpleNamespace(response=Response(401, {"error": "sk-proj-Secret9x"})),
			"offline": OSError("connect to https://secret.invalid"),
		}
		pool = {"openai-codex": [{"id": f"{token[:4]}01", "priority": index, "access_token": token} for index, token in enumerate(failures)]
			+ [{"id": "dead01", "priority": 9, "access_token": "tok-d", "last_status": "dead", "last_error_reason": "refresh_token_reused"}]}
		symbols = self.symbols(pool)

		def fetch(provider, on_error, **kwargs):
			on_error(failures[kwargs["api_key"]])
			return None
		symbols["fetch_account_usage"] = fetch
		with patch.object(limits, "native_symbols", return_value=symbols):
			(reading,) = limits.collect_native(claude_login=NO_CLAUDE, join_timeout=HANG_GUARD_S)
		self.assertEqual({a["id"]: a["error"] for a in reading["accounts"]}, {"expi01": "http_401:token_expired", "gran01": "http_400:invalid_grant",
			"html01": "http_503", "pros01": "http_401", "toke01": "http_401", "offl01": "refresh_failed", "dead01": "credential_dead:refresh_token_reused"})
		self.assertNotIn("ecret", repr(reading))

	def test_codex_throttle_keeps_its_http_status_through_the_native_fetcher(self):
		from agent import account_usage_cache as cache, credential_pool
		from agent.account_usage import fetch_account_usage
		import httpx

		pool = {"openai-codex": [{"id": "seat01", "access_token": "synthetic-throttled"}]}
		symbols = self.symbols(pool)
		symbols["fetch_account_usage"] = fetch_account_usage
		self.enterContext(patch.object(credential_pool, "_codex_principal_identity", side_effect=lambda token: ("seat", "member") if token.startswith("synthetic-") else None))
		self.enterContext(patch.dict(cache._rate_limited_until, clear=True))
		self.enterContext(patch.dict(cache._failed, clear=True))
		self.enterContext(patch.object(limits, "native_symbols", return_value=symbols))
		response = httpx.Response(429, request=httpx.Request("GET", "https://example.invalid/usage"), headers={"Retry-After": "600"})
		with patch.object(httpx.Client, "get", return_value=response) as get:
			(reading,) = limits.collect_native(claude_login=NO_CLAUDE, join_timeout=HANG_GUARD_S)
		get.assert_called_once()
		(account,) = reading["accounts"]
		self.assertEqual(account["error"], "http_429")
		self.assertIsNone(account["snapshot"])
		# A renewed token for the same principal still owes the wait. Another account on the same endpoint does not.
		pool["openai-codex"][0]["access_token"] = "synthetic-renewed"
		pool["openai-codex"].append({"id": "seat02", "access_token": "other"})
		fetched = []
		symbols["fetch_account_usage"] = self.symbols(pool, fetched)["fetch_account_usage"]
		with patch.object(limits, "_monotonic", return_value=time.monotonic() + 300):
			(reading,) = limits.collect_native(claude_login=NO_CLAUDE, join_timeout=HANG_GUARD_S)
		self.assertEqual([a["error"] for a in reading["accounts"]], ["http_429", None])
		self.assertEqual([params["api_key"] for _, params in fetched], ["other"])
		fetched.clear()
		with patch.object(limits, "_monotonic", return_value=time.monotonic() + 601):
			limits.collect_native(claude_login=NO_CLAUDE, join_timeout=HANG_GUARD_S)
		self.assertCountEqual([params["api_key"] for _, params in fetched], ["synthetic-renewed", "other"])

	def test_one_key_on_two_routes_is_two_accounts(self):
		# Proxy credentials shared across routes do not establish account identity.
		pool = {"openai-codex": [
			{"id": "proxy0", "priority": 0, "access_token": "shared", "base_url": "https://proxy-a.example.invalid/v1"},
			{"id": "proxy1", "priority": 1, "access_token": "shared", "base_url": "https://proxy-b.example.invalid/v1"},
			{"id": "proxy2", "priority": 2, "access_token": "shared", "base_url": "https://proxy-b.example.invalid/v1/"},
		]}
		fetched = []
		symbols = self.symbols(pool, fetched)
		symbols["_pool_entry_route_base_url"] = lambda provider, entry: entry.runtime_base_url
		symbols["_pool_entry_host"] = lambda provider, entry: entry.runtime_base_url.rstrip("/")
		with patch.object(limits, "native_symbols", return_value=symbols):
			(reading,) = limits.collect_native(claude_login=NO_CLAUDE, join_timeout=HANG_GUARD_S)
		self.assertEqual([a["id"] for a in reading["accounts"]], ["proxy0", "proxy1"])
		self.assertEqual(sorted(kwargs["base_url"] for _provider, kwargs in fetched), ["https://proxy-a.example.invalid/v1", "https://proxy-b.example.invalid/v1"])

	def test_a_fetch_still_running_is_reported_as_a_timeout(self):
		class RawUsage(dict):
			pass

		pool = {"openai-codex": [{"id": "7c202b", "priority": 0, "access_token": "tok-a"}, {"id": "slow01", "priority": 1, "access_token": "slow"}]}
		entered, release = threading.Event(), threading.Event()
		workers, timeouts = [], []
		raw_refs = []
		monotonic, budget = [100.0], 10.0
		symbols = self.symbols(pool)
		fetch = symbols["fetch_account_usage"]
		join = threading.Thread.join

		def gated(provider, **kwargs):
			if kwargs["api_key"] == "slow":
				entered.set()
				release.wait()
				return fetch(provider, **kwargs)
			snapshot = fetch(provider, **kwargs)
			snapshot.raw = RawUsage(plan_type="plus")
			raw_refs.append(ref(snapshot.raw))
			return snapshot

		def join_at_deadline(thread, timeout=None):
			if thread not in workers or release.is_set():
				return join(thread, timeout)
			timeouts.append(timeout)
			if thread is workers[0]:
				join(thread, WATCHDOG_S)
				self.assertFalse(thread.is_alive(), "the healthy fetch finished")
				monotonic[0] += budget
			else:
				self.assertTrue(entered.wait(WATCHDOG_S), "the slow fetch is still inside the read")
				self.assertEqual(timeout, 0)
				join(thread, timeout)
		symbols["fetch_account_usage"] = gated
		self.enterContext(patch.object(limits, "native_symbols", return_value=symbols))
		self.enterContext(patch.object(limits, "time", SimpleNamespace(monotonic=lambda: monotonic[0])))
		track_workers(self, workers, "t3sidebar-limits-fetch")
		self.enterContext(patch.object(threading.Thread, "join", join_at_deadline))
		self.addCleanup(release_workers, self, release, workers)
		(reading,) = limits.collect_native(claude_login=NO_CLAUDE, join_timeout=budget, clock=lambda: NOW)
		self.assertEqual(timeouts, [budget, 0])
		self.assertTrue(workers[1].is_alive())
		self.assertEqual([(a["id"], a["error"]) for a in reading["accounts"]], [("7c202b", None), ("slow01", "timeout")])
		self.assertEqual(reading["accounts"][0]["snapshot"]["plan"], "plus")
		self.assertIsNone(raw_refs[0](), "the slow fetch retained the healthy account's raw response")

	def test_fetches_run_in_the_collections_profile_context(self):
		# Hermes stores the active home in a context variable that a plain thread does not inherit.
		home = contextvars.ContextVar("home", default="none")
		seen = []
		symbols = self.symbols({"openai-codex": [{"id": "7c202b", "priority": 0, "access_token": "tok-a"}]})
		symbols["fetch_account_usage"] = lambda provider, **kwargs: seen.append(home.get())
		token = home.set("profile-a")
		try:
			with patch.object(limits, "native_symbols", return_value=symbols):
				limits.collect_native(claude_login=NO_CLAUDE, join_timeout=HANG_GUARD_S)
		finally:
			home.reset(token)
		self.assertEqual(seen, ["profile-a"])

	def test_codex_credit_lists_are_read_hourly_with_each_accounts_token(self):
		pool = {"openai-codex": [
			{"id": "7c202b", "label": "a", "priority": 0, "access_token": "tok-a"},
			{"id": "7ad3ca", "label": "b", "priority": 1, "access_token": "tok-b"},
			{"id": "dup001", "label": "dup", "priority": 2, "access_token": "tok-a"},
			{"id": "dead01", "priority": 3, "access_token": "tok-d", "last_status": "dead"},
		]}
		calls = []

		def fetch(base_url, token):
			calls.append(token)
			if token == "tok-b":
				raise RuntimeError("401 from tok-b")
			return [{"status": "available", "granted_at": 1.0e9, "expires_at": 2.0e9}]
		now = [1_800_000_000.0]
		symbols = dict(self.symbols(pool), _codex_backend_urls=lambda base: (None, None, None), _codex_headers=lambda token, account: {})
		collect = lambda: limits.collect_native(claude_login=NO_CLAUDE, join_timeout=HANG_GUARD_S, clock=lambda: now[0], credits_fetcher=fetch)
		with patch.object(limits, "native_symbols", return_value=symbols):
			(reading,) = collect()
			self.assertEqual(calls, ["tok-a", "tok-b"])
			by_id = {a["id"]: a for a in reading["accounts"]}
			self.assertEqual(by_id["7c202b"]["credits"], [{"status": "available", "granted_at": 1.0e9, "expires_at": 2.0e9}])
			self.assertNotIn("credits", by_id["7ad3ca"])
			self.assertNotIn("tok-", repr(reading))
			now[0] += limits.CREDITS_INTERVAL_S - 1
			collect()
			self.assertEqual(len(calls), 2)
			now[0] += 1
			collect()
			self.assertEqual(calls[2:], ["tok-a", "tok-b"])

	def test_per_account_lists_need_both_hermes_helpers_and_no_setting_survives(self):
		pool = {"openai-codex": [{"id": "7c202b", "label": "a", "priority": 0, "access_token": "tok-a"}]}
		symbols = dict(self.symbols(pool), _codex_backend_urls=lambda base: (None, None, None), _codex_headers=lambda token, account: {})
		attempts = []
		credit = {"status": "available", "granted_at": NOW - 3600, "expires_at": NOW + 86400}

		def fetch(_base, token):
			attempts.append(token)
			return [credit]

		for missing in ("_codex_backend_urls", "_codex_headers"):
			with self.subTest(missing=missing):
				attempts.clear()
				with patch.object(limits, "native_symbols", return_value={**symbols, missing: None}):
					(reading,) = limits.collect_native(claude_login=NO_CLAUDE, join_timeout=HANG_GUARD_S, credits_fetcher=fetch)
				self.assertEqual(attempts, [])
				self.assertEqual((reading["accounts"][0]["error"], "credits" in reading["accounts"][0]), (None, False))
		attempts.clear()
		with tempfile.TemporaryDirectory() as temp:
			path = Path(temp) / "limits.sqlite3"
			with closing(sqlite3.connect(path)) as connection, connection:
				connection.execute("CREATE TABLE limit_settings (key TEXT PRIMARY KEY, value INTEGER NOT NULL)")
				connection.execute("INSERT INTO limit_settings VALUES ('experimental_pool_credits', 0)")
			store = limits.LimitsStore(path)
			sampler = limits.LimitsSampler(store, home_resolver=lambda: Path(temp), clock=lambda: NOW, join_timeout_s=HANG_GUARD_S)
			with patch.object(limits, "native_symbols", return_value=symbols), patch.dict(limits.os.environ, {"CLAUDE_CONFIG_DIR": temp}), \
					patch.object(limits, "_fetch_codex_credits", side_effect=lambda _symbols, base, token: fetch(base, token)):
				outcome = sampler.run_once()
			self.assertIsNone(outcome["error"], outcome)
			(provider,) = limits.limits_payload(store, hours=1, now=NOW)["providers"]
			(seat,) = provider["accounts"]
			self.assertEqual((attempts, seat["banked_credits"]), (["tok-a"], {"fetched_at": NOW, "applicable_count": None, "credits": [credit]}))
			with closing(sqlite3.connect(path)) as connection:
				self.assertIsNone(connection.execute("SELECT 1 FROM sqlite_master WHERE name = 'limit_settings'").fetchone())

	def test_missing_native_symbol_reports_unavailable(self):
		symbols = self.symbols({"openai-codex": [{"id": "7ad3ca", "access_token": "x"}]})
		symbols["fetch_account_usage"] = None
		with patch.object(limits, "native_symbols", return_value=symbols):
			(reading,) = limits.collect_native(claude_login=NO_CLAUDE, join_timeout=HANG_GUARD_S)
		self.assertEqual((reading["error"], reading["accounts"]), ("unavailable", []))
		symbols["read_credential_pool"] = None
		with patch.object(limits, "native_symbols", return_value=symbols):
			with self.assertRaises(RuntimeError):
				limits.collect_native(claude_login=NO_CLAUDE, join_timeout=HANG_GUARD_S)

	def test_a_missing_route_helper_sends_nothing_rather_than_guessing_a_route(self):
		# Guessing a route can send a proxy credential to the wrong host.
		for name in ("_pool_entry_route_base_url", "_pool_entry_host"):
			with self.subTest(missing=name):
				fetched, credits = [], []
				symbols = self.symbols({"openai-codex": [{"id": "7ad3ca", "access_token": "proxy-key", "base_url": "https://proxy.example.invalid/v1"}]}, fetched)
				symbols.update({"_codex_backend_urls": lambda base: (None, None, None), "_codex_headers": lambda token, account: {}, name: None})
				with patch.dict(limits._CREDITS_READ, clear=True), patch.object(limits, "native_symbols", return_value=symbols):
					(reading,) = limits.collect_native(claude_login=NO_CLAUDE, join_timeout=HANG_GUARD_S, credits_fetcher=lambda *args: credits.append(args))
				self.assertEqual((fetched, credits), ([], []))
				self.assertEqual((reading["error"], reading["accounts"]), ("unavailable", []))

	def test_every_native_symbol_resolves_in_the_hermes_under_test(self):
		self.assertEqual([name for name, value in limits.native_symbols().items() if value is None], [])

	def test_default_collector_only_uses_vetted_native_functions(self):
		from agent import account_usage
		from hermes_cli import auth, auth_xai, runtime_provider

		token = xai_jwt("healthy")
		pool = {
			"openai-codex": [{"id": "7ad3ca", "source": "manual:device_code", "access_token": "tok-b", "base_url": "https://chatgpt.com/backend-api/codex"}],
			"xai-oauth": [
				{"id": "x00001", "access_token": token, "base_url": XAI_ROUTE, "auth_type": "oauth", "refresh_token": "r"},
				{"id": "x00002", "access_token": xai_jwt("key"), "base_url": "https://cli-chat-proxy.grok.com/v1", "auth_type": "api_key"},
			],
		}
		fetched = []
		billing, plans = [], []
		attempts = guard_credential_side_effects(self)
		self.enterContext(patch.object(auth, "read_credential_pool", return_value=pool))
		self.enterContext(patch.object(account_usage, "fetch_account_usage", self.symbols(pool, fetched)["fetch_account_usage"]))
		# Keep Hermes's real route resolution: it can move a stored api.x.ai row to the Grok proxy.
		self.enterContext(patch.object(runtime_provider, "get_secret_str", return_value=""))
		self.enterContext(patch.object(runtime_provider, "_get_model_config", return_value={}))
		self.enterContext(patch.object(auth_xai, "_xai_access_token_is_expiring", return_value=False))
		# Load under the guards so a top-level alias cannot bypass a patched Hermes function.
		collector = load_limits()
		with tempfile.TemporaryDirectory() as temp, collector._home_scope(Path(temp)):
			readings = collector.collect_native(join_timeout=HANG_GUARD_S, clock=lambda: NOW, credits_fetcher=lambda *_: [],
				claude_login=lambda _: {"token": "sk-ant-oat-test-only", "expired": False}, claude_profile=lambda _: "max",
				anthropic_fetcher=lambda _: USAGE_BODY, xai_fetcher=lambda t: billing.append(t) or XAI_BODY, xai_profile=lambda t: plans.append(t) or "X Premium")
		self.assertEqual(attempts, [])
		self.assertEqual((billing, plans), ([token], [token]))
		self.assertEqual([provider for provider, _ in fetched], ["openai-codex"], fetched)
		self.assertEqual([(r["provider"], [a["error"] for a in r["accounts"]]) for r in readings],
			[("anthropic", [None]), ("openai-codex", [None]), ("xai-oauth", [None, "no_data"])])
		self.assertEqual(set(collector.VETTED_PROVIDERS), {"openai-codex", "anthropic", "xai-oauth"})


def track_workers(test, workers, name):
	start = threading.Thread.start

	def track(thread):
		start(thread)
		if thread.name == name:
			workers.append(thread)
	test.enterContext(patch.object(threading.Thread, "start", track))


def join_workers(test, workers):
	for worker in workers:
		worker.join(WATCHDOG_S)
	test.assertFalse([worker.name for worker in workers if worker.is_alive()], "workers did not finish")


def release_workers(test, gate, workers):
	gate.set()
	join_workers(test, workers)


def start_worker(workers, call):
	result = Future()

	def run():
		try:
			result.set_result(call())
		except BaseException as error:
			result.set_exception(error)
	worker = threading.Thread(target=run, daemon=True)
	worker.start()
	workers.append(worker)
	return result


class ObservedWaiters(list):
	def __init__(self, registrations):
		super().__init__()
		self.registrations = registrations

	def append(self, waiter):
		super().append(waiter)
		loop, _future = waiter
		loop.call_soon(self.registrations.put_nowait, asyncio.current_task())


class SamplerTests(unittest.TestCase):
	def setUp(self):
		self.temp = tempfile.TemporaryDirectory(prefix="t3sidebar-sampler-")
		self.addCleanup(self.temp.cleanup)
		self.home = Path(self.temp.name) / "home"
		self.home.mkdir()
		self.store = limits.LimitsStore(Path(self.temp.name) / "limits.sqlite3")

	def sampler(self, collector, **kwargs):
		kwargs = {"clock": lambda: NOW, "monotonic": lambda: 0.0, **kwargs}
		sampler = limits.LimitsSampler(self.store, home_resolver=lambda: self.home, collector=collector, **kwargs)
		self.addCleanup(sampler.stop, WATCHDOG_S)
		return sampler

	def test_start_is_idempotent_per_process_and_home(self):
		first = self.sampler(lambda: [], interval_s=60, first_delay_s=60)
		self.assertIs(first.start(), first)
		self.assertIs(first.start(), first)
		second = self.sampler(lambda: [], interval_s=60, first_delay_s=60)
		self.assertIs(second.start(), first)
		self.assertFalse(second.is_running())
		self.assertEqual(sum(t.name == "t3sidebar-limits-sampler" and t.is_alive() for t in threading.enumerate()), 1)
		first.stop()
		self.assertFalse(first.is_running())
		self.assertIs(second.start(), second)

	def test_thread_survives_exceptions_and_runs_in_home_scope(self):
		marker: "contextvars.ContextVar[str | None]" = contextvars.ContextVar("marker", default=None)
		calls = []

		def collector():
			from hermes_constants import get_hermes_home

			calls.append((str(get_hermes_home()), marker.get()))
			if len(calls) == 1:
				raise RuntimeError("Bearer secret-token")
			return codex(account("7ad3ca", NOW + len(calls), [window("weekly", 1.0)]))

		finished, monotonic = threading.Event(), [0.0]
		sampler = self.sampler(collector, interval_s=60, first_delay_s=0, monotonic=lambda: monotonic[0])
		native_loop = sampler._loop

		def controlled_loop(stop):
			wait = stop.wait

			def advance(delay):
				if len(calls) == 3:
					finished.set()
					return wait()
				monotonic[0] += delay
				return stop.is_set()
			stop.wait = advance
			native_loop(stop)
		self.enterContext(patch.object(sampler, "_loop", controlled_loop))
		self.enterContext(patch.object(limits, "time", SimpleNamespace(monotonic=lambda: monotonic[0])))
		self.addCleanup(sampler.stop, WATCHDOG_S)
		token = marker.set("caller-scope")
		try:
			sampler.start()
		finally:
			marker.reset(token)
		self.assertTrue(finished.wait(WATCHDOG_S), "three ticks finished")
		sampler.stop(WATCHDOG_S)
		self.assertFalse(sampler._thread.is_alive())
		self.assertEqual(calls, [(str(self.home), "caller-scope")] * 3)
		self.assertIsNone(sampler.last_error)
		self.assertEqual([row[0] for row in self.store.read_rows()[0]], [NOW + 2, NOW + 3])
		status = self.store.read_status()
		self.assertEqual((status["interval_s"], status["started_at"]), (60, NOW))

	def test_a_restarted_sampler_waits_out_the_persisted_interval_before_its_first_poll(self):
		def first_wait():
			waits, sampler = [], self.sampler(lambda: [], interval_s=300, first_delay_s=5)
			sampler._loop(SimpleNamespace(wait=lambda delay: waits.append(delay) or True))
			return waits[0], sampler.status()
		self.assertEqual(first_wait()[0], 5, "no previous run")
		for last_run_at, expected in ((NOW - 100, 200), (NOW - 299, 5), (NOW - 1000, 5), (NOW + 1000, 300)):
			with self.subTest(last_run_at=last_run_at - NOW):
				self.store.write_status({"interval_s": 300, "started_at": NOW - 2000, "last_run_at": last_run_at, "last_error": "collector_failed:ValueError"})
				wait, status = first_wait()
				self.assertEqual(wait, expected)
				self.assertEqual((status["last_run_at"], status["last_error"]), (last_run_at, "collector_failed:ValueError"))
		with patch.object(self.store, "read_status", side_effect=sqlite3.OperationalError("locked")):
			self.assertEqual(first_wait()[0], 5, "unreadable status")

	def test_run_once_reports_safe_error_classes(self):
		def broken():
			raise ValueError("token=abc")

		sampler = self.sampler(broken)
		self.assertEqual(sampler.run_once(), {"inserted": 0, "error": "collector_failed:ValueError"})
		self.assertEqual(self.store.read_status()["last_error"], "collector_failed:ValueError")
		self.assertNotIn("abc", repr(self.store.read_status()))
		sampler = self.sampler(lambda: codex(account("7ad3ca", NOW, [window("weekly", 1.0)])))
		with patch.object(self.store, "record", side_effect=sqlite3.OperationalError("locked")):
			self.assertEqual(sampler.run_once()["error"], "store_failed:OperationalError")
		self.assertEqual(sampler.run_once(), {"inserted": 1, "error": None})
		payload = limits.limits_payload(self.store, hours=1, now=NOW, sampler_status=sampler.status())
		self.assertEqual(payload["sampler"]["interval_s"], 300.0)

	def held_collector(self, calls, error=None):
		entered, release = threading.Event(), threading.Event()

		def collector():
			calls.append(1)
			entered.set()
			release.wait()
			if error is not None:
				raise error
			return []
		return collector, entered, release

	def observe_flight_wait(self):
		waiting = threading.Event()
		native_wait = limits._Flight.wait

		def wait(flight, *args, **kwargs):
			waiting.set()
			return native_wait(flight, *args, **kwargs)
		self.enterContext(patch.object(limits._Flight, "wait", wait))
		return waiting

	def observe_registrations(self):
		registrations = asyncio.Queue()
		initialize = limits._Flight.__init__

		def observed(flight):
			initialize(flight)
			flight._waiters = ObservedWaiters(registrations)
		self.enterContext(patch.object(limits._Flight, "__init__", observed))
		return registrations

	def run_async(self, workers, scenario):
		async def watched():
			async with asyncio.timeout(WATCHDOG_S):
				return await scenario()
		return start_worker(workers, lambda: asyncio.run(watched())).result(timeout=WATCHDOG_S)

	def test_collect_now_reads_the_providers_at_most_once_per_cooldown_counting_every_collection(self):
		calls, clock = [], [100.0]
		sampler = self.sampler(lambda: calls.append(1) or [], cooldown_s=30, monotonic=lambda: clock[0], clock=lambda: NOW + clock[0])
		self.assertEqual(sampler.collect_window(), {"generated_at": NOW + 100, "last_collect_at": None, "next_collect_at": None})
		self.assertEqual(sampler.collect_now(), {"status": "collected", "error": None, "generated_at": NOW + 100, "last_collect_at": NOW + 100, "next_collect_at": NOW + 130})
		clock[0] += 10
		self.assertEqual(sampler.collect_now(), {"status": "cooldown", "error": None, "generated_at": NOW + 110, "last_collect_at": NOW + 100, "next_collect_at": NOW + 130})
		self.assertIsNone(sampler.tick())
		self.assertEqual(len(calls), 1)
		clock[0] += 20
		self.assertEqual(sampler.collect_now()["status"], "collected")
		clock[0] += 5
		sampler.run_once()
		clock[0] += 5
		status = sampler.status()
		self.assertEqual((status["last_collect_at"], status["next_collect_at"]), (NOW + 135, NOW + 165))
		self.assertEqual(sampler.collect_now()["status"], "cooldown")
		clock[0] += 30
		self.assertEqual(sampler.tick(), {"inserted": 0, "error": None})
		self.assertEqual(len(calls), 4)
		self.assertNotIn("next_collect_at", self.store.read_status())

	def test_a_whole_collection_failure_is_reported_by_the_request_that_ran_it(self):
		def broken():
			raise ValueError("token=abc")
		answer = self.sampler(broken).collect_now()
		self.assertEqual((answer["status"], answer["error"]), ("collected", "collector_failed:ValueError"))

	def test_requests_during_a_collection_join_it_even_past_the_cooldown_and_start_none(self):
		calls, clock, workers = [], [100.0], []
		collector, entered, release = self.held_collector(calls)
		sampler = self.sampler(collector, cooldown_s=30, monotonic=lambda: clock[0])
		waiting = self.observe_flight_wait()
		self.addCleanup(release_workers, self, release, workers)
		first = start_worker(workers, sampler.collect_now)
		self.assertTrue(entered.wait(WATCHDOG_S))
		clock[0] += 45
		second = start_worker(workers, sampler.collect_now)
		self.assertTrue(waiting.wait(WATCHDOG_S), "the second request entered the flight wait")
		self.assertFalse(second.done())
		tick = start_worker(workers, sampler.tick)
		self.assertIsNone(tick.result(timeout=WATCHDOG_S), "a scheduled tick never overlaps a collection")
		release.set()
		self.assertEqual((first.result(timeout=WATCHDOG_S)["status"], second.result(timeout=WATCHDOG_S)["status"], len(calls)), ("collected", "joined", 1))

	def test_a_request_admitted_just_before_its_collection_starts_reading_is_still_joined(self):
		calls, workers = [], []
		collector, entered, release = self.held_collector(calls)
		sampler = self.sampler(collector, cooldown_s=30)
		decision, flight = sampler.admit("manual")
		self.assertEqual(decision, "run")
		waiting = self.observe_flight_wait()
		self.addCleanup(release_workers, self, release, workers)
		second = start_worker(workers, sampler.collect_now)
		try:
			self.assertTrue(waiting.wait(WATCHDOG_S), "the second request saw the admission before the worker started")
			self.assertFalse(second.done())
		finally:
			first = start_worker(workers, lambda: sampler._run_admitted(flight))
		self.assertTrue(entered.wait(WATCHDOG_S))
		release.set()
		self.assertIsNone(first.result(timeout=WATCHDOG_S)["error"])
		self.assertEqual((second.result(timeout=WATCHDOG_S)["status"], len(calls)), ("joined", 1))

	def test_the_reading_after_a_reset_waits_for_the_collection_under_way_then_runs_its_own(self):
		calls, workers = [], []
		entered, release, waiting = threading.Event(), threading.Event(), threading.Event()

		def collector():
			if not calls:
				calls.append("first entered")
				entered.set()
				release.wait()
				calls.append("first finished")
			else:
				calls.append("forced entered")
			return []
		sampler = self.sampler(collector, cooldown_s=30)
		condition = sampler._admission().cond
		native_wait = condition.wait

		def wait(*args, **kwargs):
			waiting.set()
			return native_wait(*args, **kwargs)
		self.enterContext(patch.object(condition, "wait", wait))
		self.addCleanup(release_workers, self, release, workers)
		first = start_worker(workers, sampler.collect_now)
		self.assertTrue(entered.wait(WATCHDOG_S))
		forced = start_worker(workers, sampler.run_once)
		self.assertTrue(waiting.wait(WATCHDOG_S), "the forced read entered the admission wait")
		self.assertEqual(calls, ["first entered"], "never two collections at once")
		release.set()
		self.assertEqual(first.result(timeout=WATCHDOG_S)["status"], "collected")
		self.assertIsNone(forced.result(timeout=WATCHDOG_S)["error"])
		self.assertEqual(calls, ["first entered", "first finished", "forced entered"])

	def test_a_replacement_sampler_of_the_same_home_keeps_the_cooldown_and_the_collection_under_way(self):
		calls, workers = [], []
		collector, entered, release = self.held_collector(calls)
		old = self.sampler(collector, cooldown_s=30)
		new = self.sampler(collector, cooldown_s=30)
		self.addCleanup(release_workers, self, release, workers)
		first = start_worker(workers, old.collect_now)
		self.assertTrue(entered.wait(WATCHDOG_S))
		self.assertEqual(new.admit("manual")[0], "joined")
		release.set()
		self.assertEqual(first.result(timeout=WATCHDOG_S)["status"], "collected")
		self.assertEqual(new.collect_now()["status"], "cooldown")
		self.assertEqual(len(calls), 1)

	def test_the_async_request_waits_on_the_event_loop_and_collects_in_a_thread_of_its_own(self):
		calls, workers, executor_calls, names = [], [], [], []
		collector, entered, release = self.held_collector(calls)
		sampler = self.sampler(collector, cooldown_s=30)
		unthrottled = self.sampler(lambda: names.append(threading.current_thread().name) or [], cooldown_s=0)
		registrations = self.observe_registrations()
		original = asyncio.to_thread

		async def counted(*args, **kwargs):
			executor_calls.append(args)
			return await original(*args, **kwargs)
		self.enterContext(patch.object(asyncio, "to_thread", new=counted))
		track_workers(self, workers, "t3sidebar-limits-collect")
		self.addCleanup(release_workers, self, release, workers)
		first = start_worker(workers, sampler.collect_now)
		self.assertTrue(entered.wait(WATCHDOG_S))

		async def scenario():
			joiner = asyncio.create_task(sampler.collect_now_async())
			self.assertIs(await registrations.get(), joiner)
			self.assertFalse(joiner.done())
			asyncio.get_running_loop().call_soon(release.set)
			return await joiner, await unthrottled.collect_now_async()
		joined, fresh = self.run_async(workers, scenario)
		self.assertEqual(first.result(timeout=WATCHDOG_S)["status"], "collected")
		self.assertEqual((joined["status"], fresh["status"], len(calls)), ("joined", "collected", 1))
		self.assertEqual((executor_calls, names), ([], ["t3sidebar-limits-collect"]))

	def test_the_async_request_that_ran_a_failed_collection_reports_its_failure_even_before_its_worker_returns(self):
		def broken():
			raise ValueError("token=abc")
		sampler = self.sampler(broken, cooldown_s=30)
		paused, gate, workers = threading.Event(), threading.Event(), []
		original = sampler._release

		def release(flight, *args, **kwargs):
			original(flight, *args, **kwargs)
			paused.set()
			gate.wait()
		sampler._release = release
		track_workers(self, workers, "t3sidebar-limits-collect")
		self.addCleanup(release_workers, self, gate, workers)
		answer = self.run_async(workers, sampler.collect_now_async)
		self.assertTrue(paused.wait(WATCHDOG_S), "the worker published the failure")
		(collector,) = [worker for worker in workers if worker.name == "t3sidebar-limits-collect"]
		self.assertTrue(collector.is_alive(), "the answer arrived before worker return")
		self.assertEqual((answer["status"], answer["error"]), ("collected", "collector_failed:ValueError"))

	def test_a_joiner_of_a_failed_async_collection_starts_none_and_only_reports_that_it_joined(self):
		calls, workers = [], []
		collector, _entered, release = self.held_collector(calls, ValueError("token=abc"))
		sampler = self.sampler(collector, cooldown_s=30)
		registrations = self.observe_registrations()
		track_workers(self, workers, "t3sidebar-limits-collect")
		self.addCleanup(release_workers, self, release, workers)

		async def both():
			first = asyncio.create_task(sampler.collect_now_async())
			self.assertIs(await registrations.get(), first)
			second = asyncio.create_task(sampler.collect_now_async())
			self.assertIs(await registrations.get(), second)
			self.assertFalse(second.done(), "the joiner waits for the collection under way")
			release.set()
			return await asyncio.gather(first, second)
		first, second = self.run_async(workers, both)
		self.assertEqual((first["status"], first["error"]), ("collected", "collector_failed:ValueError"))
		self.assertEqual((second["status"], second["error"], len(calls)), ("joined", None, 1))

	def test_cancelling_the_request_that_started_a_collection_strands_neither_it_nor_a_joiner(self):
		calls, workers = [], []
		collector, _entered, release = self.held_collector(calls)
		sampler = self.sampler(collector, cooldown_s=30)
		registrations = self.observe_registrations()
		track_workers(self, workers, "t3sidebar-limits-collect")
		self.addCleanup(release_workers, self, release, workers)

		async def scenario():
			first = asyncio.create_task(sampler.collect_now_async())
			self.assertIs(await registrations.get(), first)
			second = asyncio.create_task(sampler.collect_now_async())
			self.assertIs(await registrations.get(), second)
			first.cancel()
			with self.assertRaises(asyncio.CancelledError):
				await first
			self.assertFalse(second.done())
			release.set()
			return await second
		joined = self.run_async(workers, scenario)
		self.assertEqual((joined["status"], len(calls)), ("joined", 1))
		forced = start_worker(workers, sampler.run_once)
		self.assertIsNone(forced.result(timeout=WATCHDOG_S)["error"])
		self.assertEqual(len(calls), 2)

	def test_an_async_waiter_registered_as_the_collection_ends_is_still_woken(self):
		outcome = {"error": None}
		flight = limits._Flight()
		flight.set(outcome)

		async def after_completion():
			await asyncio.wait_for(flight.wait_async(), WATCHDOG_S)
			self.assertIs(flight.outcome, outcome)
		asyncio.run(after_completion())

		flight = limits._Flight()
		registering, attempting = threading.Event(), threading.Event()
		lock, blocked, workers = flight._lock, [], []
		loop_thread = threading.current_thread()

		class ObservedLock:
			def __enter__(self):
				if threading.current_thread() is not loop_thread:
					acquired = lock.acquire(blocking=False)
					blocked.append(not acquired)
					attempting.set()
					if acquired:
						return
				lock.acquire()

			def __exit__(self, *exc):
				lock.release()

		class HeldWaiters(list):
			def append(self, waiter):
				registering.set()
				if not attempting.wait(WATCHDOG_S):
					raise AssertionError("the setter did not attempt completion during registration")
				super().append(waiter)
		flight._lock = ObservedLock()
		flight._waiters = HeldWaiters()

		def complete():
			registering.wait()
			flight.set(outcome)
		self.addCleanup(release_workers, self, registering, workers)
		setter = start_worker(workers, complete)
		asyncio.run(after_completion())
		setter.result(timeout=WATCHDOG_S)
		self.assertEqual(blocked, [True], "completion could not pass the in-progress registration")

	def test_the_cooldown_counts_from_when_the_collection_really_begins(self):
		clock = [100.0]
		sampler = self.sampler(lambda: [], cooldown_s=30, monotonic=lambda: clock[0], clock=lambda: NOW + clock[0])
		decision, flight = sampler.admit("manual")
		self.assertEqual(decision, "run")
		clock[0] += 40
		sampler._run_admitted(flight)
		clock[0] += 10
		self.assertEqual(sampler.collect_now()["status"], "cooldown")
		self.assertEqual(sampler.collect_window()["last_collect_at"], NOW + 140)

	def test_the_payload_states_the_next_collection_against_its_own_generated_at(self):
		status = {"interval_s": 300.0, "started_at": 1.0, "last_run_at": 2.0, "last_error": None, "generated_at": 500.0, "last_collect_at": 490.0, "next_collect_at": 512.5}
		payload = limits.limits_payload(self.store, hours=1, now=NOW, sampler_status=status)
		self.assertEqual(payload["sampler"], {"interval_s": 300.0, "started_at": 1.0, "last_run_at": 2.0, "last_error": None, "last_collect_at": 490.0, "next_collect_at": NOW + 12.5})
		past = limits.limits_payload(self.store, hours=1, now=NOW, sampler_status={**status, "next_collect_at": 500.0})
		self.assertEqual(past["sampler"]["next_collect_at"], NOW)


class FlightTests(unittest.TestCase):

	def test_the_outcome_is_readable_as_soon_as_the_end_is_observable(self):
		flight, outcome = limits._Flight(), {"error": "collector_failed:ValueError"}
		observable, resume = threading.Event(), threading.Event()
		mark = flight._done.set

		def held():
			mark()
			observable.set()
			resume.wait()
		with patch.object(flight._done, "set", held):
			setter = threading.Thread(target=flight.set, args=(outcome,), daemon=True)
			setter.start()
			try:
				self.assertTrue(observable.wait(WATCHDOG_S), "the setter did not publish completion")
				self.assertTrue(flight.wait(timeout=0), "completion was not observable")
				self.assertIs(flight.outcome, outcome)
			finally:
				release_workers(self, resume, [setter])

	def test_a_closed_loop_registered_first_does_not_keep_a_live_loop_from_waking(self):
		flight, outcome = limits._Flight(), {"error": None}
		# A closed observer loop must not prevent a live observer from waking.
		dead = asyncio.new_event_loop()
		parked = flight.wait_async()

		async def park():
			parked.send(None)
		dead.run_until_complete(park())
		dead.close()
		self.addCleanup(parked.close)

		async def live():
			waiter = asyncio.create_task(flight.wait_async())
			await asyncio.sleep(0)
			self.assertEqual([loop for loop, _ in flight._waiters], [dead, asyncio.get_running_loop()])
			ender = threading.Thread(target=flight.set, args=(outcome,), daemon=True)
			ender.start()
			try:
				await asyncio.wait_for(waiter, WATCHDOG_S)
			finally:
				join_workers(self, [ender])
			return flight.outcome
		self.assertIs(asyncio.run(live()), outcome)

	def test_a_cancelled_waiter_withdraws_only_its_own_registration_while_the_collection_runs(self):
		flight = limits._Flight()

		async def scenario():
			waiters = [asyncio.create_task(flight.wait_async()) for _ in range(3)]
			await asyncio.sleep(0)
			futures = [future for _, future in flight._waiters]
			waiters[0].cancel()
			with self.assertRaises(asyncio.CancelledError):
				await waiters[0]
			remaining = [future for _, future in flight._waiters]
			flight.set()
			await asyncio.wait_for(asyncio.gather(*waiters[1:]), WATCHDOG_S)
			return futures, remaining
		futures, remaining = asyncio.run(scenario())
		self.assertEqual((len(futures), remaining), (3, futures[1:]))

	def test_an_async_waiter_is_woken_by_a_callback_on_its_own_loop_and_never_polls(self):
		flight, calls = limits._Flight(), []

		async def scenario():
			loop = asyncio.get_running_loop()

			async def turn():
				passed = loop.create_future()
				loop.call_soon(passed.set_result, None)
				await passed

			async def no_sleep(delay, result=None):
				raise AssertionError("the waiter polled")
			forward = loop.call_soon_threadsafe

			def spy(callback, *args, **kwargs):
				calls.append(threading.current_thread())
				return forward(callback, *args, **kwargs)

			waiter = asyncio.create_task(flight.wait_async())
			with patch.object(asyncio, "sleep", no_sleep):
				await turn()
				self.assertEqual([owner for owner, _ in flight._waiters], [loop])
				with patch.object(loop, "call_soon_threadsafe", spy):
					ender = threading.Thread(target=flight.set, daemon=True)
					ender.start()
					try:
						await asyncio.wait_for(waiter, WATCHDOG_S)
					finally:
						join_workers(self, [ender])
			self.assertEqual(calls, [ender])
		asyncio.run(scenario())


class CreditTests(unittest.TestCase):
	def test_normalizes_codex_credit_list_to_status_and_times(self):
		body = {"available_count": 2, "total_earned_count": 9, "credits": [
			{"reset_type": "codex_rate_limits", "status": "available", "granted_at": "2026-09-29T18:58:39.740398Z", "expires_at": "2026-10-29T18:58:39.740398Z", "id": "secret-id"},
			{"status": "redeemed", "expires_at": "not a date"},
			{"status": "Bad Status!", "expires_at": "2026-10-29T18:58:39Z"},
			{"status": "available", "expires_at": "2026-11-06T23:48:46"},
			"junk",
		]}
		credits = limits.normalize_credits(body)
		self.assertEqual(credits[0], {"status": "available", "granted_at": dt_epoch("2026-09-29T18:58:39.740398+00:00"), "expires_at": dt_epoch("2026-10-29T18:58:39.740398+00:00")})
		self.assertEqual([(c["status"], c["expires_at"]) for c in credits[1:]], [("available", None)])
		self.assertNotIn("secret", repr(credits))
		self.assertIsNone(limits.normalize_credits({"available_count": 2}))
		self.assertIsNone(limits.normalize_credits(None))

	def test_payload_lists_available_unexpired_credits_and_keeps_the_last_list(self):
		now = 1_800_000_000.0
		raw = {"rate_limit_reset_credits": {"available_count": 3, "applicable_available_count": 0}}
		snapshot = limits.normalize_snapshot("openai-codex", SimpleNamespace(fetched_at=dt(now - 10), plan="Pro", raw=raw,
			windows=(SimpleNamespace(label="Weekly", used_percent=5.0, reset_at=None, scope="account"),)))
		self.assertEqual(snapshot["banked_applicable"], 0)
		credits = [
			{"status": "available", "granted_at": now - 9 * 86400, "expires_at": now + 9 * 86400},
			{"status": "available", "granted_at": now - 30 * 86400, "expires_at": now + 5 * 3600},
			{"status": "available", "granted_at": now - 40 * 86400, "expires_at": now - 60},
			{"status": "redeemed", "granted_at": now - 2 * 86400, "expires_at": now + 86400},
		]
		with tempfile.TemporaryDirectory() as temp:
			store = limits.LimitsStore(Path(temp) / "limits.sqlite3")
			store.record([{"provider": "openai-codex", "error": None, "accounts": [{"id": "7ad3ca", "label": "b", "priority": 1, "snapshot": snapshot, "credits": credits}]}], checked_at=now)
			block = limits.limits_payload(store, hours=24, now=now)["providers"][0]["accounts"][0]["banked_credits"]
			self.assertEqual(block["applicable_count"], 0)
			self.assertEqual(block["fetched_at"], now)
			self.assertEqual([c["expires_at"] for c in block["credits"]], [now + 5 * 3600, now + 9 * 86400])
			later = dict(snapshot, fetched_at=now + 300, banked_applicable=2)
			store.record([{"provider": "openai-codex", "error": None, "accounts": [{"id": "7ad3ca", "label": "b", "priority": 1, "snapshot": later}]}], checked_at=now + 300)
			block = limits.limits_payload(store, hours=24, now=now + 6 * 3600)["providers"][0]["accounts"][0]["banked_credits"]
			self.assertEqual((block["applicable_count"], block["fetched_at"], [c["expires_at"] for c in block["credits"]]), (2, now, [now + 9 * 86400]))

	def test_account_without_a_credit_read_has_none(self):
		with tempfile.TemporaryDirectory() as temp:
			path = Path(temp) / "limits.sqlite3"
			store = limits.LimitsStore(path)
			store.record(codex(account("7ad3ca", NOW - 10, [window("weekly", 40.0, NOW + 3600)])), checked_at=NOW)
			self.assertIsNone(limits.limits_payload(store, hours=24, now=NOW)["providers"][0]["accounts"][0]["banked_credits"])
			with closing(sqlite3.connect(path)) as connection:
				connection.execute("DROP TABLE limit_credits")
				connection.commit()
			self.assertEqual(store.read_account_extras()[0], {})


NO_CLAUDE = lambda clock: None
# Stubbed fetches finish at once and join returns when they do; the bound only catches a hang, so a stalled shared machine cannot turn a finished read into a timeout.
HANG_GUARD_S = 60


REAL_FETCH_ANTHROPIC_USAGE = limits._fetch_anthropic_usage
REAL_FETCH_XAI_USAGE = limits._fetch_xai_usage
REAL_FETCH_XAI_PLAN = limits._fetch_xai_plan


class NoNetworkTestCase(unittest.TestCase):
	"""Intercept default Anthropic and xAI requests before they reach real endpoints."""

	def setUp(self):
		self.network = []
		for name in ("_fetch_anthropic_usage", "_fetch_xai_usage", "_fetch_xai_plan"):
			patcher = patch.object(limits, name, side_effect=lambda token, *args: self.network.append(token))
			patcher.start()
			self.addCleanup(patcher.stop)
		plans = patch.dict(limits._PLAN_READ, clear=True)
		plans.start()
		self.addCleanup(plans.stop)
		inflight = patch.object(limits, "_PLAN_INFLIGHT", set())
		inflight.start()
		self.addCleanup(inflight.stop)
		refreshes = patch.dict(limits._XAI_REFRESH_ASKED, clear=True)
		refreshes.start()
		self.addCleanup(refreshes.stop)


TOKEN = "sk-ant-oat01-secret"


def collect_claude(pool, login, body=lambda token: USAGE_BODY, profile=None, refresher=None, clock=time.time, hermes_calls=None):
	symbols = CollectorTests.symbols(CollectorTests(), pool, hermes_calls)
	profile = profile or (lambda token: "default_claude_max_5x")
	with patch.object(limits, "native_symbols", return_value=symbols):
		return limits.collect_native(join_timeout=HANG_GUARD_S, clock=clock, claude_login=login, claude_profile=profile, claude_refresher=refresher, anthropic_fetcher=body)


# Live Anthropic OAuth usage limits-list shape; values are synthetic.
SCOPED_BODY = {"limits": [
	{"kind": "session", "group": "session", "percent": 22, "severity": "normal", "resets_at": "2026-11-10T04:20:00.478555+00:00", "scope": None, "is_active": False},
	{"kind": "weekly_all", "group": "weekly", "percent": 40, "severity": "normal", "resets_at": "2026-11-12T00:00:00.478581+00:00", "scope": None, "is_active": True},
	{"kind": "weekly_scoped", "group": "weekly", "percent": 7, "severity": "normal", "resets_at": "2026-11-12T00:00:00+00:00", "scope": {"model": {"id": None, "display_name": "Fable"}, "surface": None}, "is_active": False},
]}
USAGE_BODY = {"five_hour": {"utilization": 23.0, "resets_at": "2026-11-10T04:20:00+00:00"}, "seven_day": {"utilization": 40.0, "resets_at": "2026-11-12T00:00:00+00:00"},
	"seven_day_opus": None, "extra_usage": {"is_enabled": False}, **SCOPED_BODY}


class AnthropicScopedLimitsTests(NoNetworkTestCase):
	def test_scoped_entries_become_model_windows_and_account_wide_ones_are_left_to_hermes(self):
		(fable,) = limits.anthropic_scoped_windows(SCOPED_BODY)
		self.assertEqual(fable, {"key": "weekly:fable", "label": "Fable week", "window_seconds": 604800, "scope": "model", "model": "fable",
			"used_percent": 7.0, "resets_at": dt_epoch("2026-11-12T00:00:00+00:00")})
		odd = {"limits": [{"group": "session", "percent": 3, "scope": {"model": {"id": "mist", "display_name": None}}}, "x",
			{"group": "monthly", "percent": 1, "scope": {"model": {"display_name": "Fable"}}}, {"group": "weekly", "scope": {"model": {"display_name": "me@example.com"}}}]}
		self.assertEqual([(w["key"], w["used_percent"]) for w in limits.anthropic_scoped_windows(odd)], [("five_hour:mist", 3.0)])
		self.assertIsNone(limits.anthropic_scoped_windows({"seven_day": {}}))
		self.assertIsNone(limits.anthropic_scoped_windows(None))

	def test_the_body_gives_hermes_windows_under_the_same_keys_then_the_model_limits(self):
		# Existing Hermes samples must retain their window keys for identical labels and scopes.
		body = {**USAGE_BODY, "seven_day_opus": {"utilization": 0.5, "resets_at": None}, "seven_day_sonnet": {"resets_at": None}}
		snapshot = limits.anthropic_snapshot(body, NOW)
		hermes = limits.normalize_snapshot("anthropic", SimpleNamespace(fetched_at=dt(NOW), plan=None, raw=None, windows=(
			SimpleNamespace(label="Current session", used_percent=23.0, reset_at=dt(dt_epoch("2026-11-10T04:20:00+00:00")), scope="account"),
			SimpleNamespace(label="Current week", used_percent=40.0, reset_at=dt(dt_epoch("2026-11-12T00:00:00+00:00")), scope="account"),
			SimpleNamespace(label="Opus week", used_percent=0.5, reset_at=None, scope="model"))))
		self.assertEqual(snapshot["windows"][:3], hermes["windows"])
		# Anthropic utilization is already a percent even when below 1; Hermes's mapper would multiply it by 100.
		self.assertEqual([(w["key"], w["used_percent"]) for w in snapshot["windows"]], [("five_hour", 23.0), ("weekly", 40.0), (hermes["windows"][2]["key"], 0.5), ("weekly:fable", 7.0)])
		self.assertEqual((snapshot["fetched_at"], snapshot["plan"], snapshot["reset_grants"]), (NOW, None, None))
		self.assertIsNone(limits.anthropic_snapshot(None, NOW))

	def test_claude_code_login_is_read_with_one_own_get_and_never_through_hermes(self):
		sent, hermes_calls = [], []
		login = {"token": TOKEN, "expired": False}
		readings = collect_claude({"anthropic": []}, lambda clock: login, lambda token: sent.append(token) or USAGE_BODY, clock=lambda: NOW, hermes_calls=hermes_calls)
		(reading,) = readings
		(account,) = reading["accounts"]
		self.assertEqual((reading["provider"], reading["error"], account["id"], account["label"], account["error"], account["snapshot"]["plan"]),
			("anthropic", None, "claude-code", "Claude Code", None, "default_claude_max_5x"))
		self.assertEqual([(w["key"], w["scope"], w["used_percent"]) for w in account["snapshot"]["windows"]], [("five_hour", "account", 23.0), ("weekly", "account", 40.0), ("weekly:fable", "model", 7.0)])
		self.assertEqual((sent, hermes_calls), ([TOKEN], []))
		self.assertNotIn("secret", repr(readings))
		self.assertEqual(login, {})
		with tempfile.TemporaryDirectory() as temp:
			store = limits.LimitsStore(Path(temp) / "limits.sqlite3")
			store.record(readings, checked_at=NOW)
			(provider,) = limits.limits_payload(store, hours=1, now=NOW)["providers"]
		fable = provider["accounts"][0]["windows"][2]
		self.assertEqual((fable["key"], fable["model"], fable["remaining_percent"], fable["window_seconds"]), ("weekly:fable", "fable", 93.0, 604800))

	def test_pool_accounts_are_read_with_their_own_token_and_codex_still_through_hermes(self):
		pool = {"anthropic": [{"id": "a00001", "priority": 0, "access_token": "sk-ant-oat01-a"}, {"id": "a00002", "priority": 1, "access_token": "sk-ant-oat01-fails"},
			{"id": "a00003", "priority": 2, "access_token": "sk-ant-api03-console"}], "openai-codex": [{"id": "7c202b", "priority": 0, "access_token": "tok-b"}]}
		sent, hermes_calls = [], []
		readings = collect_claude(pool, NO_CLAUDE, lambda token: sent.append(token) or (None if token.endswith("fails") else USAGE_BODY), hermes_calls=hermes_calls)
		by_id = {a["id"]: a for reading in readings for a in reading["accounts"]}
		self.assertEqual([w["key"] for w in by_id["a00001"]["snapshot"]["windows"]], ["five_hour", "weekly", "weekly:fable"])
		self.assertEqual((by_id["a00002"]["error"], by_id["7c202b"]["error"]), ("refresh_failed", None))
		# A Console API key is not an OAuth bearer for the usage endpoint.
		self.assertEqual(by_id["a00003"]["error"], "no_data")
		self.assertEqual((sorted(sent), [provider for provider, _ in hermes_calls]), (["sk-ant-oat01-a", "sk-ant-oat01-fails"], ["openai-codex"]))
		self.assertNotIn("sk-ant", repr(readings))

	def test_a_failed_read_is_a_failed_account(self):
		for body in (lambda token: None, lambda token: {"limits": "broken"}, lambda token: (_ for _ in ()).throw(RuntimeError("429"))):
			(reading,) = collect_claude({}, lambda clock: {"token": TOKEN, "expired": False}, body)
			self.assertEqual((reading["accounts"][0]["error"], reading["accounts"][0]["snapshot"]), ("refresh_failed", None))

	def test_a_refused_read_names_its_http_status_for_pool_and_claude_code_accounts(self):
		class Client:
			def __init__(self, **kwargs):
				pass

			def __enter__(self):
				return self

			def __exit__(self, *exc):
				return False

			def get(self, url, headers):
				return SimpleNamespace(status_code=401, json=lambda: {"type": "error", "error": {"type": "authentication_error", "message": f"bad {TOKEN}"}})

		def read(pool, **kwargs):
			(reading,) = collect_claude(pool, body=REAL_FETCH_ANTHROPIC_USAGE, **kwargs)
			self.assertNotIn("sk-ant", repr(reading))
			return reading["accounts"][0]["error"]
		with patch("httpx.Client", Client), patch.object(limits, "claude_cli_version", return_value=""):
			self.assertEqual(read({"anthropic": [{"id": "a00001", "priority": 0, "access_token": TOKEN}]}, login=NO_CLAUDE), "http_401")
			self.assertEqual(read({}, login=lambda clock: {"token": TOKEN, "expired": False}), "http_401")
		token = xai_jwt("rejected")
		pool = {"xai-oauth": [{"id": "x00001", "priority": 0, "auth_type": "oauth", "access_token": token, "base_url": XAI_ROUTE}]}
		(reading,) = collect_xai(pool, lambda token: "http_401:expired", clock=lambda: NOW)
		self.assertEqual(reading["accounts"][0]["error"], "http_401:expired")

	def test_the_provider_that_serves_claude_codes_login_is_the_one_asked_to_renew_it(self):
		profile = lambda name, *served: SimpleNamespace(name=name, serves_cli_logins=served)
		profiles = [SimpleNamespace(name="old-plugin"), profile("codex-plugin", "codex"), profile("claude-plugin", "claude_code")]
		for source, expected in (("user", "claude-plugin"), ("bundled", "anthropic")):
			asked = []
			limits.renew_claude_code({"fetch_account_usage": asked.append, "list_providers": lambda: profiles, "provider_source": lambda name: source})
			self.assertEqual(asked, [expected], source)

	def test_default_read_asks_for_resets_as_the_installed_claude_code_cli(self):
		calls = []

		class Client:
			def __init__(self, **kwargs):
				calls.append(("client", kwargs))

			def __enter__(self):
				return self

			def __exit__(self, *exc):
				return False

			def get(self, url, headers):
				calls.append(("get", url, headers))
				return SimpleNamespace(status_code=200, json=lambda: SCOPED_BODY)

		for version, agent in (("2.1.318", "claude-cli/2.1.318 (external, cli)"), ("", "claude-code/2.1.0")):
			calls.clear()
			with patch("httpx.Client", Client), patch.object(limits, "claude_cli_version", return_value=version):
				self.assertEqual(REAL_FETCH_ANTHROPIC_USAGE("tok"), SCOPED_BODY)
			(_, client), (_, url, headers) = calls
			self.assertEqual((url, headers["Authorization"], client["follow_redirects"]), ("https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1", "Bearer tok", False))
			# Without an installed CLI, Hermes cannot supply its version to the usage read.
			self.assertEqual(headers.get("User-Agent"), agent)
		calls.clear()

		class Profile(Client):
			def get(self, url, headers):
				calls.append(("get", url, headers))
				return SimpleNamespace(status_code=200, json=lambda: {"organization": {"rate_limit_tier": "default_claude_max_5x"}})

		with patch("httpx.Client", Profile), patch.object(limits, "claude_cli_version", side_effect=AssertionError("no CLI identity for the profile")):
			self.assertEqual(limits._fetch_claude_profile_plan("tok"), "default_claude_max_5x")
		self.assertEqual((calls[1][1], calls[1][2]["User-Agent"], calls[1][2]["Authorization"]), ("https://api.anthropic.com/api/oauth/profile", "claude-code/2.1.0", "Bearer tok"))

	def test_claude_cli_version_is_read_from_the_cli_and_kept_for_six_hours(self):
		saved = dict(limits._CLAUDE_VERSION)
		self.addCleanup(limits._CLAUDE_VERSION.update, saved)
		clock, runs = [0.0], []
		run = lambda output: (lambda: runs.append(output) or output)
		limits._CLAUDE_VERSION.update(checked=float("-inf"), version=None)
		self.assertEqual(limits.claude_cli_version(clock=lambda: clock[0], runner=run("2.1.318 (Claude Code)\n")), "2.1.318")
		clock[0] = limits.CLAUDE_VERSION_TTL_S - 1
		self.assertEqual(limits.claude_cli_version(clock=lambda: clock[0], runner=run("9.9.9")), "2.1.318")
		clock[0] = limits.CLAUDE_VERSION_TTL_S + 1
		self.assertIsNone(limits.claude_cli_version(clock=lambda: clock[0], runner=run("command not found")))
		self.assertEqual(runs, ["2.1.318 (Claude Code)\n", "command not found"])
		clock[0] = 3 * limits.CLAUDE_VERSION_TTL_S
		self.assertIsNone(limits.claude_cli_version(clock=lambda: clock[0], runner=lambda: (_ for _ in ()).throw(OSError("no claude"))))


# Live Anthropic OAuth usage reset-block shape under cedar_ember=1; values are synthetic.
def resets_body(*grants, eligible=True, shares=({"limit_index": 2, "used_percent_of_weekly": 12, "allowance_percent_of_weekly": 50},)):
	return {**SCOPED_BODY, "weekly_scoped_shares": list(shares), "cedar_ember": {"eligible": eligible, "ineligible_reason": None if eligible else "surface", "at_limit": False,
		"exhausted": [], "grants": list(grants), "next_grant_id": None, "weekly_resets_at": None, "cooldown_until": None, "event_props": None}}


def grant(grant_id="grant_fable_1", **fields):
	return {"id": grant_id, "label": "Fable reset", "resets_total": 1, "resets_left": 1, "starts_at": None, "ends_at": "2026-11-19T00:00:00+00:00", "clears": [],
		"paused": False, "usable_now": True, "use_requires_limit": False, "percent_used": {}, "blocking": [], "gives_back_weekly": False, "unavailable_reason": None, **fields}


class AnthropicResetTests(NoNetworkTestCase):
	def test_grants_take_claude_codes_kinds_and_keep_unusable_ones_with_their_reason(self):
		body = resets_body(
			grant("grant_fable_1", gives_back_weekly=True, type="weekly"),
			grant("grant_session", type="session", usable_now=False, unavailable_reason="needs_limit"),
			grant("grant_blocked", type="weekly", usable_now=False, blocking=["five_hour"]),
			grant("grant_clears_week", clears=["seven_day"]),
			grant("grant_full", clears=["five_hour", "seven_day"], resets_left=2),
			grant("grant_paused", type="weekly", paused=True),
			grant("grant_spent", type="weekly", resets_left=0),
			grant("Bad Id!", type="weekly"))
		result = limits.anthropic_reset_grants(body)
		self.assertEqual([(g["id"], g["kind"], g["resets_left"], g["usable"], g["reason"]) for g in result["grants"]], [
			("grant_fable_1", "fable", 1, True, None), ("grant_session", "session", 1, False, "needs_limit"), ("grant_blocked", "weekly", 1, False, "blocked_five_hour"),
			("grant_clears_week", "weekly", 1, True, None), ("grant_full", "full", 2, True, None)])
		self.assertEqual((result["grants"][0]["ends_at"], result["weekly_share_used"]), (dt_epoch("2026-11-19T00:00:00+00:00"), 12.0))
		# Anthropic denies reset eligibility to other clients; absence of the reset block is not a denial.
		self.assertEqual(limits.anthropic_reset_grants(resets_body(grant(), eligible=False))["grants"], [])
		self.assertIsNone(limits.anthropic_reset_grants(SCOPED_BODY))
		self.assertIsNone(limits.anthropic_reset_grants(None))

	def test_collected_resets_are_stored_and_offered_only_while_fresh_and_unexpired(self):
		later = NOW + 86400
		iso = lambda epoch: dt(epoch).isoformat()
		body = resets_body(grant("grant_fable_1", gives_back_weekly=True, ends_at=iso(later + 6 * 86400)), grant("grant_soon", type="session", ends_at=iso(later + 300)))
		reading = lambda at, body: collect_claude({}, lambda clock: {"token": TOKEN, "expired": False}, lambda token: {**USAGE_BODY, **(body(token) or {})}, clock=lambda: at)
		with tempfile.TemporaryDirectory() as temp:
			store = limits.LimitsStore(Path(temp) / "limits.sqlite3")
			store.record(reading(later, lambda token: body), checked_at=later)
			resets = lambda now: limits.limits_payload(store, hours=1, now=now)["providers"][0]["accounts"][0]["reset_grants"]
			self.assertEqual(resets(later), {"fetched_at": later, "weekly_share_used": 12.0, "grants": [
				{"id": "grant_soon", "kind": "session", "resets_left": 1, "ends_at": later + 300, "usable": True, "reason": None, "clears": []},
				{"id": "grant_fable_1", "kind": "fable", "resets_left": 1, "ends_at": later + 6 * 86400, "usable": True, "reason": None, "clears": []}]})
			store.record(reading(later + 60, lambda token: None), checked_at=later + 60)
			self.assertEqual([g["id"] for g in resets(later + 600)["grants"]], ["grant_fable_1"])
			# A stale reset may have been spent elsewhere.
			self.assertIsNone(resets(later + limits.STALE_AFTER_S + 1))
			store.record(reading(later + 120, lambda token: resets_body(grant(), eligible=False)), checked_at=later + 120)
			self.assertEqual(resets(later + 130)["grants"], [])

class ClaudeCodeFallbackTests(NoNetworkTestCase):
	def test_plan_is_read_at_the_first_collection_then_hourly_and_kept_through_a_failure(self):
		clock, tokens, answers = [NOW], [], ["default_claude_max_5x", None, "default_claude_max_20x"]
		profile = lambda token: tokens.append(token) or answers.pop(0)
		plan = lambda: collect_claude({}, lambda c: {"token": TOKEN, "expired": False}, profile=profile, clock=lambda: clock[0])[0]["accounts"][0]["snapshot"]["plan"]
		self.assertEqual((plan(), len(tokens)), ("default_claude_max_5x", 1))
		clock[0] = NOW + limits.PLAN_INTERVAL_S - 1
		self.assertEqual((plan(), len(tokens)), ("default_claude_max_5x", 1))
		clock[0] = NOW + limits.PLAN_INTERVAL_S
		self.assertEqual((plan(), len(tokens)), ("default_claude_max_5x", 2))
		clock[0] += limits.PLAN_RETRY_S - 1
		self.assertEqual((plan(), len(tokens)), ("default_claude_max_5x", 2))
		clock[0] += 1
		self.assertEqual((plan(), tokens), ("default_claude_max_20x", [TOKEN] * 3))
		limits._PLAN_READ.clear()
		answers.append("default_claude_max_5x")
		self.assertEqual((plan(), len(tokens)), ("default_claude_max_5x", 4))

	def test_expired_login_is_refreshed_by_hermes_then_read_again(self):
		# Hermes refresh persists the rotated token to Claude Code's file; the sampler must reread that file.
		files = [{"token": "sk-ant-oat01-old", "expired": True}, {"token": "sk-ant-oat01-new", "expired": False}]
		refreshed, sent = [], []
		(reading,) = collect_claude({}, lambda clock: files.pop(0), lambda token: sent.append(token) or USAGE_BODY, refresher=lambda: refreshed.append(True))
		self.assertEqual((refreshed, sent, reading["accounts"][0]["error"], reading["accounts"][0]["snapshot"]["plan"]), ([True], ["sk-ant-oat01-new"], None, "default_claude_max_5x"))

	def test_default_path_refreshes_through_hermes_then_reads_with_its_own_get(self):
		attempts = guard_credential_side_effects(self)
		files = [{"token": "sk-ant-oat01-old", "expired": True}, {"token": "sk-ant-oat01-new", "expired": False}]
		calls = []
		symbols = CollectorTests.symbols(CollectorTests(), {}, calls)
		with patch.object(limits, "native_symbols", return_value=symbols):
			(reading,) = limits.collect_native(join_timeout=HANG_GUARD_S, claude_login=lambda clock: files.pop(0), claude_profile=lambda token: "default_claude_max_5x")
		self.assertEqual(attempts, [])
		self.assertEqual((calls, self.network), ([("anthropic", {})], ["sk-ant-oat01-new"]))
		self.assertEqual(reading["accounts"][0]["error"], "refresh_failed")

	def test_expired_or_failing_login_is_an_account_error_and_no_login_stays_logged_out(self):
		never = lambda token: self.fail("an expired token is never sent")
		expired = collect_claude({"anthropic": []}, lambda clock: {"token": TOKEN, "expired": True}, never)
		self.assertEqual(expired[0]["accounts"][0]["error"], "token_expired")
		still = collect_claude({}, lambda clock: {"token": TOKEN, "expired": True}, never, refresher=lambda: None)
		self.assertEqual(still[0]["accounts"][0]["error"], "token_expired")
		raising = collect_claude({}, lambda clock: {"token": TOKEN, "expired": True}, never, refresher=lambda: (_ for _ in ()).throw(RuntimeError("invalid_grant")))
		self.assertEqual(raising[0]["accounts"][0]["error"], "token_expired")
		failing = collect_claude({}, lambda clock: {"token": TOKEN, "expired": False}, lambda token: (_ for _ in ()).throw(RuntimeError("401")))
		self.assertEqual((failing[0]["provider"], failing[0]["accounts"][0]["error"]), ("anthropic", "refresh_failed"))
		self.assertEqual(collect_claude({"anthropic": []}, NO_CLAUDE)[0]["error"], "logged_out")
		self.assertEqual(collect_claude({}, NO_CLAUDE), [])

	def test_hermes_pool_wins_over_claude_code(self):
		pool = {"anthropic": [{"id": "a00001", "label": "pool", "priority": 0, "access_token": "sk-ant-oat01-a"}]}
		readings = collect_claude(pool, lambda clock: self.fail("Claude Code is not read when Hermes has a pool"))
		self.assertEqual([a["id"] for a in readings[0]["accounts"]], ["a00001"])

	def test_external_login_opt_out_prevents_even_reading_the_fallback_file(self):
		with tempfile.TemporaryDirectory() as temp, patch.dict(limits.os.environ, {"CLAUDE_CONFIG_DIR": temp}):
			with patch("hermes_cli.config.load_config_readonly", return_value={"auth": {"adopt_external_logins": False}}), patch.object(Path, "read_text", side_effect=AssertionError("unexpected file read")):
				self.assertIsNone(limits.claude_code_login())

	def test_login_reader_is_read_only_and_honours_claude_config_dir(self):
		with tempfile.TemporaryDirectory() as temp:
			path = Path(temp) / ".credentials.json"
			body = '{"claudeAiOauth": {"accessToken": "tok", "refreshToken": "r", "expiresAt": 2000000, "subscriptionType": "team", "rateLimitTier": "default_claude_max_5x"}}'
			with patch.dict(limits.os.environ, {"CLAUDE_CONFIG_DIR": temp}):
				for text, now, expected in ((body, 1000.0, {"token": "tok", "expired": False}), (body, 3000.0, {"token": "tok", "expired": True}), ("{broken", 1000.0, None)):
					with self.subTest(now=now, malformed=text != body):
						path.write_text(text, encoding="utf-8")
						limits.os.utime(path, (100, 100))
						before = path.read_bytes(), path.stat().st_mtime_ns
						self.assertEqual(limits.claude_code_login(clock=lambda: now), expected)
						self.assertEqual((path.read_bytes(), path.stat().st_mtime_ns), before)

	def test_login_reader_accepts_a_byte_order_mark(self):
		# Windows tools can prepend a BOM that plain UTF-8 JSON decoding rejects.
		with tempfile.TemporaryDirectory() as temp:
			body = '{"claudeAiOauth": {"accessToken": "tok", "expiresAt": 2000000}}'
			(Path(temp) / ".credentials.json").write_text(body, encoding="utf-8-sig")
			with patch.dict(limits.os.environ, {"CLAUDE_CONFIG_DIR": temp}):
				self.assertEqual(limits.claude_code_login(clock=lambda: 1000.0), {"token": "tok", "expired": False})


def xai_jwt(tag):
	payload = base64.urlsafe_b64encode(json.dumps({"sub": tag}).encode()).decode().rstrip("=")
	return f"eyJhbGciOiJSUzI1NiJ9.{payload}.c2lnbmF0dXJl"


XAI_ROUTE = "https://api.x.ai/v1"
# Live xAI credits billing response shape; values are synthetic.
XAI_BODY = {"config": {
	"currentPeriod": {"type": "USAGE_PERIOD_TYPE_WEEKLY", "start": "2026-11-14T07:12:58.017604+00:00", "end": "2026-11-21T07:12:58.017604+00:00"},
	"creditUsagePercent": 3.0, "onDemandCap": {"val": 0}, "onDemandUsed": {"val": 0},
	"productUsage": [{"product": "GrokTasks", "usagePercent": 2.0}, {"product": "GrokBuild", "usagePercent": 1.0}],
	"isUnifiedBillingUser": True, "prepaidBalance": {"val": 0}, "topUpMethod": "TOP_UP_METHOD_SAVED_PAYMENT_METHOD",
	"billingPeriodStart": "2026-11-14T07:12:58.017604+00:00", "billingPeriodEnd": "2026-11-21T07:12:58.017604+00:00"}}


def collect_xai(pool, body=lambda token: XAI_BODY, plan=lambda token: "X Premium", clock=time.time, expired=(), hermes_calls=None, root=True, **overrides):
	symbols = CollectorTests.symbols(CollectorTests(), pool, hermes_calls)
	symbols.update({
		"_pool_entry_route_base_url": lambda provider, entry: entry.runtime_base_url, "_pool_entry_host": lambda provider, entry: entry.runtime_base_url,
		"hermes_user_agent": lambda product: f"{product}/9.9.9", "_xai_access_token_is_expiring": lambda token, skew_seconds=0: token in expired,
		"STATUS_EXHAUSTED": "exhausted", "list_profile_names": lambda: ["default"], **overrides})
	with patch.object(limits, "native_symbols", return_value=symbols), patch.object(limits, "_default_home", return_value=Path("/hermes-root" if root else "/hermes-root/profiles/work")), \
			patch("hermes_constants.get_default_hermes_root", return_value=Path("/hermes-root")):
		return limits.collect_native(join_timeout=HANG_GUARD_S, clock=clock, claude_login=NO_CLAUDE, xai_fetcher=body, xai_profile=plan)


class FakeXaiPool:

	def __init__(self, pool, rotations, failing=(), on_refresh=None):
		self.pool, self.rotations, self.failing, self.on_refresh = pool, rotations, set(failing), on_refresh
		self.loaded, self.refreshed = [], []

	def load(self, provider):
		self.loaded.append(provider)
		return self

	def entries(self):
		return [SimpleNamespace(id=row["id"], auth_type=row.get("auth_type"), refresh_token=row.get("refresh_token"), access_token=row.get("access_token"), last_status=row.get("last_status")) for row in self.pool["xai-oauth"]]

	def try_refresh_matching(self, credential_id=None):
		self.refreshed.append(credential_id)
		if self.on_refresh:
			self.on_refresh(credential_id)
		if credential_id in self.failing:
			raise RuntimeError("xai_refresh_failed")
		rotation = self.rotations.get(credential_id)
		row = next(row for row in self.pool["xai-oauth"] if row["id"] == credential_id)
		if rotation == "removed":
			self.pool["xai-oauth"].remove(row)
			return None
		row.update({"access_token": rotation} if isinstance(rotation, str) else rotation or {})
		return SimpleNamespace(id=credential_id)


class XaiLimitsTests(NoNetworkTestCase):
	def test_the_credits_body_is_one_account_wide_pool_window(self):
		snapshot = limits.xai_snapshot(XAI_BODY, NOW)
		self.assertEqual(snapshot, {"fetched_at": NOW, "plan": None, "banked_resets": None, "banked_applicable": None, "windows": [
			window("weekly", 3.0, dt_epoch("2026-11-21T07:12:58.017604+00:00"), "Weekly pool", 604800)]})
		monthly = {"config": {"creditUsagePercent": 50, "billingPeriodStart": "2026-11-01T00:00:00+00:00", "billingPeriodEnd": "2026-12-01T00:00:00+00:00"}}
		self.assertEqual(limits.xai_snapshot(monthly, NOW)["windows"], [window("w2592000", 50.0, dt_epoch("2026-12-01T00:00:00+00:00"), "Usage pool", 2592000)])
		# xAI's protobuf JSON omits zero usage before first use, but still includes the billing period.
		unused = {"config": {key: value for key, value in XAI_BODY["config"].items() if key not in ("creditUsagePercent", "productUsage")}}
		self.assertEqual(limits.xai_snapshot(unused, NOW)["windows"], [window("weekly", 0.0, dt_epoch("2026-11-21T07:12:58.017604+00:00"), "Weekly pool", 604800)])
		self.assertEqual(limits.xai_snapshot({"config": {"onDemandUsed": {"val": 0}}}, NOW)["windows"], [])
		for used in ("3", None):
			self.assertEqual(limits.xai_snapshot({"config": {**XAI_BODY["config"], "creditUsagePercent": used}}, NOW)["windows"], [])
		for body in (None, [], {"config": "broken"}, {"monthlyLimit": 0}):
			self.assertIsNone(limits.xai_snapshot(body, NOW))

	def test_only_an_oauth_token_on_xais_own_route_is_sent_and_only_to_the_billing_read(self):
		tokens = {name: xai_jwt(name) for name in ("ok", "proxy", "http", "old", "fails", "empty")}
		pool = {"xai-oauth": [
			{"id": "x00001", "label": "Grok subscription", "priority": 0, "auth_type": "oauth", "access_token": tokens["ok"], "base_url": XAI_ROUTE},
			{"id": "x00002", "priority": 1, "auth_type": "oauth", "access_token": "xai-apikey0123456789", "base_url": XAI_ROUTE},
			{"id": "x00003", "priority": 2, "auth_type": "oauth", "access_token": tokens["proxy"], "base_url": "https://proxy.example.invalid/v1"},
			{"id": "x00004", "priority": 3, "auth_type": "oauth", "access_token": tokens["http"], "base_url": "http://api.x.ai/v1"},
			{"id": "x00005", "priority": 4, "auth_type": "oauth", "access_token": tokens["old"], "base_url": XAI_ROUTE},
			{"id": "x00006", "priority": 5, "auth_type": "oauth", "access_token": tokens["fails"], "base_url": XAI_ROUTE},
			{"id": "x00007", "priority": 6, "auth_type": "oauth", "access_token": tokens["empty"], "base_url": XAI_ROUTE},
		], "openai-codex": [{"id": "7c202b", "priority": 0, "access_token": "tok-b", "base_url": "https://chatgpt.com/backend-api/codex"}]}
		sent, plans, hermes_calls = [], [], []
		body = lambda token: sent.append(token) or {tokens["fails"]: None, tokens["empty"]: {"config": {}}}.get(token, XAI_BODY)
		readings = collect_xai(pool, body, lambda token: plans.append(token) or "X Premium", clock=lambda: NOW, expired={tokens["old"]}, hermes_calls=hermes_calls)
		by_id = {a["id"]: a for reading in readings for a in reading["accounts"]}
		self.assertEqual(sorted(sent), sorted([tokens["ok"], tokens["fails"], tokens["empty"]]))
		self.assertEqual(plans, [tokens["ok"]])
		self.assertEqual({account_id: by_id[account_id]["error"] for account_id in by_id if account_id.startswith("x")},
			{"x00001": None, "x00002": "no_data", "x00003": "no_data", "x00004": "no_data", "x00005": "token_expired", "x00006": "refresh_failed", "x00007": "no_data"})
		self.assertEqual([provider for provider, _ in hermes_calls], ["openai-codex"])
		self.assertEqual(self.network, [])
		self.assertNotIn("eyJ", repr(readings))
		self.assertNotIn("xai-apikey", repr(readings))
		with tempfile.TemporaryDirectory() as temp:
			path = Path(temp) / "limits.sqlite3"
			store = limits.LimitsStore(path)
			store.record(readings, checked_at=NOW)
			grok = next(p for p in limits.limits_payload(store, hours=1, now=NOW)["providers"] if p["provider"] == "xai-oauth")
			self.assertNotIn(b"eyJ", path.read_bytes())
		account = next(a for a in grok["accounts"] if a["id"] == "x00001")
		self.assertEqual((grok["label"], account["label"], account["plan"]), ("xAI Grok", "Grok subscription", "X Premium"))
		self.assertEqual([(w["key"], w["remaining_percent"], w["window_seconds"]) for w in account["windows"]], [("weekly", 97.0, 604800)])

	def test_grok_lookalikes_userinfo_and_alternate_ports_never_trigger_a_billing_read(self):
		for authority in ("cli-chat-proxy.grok.com:8443", "other@cli-chat-proxy.grok.com", "cli-chat-proxy.grok.com.example.org", "other.grok.com"):
			with self.subTest(authority=authority):
				pool = {"xai-oauth": [{"id": "x00001", "auth_type": "oauth", "access_token": xai_jwt("proxy"), "base_url": f"https://{authority}/v1"}]}
				(reading,) = collect_xai(pool, body=None, plan=None)
				self.assertEqual((reading["accounts"][0]["error"], self.network), ("no_data", []))

	def test_plan_workers_start_only_when_the_hourly_read_or_retry_is_due(self):
		token, now, plans, workers = xai_jwt("ok"), [NOW], [], []
		track_workers(self, workers, "t3sidebar-limits-plan")
		answers = iter(("X Premium", None, "SuperGrok"))
		pool = {"xai-oauth": [{"id": "x00001", "priority": 0, "auth_type": "oauth", "access_token": token, "base_url": XAI_ROUTE}]}
		collect = lambda: collect_xai(pool, plan=lambda token: plans.append(token) or next(answers), clock=lambda: now[0])[0]["accounts"][0]["snapshot"]["plan"]
		self.assertEqual((collect(), plans), ("X Premium", [token]))
		now[0] += limits.PLAN_INTERVAL_S - 1
		self.assertEqual((collect(), plans), ("X Premium", [token]))
		self.assertEqual(len(workers), 1)
		now[0] += 1
		self.assertEqual((collect(), plans), ("X Premium", [token, token]))
		now[0] += limits.PLAN_RETRY_S - 1
		self.assertEqual((collect(), len(workers)), ("X Premium", 2))
		now[0] += 1
		self.assertEqual((collect(), plans), ("SuperGrok", [token] * 3))

	def test_failed_plan_worker_start_does_not_block_the_next_collection(self):
		pool = {"xai-oauth": [{"id": "x00001", "auth_type": "oauth", "access_token": xai_jwt("ok"), "base_url": XAI_ROUTE}]}
		start = threading.Thread.start

		def fail_plan_start(thread):
			if thread.name == "t3sidebar-limits-plan":
				raise RuntimeError("plan worker unavailable")
			start(thread)

		with patch.object(threading.Thread, "start", fail_plan_start), self.assertRaisesRegex(RuntimeError, "plan worker unavailable"):
			collect_xai(pool, clock=lambda: NOW)
		(reading,) = collect_xai(pool, clock=lambda: NOW)
		self.assertEqual(reading["accounts"][0]["snapshot"]["plan"], "X Premium")

	def test_a_token_that_reaches_its_expiry_margin_mid_collection_is_not_sent(self):
		# Credentials may expire after admission but before either xAI request.
		pool = {"xai-oauth": [{"id": "x00001", "priority": 0, "auth_type": "oauth", "access_token": xai_jwt("ok"), "base_url": XAI_ROUTE}]}
		for valid_checks, error, usage_sent, plan_sent in ((1, "token_expired", 0, 0), (2, None, 1, 0)):
			with self.subTest(valid_checks=valid_checks):
				checks, sent, plans = [], [], []
				expiring = lambda token, skew_seconds=0: checks.append(skew_seconds) or len(checks) > valid_checks
				(reading,) = collect_xai(pool, lambda token: sent.append(token) or XAI_BODY, lambda token: plans.append(token) or "X Premium", _xai_access_token_is_expiring=expiring)
				(account,) = reading["accounts"]
				self.assertEqual((account["error"], len(sent), len(plans)), (error, usage_sent, plan_sent))
				self.assertTrue(checks and all(skew == limits.XAI_EXPIRY_MARGIN_S for skew in checks))
				if error is None:
					self.assertIsNone(account["snapshot"]["plan"])

	def test_an_expired_token_is_refreshed_by_hermes_pool_then_read(self):
		# Hermes's pool refresh persists the rotated row for the next pool read.
		old, fresh = xai_jwt("old"), xai_jwt("fresh")
		pool = {"xai-oauth": [{"id": "x00001", "priority": 0, "access_token": old, "refresh_token": "r1", "auth_type": "oauth", "base_url": XAI_ROUTE}]}
		hermes = FakeXaiPool(pool, {"x00001": {"access_token": fresh, "base_url": "https://cli-chat-proxy.grok.com/v1"}})
		sent, plans = [], []
		(reading,) = collect_xai(pool, lambda token: sent.append(token) or XAI_BODY, lambda token: plans.append(token) or "X Premium", expired={old}, load_pool=hermes.load)
		(account,) = reading["accounts"]
		self.assertEqual((hermes.loaded, hermes.refreshed), (["xai-oauth"], ["x00001"]))
		self.assertIsNone(account["error"])
		self.assertEqual((sent, plans, account["snapshot"]["plan"]), ([fresh], [fresh], "X Premium"))
		self.assertNotIn("eyJ", repr(reading))
		self.assertEqual(limits._XAI_REFRESH_ASKED, {})

	def test_the_reread_row_still_needs_oauth_and_an_approved_route(self):
		old, fresh = xai_jwt("old"), xai_jwt("fresh")
		for change in ({"auth_type": "api_key"}, {"base_url": "https://proxy.example.invalid/v1"}):
			with self.subTest(change=change):
				limits._XAI_REFRESH_ASKED.clear()
				pool = {"xai-oauth": [{"id": "x00001", "access_token": old, "refresh_token": "r1", "auth_type": "oauth", "base_url": XAI_ROUTE}]}
				hermes = FakeXaiPool(pool, {"x00001": {"access_token": fresh, **change}})
				billing, plans = [], []
				(reading,) = collect_xai(pool, lambda t: billing.append(t) or XAI_BODY, lambda t: plans.append(t) or "X Premium", expired={old}, load_pool=hermes.load)
				self.assertEqual(hermes.refreshed, ["x00001"])
				self.assertEqual((reading["accounts"][0]["error"], billing, plans), ("no_data", [], []))

	def test_a_refresh_that_leaves_the_token_expired_is_retried_only_after_the_delay(self):
		old = xai_jwt("old")
		pool = {"xai-oauth": [{"id": "x00001", "priority": 0, "access_token": old, "refresh_token": "r1", "auth_type": "oauth", "base_url": XAI_ROUTE}]}
		hermes, now, sent = FakeXaiPool(pool, {}), [1000.0], []
		collect = lambda: collect_xai(pool, lambda token: sent.append(token) or XAI_BODY, expired={old}, load_pool=hermes.load)
		with patch.object(limits, "_monotonic", side_effect=lambda: now[0]):
			for step, refreshes in ((0, 1), (limits.XAI_REFRESH_RETRY_S - 1, 1), (1, 2)):
				now[0] += step
				(reading,) = collect()
				self.assertEqual((reading["accounts"][0]["error"], len(hermes.refreshed)), ("token_expired", refreshes))
		self.assertEqual(sent, [])

	def test_a_refresh_hermes_judges_terminal_reads_as_a_dead_credential(self):
		old = xai_jwt("old")
		pool = {"xai-oauth": [{"id": "x00001", "priority": 0, "access_token": old, "refresh_token": "r1", "auth_type": "oauth", "base_url": XAI_ROUTE}]}
		for rotation in ({"last_status": "dead"}, "removed"):
			with self.subTest(rotation=rotation):
				rows = {"xai-oauth": [dict(row) for row in pool["xai-oauth"]]}
				limits._XAI_REFRESH_ASKED.clear()
				(reading,) = collect_xai(rows, expired={old}, load_pool=FakeXaiPool(rows, {"x00001": rotation}).load)
				self.assertEqual(reading["accounts"][0]["error"], "credential_dead")

	def test_a_pool_reread_that_fails_keeps_the_token_expired(self):
		old = xai_jwt("old")
		pool = {"xai-oauth": [{"id": "x00001", "priority": 0, "access_token": old, "refresh_token": "r1", "auth_type": "oauth", "base_url": XAI_ROUTE}]}
		hermes, reads = FakeXaiPool(pool, {}), []

		def read_pool():
			reads.append(True)
			if len(reads) > 1:
				raise OSError("auth.json locked")
			return pool
		(reading,) = collect_xai(pool, expired={old}, load_pool=hermes.load, read_credential_pool=read_pool)
		self.assertEqual((hermes.refreshed, reading["accounts"][0]["error"]), (["x00001"], "token_expired"))

	def test_an_exhausted_entry_or_any_named_profile_is_left_to_hermes_own_grok_turns(self):
		# A named profile borrows root credentials without sharing root's lock, so refreshing there risks spending the same token twice.
		old = xai_jwt("old")
		profiles = {"list_profile_names": lambda: ["default", "work"]}
		failing = {"list_profile_names": lambda: (_ for _ in ()).throw(OSError("profiles unreadable"))}
		for exhausted, root, overrides in ((True, True, {}), (False, False, {}), (False, True, profiles), (False, True, failing), (False, True, {"list_profile_names": None})):
			with self.subTest(exhausted=exhausted, root=root, overrides=sorted(overrides)):
				row = {"id": "x00001", "priority": 0, "access_token": old, "refresh_token": "r1", "auth_type": "oauth", "base_url": XAI_ROUTE}
				pool = {"xai-oauth": [{**row, "last_status": "exhausted"} if exhausted else row]}
				hermes = FakeXaiPool(pool, {"x00001": xai_jwt("fresh")})
				limits._XAI_REFRESH_ASKED.clear()
				(reading,) = collect_xai(pool, expired={old}, load_pool=hermes.load, root=root, **overrides)
				self.assertEqual((hermes.refreshed, reading["accounts"][0]["error"]), ([], "token_expired"))

	def test_hermes_refreshes_only_oauth_rows_with_a_refresh_token_that_are_still_expiring(self):
		attempts = guard_credential_side_effects(self)
		tokens = {name: xai_jwt(name) for name in ("a", "b", "c", "d", "e", "gone", "healthy", "new-b", "new-e")}
		rows = [
			{"id": "x00001", "access_token": tokens["a"], "refresh_token": "r", "auth_type": "oauth"},
			{"id": "x00002", "access_token": tokens["b"], "refresh_token": "r", "auth_type": "oauth"},
			{"id": "x00003", "access_token": tokens["c"], "refresh_token": "", "auth_type": "oauth"},
			{"id": "x00004", "access_token": tokens["d"], "refresh_token": "r", "auth_type": "api_key"},
			{"id": "x00005", "access_token": tokens["e"], "refresh_token": "r", "auth_type": "oauth"},
			{"id": "gone01", "access_token": tokens["gone"], "refresh_token": "r", "auth_type": "oauth"},
			{"id": "x00006", "access_token": tokens["healthy"], "refresh_token": "r", "auth_type": "oauth"},
		]
		pool = {"xai-oauth": [dict(row, base_url=XAI_ROUTE) for row in rows]}
		# Another process already rotated one discovered token and removed another before the refresh lock was taken.
		current = {"xai-oauth": [dict(row) for row in pool["xai-oauth"] if row["id"] != "gone01"]}
		current["xai-oauth"][1]["access_token"] = tokens["new-b"]
		reads = iter((pool, current))
		hermes = FakeXaiPool(current, {"x00005": tokens["new-e"]}, failing={"x00001"})
		margins, sent = [], []
		expired = {tokens[name] for name in ("a", "b", "c", "d", "e", "gone")}
		expiring = lambda token, skew: margins.append(skew) or token in expired
		(reading,) = collect_xai(pool, body=lambda token: sent.append(token) or XAI_BODY, load_pool=hermes.load,
			read_credential_pool=lambda: next(reads), _xai_access_token_is_expiring=expiring, clock=lambda: NOW)
		self.assertEqual(attempts, [])
		self.assertEqual(hermes.refreshed, ["x00001", "x00005"])
		self.assertEqual(set(margins), {limits.XAI_EXPIRY_MARGIN_S})
		self.assertCountEqual(sent, [tokens[name] for name in ("healthy", "new-b", "new-e")])
		self.assertEqual({a["id"]: a["error"] for a in reading["accounts"]}, {
			"x00001": "token_expired", "x00002": None, "x00003": "token_expired", "x00004": "no_data", "x00005": None,
			"gone01": "credential_dead", "x00006": None,
		})

	def test_an_entry_another_process_exhausts_during_an_earlier_refresh_is_not_refreshed(self):
		rows = [{"id": f"x0000{n}", "access_token": xai_jwt(str(n)), "refresh_token": "r", "auth_type": "oauth"} for n in (1, 2)]
		hermes = FakeXaiPool({"xai-oauth": rows}, {}, on_refresh=lambda credential_id: rows[1].update(last_status="exhausted"))
		limits._refresh_xai_entries({"load_pool": hermes.load, "STATUS_EXHAUSTED": "exhausted", "_xai_access_token_is_expiring": lambda token, skew: True}, ["x00001", "x00002"])
		self.assertEqual((hermes.refreshed, len(hermes.loaded)), (["x00001"], 2))

	def test_without_hermes_pool_refresh_an_expired_token_stays_expired(self):
		old = xai_jwt("old")
		pool = {"xai-oauth": [{"id": "x00001", "priority": 0, "access_token": old, "refresh_token": "r1", "auth_type": "oauth", "base_url": XAI_ROUTE}]}
		(reading,) = collect_xai(pool, expired={old}, load_pool=None)
		self.assertEqual(reading["accounts"][0]["error"], "token_expired")
		self.assertEqual(limits._XAI_REFRESH_ASKED, {})

	def test_a_plan_read_that_hangs_cannot_hold_the_collection_and_is_never_doubled(self):
		token, now = xai_jwt("ok"), [NOW]
		entered, release = threading.Event(), threading.Event()
		reads, workers, timeouts = [], [], []
		pool = {"xai-oauth": [{"id": "x00001", "priority": 0, "auth_type": "oauth", "access_token": token, "base_url": XAI_ROUTE}]}
		join = threading.Thread.join

		def hanging(token):
			reads.append(token)
			entered.set()
			release.wait()
			return "SuperGrok"

		def join_at_deadline(thread, timeout=None):
			if thread.name == "t3sidebar-limits-fetch" or thread in workers and (now[0] == NOW or release.is_set()):
				join(thread, WATCHDOG_S)
				self.assertFalse(thread.is_alive())
				return
			if thread not in workers:
				return join(thread, timeout)
			timeouts.append(timeout)
			self.assertTrue(entered.wait(WATCHDOG_S), "the first plan read entered")
			join(thread, 0)
		track_workers(self, workers, "t3sidebar-limits-plan")
		self.enterContext(patch.object(threading.Thread, "join", join_at_deadline))
		self.addCleanup(release_workers, self, release, workers)
		collect_xai(pool, clock=lambda: now[0])
		now[0] += limits.PLAN_INTERVAL_S
		(reading,) = collect_xai(pool, plan=hanging, clock=lambda: now[0])
		self.assertTrue(workers[1].is_alive())
		self.assertEqual((reading["accounts"][0]["error"], reading["accounts"][0]["snapshot"]["plan"]), (None, "X Premium"))
		(reading,) = collect_xai(pool, plan=hanging, clock=lambda: now[0])
		self.assertEqual((reads, reading["accounts"][0]["snapshot"]["plan"]), ([token], "X Premium"))
		self.assertEqual(len(workers), 2)
		self.assertEqual(timeouts, [limits.PLAN_DEADLINE_S])
		release_workers(self, release, workers)
		(reading,) = collect_xai(pool, plan=hanging, clock=lambda: now[0])
		self.assertEqual((reads, reading["accounts"][0]["snapshot"]["plan"]), ([token], "SuperGrok"))

	def test_the_user_agent_is_hermes_own_at_every_collection(self):
		# Hermes's xAI identity embeds its version and can change between collections.
		pool = {"xai-oauth": [{"id": "x00001", "priority": 0, "auth_type": "oauth", "access_token": xai_jwt("ok"), "base_url": XAI_ROUTE}]}
		sent = []
		with patch.object(limits, "_fetch_xai_usage", side_effect=lambda token, user_agent: sent.append(user_agent) or XAI_BODY):
			for version in ("0.23.1", "0.24.0"):
				collect_xai(pool, body=None, hermes_user_agent=lambda product, version=version: f"{product}/{version}")
		self.assertEqual(sent, ["Hermes-Agent/0.23.1", "Hermes-Agent/0.24.0"])

	def test_without_hermes_xai_helpers_or_a_sane_identity_nothing_is_sent(self):
		pool = {"xai-oauth": [{"id": "x00001", "priority": 0, "auth_type": "oauth", "access_token": xai_jwt("ok"), "base_url": XAI_ROUTE}]}
		for overrides in ({"hermes_user_agent": None}, {"_xai_access_token_is_expiring": None}, {"hermes_user_agent": lambda product: "Hermes\r\nX-Injected: 1"}, {"hermes_user_agent": lambda product: ""}):
			with self.subTest(overrides=sorted(overrides)):
				sent = []
				(reading,) = collect_xai(pool, lambda token: sent.append(token) or XAI_BODY, **overrides)
				self.assertEqual((reading["error"], reading["accounts"], sent), ("unavailable", [], []))

	def test_default_reads_go_only_to_the_grok_billing_surface_named_as_hermes(self):
		calls, answers = [], []

		class Client:
			def __init__(self, **kwargs):
				calls.append(("client", kwargs))

			def __enter__(self):
				return self

			def __exit__(self, *exc):
				return False

			def get(self, url, headers):
				calls.append(("get", url, headers))
				status, body = answers.pop(0)
				return SimpleNamespace(status_code=status, json=lambda: body)

		expected = {"Authorization": "Bearer tok", "Accept": "application/json", "x-xai-token-auth": "xai-grok-cli", "User-Agent": "Hermes-Agent/9.9.9"}
		with patch("httpx.Client", Client):
			answers[:] = [(200, XAI_BODY), (401, {"error": "expired"}), (200, ["not", "a", "body"])]
			self.assertEqual([REAL_FETCH_XAI_USAGE("tok", "Hermes-Agent/9.9.9") for _ in range(3)], [XAI_BODY, "http_401:expired", None])
			gets = [call for call in calls if call[0] == "get"]
			self.assertEqual({(url, tuple(sorted(headers.items()))) for _, url, headers in gets}, {("https://cli-chat-proxy.grok.com/v1/billing?format=credits", tuple(sorted(expected.items())))})
			self.assertTrue(all(kwargs["follow_redirects"] is False for kind, kwargs, *_ in calls if kind == "client"))
			calls.clear()
			answers[:] = [(200, {"subscription_tier_display": " X Premium "}), (200, {"subscription_tier_display": "me@example.com"}), (200, {"subscription_tier_display": "x" * 65}), (500, {})]
			self.assertEqual([REAL_FETCH_XAI_PLAN("tok", "Hermes-Agent/9.9.9") for _ in range(4)], ["X Premium", None, None, None])
			self.assertEqual({url for kind, url, *_ in calls if kind == "get"}, {"https://cli-chat-proxy.grok.com/v1/settings"})


def dt_epoch(text):
	return datetime.fromisoformat(text).timestamp()


if __name__ == "__main__":
	if sys.argv[1:] == ["--compaction-fixture"]:
		with tempfile.TemporaryDirectory() as temp:
			print(json.dumps(compaction_fixture(limits.LimitsStore(Path(temp) / "limits.sqlite3"))))
	else:
		unittest.main()
