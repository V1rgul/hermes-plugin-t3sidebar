"""Only a trusted lifecycle caller may record a completion; the store cannot authenticate turn outcomes."""

import math
from pathlib import Path
import re
import sqlite3
import time


# The sidebar reads an ended run only to time a parent kept Working by its subagents. Past this age that timer is dropped rather than every old run resent with each poll.
ENDED_RUN_SECONDS = 7 * 86400
SESSION_ID_PATTERN = r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$"


def validate_session_id(value):
	if type(value) is not str or re.fullmatch(SESSION_ID_PATTERN, value) is None:
		raise ValueError("invalid session id")
	return value


def validate_done_token(value):
	if type(value) is not str or not 1 <= len(value) <= 256:
		raise ValueError("done_token must be a nonempty string of at most 256 characters")
	return value


class CompletionStore:

	def __init__(self, path, clock=time.time):
		self.path = Path(path)
		self.clock = clock

	@staticmethod
	def ensure_schema(connection):
		# Do not use executescript: it can commit the caller's transaction.
		connection.execute("""
			CREATE TABLE IF NOT EXISTS session_completions (
				session_id TEXT PRIMARY KEY,
				done_at REAL NOT NULL CHECK (done_at > 0),
				done_token TEXT NOT NULL CHECK (length(done_token) BETWEEN 1 AND 256)
			)
		""")
		connection.execute("""
			CREATE TABLE IF NOT EXISTS completion_receipts (
				session_id TEXT NOT NULL,
				turn_id TEXT NOT NULL CHECK (length(turn_id) BETWEEN 1 AND 256),
				PRIMARY KEY (session_id, turn_id)
			)
		""")
		# `started_at` is the work-episode origin, not the current turn's start; a parent waiting on children still needs it after `ended_at`.
		connection.execute("""
			CREATE TABLE IF NOT EXISTS session_runs (
				session_id TEXT PRIMARY KEY,
				started_at REAL NOT NULL CHECK (started_at > 0),
				ended_at REAL CHECK (ended_at IS NULL OR ended_at > 0),
				turn_id TEXT NOT NULL CHECK (length(turn_id) BETWEEN 1 AND 256),
				pending INTEGER NOT NULL DEFAULT 0 CHECK (pending IN (0, 1))
			)
		""")
		if "pending" not in {row[1] for row in connection.execute("PRAGMA table_info(session_runs)")}:
			connection.execute("ALTER TABLE session_runs ADD COLUMN pending INTEGER NOT NULL DEFAULT 0 CHECK (pending IN (0, 1))")
		connection.execute("CREATE INDEX IF NOT EXISTS session_runs_turn ON session_runs (turn_id)")

	@staticmethod
	def read(connection):
		return {
			sid: {"done_at": done_at, "done_token": token}
			for sid, done_at, token in connection.execute(
				"SELECT session_id, done_at, done_token FROM session_completions ORDER BY session_id"
			)
		}

	@staticmethod
	def read_runs(connection, now):
		return {
			sid: {"started_at": started_at, "ended_at": ended_at, "pending": bool(pending)}
			for sid, started_at, ended_at, pending in connection.execute(
				"SELECT session_id, started_at, ended_at, pending FROM session_runs WHERE ended_at IS NULL OR pending = 1 OR ended_at >= ? ORDER BY session_id",
				(now - ENDED_RUN_SECONDS,))
		}

	def _write(self, statement, parameters):
		self.path.parent.mkdir(parents=True, exist_ok=True)
		connection = sqlite3.connect(self.path, timeout=30, isolation_level=None)
		try:
			connection.execute("BEGIN IMMEDIATE")
			self.ensure_schema(connection)
			changed = connection.execute(statement, parameters).rowcount
			connection.execute("COMMIT")
			return changed
		except BaseException:
			if connection.in_transaction:
				connection.execute("ROLLBACK")
			raise
		finally:
			connection.close()

	def begin_run(self, session_id, turn_id, started_at, heartbeat_fired_at=None):
		"""A runtime that skipped the end hook provides no evidence the next turn is a wake-up."""
		validate_session_id(session_id)
		validate_done_token(turn_id)
		if type(started_at) is not float or not math.isfinite(started_at) or started_at <= 0:
			raise ValueError("started_at must be a positive finite UTC epoch timestamp")
		if heartbeat_fired_at is not None and (type(heartbeat_fired_at) is not float or not math.isfinite(heartbeat_fired_at)):
			raise ValueError("heartbeat_fired_at must be a finite UTC epoch timestamp")
		self._write("""
			INSERT INTO session_runs (session_id, started_at, ended_at, turn_id, pending) VALUES (?, ?, NULL, ?, 0)
			ON CONFLICT(session_id) DO UPDATE SET
				started_at = CASE WHEN session_runs.ended_at IS NOT NULL AND (session_runs.pending = 1 OR ? > session_runs.ended_at)
					THEN session_runs.started_at ELSE excluded.started_at END,
				ended_at = NULL, pending = 0, turn_id = excluded.turn_id
		""", (session_id, started_at, turn_id, heartbeat_fired_at))

	def end_run(self, turn_id, pending=False):
		validate_done_token(turn_id)
		if type(pending) is not bool:
			raise ValueError("pending must be a bool")
		now = float(self.clock())
		if not math.isfinite(now) or now <= 0:
			raise ValueError("clock must return a positive finite UTC epoch timestamp")
		return self._write("UPDATE session_runs SET ended_at = ?, pending = ? WHERE turn_id = ? AND ended_at IS NULL",
			(now, int(pending), turn_id)) > 0

	def resume(self, session_id):
		"""A prompt or answer from the person ends a snooze or park without a Woke marker. The dashboard API owns the metadata schema; this only clears columns that already exist and never creates the table."""
		validate_session_id(session_id)
		now = float(self.clock())
		if not math.isfinite(now) or now <= 0:
			raise ValueError("clock must return a positive finite UTC epoch timestamp")
		if not self.path.is_file():
			return False
		connection = sqlite3.connect(self.path, timeout=30, isolation_level=None)
		try:
			connection.execute("BEGIN IMMEDIATE")
			columns = {row[1] for row in connection.execute("PRAGMA table_info(session_metadata)")}
			changed = 0
			if columns:
				parked = "parked_at" in columns
				changed = connection.execute(f"""
					UPDATE session_metadata SET state = 'active', wake_at = NULL{", parked_at = NULL" if parked else ""}, updated_at = ?
					WHERE session_id = ? AND (state = 'snoozed'{" OR parked_at IS NOT NULL" if parked else ""})
				""", (now, session_id)).rowcount
			connection.execute("COMMIT")
			return changed > 0
		except BaseException:
			if connection.in_transaction:
				connection.execute("ROLLBACK")
			raise
		finally:
			connection.close()

	@staticmethod
	def acknowledge(connection, session_id, done_token):
		"""Keep the delivery receipt after acknowledgement so a replay cannot resurrect the marker."""
		validate_session_id(session_id)
		validate_done_token(done_token)
		return connection.execute(
			"DELETE FROM session_completions WHERE session_id = ? AND done_token = ?",
			(session_id, done_token),
		).rowcount == 1

	def record(self, session_id, turn_id, current_only=False):
		"""Set `current_only` only if this turn's start was recorded, so a later start in another process can reject this late end."""
		validate_session_id(session_id)
		validate_done_token(turn_id)
		self.path.parent.mkdir(parents=True, exist_ok=True)
		connection = sqlite3.connect(self.path, timeout=30, isolation_level=None)
		try:
			connection.execute("BEGIN IMMEDIATE")
			self.ensure_schema(connection)
			if current_only:
				latest = connection.execute("SELECT turn_id FROM session_runs WHERE session_id = ?", (session_id,)).fetchone()
				if latest is not None and latest[0] != turn_id:
					connection.execute("COMMIT")
					return False
			inserted = connection.execute(
				"INSERT INTO completion_receipts (session_id, turn_id) VALUES (?, ?) "
				"ON CONFLICT(session_id, turn_id) DO NOTHING",
				(session_id, turn_id),
			).rowcount == 1
			if inserted:
				now = float(self.clock())
				if not math.isfinite(now) or now <= 0:
					raise ValueError("clock must return a positive finite UTC epoch timestamp")
				connection.execute("""
					INSERT INTO session_completions (session_id, done_at, done_token) VALUES (?, ?, ?)
					ON CONFLICT(session_id) DO UPDATE SET
						done_at = excluded.done_at, done_token = excluded.done_token
				""", (session_id, now, turn_id))
			connection.execute("COMMIT")
			return inserted
		except BaseException:
			if connection.in_transaction:
				connection.execute("ROLLBACK")
			raise
		finally:
			connection.close()
