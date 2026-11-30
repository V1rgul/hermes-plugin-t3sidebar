"""Usage page HTTP routes: profile assertion, validation, and sampler start policy.

Every router here injects scratch paths, a fixed clock and a fake sampler starter, so no test reads live state or reaches provider credentials.
"""

from contextlib import closing
import importlib.util
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import unittest

from fastapi import FastAPI
from fastapi.testclient import TestClient


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("hermes_dashboard_plugin_hermes_t3sidebar_usage_routes_test", ROOT / "dashboard/plugin_api.py")
assert SPEC is not None and SPEC.loader is not None
backend = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = backend
SPEC.loader.exec_module(backend)

PREFIX = "/api/plugins/hermes-t3sidebar"
NOW = 1_793_224_518.0
# Minimal Hermes state.db shape the aggregator reads; empty tables avoid any pricing lookup.
SCHEMA = """
CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, parent_session_id TEXT, title TEXT, started_at REAL NOT NULL);
CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, tool_calls TEXT, reasoning TEXT, reasoning_content TEXT, timestamp REAL NOT NULL, token_count INTEGER, active INTEGER NOT NULL DEFAULT 1, compacted INTEGER NOT NULL DEFAULT 0, display_kind TEXT, _compressed_summary INTEGER NOT NULL DEFAULT 0);
CREATE TABLE session_model_usage (session_id TEXT NOT NULL, model TEXT NOT NULL, billing_provider TEXT NOT NULL DEFAULT '', billing_base_url TEXT NOT NULL DEFAULT '', billing_mode TEXT NOT NULL DEFAULT '', task TEXT NOT NULL DEFAULT '', api_call_count INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0, estimated_cost_usd REAL NOT NULL DEFAULT 0, actual_cost_usd REAL NOT NULL DEFAULT 0, cost_status TEXT, cost_source TEXT, first_seen REAL, last_seen REAL);
"""


class FakeSampler:
	def status(self):
		return {"interval_s": 300.0, "started_at": NOW - 600, "last_run_at": NOW - 60, "last_error": None}


class UsageRouteTests(unittest.TestCase):
	def setUp(self):
		self.temp = tempfile.TemporaryDirectory()
		self.addCleanup(self.temp.cleanup)
		root = Path(self.temp.name)
		self.db = root / "state.db"
		with closing(sqlite3.connect(self.db)) as connection:
			connection.executescript(SCHEMA)
		self.limits = root / "usage-limits.sqlite3"
		self.starts = 0

	def starter(self):
		self.starts += 1
		return FakeSampler()

	def client(self, **kwargs):
		app = FastAPI()
		options = dict(profile_reader=lambda: "default", history_db_path=self.db, limits_path=self.limits, clock=lambda: NOW, limits_sampler=self.starter)
		options.update(kwargs)
		app.include_router(backend.create_router(Path(self.temp.name) / "metadata.sqlite3", **options), prefix=PREFIX)
		client = TestClient(app)
		self.addCleanup(client.close)
		return client

	def test_history_returns_contract_shape_for_current_profile(self):
		response = self.client().get(f"{PREFIX}/usage/history?days=7&tz=Europe%2FParis&profile=default")
		self.assertEqual(response.status_code, 200, response.text)
		body = response.json()
		self.assertEqual(body["profile"], "default")
		self.assertEqual((body["days"], body["tz"], body["resolution"], body["bucket_minutes"]), (7, "Europe/Paris", "60m", 60))
		# Six whole days in hourly steps plus today's steps up to the one in progress (stretched by an hour on a fall-back night).
		self.assertTrue(6 * 24 < len(body["buckets"]) <= 7 * 24, len(body["buckets"]))
		self.assertIn(body["window_end"] - body["buckets"][-1], (3600, 7200))
		self.assertEqual((body["by_provider"], body["by_model"]), ([], []))
		self.assertEqual(response.headers["cache-control"], "no-store")

	def test_history_hourly_window(self):
		body = self.client().get(f"{PREFIX}/usage/history?days=1&tz=UTC").json()
		self.assertEqual((body["resolution"], len(body["buckets"])), ("10m", 144))

	def test_history_rejects_bad_arguments_and_foreign_profiles(self):
		client = self.client()
		for query in ("days=3&tz=UTC", "days=7&tz=Not%2FAZone", "days=x&tz=UTC", "days=7&tz=UTC&profile=other", "days=7&tz=UTC&extra=1"):
			self.assertEqual(client.get(f"{PREFIX}/usage/history?{query}").status_code, 422, query)

	def test_history_unreadable_store_is_unavailable_not_empty(self):
		response = self.client(history_db_path=Path(self.temp.name) / "missing.db").get(f"{PREFIX}/usage/history?days=7&tz=UTC")
		self.assertEqual(response.status_code, 503)

	def test_limits_reads_missing_store_without_creating_it(self):
		response = self.client().get(f"{PREFIX}/usage/limits?hours=24&profile=default")
		self.assertEqual(response.status_code, 200, response.text)
		body = response.json()
		self.assertEqual((body["profile"], body["providers"]), ("default", []))
		self.assertEqual(body["sampler"]["interval_s"], 300.0)
		self.assertFalse(self.limits.exists())
		self.assertEqual(self.starts, 1)

	def test_limits_validates_hours_and_parameters(self):
		client = self.client()
		for query in ("hours=0", "hours=841", "hours=x", "hours=24&days=7"):
			self.assertEqual(client.get(f"{PREFIX}/usage/limits?{query}").status_code, 422, query)

	def test_runtime_poll_starts_sampler(self):
		async def runtime(request, profile):
			return {"sessions": []}
		self.assertEqual(self.client(runtime_reader=runtime).get(f"{PREFIX}/runtime").status_code, 200)
		self.assertEqual(self.starts, 1)

	def test_failing_sampler_never_fails_requests(self):
		def broken():
			raise RuntimeError("no secret scope")
		async def runtime(request, profile):
			return {"sessions": []}
		client = self.client(limits_sampler=broken, runtime_reader=runtime)
		self.assertEqual(client.get(f"{PREFIX}/runtime").status_code, 200)
		body = client.get(f"{PREFIX}/usage/limits").json()
		self.assertIsNone(body["sampler"]["started_at"])

	def test_only_the_production_router_samples(self):
		calls = []
		original = backend.ensure_limits_sampler
		backend.ensure_limits_sampler = lambda: calls.append(1)
		self.addCleanup(setattr, backend, "ensure_limits_sampler", original)
		async def runtime(request, profile):
			return {"sessions": []}
		app = FastAPI()
		app.include_router(backend.create_router(Path(self.temp.name) / "metadata.sqlite3", profile_reader=lambda: "default", runtime_reader=runtime))
		with TestClient(app) as client:
			self.assertEqual(client.get("/runtime").status_code, 200)
		self.assertEqual(calls, [])
		# The module-level router is the one Hermes mounts; it must carry the real starter.
		self.assertIs(backend.router.t3sidebar_limits_sampler, original)

	def test_redeem_passes_the_account_and_records_a_fresh_reading_after_a_reset(self):
		redeemed, runs = [], []
		class Sampler(FakeSampler):
			def run_once(self):
				runs.append(1)
		def redeemer(account_id):
			redeemed.append(account_id)
			return {"status": "reset", "available_count": 1, "windows_reset": 2}
		response = self.client(limits_redeemer=redeemer, limits_sampler=Sampler).post(f"{PREFIX}/usage/limits/redeem?profile=default", json={"provider": "openai-codex", "account": "7ad3ca"})
		self.assertEqual(response.status_code, 200, response.text)
		self.assertEqual(response.json(), {"status": "reset", "available_count": 1, "windows_reset": 2, "profile": "default"})
		self.assertEqual(response.headers["cache-control"], "no-store")
		self.assertEqual((redeemed, runs), (["7ad3ca"], [1]))

	def test_redeem_refusals_record_nothing_and_failures_map_to_codes(self):
		runs = []
		class Sampler(FakeSampler):
			def run_once(self):
				runs.append(1)
		def refuse(account_id):
			return {"status": "nothing_to_reset", "available_count": 2, "windows_reset": 0}
		body = {"provider": "openai-codex", "account": "7ad3ca"}
		self.assertEqual(self.client(limits_redeemer=refuse, limits_sampler=Sampler).post(f"{PREFIX}/usage/limits/redeem", json=body).json()["status"], "nothing_to_reset")
		self.assertEqual(runs, [])
		for error, code in ((LookupError(), 404), (backend.banked_reset.Busy(), 409), (RuntimeError("boom"), 503)):
			def failing(account_id, error=error):
				raise error
			response = self.client(limits_redeemer=failing).post(f"{PREFIX}/usage/limits/redeem", json=body)
			self.assertEqual(response.status_code, code, response.text)
			self.assertNotIn("boom", response.text)

	def test_anthropic_redeem_passes_the_named_reset_and_records_a_fresh_reading_after_it(self):
		claimed, runs = [], []
		class Sampler(FakeSampler):
			def run_once(self):
				runs.append(1)
		def claim(account_id, grant_id, status="reset"):
			claimed.append((account_id, grant_id))
			return {"status": status, "resets_left": 0}
		body = {"provider": "anthropic", "account": "claude-code", "grant": "grant_fable_1"}
		response = self.client(anthropic_redeemer=claim, limits_redeemer=lambda account: self.fail("not Codex"), limits_sampler=Sampler).post(f"{PREFIX}/usage/limits/redeem?profile=default", json=body)
		self.assertEqual(response.status_code, 200, response.text)
		self.assertEqual(response.json(), {"status": "reset", "resets_left": 0, "profile": "default"})
		self.assertEqual((claimed, runs), ([("claude-code", "grant_fable_1")], [1]))
		refused = self.client(anthropic_redeemer=lambda account, grant: claim(account, grant, "not_limited"), limits_sampler=Sampler).post(f"{PREFIX}/usage/limits/redeem", json=body)
		self.assertEqual((refused.json()["status"], runs), ("not_limited", [1]))
		# A Codex body never names a grant, and an Anthropic one always does.
		client = self.client(anthropic_redeemer=lambda account, grant: self.fail("not sent"), limits_redeemer=lambda account: self.fail("not sent"))
		for bad in ({"provider": "openai-codex", "account": "7ad3ca", "grant": "grant_fable_1"}, {"provider": "anthropic", "account": "claude-code", "grant": "Bad!"}):
			self.assertEqual(client.post(f"{PREFIX}/usage/limits/redeem", json=bad).status_code, 422, bad)

	def test_redeem_validates_its_body_and_profile(self):
		calls = []
		client = self.client(limits_redeemer=lambda account_id: calls.append(account_id))
		for body in ({"provider": "anthropic", "account": "7ad3ca"}, {"provider": "openai-codex", "account": "../x"}, {"provider": "openai-codex"}, {"provider": "openai-codex", "account": "7ad3ca", "force": False}):
			self.assertEqual(client.post(f"{PREFIX}/usage/limits/redeem", json=body).status_code, 422, body)
		self.assertEqual(client.post(f"{PREFIX}/usage/limits/redeem?profile=other", json={"provider": "openai-codex", "account": "7ad3ca"}).status_code, 422)
		self.assertEqual(calls, [])

	def test_collect_reads_the_providers_through_the_sampler_and_reports_its_cooldown(self):
		answers = [{"status": "collected", "error": None, "generated_at": NOW, "last_collect_at": NOW, "next_collect_at": NOW + 30}, {"status": "cooldown", "error": None, "generated_at": NOW + 17.7, "last_collect_at": NOW, "next_collect_at": NOW + 30}]
		class Sampler(FakeSampler):
			async def collect_now_async(self):
				return answers.pop(0)
		client = self.client(limits_sampler=Sampler)
		first = client.post(f"{PREFIX}/usage/limits/collect?profile=default")
		self.assertEqual(first.status_code, 200, first.text)
		self.assertEqual(first.json(), {"status": "collected", "error": None, "generated_at": NOW, "last_collect_at": NOW, "next_collect_at": NOW + 30, "profile": "default"})
		self.assertEqual(first.headers["cache-control"], "no-store")
		self.assertNotIn("retry-after", first.headers)
		second = client.post(f"{PREFIX}/usage/limits/collect")
		self.assertEqual((second.status_code, second.json()["status"], second.headers["retry-after"]), (200, "cooldown", "13"))
		self.assertEqual(client.post(f"{PREFIX}/usage/limits/collect?profile=other").status_code, 422)
		self.assertEqual(client.get(f"{PREFIX}/usage/limits/collect").status_code, 405)
		self.assertEqual(answers, [])

	def test_collect_without_a_sampler_or_with_a_failing_one_is_unavailable(self):
		class Broken(FakeSampler):
			async def collect_now_async(self):
				raise RuntimeError("Bearer secret-token")
		class Failed(FakeSampler):
			async def collect_now_async(self):
				return {"status": "collected", "error": "collector_failed:ValueError", "generated_at": NOW, "last_collect_at": NOW, "next_collect_at": NOW + 30}
		for starter, detail in ((None, "limits_sampler_unavailable"), (Broken, "limits_collect_unavailable"), (Failed, "limits_collect_failed")):
			response = self.client(limits_sampler=starter).post(f"{PREFIX}/usage/limits/collect")
			self.assertEqual((response.status_code, response.json()["detail"]), (503, detail))
			self.assertNotIn("secret", response.text)

	def test_a_real_collection_failure_answers_503_even_while_its_worker_has_not_returned(self):
		# The real sampler, its worker held right after it wakes its waiters: the route must still read the failure it stored.
		home = Path(self.temp.name) / "home"
		home.mkdir()

		def broken():
			raise ValueError("Bearer secret-token")
		sampler = backend.usage_limits.LimitsSampler(backend.usage_limits.LimitsStore(self.limits), home_resolver=lambda: home, collector=broken, cooldown_s=30)
		self.addCleanup(sampler.stop)
		gate = threading.Event()
		self.addCleanup(gate.set)
		original = sampler._release

		def release(flight, *args, **kwargs):
			original(flight, *args, **kwargs)
			if threading.current_thread().name == "t3sidebar-limits-collect":
				gate.wait(5)
		sampler._release = release
		try:
			response = self.client(limits_sampler=lambda: sampler).post(f"{PREFIX}/usage/limits/collect")
		finally:
			gate.set()
		self.assertEqual((response.status_code, response.json().get("detail")), (503, "limits_collect_failed"))
		self.assertNotIn("secret", response.text)


	def test_there_is_no_experimental_settings_route(self):
		# Every Codex account's banked-reset list is always read; the switch and its routes are gone.
		client = self.client()
		self.assertEqual(client.get(f"{PREFIX}/settings/experimental").status_code, 404)
		self.assertEqual(client.put(f"{PREFIX}/settings/experimental/pool_credits", json={"enabled": False}).status_code, 404)

if __name__ == "__main__":
	unittest.main()
