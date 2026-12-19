"""Only a matching `on_session_end` can prove success, including for runtimes that return before the ordinary finalizer.

Hermes emits `pre_llm_call` after session persistence but before turn-start compaction; a veto can end the turn without inference.
"""

from collections import OrderedDict
from contextlib import closing
from dataclasses import dataclass
import json
import logging
import math
from pathlib import Path
import sqlite3
from threading import RLock
import time

from .completion_state import CompletionStore, validate_session_id
from .gateway_processes import gateway_runner, owed_processes


log = logging.getLogger(__name__)
NON_HUMAN = frozenset({"cron", "subagent", "delegate", "internal", "unknown", "kanban", "tool", "oneshot"})
# A row the person typed has no display kind, or `steer` when sent during a turn; heartbeats, process and delegation notices, auto-continue and compaction rows each carry their own.
TYPED_DISPLAY_KINDS = frozenset({"steer"})
TERMINAL_DELEGATIONS = frozenset({"completed", "success", "error", "failed", "interrupted", "cancelled", "canceled"})
# Mirrors native `OWED_SQL` (persistence/sqlite/authority/subagents.py): auto-resume can mark the stopped unit delivered while its report is still owed to the parent on that unit's route.
OWED_RESUME_SQL = (
	"SELECT 1 FROM resumable_subagents WHERE state IN ('resumable', 'expired', 'claimed') "
	"AND json_extract(record_json, '$.auto_promised') AND json_extract(record_json, '$.auto_gave_up') IS NULL "
	"AND json_extract(record_json, '$.unit_id') IN (SELECT delegation_id FROM async_delegations WHERE "
	"parent_session_id IN ({ids}) OR origin_session_id IN ({ids}) OR origin_ui_session_id IN ({ids})) LIMIT 1")
# A turn queued behind the running one continues the same work: the card never leaves Working. The gateway also acknowledges a delegation result as delivered once the session authority admits its wake-up turn, so for a result that arrives while the parent turn runs, this queued admission is the only trace of the turn still owed. Prompts the person queues count too, like messages sent while background work runs. Local cron results and plugin cards are always written as notes without a turn (native `_ALWAYS_NOTED`/`_NATIVE_NOTED`, gateway/session_completion_notes.py), so they owe nothing.
QUEUED_WAKE_SQL = (
	"SELECT 1 FROM session_admissions WHERE target_session_id IN ({ids}) AND status = 'queued' "
	"AND coalesce(json_extract(json_extract(payload_json, '$.local_automation_v1.identity'), '$[0]'), '') NOT IN ('cron', 'plugin-card') "
	"AND coalesce(json_extract(json_extract(payload_json, '$.native_text_v1.automation.identity'), '$[0]'), '') != 'plugin-card' LIMIT 1")


def _identifier(value):
	return validate_session_id(value)


def _human(value):
	return isinstance(value, str) and bool(value.strip()) and value.strip().lower() not in NON_HUMAN


@dataclass(frozen=True)
class NativeSnapshot:
	root: str
	aliases: frozenset[str]
	delegations: frozenset[str]
	live: bool
	archived: bool
	undelivered: frozenset[str] = frozenset()
	awaiting_resume: bool = False
	queued_wake: bool = False


def native_snapshot(home, session_id, *, dispatched_before=None, resume_debt=False):
	"""Use native projection because parentage also links branches, resets and delegates; missing resume or admission tables are valid on stores that predate automatic resume or the session authority."""
	from .native_store import NativeStore
	from .usage_history import internal_listing_sources

	INTERNAL_LISTING_SOURCES = internal_listing_sources()

	path = home / "state.db"
	if path.resolve().parent != home or not path.is_file():
		return None
	# A full native session read would hydrate stored prompts.
	with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=1)) as connection:
		record = connection.execute("SELECT id, source FROM sessions WHERE id = ?", (session_id,)).fetchone()
	if not record or record[0] != session_id or not _human(record[1]):
		return None
	with NativeStore(path) as db:
		offset = 0
		match = None
		while True:
			rows = db.list_sessions_rich(
				id_query=session_id, limit=100, offset=offset, include_archived=True, include_hidden=True,
				exclude_sources=[*INTERNAL_LISTING_SOURCES, "cron", "subagent", "internal"],
			)
			for row in rows:
				aliases = {value for value in (row["id"], row.get("_lineage_root_id"),
						   *(row.get("_lineage_ids") or [])) if value}
				if session_id in aliases:
					if match is not None:
						return None
					root = _identifier(row.get("_lineage_root_id") or row["id"])
					match = (root, frozenset(_identifier(value) for value in aliases))
			if len(rows) < 100:
				break
			offset += len(rows)
		if match is None:
			return None
		root, aliases = match

	# The in-memory `stalling` phase is still `running` in the durable ledger.
	ids = sorted(aliases)
	placeholders = ",".join("?" for _ in ids)
	with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=1)) as connection:
		# Read the ledgers in one snapshot: resume publishes its new unit before clearing the promise, give-up settles the promise with the failure report, and the gateway admits a result's wake-up before acknowledging its delivery.
		connection.execute("BEGIN")
		flags = connection.execute(
			f"SELECT id, source, archived FROM sessions WHERE id IN ({placeholders})", ids,
		).fetchall()
		if {row[0] for row in flags} != aliases or any(not _human(row[1]) for row in flags):
			return None
		rows = connection.execute(
			f"SELECT delegation_id, state, dispatched_at, delivery_state FROM async_delegations WHERE "
			f"parent_session_id IN ({placeholders}) OR origin_session_id IN ({placeholders}) "
			f"OR origin_ui_session_id IN ({placeholders})", ids * 3,
		).fetchall()
		awaiting_resume = resume_debt and connection.execute(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'resumable_subagents'").fetchone() is not None and (
			connection.execute(OWED_RESUME_SQL.format(ids=placeholders), ids * 3).fetchone() is not None)
		queued_wake = resume_debt and connection.execute(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_admissions'").fetchone() is not None and (
			connection.execute(QUEUED_WAKE_SQL.format(ids=placeholders), ids).fetchone() is not None)
	# A timed-out begin worker can finish after dispatch; children spawned in that gap must not enter its baseline.
	baseline = [row for row in rows if dispatched_before is None or row[2] < dispatched_before]
	delegations = frozenset(_identifier(row[0]) for row in baseline)
	undelivered = frozenset(_identifier(row[0]) for row in baseline if row[1] in TERMINAL_DELEGATIONS and row[3] == "pending")
	return NativeSnapshot(root, aliases, delegations,
		any(row[1] not in TERMINAL_DELEGATIONS for row in rows), any(row[2] for row in flags), undelivered, awaiting_resume, queued_wake)


def heartbeat_fired_at(home, aliases):
	"""Hermes records a heartbeat firing before submitting its turn, so a firing newer than the last end can identify a wake-up."""
	ids = sorted(aliases)
	try:
		with closing(sqlite3.connect((home / "state.db").as_uri() + "?mode=ro", uri=True, timeout=1)) as connection:
			values = connection.execute(f"SELECT value FROM state_meta WHERE key IN ({','.join('?' for _ in ids)})",
				[f"heartbeat:{sid}" for sid in ids]).fetchall()
		fired = [json.loads(value).get("last_fired_at") for (value,) in values]
	except Exception:
		return None
	fired = [float(value) for value in fired if type(value) in (int, float) and math.isfinite(value)]
	return max(fired, default=None)


def typed_turn(messages):
	"""Hermes persists the turn's user row only after `pre_llm_call`, so classify the staged message it passes: before turn-start compaction the last user row is this turn's, and it already carries the display kind it will be stored with."""
	try:
		current = next((message for message in reversed(messages) if isinstance(message, dict) and message.get("role") == "user"), None)
		if current is None or (current.get("display_kind") is not None and current.get("display_kind") not in TYPED_DISPLAY_KINDS):
			return False
		content = current.get("content")
		text = content if isinstance(content, str) else ""
	except Exception:
		return False
	# Desktop's own backend submits a /heartbeat tick as a plain prompt, and older notices carry no display kind; both are recognised by their opening text.
	try:
		from hermes_cli.heartbeat import HEARTBEAT_PROMPT_TEMPLATE
		if text.startswith(HEARTBEAT_PROMPT_TEMPLATE.split("{", 1)[0]):
			return False
		from agent.conversation_compression_scaffolding import is_user_role_scaffolding
		return not is_user_role_scaffolding(current)
	except Exception:
		return True


def steered_since(home, aliases, since):
	"""A steer typed during a turn is appended to it without a new `pre_llm_call`, so the turn end looks for one."""
	ids = sorted(aliases)
	try:
		with closing(sqlite3.connect((home / "state.db").as_uri() + "?mode=ro", uri=True, timeout=1)) as connection:
			return connection.execute(
				f"SELECT 1 FROM messages WHERE role = 'user' AND display_kind = 'steer' AND timestamp >= ? AND session_id IN ({','.join('?' for _ in ids)}) LIMIT 1",
				[since, *ids]).fetchone() is not None
	except Exception:
		return False


def awaits_processes(owners):
	try:
		runner = gateway_runner()
		if runner is not None:
			return any(owner in owners for _, owner in owed_processes(runner))
		from terminal_backends.process_registry import process_registry
		from agent.completion_notices.awaiting import awaits_notification

		return bool(awaits_notification(process_registry, owners))
	except Exception:
		return False


def restore_archived_activity(home, session_id, before):
	"""Native `set_archived` leaves independent forks alone but has no compare-and-set fence for concurrent lineage changes."""
	from persistence_assembly import open_persistence, profile_scope

	current = native_snapshot(home, session_id)
	if current is None or current.root != before.root or current.aliases != before.aliases:
		return False
	if not current.archived:
		return True
	# Recoverable-session helpers also clear native end stamps.
	with open_persistence(profile_scope(home=home)) as store:
		if not store.sessions.set_archived(current.root, False, notify=False).changed:
			return False
	verified = native_snapshot(home, session_id)
	return (verified is not None and verified.root == current.root
		and verified.aliases == current.aliases and not verified.archived)


class CompletionObserver:

	def __init__(self, home, *, clock=time.monotonic, turn_origin=None):
		self.home = Path(home).resolve()
		self.turn_origin = turn_origin
		self.store = CompletionStore(self.home / "plugin-data/hermes-t3sidebar/state.sqlite3")
		self.clock = clock
		self._lock = RLock()
		self._receipts = OrderedDict()
		self._oldest_receipt_at = math.inf
		self._latest = {}
		self._closed = False
		self._ttl = 24 * 60 * 60
		self._capacity = 4096

	def _same_home(self):
		from hermes_constants import get_hermes_home
		return get_hermes_home().resolve() == self.home

	def _set_receipt(self, key, receipt):
		# Starts are timestamped before locking and ends refresh in place. A stale lower bound after refresh or eviction only triggers an early sweep.
		self._oldest_receipt_at = min(self._oldest_receipt_at, receipt[0])
		self._receipts[key] = receipt

	def _prune(self, now):
		if now - self._oldest_receipt_at > self._ttl:
			oldest = math.inf
			for key, receipt in list(self._receipts.items()):
				if now - receipt[0] > self._ttl:
					del self._receipts[key]
				elif receipt[0] < oldest:
					oldest = receipt[0]
			self._oldest_receipt_at = oldest
		elif len(self._receipts) <= self._capacity:
			return
		while len(self._receipts) > self._capacity:
			self._receipts.popitem(last=False)
		# A late end can outlive a newer receipt's eviction; a missing latest entry does not prove it is current.
		for root, key in list(self._latest.items()):
			if key not in self._receipts:
				del self._latest[root]

	@staticmethod
	def _key(task_id, turn_id):
		return (_identifier(task_id), _identifier(turn_id))

	def on_pre_llm_call(self, *, session_id=None, task_id=None, turn_id=None, platform=None, conversation_history=None, **_ignored):
		# The staged prompt is only classified, never kept; receipts may contain only identifiers, timestamps and lifecycle flags.
		try:
			started = self.clock()
			started_wall = time.time()
			if not self._same_home() or (platform and not _human(platform)):
				return None
			sid, key = _identifier(session_id), self._key(task_id, turn_id)
			with self._lock:
				if self._closed:
					return None
				self._prune(started)
				if key in self._receipts:
					return None
				# Reserve before I/O so duplicate callbacks cannot both restore the archive.
				pending = (started, None, False)
				self._set_receipt(key, pending)
			snapshot = native_snapshot(self.home, sid, dispatched_before=started_wall)
			fired = heartbeat_fired_at(self.home, snapshot.aliases) if snapshot is not None else None
			typed = snapshot is not None and typed_turn(conversation_history)
			# A gateway wake may have no display receipt. Only explicit producer evidence rules out typing: None also covers heartbeats and older hosts.
			if typed and self.turn_origin is not None:
				try:
					typed = self.turn_origin() not in ("kanban_wake", "process_notification", "delegation_result")
				except Exception:
					log.debug("Turn origin unavailable; using staged prompt classification")
			with self._lock:
				now = self.clock()
				self._prune(now)
				if (not self._closed and self._same_home() and now - started <= self._ttl
						and self._receipts.get(key) is pending):
					if snapshot is not None:
						self._latest[snapshot.root] = key
					# A native view or resume does not fire this hook; only real turn activity can restore a deliberate archive.
					# A late begin must not restore an archive or write a start after its end hook.
					if snapshot is not None and snapshot.archived:
						if not restore_archived_activity(self.home, sid, snapshot):
							snapshot = None
					if snapshot is not None and typed:
						self._resume(snapshot.root)
					recorded = snapshot is not None and self._begin_run(snapshot.root, key[1], started_wall, fired)
					self._set_receipt(key, (started, snapshot, recorded, started_wall))
					self._prune(now)
		except Exception as exc:
			log.debug("Completion begin observation unavailable (%s)", type(exc).__name__)
		return None

	def on_human_input_resolved(self, *, kind=None, outcome=None, session_id=None, platform=None, **_ignored):
		# Approvals, sudo prompts and MCP forms also wait on the person but are not part of the conversation; a cancelled or timed-out question was not answered.
		try:
			if kind != "clarify" or outcome != "submitted" or not self._same_home() or (platform and not _human(platform)):
				return None
			snapshot = native_snapshot(self.home, _identifier(session_id))
			with self._lock:
				if snapshot is not None and not self._closed and self._same_home():
					self._resume(snapshot.root)
		except Exception as exc:
			log.debug("Answer observation unavailable (%s)", type(exc).__name__)
		return None

	def _resume(self, root):
		try:
			self.store.resume(root)
		except Exception as exc:
			log.debug("Snooze resume unavailable (%s)", type(exc).__name__)

	def _begin_run(self, root, turn_id, started_wall, heartbeat_fired_at):
		try:
			self.store.begin_run(root, turn_id, float(started_wall), heartbeat_fired_at)
			return True
		except Exception as exc:
			log.debug("Turn start unavailable (%s)", type(exc).__name__)
			return False

	def on_session_end(self, *, session_id=None, task_id=None, turn_id=None, completed=None,
					   failed=None, interrupted=None, platform=None, **_ignored):
		try:
			if not self._same_home():
				return None
			sid, key = _identifier(session_id), self._key(task_id, turn_id)
			with self._lock:
				if self._closed:
					return None
				now = self.clock()
				self._prune(now)
				receipt = self._receipts.get(key)
				self._set_receipt(key, (now, None, False))
				self._prune(now)
			# Undelivered results already present at start are being consumed or stale; auto-resume debt can only be settled by a later report. Native Stop suppresses wake-ups until the next prompt.
			before = receipt[1] if receipt is not None else None
			after = None
			if before is not None and interrupted is not True:
				try:
					after = native_snapshot(self.home, sid, resume_debt=True)
				except Exception as exc:
					log.debug("Turn end snapshot unavailable (%s)", type(exc).__name__)
			pending = before is not None and interrupted is not True and (
				bool(after and (after.live or after.awaiting_resume or after.queued_wake or after.undelivered - before.undelivered))
				or awaits_processes({sid, key[0], *before.aliases}))
			with self._lock:
				# Use the same lock as close() so no write can start after it returns.
				if self._closed or not self._same_home():
					return None
				try:
					self.store.end_run(key[1], pending)
				except Exception as exc:
					log.debug("Turn end unavailable (%s)", type(exc).__name__)
			if receipt is not None and before is not None and steered_since(self.home, before.aliases, receipt[3]):
				with self._lock:
					if not self._closed and self._same_home():
						self._resume(before.root)
			if (completed is not True or failed is not False or interrupted is not False
					or (platform and not _human(platform)) or receipt is None):
				return None
			if before is None:
				return None
			if (pending or after is None or after.root != before.root or after.live or after.archived
					or not after.delegations <= before.delegations):
				return None
			with self._lock:
				# The in-memory fence still rejects a late end when the newer turn's start write failed.
				if not self._closed and self._same_home() and self._latest.get(after.root) == key:
					self.store.record(after.root, turn_id, current_only=receipt[2])
		except Exception as exc:
			log.debug("Completion end observation unavailable (%s)", type(exc).__name__)
		return None

	def close(self):
		with self._lock:
			self._closed = True
			self._receipts.clear()
			self._oldest_receipt_at = math.inf
			self._latest.clear()


def register_completion_hooks(ctx):
	from hermes_constants import get_hermes_home

	observer = CompletionObserver(get_hermes_home(), turn_origin=getattr(ctx, "turn_origin", None))
	ctx.register_hook("pre_llm_call", observer.on_pre_llm_call)
	ctx.register_hook("on_session_end", observer.on_session_end)
	ctx.register_hook("on_human_input_resolved", observer.on_human_input_resolved)
	ctx.on_unload(observer.close)
