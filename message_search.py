"""Message search for the sidebar's search column, over Hermes's trigram index.

The trigram index covers exactly the conversation text the column needs: Hermes leaves tool output, cron and subagent transcripts out of it, while its word index holds every tool result. A trigram MATCH of a quoted word is a case-insensitive substring match, so partial words ("worktre", "lastic") match without a prefix syntax.

Words shorter than three characters cannot use the index; they only narrow the rows the other words found, as in T3 Code.

Typos are caught by expanding each word into nearby words of the conversation vocabulary, then searching those too; such matches rank below real ones. Hermes's own word-index vocabulary is no use here: it holds millions of terms, mostly from tool output, and takes seconds to read.
"""
from collections import Counter
from pathlib import Path
import re
import sqlite3
import threading
import time

# The newest hits only: a common word otherwise reads tens of thousands of rows, and old matches rank low anyway.
CANDIDATE_LIMIT = 2000
SNIPPET_CHARS = 240
# Sources the sidebar never lists; the trigram index already leaves out cron and subagents.
HIDDEN_SOURCES = ("cron", "tool", "oneshot", "kanban", "subagent")
# Words the person or the agent wrote in a listed session. Hermes injects user-role messages of its own (background process and delegation results, model switches, resume prompts) and tags them with a display kind; of the tagged ones only a message sent mid-turn ("steer") and a refused one are the person's. Older stores left those injections untagged, so their fixed openings catch them.
INJECTED_PREFIXES = ("[IMPORTANT: Background process", "[ASYNC DELEGATION BATCH COMPLETE", "[CONTEXT COMPACTION", "[SYSTEM:")
VISIBLE_MESSAGES = ("m.role IN ('user', 'assistant') AND (m.active = 1 OR m.compacted = 1) "
	"AND (m.display_kind IS NULL OR m.display_kind IN ('steer', 'content_refused')) "
	+ "".join(f"AND m.content NOT LIKE '{prefix}%' " for prefix in INJECTED_PREFIXES)
	+ f"AND s.hidden = 0 AND s.source NOT IN ({','.join('?' * len(HIDDEN_SOURCES))})")
# Reading the conversation text takes seconds, so the vocabulary is rebuilt in the background at most this often, and only while searches happen.
VOCABULARY_MAX_AGE = 1800
# A word seen in one message only is mostly a typo itself or a one-off identifier, and keeping them would multiply the vocabulary by ten.
VOCABULARY_MIN_MESSAGES = 2
EXPANSIONS_PER_WORD = 4
TYPO_QUALITY = 0.5
_WORD = re.compile(r"\S+")
_VOCABULARY_WORD = re.compile(r"[^\W\d_]\w{2,29}")


def query_words(query):
	return [word.lower() for word in _WORD.findall(query or "")]


# Whole word, word start, anywhere. A path segment or file extension is no word start, or "her" would rank every /home/hermes path with the word itself. The snippet uses the same edges, so it shows the occurrence that ranked the result.
_EDGES = (r"(?<![\w/\\.]){}(?![\w/\\])", r"(?<![\w/\\.]){}", "{}")


def _quality(text, word):
	"""3 for a whole word, 2 for a word start, 1 for a substring, 0 when absent."""
	escaped = re.escape(word)
	for quality, edge in zip((3, 2, 1), _EDGES):
		if re.search(edge.format(escaped), text, re.IGNORECASE):
			return quality
	return 0


def _first_occurrence(text, words):
	for edge in _EDGES:
		found = [match.start() for word in words if (match := re.search(edge.format(re.escape(word)), text, re.IGNORECASE))]
		if found:
			return min(found)
	return 0


def snippet(text, words):
	flat = " ".join(text.split())
	first = _first_occurrence(flat, words)
	start = 0 if first < 60 else flat.rfind(" ", 0, first - 40) + 1
	cut = flat[start:start + SNIPPET_CHARS]
	return ("…" if start else "") + cut + ("…" if start + SNIPPET_CHARS < len(flat) else "")


def edit_distance(a, b, limit):
	"""Levenshtein distance, or limit + 1 as soon as it must exceed the limit."""
	if abs(len(a) - len(b)) > limit:
		return limit + 1
	previous = list(range(len(b) + 1))
	for i, ca in enumerate(a, 1):
		current = [i]
		for j, cb in enumerate(b, 1):
			current.append(min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (ca != cb)))
		if min(current) > limit:
			return limit + 1
		previous = current
	return previous[-1]


def build_vocabulary(connection):
	"""Conversation words seen in enough messages, as (word, message count) grouped by length."""
	counts = Counter()
	# The same rows the search reads; the trigram index's own source view is missing on stores that kept Hermes's older inline full-text layout.
	for (text,) in connection.execute(f"SELECT m.content FROM messages AS m JOIN sessions AS s ON s.id = m.session_id WHERE {VISIBLE_MESSAGES}", HIDDEN_SOURCES):
		if text:
			counts.update(set(_VOCABULARY_WORD.findall(text.lower())))
	by_length = {}
	for word, count in counts.most_common():
		if count < VOCABULARY_MIN_MESSAGES:
			break
		by_length.setdefault(len(word), []).append((word, count))
	return by_length


def expand(word, by_length):
	"""Up to a few vocabulary words one typo away (two from eight letters), keeping the first letter, which typos rarely change."""
	limit = 2 if len(word) >= 8 else 1 if len(word) >= 4 else 0
	if not limit or not by_length:
		return []
	found = []
	for length in range(len(word) - limit, len(word) + limit + 1):
		for candidate, count in by_length.get(length, ()):
			# A candidate holding the word is already a substring match.
			if candidate[0] != word[0] or word in candidate:
				continue
			distance = edit_distance(word, candidate, limit)
			if distance <= limit:
				found.append((distance, -count, candidate))
	return [candidate for _, _, candidate in sorted(found)[:EXPANSIONS_PER_WORD]]


class Vocabularies:
	"""One vocabulary per store, built on a background thread so no search waits for it."""

	def __init__(self, clock=time.time, max_age=VOCABULARY_MAX_AGE):
		self._clock, self._max_age = clock, max_age
		self._lock = threading.Lock()
		self._entries = {}

	def get(self, path):
		"""(vocabulary or None, "ready" | "building" | "unavailable"); starts a rebuild when it is missing or old."""
		key = str(Path(path).resolve())
		with self._lock:
			entry = self._entries.setdefault(key, {"words": None, "built_at": None, "building": False})
			stale = entry["built_at"] is None or self._clock() - entry["built_at"] > self._max_age
			if stale and not entry["building"]:
				entry["building"] = True
				threading.Thread(target=self._build, args=(key, entry), name="t3sidebar-vocabulary", daemon=True).start()
			words = entry["words"]
			return words, "ready" if words is not None else "building" if entry["building"] else "unavailable"

	def _build(self, key, entry):
		words = None
		try:
			connection = sqlite3.connect(Path(key).as_uri() + "?mode=ro", uri=True, timeout=30)
			try:
				words = build_vocabulary(connection)
			finally:
				connection.close()
		except sqlite3.Error:
			pass
		with self._lock:
			# A failed build keeps the previous vocabulary and waits as long as a good one before the next try, so polling clients do not restart it.
			entry["building"], entry["built_at"] = False, self._clock()
			if words is not None:
				entry["words"] = words


def _match_expression(indexed, expansions):
	def phrase(term):
		return '"' + term.replace('"', '""') + '"'
	groups = []
	for word in indexed:
		terms = [word, *expansions.get(word, ())]
		groups.append(phrase(word) if len(terms) == 1 else "(" + " OR ".join(phrase(term) for term in terms) + ")")
	return " AND ".join(groups)


def _word_quality(text, word, expansions):
	quality = _quality(text, word)
	if quality or not any(_quality(text, term) for term in expansions.get(word, ())):
		return quality
	return TYPO_QUALITY


def search(connection, lineage, query, limit=50, vocabulary=None):
	"""Sessions whose messages contain every word (or a near spelling of it), best first; `lineage` maps a session to its compression chain, root first, and its live tip."""
	words = query_words(query)
	indexed = [word for word in words if len(word) >= 3]
	if not indexed:
		return {"results": [], "truncated": False, "searchable": False, "expansions": {}}
	expansions = {word: terms for word in dict.fromkeys(indexed) if (terms := expand(word, vocabulary))}
	rows = connection.execute(
		"SELECT m.id, m.session_id, m.role, m.content, m.timestamp FROM messages_fts_trigram f "
		"JOIN messages AS m ON m.id = f.rowid JOIN sessions AS s ON s.id = m.session_id "
		f"WHERE messages_fts_trigram MATCH ? AND {VISIBLE_MESSAGES} "
		"ORDER BY f.rowid DESC LIMIT ?", (_match_expression(indexed, expansions), *HIDDEN_SOURCES, CANDIDATE_LIMIT)).fetchall()
	sessions = {}
	for message_id, session_id, role, content, timestamp in rows:
		text = content or ""
		qualities = [_word_quality(text, word, expansions) for word in words]
		if not all(qualities):
			continue
		chain, tip = lineage(session_id)
		quality = min(qualities)
		entry = sessions.setdefault(chain[0], {"root": chain[0], "id": tip, "chain": chain, "hits": 0, "best": None})
		entry["hits"] += 1
		# The session shows its best kind of match, its latest message of that kind.
		rank = (quality, timestamp or 0)
		if entry["best"] is None or rank > entry["best"][0]:
			entry["best"] = (rank, message_id, role, text, timestamp)
	ranked = []
	highlight = [*words, *(term for terms in expansions.values() for term in terms)]
	for entry in sessions.values():
		(quality, timestamp), message_id, role, text, _ = entry["best"]
		ranked.append(((quality, timestamp, entry["hits"]), entry["chain"], {"id": entry["id"], "root": entry["root"], "message_id": message_id, "role": role, "timestamp": timestamp,
			"hits": entry["hits"], "quality": quality, "snippet": snippet(text, highlight)}))
	# Kind of match first (whole word, word start, inside a word, near spelling), so a typo never outranks a real match; then the newest, as the sidebar orders sessions; the hit count only breaks ties.
	ranked.sort(key=lambda item: item[0], reverse=True)
	ranked = ranked[:limit]
	ids = list({session for _, chain, item in ranked for session in (*chain, item["id"])})
	meta = {}
	for start in range(0, len(ids), 500):
		chunk = ids[start:start + 500]
		marks = ",".join("?" * len(chunk))
		meta.update((row[0], row[1:]) for row in connection.execute(f"SELECT id, title, archived, cwd, source FROM sessions WHERE id IN ({marks})", chunk))
	results = []
	for _, chain, item in ranked:
		title, _, cwd, source = meta.get(item["id"], (None, 0, None, None))
		# As the sidebar lists a compressed conversation: archived by its root, named by the nearest titled segment.
		title = title or next((meta[s][0] for s in reversed(chain) if s in meta and meta[s][0]), None)
		archived = meta.get(item["root"], (None, 0))[1]
		results.append({**item, "title": title, "archived": bool(archived), "cwd": cwd, "source": source})
	return {"results": results, "truncated": len(rows) == CANDIDATE_LIMIT, "searchable": True, "expansions": expansions}
