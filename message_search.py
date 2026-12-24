"""Message search for the sidebar's search column, over Hermes's trigram index.

The trigram index covers exactly the conversation text the column needs: Hermes leaves tool output, cron and subagent transcripts out of it, while its word index holds every tool result. A trigram MATCH of a quoted word is a case-insensitive substring match, so partial words ("worktre", "lastic") match without a prefix syntax.

Words shorter than three characters cannot use the index; they only narrow the rows the other words found, as in T3 Code.

The index is exact about accents, so each word is also searched under the accented or plain spellings the conversations use ("ecran", "écran"); those count as the word itself.

Typos are caught by expanding each word into nearby words of the conversation vocabulary, then searching those too; such matches rank below real ones. Hermes's own word-index vocabulary is no use here: it holds millions of terms, mostly from tool output, and takes seconds to read.
"""
from collections import Counter
from pathlib import Path
import re
import sqlite3
import threading
import time
import unicodedata

# The newest hits only: a common word otherwise reads tens of thousands of rows, and old matches rank low anyway.
CANDIDATE_LIMIT = 2000
# Match the native listing's trusted epoch window so a corrupt date cannot pin the session in the future.
_EPOCH_WINDOW = "BETWEEN 0 AND 4200000000"
SNIPPET_CHARS = 360
PASSAGE_CHARS = 1200
# Sources the sidebar never lists; the trigram index already leaves out cron and subagents.
HIDDEN_SOURCES = ("cron", "tool", "oneshot", "kanban", "subagent")
# Words the person or the agent wrote in a listed session. Hermes injects user-role messages of its own (background process and delegation results, model switches, resume prompts) and tags them with a display kind; of the tagged ones only a message sent mid-turn ("steer") and a refused one are the person's. Older stores left those injections untagged, so their fixed openings catch them.
INJECTED_PREFIXES = ("[IMPORTANT: Background process", "[ASYNC DELEGATION BATCH COMPLETE", "[CONTEXT COMPACTION", "[SYSTEM:")
VISIBLE_MESSAGES = ("m.role IN ('user', 'assistant') AND (m.active = 1 OR m.compacted = 1) "
	"AND (m.display_kind IS NULL OR m.display_kind IN ('steer', 'content_refused')) "
	+ "".join(f"AND m.content NOT LIKE '{prefix}%' " for prefix in INJECTED_PREFIXES)
	+ f"AND s.hidden = 0 AND s.source NOT IN ({','.join('?' * len(HIDDEN_SOURCES))}) "
	# A delegated child can carry its parent's source; Hermes's index leaves it out by this marker, and so must a lookup by message ID.
	"AND (CASE WHEN json_valid(s.model_config) THEN json_extract(s.model_config, '$._delegate_from') END) IS NULL")
# The first build reads the whole conversation text, which takes seconds; later ones read only newer messages. Both run in the background, at most this often, and only while searches happen.
VOCABULARY_MAX_AGE = 1800
# A word seen in one message only is mostly a typo itself or a one-off identifier, and keeping them would multiply the vocabulary by ten.
VOCABULARY_MIN_MESSAGES = 2
EXPANSIONS_PER_WORD = 4
# Hovering passages asks for the same query again and again; a few queries' worth of words is enough.
REMEMBERED_WORDS = 32
TYPO_QUALITY = 0.5
_WORD = re.compile(r"\S+")
_VOCABULARY_WORD = re.compile(r"[^\W\d_]\w{2,29}")


class _Unaccented(dict):
	"""A str.translate table filled on first use. One character for one, so a position in the folded text is a position in the original."""

	def __missing__(self, code):
		base, *marks = unicodedata.normalize("NFD", chr(code))
		# A Korean syllable decomposes into letters, not into a letter and its accents.
		self[code] = base if all(unicodedata.category(mark).startswith("M") for mark in marks) else chr(code)
		return self[code]


_UNACCENTED = _Unaccented()


def fold(text):
	return text if text.isascii() else text.translate(_UNACCENTED)


def query_words(query):
	return [word.lower() for word in _WORD.findall(query or "")]


# Whole word, word start, anywhere. A path segment or file extension is no word start, or "her" would rank every /home/hermes path with the word itself. The snippet uses the same edges, so it shows the occurrence that ranked the result.
_EDGES = (r"(?<![\w/\\.]){}(?![\w/\\])", r"(?<![\w/\\.]){}", "{}")


def _quality(text, *spellings):
	"""3 for a whole word, 2 for a word start, 1 for a substring, 0 when absent; the best of the spellings."""
	escaped = f"(?:{'|'.join(map(re.escape, spellings))})"
	for quality, edge in zip((3, 2, 1), _EDGES):
		if re.search(edge.format(escaped), text, re.IGNORECASE):
			return quality
	return 0


def _first_occurrence(text, *groups):
	for words in groups:
		for edge in _EDGES:
			found = [match.start() for word in words if (match := re.search(edge.format(re.escape(word)), text, re.IGNORECASE))]
			if found:
				return min(found)
	return 0


def _open_spans(prefix):
	if not prefix:
		return {}
	if prefix.count("```") and len(re.findall(r"^```", prefix, re.MULTILINE)) % 2:
		return {"fence": True}
	code = bold = False
	for marker in re.findall(r"\\.|`|\*\*", prefix.rpartition("\n")[2]):
		if marker == "`":
			code = not code
		elif marker == "**" and not code:
			bold = not bold
	return {"code": code, "bold": bold} if code or bold else {}


def _window(text, words, size, near=()):
	lines = (" ".join(line.split()) for line in text.splitlines())
	text = re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()
	first = _first_occurrence(text, words, near)
	start = max(0, first - size // 3)
	if start and not text[start - 1].isspace():
		# Leave room before the match even on an unbroken path.
		boundary = re.search(r"\s", text[start:first - 45])
		if boundary:
			start += boundary.end()
	# Preserve a real line start for the renderer even if the preceding paragraph was cut.
	if start and text[start - 1] == "\n":
		start -= 1
	end = start + size
	if end < len(text) and not text[end].isspace():
		space = max(text.rfind(" ", first, end), text.rfind("\n", first, end))
		if space > first:
			end = space
	return {"text": text[start:end].rstrip(), "lead": start > 0, "tail": end < len(text), "open": _open_spans(text[:start])}, first - start


class Vocabulary(dict):
	"""Words with their message counts, grouped by length. The variants found for recent words stay with it, so a rebuilt vocabulary starts without them."""

	def __init__(self, *groups):
		super().__init__(*groups)
		self._variants = {}

	def variants(self, word):
		found = self._variants.get(word)
		if found is None:
			found = (*accent_variants(word, self), *expand(word, self))
			# Parallel requests may compute a word twice or drop a fresh one; neither changes an answer.
			if len(self._variants) >= REMEMBERED_WORDS:
				self._variants.clear()
			self._variants[word] = found
		return found


def _expansions(words, vocabulary):
	if vocabulary is None:
		return {}
	return {word: [*terms] for word in dict.fromkeys(words) if (terms := vocabulary.variants(word))}


def _spellings(words, expansions):
	"""The words with their other accentuations, then their near spellings."""
	same, near = [*words], []
	for word in words:
		for term in expansions.get(word, ()):
			(same if fold(term) == fold(word) else near).append(term)
	return same, near


def excerpt(connection, message_id, query, vocabulary=None):
	row = connection.execute("SELECT m.content FROM messages m JOIN sessions s ON s.id = m.session_id "
		f"WHERE m.id = ? AND {VISIBLE_MESSAGES}", (message_id, *HIDDEN_SOURCES)).fetchone()
	if not row:
		return None
	words = query_words(query)
	same, near = _spellings(words, _expansions(words, vocabulary))
	return _window(row[0], same, PASSAGE_CHARS, near)[0]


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


def count_words(connection, after=0):
	"""How many visible messages past a row ID hold each word, and the last row ID read."""
	counts = Counter()
	# The same rows the search reads; the trigram index's own source view is missing on stores that kept Hermes's older inline full-text layout.
	for row_id, text in connection.execute(f"SELECT m.id, m.content FROM messages AS m JOIN sessions AS s ON s.id = m.session_id WHERE {VISIBLE_MESSAGES} AND m.id > ?", (*HIDDEN_SOURCES, after)):
		after = max(after, row_id)
		if text:
			counts.update(set(_VOCABULARY_WORD.findall(text.lower())))
	return counts, after


def group_words(counts):
	"""Words seen in enough messages, as (word, message count) grouped by length."""
	by_length = Vocabulary()
	for word, count in counts.most_common():
		if count < VOCABULARY_MIN_MESSAGES:
			break
		by_length.setdefault(len(word), []).append((word, count))
	return by_length


def accent_variants(word, by_length):
	"""The other accentuations of a word of three letters or more, inside longer words too, most frequent first."""
	if len(word) < 3:
		return []
	folded, plain, counts = fold(word), word.isascii(), Counter()
	for length, entries in by_length.items():
		if length < len(word):
			continue
		for candidate, count in entries:
			if plain and candidate.isascii():
				continue
			start = fold(candidate).find(folded)
			if start >= 0:
				counts[candidate[start:start + len(word)]] += count
	del counts[word]
	return [variant for variant, _ in counts.most_common()]


def expand(word, by_length):
	"""Up to a few vocabulary words one typo away (two from eight letters), keeping the first letter, which typos rarely change. Accents are no typo."""
	limit = 2 if len(word) >= 8 else 1 if len(word) >= 4 else 0
	if not limit:
		return []
	found, folded = [], fold(word)
	for length in range(len(word) - limit, len(word) + limit + 1):
		for candidate, count in by_length.get(length, ()):
			plain = fold(candidate)
			# A candidate holding the word is already a substring match.
			if plain[0] != folded[0] or folded in plain:
				continue
			distance = edit_distance(folded, plain, limit)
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
			entry = self._entries.setdefault(key, {"words": None, "counts": Counter(), "last": 0, "built_at": None, "building": False})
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
				counts, last = count_words(connection, entry["last"])
			finally:
				connection.close()
			if entry["words"] is None:
				# Most words of a whole history are seen once. Forgetting those keeps megabytes free; one that comes back needs two new messages to count.
				counts = Counter({word: count for word, count in counts.items() if count >= VOCABULARY_MIN_MESSAGES})
			entry["counts"].update(counts)
			entry["last"] = last
			words = group_words(entry["counts"])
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
	same, near = _spellings([word], expansions)
	return _quality(text, *same) or (TYPO_QUALITY if near and _quality(text, *near) else 0)


def search(connection, lineage, query, limit=50, vocabulary=None):
	"""Sessions whose messages contain every word (or a near spelling of it), best first; `lineage` maps a session to its compression chain, root first, and its live tip."""
	words = query_words(query)
	indexed = [word for word in words if len(word) >= 3]
	if not indexed:
		return {"results": [], "truncated": False, "searchable": False, "expansions": {}}
	expansions = _expansions(indexed, vocabulary)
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
		entry = sessions.setdefault(chain[0], {"root": chain[0], "id": tip, "chain": chain, "matches": []})
		entry["matches"].append((quality, timestamp or 0, message_id, role, text))
	# Only the best message ranks a session; extra hits break ties, never outrank a better or newer match.
	for item in sessions.values():
		item["matches"].sort(reverse=True)
	ranked = sorted(sessions.values(), key=lambda item: (*item["matches"][0][:2], len(item["matches"])), reverse=True)[:limit]
	ids = list({session for item in ranked for session in (*item["chain"], item["id"])})
	meta = {}
	for start in range(0, len(ids), 500):
		chunk = ids[start:start + 500]
		marks = ",".join("?" * len(chunk))
		# Native last_active uses the fresher of the tip's heartbeat and latest message, not necessarily a matching one.
		records = connection.execute(f"""
			SELECT s.id, s.title, s.archived, s.cwd, s.source,
				COALESCE((SELECT MAX(t) FROM (
					SELECT s.last_activity_at AS t UNION ALL
					SELECT MAX(m.timestamp) FROM messages m WHERE m.session_id = s.id AND m.timestamp {_EPOCH_WINDOW}
				) WHERE t {_EPOCH_WINDOW}), CASE WHEN s.started_at {_EPOCH_WINDOW} THEN s.started_at END)
			FROM sessions s WHERE s.id IN ({marks})
		""", chunk)
		meta.update((row[0], row[1:]) for row in records)
	results = []
	same, near = _spellings(words, expansions)
	for item in ranked:
		chain = item["chain"]
		title, _, cwd, source, last_active = meta.get(item["id"], (None,) * 5)
		# As the sidebar lists a compressed conversation: archived by its root, named by the nearest titled segment.
		title = title or next((meta[s][0] for s in reversed(chain) if s in meta and meta[s][0]), None)
		archived = meta.get(item["root"], (None, 0))[1]
		# Deduplicate the displayed text after ranking, so repeats neither displace older distinct excerpts nor lose their hits.
		excerpts, seen = [], set()
		for quality, timestamp, message_id, role, text in item["matches"]:
			preview, first = _window(text, same, SNIPPET_CHARS, near)
			context = preview["text"][max(0, first - 45):first + 45].lower().replace("\n", " ")
			if context in seen:
				continue
			seen.add(context)
			excerpts.append({"message_id": message_id, "role": role, "timestamp": timestamp, "quality": quality, **preview})
		results.append({"id": item["id"], "root": item["root"], "_lineage_ids": chain, "title": title, "archived": bool(archived),
			"cwd": cwd, "source": source, "last_active": last_active, "hits": len(item["matches"]), "excerpts": excerpts})
	return {"results": results, "truncated": len(rows) == CANDIDATE_LIMIT, "searchable": True, "expansions": expansions}
