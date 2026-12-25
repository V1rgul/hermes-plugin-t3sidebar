import asyncio
import hashlib
import inspect
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from fastapi import FastAPI, HTTPException, Response
from fastapi.encoders import jsonable_encoder
from fastapi.testclient import TestClient
from starlette.requests import Request

from test_backend import backend


class Failure(Exception):
	pass


def fails(kind):
	if kind == "refused":
		raise HTTPException(409, "stub_refusal")
	raise Failure("private detail")


class RouteResponses(unittest.TestCase):
	def setUp(self):
		self.temp = tempfile.TemporaryDirectory(prefix="t3-route-responses-")
		self.addCleanup(self.temp.cleanup)
		self.root = Path(self.temp.name)
		self.mode = "ok"
		self.cards: list[dict] = []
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
			sessions_reader=lambda profile, offset, limit, ids: outcome({"sessions": self.cards, "offset": offset, "limit": limit, "has_more": False}),
			archives_reader=lambda profile, offset, limit: outcome({"sessions": self.cards, "offset": offset, "limit": limit, "has_more": False}),
			cards_reader=lambda profile, ids: outcome({"sessions": self.cards, "profile": "ignored"}),
			scheduled_reader=lambda profile: outcome({"sessions": self.cards}),
			archive_reader=lambda profile, sid: outcome({"id": sid, "archived": False}),
			history_db_path=self.root / "history.db", limits_path=self.root / "limits.sqlite3", limits_sampler=Sampler,
			limits_redeemer=lambda account: outcome({"status": "not_redeemed"}), auth_refresher=lambda provider, account: outcome({"status": "refreshed"})))
		self.client = TestClient(app)
		self.addCleanup(self.client.close)

	ROUTES = {
		"environment": ("GET", "/environment", None, None),
		"runtime": ("GET", "/runtime", None, "native_runtime_unavailable"),
		"sessions": ("GET", "/sessions", None, "native_session_listing_unavailable"),
		"archives": ("GET", "/archives", None, "native_archive_listing_unavailable"),
		"scheduled": ("GET", "/scheduled", None, "native_scheduled_listing_unavailable"),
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
		"auth refresh": ("POST", "/usage/limits/auth-refresh", {"provider": "openai-codex", "account": "a1"}, "auth_refresh_unavailable"),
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

	def test_stored_listings_render_compact_json_without_a_recursive_encoder_pass(self):
		self.cards = [{"id": "tip", "_lineage_root_id": "root", "_lineage_ids": ["root", "tip"], "project": {"name": "Été", "icon": None}, "last_active": 1.25, "unread": False}]
		page = {"offset": 0, "limit": 500, "has_more": False}
		for path, fields in (("/sessions", page), ("/archives", page), ("/cards?id=tip", {})):
			with self.subTest(path), patch("fastapi.encoders.jsonable_encoder", wraps=jsonable_encoder) as encode:
				expected = json.dumps({"sessions": self.cards, **fields, "profile": "fixture"}, ensure_ascii=False, separators=(",", ":")).encode()
				response = self.client.get(path)
				self.assertEqual(response.status_code, 200, response.text)
				self.assertEqual(response.headers["content-type"], "application/json")
				self.assertEqual(response.headers["cache-control"], "no-store")
				self.assertEqual(response.content, expected)
				encode.assert_not_called()

	def test_only_a_freshly_read_identical_head_can_replace_the_listing_with_a_receipt(self):
		self.assertIs(self.client.get("/state").json()["listing_tags"], True)
		for path in ("/sessions", "/archives"):
			with self.subTest(path):
				self.cards = [{"id": "a", "project": {"name": "Été"}, "total_tokens": 9}, {"id": "b"}]
				original = self.client.get(path)
				plain = original.json()
				with patch.object(backend.JSONResponse, "render", autospec=True, side_effect=backend.JSONResponse.render) as render:
					response = self.client.get(path, params={"poll": "first"})
					self.assertEqual(sum("sessions" in args[1] for args, _ in render.call_args_list), 1)
				self.assertEqual(response.headers["content-type"], "application/json")
				self.assertEqual(response.headers["cache-control"], "no-store")
				self.assertEqual(int(response.headers["content-length"]), len(response.content))
				full = response.json()
				tag = full.pop("page_tag")
				self.assertEqual(full, plain)
				self.assertEqual(tag, hashlib.sha256(original.content).hexdigest())
				query = {"poll": "second", "if_page": tag}
				hit = self.client.get(path, params=query)
				self.assertEqual(hit.json(), {"profile": "fixture", "unchanged": tag})
				self.assertEqual(hit.headers["cache-control"], "no-store")
				for extra in ({"limit": 100}, {"if_page": "0" * 64}):
					self.assertEqual(self.client.get(path, params={**query, **extra}).json()["sessions"], self.cards)
				for extra in ({"profile": "foreign"}, {"if_page": "bad"}, {"offset": 500}):
					self.assertEqual(self.client.get(path, params={**query, **extra}).status_code, 422)
				self.mode = "failed"
				self.assertEqual(self.client.get(path, params=query).status_code, 503)
				self.mode = "ok"
				for change in ({"total_tokens": 10}, {"total_tokens": 9, "project": {"name": "Winter"}}):
					self.cards[0].update(change)
					fresh = self.client.get(path, params=query).json()
					self.assertEqual(fresh["sessions"], self.cards)
					self.assertNotEqual(fresh["page_tag"], tag)
				self.cards = list(reversed(plain["sessions"]))
				self.assertEqual(self.client.get(path, params=query).json()["sessions"], self.cards)
				self.cards = [{"id": "x", "_sa_private": "hidden"}]
				fallback = self.client.get(path, params=query).json()
				self.assertEqual(fallback["sessions"], [{"id": "x"}])
				self.assertNotIn("page_tag", fallback)

	def test_an_unchanged_state_is_replaced_by_a_receipt_until_its_content_changes(self):
		full = self.client.get("/state")
		tag = full.json()["page_tag"]
		untagged = full.content.replace(f',"page_tag":"{tag}"'.encode(), b"")
		self.assertEqual(tag, hashlib.sha256(untagged).hexdigest())
		self.assertEqual(untagged, backend.StateRead(sessions={}).model_dump_json().encode())
		self.assertEqual(full.headers["content-type"], "application/json")
		hit = self.client.get("/state", params={"if_page": tag})
		self.assertEqual(hit.json(), {"profile": "fixture", "unchanged": tag})
		self.assertEqual(hit.headers["cache-control"], "no-store")
		self.assertEqual(self.client.get("/state", params={"if_page": "0" * 64}).json(), full.json())
		self.assertEqual(self.client.post("/sessions/s1", json={"action": "pin"}).status_code, 200)
		changed = self.client.get("/state", params={"if_page": tag}).json()
		self.assertTrue(changed["sessions"]["s1"]["pinned"])
		self.assertNotEqual(changed["page_tag"], tag)

	def test_stored_listings_keep_fastapi_filtering_and_serialization_errors(self):
		self.cards = [{"id": "s1", "project": {"name": "P", "_sa_private": "hidden"}}]
		self.assertEqual(self.client.get("/cards?id=s1").json()["sessions"], [{"id": "s1", "project": {"name": "P"}}])
		self.cards = [{"id": "s1", "title": b"legacy"}]
		self.assertEqual(self.client.get("/cards?id=s1").json()["sessions"][0]["title"], "legacy")
		self.cards = [{"id": "s1", "last_active": float("inf")}]
		with self.assertRaises(ValueError):
			self.client.get("/cards?id=s1")

	def test_a_raised_refusal_keeps_its_status_and_code_without_the_header(self):
		for name, (_method, _path, _body, code) in self.ROUTES.items():
			if code is None or name in ("history", "limits", "collect", "redeem", "auth refresh"):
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
		# Keep compatibility with direct callers that supply a Response.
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
					async with asyncio.TaskGroup() as group:
						# Hold the only AnyIO worker token to catch a sync dependency.
						async with limiter:
							request = group.create_task(client.get("/runtime"))
							await anyio.wait_all_tasks_blocked()
							answered = request.done()
					response = request.result()
				finally:
					limiter.total_tokens = tokens
				return answered, response.status_code, response.headers.get("cache-control")
		self.assertEqual(asyncio.run(asyncio.wait_for(scenario(), timeout=60)), (True, 200, "no-store"))

	def test_the_routes_that_map_failures_their_own_way_keep_doing_so(self):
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
		for error, expected in ((LookupError("a1"), (404, "account_not_found")), (backend.auth_refresh.Busy(), (409, "auth_refresh_in_progress"))):
			app = FastAPI()

			def refresher(provider, account, error=error):
				raise error
			app.include_router(backend.create_router(self.root / "state.sqlite3", profile_reader=lambda: "fixture", auth_refresher=refresher))
			with TestClient(app) as client:
				response = client.post("/usage/limits/auth-refresh", json={"provider": "openai-codex", "account": "a1"})
			self.assertEqual((response.status_code, response.json()["detail"]), expected)
		self.collect_answer = {**self.collect_answer, "error": "collector_failed:ValueError"}
		self.assertEqual(self.call("collect"), (503, "limits_collect_failed", None))


if __name__ == "__main__":
	unittest.main()
