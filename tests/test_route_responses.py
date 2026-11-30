"""Every route's status, error code and Cache-Control on success, on a refusal it raises, on an unexpected failure and on invalid input.

Readers and native operations are injected stubs over scratch stores: no native store, provider or credential is reached.
"""
import asyncio
import inspect
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from fastapi import FastAPI, HTTPException, Response
from fastapi.testclient import TestClient
from starlette.requests import Request

from test_backend import backend


class Failure(Exception):
	pass


def fails(kind):
	"""A stub body: a refusal the route must pass on, or an unexpected failure it must map."""
	if kind == "refused":
		raise HTTPException(409, "stub_refusal")
	raise Failure("private detail")


class RouteResponses(unittest.TestCase):
	def setUp(self):
		self.temp = tempfile.TemporaryDirectory(prefix="t3-route-responses-")
		self.addCleanup(self.temp.cleanup)
		self.root = Path(self.temp.name)
		self.mode = "ok"
		self.collect_answer = {"status": "collected", "error": None, "generated_at": 1.0, "last_collect_at": 1.0, "next_collect_at": 2.0}

		def outcome(value):
			if self.mode != "ok":
				fails(self.mode)
			return value

		async def async_outcome(value):
			return outcome(value)

		sampler = self

		class Sampler:
			def status(self):
				return None

			async def collect_now_async(self):
				return outcome(sampler.collect_answer)

		for name, value in (("native_delete_snapshot", lambda profile, sid: outcome({"session_id": sid, "exists": True, "runtime_revision": 0, "runtime_generation": 0})),
			("native_workspace", lambda profile, sid: outcome({"id": sid, "cwd": None, "git_branch": None, "git_repo_root": None, "project": None})),
			("native_session_stats", lambda profile, sid: outcome({"id": sid})),
			("native_set_archived", lambda request, profile, sid, body: async_outcome({"ok": True, "session_id": sid, "archived": body.archived})),
			("native_rename", lambda request, profile, sid, body: async_outcome({"ok": True, "session_id": sid, "title": body.title})),
			("native_delete", lambda request, profile, sid, body: async_outcome({"ok": True, "session_id": sid, "deleted_ids": [sid]}))):
			patcher = patch.object(backend, name, value)
			patcher.start()
			self.addCleanup(patcher.stop)
		for owner, name, value in ((backend.usage_history, "history_payload", lambda *args, **kwargs: outcome({"days": 7})),
			(backend.usage_limits, "limits_payload", lambda *args, **kwargs: outcome({"providers": []})),
			(backend.session_drafts.DraftStore, "sync", lambda store, since, changes, sent_at: outcome({"cursor": 0, "reset": True, "drafts": []}))):
			patcher = patch.object(owner, name, value)
			patcher.start()
			self.addCleanup(patcher.stop)
		app = FastAPI()
		app.include_router(backend.create_router(self.root / "state.sqlite3", lambda: 1_800_000_000.0, profile_reader=lambda: "fixture",
			runtime_reader=lambda request, profile: async_outcome({"sessions": []}),
			sessions_reader=lambda profile, offset, limit, ids: outcome({"sessions": [], "offset": offset, "limit": limit, "has_more": False}),
			archives_reader=lambda profile, offset, limit: outcome({"sessions": [], "offset": offset, "limit": limit, "has_more": False}),
			archive_reader=lambda profile, sid: outcome({"id": sid, "archived": False}),
			history_db_path=self.root / "history.db", limits_path=self.root / "limits.sqlite3", limits_sampler=Sampler,
			limits_redeemer=lambda account: outcome({"status": "not_redeemed"})))
		self.client = TestClient(app)
		self.addCleanup(self.client.close)

	ROUTES = {
		# name: (method, path, body, code of an unexpected failure, or None when the route does not map one)
		"environment": ("GET", "/environment", None, None),
		"runtime": ("GET", "/runtime", None, "native_runtime_unavailable"),
		"sessions": ("GET", "/sessions", None, "native_session_listing_unavailable"),
		"archives": ("GET", "/archives", None, "native_archive_listing_unavailable"),
		"archive state": ("GET", "/sessions/s1/archive", None, "native_archive_state_unavailable"),
		"archive": ("POST", "/sessions/s1/archive", {"archived": True}, "native_archive_unavailable"),
		"snapshot": ("GET", "/sessions/s1/snapshot", None, "native_session_snapshot_unavailable"),
		"workspace": ("GET", "/sessions/s1/workspace", None, "native_workspace_state_unavailable"),
		"stats": ("GET", "/sessions/s1/stats", None, "native_session_stats_unavailable"),
		"delete": ("POST", "/sessions/s1/delete", {"request_id": "r1", "expected_revision": 0, "expected_generation": 0}, "native_delete_unavailable"),
		"drafts": ("POST", "/drafts/sync", {"since": 0, "sent_at": 1.0}, "drafts_sync_failed"),
		"rename": ("POST", "/sessions/s1/title", {"title": "Renamed"}, "native_rename_unavailable"),
		"state": ("GET", "/state", None, None),
		"pin": ("POST", "/sessions/s1", {"action": "pin"}, "native_archive_state_unavailable"),
		"history": ("GET", "/usage/history", None, "usage_history_unavailable"),
		"limits": ("GET", "/usage/limits", None, "usage_limits_unavailable"),
		"collect": ("POST", "/usage/limits/collect", None, "limits_collect_unavailable"),
		"redeem": ("POST", "/usage/limits/redeem", {"provider": "openai-codex", "account": "a1"}, "redeem_unavailable"),
	}

	def call(self, name, mode="ok", query=""):
		method, path, body, _code = self.ROUTES[name]
		self.mode = mode
		response = self.client.request(method, path + query, json=body)
		detail = response.json().get("detail") if response.status_code != 200 else None
		return response.status_code, detail, response.headers.get("cache-control")

	def test_successes_carry_no_store(self):
		for name in self.ROUTES:
			with self.subTest(name):
				self.assertEqual(self.call(name), (200, None, "no-store"))

	def test_a_raised_refusal_keeps_its_status_and_code_without_the_header(self):
		# Stubs behind the routes that pass refusals on; the Usage routes have none to raise, the redeem stub's refusals are below.
		for name, (_method, _path, _body, code) in self.ROUTES.items():
			if code is None or name in ("history", "limits", "collect", "redeem"):
				continue
			with self.subTest(name):
				self.assertEqual(self.call(name, "refused"), (409, "stub_refusal", None))

	def test_an_unexpected_failure_is_the_route_own_503_without_the_header(self):
		for name, (_method, _path, _body, code) in self.ROUTES.items():
			if code is None:
				continue
			with self.subTest(name):
				self.assertEqual(self.call(name, "failed"), (503, code, None))

	def test_invalid_input_is_422_without_the_header(self):
		for name in self.ROUTES:
			with self.subTest(name):
				status, _detail, header = self.call(name, query="?profile=another")
				self.assertEqual((status, header), (422, None))
		for method, path, body in (("GET", "/sessions?limit=0", None), ("POST", "/sessions/s1/title", {}), ("GET", "/sessions/bad%20id/stats", None), ("POST", "/usage/limits/redeem", {"provider": "anthropic", "account": "a1"})):
			with self.subTest(path):
				response = self.client.request(method, path, json=body)
				self.assertEqual((response.status_code, response.headers.get("cache-control")), (422, None))

	def test_cancellation_is_not_mapped_to_a_503(self):
		async def cancelled(request, profile):
			raise asyncio.CancelledError()
		api = backend.create_router(self.root / "state.sqlite3", profile_reader=lambda: "fixture", runtime_reader=cancelled)
		endpoint = next(route.endpoint for route in api.routes if route.path == "/runtime")
		request = Request({"type": "http", "method": "GET", "path": "/runtime", "query_string": b"", "headers": []})
		# Before the shared no-store dependency, each route took the response as a parameter; the same call then still works.
		extra = {"response": Response()} if "response" in inspect.signature(endpoint).parameters else {}
		with self.assertRaises(asyncio.CancelledError):
			asyncio.run(endpoint(request, **extra))

	def test_an_unexpected_failure_stays_the_cause_of_its_503(self):
		error = Failure("private detail")

		async def failing(request, profile):
			raise error
		api = backend.create_router(self.root / "state.sqlite3", profile_reader=lambda: "fixture", runtime_reader=failing)
		endpoint = next(route.endpoint for route in api.routes if route.path == "/runtime")
		request = Request({"type": "http", "method": "GET", "path": "/runtime", "query_string": b"", "headers": []})
		with self.assertRaises(HTTPException) as mapped:
			asyncio.run(endpoint(request))
		self.assertEqual((mapped.exception.status_code, mapped.exception.detail), (503, "native_runtime_unavailable"))
		# Kept for the server's own log of the 503, which the response never shows.
		self.assertIs(mapped.exception.__cause__, error)

	def test_an_async_route_answers_while_every_worker_thread_is_taken(self):
		import anyio
		from httpx import ASGITransport, AsyncClient

		async def reader(request, profile):
			return {"sessions": []}
		app = FastAPI()
		app.include_router(backend.create_router(self.root / "state.sqlite3", profile_reader=lambda: "fixture", runtime_reader=reader))

		async def scenario():
			async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
				limiter = anyio.to_thread.current_default_thread_limiter()
				tokens = limiter.total_tokens
				limiter.total_tokens = 1
				try:
					# The only worker thread token is held: setting the header must not need one.
					async with limiter:
						request = asyncio.ensure_future(client.get("/runtime"))
						await anyio.wait_all_tasks_blocked()
						answered = request.done()
					response = await request
				finally:
					limiter.total_tokens = tokens
				return answered, response.status_code, response.headers.get("cache-control")
		self.assertEqual(asyncio.run(scenario()), (True, 200, "no-store"))

	def test_the_routes_that_map_failures_their_own_way_keep_doing_so(self):
		# Usage history and limits answer 422 for a bad argument; redeem answers 404 and 409 for an unknown account and a redemption in progress.
		for owner, name in ((backend.usage_history, "history_payload"), (backend.usage_limits, "limits_payload")):
			with patch.object(owner, name, side_effect=ValueError("days must be one of 1, 7, 30, 90")):
				route = "history" if owner is backend.usage_history else "limits"
				self.assertEqual(self.call(route), (422, "days must be one of 1, 7, 30, 90", None))
		for error, expected in ((LookupError("a1"), (404, "account_not_found", None)), (backend.banked_reset.Busy(), (409, "redeem_in_progress", None))):
			app = FastAPI()

			def redeemer(account, error=error):
				raise error
			app.include_router(backend.create_router(self.root / "state.sqlite3", profile_reader=lambda: "fixture", limits_redeemer=redeemer))
			with TestClient(app) as client:
				response = client.post("/usage/limits/redeem", json={"provider": "openai-codex", "account": "a1"})
			self.assertEqual((response.status_code, response.json()["detail"], response.headers.get("cache-control")), expected)
		self.collect_answer = {**self.collect_answer, "error": "collector_failed:ValueError"}
		self.assertEqual(self.call("collect"), (503, "limits_collect_failed", None))
		archived = FastAPI()
		archived.include_router(backend.create_router(self.root / "state.sqlite3", profile_reader=lambda: "fixture", archive_reader=lambda profile, sid: {"id": sid, "archived": True}))
		with TestClient(archived) as client:
			response = client.post("/sessions/s1", json={"action": "pin"})
		self.assertEqual((response.status_code, response.json()["detail"], response.headers.get("cache-control")), (409, "native_session_archived", None))


if __name__ == "__main__":
	unittest.main()
