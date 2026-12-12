from contextlib import closing
import sqlite3
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from test_backend import backend
from native_fixture import native_fixture

NativeStore = backend.native_store.NativeStore


class SessionStats(unittest.TestCase):
	def setUp(self):
		self.temp = tempfile.TemporaryDirectory(prefix="session-stats-")
		self.addCleanup(self.temp.cleanup)
		self.db_path = Path(self.temp.name) / "state.db"

	def stats(self, session_id):
		with patch.object(backend, "open_session_db", side_effect=lambda profile: NativeStore(self.db_path)):
			return backend.native_session_stats("scratch-profile", session_id)

	def times(self, **spans):
		"""The native writers stamp wall time, so set the times directly."""
		with closing(sqlite3.connect(self.db_path)) as conn:
			for sid, (start, end, reason) in spans.items():
				conn.execute("UPDATE sessions SET started_at = ?, ended_at = ?, end_reason = ? WHERE id = ?", (start, end, reason, sid))
			conn.commit()

	def test_figures_cover_compressed_segments_subagent_runs_and_hermes_overhead(self):
		delegate = lambda parent: {"_delegate_from": parent}
		with closing(native_fixture(self.db_path)) as db:
			for sid, source, parent, config, tokens in [
				("root", "desktop", None, None, (100, 20)), ("tip", "desktop", "root", None, (300, 40)),
				("fork", "desktop", "root", {"_branched_from": "root"}, (9000, 900)),
				("sub-a", "subagent", "root", delegate("root"), (10, 1)), ("nested", "subagent", "sub-a", delegate("sub-a"), (40, 4)),
				("sub-b", "subagent", "tip", delegate("tip"), (20, 2)), ("sub-b2", "subagent", "sub-b", delegate("tip"), (30, 3)),
				("nested-b", "subagent", "sub-b", delegate("sub-b"), (1, 1)),
				("sub-x", "subagent", "tip", delegate("tip"), (1, 1)), ("sub-c", "subagent", "tip", delegate("tip"), (5, 5)),
				("sub-e", "subagent", "tip", delegate("tip"), (1, 1)), ("sub-f", "subagent", "tip", delegate("tip"), (1, 1))]:
				db.create_session(sid, source, parent_session_id=parent, model_config=config)
				db.update_token_counts(sid, input_tokens=tokens[0], output_tokens=tokens[1], model="fixture", absolute=True)
			db.record_auxiliary_usage("root", "title_generation", model="fixture", input_tokens=7, output_tokens=3)
			db.record_auxiliary_usage("sub-a", "compression", model="fixture", input_tokens=5, output_tokens=5)
			db.record_auxiliary_usage("fork", "title_generation", model="fixture", input_tokens=500, output_tokens=500)
			# Writing the tip first makes row IDs disagree with chronology across segments.
			db.append_message("tip", "user", "next question", timestamp=300)
			db.append_message("tip", "assistant", "answer", timestamp=350)
			db.append_message("tip", "user", "[CONTEXT COMPACTION — REFERENCE ONLY] legacy summary without the flag", timestamp=400)
			db.append_message("root", "user", "hello", timestamp=100)
			db.append_message("root", "assistant", "", tool_calls=[{"id": "c1", "type": "function", "function": {"name": "terminal", "arguments": "{}"}}], timestamp=110)
			db.append_message("root", "tool", "ok", tool_call_id="c1", timestamp=111)
			db.append_message("root", "assistant", "done", timestamp=120)
			db.append_message("root", "user", "also this", display_kind="steer", timestamp=125)
			db.append_message("root", "user", "[IMPORTANT: Background process finished]", display_kind="process_complete", timestamp=130)
			db.append_message("root", "user", "[CONTEXT COMPACTION — REFERENCE ONLY] summary", _compressed_summary=True, timestamp=200)
			db.append_message("root", "user", "[CONTEXT COMPACTION — REFERENCE ONLY] summary", _compressed_summary=True, timestamp=200.4)
			db.append_message("sub-c", "assistant", "last words", timestamp=2010)
			# Hermes stops accepting messages for a compressed segment once it ends.
			db.end_session("root", "compression")
			db.append_message("fork", "user", "fork message", timestamp=150)
		self.times(**{"sub-a": (1000, 1100, "agent_close"), "nested": (1010, 1020, "agent_close"),
			"sub-b": (1200, 1300, "compression"), "sub-b2": (1300, 1400, "agent_close"), "nested-b": (1210, 1220, "agent_close"), "sub-x": (1350, 1360, "agent_close"),
			# Reaping can happen long after the last message and would inflate overlapping work.
			"sub-c": (2000, 9000, "startup_orphan_reap"), "sub-e": (3000, 3100, "agent_close"), "sub-f": (3000, 3100, "agent_close")})
		before = self.db_path.read_bytes()
		value = self.stats("root")
		self.assertEqual(value, {"id": "root", "tokens": {"main": 460, "subagents": 128, "hermes": 20},
			"subagents": {"count": 8, "simultaneous": 2},
			"working_seconds": 195, "messages": 3, "model_calls": 3, "tool_calls": 1, "compressions": 2})
		self.assertEqual(self.db_path.read_bytes(), before)
		self.assertEqual(self.stats("tip"), {**value, "id": "tip"})

	def test_one_transcript_read_orders_tied_turns_and_groups_summaries_per_segment(self):
		with closing(native_fixture(self.db_path)) as db:
			db.create_session("root", "desktop")
			db.create_session("tip", "desktop", parent_session_id="root")
			db.append_message("root", "user", "first", timestamp=10)
			db.append_message("root", "user", None, timestamp=12)
			# The answer precedes the tied follow-up by row ID, not segment order.
			db.append_message("tip", "assistant", "answer", timestamp=20.375)
			db.append_message("root", "user", "next", display_kind="skill_invocation", timestamp=20.375)
			db.append_message("root", "user", "[PRIOR CONTEXT older]", timestamp=20.5)
			db.append_message("tip", "tool", None, _compressed_summary=True, timestamp=20.625)
			db.append_message("root", "user", "[CONTEXT COMPACTION summary]", timestamp=20.75)
			db.end_session("root", "compression")
		with NativeStore(self.db_path) as db:
			queries = []
			db.connection.set_trace_callback(queries.append)
			value = backend.session_stats(db, "root")
		self.assertEqual((value["messages"], value["model_calls"], value["tool_calls"], value["compressions"]), (2, 1, 1, 2))
		self.assertEqual(value["working_seconds"], 11)  # Round only after summing 10.375 and 0.375.
		self.assertEqual(sum("FROM messages" in sql and "content" in sql for sql in queries), 1)

	def test_unknown_tokens_stay_null_and_segment_boundaries_count_as_compressions(self):
		with closing(native_fixture(self.db_path)) as db:
			for sid, parent in [("one", None), ("two", "one"), ("three", "two")]:
				db.create_session(sid, "cli", parent_session_id=parent)
				db.update_token_counts(sid, input_tokens=5, output_tokens=5, model="fixture", absolute=True)
				if sid != "three":
					db.end_session(sid, "compression")
		with closing(sqlite3.connect(self.db_path)) as conn:
			conn.execute("UPDATE sessions SET input_tokens = NULL WHERE id = 'two'")
			conn.commit()
		value = self.stats("three")
		self.assertIsNone(value["tokens"]["main"])
		self.assertEqual((value["compressions"], value["subagents"], value["messages"], value["working_seconds"]), (2, {"count": 0, "simultaneous": 0}, 0, 0))

	def test_route_is_profile_qualified_exact_and_reports_missing_sessions(self):
		with closing(native_fixture(self.db_path)) as db:
			db.create_session("present", "desktop")
		app = FastAPI()
		app.include_router(backend.create_router(Path(self.temp.name) / "state.sqlite3"), prefix="/api")
		with TestClient(app) as client, patch.object(backend, "served_profile", return_value="scratch-profile"), \
			patch.object(backend, "open_session_db", side_effect=lambda profile: NativeStore(self.db_path)) as opened:
			response = client.get("/api/sessions/present/stats?profile=scratch-profile")
			self.assertEqual(response.status_code, 200, response.text)
			self.assertEqual(response.headers["cache-control"], "no-store")
			self.assertEqual(set(response.json()), {"profile", "id", "tokens", "subagents", "working_seconds", "messages", "model_calls", "tool_calls", "compressions"})
			self.assertEqual(response.json()["profile"], "scratch-profile")
			self.assertTrue(all(call.args == ("scratch-profile",) for call in opened.call_args_list))
			self.assertEqual(client.get("/api/sessions/absent/stats").status_code, 404)
			self.assertEqual(client.get("/api/sessions/present/stats?profile=foreign").status_code, 422)

	def test_existence_is_checked_without_the_full_record_by_exact_id(self):
		with closing(native_fixture(self.db_path)) as db:
			db.create_session("present", "desktop", system_prompt="private-prompt")
			db.create_session("present-longer", "desktop")
			db.update_token_counts("present", input_tokens=3, output_tokens=4, model="fixture", absolute=True)
		with patch.object(NativeStore, "get_session", side_effect=AssertionError("full record read")):
			self.assertEqual(self.stats("present")["tokens"]["main"], 7)
			for missing in ("presen", "absent"):
				with self.assertRaises(HTTPException) as error:
					self.stats(missing)
				self.assertEqual((error.exception.status_code, error.exception.detail), (404, "session_not_found"))

	def test_a_row_whose_listing_columns_do_not_convert_still_has_its_figures_over_http(self):
		with closing(native_fixture(self.db_path)) as db:
			db.create_session("broken-time", "desktop")
		with closing(sqlite3.connect(self.db_path)) as conn:
			conn.execute("UPDATE sessions SET started_at = 'not-an-epoch' WHERE id = 'broken-time'")
			conn.commit()
		app = FastAPI()
		app.include_router(backend.create_router(Path(self.temp.name) / "metadata.sqlite3", profile_reader=lambda: "scratch-profile"))
		with TestClient(app) as client, patch.object(backend, "open_session_db", side_effect=lambda profile: NativeStore(self.db_path)):
			answers = [(response.status_code, response.json()) for response in (client.get("/sessions/broken-time/stats"), client.get("/sessions/absent/stats"))]
		self.assertEqual(answers, [(200, {"id": "broken-time", "tokens": {"main": 0, "subagents": 0, "hermes": 0}, "subagents": {"count": 0, "simultaneous": 0},
			"working_seconds": 0, "messages": 0, "model_calls": 0, "tool_calls": 0, "compressions": 0, "profile": "scratch-profile"}),
			(404, {"detail": "session_not_found"})])


if __name__ == "__main__":
	unittest.main()
