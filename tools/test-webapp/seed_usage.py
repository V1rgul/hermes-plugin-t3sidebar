"""Session titles, transcripts and usage counts are synthetic; the models match Hermes's price table."""

from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import random
import sqlite3
import sys
import time
from datetime import datetime
from zoneinfo import ZoneInfo

sys.path.insert(0, "/opt/hermes")
from persistence_assembly import open_persistence, profile_scope  # noqa: E402

TZ = ZoneInfo("Europe/Paris")
W = "/opt/data/workspace"
# Keep direct SQL and native persistence on the same test profile regardless of Hermes's default home.
DB_PATH = Path("/opt/data/state.db")
OWNED = Path("/opt/data/demo/seed_usage_ids.json")
ROUTES = [("gpt-5.6-sol", "openai-codex", 0.6), ("claude-opus-5-5", "anthropic", 0.35), ("claude-sonnet-5", "anthropic", 0.05)]
WORK = {
	"acme-shop": ["Add Apple Pay to checkout", "Fix cart total rounding on discounts", "Migrate product images to WebP", "Speed up the category page", "Gift card balance endpoint",
	              "Refactor price formatting helpers", "Add vitest coverage for cart", "Country-specific free shipping", "Fix flaky checkout e2e test", "Upgrade Vite to 7"],
	"infra": ["Rotate TLS certificates", "Add HPA for the shop deployment", "Investigate p95 latency spike", "Terraform state cleanup", "Set up staging namespace",
	          "Alert on 5xx rate", "Move secrets to the vault provider"],
	"mobile-app": ["Push notification quiet hours", "Order tracking map screen", "Fix Android back navigation", "Deep links for order emails", "Crash on empty order list"],
	"docs-site": ["Write the returns policy page", "API reference for gift cards", "Fix broken links in getting started", "Translate FAQ to French"],
}


def busy(t):
	local = datetime.fromtimestamp(t, TZ)
	hour = local.hour
	if local.weekday() >= 5:
		return 10 <= hour < 24
	return 9 <= hour < 12 or 14 <= hour < 23


def owned_ids():
	"""Only recorded IDs prove ownership; manual sessions can share any seeded title, model or folder."""
	if not OWNED.exists():
		return []
	return list(json.loads(OWNED.read_text(encoding="utf-8"))["ids"])


def taken_titles(conn, old):
	"""Hermes requires unique titles; detect collisions before replacing any sessions."""
	titles = {shown for items in WORK.values() for title in items for shown in (title, f"Follow-up: {title}", f"Review: {title}")}
	owned = set(old)
	return [(sid, title) for sid, title in conn.execute("SELECT id, title FROM sessions WHERE title IS NOT NULL") if title in titles and sid not in owned]


class SeedStore:
	"""Native store methods do not run Hermes's caller-side retention cleanup or emit plugin hooks."""

	def __init__(self, path):
		self.store = open_persistence(profile_scope(home=Path(path).parent), eager=True)

	def close(self):
		self.store.close()

	def create_session(self, sid, source, **fields):
		from persistence.conversation.sessions import NewSession

		self.store.sessions.create(NewSession(session_id=sid, source=source, **fields))

	def append_message(self, sid, role, content, timestamp):
		from persistence.conversation.messages import NewMessage

		self.store.messages.append(sid, NewMessage.from_live({"role": role, "content": content, "timestamp": timestamp}))

	def update_token_counts(self, sid, *, model, billing_provider, api_call_count, source, **tokens):
		"""Usage writes are asynchronous; flush before direct SQL backdates the rows."""
		from persistence.conversation.usage import BillingRoute, TokenCounts, UsageDelta

		route = BillingRoute(model=model, billing_provider=billing_provider)
		self.store.usage.queue_usage(sid, UsageDelta(tokens=TokenCounts(**tokens), api_call_count=api_call_count, route=route, source=source))
		if not self.store.usage.flush_usage():
			raise TimeoutError(f"usage of {sid} was not written")

	def set_session_archived(self, sid, archived):
		from session_retention import emit_session_deleted

		change = self.store.sessions.set_archived(sid, archived)
		if change.archived_ids:
			emit_session_deleted(self.store.scope.profile_dir, change.archived_ids, reason="archive", primary=sid)

	def delete_session(self, sid):
		from gateway.session_ingress_media import native_inputs_root
		from session_retention import after_sessions_removed

		removed = self.store.sessions.delete(sid, media_root=str(native_inputs_root()))
		after_sessions_removed(self.store, self.store.scope.profile_dir, removed, reason="delete", primary=sid)


def record_owned(ids):
	partial = OWNED.with_name(OWNED.name + ".tmp")
	partial.write_text(json.dumps({"ids": ids}) + "\n", encoding="utf-8")
	os.replace(partial, OWNED)


def main():
	with closing(SeedStore(DB_PATH)) as db:
		seed(db)


def seed(db):
	rng = random.Random(20261108)
	now = time.time()
	titles = [(project, title) for project, items in WORK.items() for title in items] * 3
	rng.shuffle(titles)
	old = owned_ids()
	with closing(sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)) as conn:
		taken = taken_titles(conn, old)
	if taken:
		sys.exit("Not seeding: these sessions were not recorded as the seed's but hold titles it writes; delete them, then seed again:\n" + "\n".join(f"  {sid}  {title}" for sid, title in taken))
	for sid in old:
		db.delete_session(sid)
	# Hermes never reuses a retired session ID; record new IDs before writing so an interrupted run can still clean them up.
	nonce = int(now)
	ids = ["local-" + hashlib.sha256(f"demo-usage-{nonce}-{index}".encode()).hexdigest() for index in range(len(titles))]
	record_owned(ids)
	created = 0
	seen = []
	for index, (project, title) in enumerate(titles):
		passes = seen.count(title)
		shown = (title, f"Follow-up: {title}", f"Review: {title}")[passes]
		seen.append(title)
		sid = ids[index]
		start = now - 9 * 86400 + index * (8.6 * 86400 / len(titles)) + rng.uniform(0, 3600)
		while not busy(start):
			start += 1800
		model, provider = rng.choices([(m, p) for m, p, _ in ROUTES], weights=[w for *_, w in ROUTES])[0]
		cwd = f"{W}/{project}"
		db.create_session(sid, "local", model=model, cwd=cwd, profile_name="default", git_repo_root=cwd)
		t = start
		exchanges = rng.randint(4, 10)
		for turn in range(exchanges):
			ask = title if turn == 0 else rng.choice(["Looks good, now add tests.", "Can you handle the edge case too?", "Run the checks again.", "Commit it with a clear message.", "Explain the trade-off briefly."])
			db.append_message(sid, "user", content=ask, timestamp=t)
			t += rng.uniform(120, 900)
			db.append_message(sid, "assistant", content=("Done. " + title + ". ") * rng.randint(3, 20), timestamp=t)
			t += rng.uniform(300, 1200)
		calls = exchanges * rng.randint(25, 60)
		# The high cache-read counts model long agent sessions that reread large contexts on each call.
		if provider == "openai-codex":
			usage = dict(input_tokens=rng.randint(2_500_000, 7_000_000), output_tokens=rng.randint(300_000, 950_000), cache_read_tokens=rng.randint(60_000_000, 175_000_000))
		else:
			usage = dict(input_tokens=rng.randint(2_000, 20_000), output_tokens=rng.randint(200_000, 600_000), cache_read_tokens=rng.randint(28_000_000, 85_000_000), cache_write_tokens=rng.randint(1_000_000, 3_000_000))
		db.update_token_counts(sid, model=model, billing_provider=provider, api_call_count=calls, source="local", **usage)
		with closing(sqlite3.connect(DB_PATH, timeout=30)) as conn, conn:
			conn.execute("UPDATE sessions SET started_at = ?, last_activity_at = ?, title = ?, title_source = 'auto' WHERE id = ?", (start, t, shown, sid))
			conn.execute("UPDATE session_model_usage SET first_seen = ?, last_seen = ? WHERE session_id = ?", (start, t, sid))
		db.set_session_archived(sid, True)
		created += 1
	print(f"created {created} sessions")


if __name__ == "__main__":
	main()
