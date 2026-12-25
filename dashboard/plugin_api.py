import asyncio
import dataclasses
import hashlib
import importlib.util
import json
import logging
import math
import os
from pathlib import Path
import re
import sqlite3
import threading
import time
import uuid
from typing import Annotated, Callable, Literal

from types import SimpleNamespace
from fastapi import APIRouter, Depends, HTTPException, Path as PathParameter, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from starlette.responses import JSONResponse


log = logging.getLogger(__name__)


def _load_sibling(name, filename):
	# Hermes loads this file by path without a package context; keep dynamic imports independent of request and profile data.
	spec = importlib.util.spec_from_file_location(name, Path(__file__).resolve().parents[1] / filename)
	assert spec is not None and spec.loader is not None
	module = importlib.util.module_from_spec(spec)
	spec.loader.exec_module(module)
	return module


_completion_module = _load_sibling("hermes_t3sidebar_completion_state", "completion_state.py")
CompletionStore = _completion_module.CompletionStore
usage_history = _load_sibling("hermes_t3sidebar_usage_history", "usage_history.py")
usage_limits = _load_sibling("hermes_t3sidebar_shared_modules", "shared_modules.py").load_limits_module()
banked_reset = _load_sibling("hermes_t3sidebar_banked_reset", "banked_reset.py")
auth_refresh = _load_sibling("hermes_t3sidebar_auth_refresh", "auth_refresh.py")
claude_sign_in = _load_sibling("hermes_t3sidebar_claude_sign_in", "claude_sign_in.py")
native_store = _load_sibling("hermes_t3sidebar_native_store", "native_store.py")
session_drafts = _load_sibling("hermes_t3sidebar_session_drafts", "session_drafts.py")
gateway_processes = _load_sibling("hermes_t3sidebar_gateway_processes", "gateway_processes.py")
message_search = _load_sibling("hermes_t3sidebar_message_search", "message_search.py")


_UI_BUILD = re.compile(r"^const BUILD_ID = '\$Id: ([0-9a-f]{40}|[0-9a-f]{64}) \$';$", re.MULTILINE)


def ui_build(path: Path | None = None) -> str | None:
	"""Blob hash Git's ident attribute wrote into this install's Desktop UI file, or None when that copy did not come from a Git checkout.

	Read once when the routes load, so a pulled update the gateway has not restarted into still reports the code actually serving: a Desktop UI already on the new file then shows the difference."""
	try:
		text = (path or Path(__file__).resolve().parents[1] / "desktop" / "plugin.js").read_text(encoding="utf-8")
	except (OSError, UnicodeError):
		return None
	match = _UI_BUILD.search(text)
	return match.group(1) if match else None


UI_BUILD = ui_build()


def session_db_path() -> Path:
	from hermes_constants import get_hermes_home

	return get_hermes_home() / "state.db"


def open_session_db(profile):
	# The host enters the served profile scope before dispatch; profile is an assertion, not a store selector.
	path = session_db_path()
	try:
		# An empty SQLite file means Hermes has not initialized the profile store.
		if path.stat().st_size == 0:
			raise sqlite3.OperationalError("uninitialized session store")
		return native_store.NativeStore(path)
	except (OSError, sqlite3.Error) as exc:
		raise HTTPException(503, "session_store_unavailable") from exc


def authority_store_path(authority):
	from persistence_assembly import store_location

	path = store_location(authority.persistence.scope)
	return None if path is None else Path(path).resolve()


def handle_store_path(handle):
	# Hermes agents hold a Persistence handle as _session_db, not a reader with db_path.
	from persistence_assembly import Persistence, store_location

	path = store_location(handle.scope) if isinstance(handle, Persistence) else getattr(handle, "db_path", None)
	return None if path is None else Path(path).resolve()


def default_history_db_path(profile) -> Path:
	return session_db_path()


def default_limits_path() -> Path:
	from hermes_constants import get_hermes_home

	return get_hermes_home() / "plugin-data" / "hermes-t3sidebar" / "usage-limits.sqlite3"


def ensure_limits_sampler():
	# Start inside a request so the thread inherits its profile and secret scope; imports must not access live credentials.
	return usage_limits.start_limits_sampler(usage_limits.LimitsStore(default_limits_path()))


# Keep this ID format in sync with session_drafts; that module is loaded outside a package.
SESSION_ID_PATTERN = _completion_module.SESSION_ID_PATTERN
SessionId = Annotated[str, PathParameter(pattern=SESSION_ID_PATTERN, max_length=256)]


def is_session_id(value):
	return isinstance(value, str) and re.fullmatch(SESSION_ID_PATTERN, value) is not None


Action = Literal["settle", "restore", "snooze", "park", "pin", "unpin", "ack_wake", "ack_done"]


class SessionAction(BaseModel):
	model_config = ConfigDict(extra="forbid", strict=True)

	action: Action
	minimal: bool = False
	wake_at: float | None = None
	woke_at: float | None = None
	done_token: str | None = Field(default=None, min_length=1, max_length=256)

	@field_validator("wake_at", "woke_at", mode="before")
	@classmethod
	def numeric_timestamp(cls, value, info):
		if value is None:
			return value
		# Raise HTTPException directly: FastAPI can echo a rejected non-finite input in a validation error it cannot JSON-encode.
		try:
			valid = type(value) in (int, float) and math.isfinite(value)
		except (OverflowError, TypeError):
			valid = False
		if not valid:
			raise HTTPException(422, f"{info.field_name} must be a finite JSON number")
		if info.field_name == "woke_at" and value <= 0:
			raise HTTPException(422, "woke_at must be positive")
		return value

	@model_validator(mode="after")
	def wake_only_for_snooze(self):
		if self.action == "snooze":
			if self.wake_at is None:
				raise ValueError("snooze requires wake_at")
		elif "wake_at" in self.model_fields_set:
			raise ValueError("wake_at is only valid for snooze")
		if self.action == "ack_wake":
			if self.woke_at is None:
				raise ValueError("ack_wake requires woke_at")
		elif "woke_at" in self.model_fields_set:
			raise ValueError("woke_at is only valid for ack_wake")
		if self.action == "ack_done":
			if self.done_token is None:
				raise ValueError("ack_done requires done_token")
		elif "done_token" in self.model_fields_set:
			raise ValueError("done_token is only valid for ack_done")
		return self


class SessionDelete(BaseModel):
	"""Retry an ambiguous response with the entire confirmed payload unchanged to match the native receipt."""
	model_config = ConfigDict(extra="forbid", strict=True)

	request_id: str = Field(pattern=SESSION_ID_PATTERN, min_length=1, max_length=256)
	expected_revision: int = Field(ge=0)
	expected_generation: int = Field(ge=0)


class BankedResetRedeem(BaseModel):
	model_config = ConfigDict(extra="forbid", strict=True)

	# Account IDs come from /usage/limits; Codex selects the credit, while Anthropic needs a grant ID.
	provider: Literal["openai-codex", "anthropic"]
	account: str = Field(pattern=r"^[A-Za-z0-9_.:-]{1,64}$")
	grant: str | None = Field(default=None, pattern=r"^[a-z0-9_-]{1,40}$")


class AuthRefresh(BaseModel):
	model_config = ConfigDict(extra="forbid", strict=True)

	provider: Literal[usage_limits.VETTED_PROVIDERS]
	account: str = Field(pattern=r"^[A-Za-z0-9_.:-]{1,64}$")


class SignInCode(BaseModel):
	model_config = ConfigDict(extra="forbid", strict=True)

	# One line: Hermes types it into the CLI's prompt.
	code: str = Field(pattern=r"^\S{1,4096}$")


class DraftChange(BaseModel):
	model_config = ConfigDict(extra="forbid")

	session_id: str = Field(pattern=SESSION_ID_PATTERN, max_length=256)
	# Blank text is the draft deletion signal.
	text: Annotated[str, Field(strict=True, max_length=session_drafts.MAX_TEXT_LENGTH)]
	# A reopened draft must not retire an edit the opening client had not seen.
	retire_through: Annotated[int, Field(strict=True, ge=0)] | None = None
	# Used when reopening without session history; omission preserves the draft's stored folder.
	cwd: Annotated[str, Field(strict=True, min_length=1, max_length=4096)] | None = None
	# edited_at and sent_at are epoch seconds on the same client clock; only their difference matters.
	edited_at: float = Field(allow_inf_nan=False)


class DraftSync(BaseModel):
	model_config = ConfigDict(extra="forbid")

	# Use the cursor from the last sync, or 0 for a full sync.
	since: Annotated[int, Field(strict=True, ge=0)]
	sent_at: float = Field(allow_inf_nan=False)
	changes: list[DraftChange] = Field(default_factory=list, max_length=200)


class SessionTitle(BaseModel):
	model_config = ConfigDict(extra="forbid", strict=True)

	# The request cap is not Hermes's title limit.
	title: str = Field(min_length=1, max_length=1024)


class SessionArchive(BaseModel):
	model_config = ConfigDict(extra="forbid", strict=True)

	archived: bool


class SessionMetadata(BaseModel):
	state: Literal["active", "settled", "snoozed"]
	settled_at: float | None
	wake_at: float | None
	woke_at: float | None = None
	# Parking is an active row with no wake time, so a database written by this version stays readable by an older one.
	parked_at: float | None = None
	pinned: bool
	updated_at: float


class CompletionMetadata(BaseModel):
	done_at: float = Field(gt=0, allow_inf_nan=False)
	done_token: str = Field(min_length=1, max_length=256)


class RunMetadata(BaseModel):
	started_at: float = Field(gt=0, allow_inf_nan=False)
	ended_at: float | None = Field(default=None, gt=0, allow_inf_nan=False)
	pending: bool = False


class FlowState(BaseModel):
	version: Literal[1] = 1
	sessions: dict[str, SessionMetadata]
	completions: dict[str, CompletionMetadata] = Field(default_factory=dict)
	runs: dict[str, RunMetadata] = Field(default_factory=dict)
	# Every state response, mutations included, carries the server's Desktop UI hash so the sidebar can compare it with its own; a missing field marks an older companion.
	build: str | None = Field(default_factory=lambda: UI_BUILD)


class StateRead(FlowState):
	# Older companions reject unknown action fields. Advertise the smaller reply on the existing read, not a separate probe.
	minimal_writes: Literal[True] = True
	listing_tags: Literal[True] = True


def default_state_path() -> Path:
	# Hermes sets the profile home in a request context variable; do not cache it at import.
	from hermes_constants import get_hermes_home

	return get_hermes_home() / "plugin-data" / "hermes-t3sidebar" / "state.sqlite3"


class HermesT3SidebarStore:
	def __init__(self, path: Path, clock: Callable[[], float] = time.time):
		self.path = Path(path)
		self.clock = clock

	def state(self) -> dict:
		# A normal GET must not queue behind a writer; close the read snapshot before escalating rather than upgrading it.
		if self.path.is_file():
			connection = sqlite3.connect(self.path.resolve().as_uri() + "?mode=ro", uri=True, timeout=30, isolation_level=None)
			connection.row_factory = sqlite3.Row
			try:
				connection.execute("BEGIN")
				try:
					rows = connection.execute("""
						SELECT session_id, state, settled_at, wake_at, pinned, updated_at, woke_at, parked_at
						FROM session_metadata ORDER BY session_id
					""").fetchall()
					completions = CompletionStore.read(connection)
					# These reads can wait for a writer. An earlier clock would miss a snooze that ends meanwhile.
					now = float(self.clock())
					if not math.isfinite(now):
						raise ValueError("clock must return a finite UTC epoch timestamp")
					runs = CompletionStore.read_runs(connection, now)
				except sqlite3.OperationalError as exc:
					if not str(exc).startswith(("no such table:", "no such column:")):
						raise
				else:
					if not any(row["state"] == "snoozed" and row["wake_at"] <= now for row in rows):
						connection.execute("COMMIT")
						return self._state_rows(rows, completions, runs)
			finally:
				connection.close()
		return self._transaction()

	def organized_ids(self) -> tuple:
		if self.path.is_file():
			connection = sqlite3.connect(self.path.resolve().as_uri() + "?mode=ro", uri=True, timeout=30, isolation_level=None)
			try:
				connection.execute("BEGIN")
				try:
					# Probe even unused columns so this lighter read still triggers the same migrations as state().
					rows = connection.execute("SELECT session_id, state, wake_at, woke_at, parked_at FROM session_metadata").fetchall()
					completed = [sid for (sid,) in connection.execute("SELECT session_id FROM session_completions")]
					connection.execute("SELECT started_at, ended_at, pending FROM session_runs LIMIT 0").fetchall()
				except sqlite3.OperationalError as exc:
					if not str(exc).startswith(("no such table:", "no such column:")):
						raise
				else:
					now = float(self.clock())
					if not math.isfinite(now):
						raise ValueError("clock must return a finite UTC epoch timestamp")
					if not any(state == "snoozed" and wake_at <= now for _sid, state, wake_at, _woke_at, _parked_at in rows):
						connection.execute("COMMIT")
						return tuple(sorted({sid for sid, *_ in rows} | set(completed)))
			finally:
				connection.close()
		state = self._transaction()
		return tuple(sorted(state["sessions"].keys() | state["completions"].keys()))

	@staticmethod
	def _state_rows(rows, completions, runs) -> dict:
		result = {"version": 1, "sessions": {}, "completions": completions, "runs": runs}
		for row in rows:
			metadata = dict(row)
			key = metadata.pop("session_id")
			metadata["pinned"] = bool(metadata["pinned"])
			result["sessions"][key] = metadata
		return result

	def forget(self, session_ids) -> None:
		"""Retain delivery receipts so replayed turn ends cannot bring back a deleted session's Done marker."""
		if not all(is_session_id(sid) for sid in session_ids):
			raise ValueError("invalid session id")
		if not session_ids or not self.path.is_file():
			return
		connection = sqlite3.connect(self.path, timeout=30, isolation_level=None)
		try:
			connection.execute("BEGIN IMMEDIATE")
			tables = {name for (name,) in connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
			for table in ("session_metadata", "session_completions", "session_runs"):
				if table in tables:
					connection.executemany(f"DELETE FROM {table} WHERE session_id = ?", [(sid,) for sid in session_ids])
			connection.execute("COMMIT")
		except BaseException:
			if connection.in_transaction:
				connection.execute("ROLLBACK")
			raise
		finally:
			connection.close()

	def mutate(self, session_id: str, body: SessionAction) -> dict:
		if not is_session_id(session_id):
			raise ValueError("invalid session id")
		return self._transaction(session_id, body)

	def _transaction(self, session_id=None, body=None) -> dict:
		self.path.parent.mkdir(parents=True, exist_ok=True)
		connection = sqlite3.connect(self.path, timeout=30, isolation_level=None)
		connection.row_factory = sqlite3.Row
		try:
			connection.execute("BEGIN IMMEDIATE")
			# A snooze can become due while waiting for the writer lock.
			now = float(self.clock())
			if not math.isfinite(now):
				raise ValueError("clock must return a finite UTC epoch timestamp")
			if body is not None and body.action == "snooze" and body.wake_at <= now:
				raise HTTPException(422, "wake_at must be strictly in the future")
			connection.execute("""
				CREATE TABLE IF NOT EXISTS session_metadata (
					session_id TEXT PRIMARY KEY,
					state TEXT NOT NULL CHECK (state IN ('active', 'settled', 'snoozed')),
					settled_at REAL,
					wake_at REAL,
					pinned INTEGER NOT NULL CHECK (pinned IN (0, 1)),
					updated_at REAL NOT NULL,
					woke_at REAL,
					CHECK (
						(state = 'active' AND settled_at IS NULL AND wake_at IS NULL) OR
						(state = 'settled' AND settled_at IS NOT NULL AND wake_at IS NULL) OR
						(state = 'snoozed' AND settled_at IS NULL AND wake_at IS NOT NULL)
					)
				)
			""")
			columns = {row["name"] for row in connection.execute("PRAGMA table_info(session_metadata)")}
			if "woke_at" not in columns:
				connection.execute("ALTER TABLE session_metadata ADD COLUMN woke_at REAL")
			if "parked_at" not in columns:
				connection.execute("ALTER TABLE session_metadata ADD COLUMN parked_at REAL")
			CompletionStore.ensure_schema(connection)
			# Polling late must not reorder wakes; acknowledging one marker must not materialize another.
			if body is None or body.action not in ("ack_wake", "ack_done"):
				connection.execute("""
					UPDATE session_metadata
					SET state = 'active', settled_at = NULL, updated_at = wake_at,
					woke_at = wake_at, wake_at = NULL
					WHERE state = 'snoozed' AND wake_at <= ?
				""", (now,))
			if body is not None:
				if body.action not in ("ack_wake", "ack_done"):
					connection.execute("""
						INSERT INTO session_metadata (session_id, state, settled_at, wake_at, pinned, updated_at)
						VALUES (?, 'active', NULL, NULL, 0, ?)
						ON CONFLICT(session_id) DO NOTHING
					""", (session_id, now))
				if body.action == "settle":
					connection.execute("""
						UPDATE session_metadata SET state = 'settled', settled_at = ?,
						wake_at = NULL, woke_at = NULL, parked_at = NULL, updated_at = ? WHERE session_id = ?
					""", (now, now, session_id))
				elif body.action == "restore":
					connection.execute("""
						UPDATE session_metadata SET state = 'active', settled_at = NULL,
						wake_at = NULL, woke_at = NULL, parked_at = NULL, updated_at = ? WHERE session_id = ?
					""", (now, session_id))
				elif body.action == "snooze":
					connection.execute("""
						UPDATE session_metadata SET state = 'snoozed', settled_at = NULL,
						wake_at = ?, woke_at = NULL, parked_at = NULL, updated_at = ? WHERE session_id = ?
					""", (body.wake_at, now, session_id))
				elif body.action == "park":
					connection.execute("""
						UPDATE session_metadata SET state = 'active', settled_at = NULL,
						wake_at = NULL, woke_at = NULL, parked_at = ?, updated_at = ? WHERE session_id = ?
					""", (now, now, session_id))
				elif body.action == "ack_wake":
					# A delayed acknowledgment must not clear a newer wake.
					connection.execute("""
						UPDATE session_metadata SET woke_at = NULL
						WHERE session_id = ? AND woke_at = ?
					""", (session_id, body.woke_at))
				elif body.action == "ack_done":
					CompletionStore.acknowledge(connection, session_id, body.done_token)
				else:
					connection.execute("""
						UPDATE session_metadata SET pinned = ?, updated_at = ? WHERE session_id = ?
					""", (int(body.action == "pin"), now, session_id))
			result = {}
			if body is None or not body.minimal:
				rows = connection.execute("SELECT * FROM session_metadata ORDER BY session_id").fetchall()
				result = self._state_rows(rows, CompletionStore.read(connection), CompletionStore.read_runs(connection, now))
			connection.execute("COMMIT")
			return result
		except BaseException:
			if connection.in_transaction:
				connection.execute("ROLLBACK")
			raise
		finally:
			connection.close()


def served_profile():
	from hermes_constants import get_hermes_home, profile_name_for_home

	profile = profile_name_for_home(get_hermes_home())
	if not profile:
		raise HTTPException(503, "profile_context_unavailable")
	return profile


def running_subagent_count(records):
	if not isinstance(records, list) or any(not isinstance(row, dict) or not isinstance(row.get("status"), str) for row in records):
		return None
	return sum(row["status"] == "running" for row in records)


def standalone_subagents(server, row, snapshot, db, home):
	"""The parent's subagent records, or None when they are unknown or the snapshot went stale."""
	# A replaced runtime must not lend its children to a stale exact-home snapshot.
	try:
		from gateway.session_ancillary import subagent_records

		session, parent = snapshot

		def admitted_db():
			# Caller must hold the registry lock.
			if (server._sessions.get(row["id"]) is not session or session.get("_finalized")
				or parent is None or session.get("agent") is not parent
				or session.get("session_key") != row["session_key"]
				or getattr(parent, "session_id", None) != row["session_key"]
				or Path(session.get("profile_home") or server._launch_home()).resolve() != home):
				return None
			owner_db = getattr(parent, "_session_db", None)
			owner_path, expected_path = handle_store_path(owner_db), handle_store_path(db)
			if (owner_path is None or expected_path is None or owner_path != expected_path
				or getattr(parent, "gateway_session_key", None) not in (None, row["id"])):
				return None
			return owner_db

		with server._sessions_lock:
			owner_db = admitted_db()
		if owner_db is None:
			return None
		# Lineage reads can wait for token flushing; release the registry lock and keep the original DB handle for native fallback ownership.
		records = subagent_records(parent, session_id=row["session_key"],
			session_db=owner_db, route=row["id"], include_fallback_evicted=True)
		if running_subagent_count(records) is None:
			return None
		with server._sessions_lock:
			return records if admitted_db() is owner_db else None
	except Exception as exc:
		log.debug("Running subagent count unavailable (%s)", type(exc).__name__)
		return None


def subagent_run(record):
	"""Desktop can register a lazy watch runtime for a child that native listings hide via _delegate_from."""
	if not record:
		return False
	if str(record.get("source") or "").strip().lower() == "subagent":
		return True
	config = record.get("model_config")
	if isinstance(config, str):
		try:
			config = json.loads(config)
		except (ValueError, RecursionError):
			return False
	return isinstance(config, dict) and config.get("_delegate_from") is not None


def stored_rows(db, session_ids, *, fields=None):
	rows = {}
	for sid in dict.fromkeys(sid for sid in session_ids if sid):
		row = db.get_session(sid)
		if row is not None:
			if fields is not None:
				row = {key: row[key] for key in fields if key in row}
			rows[sid] = row
	return rows


def runtime_retired(db, row):
	"""A missing stored row can be an unsent draft, not a deletion."""
	return any(db.retired_session(sid) for sid in {row.get("session_key"), row.get("id")} if sid)


# Manual /compress can mark a standalone runtime busy without a turn, hook, or start timestamp.
_compression_lock = threading.Lock()
_compression_seen: dict[tuple[str, str], tuple[int, float]] = {}


def runtime_compression_started_at(home, sid, session, compressing, now=None):
	"""Call even during a native turn so an ended manual compaction does not leave a stale start time."""
	key = (str(home), sid)
	with _compression_lock:
		if not compressing:
			_compression_seen.pop(key, None)
			return None
		seen = _compression_seen.get(key)
		if seen is None or seen[0] != id(session):
			seen = _compression_seen[key] = (id(session), time.time() if now is None else now)
		return seen[1]


def forget_compressions(home, present):
	with _compression_lock:
		for key in [key for key in _compression_seen if key[0] == str(home) and key[1] not in present]:
			del _compression_seen[key]


def runtime_awaits_processes(session):
	"""The native predicate includes undelivered notices, not just running processes."""
	try:
		from tui_gateway.session_notifications import _session_owns_pending_process_notification

		return bool(_session_owns_pending_process_notification(session))
	except Exception:
		return None


# The compaction heartbeat also uses agent.compression for terminal activity, so provenance alone is not a busy signal.
_COMPACTION_RUNNING = frozenset({"context compression started", "context compression in progress"})


def runtime_compacting(session, agent):
	if session.get("_manual_compress_active"):
		return True
	provenance = getattr(agent, "_last_activity_provenance", None)
	return (getattr(provenance, "value", provenance) == "agent.compression"
		and getattr(agent, "_last_activity_desc", None) in _COMPACTION_RUNNING)


# Hermes publishes no retry state, so this reads the agent's activity line as runtime_compacting does. compute_error_backoff and the auto-recovery ladder write their wait notice there when a provider retry wait starts, and interruptible_backoff_sleep rewrites it every 30 s with its label (invalid responses, such as quota errors returned as HTTP 200, get only that heartbeat). Other writers can overwrite it mid-wait, such as a background subagent's heartbeat on its parent, which only hides a pause. A slow response ("⏳ waiting on <model> — …") is a live request, not a wait, and does not match.
_RETRY_WAIT = re.compile(r"⏳ .* retrying (?:automatically )?in \d+s \((?:attempt|cycle) \d+/\d+\)|(?:(?:error )?retry backoff|auto-recovery wait) \(\d+/\d+\), \d+s remaining")


def retry_waiting(agent):
	desc = getattr(agent, "_last_activity_desc", None)
	return isinstance(desc, str) and _RETRY_WAIT.match(desc) is not None


def runtime_retry(parent, main_turn, children, awaiting):
	"""Retry-wait facts for one runtime row, None where unknown.

	``children`` are the agents of its running subagents. The session is paused only when no agent can progress before a retry: each agent with work is in a retry wait or only waits for its own subagents, at least one is in a retry wait, and no background command will report back. One waiting child among working agents does not pause it."""
	if main_turn and parent is None or children is None or any(agent is None for agent in children):
		main = None if main_turn and parent is None else bool(main_turn) and retry_waiting(parent)
		return {"retrying_main": main, "retrying_subagents": None, "retry_paused": None}
	agents = [(agent, retry_waiting(agent)) for agent in ([parent] if main_turn else []) + children]
	main = bool(main_turn) and agents[0][1]
	subagents = sum(waiting for _, waiting in agents[1 if main_turn else 0:])
	# Concurrent tool batches join their names, so an exact match means the agent runs delegate_task alone; its list, steer and stop actions return within a poll, so in practice this is the join on its subagents.
	paused = any(waiting for _, waiting in agents) and all(waiting or getattr(agent, "_current_tool", None) == "delegate_task" for agent, waiting in agents)
	if paused and awaiting is not False:
		paused = None if awaiting is None else False
	return {"retrying_main": main, "retrying_subagents": subagents, "retry_paused": paused}


def running_children(records, agent_of=lambda record: record.get("agent")):
	"""Agents of the running subagent records; None when the records are unknown."""
	if running_subagent_count(records) is None:
		return None
	return [agent_of(record) for record in records if record["status"] == "running"]


def registered_agent(record):
	"""The native subagent projection omits live objects; Hermes's registry keys them by subagent_id."""
	from agent.subagents import registry

	with registry._active_subagents_lock:
		return (registry._active_subagents.get(record.get("subagent_id")) or {}).get("agent")


def runtime_turn_started_at(session):
	"""Read under the registry lock; Hermes sets this before message.start and can retain failed turns."""
	turn = session.get("inflight_turn")
	if not isinstance(turn, dict) or turn.get("status") == "error":
		return None
	started = turn.get("started_at")
	if type(started) not in (int, float) or not math.isfinite(started) or started <= 0:
		return None
	return float(started)


def runtime_session_facts(session):
	"""Capture under the registry lock so route and catalog I/O can run outside it on display-only data."""
	facts = {key: session[key] for key in ("session_key", "source", "cwd", "explicit_cwd", "profile_home") if key in session}
	for key, fields in (("model_override", ("model", "provider")),
		("pending_model_switch", ("display_model", "display_provider")),
		("_metadata_mirror", ("model", "provider"))):
		value = session.get(key)
		facts[key] = {field: value[field] for field in fields if field in value} if isinstance(value, dict) else {}
	from agent.voice_turn_route import session_runtime_view

	agent = session_runtime_view(session.get("agent"))
	facts["agent"] = {key: getattr(agent, key, None) for key in ("model", "provider")}
	facts["history_known"] = isinstance(session.get("history"), list)
	return facts


def runtime_display_metadata(server, facts, projects, owners=None):
	item: dict = {"cwd": None, "project": None, "provider": None}
	if "cwd" in facts:
		cwd = facts["cwd"]
		# Desktop can report an implicit launch directory for Home; missing cwd is unknown, but an explicit empty cwd means Home.
		if facts.get("source") == "desktop" and facts.get("explicit_cwd") is False:
			cwd = None
		if cwd is None or isinstance(cwd, str):
			item["cwd"] = cwd if isinstance(cwd, str) and cwd.strip() else None
			item["project"] = card_project(item["cwd"], projects, owners)
			item["project"].setdefault("is_home", False)
	try:
		# Do not use the real agent or _session_info here: that projection can read prompts, credentials and process-wide workspace defaults.
		snapshot = {**facts, "agent": SimpleNamespace(**facts["agent"])}
		item["provider"] = provider_name(server._live_session_identity(snapshot)[1])
	except Exception:
		candidates = (facts["pending_model_switch"].get("display_provider"),
			facts["_metadata_mirror"].get("provider"), facts["agent"].get("provider"),
			facts["model_override"].get("provider"))
		# An explicit auto selection masks lower-priority provider evidence.
		item["provider"] = provider_name(next((value for value in candidates
			if isinstance(value, str) and value.strip()), None))
	return item


def runtime_message_count(live_count, stored_count=None):
	# Hermes can leave in-memory history empty on lazy resume.
	counts = [value for value in (live_count, stored_count) if type(value) is int and value >= 0]
	return max(counts) if counts else None


def runtime_stored_state(db, session_id, record):
	"""Stored history is listed in pages, so only a missing record proves a runtime unsaved. Native archives whole compression lineages and admits one by its root's flag, so report the root's flag and identity, not the tip's."""
	if record is None:
		return {"stored": False, "archived": False, "root_id": None}
	root, archived = session_id, record.get("archived")
	if record.get("parent_session_id"):
		lineage = db.compression_lineage(root)
		if lineage and lineage[0] != root:
			root = lineage[0]
			archived = db.session_archived(root)
	return {"stored": True, "archived": bool(archived), "root_id": root}


def require_actor(request, actor, home, capability, *, missing):
	if actor is None:
		raise HTTPException(*missing)
	owner = Path(actor.profile_id)
	if not owner.is_absolute() or owner.resolve() != home:
		raise HTTPException(403, "profile_mismatch")
	native = getattr(request.state, "native_http_principal", None)
	if native is not None and native.get("profile_id") != str(home):
		raise HTTPException(403, "profile_mismatch")
	if capability not in actor.capabilities:
		raise HTTPException(403, "permission_denied")


def standalone_runtime(request, profile, actor):
	# A fresh registry cannot see another process's chats, and legacy session.active_list is not profile-scoped.
	import sys
	from hermes_constants import get_hermes_home

	home = get_hermes_home().resolve()
	# Core checks a native grant's home only in the authority-backed branch.
	require_actor(request, actor, home, "session:read", missing=(503, "session_authority_unavailable"))
	server = sys.modules.get("tui_gateway.server")
	if server is None:
		raise HTTPException(503, "standalone_runtime_unavailable")
	from tui_gateway.ws_legacy_fallback import _own_profile_read
	INTERNAL_LISTING_SOURCES = usage_history.internal_listing_sources()

	facts, parents, turn_starts, compressing, compacting, awaiting = {}, {}, {}, {}, {}, {}

	def profile_home(name):
		resolved = server._profile_home(name)
		# _profile_home uses None for the launch profile, but _own_profile_read requires an explicit path.
		return Path(server._launch_home()) if resolved is None else resolved

	def admitted(sid, session, parent, key):
		return (server._sessions.get(sid) is session and not session.get("_finalized")
			and session.get("agent") is parent
			and str(getattr(parent, "session_id", None) or session.get("session_key") or sid) == key
			and Path(session.get("profile_home") or server._launch_home()).resolve() == home)

	def live_item(sid, session, current):
		with server._sessions_lock:
			parent = session.get("agent")
			key = str(getattr(parent, "session_id", None) or session.get("session_key") or sid)
			if not admitted(sid, session, parent, key):
				raise HTTPException(503, "standalone_snapshot_changed")
			captured = runtime_session_facts(session)
			turn_starts[(sid, key)] = runtime_turn_started_at(session)
			compressing[(sid, key)] = bool(session.get("_manual_compress_active"))
			compacting[(sid, key)] = runtime_compacting(session, parent)
		# The native mapper can read titles from SQLite; do not hold the global registry lock across it.
		item = server._session_live_item(sid, session, current)
		# The predicate refreshes detached processes under its own registry locks.
		awaiting[(sid, key)] = runtime_awaits_processes(session)
		with server._sessions_lock:
			if (not admitted(sid, session, parent, key) or item["session_key"] != key
				or runtime_session_facts(session) != captured):
				raise HTTPException(503, "standalone_snapshot_changed")
		facts[(item["id"], key)] = captured
		parents[(item["id"], key)] = (session, parent)
		return item

	scoped_server = SimpleNamespace(_profile_home=profile_home, _launch_home=server._launch_home,
		_sessions_lock=server._sessions_lock, _sessions=server._sessions, _session_live_item=live_item)
	# One chat closing or switching model mid-read would otherwise hide the status of every session until the next poll.
	for retry in (True, True, False):
		try:
			snapshot = _own_profile_read(scoped_server, {"jsonrpc": "2.0", "id": "hermes-t3sidebar-runtime",
				"method": "session.active_list", "params": {"profile": profile}}, str(home))
			break
		except HTTPException as exc:
			if not retry or exc.detail != "standalone_snapshot_changed":
				raise
	if "error" in snapshot:
		raise HTTPException(503, "standalone_profile_unavailable")
	rows = snapshot["result"]["sessions"]
	forget_compressions(home, {row["id"] for row in rows})
	if not rows:
		return {"sessions": []}
	db = open_session_db(profile)
	try:
		if Path(db.db_path).resolve().parent != home:
			raise HTTPException(403, "profile_mismatch")
		stored = stored_rows(db, {row["session_key"] for row in rows})
		projects = card_projects(db.db_path)
		owners = project_owners(projects)
		visible = []
		for row in rows:
			if runtime_retired(db, row):
				continue
			identity = (row["id"], row["session_key"])
			captured = facts[identity]
			record = stored.get(row["session_key"])
			# Unsent drafts have no stored source; their provenance comes from the admitted native snapshot.
			source = record.get("source") if record is not None else captured.get("source")
			if not isinstance(source, str) or not source.strip():
				raise HTTPException(503, "standalone_session_source_unavailable")
			if source.strip().lower() in {*INTERNAL_LISTING_SOURCES, "cron", "subagent"} or subagent_run(record):
				continue
			item = {k: row[k] for k in ("id", "session_key", "status", "current", "last_active", "started_at", "model", "title")}
			item["message_count"] = runtime_message_count(
				row.get("message_count") if captured["history_known"] else None,
				record.get("message_count") if record else None)
			item.update(runtime_stored_state(db, row["session_key"], record))
			metadata = runtime_display_metadata(server, captured, projects, owners)
			compaction_started_at = runtime_compression_started_at(
				home, row["id"], parents[identity][0], compressing.get(identity, False))
			item["turn_started_at"] = turn_starts.get(identity) or compaction_started_at
			item["awaiting_processes"] = awaiting.get(identity)
			item["compacting"] = compacting.get(identity, False)
			subagents = standalone_subagents(server, row, parents[identity], db, home)
			item["running_subagents"] = running_subagent_count(subagents)
			session, parent = parents[identity]
			retry = runtime_retry(parent, row["status"] != "idle", running_children(subagents), item["awaiting_processes"])
			with server._sessions_lock:
				current = admitted(row["id"], session, parent, row["session_key"])
				valid = current and runtime_session_facts(session) == captured
			# A replaced agent must not lend its retry wait to this row.
			item.update(retry if current else dict.fromkeys(retry))
			item.update(metadata if valid else {"cwd": None, "project": None, "provider": None})
			# Native legacy previews can include unsent prompts.
			visible.append({**item, "preview": "", "source": source.strip().lower()})
		return {"sessions": visible}
	finally:
		db.close()


def authority_runtime_rows(db_path, rows):
	INTERNAL_LISTING_SOURCES = usage_history.internal_listing_sources()

	with_db = native_store.NativeStore(db_path)
	try:
		rows = [row for row in rows if row.get("source") not in {*INTERNAL_LISTING_SOURCES, "cron", "subagent"}
			and not runtime_retired(with_db, row)]
		stored = stored_rows(with_db, {row.get("session_key") or row["id"] for row in rows})
		rows = [row for row in rows if not subagent_run(stored.get(row.get("session_key") or row["id"]))]
		projects = card_projects(db_path) if rows else []
		owners = project_owners(projects)
		result = []
		for row in rows:
			key = row.get("session_key") or row["id"]
			record = stored.get(key)
			item = {k: row[k] for k in RUNTIME_FIELDS if k in row}
			item.update(runtime_stored_state(with_db, key, record))
			record = record or {}
			item.update(cwd=None, project=None, provider=card_provider(record.get("model_config")), preview="")
			if "cwd" in record:
				item["cwd"] = record["cwd"]
				item["project"] = card_project(record["cwd"], projects, owners)
				item["project"].setdefault("is_home", False)
			item["message_count"] = runtime_message_count(row.get("message_count"), record.get("message_count"))
			result.append(item)
		return result
	finally:
		with_db.close()


RUNTIME_FIELDS = frozenset({"id", "session_key", "status", "current", "last_active", "started_at", "message_count", "model", "title", "source"})


def authority_activity(authority, ref, owed, db_path):
	"""Call only after an admitted native subagent read; that read rejects stale routes and managed workers in other interpreters."""
	from gateway.session_ancillary import _require_current_route, locked_projection, physical_target

	live = authority.sessions[ref.session_id]
	read_then_lock = getattr(live.event_stream, "read_then_lock", None)

	def owners(target):
		if authority.sessions.get(ref.session_id) is not live:
			return None
		if read_then_lock is not None:
			_require_current_route(authority, ref, target=target)
		agent = authority.agent(ref)
		if agent is not None and getattr(agent, "session_id", None) != target:
			return None
		return {live.route, target}, {*getattr(agent, "_process_owner_task_ids", ()), target} - {None, ""}, target, agent

	# LOCAL resolves its current target from SQLite. The event lock also serves the gateway loop, so only project in-memory facts under it.
	if read_then_lock is not None:
		found = read_then_lock(lambda: physical_target(authority, ref), owners)
	else:
		# Older streams lack the durable watermark and their route check would read the receipt again under lock.
		target = physical_target(authority, ref)
		found = locked_projection(authority, live, ref, lambda: owners(target))
	if found is None:
		return None, None, None
	keys, ids, target, agent = found
	compacting = agent is not None and runtime_compacting({}, agent)
	if owed is None:
		return None, compacting, agent
	def owns():
		return any(key in keys and owner in ids for key, owner in owed)

	# Processes retain their spawning ID after rotating compaction; only query lineage for an owed process that misses the cheap match.
	if owed and not owns():
		with native_store.NativeStore(db_path) as db:
			lineage = set(db.compression_lineage(target))
		keys, ids = keys | lineage, ids | lineage
	return owns(), compacting, agent


async def native_runtime(request, profile):
	# A hosted plugin receives admission, not the parent actor or its live session state.
	if getattr(request.state, "hosted_http_authenticated", False) is True:
		raise HTTPException(503, "session_authority_unavailable")
	from hermes_cli.web_server_sessions import _session_mutation_context
	from gateway.session_active_list import active_list
	from gateway.session_contract import SessionRef

	authority, actor = _session_mutation_context(request, profile)
	if authority is None:
		# to_thread preserves the profile context while keeping native mapper and lineage I/O off the event loop.
		return await asyncio.to_thread(standalone_runtime, request, profile, actor)
	from hermes_constants import get_hermes_home

	home = get_hermes_home().resolve()
	db_path = authority_store_path(authority)
	if authority.profile_id != str(home) or db_path is None or db_path.parent != home:
		raise HTTPException(403, "profile_mismatch")
	require_actor(request, actor, home, "session:read", missing=(403, "profile_mismatch"))
	# Copy the actor without depending on its concrete class name, which varies across Hermes versions.
	reader = dataclasses.replace(actor, capabilities=frozenset({"session:read"}))
	connection = SimpleNamespace(authority=authority, actor=reader)
	value = await active_list(connection, None, {})
	value["sessions"] = await asyncio.to_thread(authority_runtime_rows, db_path, value["sessions"])
	try:
		# The gateway's watcher set belongs to the event loop.
		owed = gateway_processes.owed_processes(authority.runner)
	except Exception as exc:
		owed = None
		log.debug("Gateway process watchers unavailable (%s)", type(exc).__name__)
	# Worker reads outlive cancellation; parallel rows would need cancellation-safe draining and tie up more executor threads per request.
	for row in value["sessions"]:
		row["running_subagents"] = row["awaiting_processes"] = row["compacting"] = None
		row.update(retrying_main=None, retrying_subagents=None, retry_paused=None)
		# Authority rows omit the turn start; Desktop uses the hook-recorded time.
		row["turn_started_at"] = None
		try:
			from gateway.session_ancillary import read

			ref = SessionRef(reader.profile_id, row["id"])
			projection = await read(connection, ref, {"session_id": row["id"], "profile": profile}, kind="subagents")
			row["running_subagents"] = running_subagent_count(projection.get("subagents"))
			row["awaiting_processes"], row["compacting"], parent = await asyncio.to_thread(authority_activity, authority, ref, owed, db_path)
			row.update(runtime_retry(parent, row.get("status") != "idle", running_children(projection.get("subagents"), registered_agent), row["awaiting_processes"]))
		except Exception as exc:
			log.debug("Runtime projection unavailable (%s)", type(exc).__name__)
	return value


LIST_FIELDS = frozenset({"id", "source", "archived", "resolved_id", "title", "preview", "cwd", "git_branch", "git_repo_root",
	"last_active", "started_at", "updated_at", "message_count", "unread", "_lineage_root_id", "_lineage_ids"})


def card_projects(store_path):
	if store_path is None:
		return []
	path = Path(store_path).resolve().parent / "projects.db"
	if not path.is_file():
		return []
	try:
		from hermes_cli.projects_db import list_projects
	except ImportError:
		return []
	try:
		connection = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
		try:
			connection.row_factory = sqlite3.Row
			return list_projects(connection, include_archived=False)
		finally:
			connection.close()
	except sqlite3.Error:
		# Sidebar reads must not migrate a legacy project catalog.
		return []


def project_owners(projects):
	# Cache native longest-folder precedence once per request; stable ties match project_for_path.
	return sorted(((folder.path, project) for project in projects for folder in project.folders), key=lambda owner: -len(owner[0]))


def card_project(cwd, projects, owners=None):
	if not isinstance(cwd, str) or not cwd.strip():
		return {"id": "__no_project__", "name": "Home", "icon": None, "color": None, "cwd": None, "is_home": True}
	try:
		from hermes_cli.projects_db import _normalize_path
	except ImportError:
		target = cwd.strip()
		return {"id": target, "name": Path(target).name or target, "icon": None, "color": None, "cwd": target}
	target = _normalize_path(cwd)
	for folder, project in (project_owners(projects) if owners is None else owners):
		if target == folder or any(target.startswith(folder.rstrip("/\\") + separator) for separator in (os.sep, "/")):
			return {"id": project.id, "name": project.name, "icon": project.icon, "color": project.color, "cwd": folder}
	return {"id": target, "name": Path(target).name or target, "icon": None, "color": None, "cwd": target}


def provider_name(value):
	if not isinstance(value, str):
		return None
	value = value.strip().lower()
	return value if value and value not in {"auto", "unknown", "default", "none"} else None


def card_provider(config):
	if isinstance(config, str):
		try:
			config = json.loads(config)
		except (ValueError, RecursionError):
			return None
	if not isinstance(config, dict):
		return None
	provider = config.get("provider")
	if provider_name(provider):
		return provider_name(provider)
	runtime = config.get("gateway_runtime")
	provider = runtime.get("provider") if isinstance(runtime, dict) else None
	return provider_name(provider)


def card_billing_providers(db, session_ids):
	result = {}
	try:
		# An empty task denotes main-loop usage; json_each avoids SQLite's bind-variable limit here and in the subtree queries.
		rows = db.connection.execute("SELECT DISTINCT session_id, billing_provider FROM session_model_usage WHERE task = '' AND session_id IN (SELECT value FROM json_each(?))",
			(json.dumps(sorted(session_ids)),))
		for sid, value in rows:
			if provider := provider_name(value):
				result.setdefault(sid, set()).add(provider)
	except sqlite3.Error:
		# Older Hermes stores may lack task-attributed usage.
		return {}
	return result


def card_subagent_usage(db, seed_ids):
	"""Walk marked child edges in one indexed batch rather than searching model configuration for each card."""
	if not seed_ids:
		return {}
	result = {}
	try:
		rows = db.connection.execute("""
			WITH RECURSIVE tree(seed, id) AS (
				SELECT value, value FROM json_each(?)
				UNION
				SELECT tree.seed, child.id FROM tree
				JOIN sessions child ON child.parent_session_id = tree.id
				WHERE CASE WHEN json_valid(child.model_config) THEN json_extract(child.model_config, '$._delegate_from') END IS NOT NULL
			)
			SELECT tree.seed, s.id, s.input_tokens, s.output_tokens FROM tree JOIN sessions s ON s.id = tree.id WHERE tree.id != tree.seed
		""", (json.dumps(sorted(seed_ids)),))
		for seed, sid, inp, out in rows:
			result.setdefault(seed, {})[sid] = (inp, out)
	except sqlite3.Error:
		return {}
	return result


def card_rows(db, rows):
	rows = list(rows)
	segment_ids = {sid for row in rows if row.get("_lineage_ids")
		for sid in [row["id"], *row["_lineage_ids"]]}
	# Drop hydrated prompts and tool snapshots before reading the next segment.
	segment_fields = ("source", "model", "model_config", "billing_provider", "input_tokens", "output_tokens")
	segments = stored_rows(db, segment_ids, fields=segment_fields) if segment_ids else {}
	subagents = card_subagent_usage(db, {row["id"] for row in rows} | segment_ids)
	tips = [segments.get(row["id"], {}) if row.get("_lineage_ids") else row for row in rows]
	providers = [card_provider(tip.get("model_config")) for tip in tips]
	billing_ids = {sid for row, provider in zip(rows, providers) if provider is None
		for sid in [row["id"], *(row.get("_lineage_ids") or [])]}
	billing = card_billing_providers(db, billing_ids) if billing_ids else {}
	projects = card_projects(getattr(db, "db_path", None)) if rows else []
	owners = project_owners(projects)
	projects_by_cwd = {}
	result = []
	for row, tip, provider in zip(rows, tips, providers):
		chain = list(dict.fromkeys([row["id"], *(row.get("_lineage_ids") or [])]))
		chain_ids = set(chain)
		compressed = bool(row.get("_lineage_ids"))
		usage = [segments.get(sid, {}) for sid in chain] if compressed else [row]
		children = {sid: counts for seed in chain for sid, counts in subagents.get(seed, {}).items() if sid not in chain_ids}
		if provider is None:
			candidates = set().union(*(billing.get(sid, set()) for sid in chain))
			evidence = {name for segment in usage for name in (card_provider(segment.get("model_config")), provider_name(segment.get("billing_provider"))) if name}
			if len(candidates) == 1 and evidence <= candidates:
				provider = next(iter(candidates))
		counts = {}
		for index, key in enumerate(("input_tokens", "output_tokens")):
			values = [segment.get(key) for segment in usage] + [child[index] for child in children.values()]
			counts[key] = sum(values) if all(type(value) is int and value >= 0 for value in values) else None
		item = {k: row[k] for k in LIST_FIELDS if k in row}
		item["archived"] = bool(row.get("archived", False))
		cwd = row.get("cwd")
		if not isinstance(cwd, str):
			cwd = None
		if cwd not in projects_by_cwd:
			projects_by_cwd[cwd] = card_project(cwd, projects, owners)
		item.update(project=projects_by_cwd[cwd].copy(), provider=provider,
			model=tip.get("model"), source=tip.get("source", row.get("source")), **counts)
		item["total_tokens"] = counts["input_tokens"] + counts["output_tokens"] if all(value is not None for value in counts.values()) else None
		result.append(item)
	return result


def row_aliases(row):
	return (row["id"], row.get("_lineage_root_id"), *(row.get("_lineage_ids") or []))


def native_listing(db, offset, limit, organized_ids, archived_only, excluded, trust_exhaustion):
	page = db.list_sessions_rich(limit=limit, offset=offset, include_archived=False, archived_only=archived_only, include_hidden=False, exclude_sources=excluded)
	rows = {row.get("_lineage_root_id") or row["id"]: row for row in page}
	# Organization can be saved under any native compression or reset alias, not just the listing's root.
	covered = {sid for row in page for sid in row_aliases(row) if sid}
	relied = False
	if offset == 0 and not archived_only:
		pending = set(organized_ids) - covered
		# A short native page proves exhaustion because visibility and reset filters precede LIMIT and compression projection preserves row count.
		lookahead_matches, exhausted = {}, trust_exhaustion and len(page) < limit
		# One bounded native lookahead avoids a rich search per archived or deleted ID without approximating native visibility.
		if len(page) == limit and len(pending) >= 32:
			lookahead = db.list_sessions_rich(limit=500, offset=limit, include_archived=False, include_hidden=False, exclude_sources=excluded)
			lookahead_matches = {sid: row for row in lookahead for sid in row_aliases(row) if sid in pending}
			exhausted = trust_exhaustion and len(lookahead) < 500
		for sid in organized_ids:
			if sid in covered:
				continue
			if sid in lookahead_matches:
				matches = [lookahead_matches[sid]]
			elif exhausted:
				relied = True
				continue
			else:
				matches = exact_rows(db, sid, excluded)
			for row in matches:
				rows[row.get("_lineage_root_id") or row["id"]] = row
				covered.update(value for value in row_aliases(row) if value)
	return page, rows, relied


def exact_rows(db, sid, excluded, include_archived=False):
	"""Native rows listing `sid` among their aliases; native id_query is a substring match that can return pages of collisions before the exact alias."""
	offset = 0
	while True:
		page = db.list_sessions_rich(limit=500, offset=offset, id_query=sid, include_archived=include_archived, include_hidden=False, exclude_sources=excluded)
		matches = [row for row in page if sid in row_aliases(row)]
		if matches or len(page) < 500:
			return matches
		offset += 500


# Exact lookups page through substring collisions, so bound one request.
CARD_IDS_MAX = 50


def native_cards(profile, session_ids):
	"""Cards for open sessions whose stored history lies beyond the sidebar's loaded pages, archived ones included."""
	excluded = [*usage_history.internal_listing_sources(), "cron"]
	db = open_session_db(profile)
	try:
		rows, covered = {}, set()
		for sid in dict.fromkeys(session_ids):
			if sid in covered:
				continue
			for row in exact_rows(db, sid, excluded, include_archived=True):
				rows[row.get("_lineage_root_id") or row["id"]] = row
				covered.update(value for value in row_aliases(row) if value)
		return {"sessions": card_rows(db, rows.values())}
	finally:
		db.close()


def native_sessions(profile, offset, limit, organized_ids, archived_only=False):
	excluded = [*usage_history.internal_listing_sources(), "cron"]

	db = open_session_db(profile)
	try:
		# Short-page exhaustion is safe only within one store generation; a concurrent archive or reset can shift results across page boundaries.
		for trust_exhaustion in (True, False):
			with db.read_snapshot() as check:
				page, rows, relied = native_listing(db, offset, limit, organized_ids, archived_only, excluded, trust_exhaustion)
				if relied and not check():
					continue
				return {"sessions": card_rows(db, rows.values()),
					"offset": offset, "limit": limit, "has_more": len(page) == limit}
	finally:
		db.close()


def native_archives(profile, offset, limit):
	return native_sessions(profile, offset, limit, (), archived_only=True)


def native_scheduled(profile):
	"""Every Inbox result, plus the latest run of each active job. Most runs report nothing, so listing them all would bury the results."""
	from cron.jobs import list_jobs
	from gateway.session_inbox import CONTINUED, LIST_MAX

	db = open_session_db(profile)
	try:
		# `inbox.list` counts unread results over the same window, so each one it counts has a card here.
		ids, names, running = db.inbox_results(LIST_MAX), {}, set()
		for job in list_jobs():
			run = db.latest_cron_run(job["id"])
			if run is None:
				continue
			sid, execution = run
			ids.append(sid)
			names[sid] = job["name"]
			live = job.get("live_execution")
			if live and live["id"] == execution:
				running.add(sid)
		rows = []
		for sid in dict.fromkeys(ids):
			row = db.session_summary(sid)
			if row is None or row["archived"]:
				continue
			# Hermes titles a run only once it ends.
			row["title"] = row["title"] or names.get(sid)
			config = json.loads(row["model_config"] or "{}")
			if config.get(CONTINUED):
				# As in Hermes's Inbox, the user's own turns in a continued result do not make it unread again.
				row["unread"] = row["last_read_at"] == 0
			chain = db.compression_lineage(sid)
			if len(chain) > 1:
				row.update(_lineage_root_id=chain[0], _lineage_ids=chain)
			rows.append(row)
		return {"sessions": [{**card, "running": card["id"] in running} for card in card_rows(db, rows)]}
	finally:
		db.close()


VOCABULARIES = message_search.Vocabularies()


def native_message_search(profile, query):
	db = open_session_db(profile)
	try:
		vocabulary, typos = VOCABULARIES.get(db.db_path)
		lineage = db.store.lineage
		chains = {}

		# Hits in a compacted segment open the conversation's live end; the root dedupes the segments of one conversation. One walk serves every segment of a chain, since a common word hits many of them.
		def compression_chain(session_id):
			if session_id not in chains:
				chain = lineage.lineage(session_id) or (session_id,)
				ends = (chain, lineage.tip(session_id))
				chains.update({segment: ends for segment in chain if segment not in chains})
				chains[session_id] = ends
			return chains[session_id]

		# While the first vocabulary builds, typos go unmatched and the column asks again.
		result = message_search.search(db.connection, compression_chain, query, vocabulary=vocabulary)
		# Search already resolved each tip and its chain, so a single card projection needs no rich listing pages.
		items = result["results"]
		for item, card in zip(items, card_rows(db, items)):
			item.update(card)
		return {**result, "typos": typos}
	finally:
		db.close()


def native_archive(profile, session_id):
	db = open_session_db(profile)
	try:
		archived = db.session_archived(session_id)
		if archived is None:
			raise HTTPException(404, "session_not_found")
		return {"id": session_id, "archived": bool(archived)}
	finally:
		db.close()


def native_workspace(profile, session_id):
	db = open_session_db(profile)
	try:
		row = db.get_session(session_id)
		if row is None:
			raise HTTPException(404, "session_not_found")
		return {"id": session_id, **{key: row.get(key) for key in ("cwd", "git_branch", "git_repo_root")},
			"project": card_project(row.get("cwd"), card_projects(getattr(db, "db_path", None)))}
	finally:
		db.close()


# Legacy compaction summaries may have only a native header, not the _compressed_summary flag.
COMPACTION_SUMMARY_SQL = "(_compressed_summary = 1 OR substr(content, 1, 19) = '[CONTEXT COMPACTION' OR substr(content, 1, 15) = '[PRIOR CONTEXT ')"
# Reaped end timestamps record orphan cleanup, not when the subagent stopped.
REAPED_END_REASONS = ("startup_orphan_reap", "ws_orphan_reap")


def tokens_sum(rows):
	values = [value for row in rows for value in (row["input_tokens"], row["output_tokens"])]
	return sum(values) if all(type(value) is int and value >= 0 for value in values) else None


def session_stats(db, session_id):
	connection = db.connection
	if not db.session_exists(session_id):
		raise HTTPException(404, "session_not_found")
	chain = list(dict.fromkeys(db.compression_lineage(session_id) or [session_id]))
	cursor = connection.cursor()
	cursor.row_factory = sqlite3.Row
	read = lambda sql, *params: cursor.execute(sql, params).fetchall()
	marks = json.dumps(chain)
	main = read("SELECT input_tokens, output_tokens FROM sessions WHERE id IN (SELECT value FROM json_each(?))", marks)
	# Keep this traversal in sync with card_subagent_usage so the card and stats agree.
	subagents = read("""
		WITH RECURSIVE tree(id) AS (
			SELECT value FROM json_each(?)
			UNION
			SELECT child.id FROM tree
			JOIN sessions child ON child.parent_session_id = tree.id
			WHERE CASE WHEN json_valid(child.model_config) THEN json_extract(child.model_config, '$._delegate_from') END IS NOT NULL
		)
		SELECT s.id, s.parent_session_id, s.started_at, s.ended_at, s.end_reason, s.input_tokens, s.output_tokens,
			coalesce(parent.end_reason = 'compression' AND json_extract(s.model_config, '$._delegate_from') IS NOT s.parent_session_id, 0) AS continuation,
			(SELECT max(timestamp) FROM messages WHERE session_id = s.id) AS last_message
		FROM tree JOIN sessions s ON s.id = tree.id LEFT JOIN sessions parent ON parent.id = s.parent_session_id
		WHERE tree.id NOT IN (SELECT value FROM json_each(?))
	""", marks, marks)
	# Hermes copies _delegate_from on compaction, so it still points to the original spawner rather than the continuation's parent.
	rows = {row["id"]: row for row in subagents}
	spans = {}
	for row in subagents:
		run = row
		while run["continuation"] and run["parent_session_id"] in rows:
			run = rows[run["parent_session_id"]]
		end = row["ended_at"] if row["ended_at"] is not None and row["end_reason"] not in REAPED_END_REASONS else row["last_message"]
		start, stop = spans.get(run["id"], (run["started_at"], run["started_at"]))
		spans[run["id"]] = (start, max(stop, end or start))
	# Treat spans as half-open: a finish and start at the same instant do not overlap.
	running = simultaneous = 0
	for _, step in sorted([(start, 1) for start, _ in spans.values()] + [(stop, -1) for _, stop in spans.values()]):
		running += step
		simultaneous = max(simultaneous, running)
	tree = json.dumps(chain + list(rows))
	hermes = read("SELECT sum(input_tokens + output_tokens) AS total FROM session_model_usage WHERE task != '' AND session_id IN (SELECT value FROM json_each(?))", tree)[0]["total"]
	# Hermes stores synthetic notices in user-role rows; role alone does not identify a human message.
	human = f"role = 'user' AND (display_kind IS NULL OR display_kind IN ('steer', 'skill_invocation')) AND NOT {COMPACTION_SUMMARY_SQL}"
	# A single segment can stream in index order; across compactions row IDs break timestamp ties only.
	scope, param = ("session_id = ?", chain[0]) if len(chain) == 1 else ("session_id IN (SELECT value FROM json_each(?))", marks)
	transcript = connection.execute(f"""
		SELECT timestamp, CASE WHEN {human} THEN 1 END, role = 'assistant', role = 'tool',
			CASE WHEN {COMPACTION_SUMMARY_SQL} THEN session_id || ':' || CAST(timestamp AS INTEGER) END
		FROM messages WHERE {scope} ORDER BY timestamp, id
	""", (param,))
	messages = model_calls = tool_calls = 0
	summaries = set()
	working = 0.0
	start = last = None
	for timestamp, is_human, is_assistant, is_tool, summary in transcript:
		if summary is not None:
			summaries.add(summary)
		if is_human:
			messages += 1
			if start is not None:
				working += last - start
			start = timestamp
		elif is_assistant:
			model_calls += 1
		elif is_tool:
			tool_calls += 1
		last = timestamp
	if start is not None:
		working += last - start
	return {"tokens": {"main": tokens_sum(main), "subagents": tokens_sum(subagents), "hermes": hermes or 0},
		"subagents": {"count": len(spans), "simultaneous": simultaneous},
		"working_seconds": round(working), "messages": messages, "model_calls": model_calls, "tool_calls": tool_calls,
		# Legacy rotating compactions can leave a segment boundary without a summary row.
		"compressions": max(len(summaries), len(chain) - 1)}


def native_session_stats(profile, session_id):
	db = open_session_db(profile)
	try:
		return {"id": session_id, **session_stats(db, session_id)}
	finally:
		db.close()


def native_control_guard(request, profile, unavailable):
	# The presence of hosted_http_authenticated, even False, means core did not pass through the actor.
	if getattr(request.state, "hosted_http_authenticated", None) is not None:
		raise HTTPException(503, unavailable)
	from hermes_constants import get_hermes_home
	from hermes_cli.web_server_sessions import _session_mutation_context

	home = get_hermes_home().resolve()
	authority, actor = _session_mutation_context(request, profile)
	require_actor(request, actor, home, "session:control", missing=(503, unavailable))
	if authority is not None:
		db_path = authority_store_path(authority)
		if authority.profile_id != str(home) or db_path is None or db_path.parent != home:
			raise HTTPException(403, "profile_mismatch")
	return authority


def native_title(profile, session_id):

	db = open_session_db(profile)
	try:
		return db.session_title(session_id)
	finally:
		db.close()


def native_delete_snapshot(profile, session_id):

	return native_delete_snapshots(profile, [session_id])[0]


def native_delete_snapshots(profile, session_ids):

	db = open_session_db(profile)
	try:
		snapshots = []
		for session_id in session_ids:
			row = db.get_session(session_id)
			snapshots.append({"session_id": session_id, "exists": row is not None,
				"runtime_revision": row["runtime_revision"] if row else 0,
				"runtime_generation": row["runtime_generation"] if row else None})
		return snapshots
	finally:
		db.close()


async def native_delete(request, profile, session_id, body):
	"""A direct store delete would bypass core's authorization, lease guards, cleanup and idempotency receipts."""
	native_control_guard(request, profile, "native_delete_context_unavailable")
	from hermes_cli.web_routers.sessions import delete_session_endpoint

	result = await delete_session_endpoint(session_id=session_id, request=request, profile=profile,
		request_id=body.request_id, expected_revision=body.expected_revision,
		expected_generation=body.expected_generation)
	# A listing can omit surviving sessions; only verified absence permits cleanup of plugin metadata.
	absent = isinstance(result, dict) and result.get("already_absent") is True
	if not isinstance(result, dict) or result.get("ok") is not True:
		raise HTTPException(503, "native_delete_receipt_invalid")
	if absent:
		deleted_ids = [session_id]
	else:
		deleted_ids = result.get("deleted_ids")
		if (result.get("session_id") != session_id or result.get("operation") != "delete"
			or type(result.get("revision")) is not int or result["revision"] != body.expected_revision + 1
			or type(result.get("execution_generation")) is not int
			or result["execution_generation"] != body.expected_generation
			or not isinstance(deleted_ids, list) or session_id not in deleted_ids
			or not all(is_session_id(sid) for sid in deleted_ids)
			or len(set(deleted_ids)) != len(deleted_ids)):
			raise HTTPException(503, "native_delete_receipt_invalid")
	snapshots = await asyncio.to_thread(native_delete_snapshots, profile, deleted_ids)
	if ([snapshot["session_id"] for snapshot in snapshots] != deleted_ids
		or any(snapshot["exists"] is not False for snapshot in snapshots)):
		raise HTTPException(503, "native_delete_verification_failed")
	value = {"ok": True, "profile": profile, "session_id": session_id,
		"request_id": body.request_id, "operation": "delete", "deleted_ids": deleted_ids,
		"already_absent": absent, "verified_absent": True}
	if not absent:
		value.update(revision=result["revision"], execution_generation=result["execution_generation"])
	return value


def native_drafts(profile, drafts):
	if not any(draft["text"] is not None and draft["cwd"] for draft in drafts):
		return [{**draft, "project": None} for draft in drafts]
	try:
		projects = card_projects(session_db_path())
	except Exception:
		projects = []
	owners = project_owners(projects)
	return [{**draft, "project": card_project(draft["cwd"], projects, owners) if draft["text"] is not None and draft["cwd"] else None} for draft in drafts]


async def native_sidebar_edit(request, profile, session_id, kind, **fields):
	"""Desktop's title/archive RPCs require a revision learned by opening the session; HTTP accepts the stored revision. Unlike delete, a value-setting edit can retry with a fresh request against the current revision."""
	native_control_guard(request, profile, f"native_{kind}_context_unavailable")
	from hermes_cli.web_models import SessionRename
	from hermes_cli.web_routers.sessions import rename_session_endpoint

	snapshot = await asyncio.to_thread(native_delete_snapshot, profile, session_id)
	if snapshot["session_id"] != session_id or snapshot["exists"] is not True:
		raise HTTPException(404, "session_not_found")
	return await rename_session_endpoint(session_id=session_id, request=request, body=SessionRename(
		**fields, request_id=f"t3sidebar-{kind}-{uuid.uuid4().hex}", profile=profile,
		expected_revision=snapshot["runtime_revision"], expected_generation=snapshot["runtime_generation"]))


async def native_set_archived(request, profile, session_id, body):
	# Match Desktop: archive releases the native keep flag.
	fields = {"archived": True, "pinned": False} if body.archived else {"archived": False}
	result = await native_sidebar_edit(request, profile, session_id, "archive", **fields)
	if not isinstance(result, dict) or result.get("ok") is not True or result.get("session_id") != session_id:
		raise HTTPException(503, "native_archive_receipt_invalid")
	archive = await asyncio.to_thread(native_archive, profile, session_id)
	if archive["archived"] is not body.archived:
		raise HTTPException(503, "native_archive_verification_failed")
	return {"ok": True, "profile": profile, "session_id": session_id, "archived": body.archived}


async def native_rename(request, profile, session_id, body):
	result = await native_sidebar_edit(request, profile, session_id, "rename", title=body.title)
	if not isinstance(result, dict) or result.get("ok") is not True or not isinstance(result.get("title"), str) or not result["title"]:
		raise HTTPException(503, "native_rename_receipt_invalid")
	# Core normalizes title whitespace, so the receipt, not the input, is the expected stored value.
	title = await asyncio.to_thread(native_title, profile, session_id)
	if title != result["title"]:
		raise HTTPException(503, "native_rename_verification_failed")
	return {"ok": True, "profile": profile, "session_id": session_id, "title": title}


async def no_store(response: Response):
	"""FastAPI merges dependency headers only when it builds the response itself."""
	response.headers["Cache-Control"] = "no-store"


def tagged_response(rendered, profile, previous):
	# The SDK has no conditional headers. Compare the whole rendered object, without keeping any server-side snapshots.
	tag = hashlib.sha256(rendered).hexdigest()
	if previous == tag:
		return JSONResponse({"profile": profile, "unchanged": tag}, headers={"Cache-Control": "no-store"})
	# The rendered object is never empty. Append the hex digest before its closing brace without encoding it again.
	body = b"".join((memoryview(rendered)[:-1], b',"page_tag":"', tag.encode("ascii"), b'"}'))
	return Response(body, media_type="application/json", headers={"Cache-Control": "no-store"})


def listing_response(value, profile, previous=None):
	# card_rows already projects plain JSON. Render in the reader's worker instead of copying the whole page on the event loop.
	payload = {**value, "profile": profile}
	try:
		response = JSONResponse(payload)
	except (TypeError, ValueError, RecursionError):
		# Leave non-JSON values and serialization errors to the original FastAPI path.
		return payload
	# FastAPI filters _sa* keys at any depth. A match in a string value only costs a fallback.
	if b'"_sa' in response.body:
		return payload
	if previous is not None:
		# The page is fully authorized and includes order, enrichment, pagination and profile.
		return tagged_response(response.body, profile, previous)
	response.headers["Cache-Control"] = "no-store"
	return response


class unavailable:
	def __init__(self, code):
		self.code = code

	def __enter__(self):
		return self

	def __exit__(self, kind, error, traceback):
		if kind is not None and issubclass(kind, Exception) and not issubclass(kind, HTTPException):
			raise HTTPException(503, self.code) from error
		return False


def create_router(path: Path | None = None, clock: Callable[[], float] = time.time, *, runtime_reader=None, sessions_reader=None, archives_reader=None, cards_reader=None, scheduled_reader=None, archive_reader=None, profile_reader=None, history_db_path=None, limits_path=None, limits_sampler=None, limits_redeemer=None, anthropic_redeemer=None, auth_refresher=None) -> APIRouter:
	"""A test database does not sandbox provider calls; inject redeemers when exercising resets in tests."""
	api = APIRouter(dependencies=[Depends(no_store)])
	# Tests inspect this without starting a credential-bearing sampler.
	api.t3sidebar_limits_sampler = limits_sampler

	def store():
		return HermesT3SidebarStore(path if path is not None else default_state_path(), clock)

	def drafts():
		return session_drafts.DraftStore(path if path is not None else default_state_path(), clock)

	def sampler():
		if limits_sampler is None:
			return None
		try:
			return limits_sampler()
		except Exception as exc:
			log.debug("Limits sampler unavailable (%s)", type(exc).__name__)
			return None

	def listing_profile(request, allowed=()):
		if set(request.query_params) - {"profile", *allowed}:
			raise HTTPException(422, "Only current-profile listing parameters are accepted")
		# Desktop injects profile at the transport layer even when the plugin does not request it.
		profile = (profile_reader or served_profile)()
		if any(value != profile for value in request.query_params.getlist("profile")):
			raise HTTPException(422, "Only current-profile listing parameters are accepted")
		return profile

	def listing_head(request, offset):
		profile = listing_profile(request, ("offset", "limit", "poll", "if_page"))
		polls, tags = request.query_params.getlist("poll"), request.query_params.getlist("if_page")
		if not polls and not tags:
			return profile, None
		if offset or len(polls) != 1 or not re.fullmatch(r"[a-zA-Z0-9-]{1,64}", polls[0]):
			raise HTTPException(422, "Invalid listing poll")
		if len(tags) > 1 or tags and not re.fullmatch(r"[0-9a-f]{64}", tags[0]):
			raise HTTPException(422, "Invalid listing tag")
		return profile, tags[0] if tags else ""

	@api.get("/environment")
	def get_environment(request: Request):
		return {"profile": listing_profile(request), "home": str(Path.home())}

	@api.get("/runtime")
	async def get_runtime(request: Request):
		with unavailable("native_runtime_unavailable"):
			profile = listing_profile(request)
			# Routine Desktop polls start sampling even if the Limits page is never opened.
			sampler()
			value = await (runtime_reader or native_runtime)(request, profile)
			return {**value, "profile": profile}

	@api.get("/sessions")
	def get_sessions(request: Request, offset: int = Query(0, ge=0), limit: int = Query(500, ge=1, le=500)):
		with unavailable("native_session_listing_unavailable"):
			profile, previous = listing_head(request, offset)
			if offset == 0:
				ids = store().organized_ids()
			else:
				ids = ()
			value = (sessions_reader or native_sessions)(profile, offset, limit, ids)
			return listing_response(value, profile, previous)

	@api.get("/archives")
	def get_archives(request: Request, offset: int = Query(0, ge=0), limit: int = Query(500, ge=1, le=500)):
		with unavailable("native_archive_listing_unavailable"):
			profile, previous = listing_head(request, offset)
			value = (archives_reader or native_archives)(profile, offset, limit)
			return listing_response(value, profile, previous)

	@api.get("/cards")
	def get_cards(request: Request, id: list[str] = Query(..., min_length=1, max_length=CARD_IDS_MAX)):
		with unavailable("native_card_listing_unavailable"):
			profile = listing_profile(request, ("id",))
			if not all(re.fullmatch(SESSION_ID_PATTERN, sid) for sid in id):
				raise HTTPException(422, "invalid_session_id")
			value = (cards_reader or native_cards)(profile, id)
			return listing_response(value, profile)

	@api.get("/scheduled")
	def get_scheduled(request: Request):
		with unavailable("native_scheduled_listing_unavailable"):
			profile = listing_profile(request)
			return listing_response((scheduled_reader or native_scheduled)(profile), profile)

	@api.get("/search")
	def get_search(request: Request, q: str = Query(..., min_length=1, max_length=200)):
		with unavailable("native_message_search_unavailable"):
			profile = listing_profile(request, ("q",))
			return {**native_message_search(profile, q), "profile": profile, "query": q}

	@api.get("/search/excerpt")
	def get_excerpt(request: Request, message_id: int = Query(..., le=2**63 - 1, ge=-(2**63)), q: str = Query(..., min_length=1, max_length=200)):
		with unavailable("native_message_search_unavailable"):
			profile = listing_profile(request, ("message_id", "q"))
			db = open_session_db(profile)
			try:
				vocabulary, _ = VOCABULARIES.get(db.db_path)
				passage = message_search.excerpt(db.connection, message_id, q, vocabulary)
				if passage is None:
					raise HTTPException(404, "message_not_found")
				return passage
			finally:
				db.close()

	@api.get("/sessions/{session_id}/archive")
	def get_archive(session_id: SessionId, request: Request):
		with unavailable("native_archive_state_unavailable"):
			profile = listing_profile(request)
			value = (archive_reader or native_archive)(profile, session_id)
			return {"profile": profile, "id": session_id, "archived": value["archived"]}

	@api.post("/sessions/{session_id}/archive")
	async def set_archive(session_id: SessionId, body: SessionArchive, request: Request):
		with unavailable("native_archive_unavailable"):
			profile = listing_profile(request)
			return await native_set_archived(request, profile, session_id, body)

	@api.get("/sessions/{session_id}/snapshot")
	def get_delete_snapshot(session_id: SessionId, request: Request):
		with unavailable("native_session_snapshot_unavailable"):
			profile = listing_profile(request)
			return {**native_delete_snapshot(profile, session_id), "profile": profile}

	@api.get("/sessions/{session_id}/workspace")
	def get_workspace(session_id: SessionId, request: Request):
		with unavailable("native_workspace_state_unavailable"):
			profile = listing_profile(request)
			return {**native_workspace(profile, session_id), "profile": profile}

	@api.get("/sessions/{session_id}/stats")
	def get_stats(session_id: SessionId, request: Request):
		with unavailable("native_session_stats_unavailable"):
			profile = listing_profile(request)
			return {**native_session_stats(profile, session_id), "profile": profile}

	@api.post("/sessions/{session_id}/delete")
	async def delete_session(session_id: SessionId, body: SessionDelete, request: Request):
		with unavailable("native_delete_unavailable"):
			profile = listing_profile(request)
			value = await native_delete(request, profile, session_id, body)
		try:
			# A lingering draft would reopen the deleted conversation as a new session.
			await asyncio.to_thread(drafts().delete, value["deleted_ids"])
		except Exception as exc:
			log.warning("Drafts of deleted sessions were not cleared (%s)", type(exc).__name__)
		try:
			# Lingering organization would trigger backfill searches on every first-page poll.
			await asyncio.to_thread(store().forget, value["deleted_ids"])
		except Exception as exc:
			log.warning("Metadata of deleted sessions was not cleared (%s)", type(exc).__name__)
		return value

	@api.post("/drafts/sync")
	def sync_drafts(body: DraftSync, request: Request):
		with unavailable("drafts_sync_failed"):
			profile = listing_profile(request)
			value = drafts().sync(body.since, [change.model_dump(exclude_none=True) for change in body.changes], body.sent_at)
			return {**value, "profile": profile, "drafts": native_drafts(profile, value["drafts"])}

	@api.post("/sessions/{session_id}/title")
	async def rename_session(session_id: SessionId, body: SessionTitle, request: Request):
		with unavailable("native_rename_unavailable"):
			profile = listing_profile(request)
			return await native_rename(request, profile, session_id, body)

	@api.get("/state", response_model=StateRead)
	def get_state(request: Request):
		profile = listing_profile(request, ("if_page",))
		body = StateRead.model_validate(store().state()).model_dump_json().encode()
		return tagged_response(body, profile, request.query_params.get("if_page"))

	@api.post("/sessions/{session_id}", response_model=FlowState | None)
	def update_session(session_id: SessionId, body: SessionAction, request: Request):
		profile = listing_profile(request)
		if body.action in ("pin", "snooze", "park"):
			with unavailable("native_archive_state_unavailable"):
				archive = (archive_reader or native_archive)(profile, session_id)
			if archive.get("id") != session_id or type(archive.get("archived")) is not bool:
				raise HTTPException(503, "native_archive_state_unavailable")
			if archive["archived"]:
				raise HTTPException(409, "native_session_archived")
		result = store().mutate(session_id, body)
		return None if body.minimal else result

	@api.get("/usage/history")
	async def get_usage_history(request: Request, days: int = Query(7), tz: str = Query("UTC", min_length=1, max_length=64)):
		profile = listing_profile(request, ("days", "tz"))
		db_path = history_db_path if history_db_path is not None else default_history_db_path(profile)
		try:
			# A cold history read can take about a second on large stores and can load Hermes's pricing catalog.
			value = await asyncio.to_thread(usage_history.history_payload, db_path, days=days, tz=tz, now=clock())
		except ValueError as exc:
			raise HTTPException(422, str(exc)) from exc
		except Exception as exc:
			raise HTTPException(503, "usage_history_unavailable") from exc
		return {**value, "profile": profile}

	@api.get("/usage/limits")
	def get_usage_limits(request: Request, hours: int = Query(168, ge=1, le=usage_limits.MAX_HOURS)):
		profile = listing_profile(request, ("hours",))
		running = sampler()
		limits_store = usage_limits.LimitsStore(limits_path if limits_path is not None else default_limits_path(), clock)
		try:
			value = usage_limits.limits_payload(limits_store, hours=hours, now=clock(), sampler_status=running.status() if running is not None else None)
		except ValueError as exc:
			raise HTTPException(422, str(exc)) from exc
		except Exception as exc:
			raise HTTPException(503, "usage_limits_unavailable") from exc
		return {**value, "profile": profile}

	@api.post("/usage/limits/collect")
	async def collect_usage_limits(request: Request, response: Response):
		# The sampler shares its cooldown across clients.
		profile = listing_profile(request)
		running = sampler()
		if running is None:
			raise HTTPException(503, "limits_sampler_unavailable")
		try:
			# The sampler shares the in-flight collection without tying up one worker per caller.
			value = await running.collect_now_async()
		except Exception as exc:
			raise HTTPException(503, "limits_collect_unavailable") from exc
		if value.get("status") == "collected" and value.get("error"):
			# The top-level error means collection failed, not that an individual account read failed.
			raise HTTPException(503, "limits_collect_failed")
		if value.get("status") == "cooldown":
			wait = (value.get("next_collect_at") or 0) - (value.get("generated_at") or 0)
			response.headers["Retry-After"] = str(max(0, math.ceil(wait)))
		return {**value, "profile": profile}

	@api.post("/usage/limits/redeem")
	async def redeem_banked_reset(body: BankedResetRedeem, request: Request):
		profile = listing_profile(request)
		if (body.provider == "anthropic") != (body.grant is not None):
			raise HTTPException(422, "grant_mismatch")
		try:
			if body.provider == "anthropic":
				value = await asyncio.to_thread(anthropic_redeemer or (lambda account, grant: banked_reset.redeem_anthropic(account, grant, limits=usage_limits)), body.account, body.grant)
			else:
				value = await asyncio.to_thread(limits_redeemer or (lambda account: banked_reset.redeem(account, limits=usage_limits)), body.account)
		except LookupError as exc:
			raise HTTPException(404, "account_not_found") from exc
		except banked_reset.Busy as exc:
			raise HTTPException(409, "redeem_in_progress") from exc
		except Exception as exc:
			raise HTTPException(503, "redeem_unavailable") from exc
		running = sampler()
		if value.get("status") in (banked_reset.ANTHROPIC_REDEEMED if body.provider == "anthropic" else banked_reset.REDEEMED) and running is not None:
			try:
				# Refresh after redemption so the next page read does not wait for the sampler's tick.
				await asyncio.to_thread(running.run_once)
			except Exception:
				pass
		return {**value, "profile": profile}

	@api.post("/usage/limits/auth-refresh")
	async def refresh_auth(body: AuthRefresh, request: Request):
		profile = listing_profile(request)
		try:
			value = await asyncio.to_thread(auth_refresher or (lambda provider, account: auth_refresh.refresh(provider, account, limits=usage_limits)), body.provider, body.account)
		except LookupError as exc:
			raise HTTPException(404, "account_not_found") from exc
		except auth_refresh.Busy as exc:
			raise HTTPException(409, "auth_refresh_in_progress") from exc
		except Exception as exc:
			raise HTTPException(503, "auth_refresh_unavailable") from exc
		running = sampler()
		if running is not None:
			try:
				# Read again whatever the outcome: a renewed login clears the error, a rejected one now shows why.
				await asyncio.to_thread(running.run_once)
			except Exception:
				pass
		return {"status": value.get("status"), "profile": profile}

	@api.post("/usage/limits/sign-in")
	async def start_sign_in(request: Request):
		profile = listing_profile(request)
		return {**await claude_sign_in.start(request, usage_limits), "profile": profile}

	@api.get("/usage/limits/sign-in/{provider}/{session}")
	async def poll_sign_in(provider: str, session: str, request: Request, wait: int = Query(0, ge=0, le=20)):
		profile = listing_profile(request, ("wait",))
		value = await claude_sign_in.poll(session, provider, wait)
		running = sampler() if value["status"] == "approved" else None
		if running is not None:
			try:
				await asyncio.to_thread(running.run_once)
			except Exception:
				pass
		return {**value, "profile": profile}

	@api.post("/usage/limits/sign-in/{provider}/{session}/code")
	async def submit_sign_in(provider: str, session: str, body: SignInCode, request: Request):
		listing_profile(request)
		return await claude_sign_in.submit(session, provider, body.code, request)

	@api.delete("/usage/limits/sign-in/{session}")
	async def cancel_sign_in(session: str, request: Request):
		listing_profile(request)
		return await claude_sign_in.cancel(session, request)

	return api


router = create_router(limits_sampler=ensure_limits_sampler)