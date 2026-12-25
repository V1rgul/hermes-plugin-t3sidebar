import importlib.util
from pathlib import Path
import threading
from types import SimpleNamespace
import unittest


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("t3sidebar_auth_refresh_test", ROOT / "auth_refresh.py")
assert SPEC is not None and SPEC.loader is not None
auth_refresh = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(auth_refresh)


class FakePool:
	"""Hermes's CredentialPool falls back to its current entry when `credential_id` is unknown; the fake does the same so a wrong id shows."""

	def __init__(self, entries, outcome=True):
		self._entries, self.outcome, self.refreshed = entries, outcome, []

	def entries(self):
		return list(self._entries)

	def try_refresh_matching(self, credential_id=None):
		entry = next((item for item in self._entries if item.id == credential_id), self._entries[0])
		self.refreshed.append(entry.id)
		return entry if self.outcome else None


def entry(account_id, auth_type="oauth", refresh_token="rt"):
	return SimpleNamespace(id=account_id, auth_type=auth_type, refresh_token=refresh_token)


class RefreshTests(unittest.TestCase):
	def setUp(self):
		self.rows = {"openai-codex": [{"id": "7c202b"}, {"id": "7ad3ca"}, {"id": "key001"}]}
		self.pool = FakePool([entry("7c202b"), entry("7ad3ca"), entry("key001", auth_type="api_key", refresh_token=None)])
		self.loads, self.renewals, self.logins = [], [], []

	def refresh(self, account_id, provider="openai-codex", lock=None):
		symbols = {"read_credential_pool": lambda: self.rows, "load_pool": lambda provider: self.loads.append(provider) or self.pool, "fetch_account_usage": lambda provider: None}
		limits = SimpleNamespace(CLAUDE_CODE_ACCOUNT_ID="claude-code", renew_claude_code=self.renewals.append)
		return auth_refresh.refresh(provider, account_id, limits=limits, symbols=symbols, claude_login=lambda: self.logins.pop(0), lock=lock)

	def test_refreshes_only_the_requested_login_in_its_own_providers_pool(self):
		self.rows.update({"anthropic": [{"id": "a00001"}, {"id": "a00002"}], "xai-oauth": [{"id": "x00001"}, {"id": "x00002"}]})
		for provider, account_id in (("openai-codex", "7ad3ca"), ("anthropic", "a00002"), ("xai-oauth", "x00002")):
			with self.subTest(provider):
				self.loads, self.pool = [], FakePool([entry(row["id"]) for row in self.rows[provider]])
				self.assertEqual(self.refresh(account_id, provider), {"status": "refreshed"})
				self.assertEqual((self.loads, self.pool.refreshed), ([provider], [account_id]))
		with self.assertRaises(LookupError):
			self.refresh("7ad3ca", "xai-oauth")

	def test_claude_codes_own_login_is_renewed_outside_the_pool_and_only_a_new_token_counts(self):
		login = lambda token, expired: {"token": token, "expired": expired}
		self.rows["anthropic"] = []
		for before, after, status in ((login("old", True), login("new", False), "refreshed"), (login("rejected", False), login("rejected", False), "failed"),
			(login("old", True), login("old", True), "failed"), (login("old", True), None, "failed")):
			with self.subTest(before=before, after=after):
				self.logins, self.renewals = [before, after], []
				self.assertEqual((self.refresh("claude-code", "anthropic"), len(self.renewals)), ({"status": status}, 1))
		self.assertEqual((self.loads, self.pool.refreshed), ([], []))

	def test_claude_codes_login_is_left_alone_when_absent_or_unused(self):
		self.logins, self.renewals = [None], []
		with self.assertRaises(LookupError):
			self.refresh("claude-code", "anthropic")
		# With an Anthropic account in the pool, the page shows that one instead.
		self.rows["anthropic"] = [{"id": "a00001"}]
		with self.assertRaises(LookupError):
			self.refresh("claude-code", "anthropic")
		with self.assertRaises(LookupError):
			self.refresh("claude-code", "openai-codex")
		self.assertEqual(self.renewals, [])

	def test_a_rejected_refresh_is_reported_as_failed(self):
		self.pool.outcome = False
		self.assertEqual(self.refresh("7ad3ca"), {"status": "failed"})

	def test_a_login_hermes_cannot_refresh_is_left_alone(self):
		self.assertEqual(self.refresh("key001"), {"status": "not_refreshable"})
		self.assertEqual(self.pool.refreshed, [])

	def test_an_account_missing_from_either_pool_read_never_refreshes_another(self):
		with self.assertRaises(LookupError):
			self.refresh("gone01")
		self.assertEqual(self.loads, [])
		# Removed between the two reads: Hermes would otherwise refresh its current entry instead.
		self.pool._entries = [entry("7c202b")]
		with self.assertRaises(LookupError):
			self.refresh("7ad3ca")
		self.assertEqual(self.pool.refreshed, [])

	def test_a_row_without_an_id_never_answers_for_none(self):
		self.rows["openai-codex"].insert(0, {"id": None})
		self.pool._entries.insert(0, entry(None))
		with self.assertRaises(LookupError):
			self.refresh("None")
		self.assertEqual(self.pool.refreshed, [])

	def test_a_second_click_while_one_runs_is_refused(self):
		lock = threading.Lock()
		lock.acquire()
		with self.assertRaises(auth_refresh.Busy):
			self.refresh("7ad3ca", lock=lock)
		self.assertEqual(self.pool.refreshed, [])

	def test_a_running_renewal_refuses_its_own_provider_only(self):
		self.rows["xai-oauth"] = [{"id": "x00001"}]
		pools = {"openai-codex": self.pool, "xai-oauth": FakePool([entry("x00001")])}
		nested = []

		def renew(credential_id=None):
			# Runs while Codex's renewal holds its lock.
			for provider, account_id in (("openai-codex", "7c202b"), ("xai-oauth", "x00001")):
				self.pool = pools[provider]
				try:
					nested.append(self.refresh(account_id, provider)["status"])
				except auth_refresh.Busy:
					nested.append("busy")
			return entry(credential_id)
		pools["openai-codex"].try_refresh_matching = renew
		self.assertEqual((self.refresh("7ad3ca"), nested), ({"status": "refreshed"}, ["busy", "refreshed"]))


if __name__ == "__main__":
	unittest.main()
