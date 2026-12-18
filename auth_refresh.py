"""Renew one pool login when the user asks, as `hermes auth refresh <provider> <account>` does; the background sampler never refreshes."""

import threading


PROVIDER = "openai-codex"
# Codex refresh tokens are single-use; Hermes serializes processes through its auth-store lock, this keeps one page from queueing duplicate clicks.
_LOCK = threading.Lock()


class Busy(RuntimeError):
	"""Another renewal is still running in this process."""


def refresh(account_id, *, limits, symbols=None, lock=_LOCK):
	"""Return `refreshed`, `failed` (Hermes kept or retired the row; the next reading shows which) or `not_refreshable`. Hermes clears the row's quota cooldown on success, as the CLI command does."""
	symbols = symbols if symbols is not None else limits.native_symbols()
	if any(symbols.get(name) is None for name in ("read_credential_pool", "load_pool")):
		raise RuntimeError("unavailable")
	pool = symbols["read_credential_pool"]()
	rows = pool.get(PROVIDER) if isinstance(pool, dict) else None
	# Exact string ids only: `str(None)` would match a malformed row, whose falsy id makes Hermes refresh its current entry.
	if not isinstance(account_id, str) or not account_id or not any(isinstance(row, dict) and row.get("id") == account_id for row in rows or []):
		raise LookupError("account_not_found")
	if not lock.acquire(blocking=False):
		raise Busy("auth_refresh_in_progress")
	try:
		live = symbols["load_pool"](PROVIDER)
		# try_refresh_matching falls back to the current entry when the id is unknown, so never call it for a row that left the pool.
		entry = next((item for item in live.entries() if item.id == account_id), None)
		if entry is None:
			raise LookupError("account_not_found")
		if getattr(entry, "auth_type", None) != "oauth" or not getattr(entry, "refresh_token", None):
			return {"status": "not_refreshable"}
		return {"status": "refreshed" if live.try_refresh_matching(credential_id=entry.id) is not None else "failed"}
	finally:
		lock.release()
