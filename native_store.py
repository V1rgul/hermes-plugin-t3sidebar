"""Hermes's reader never creates, migrates or repairs a store; the separate read-only SQLite connection covers data the native interface does not project."""
from contextlib import ExitStack, closing
from pathlib import Path
import sqlite3


class NativeStore:
	def __init__(self, path):
		from persistence_assembly import open_persistence_reader

		self.db_path = Path(path)
		self._stack = ExitStack()
		try:
			self.store = self._stack.enter_context(open_persistence_reader(self.db_path))
		except BaseException:
			self._stack.close()
			raise
		self._connection = None

	@property
	def connection(self):
		if self._connection is None:
			self._connection = self._stack.enter_context(closing(sqlite3.connect(self.db_path.as_uri() + "?mode=ro", uri=True)))
		return self._connection

	def read_snapshot(self):
		"""Only a yielded check with `pinned` set guarantees one native read transaction."""
		return self.store.messages.read_snapshot()

	def get_session(self, session_id):
		record = self.store.sessions.get(session_id)
		return None if record is None else record.as_session_row()

	def session_archived(self, session_id):
		# Both narrow lookups avoid loading stored prompts and tool snapshots, but list_row can reject an instant the full read tolerates.
		try:
			row = self.store.sessions.list_row(session_id)
		except ValueError:
			record = self.get_session(session_id)
			return None if record is None else bool(record["archived"])
		return None if row is None else row.archived

	def session_exists(self, session_id):
		try:
			return self.store.sessions.list_row(session_id) is not None
		except ValueError:
			return self.get_session(session_id) is not None

	def session_title(self, session_id):
		return self.store.sessions.get_title(session_id)

	def list_sessions_rich(self, *, limit, offset=0, id_query=None, include_archived=False, archived_only=False, include_hidden=False, exclude_sources=()):
		"""Hermes projects compression tips onto their roots and treats `id_query` as a substring match."""
		from persistence.conversation.sessions import SessionOrder, SessionQuery, SessionWindow

		query = SessionQuery(exclude_sources=tuple(exclude_sources), order=SessionOrder.LAST_ACTIVE,
			include_archived=include_archived, archived_only=archived_only, id_query=id_query, include_hidden=include_hidden)
		entries = self.store.sessions.list_sessions(query, SessionWindow(limit=limit, offset=offset), compact_rows=True)
		return [entry.as_list_row() for entry in entries]

	def inbox_results(self, limit):
		"""The newest scheduled results delivered to the Inbox, by the last segment of each compressed run."""
		from cron.inbox import INBOX_MARKER

		return [str(sid) for sid in self.store.sessions.recent_model_config_key_ids(INBOX_MARKER, limit)]

	def latest_cron_run(self, job_id):
		"""`(session ID, execution ID)` or None. Hermes lists a compressed run by its first segment, so return its last, as `inbox_results` does."""
		from persistence.conversation.sessions import SessionWindow

		for run in self.store.sessions.list_cron_job_runs(job_id, SessionWindow(limit=1)):
			first = run.as_cron_row()["id"]
			return str(self.store.lineage.tip(first) or first), run.cron_execution_id
		return None

	def session_summary(self, session_id):
		entry = self.store.sessions.summary(session_id, compact_rows=True)
		return None if entry is None else entry.as_list_row()

	def compression_lineage(self, session_id):
		"""Hermes returns lineage IDs in root-first order."""
		return list(self.store.lineage.lineage(session_id))

	def retired_session(self, session_id):
		return self.store.runtime.retired_session(session_id)

	def close(self):
		self._stack.close()

	def __enter__(self):
		return self

	def __exit__(self, *exc):
		self.close()
