
from contextlib import closing
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from test_backend import backend


NOW = 1800000000.0
DAY = 86400.0


def plan(path, sql):
	with closing(sqlite3.connect(path)) as connection:
		return " | ".join(row[-1] for row in connection.execute("EXPLAIN QUERY PLAN " + sql))


def indexes(path):
	with closing(sqlite3.connect(path)) as connection:
		return {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%'")}


def traced(call, *args):
	statements = []
	connect = sqlite3.connect
	def tracing(*connect_args, **kwargs):
		connection = connect(*connect_args, **kwargs)
		connection.set_trace_callback(statements.append)
		return connection
	with patch.object(sqlite3, "connect", tracing):
		call(*args)
	return statements


class DraftMarkerPurgeIndex(unittest.TestCase):
	def setUp(self):
		self.temp = tempfile.TemporaryDirectory(prefix="t3-lookup-indexes-")
		self.addCleanup(self.temp.cleanup)
		self.path = Path(self.temp.name) / "state.sqlite3"
		self.now = NOW
		self.store = backend.session_drafts.DraftStore(self.path, lambda: self.now)
		self.store.sync(0, [{"session_id": "kept", "text": "kept text", "edited_at": NOW}, {"session_id": "gone", "text": "", "edited_at": NOW}], NOW)

	def test_marker_checks_and_quiet_deltas_do_not_scan_unchanged_drafts(self):
		def measure(store):
			connect = sqlite3.connect
			steps = 0

			def count():
				nonlocal steps
				steps += 1
				return 0

			def instrumented(*args, **kwargs):
				connection = connect(*args, **kwargs)
				connection.set_progress_handler(count, 1)
				return connection

			def echo_winners(connection, *args):
				# Exclude only the writer's submitted-ID echo. Count the full projection for every poll.
				connection.set_progress_handler(None, 0)
				try:
					return changed_rows(connection, *args)
				finally:
					connection.set_progress_handler(count, 1)

			def measured(*args):
				nonlocal steps
				steps = 0
				with patch.object(sqlite3, "connect", instrumented):
					value = store.sync(*args)
				return value, steps

			changed_rows = store._changed_rows

			self.now = NOW
			quiet = measured(cursor)
			with patch.object(store, "_changed_rows", echo_winners):
				edit = measured(cursor, [{"session_id": "kept", "text": "newer", "edited_at": NOW}], NOW)
			delta = measured(cursor)
			self.now += backend.session_drafts.MARKER_DAYS * DAY + 1
			purge = measured(cursor + 1)
			with closing(connect(store.path)) as connection:
				self.assertIsNone(connection.execute("SELECT text FROM session_drafts WHERE session_id = 'gone'").fetchone())
			return quiet, edit, delta, purge

		cursor = 4002
		busy_path = self.path.with_name("more-live-drafts.sqlite3")
		for path in (self.path, busy_path):
			if path == busy_path:
				path.write_bytes(self.path.read_bytes())
			with closing(sqlite3.connect(path)) as connection, connection:
				connection.execute("UPDATE session_drafts_sync SET seq = ?", (cursor,))
				if path == busy_path:
					# Every added draft is older than the client cursor, so neither the delta nor marker count grows.
					connection.executemany("INSERT INTO session_drafts VALUES (?, 'live', NULL, ?, ?, ?)",
						[(f"live-{seq}", NOW, seq, NOW) for seq in range(3, cursor + 1)])
		busy = backend.session_drafts.DraftStore(busy_path, lambda: self.now)
		for phase, (small_value, small_steps), (large_value, large_steps) in zip(("quiet", "edit", "delta", "purge"), measure(self.store), measure(busy)):
			with self.subTest(phase=phase):
				self.assertEqual(large_value, small_value)
				self.assertGreater(small_steps, 0, (phase, small_steps, large_steps))
				self.assertLessEqual(large_steps, small_steps + 128, f"{phase}: {small_steps} → {large_steps} SQLite VM steps for the same delta")

	def test_a_store_from_before_the_index_gets_it_on_its_next_sync(self):
		with closing(sqlite3.connect(self.path)) as connection:
			connection.execute("DROP INDEX IF EXISTS session_drafts_marker_age")
			connection.commit()
		value = self.store.sync(2)
		self.assertEqual(value, {"cursor": 2, "reset": False, "drafts": []})
		self.assertIn("session_drafts_marker_age", indexes(self.path))


class TurnEndIndex(unittest.TestCase):
	def setUp(self):
		self.temp = tempfile.TemporaryDirectory(prefix="t3-lookup-indexes-")
		self.addCleanup(self.temp.cleanup)
		self.path = Path(self.temp.name) / "state.sqlite3"
		self.ledger = backend.CompletionStore(self.path, lambda: NOW)
		for index in range(3):
			self.ledger.begin_run(f"root-{index}", f"turn-{index}", NOW - 10)

	def test_a_turn_end_finds_its_run_through_a_turn_index(self):
		updates = [sql for sql in traced(self.ledger.end_run, "turn-1") if sql.lstrip().upper().startswith("UPDATE")]
		self.assertEqual(len(updates), 1)
		self.assertIn("USING INDEX session_runs_turn", plan(self.path, updates[0]))
		self.assertEqual(self.ledger.end_run("turn-1"), False)

	def test_a_store_from_before_the_index_gets_it_on_its_next_write(self):
		with closing(sqlite3.connect(self.path)) as connection:
			connection.execute("DROP INDEX IF EXISTS session_runs_turn")
			connection.commit()
		self.assertTrue(self.ledger.end_run("turn-2"))
		self.assertIn("session_runs_turn", indexes(self.path))


if __name__ == "__main__":
	unittest.main()
