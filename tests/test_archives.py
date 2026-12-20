from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import MagicMock, Mock, patch

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from persistence.conversation.sessions import INTERNAL_LISTING_SOURCES
import persistence.sqlite._holder as sqlite_holder
from hermes_cli import projects_db

from test_backend import backend
from native_fixture import NativeWriter, native_fixture

NativeStore = backend.native_store.NativeStore


class NativeArchives(unittest.TestCase):
	def setUp(self):
		self.temp = tempfile.TemporaryDirectory(prefix="native-archives-")
		self.addCleanup(self.temp.cleanup)
		self.home = Path(self.temp.name)
		self.db_path = self.home / "state.db"
		self.profile = "exact-profile"

	def client(self, **kwargs):
		app = FastAPI()
		app.include_router(backend.create_router(self.home / "metadata.sqlite3", profile_reader=lambda: self.profile, **kwargs))
		client = TestClient(app)
		self.addCleanup(client.close)
		return client

	def open_db(self, profile):
		self.assertEqual(profile, self.profile)
		return NativeStore(self.db_path)

	def test_compressed_archive_rich_metadata_and_restore_readback_are_readonly(self):
		with closing(projects_db.connect(self.home / "projects.db")) as conn:
			project = projects_db.create_project(conn, name="Real project", folders=["/repo"], icon="tree", color="#123456")
		with closing(native_fixture(self.db_path)) as db:
			db.create_session("root", "cli", cwd="/repo/src", system_prompt="private-prompt", model_config={"provider": "old"})
			db.update_session_cwd("root", "/repo/src", git_branch="retained")
			db.update_token_counts("root", input_tokens=100, output_tokens=20, absolute=True)
			db.end_session("root", "compression")
			db.create_session("tip", "cli", parent_session_id="root", model_config={"provider": "actual-provider", "secret": "private-config"})
			db.update_token_counts("tip", input_tokens=200, output_tokens=30, model="tip-model", absolute=True)
			self.assertTrue(db.set_session_archived("root", True, notify=False))
			db.create_session("active", "cli")
		before = {path: path.read_bytes() for path in (self.db_path, self.home / "projects.db")}
		with patch.object(backend, "open_session_db", side_effect=self.open_db):
			client = self.client()
			self.assertEqual(client.post("/sessions/active", json={"action": "settle"}).status_code, 200)
			self.assertEqual(client.post("/sessions/root", json={"action": "pin"}).status_code, 409)
			regular = client.get("/sessions").json()["sessions"]
			self.assertEqual([row["id"] for row in regular], ["active"])
			self.assertIs(regular[0]["archived"], False)
			response = client.get("/archives")
			self.assertEqual(response.status_code, 200, response.text)
			self.assertEqual(response.headers["cache-control"], "no-store")
			payload = response.json()
			self.assertEqual(set(payload), {"profile", "sessions", "offset", "limit", "has_more"})
			self.assertEqual((payload["offset"], payload["limit"], payload["has_more"]), (0, 500, False))
			self.assertEqual(len(payload["sessions"]), 1)
			row = payload["sessions"][0]
			self.assertEqual((row["id"], row["_lineage_root_id"]), ("tip", "root"))
			self.assertEqual(set(row["_lineage_ids"]), {"root", "tip"})
			self.assertIs(row["archived"], True)
			self.assertEqual((row["provider"], row["model"], row["input_tokens"], row["output_tokens"], row["total_tokens"]), ("actual-provider", "tip-model", 300, 50, 350))
			self.assertEqual(row["project"]["id"], project)
			self.assertEqual(row["project"]["name"], "Real project")
			self.assertEqual((row["cwd"], row["git_branch"]), ("/repo/src", "retained"))
			self.assertNotIn("private-", json.dumps(row))
			for sid in ("root", "tip"):
				self.assertEqual(client.get(f"/sessions/{sid}/archive").json(), {"profile": self.profile, "id": sid, "archived": True})
		for path, content in before.items():
			self.assertEqual(path.read_bytes(), content)
		with closing(NativeWriter(self.db_path)) as db:
			self.assertTrue(db.set_session_archived("root", False, notify=False))
		before_restore_reads = self.db_path.read_bytes()
		with patch.object(backend, "open_session_db", side_effect=self.open_db):
			self.assertEqual(client.get("/archives").json()["sessions"], [])
			for sid in ("root", "tip"):
				self.assertIs(client.get(f"/sessions/{sid}/archive").json()["archived"], False)
		self.assertEqual(self.db_path.read_bytes(), before_restore_reads)

	def test_exact_cards_cover_archived_lineages_and_active_rows_read_only(self):
		with closing(native_fixture(self.db_path)) as db:
			db.create_session("root", "desktop", model_config={"provider": "old"})
			db.append_message("root", "user", "previous question")
			db.append_message("root", "assistant", "old answer still painted")
			db.update_token_counts("root", input_tokens=100, output_tokens=20, absolute=True)
			db.end_session("root", "compression")
			db.create_session("tip", "desktop", parent_session_id="root", model_config={"provider": "actual-provider"})
			db.append_message("tip", "assistant", "new answer not yet painted")
			db.update_token_counts("tip", input_tokens=200, output_tokens=30, absolute=True)
			self.assertTrue(db.set_session_archived("root", True, notify=False))
			# Native id_query is a substring match: "root" also matches this unrelated row.
			db.create_session("rooted", "desktop")
			db.append_message("rooted", "user", "synthetic question")
			db.append_message("rooted", "assistant", "synthetic answer")
			db.create_session("scheduled", "cron")
			self.assertTrue(db.set_session_archived("scheduled", True, notify=False))
		before = self.db_path.read_bytes()
		with patch.object(backend, "open_session_db", side_effect=self.open_db):
			client = self.client()
			response = client.get("/cards?id=tip&id=root&id=rooted&id=scheduled&id=missing")
			self.assertEqual(response.status_code, 200, response.text)
			payload = response.json()
			self.assertEqual(set(payload), {"profile", "sessions"})
			cards = {row.get("_lineage_root_id") or row["id"]: row for row in payload["sessions"]}
			self.assertEqual(set(cards), {"root", "rooted"})
			self.assertIs(cards["root"]["archived"], True)
			self.assertEqual((cards["root"]["provider"], cards["root"]["total_tokens"]), ("actual-provider", 350))
			self.assertIs(cards["rooted"]["archived"], False)
			self.assertNotIn("live_message_count", cards["rooted"])
			self.assertEqual(client.get("/cards?id=rooted&display_count=1").json()["sessions"][0]["live_message_count"], 2)
			# The old two-row transcript would satisfy the new tip's one-row count without showing its answer.
			for sid in ("root", "tip"):
				compressed = client.get(f"/cards?id={sid}&display_count=1").json()["sessions"][0]
				self.assertEqual(compressed["id"], "tip")
				self.assertNotIn("live_message_count", compressed)
			self.assertEqual(client.get("/cards?id=rooted&id=root&display_count=1").status_code, 422)
			for query in ("", "?id=", "?id=../x", "?id=a&offset=0", "?" + "&".join(f"id=s{i}" for i in range(backend.CARD_IDS_MAX + 1))):
				self.assertEqual(client.get(f"/cards{query}").status_code, 422, query)
		self.assertEqual(self.db_path.read_bytes(), before)

	def test_archived_elsewhere_hidden_recovery_cron_internal_filtered_before_paging(self):
		with closing(native_fixture(self.db_path)) as db:
			for sid, source in [("older", "cli"), ("hidden", "cli"), ("newer", "cli"), ("job", "cron"), *((f"internal-{source}", source) for source in INTERNAL_LISTING_SOURCES)]:
				db.create_session(sid, source)
				db.set_session_archived(sid, True, notify=False)
			db.set_session_hidden("hidden", True)
		before = self.db_path.read_bytes()
		with patch.object(backend, "open_session_db", side_effect=self.open_db):
			client = self.client()
			rows = []
			with patch.object(backend.HermesT3SidebarStore, "organized_ids", return_value=()) as ids:
				for offset in range(4):
					response = client.get(f"/archives?offset={offset}&limit=1")
					ids.assert_not_called()
					self.assertEqual(response.status_code, 200, response.text)
					page = response.json()
					self.assertEqual(page["has_more"], offset < 3)
					rows.extend(page["sessions"])
			self.assertEqual({row["id"] for row in rows}, {"older", "hidden", "newer"})
			self.assertEqual(len(rows), 3)
			self.assertTrue(all(row["archived"] is True for row in rows))
			self.assertEqual(client.get("/sessions").json()["sessions"], [])
		self.assertEqual(self.db_path.read_bytes(), before)

	def test_exact_id_missing_alias_and_storage_failure(self):
		with closing(native_fixture(self.db_path)) as db:
			db.create_session("prefix-target-suffix", "cli")
			db.set_session_archived("prefix-target-suffix", True, notify=False)
		with patch.object(backend, "open_session_db", side_effect=self.open_db):
			client = self.client()
			self.assertEqual(client.get("/sessions/target/archive").status_code, 404)
			self.assertEqual(client.get("/sessions/absent/archive").json()["detail"], "session_not_found")
			self.assertEqual(client.get("/sessions/bad%20id/archive").status_code, 422)
		with patch.object(backend, "open_session_db", side_effect=RuntimeError("unavailable")):
			for endpoint in ("/archives", "/sessions/target/archive"):
				self.assertEqual(client.get(endpoint).status_code, 503)

	def test_exact_reader_uses_the_narrow_public_archive_read_and_closes_on_missing(self):
		for archived in (True, None):
			db = Mock()
			db.session_archived.return_value = archived
			with patch.object(backend, "open_session_db", return_value=db):
				if archived is not None:
					self.assertEqual(backend.native_archive("profile", "exact"), {"id": "exact", "archived": True})
				else:
					with self.assertRaises(HTTPException) as error:
						backend.native_archive("profile", "exact")
					self.assertEqual(error.exception.status_code, 404)
			db.session_archived.assert_called_once_with("exact")
			db.get_session.assert_not_called()
			db.close.assert_called_once()

	def test_archive_flag_and_title_are_read_without_the_full_record_by_exact_id(self):
		with closing(native_fixture(self.db_path)) as db:
			db.create_session("exact", "cli", system_prompt="private-prompt " * 20000)
			db.set_session_archived("exact", True, notify=False)
			db.set_session_title("exact", "Stored title")
			db.create_session("exact-longer", "cli")
			db.set_session_title("exact-longer", "Longer title")
			db.create_session("untitled", "cli")
		before = self.db_path.read_bytes()
		with patch.object(backend, "open_session_db", side_effect=self.open_db), \
			patch.object(NativeStore, "get_session", side_effect=AssertionError("full record read")):
			self.assertEqual(backend.native_archive(self.profile, "exact"), {"id": "exact", "archived": True})
			self.assertEqual(backend.native_archive(self.profile, "exact-longer"), {"id": "exact-longer", "archived": False})
			for missing in ("exac", "absent", "Stored title"):
				with self.assertRaises(HTTPException) as error:
					backend.native_archive(self.profile, missing)
				self.assertEqual((error.exception.status_code, error.exception.detail), (404, "session_not_found"))
			self.assertEqual(backend.native_title(self.profile, "exact"), "Stored title")
			self.assertEqual(backend.native_title(self.profile, "exact-longer"), "Longer title")
			for none in ("untitled", "exac", "absent", "Stored title"):
				self.assertIsNone(backend.native_title(self.profile, none), none)
		self.assertEqual(self.db_path.read_bytes(), before)

	def test_a_row_whose_listing_columns_do_not_convert_still_reads_its_archive_flag_over_http(self):
		with closing(native_fixture(self.db_path)) as db:
			db.create_session("broken-time", "cli")
			db.create_session("broken-archived", "cli")
			db.set_session_archived("broken-archived", True, notify=False)
			db.create_session("ordinary", "cli")
			db.set_session_archived("ordinary", True, notify=False)
		# SQLite permits text in a non-STRICT REAL column.
		with closing(sqlite3.connect(self.db_path)) as conn:
			conn.execute("UPDATE sessions SET started_at = 'not-an-epoch' WHERE id IN ('broken-time', 'broken-archived')")
			conn.commit()
		client = self.client()
		with patch.object(backend, "open_session_db", side_effect=self.open_db):
			answers = {sid: (response.status_code, response.json()) for sid in ("broken-time", "broken-archived", "ordinary", "absent")
				for response in [client.get(f"/sessions/{sid}/archive")]}
		self.assertEqual(answers, {
			"broken-time": (200, {"profile": self.profile, "id": "broken-time", "archived": False}),
			"broken-archived": (200, {"profile": self.profile, "id": "broken-archived", "archived": True}),
			"ordinary": (200, {"profile": self.profile, "id": "ordinary", "archived": True}),
			"absent": (404, {"detail": "session_not_found"})})

	def traced_reads(self, reads, *, after_read=None, narrow_read=None):
		with closing(NativeStore(self.db_path)) as db:
			repository = type(db.store.sessions)

		def traced(name, real):
			def read(sessions, *args, **kwargs):
				reads.append(name)
				try:
					return (narrow_read or real)(sessions, *args, **kwargs) if name == "list_row" else real(sessions, *args, **kwargs)
				finally:
					if after_read is not None:
						after_read()
			return read
		for name in ("list_row", "get"):
			patcher = patch.object(repository, name, traced(name, getattr(repository, name)))
			patcher.start()
			self.addCleanup(patcher.stop)

	def test_store_contention_during_the_narrow_read_answers_503_without_a_full_read(self):
		with closing(native_fixture(self.db_path)) as db:
			db.create_session("known", "cli")
		# Use DELETE journaling so an exclusive write lock blocks readers.
		with closing(sqlite3.connect(self.db_path)) as conn:
			self.assertEqual(conn.execute("PRAGMA journal_mode=DELETE").fetchone()[0], "delete")
		writer = sqlite3.connect(self.db_path, check_same_thread=False)
		self.addCleanup(writer.close)
		reads = []

		def opener(profile):
			db = self.open_db(profile)
			# Warm the reader before locking so contention affects the read, not the open.
			self.assertIsNotNone(db.store.sessions.get("known"))
			writer.execute("BEGIN EXCLUSIVE")
			reads.clear()
			return db

		def release():
			# Release on the first attempt so an unintended fallback read could succeed.
			if writer.in_transaction:
				writer.rollback()
		self.traced_reads(reads, after_read=release)
		client = self.client()
		answers = {}
		with patch.object(sqlite_holder, "_READ_BUSY_TIMEOUT_S", 0), patch.object(backend, "open_session_db", side_effect=opener):
			for route in ("archive", "stats"):
				response = client.get(f"/sessions/absent/{route}")
				answers[route] = (response.status_code, response.json(), list(reads))
		self.assertEqual(answers, {
			"archive": (503, {"detail": "native_archive_state_unavailable"}, ["list_row"]),
			"stats": (503, {"detail": "native_session_stats_unavailable"}, ["list_row"])})

	def test_a_base_exception_from_the_narrow_read_propagates_without_a_full_read(self):
		class Fatal(BaseException):
			pass

		def narrow_read(sessions, session_id):
			raise Fatal()
		with closing(native_fixture(self.db_path)) as db:
			db.create_session("known", "cli")
		reads = []
		self.traced_reads(reads, narrow_read=narrow_read)
		for method in ("session_archived", "session_exists"):
			with self.subTest(method=method):
				reads.clear()
				with closing(NativeStore(self.db_path)) as db, self.assertRaises(Fatal):
					getattr(db, method)("known")
				self.assertEqual(reads, ["list_row"])

	def test_a_storage_error_from_the_narrow_read_answers_503_without_a_full_read(self):
		with closing(native_fixture(self.db_path)) as db:
			db.create_session("known", "cli")
		# Renaming hidden breaks the narrow projection without breaking the full-row read.
		with closing(sqlite3.connect(self.db_path)) as conn:
			conn.execute("ALTER TABLE sessions RENAME COLUMN hidden TO old_hidden")
			conn.commit()
		reads = []
		self.traced_reads(reads)
		client = self.client()
		answers = {}
		with patch.object(backend, "open_session_db", side_effect=self.open_db):
			for route in ("archive", "stats"):
				reads.clear()
				response = client.get(f"/sessions/known/{route}")
				answers[route] = (response.status_code, response.json(), list(reads))
		self.assertEqual(answers, {
			"archive": (503, {"detail": "native_archive_state_unavailable"}, ["list_row"]),
			"stats": (503, {"detail": "native_session_stats_unavailable"}, ["list_row"])})

	def test_an_empty_stored_title_reads_empty_and_a_missing_one_none(self):
		with closing(native_fixture(self.db_path)) as db:
			db.create_session("empty", "cli")
			db.create_session("untitled", "cli")
		with closing(sqlite3.connect(self.db_path)) as conn:
			conn.execute("UPDATE sessions SET title = '' WHERE id = 'empty'")
			conn.commit()
		with patch.object(backend, "open_session_db", side_effect=self.open_db):
			titles = [backend.native_title(self.profile, sid) for sid in ("empty", "untitled")]
		self.assertEqual(titles, ["", None])

	def test_query_policy_injections_and_per_request_profile_isolation(self):
		archives = Mock(return_value={"sessions": [], "offset": 2, "limit": 3, "has_more": False})
		archive = Mock(return_value={"id": "exact", "archived": False})
		client = self.client(archives_reader=archives, archive_reader=archive)
		for endpoint in ("/archives?offset=2&limit=3", "/sessions/exact/archive"):
			separator = "&" if "?" in endpoint else "?"
			for query in ("", "profile=exact-profile", "profile=exact-profile&profile=exact-profile"):
				response = client.get(endpoint + separator + query)
				self.assertEqual(response.status_code, 200, response.text)
				self.assertEqual(response.headers["cache-control"], "no-store")
				self.assertEqual(response.json()["profile"], "exact-profile")
			calls = (archives.call_count, archive.call_count)
			for query in ("profile=foreign", "profile=", "profile=current", "profile=exact-profile&profile=foreign", "profile=foreign&profile=exact-profile", "profile=exact-profile&profile=", "unknown=1"):
				self.assertEqual(client.get(endpoint + separator + query).status_code, 422, query)
			self.assertEqual((archives.call_count, archive.call_count), calls)
		archives.assert_called_with("exact-profile", 2, 3)
		archive.assert_called_with("exact-profile", "exact")
		for query in ("offset=-1", "limit=0", "limit=501", "limit=no"):
			self.assertEqual(client.get("/archives?" + query).status_code, 422)
		self.assertEqual(client.get("/sessions/exact/archive?offset=0").status_code, 422)
		self.profile = "other-profile"
		self.assertEqual(client.get("/archives").json()["profile"], "other-profile")
		archives.assert_called_with("other-profile", 0, 500)
		self.assertEqual(client.get("/sessions/exact/archive").json()["profile"], "other-profile")
		archive.assert_called_with("other-profile", "exact")
		self.assertFalse((self.home / "metadata.sqlite3").exists())

	def test_native_profile_home_and_colliding_ids_are_isolated(self):
		from hermes_constants import set_hermes_home_override, reset_hermes_home_override
		from hermes_cli import profiles

		homes = {name: self.home / "profiles" / name for name in ("alpha", "beta")}
		for name, home in homes.items():
			home.mkdir(parents=True)
			with closing(native_fixture(home / "state.db")) as db:
				db.create_session("collision", "cli", cwd=f"/{name}")
				db.set_session_archived("collision", name == "alpha", notify=False)
		before = {name: (home / "state.db").read_bytes() for name, home in homes.items()}
		app = FastAPI()
		active = ["alpha"]

		@app.middleware("http")
		async def scope(request, call_next):
			token = set_hermes_home_override(homes[active[0]])
			try:
				return await call_next(request)
			finally:
				reset_hermes_home_override(token)

		app.include_router(backend.create_router(self.home / "unused.sqlite3"))
		with TestClient(app) as client, patch.object(profiles, "profile_exists", side_effect=lambda name: name in homes), patch.object(profiles, "get_profile_dir", side_effect=lambda name: homes[name]):
			for name, expected in (("alpha", True), ("beta", False)):
				active[0] = name
				response = client.get("/sessions/collision/archive")
				self.assertEqual(response.status_code, 200, response.text)
				self.assertEqual(response.json(), {"profile": name, "id": "collision", "archived": expected})
				rows = client.get("/archives").json()["sessions"]
				self.assertEqual([row["cwd"] for row in rows], ["/alpha"] if expected else [])
				foreign = "beta" if name == "alpha" else "alpha"
				self.assertEqual(client.get(f"/archives?profile={foreign}").status_code, 422)
				self.assertEqual(client.get(f"/sessions/collision/archive?profile={foreign}").status_code, 422)
		for name, home in homes.items():
			self.assertEqual((home / "state.db").read_bytes(), before[name])

	def test_native_query_owns_visibility_before_limit_and_no_backfill(self):
		db = MagicMock()
		db.list_sessions_rich.return_value = []
		with patch.object(backend, "open_session_db", return_value=db):
			self.assertEqual(backend.native_sessions("profile", 7, 3, ("ignored",), archived_only=True), {"sessions": [], "offset": 7, "limit": 3, "has_more": False})
		db.list_sessions_rich.assert_called_once_with(limit=3, offset=7, include_archived=False, archived_only=True, include_hidden=False, exclude_sources=[*INTERNAL_LISTING_SOURCES, "cron"])
		db.close.assert_called_once()
