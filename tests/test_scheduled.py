from contextlib import closing
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from cron.inbox import INBOX_MARKER
from gateway.session_inbox import CONTINUED

from test_backend import backend
from native_fixture import native_fixture

NativeStore = backend.native_store.NativeStore


class Scheduled(unittest.TestCase):
	def setUp(self):
		temp = tempfile.TemporaryDirectory(prefix="flow-scheduled-")
		self.addCleanup(temp.cleanup)
		self.db_path = Path(temp.name) / "state.db"
		self.enterContext(patch.object(backend, "open_session_db", lambda profile: NativeStore(self.db_path)))
		self.jobs = []
		self.enterContext(patch("cron.jobs.list_jobs", lambda: self.jobs))

	def results(self):
		return {card["id"]: card for card in backend.native_scheduled("fixture")["sessions"]}

	def deliver(self, db, sid, **config):
		db.create_session(sid, "cron", model_config={INBOX_MARKER: {"job_id": "daily"}, **config})
		db.append_message(sid, "assistant", "Report")
		db.end_session(sid, "cron_complete")

	def test_lists_every_inbox_result_and_only_the_latest_run_of_each_active_job(self):
		with closing(native_fixture(self.db_path)) as db:
			db.create_session("chat", "cli")
			self.deliver(db, "monday")
			self.deliver(db, "tuesday")
			for sid in ("cron_background_20261224_080000", "cron_background_20261224_090000", "cron_disabled_20261224_080000"):
				db.create_session(sid, "cron")
		self.jobs = [{"id": "background", "name": "Background"}, {"id": "never-run", "name": "Never run"}]
		results = self.results()
		self.assertEqual(set(results), {"monday", "tuesday", "cron_background_20261224_090000"})
		self.assertEqual(results["cron_background_20261224_090000"]["title"], "Background", "a run without a title yet carries its job's name")

	def test_only_the_run_of_the_live_execution_is_running(self):
		with closing(native_fixture(self.db_path)) as db:
			for sid in ("starting", "busy"):
				db.create_session(sid, "cron")
		# A new execution is live before its session exists; the job's previous run must not look busy meanwhile.
		runs = {"a": ("starting", "a1"), "b": ("busy", "b2")}
		self.jobs = [{"id": "a", "name": "A", "live_execution": {"id": "a2"}}, {"id": "b", "name": "B", "live_execution": {"id": "b2"}}]
		with patch.object(NativeStore, "latest_cron_run", lambda db, job_id: runs[job_id]):
			results = self.results()
		self.assertEqual({sid: card["running"] for sid, card in results.items()}, {"starting": False, "busy": True})

	def test_unread_follows_the_inbox(self):
		with closing(native_fixture(self.db_path)) as db:
			for sid in ("fresh", "opened"):
				self.deliver(db, sid)
			self.deliver(db, "replied", **{CONTINUED: True})
			db.set_session_read("fresh", False)
			db.set_session_read("opened", True)
			# Activity after the read time is the user's own reply.
			db._conn.execute("UPDATE sessions SET last_read_at = 1 WHERE id = 'replied'")
		self.assertEqual({sid: card["unread"] for sid, card in self.results().items()}, {"fresh": True, "opened": False, "replied": False})

	def test_archived_result_leaves_the_list(self):
		with closing(native_fixture(self.db_path)) as db:
			self.deliver(db, "kept")
			self.deliver(db, "gone")
			db.set_session_archived("gone", True)
		self.assertEqual(set(self.results()), {"kept"})

	def test_compressed_run_is_one_card_that_owns_its_whole_lineage(self):
		with closing(native_fixture(self.db_path)) as db:
			db.create_session("first", "cron", model_config={INBOX_MARKER: {"job_id": "daily"}})
			db.end_session("first", "compression")
			db.create_session("last", "cron", parent_session_id="first", model_config={INBOX_MARKER: {"job_id": "daily"}})
		results = self.results()
		self.assertEqual(set(results), {"last"})
		self.assertEqual((results["last"]["_lineage_root_id"], results["last"]["_lineage_ids"]), ("first", ["first", "last"]))


if __name__ == "__main__":
	unittest.main()
