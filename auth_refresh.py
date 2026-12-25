"""Renew one login when the user asks, as `hermes auth refresh <provider> <account>` does."""

import threading


# Refresh tokens can be single-use; Hermes serializes processes through its auth-store lock, these keep one page from queueing duplicate clicks. One lock per provider, so a slow provider does not refuse another's renewal.
_LOCKS = {}


class Busy(RuntimeError):
	"""Another renewal of this provider is still running in this process."""


def refresh(provider, account_id, *, limits, symbols=None, claude_login=None, lock=None):
	"""Return `refreshed`, `failed` (Hermes kept or retired the row; the next reading shows which) or `not_refreshable`. Hermes clears the row's quota cooldown on success, as the CLI command does."""
	symbols = symbols if symbols is not None else limits.native_symbols()
	if any(symbols.get(name) is None for name in ("read_credential_pool", "load_pool", "fetch_account_usage")):
		raise RuntimeError("unavailable")
	pool = symbols["read_credential_pool"]()
	rows = (pool.get(provider) if isinstance(pool, dict) else None) or []
	# Claude Code's own login is no pool row, so the command cannot name it; the Limits page shows it only while Hermes has no Anthropic account.
	claude_code = provider == "anthropic" and account_id == limits.CLAUDE_CODE_ACCOUNT_ID and not rows
	# Exact string ids only: `str(None)` would match a malformed row, whose falsy id makes Hermes refresh its current entry.
	if not claude_code and (not isinstance(account_id, str) or not account_id or not any(isinstance(row, dict) and row.get("id") == account_id for row in rows)):
		raise LookupError("account_not_found")
	lock = lock or _LOCKS.setdefault(provider, threading.Lock())
	if not lock.acquire(blocking=False):
		raise Busy("auth_refresh_in_progress")
	try:
		if claude_code:
			return {"status": _refresh_claude_code(limits, symbols, claude_login or limits.claude_code_login)}
		live = symbols["load_pool"](provider)
		# try_refresh_matching can fall back to the current entry when the id is unknown, so never call it for a row that left the pool.
		entry = next((item for item in live.entries() if item.id == account_id), None)
		if entry is None:
			raise LookupError("account_not_found")
		if getattr(entry, "auth_type", None) != "oauth" or not getattr(entry, "refresh_token", None):
			return {"status": "not_refreshable"}
		return {"status": "refreshed" if live.try_refresh_matching(credential_id=entry.id) is not None else "failed"}
	finally:
		lock.release()


def _refresh_claude_code(limits, symbols, read_login):
	before = read_login()
	if before is None:
		raise LookupError("account_not_found")
	limits.renew_claude_code(symbols)
	# The renewal answers with usage, not with the login's state: only a new token in Claude Code's file proves it.
	after = read_login()
	return "refreshed" if after is not None and not after["expired"] and after["token"] != before["token"] else "failed"
