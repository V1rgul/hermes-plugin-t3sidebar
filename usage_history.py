"""Hermes stores cumulative usage in `session_model_usage` without per-call timestamps, so historical bucket placement is approximate."""

import bisect
from collections import OrderedDict, defaultdict
import copy
from datetime import datetime, timedelta
from itertools import groupby
import math
from operator import itemgetter
from pathlib import Path
import re
import sqlite3
import threading
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


VALID_DAYS = frozenset({1, 7, 30, 90})
BUCKET_MINUTES = {1: 10, 7: 60, 30: 360, 90: 1440}
# Usage first/last call times can lag persisted assistant timestamps.
MATCH_SLACK_S = 120.0
SESSION_BATCH = 500
# Hermes treats Codex subscriptions as included; use OpenAI list prices for API-equivalent cost.
API_PROVIDER_FOR = {"openai-codex": "openai", "anthropic": "anthropic"}
TOKEN_CLASSES = ("input", "output", "cache_read", "cache_write")
INPUT_SIDE = ("input", "cache_read", "cache_write")
_FALLBACK_INTERNAL_SOURCES = ("kanban", "tool", "oneshot")
_NON_HUMAN_SOURCES = frozenset({"cron", "subagent"})
# Of the display kinds Hermes assigns to user-role rows, only `steer` is human input.
_HUMAN_DISPLAY_KINDS = frozenset({"steer"})
# Older Hermes stores contain synthetic user rows with NULL `display_kind`; only their headers identify them.
_SYNTHETIC_USER_PREFIX = re.compile(
	r"(?:\[IMPORTANT: Background process |\[IMPORTANT: You are running as a scheduled cron job"
	r"|\[CONTEXT COMPACTION|\[ASYNC DELEGATION |\[Your active task list was preserved"
	r"|\[Heartbeat — |\[STILL IN PROGRESS — |\[System: |\[System note: |\[SYSTEM: |\[Cronjob "
	r"|You've reached the maximum number of tool-calling iterations"
	r"|Coordinator handoff, not an additional answer"
	r"|\S \[[^\]\n]+\] @\S+ Kanban t_)"
)
# `clarify` and blocking delegation tool results end waits, not parent work.
_WAIT_TOOLS = frozenset({"clarify", "delegate_task"})
# Forks preserve copied message timestamps; the 20 s margin separates real first messages (up to 4 s before their session row in sampled data) from copies (at least 44 s earlier).
COPY_SLACK_S = 20.0
_USER_HEAD_CHARS = 160
_CACHE_LIMIT = 32
_PRICE_MEMO_LIMIT = 50000

_cache = OrderedDict()
_cache_lock = threading.Lock()
_price_memo = {}
_price_memo_lock = threading.Lock()
_LAYOUT_LIMIT = 20000
_layouts = OrderedDict()
_layout_lock = threading.Lock()


def clear_cache():
	with _cache_lock:
		_cache.clear()
	with _price_memo_lock:
		_price_memo.clear()
	with _layout_lock:
		_layouts.clear()


def history_payload(db_path, *, days, tz, now, pricing=None):
	if type(days) is not int or days not in VALID_DAYS:
		raise ValueError("days must be one of 1, 7, 30, 90")
	zone = _zone(tz)
	if isinstance(now, bool) or not isinstance(now, (int, float)) or not math.isfinite(now):
		raise ValueError("now must be a finite epoch timestamp")
	now = float(now)
	buckets, window_end = _buckets(days, zone, now)
	price = pricing if pricing is not None else _hermes_price
	db_key = str(Path(db_path).resolve())
	key = (db_key, days, tz, buckets[0], window_end, price)
	with _connect(db_path) as conn:
		# Read the cache marker and its payload from the same SQLite snapshot.
		conn.execute("BEGIN")
		try:
			tables = _tables(conn)
			marker = _change_marker(conn, tables)
			# Published cache entries are immutable, so the expensive copy can happen outside the shared lock.
			with _cache_lock:
				hit = _cache.get(key)
				if hit is not None and hit[0] == marker:
					_cache.move_to_end(key)
				else:
					hit = None
			if hit is not None:
				payload = copy.deepcopy(hit[1])
				payload["generated_at"] = now
				return payload
			payload = _compute(conn, tables, days, tz, now, buckets, window_end, price, db_key)
		finally:
			conn.rollback()
	snapshot = copy.deepcopy(payload)
	with _cache_lock:
		_cache[key] = (marker, snapshot)
		_cache.move_to_end(key)
		while len(_cache) > _CACHE_LIMIT:
			_cache.popitem(last=False)
	return payload


def _zone(tz):
	if type(tz) is not str or not tz or len(tz) > 128:
		raise ValueError("tz must be an IANA time zone name")
	try:
		return ZoneInfo(tz)
	except (ZoneInfoNotFoundError, ValueError, OSError) as error:
		raise ValueError(f"unknown time zone: {tz!r}") from error


def _buckets(days, zone, now):
	local_now = datetime.fromtimestamp(now, zone)
	step = BUCKET_MINUTES[days]
	if days == 1:
		# Floor in local time to keep half-hour zones aligned, then step in real time across DST.
		current = local_now.replace(minute=local_now.minute // step * step, second=0, microsecond=0).timestamp()
		count = 24 * 60 // step
		return [current - 60.0 * step * (count - 1 - index) for index in range(count)], current + 60.0 * step
	today = local_now.date()
	starts = []
	for index in range(days + 1):
		day = today - timedelta(days=days - 1 - index)
		for minute in range(0, 24 * 60 if index < days else 1, step):
			start = datetime(day.year, day.month, day.day, minute // 60, minute % 60, tzinfo=zone).timestamp()
			# A nonexistent local time in a DST gap can resolve onto or past a later step.
			if not starts or start > starts[-1]:
				starts.append(start)
	current = bisect.bisect_right(starts, now) - 1
	return starts[:current + 1], starts[current + 1]


def _connect(db_path):
	uri = Path(db_path).resolve().as_uri() + "?mode=ro"
	conn = sqlite3.connect(uri, uri=True, timeout=5.0, isolation_level=None, check_same_thread=False)
	conn.execute("PRAGMA query_only = 1")
	return _Closing(conn)


class _Closing:
	"""SQLite connection context managers do not close the connection."""

	def __init__(self, conn):
		self.conn = conn

	def __enter__(self):
		return self.conn

	def __exit__(self, *exc):
		self.conn.close()
		return False


def _tables(conn):
	return {name for (name,) in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}


def _change_marker(conn, tables):
	# `PRAGMA data_version` is only comparable on the same connection; each request opens a new one.
	marker = [tuple(sorted(tables & {"messages", "session_model_usage", "sessions"}))]
	if "messages" in tables:
		# Combining MAX and COUNT would scan every message even on cache hits; scalar subqueries keep both SQLite fast paths.
		marker.append(conn.execute("SELECT (SELECT MAX(id) FROM messages), (SELECT COUNT(*) FROM messages)").fetchone())
	if "session_model_usage" in tables:
		marker.append(conn.execute(
			"SELECT COUNT(*), MAX(last_seen), TOTAL(api_call_count), TOTAL(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens) FROM session_model_usage"
		).fetchone())
	if "sessions" in tables:
		marker.append(conn.execute("SELECT COUNT(*) FROM sessions").fetchone())
	return tuple(marker)


def _columns(conn, table):
	return {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}


def internal_listing_sources():
	try:
		from persistence.conversation.sessions import INTERNAL_LISTING_SOURCES
		return tuple(str(source) for source in INTERNAL_LISTING_SOURCES)
	except Exception:
		return _FALLBACK_INTERNAL_SOURCES


def _non_human_sources():
	return frozenset(internal_listing_sources()) | _NON_HUMAN_SOURCES


def is_human_user_row(display_kind, compressed_summary, head):
	if compressed_summary:
		return False
	if display_kind is not None and display_kind not in _HUMAN_DISPLAY_KINDS:
		return False
	return head is None or _SYNTHETIC_USER_PREFIX.match(head) is None


def api_provider(billing_provider):
	if not billing_provider:
		return None
	return API_PROVIDER_FOR.get(billing_provider, billing_provider)


def _hermes_price(provider, model, usage):
	if not provider or not model:
		return None
	calls = max(1, int(usage.get("request_count") or 1))
	# Context tiers apply to whole requests, not session totals; price the average call and multiply by the call count.
	average = tuple(int(round((usage.get(name) or 0) / calls)) for name in ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens"))
	memo_key = (provider, model, calls, average)
	with _price_memo_lock:
		if memo_key in _price_memo:
			return _price_memo[memo_key]
	try:
		from agent.usage_pricing import CanonicalUsage, estimate_usage_cost
		result = estimate_usage_cost(model, CanonicalUsage(
			input_tokens=average[0], output_tokens=average[1], cache_read_tokens=average[2],
			cache_write_tokens=average[3], reasoning_tokens=average[4], request_count=1,
		), provider=provider)
	except Exception:
		return None
	if result.amount_usd is None or result.status in ("unknown", "included"):
		value = None
	else:
		value = float(result.amount_usd) * calls
	with _price_memo_lock:
		if len(_price_memo) >= _PRICE_MEMO_LIMIT:
			_price_memo.clear()
		_price_memo[memo_key] = value
	return value


def _usage_dict(row, classes):
	usage = {"input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0, "cache_write_tokens": 0, "reasoning_tokens": 0, "request_count": max(1, row.calls)}
	for name in classes:
		usage[f"{name}_tokens"] = getattr(row, name)
	if "output" in classes:
		usage["reasoning_tokens"] = row.reasoning
	return usage


# Keep the probe below whole-request context tiers.
_PROBE_TOKENS = 1000


def _class_rates(price, provider, model, rates):
	key = (provider, model)
	if key in rates:
		return rates[key]
	empty = {"input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0, "cache_write_tokens": 0, "reasoning_tokens": 0, "request_count": 1}
	# Subtract the flat request fee so it cannot skew the token-class proportions.
	base = price(provider, model, empty)
	result = None
	if base is not None:
		result = {}
		for name in TOKEN_CLASSES:
			value = price(provider, model, {**empty, f"{name}_tokens": _PROBE_TOKENS})
			if value is None:
				result = None
				break
			result[name] = max(0.0, (float(value) - float(base)) / _PROBE_TOKENS)
	rates[key] = result
	return result


def row_class_costs(price, provider, row, rates=None):
	rates = {} if rates is None else rates
	costs = dict.fromkeys(TOKEN_CLASSES, 0.0)
	total = price(provider, row.model, _usage_dict(row, TOKEN_CLASSES))
	if total is None:
		return costs, False
	total = max(0.0, float(total))
	present = [name for name in TOKEN_CLASSES if getattr(row, name) > 0]
	if not present:
		# Attribute flat request fees to input.
		costs["input"] = total
		return costs, True
	if len(present) == 1 or total == 0.0:
		costs[present[0]] = total
		return costs, True
	# Token-class probes supply proportions only; allocating the whole-row price preserves totals under nonlinear tiers.
	unit = _class_rates(price, provider, row.model, rates)
	weights = {name: getattr(row, name) * unit[name] for name in present} if unit else {}
	if sum(weights.values()) <= 0.0:
		weights = {name: float(getattr(row, name)) for name in present}
	scale = total / sum(weights.values())
	for name, weight in weights.items():
		costs[name] = weight * scale
	return costs, True


_ROW_COLUMNS = "session_id, model, billing_provider, task, api_call_count, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, first_seen, last_seen"


class _Row:
	__slots__ = ("session_id", "model", "provider", "task", "calls", "input", "output", "cache_read", "cache_write", "reasoning", "first_seen", "last_seen")

	def __init__(self, record):
		(self.session_id, model, provider, task, calls, self.input, self.output, self.cache_read, self.cache_write, self.reasoning, self.first_seen, self.last_seen) = record
		self.model = model or "unknown"
		self.provider = provider or ""
		self.task = task or ""
		self.calls = max(0, int(calls or 0))
		for name in ("input", "output", "cache_read", "cache_write", "reasoning"):
			setattr(self, name, max(0, int(getattr(self, name) or 0)))

	@property
	def tokens(self):
		return self.input + self.output + self.cache_read + self.cache_write

	@property
	def signature(self):
		return (self.model, self.provider, self.task, self.calls, self.input, self.output, self.cache_read, self.cache_write, self.reasoning, self.first_seen, self.last_seen)


class _Series:
	__slots__ = ("values", "user_messages", "agent_seconds")

	def __init__(self, width):
		self.values = {name: [0.0] * width for name in (*TOKEN_CLASSES, "reasoning", "cost_usd")}
		self.user_messages = [0] * width
		self.agent_seconds = [0.0] * width


def _even_points(row):
	count = max(1, row.calls)
	first, last = row.first_seen, row.last_seen
	if count == 1 or last <= first:
		return [last] * count
	step = (last - first) / (count - 1)
	return [first + step * index for index in range(count)]


def _compute(conn, tables, days, tz, now, buckets, window_end, price, db_key):
	width = len(buckets)
	start = buckets[0]
	series = {}
	missing = set()
	rates = {}
	user_owner = {}
	agent_spans = []

	def bucket_of(timestamp):
		if timestamp < start or timestamp >= window_end:
			return None
		return bisect.bisect_right(buckets, timestamp) - 1

	def series_for(row):
		key = (row.provider, row.model)
		if key not in series:
			series[key] = _Series(width)
		return series[key]

	def add_row(row, times, in_shares, out_shares):
		in_window = [(bucket_of(timestamp), index) for index, timestamp in enumerate(times)]
		in_window = [(bucket, index) for bucket, index in in_window if bucket is not None]
		if not in_window:
			return
		costs, priced = row_class_costs(price, api_provider(row.provider), row, rates)
		if not priced and row.tokens:
			missing.add(f"{row.provider or 'unknown'}/{row.model}")
		target = series_for(row).values
		for bucket, index in in_window:
			share = in_shares[index]
			for name in INPUT_SIDE:
				target[name][bucket] += getattr(row, name) * share
				target["cost_usd"][bucket] += costs[name] * share
			share = out_shares[index]
			target["output"][bucket] += row.output * share
			target["reasoning"][bucket] += row.reasoning * share
			target["cost_usd"][bucket] += costs["output"] * share

	def add_users(users, rows):
		for timestamp, size, owner, delay in users:
			bucket = bucket_of(timestamp)
			if bucket is None:
				continue
			# Forks copy user timestamps and text verbatim; the earliest reply is the best evidence of which model answered the original.
			identity = (timestamp, size)
			if identity not in user_owner or delay < user_owner[identity][0]:
				user_owner[identity] = (delay, bucket, rows[owner])

	def add_agents(spans, rows):
		for begin, end, owner in spans:
			low, high = max(begin, start), min(end, window_end)
			if high <= low:
				continue
			agent_spans.append((low, high, rows[owner].provider, rows[owner].model))
			target = series_for(rows[owner]).agent_seconds
			index = bisect.bisect_right(buckets, low) - 1
			while low < high:
				edge = min(high, buckets[index + 1] if index + 1 < width else window_end)
				target[index] += edge - low
				low, index = edge, index + 1

	if {"session_model_usage", "messages", "sessions"} <= tables:
		# Read full sessions so calls crossing the window start still have their full context weights.
		session_ids = [session_id for (session_id,) in conn.execute(
			"SELECT DISTINCT session_id FROM session_model_usage WHERE first_seen IS NOT NULL AND last_seen IS NOT NULL AND last_seen >= ? AND first_seen <= ? ORDER BY session_id",
			(start - MATCH_SLACK_S, now),
		)]
		non_human = _non_human_sources()
		message_query, sources_query = _message_query(conn), _sources_query(conn)
		for offset in range(0, len(session_ids), SESSION_BATCH):
			batch = session_ids[offset:offset + SESSION_BATCH]
			for rows, layout in _session_layouts(conn, db_key, batch, non_human, message_query, sources_query):
				for row, (times, in_shares, out_shares) in zip(rows, layout[0]):
					add_row(row, times, in_shares, out_shares)
				add_users(layout[1], rows)
				add_agents(layout[2], rows)
		for _, bucket, row in user_owner.values():
			series_for(row).user_messages[bucket] += 1

	return _render(days, tz, now, buckets, window_end, series, missing, agent_spans)


def _message_query(conn):
	columns = _columns(conn, "messages")
	# SQLite can read `octet_length` from the row header; `LENGTH` pages in and decodes each prompt.
	size = "octet_length" if sqlite3.sqlite_version_info >= (3, 43, 0) else "LENGTH"
	reasoning = f"COALESCE({size}(reasoning), 0)" if "reasoning" in columns else "0"
	if "reasoning_content" in columns:
		# Hermes mirrors reasoning into both columns; summing would double-count it.
		reasoning = f"MAX({reasoning}, COALESCE({size}(reasoning_content), 0))"
	tool_calls = f"COALESCE({size}(tool_calls), 0)" if "tool_calls" in columns else "0"
	display_kind = "display_kind" if "display_kind" in columns else "NULL"
	compressed = "_compressed_summary" if "_compressed_summary" in columns else "0"
	tool_name = "tool_name" if "tool_name" in columns else "NULL"
	return (
		f"SELECT session_id, role, timestamp, COALESCE({size}(content), 0) + {tool_calls} + {reasoning},"
		f" CASE WHEN role = 'user' THEN {display_kind} END, CASE WHEN role = 'user' THEN {compressed} END,"
		f" CASE WHEN role = 'user' THEN substr(content, 1, {_USER_HEAD_CHARS}) END, CASE WHEN role = 'tool' THEN {tool_name} END"
		" FROM messages WHERE session_id IN ({}) AND timestamp IS NOT NULL ORDER BY session_id, timestamp, id"
	)


def _sources_query(conn):
	# Delegated runs can inherit an interactive source, so source alone cannot identify human prompts.
	delegated = "CASE WHEN json_valid(model_config) THEN json_extract(model_config, '$._delegate_from') IS NOT NULL ELSE 0 END" if "model_config" in _columns(conn, "sessions") else "0"
	return f"SELECT id, source, {delegated}, started_at FROM sessions WHERE id IN ({{}})"


def _session_layouts(conn, db_key, batch, non_human, message_query, sources_query):
	"""Cache placements across windows so a poll need not reread messages for unchanged sessions."""
	placeholders = ",".join("?" * len(batch))
	rows_by_session = defaultdict(list)
	for record in conn.execute(f"SELECT {_ROW_COLUMNS} FROM session_model_usage WHERE session_id IN ({placeholders}) AND first_seen IS NOT NULL AND last_seen IS NOT NULL ORDER BY session_id, task, model, billing_provider, billing_base_url, billing_mode", batch):
		rows_by_session[record[0]].append(_Row(record))
	sources = {session_id: (source, bool(flag), started) for session_id, source, flag, started in conn.execute(sources_query.format(placeholders), batch)}
	markers = {session_id: (top, count) for session_id, top, count in conn.execute(f"SELECT session_id, MAX(id), COUNT(*) FROM messages WHERE session_id IN ({placeholders}) GROUP BY session_id", batch)}
	signatures = {}
	layouts = {}
	stale = []
	with _layout_lock:
		for session_id in batch:
			human = session_id in sources and sources[session_id][0] not in non_human and not sources[session_id][1]
			started = sources[session_id][2] if session_id in sources else None
			signature = (markers.get(session_id), human, tuple(row.signature for row in rows_by_session[session_id]), started)
			signatures[session_id] = signature
			hit = _layouts.get((db_key, session_id))
			if hit is not None and hit[0] == signature:
				layouts[session_id] = hit[1]
			else:
				stale.append(session_id)
	if stale:
		def rebuild(session_id, messages):
			_, human, _, started = signatures[session_id]
			layouts[session_id] = _layout(rows_by_session[session_id], messages, human, started)

		cursor = conn.execute(message_query.format(",".join("?" * len(stale))), stale)
		for session_id, group in groupby(cursor, itemgetter(0)):
			rebuild(session_id, (record[1:] for record in group))
		# Usage without timestamped messages still needs evenly spaced placements.
		for session_id in stale:
			if session_id not in layouts:
				rebuild(session_id, ())
		with _layout_lock:
			# Evict by last rebuild, not by reads that revisit the whole window on each poll.
			for session_id in stale:
				key = (db_key, session_id)
				_layouts[key] = (signatures[session_id], layouts[session_id])
				_layouts.move_to_end(key)
			while len(_layouts) > _LAYOUT_LIMIT:
				_layouts.popitem(last=False)
	for session_id in batch:
		if rows_by_session[session_id]:
			yield rows_by_session[session_id], layouts[session_id]


def _layout(rows, messages, human, started=None):
	# In-place compaction can rewrite the same messages under new row IDs.
	timestamps = []
	prefix = [0]
	calls = []
	users = []
	spans = []
	seen = set()
	own = started - COPY_SLACK_S if isinstance(started, (int, float)) else -math.inf
	for role, timestamp, size, display_kind, compressed, head, tool in messages:
		identity = (role, timestamp, size)
		if identity in seen:
			continue
		seen.add(identity)
		if role == "assistant":
			calls.append((timestamp, size, prefix[bisect.bisect_left(timestamps, timestamp)]))
		elif role == "user" and human and is_human_user_row(display_kind, compressed, head):
			users.append((timestamp, size))
		if timestamps and (role != "user" or display_kind == "steer") and tool not in _WAIT_TOOLS:
			begin = max(timestamps[-1], own)
			if timestamp > begin:
				spans.append((begin, timestamp))
		timestamps.append(timestamp)
		prefix.append(prefix[-1] + size)
	call_times = [timestamp for timestamp, _, _ in calls]
	placements = []
	for row in rows:
		matched = []
		if not row.task:
			low = bisect.bisect_left(call_times, row.first_seen - MATCH_SLACK_S)
			high = bisect.bisect_right(call_times, row.last_seen + MATCH_SLACK_S)
			matched = calls[low:high]
		if matched:
			times = [timestamp for timestamp, _, _ in matched]
			in_weights = [context + 1 for _, _, context in matched]
			out_weights = [size + 1 for _, size, _ in matched]
			in_total = sum(in_weights)
			out_total = sum(out_weights)
			placements.append((times, [weight / in_total for weight in in_weights], [weight / out_total for weight in out_weights]))
		else:
			times = _even_points(row)
			shares = [1.0 / len(times)] * len(times)
			placements.append((times, shares, shares))
	owned = []
	agents = []
	if rows:
		candidates = [index for index, row in enumerate(rows) if not row.task] or list(range(len(rows)))
		dominant = max(candidates, key=lambda index: (rows[index].tokens, rows[index].last_seen))
		for timestamp, size in users:
			index = bisect.bisect_right(call_times, timestamp)
			if index < len(call_times):
				owned.append((timestamp, size, _owner_at(rows, candidates, call_times[index]), call_times[index] - timestamp))
			else:
				owned.append((timestamp, size, dominant, math.inf))
		owners = {}
		for begin, end in spans:
			index = min(bisect.bisect_left(call_times, end), len(call_times) - 1)
			if index < 0:
				owner = dominant
			elif index in owners:
				owner = owners[index]
			else:
				owner = owners[index] = _owner_at(rows, candidates, call_times[index])
			if agents and agents[-1][1] == begin and agents[-1][2] == owner:
				agents[-1] = (agents[-1][0], end, owner)
			else:
				agents.append((begin, end, owner))
	return placements, owned, agents


def _owner_at(rows, candidates, timestamp):
	def rank(index):
		row = rows[index]
		if row.first_seen <= timestamp <= row.last_seen:
			distance = 0.0
		else:
			distance = min(abs(timestamp - row.first_seen), abs(timestamp - row.last_seen))
		return (distance, -row.tokens)
	return min(candidates, key=rank)


def _round_preserving_sum(values):
	floors = [math.floor(value) for value in values]
	shortfall = int(round(sum(values))) - sum(floors)
	if shortfall > 0:
		order = sorted(range(len(values)), key=lambda index: values[index] - floors[index], reverse=True)
		for index in order[:shortfall]:
			floors[index] += 1
	return [int(value) for value in floors]


def _agent_peaks(spans, buckets):
	"""Most agents running at once in each bucket, per provider, per model and in total: peaks do not add up across series."""
	width = len(buckets)
	ids = {}
	pairs = {}
	events = []
	for begin, end, provider, model in spans:
		pair = pairs.get((provider, model))
		if pair is None:
			pair = pairs[(provider, model)] = (ids.setdefault(("provider", provider or "unknown"), len(ids)), ids.setdefault(("model", model), len(ids)))
		events.append((begin, 1, pair))
		events.append((end, -1, pair))
	if not events:
		return {}
	# Ends sort before starts at the same instant, so a run starting as another ends adds no overlap.
	events.sort()
	total = len(ids)
	levels = [0] * (total + 1)
	peaks = [[0] * width for _ in levels]
	bucket = 0
	edge = buckets[1] if width > 1 else math.inf
	for when, delta, (provider, model) in events:
		# A level carried across a bucket edge counts in the new bucket only if it lasts past the edge: ends at the edge are applied first.
		while when > edge or delta > 0 and when == edge:
			bucket += 1
			edge = buckets[bucket + 1] if bucket + 1 < width else math.inf
			for index, level in enumerate(levels):
				if level > peaks[index][bucket]:
					peaks[index][bucket] = level
		first = levels[provider] = levels[provider] + delta
		second = levels[model] = levels[model] + delta
		third = levels[total] = levels[total] + delta
		if delta > 0:
			for index, level in ((provider, first), (model, second), (total, third)):
				if level > peaks[index][bucket]:
					peaks[index][bucket] = level
	result = {key: peaks[index] for key, index in ids.items()}
	result[("total", None)] = peaks[total]
	return result


def _render(days, tz, now, buckets, window_end, series, missing, agent_spans=()):
	width = len(buckets)
	models = {}
	providers = {}
	fields = ("tokens", *TOKEN_CLASSES, "reasoning", "user_messages")
	# The chart reports average concurrency over the full bucket, even while the bucket is still in progress.
	lengths = [end - begin for begin, end in zip(buckets, [*buckets[1:], window_end])]

	def empty(key, label, provider, model):
		return {"key": key, "label": label, "provider": provider, "model": model, **{name: [0] * width for name in fields}, "cost_usd": [0.0] * width, "agents": [0.0] * width}

	for (provider, model), data in series.items():
		arrays = {name: _round_preserving_sum([max(0.0, value) for value in data.values[name]]) for name in (*TOKEN_CLASSES, "reasoning")}
		arrays["tokens"] = [sum(arrays[name][index] for name in TOKEN_CLASSES) for index in range(width)]
		cost = [max(0.0, value) for value in data.values["cost_usd"]]
		users = list(data.user_messages)
		agents = [seconds / length if length > 0 else 0.0 for seconds, length in zip(data.agent_seconds, lengths)]
		if not any(arrays["tokens"]) and not any(users) and not any(round(value, 6) for value in cost) and not any(agents):
			continue
		label = provider or "unknown"
		entry = {**arrays, "cost_usd": cost, "user_messages": users, "agents": agents}
		# Aggregate already-rounded provider/model pairs so both views agree to the token.
		if model not in models:
			models[model] = empty(model, model, label, model)
		model_bucket = models[model]
		if model_bucket["provider"] != label:
			model_bucket["provider"] = None
		if label not in providers:
			providers[label] = empty(label, label, label, None)
		for bucket in (model_bucket, providers[label]):
			for name in fields:
				bucket[name] = [left + right for left, right in zip(bucket[name], entry[name])]
			for name in ("cost_usd", "agents"):
				bucket[name] = [left + right for left, right in zip(bucket[name], entry[name])]
	by_model = list(models.values())
	by_provider = list(providers.values())
	for entry in (*by_model, *by_provider):
		entry["cost_usd"] = [round(value, 6) for value in entry["cost_usd"]]
		# Six decimals preserve subsecond runs even in a daily bucket.
		entry["agents"] = [round(value, 6) for value in entry["agents"]]

	def order(entry):
		return (-sum(entry["tokens"]), entry["key"])

	peaks = _agent_peaks(agent_spans, buckets)
	for kind, entries in (("model", by_model), ("provider", by_provider)):
		for entry in entries:
			entry["agents_peak"] = peaks.get((kind, entry["key"]), [0] * width)

	by_model.sort(key=order)
	by_provider.sort(key=order)
	return {
		"generated_at": now,
		"days": days,
		"tz": tz,
		"resolution": f"{BUCKET_MINUTES[days]}m",
		# This is nominal; on DST changes clients must use the actual UTC bucket edges.
		"bucket_minutes": BUCKET_MINUTES[days],
		"buckets": [int(round(value)) for value in buckets],
		"window_end": int(round(window_end)),
		"by_provider": by_provider,
		"by_model": by_model,
		"agents_peak": peaks.get(("total", None), [0] * width),
		"totals": {
			"tokens": sum(sum(entry["tokens"]) for entry in by_provider),
			"cost_usd": round(sum(sum(entry["cost_usd"]) for entry in by_provider), 6),
			"user_messages": sum(sum(entry["user_messages"]) for entry in by_provider),
		},
		"pricing_missing": sorted(missing),
		"approximate": True,
	}
