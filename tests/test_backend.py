
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import ast
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from threading import Barrier
import unittest
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from native_fixture import native_fixture


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("hermes_dashboard_plugin_hermes_t3sidebar_test", ROOT / "dashboard/plugin_api.py")
assert SPEC is not None and SPEC.loader is not None
backend = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = backend
SPEC.loader.exec_module(backend)


class BackendTests(unittest.TestCase):
	def setUp(self):
		self.archive = patch.object(backend, "native_archive", side_effect=lambda profile, sid: {"id": sid, "archived": False})
		self.archive.start()
		self.addCleanup(self.archive.stop)
		self.temp = tempfile.TemporaryDirectory(prefix="hermes-t3sidebar-tests-")
		self.addCleanup(self.temp.cleanup)
		self.path = Path(self.temp.name) / "plugin-data/hermes-t3sidebar/state.sqlite3"
		self.now = 1800000000.25
		self.app = self.make_app()
		self.client = TestClient(self.app)
		self.addCleanup(self.client.close)

	def make_app(self):
		app = FastAPI()
		app.include_router(backend.create_router(self.path, lambda: self.now), prefix="/api/plugins/hermes-t3sidebar")
		return app

	def state(self):
		response = self.client.get("/api/plugins/hermes-t3sidebar/state")
		self.assertEqual(response.status_code, 200, response.text)
		self.assertEqual(response.headers["cache-control"], "no-store")
		value = response.json()
		del value["page_tag"]
		return value

	def act(self, action, session="durable-1", **kwargs):
		response = self.client.post(f"/api/plugins/hermes-t3sidebar/sessions/{session}", json={"action": action, **kwargs})
		self.assertEqual(response.status_code, 200, response.text)
		self.assertEqual(response.headers["cache-control"], "no-store")
		self.assertEqual(set(response.json()), {"version", "sessions", "completions", "runs", "build"})
		return response.json()["sessions"][session]

	def test_environment_reports_owning_home_not_profile_home_and_checks_profile_assertions(self):
		with patch.object(backend, "served_profile", return_value="workspace"), patch.object(backend.Path, "home", return_value=Path("/home/backend-user")):
			response = self.client.get("/api/plugins/hermes-t3sidebar/environment?profile=workspace")
			self.assertEqual(response.status_code, 200, response.text)
			self.assertEqual(response.json(), {"profile": "workspace", "home": "/home/backend-user"})
			self.assertEqual(response.headers["cache-control"], "no-store")
			for query in ("profile=foreign", "profile=workspace&profile=foreign", "home=/other", "path=/other"):
				self.assertEqual(self.client.get(f"/api/plugins/hermes-t3sidebar/environment?{query}").status_code, 422)
		self.assertFalse(self.path.exists(), "environment lookup must not create metadata storage")

	def test_state_reports_the_desktop_ui_hash_git_wrote_into_this_install(self):
		sha1, sha256 = "0123456789abcdef0123456789abcdef01234567", "0123456789abcdef" * 4
		ui = Path(self.temp.name) / "plugin.js"
		cases = {
			f"const A = 1;\nconst BUILD_ID = '$Id: {sha1} $';\n": sha1,
			f"const BUILD_ID = '$Id: {sha256} $';\n": sha256,
			"const BUILD_ID = '$Id$';\n": None,
			f"const BUILD_ID = '$Id: {sha1.upper()} $';\n": None,
			f"// const BUILD_ID = '$Id: {sha1} $';\n": None,
		}
		for text, expected in cases.items():
			ui.write_text(text, encoding="utf-8")
			self.assertEqual(backend.ui_build(ui), expected, text)
		self.assertIsNone(backend.ui_build(Path(self.temp.name) / "missing.js"))
		ui.write_bytes(b"\xff\xfe")
		self.assertIsNone(backend.ui_build(ui))
		with patch.object(backend, "UI_BUILD", sha1):
			self.assertEqual(self.state()["build"], sha1)
			response = self.client.post("/api/plugins/hermes-t3sidebar/sessions/durable-1", json={"action": "pin"})
			self.assertEqual(response.json()["build"], sha1, "mutation responses carry it too, so a cached state never looks like an older companion")

	def test_the_shipped_desktop_ui_keeps_one_build_constant_the_backend_can_read(self):
		path = "desktop/plugin.js"
		text = (ROOT / path).read_text(encoding="utf-8")
		self.assertEqual(text.count("$Id"), 1, "Git's ident filter rewrites every keyword in the file, so only the constant may carry it")
		try:
			checkout = subprocess.run(["git", "rev-parse", "--show-toplevel"], cwd=ROOT, capture_output=True, text=True)
		except FileNotFoundError:
			self.skipTest("Git ident needs Git and a checkout")
		if checkout.returncode or Path(checkout.stdout.strip()) != ROOT:
			self.skipTest("Git ident needs the plugin checkout, not a source archive")
		blob_id = subprocess.check_output(["git", "rev-parse", f":{path}"], cwd=ROOT, text=True).strip()
		expanded = subprocess.check_output(["git", "cat-file", "--filters", f":{path}"], cwd=ROOT)
		artifact = Path(self.temp.name) / "plugin.js"
		artifact.write_bytes(expanded)
		self.assertEqual(backend.ui_build(artifact), blob_id, "the installed UI must carry the Git blob ID")
		keyword = f"$Id: {blob_id} $"
		artifact.write_text(text.replace("$Id$", keyword), encoding="utf-8")
		self.assertEqual(backend.ui_build(artifact), blob_id, "the working-tree UI must keep a usable build marker")

	def test_empty_and_full_response_shape(self):
		self.assertEqual(self.state(), {"version": 1, "sessions": {}, "completions": {}, "runs": {}, "build": backend.UI_BUILD, "minimal_writes": True, "listing_tags": True})
		self.assertEqual(self.act("pin"), {
			"state": "active", "settled_at": None, "wake_at": None,
			"woke_at": None, "parked_at": None, "pinned": True, "updated_at": self.now,
		})
		self.act("settle", "another")
		self.assertEqual(len(self.state()["sessions"]), 2)

	def test_settle_restore_and_pin_metadata(self):
		self.act("pin")
		settled = self.act("settle")
		self.assertEqual(settled["settled_at"], self.now)
		self.now += 7
		unpinned = self.act("unpin")
		self.assertEqual(unpinned["state"], "settled")
		self.assertEqual(unpinned["settled_at"], settled["settled_at"])
		self.assertFalse(unpinned["pinned"])
		self.assertEqual(unpinned["updated_at"], self.now)
		self.act("pin")
		restored = self.act("restore")
		self.assertEqual(restored["state"], "active")
		self.assertIsNone(restored["settled_at"])
		self.assertIsNone(restored["wake_at"])
		self.assertTrue(restored["pinned"])

	def test_snooze_clears_settlement_pin_does_not_restore(self):
		self.act("settle")
		snoozed = self.act("snooze", wake_at=self.now + 60)
		self.assertEqual(snoozed["state"], "snoozed")
		self.assertIsNone(snoozed["settled_at"])
		self.now += 1
		pinned = self.act("pin")
		self.assertEqual(pinned["wake_at"], snoozed["wake_at"])
		self.assertEqual(pinned["state"], "snoozed")
		self.assertTrue(pinned["pinned"])
		settled = self.act("settle")
		self.assertIsNone(settled["wake_at"])
		self.assertTrue(settled["pinned"])

	def test_restore_cancels_snooze(self):
		self.act("snooze", wake_at=self.now + 60)
		restored = self.act("restore")
		self.assertEqual(restored["state"], "active")
		self.assertIsNone(restored["wake_at"])

	def test_park_has_no_wake_time_and_every_other_state_change_ends_it(self):
		self.act("pin")
		self.act("snooze", wake_at=self.now + 60)
		self.now += 5
		parked = self.act("park")
		self.assertEqual(parked, {
			"state": "active", "settled_at": None, "wake_at": None,
			"woke_at": None, "parked_at": self.now, "pinned": True, "updated_at": self.now,
		})
		# A park never comes due: a day later, it and its pin are unchanged.
		self.now += 86400
		self.assertEqual(self.state()["sessions"]["durable-1"], parked)
		self.assertEqual(self.act("unpin")["parked_at"], parked["parked_at"])
		for action, state in (("restore", "active"), ("snooze", "snoozed"), ("settle", "settled")):
			with self.subTest(action=action):
				self.act("park")
				ended = self.act(action, wake_at=self.now + 60) if action == "snooze" else self.act(action)
				self.assertIsNone(ended["parked_at"])
				self.assertEqual(ended["state"], state)

	def test_park_rejects_a_wake_time(self):
		response = self.client.post("/api/plugins/hermes-t3sidebar/sessions/durable-1", json={"action": "park", "wake_at": self.now + 60})
		self.assertEqual(response.status_code, 422, response.text)
		self.assertFalse(self.path.exists())

	def test_due_at_boundary_and_late_reopen(self):
		wake = self.now + 60
		self.act("pin")
		self.act("snooze", wake_at=wake)
		self.now = wake - .01
		self.assertEqual(self.state()["sessions"]["durable-1"]["state"], "snoozed")
		self.now = wake
		with TestClient(self.make_app()) as reopened:
			response = reopened.get("/api/plugins/hermes-t3sidebar/state")
		self.assertEqual(response.status_code, 200)
		active = response.json()["sessions"]["durable-1"]
		self.assertEqual(active["state"], "active")
		self.assertIsNone(active["wake_at"])
		self.assertIsNone(active["settled_at"])
		self.assertTrue(active["pinned"])
		self.assertEqual(active["updated_at"], wake)
		self.assertEqual(active["woke_at"], wake)
		self.now += 86400
		self.assertEqual(self.state()["sessions"]["durable-1"], active)
		with TestClient(self.make_app()) as reopened:
			self.assertEqual(reopened.get("/api/plugins/hermes-t3sidebar/state").json()["sessions"]["durable-1"], active)
		self.assertEqual(self.act("ack_wake", woke_at=wake + .01), active)
		acknowledged = self.act("ack_wake", woke_at=wake)
		self.assertEqual(acknowledged, {**active, "woke_at": None})
		self.assertEqual(self.act("ack_wake", woke_at=wake), acknowledged)
		self.assertEqual(self.state()["sessions"]["durable-1"], acknowledged)
		self.act("snooze", "late", wake_at=self.now + 2)
		self.now += 90000
		self.assertEqual(self.state()["sessions"]["late"]["state"], "active")

	def test_old_six_column_sqlite_migration(self):
		self.path.parent.mkdir(parents=True)
		with closing(sqlite3.connect(self.path)) as connection:
			connection.execute("""
				CREATE TABLE session_metadata (
					session_id TEXT PRIMARY KEY,
					state TEXT NOT NULL CHECK (state IN ('active', 'settled', 'snoozed')),
					settled_at REAL, wake_at REAL,
					pinned INTEGER NOT NULL CHECK (pinned IN (0, 1)),
					updated_at REAL NOT NULL,
					CHECK (
						(state = 'active' AND settled_at IS NULL AND wake_at IS NULL) OR
						(state = 'settled' AND settled_at IS NOT NULL AND wake_at IS NULL) OR
						(state = 'snoozed' AND settled_at IS NULL AND wake_at IS NOT NULL)
					)
				)
			""")
			connection.executemany("INSERT INTO session_metadata VALUES (?, ?, ?, ?, ?, ?)", [
				("settled", "settled", self.now - 10, None, 1, self.now - 10),
				("due", "snoozed", None, self.now, 1, self.now - 20),
				("future", "snoozed", None, self.now + 10, 0, self.now - 20),
			])
			connection.commit()
		sessions = self.state()["sessions"]
		self.assertEqual(sessions["settled"], {
			"state": "settled", "settled_at": self.now - 10, "wake_at": None,
			"woke_at": None, "parked_at": None, "pinned": True, "updated_at": self.now - 10,
		})
		self.assertEqual(sessions["due"], {
			"state": "active", "settled_at": None, "wake_at": None,
			"woke_at": self.now, "parked_at": None, "pinned": True, "updated_at": self.now,
		})
		self.assertEqual(sessions["future"]["wake_at"], self.now + 10)
		self.assertIsNone(sessions["future"]["woke_at"])
		self.assertEqual(self.state()["sessions"], sessions)
		self.assertTrue(self.act("pin", "new")["pinned"])
		with closing(sqlite3.connect(self.path)) as connection:
			self.assertEqual(connection.execute("PRAGMA integrity_check").fetchone()[0], "ok")
			with self.assertRaises(sqlite3.IntegrityError):
				connection.execute("UPDATE session_metadata SET state = 'invalid' WHERE session_id = 'due'")

	def test_stale_ack_cannot_clear_new_wake_or_materialize_due_snooze(self):
		first = self.now + 1
		self.act("snooze", wake_at=first)
		self.now = first
		self.assertEqual(self.state()["sessions"]["durable-1"]["woke_at"], first)
		second = self.now + 1
		self.assertIsNone(self.act("snooze", wake_at=second)["woke_at"])
		self.now = second
		pending = self.act("ack_wake", woke_at=first)
		self.assertEqual(pending["state"], "snoozed")
		self.assertEqual(pending["wake_at"], second)
		self.assertIsNone(pending["woke_at"])
		active = self.state()["sessions"]["durable-1"]
		self.assertEqual(active["woke_at"], second)
		self.assertEqual(self.act("ack_wake", woke_at=first), active)
		self.assertIsNone(self.act("ack_wake", woke_at=second)["woke_at"])

	def test_pin_and_unpin_retain_wake_marker(self):
		wake = self.now + 1
		self.act("snooze", wake_at=wake)
		self.now = wake
		self.state()
		for action, pinned in [("pin", True), ("unpin", False)]:
			self.now += 1
			metadata = self.act(action)
			self.assertEqual(metadata["woke_at"], wake)
			self.assertEqual(metadata["state"], "active")
			self.assertEqual(metadata["pinned"], pinned)
			self.assertEqual(metadata["updated_at"], self.now)

	def test_organization_actions_clear_wake_marker(self):
		for action in ("settle", "restore", "snooze"):
			with self.subTest(action=action):
				wake = self.now + 1
				self.act("snooze", wake_at=wake)
				self.now = wake
				self.assertEqual(self.state()["sessions"]["durable-1"]["woke_at"], wake)
				if action == "snooze":
					metadata = self.act(action, wake_at=self.now + 10)
				else:
					metadata = self.act(action)
				self.assertIsNone(metadata["woke_at"])

	def test_ack_absent_row_does_not_create_or_sweep(self):
		response = self.client.post("/api/plugins/hermes-t3sidebar/sessions/absent", json={"action": "ack_wake", "woke_at": self.now})
		self.assertEqual(response.status_code, 200, response.text)
		self.assertEqual(response.json(), {"version": 1, "sessions": {}, "completions": {}, "runs": {}, "build": backend.UI_BUILD})
		self.act("snooze", wake_at=self.now + 1)
		self.now += 2
		response = self.client.post("/api/plugins/hermes-t3sidebar/sessions/absent", json={"action": "ack_wake", "woke_at": self.now})
		self.assertEqual(response.status_code, 200, response.text)
		self.assertEqual(set(response.json()["sessions"]), {"durable-1"})
		self.assertEqual(response.json()["sessions"]["durable-1"]["state"], "snoozed")
		with closing(sqlite3.connect(self.path)) as connection:
			self.assertEqual(connection.execute("SELECT count(*) FROM session_metadata").fetchone()[0], 1)

	def test_invalid_ack_bodies_rejected_without_changes(self):
		self.act("snooze", wake_at=self.now + 1)
		self.now += 1
		expected = self.state()
		bodies = [
			{"action": "ack_wake"},
			*({"action": "ack_wake", "woke_at": value} for value in [None, True, False, "1800000001", [], {}, 0, -1]),
			{"action": "ack_wake", "woke_at": self.now, "wake_at": None},
			{"action": "ack_wake", "woke_at": self.now, "profile": "other"},
			*({"action": action, "woke_at": value} for action in ["pin", "unpin", "settle", "restore", "snooze"] for value in [None, self.now]),
		]
		for body in bodies:
			with self.subTest(body=body):
				response = self.client.post("/api/plugins/hermes-t3sidebar/sessions/durable-1", json=body)
				self.assertEqual(response.status_code, 422, response.text)
				self.assertEqual(self.state(), expected)
		for value in ["NaN", "Infinity", "-Infinity", "1e9999", "9" * 400]:
			with self.subTest(value=value):
				response = self.client.post("/api/plugins/hermes-t3sidebar/sessions/durable-1", content='{"action":"ack_wake","woke_at":' + value + '}', headers={"Content-Type": "application/json"})
				self.assertEqual(response.status_code, 422, response.text)
				json.loads(response.text)
				self.assertEqual(self.state(), expected)

	def test_metadata_woke_at_defaults_to_none(self):
		metadata = backend.SessionMetadata(state="active", settled_at=None, wake_at=None, pinned=False, updated_at=self.now)
		self.assertIsNone(metadata.woke_at)

	def test_minimal_write_commits_without_reading_or_sending_the_ledger(self):
		self.act("pin")
		path = "/api/plugins/hermes-t3sidebar/sessions/durable-1"
		with patch.object(backend.HermesT3SidebarStore, "_state_rows", side_effect=AssertionError("projected the ledger")), \
			patch.object(backend.CompletionStore, "read", side_effect=AssertionError("read completions")), \
			patch.object(backend.CompletionStore, "read_runs", side_effect=AssertionError("read runs")):
			response = self.client.post(path, json={"action": "unpin", "minimal": True})
		self.assertEqual(response.status_code, 200, response.text)
		self.assertIsNone(response.json())
		self.assertEqual(response.headers["cache-control"], "no-store")
		self.assertFalse(self.state()["sessions"]["durable-1"]["pinned"])
		with patch.object(backend, "native_archive", return_value={"id": "durable-1", "archived": True}):
			self.assertEqual(self.client.post(path, json={"action": "pin", "minimal": True}).status_code, 409)
		self.assertFalse(self.state()["sessions"]["durable-1"]["pinned"])

	def test_persistence_across_new_app_and_store(self):
		self.act("pin")
		self.act("settle")
		self.act("snooze", "second", wake_at=self.now + 500)
		expected = self.state()
		with TestClient(self.make_app()) as reopened:
			value = reopened.get("/api/plugins/hermes-t3sidebar/state").json()
			del value["page_tag"]
			self.assertEqual(value, expected)
		self.assertEqual({**backend.HermesT3SidebarStore(self.path, lambda: self.now).state(), "build": backend.UI_BUILD, "minimal_writes": True, "listing_tags": True}, expected)
		with closing(sqlite3.connect(self.path)) as connection:
			self.assertEqual(connection.execute("PRAGMA integrity_check").fetchone()[0], "ok")

	def test_invalid_bodies_rejected_without_changes(self):
		self.act("settle")
		expected = self.state()
		bodies = [
			{}, {"action": "archive"}, {"action": 1}, {"action": True},
			{"action": "pin", "pinned": True}, {"action": "pin", "profile": "other"},
			{"action": "pin", "wake_at": None}, {"action": "pin", "wake_at": self.now + 9},
			{"action": "snooze"}, {"action": "snooze", "wake_at": None},
			*({"action": "snooze", "wake_at": value} for value in [True, "1900000000", [], {}, self.now, self.now - 1]),
			[], None, "pin",
		]
		for body in bodies:
			with self.subTest(body=body):
				response = self.client.post("/api/plugins/hermes-t3sidebar/sessions/rejected", json=body)
				self.assertEqual(response.status_code, 422, response.text)
				self.assertEqual(self.state(), expected)

	def test_nonfinite_and_huge_numbers_rejected_as_json_errors(self):
		for value in ["NaN", "Infinity", "-Infinity", "1e9999", "9" * 400]:
			with self.subTest(value=value):
				response = self.client.post("/api/plugins/hermes-t3sidebar/sessions/invalid", content='{"action":"snooze","wake_at":' + value + '}', headers={"Content-Type": "application/json"})
				self.assertEqual(response.status_code, 422, response.text)
				json.loads(response.text)
		self.assertEqual(self.state()["sessions"], {})

	def test_bad_session_ids_rejected(self):
		for session in ["bad%20id", "%00", ".", "x" * 257, "%27%3BDROP%20TABLE"]:
			with self.subTest(session=session):
				response = self.client.post(f"/api/plugins/hermes-t3sidebar/sessions/{session}", json={"action": "pin"})
				self.assertIn(response.status_code, (404, 405, 422))
		self.assertEqual(self.state()["sessions"], {})
		self.act("pin", "20261023_002913_f349b4")

	def test_post_also_applies_due_snoozes(self):
		wake_at = self.now + 1
		self.act("snooze", "due", wake_at=wake_at)
		self.now += 2
		response = self.client.post("/api/plugins/hermes-t3sidebar/sessions/other", json={"action": "pin"})
		self.assertEqual(response.status_code, 200, response.text)
		due = response.json()["sessions"]["due"]
		self.assertEqual((due["state"], due["woke_at"]), ("active", wake_at))

	def test_parallel_first_requests_and_same_session_writes(self):
		def race(*writes):
			ready = Barrier(len(writes), timeout=60)
			connect = sqlite3.connect

			class Writer(sqlite3.Connection):
				def execute(self, sql, *args):
					if sql == "BEGIN IMMEDIATE":
						ready.wait()
					return super().execute(sql, *args)

			def update(sid, action):
				store = backend.HermesT3SidebarStore(self.path, lambda: self.now)
				return store.mutate(sid, backend.SessionAction(action=action))

			with patch.object(backend.sqlite3, "connect", side_effect=lambda *args, **kwargs: connect(*args, **kwargs, factory=Writer)), \
					ThreadPoolExecutor(max_workers=len(writes)) as pool:
				try:
					futures = [pool.submit(update, sid, action) for sid, action in writes]
					for (sid, action), future in zip(writes, futures):
						row = future.result(timeout=60)["sessions"][sid]
						if action == "pin":
							self.assertTrue(row["pinned"], sid)
						else:
							self.assertEqual(row["state"], "settled", sid)
				finally:
					ready.abort()

		self.assertFalse(self.path.exists())
		race(("first", "pin"), ("second", "pin"))
		race(("shared", "pin"), ("shared", "settle"))
		sessions = self.state()["sessions"]
		self.assertEqual(set(sessions), {"first", "second", "shared"})
		self.assertTrue(all(row["pinned"] for row in sessions.values()))
		self.assertEqual(sessions["shared"]["state"], "settled")

	def test_a_snooze_that_ends_while_the_state_is_being_read_wakes_in_that_reply(self):
		wake = self.now + 1
		self.act("snooze", wake_at=wake)
		read = backend.CompletionStore.read

		def slow_read(connection):
			self.now = wake
			return read(connection)

		with patch.object(backend.CompletionStore, "read", side_effect=slow_read):
			self.assertEqual(self.state()["sessions"]["durable-1"]["woke_at"], wake)

	def test_invalid_mutation_rolls_back_due_sweep(self):
		self.act("snooze", wake_at=self.now + 1)
		self.now += 2
		response = self.client.post("/api/plugins/hermes-t3sidebar/sessions/rejected", json={"action": "snooze", "wake_at": self.now})
		self.assertEqual(response.status_code, 422)
		with closing(sqlite3.connect(self.path)) as connection:
			self.assertEqual(connection.execute("SELECT state FROM session_metadata").fetchone()[0], "snoozed")
		self.assertEqual(self.state()["sessions"]["durable-1"]["state"], "active")

	def test_profile_resolution_per_request(self):
		app = FastAPI()
		app.include_router(backend.router)
		other = Path(self.temp.name) / "other-profile/plugin-data/hermes-t3sidebar/state.sqlite3"
		with TestClient(app) as client, patch.object(backend, "default_state_path", return_value=self.path) as resolve:
			self.assertEqual(client.post("/sessions/same", json={"action": "pin"}).status_code, 200)
			resolve.return_value = other
			self.assertEqual(client.get("/state").json()["sessions"], {})
			resolve.return_value = self.path
			self.assertTrue(client.get("/state").json()["sessions"]["same"]["pinned"])

	def test_wake_ack_isolated_between_profiles(self):
		app = FastAPI()
		app.include_router(backend.create_router(clock=lambda: self.now))
		other = Path(self.temp.name) / "other-profile/plugin-data/hermes-t3sidebar/state.sqlite3"
		wake = self.now + 1
		with TestClient(app) as client, patch.object(backend, "default_state_path", return_value=self.path) as resolve:
			for path in (self.path, other):
				resolve.return_value = path
				response = client.post("/sessions/same", json={"action": "snooze", "wake_at": wake})
				self.assertEqual(response.status_code, 200, response.text)
			self.now = wake
			for path in (self.path, other):
				resolve.return_value = path
				self.assertEqual(client.get("/state").json()["sessions"]["same"]["woke_at"], wake)
			resolve.return_value = self.path
			response = client.post("/sessions/same", json={"action": "ack_wake", "woke_at": wake})
			self.assertEqual(response.status_code, 200, response.text)
			self.assertIsNone(client.get("/state").json()["sessions"]["same"]["woke_at"])
			resolve.return_value = other
			self.assertEqual(client.get("/state").json()["sessions"]["same"]["woke_at"], wake)

	def test_default_path_uses_profile_home(self):
		with patch("hermes_constants.get_hermes_home", return_value=Path(self.temp.name)):
			self.assertEqual(backend.default_state_path(), self.path)

	def test_session_store_opens_read_only_through_public_storage_interface(self):
		from fastapi import HTTPException

		path = Path(self.temp.name) / "state.db"
		with closing(native_fixture(path)) as db:
			db._conn.execute("INSERT INTO sessions(id, source, started_at) VALUES ('s1', 'cli', 1)")
			db._conn.commit()
		before = path.read_bytes()
		with patch.object(backend, "session_db_path", return_value=path):
			with closing(backend.open_session_db("default")) as db:
				self.assertEqual(db.get_session("s1")["source"], "cli")
				with self.assertRaises(sqlite3.OperationalError):
					db.connection.execute("DELETE FROM sessions")
		self.assertEqual(path.read_bytes(), before)
		for missing in (Path(self.temp.name) / "absent.db", Path(self.temp.name) / "empty.db"):
			if missing.name == "empty.db":
				missing.touch()
			with patch.object(backend, "session_db_path", return_value=missing):
				with self.assertRaises(HTTPException) as raised:
					backend.open_session_db("default")
			self.assertEqual((raised.exception.status_code, raised.exception.detail), (503, "session_store_unavailable"))

	def test_no_native_history_mutation_or_execution_dependencies(self):
		blocked = {
			"persistence_assembly.open_persistence", "persistence.conversation.session_mutations",
			"tui_gateway.server", "tui_gateway.session_workdir._ensure_session_db_row",
			"os.system", "os.popen", "pty.spawn", "pty.fork",
			*(f"subprocess.{name}" for name in ("Popen", "call", "check_call", "check_output", "run", "getoutput", "getstatusoutput")),
			*(f"asyncio.{name}" for name in ("create_subprocess_exec", "create_subprocess_shell")),
		}

		def forbidden(name):
			return any(name == target or name.startswith(target + ".") for target in blocked)

		for file in ("dashboard/plugin_api.py", "native_store.py", "completion_state.py", "session_drafts.py"):
			nodes = list(ast.walk(ast.parse((ROOT / file).read_text())))
			bindings, violations = {}, []
			for node in nodes:
				if isinstance(node, (ast.Import, ast.ImportFrom)):
					for alias in node.names:
						qualified = f"{node.module}.{alias.name}" if isinstance(node, ast.ImportFrom) else alias.name
						local = alias.asname or alias.name.split(".")[0]
						bindings.setdefault(local, set()).add(qualified if isinstance(node, ast.ImportFrom) or alias.asname else local)
						if forbidden(qualified):
							violations.append((node.lineno, qualified))

			def names(expression):
				if isinstance(expression, ast.Name):
					return bindings.get(expression.id, {expression.id})
				if isinstance(expression, ast.Attribute):
					return {f"{root}.{expression.attr}" for root in names(expression.value)}
				return set()

			for node in nodes:
				if not isinstance(node, ast.Call):
					continue
				callees = names(node.func)
				violations.extend((node.lineno, name) for name in callees if forbidden(name))
				if any(name.startswith(("persistence_assembly.", "persistence.", "hermes_state.", "native_store.")) for name in callees):
					if any(kw.arg == "read_only" and isinstance(kw.value, ast.Constant) and kw.value.value is False for kw in node.keywords):
						violations.append((node.lineno, "native storage call with read_only=False"))
				if isinstance(node.func, ast.Attribute) and node.func.attr in {"execute", "executescript"} and node.args:
					sql = node.args[0]
					if isinstance(sql, ast.Constant) and isinstance(sql.value, str) and sql.value.lstrip().upper().startswith("ATTACH "):
						violations.append((node.lineno, "SQLite ATTACH"))
			self.assertEqual(violations, [], file)

	def test_organization_does_not_change_native_store_or_transcript(self):
		from hermes_constants import reset_hermes_home_override, set_hermes_home_override

		home = Path(self.temp.name)
		db_path = home / "state.db"
		with closing(native_fixture(db_path)) as db:
			db.create_session("durable-1", "cli")
			db.append_message("durable-1", "user", "preserve native message")
		history = home / "sessions/durable-1.jsonl"
		history.parent.mkdir()
		history.write_bytes(b'{"role":"user","content":"preserve exactly"}\n')

		def native_contents():
			with closing(sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True)) as connection:
				return list(connection.iterdump())

		before = native_contents()
		transcript = history.read_bytes()
		self.archive.stop()
		token = set_hermes_home_override(str(home))
		try:
			with patch.dict(os.environ, HOME=str(home), HERMES_HOME=str(home)):
				self.act("pin")
				self.act("settle")
				self.act("snooze", wake_at=self.now + 5)
				self.act("park")
				self.act("unpin")
				self.act("restore")
		finally:
			reset_hermes_home_override(token)
		self.assertEqual(native_contents(), before, "organization changed the native database")
		self.assertEqual(history.read_bytes(), transcript, "organization changed the native transcript")


if __name__ == "__main__":
	unittest.main()
