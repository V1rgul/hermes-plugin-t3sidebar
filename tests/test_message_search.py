from contextlib import closing
from pathlib import Path
import sqlite3
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from test_backend import backend
from native_fixture import NativeWriter, native_fixture

search_module = backend.message_search
NativeStore = backend.native_store.NativeStore


class MessageSearch(unittest.TestCase):
	"""Invented sessions in a real Hermes store, so the trigram index and its triggers are Hermes's own."""

	def setUp(self):
		self.temp = tempfile.TemporaryDirectory(prefix="message-search-")
		self.addCleanup(self.temp.cleanup)
		self.db_path = Path(self.temp.name) / "state.db"
		with native_fixture(self.db_path) as db:
			db.create_session("rotate", "desktop")
			db.set_session_title("rotate", "Rotate Kibana token")
			db.append_message("rotate", "user", "The Kibana service token for the elastic user expired, rotate it.")
			db.append_message("rotate", "assistant", "Created a new token for the elastic user.")
			db.create_session("old", "desktop")
			db.set_session_title("old", "Index mapping")
			db.append_message("old", "assistant", "The elastic index template keeps speed as a float.")
			db.set_session_archived("old", True)
			# A compressed conversation: hits in either segment are one result that opens the live end.
			db.create_session("root", "desktop")
			db.append_message("root", "user", "Upgrade the elastic stack one node at a time.")
			db.append_message("root", "user", "plan a rollout", timestamp=1000)
			db.end_session("root", "compression")
			db.create_session("tip", "desktop", parent_session_id="root")
			db.set_session_title("tip", "Upgrade the stack")
			db.append_message("tip", "assistant", "Every elastic node now runs 9.2.")
			# Never listed by the sidebar, or not conversation text.
			db.create_session("job", "tool")
			db.append_message("job", "user", "elastic nightly job")
			db.create_session("secret", "desktop")
			db.append_message("secret", "user", "elastic hidden session")
			db.set_session_hidden("secret", True)
			db.append_message("rotate", "tool", "elastic tool output", tool_call_id="call-1")
			db.append_message("rotate", "user", "Continue where you left off on the elastic task.", display_kind="hidden")
			# Hermes's own user-role injections, tagged and, from older stores, untagged; a message sent mid-turn is the person's.
			db.append_message("rotate", "user", "[IMPORTANT: Background process proc_1 completed] elastic reindex", display_kind="process_complete")
			db.append_message("rotate", "user", "[IMPORTANT: Background process proc_2 completed] elastic snapshot")
			db.append_message("rotate", "user", "Also rotate the beats keystore", display_kind="steer")
			# Many typo hits against a single exact one.
			db.create_session("many", "desktop")
			for index in range(30):
				db.append_message("many", "user", f"token number {index}")
			db.create_session("exact", "desktop")
			db.append_message("exact", "user", "an old tokn typo")

	def search(self, query, vocabulary=None):
		with closing(NativeStore(self.db_path)) as store:
			lineage = store.store.lineage

			def ends(session_id):
				return (lineage.lineage(session_id) or (session_id,), lineage.tip(session_id))

			return search_module.search(store.connection, ends, query, vocabulary=vocabulary)

	def test_every_word_must_match_and_short_words_only_narrow(self):
		self.assertEqual({r["id"] for r in self.search("elastic")["results"]}, {"rotate", "old", "tip"})
		self.assertEqual([r["id"] for r in self.search("elastic token")["results"]], ["rotate"])
		# "it" is too short for the index but still has to appear in the message.
		self.assertEqual([r["id"] for r in self.search("elastic it")["results"]], ["rotate"])
		self.assertEqual(self.search("ki"), {"results": [], "truncated": False, "searchable": False, "expansions": {}})

	def test_a_path_segment_is_no_word_start(self):
		self.assertEqual(search_module._quality("cd /home/hermes/Git", "her"), 1)
		self.assertEqual(search_module._quality("open config.yaml", "yaml"), 1)
		self.assertEqual(search_module._quality("Hermes is up", "her"), 2)
		self.assertEqual(search_module._quality("ask her first", "her"), 3)
		text = "cd /home/hermes/Git " + "and more words " * 30 + "then ask her first"
		self.assertIn("ask her first", search_module._window(text, ["her"], 360)[0]["text"], "the snippet shows the occurrence that ranked it")

	def test_each_kind_of_match_lists_the_newest_first_whatever_its_hit_count(self):
		with closing(sqlite3.connect(self.db_path)) as connection, connection:
			# "many" has thirty whole-word "token" messages, older than rotate's single one.
			connection.execute("UPDATE messages SET timestamp = 1000 WHERE session_id = 'many'")
			connection.execute("UPDATE messages SET timestamp = 2000 WHERE session_id = 'rotate'")
		results = self.search("token")["results"]
		self.assertEqual([r["id"] for r in results][:2], ["rotate", "many"])
		self.assertEqual(results[0]["excerpts"][0]["timestamp"], 2000)

	def test_parts_of_words_match_and_whole_words_rank_first(self):
		self.assertEqual({r["id"] for r in self.search("lastic")["results"]}, {"rotate", "old", "tip"})
		self.assertEqual({r["excerpts"][0]["quality"] for r in self.search("lastic")["results"]}, {1})
		self.assertEqual({r["excerpts"][0]["quality"] for r in self.search("elastic")["results"]}, {3})

	def test_hidden_sessions_hidden_sources_and_tool_output_are_left_out(self):
		results = self.search("elastic")["results"]
		self.assertNotIn("job", {r["id"] for r in results})
		self.assertNotIn("secret", {r["id"] for r in results})
		self.assertEqual(self.search("output")["results"], [])
		self.assertEqual(self.search("left off")["results"], [], "model-only scaffolding the person never saw")
		self.assertEqual(self.search("reindex")["results"], [], "a tagged background notification")
		self.assertEqual(self.search("snapshot")["results"], [], "an untagged one from an older store")
		self.assertEqual([r["id"] for r in self.search("keystore")["results"]], ["rotate"], "a message sent mid-turn")

	def test_a_compressed_conversation_is_one_result_opening_its_live_end(self):
		result = next(r for r in self.search("elastic")["results"] if r["root"] == "root")
		self.assertEqual((result["id"], result["hits"], result["title"]), ("tip", 2, "Upgrade the stack"))

	def test_excerpts_rank_across_segments_without_capping_the_hit_count(self):
		with NativeWriter(self.db_path) as db:
			db.append_message("tip", "assistant", "second rollout", timestamp=2000)
			db.append_message("tip", "user", "rollouts", timestamp=4000)
			for index in range(6):
				db.append_message("tip", "assistant", f"preRollout {index}", timestamp=5000 + index)
		result, = self.search("rollout")["results"]
		self.assertEqual((result["root"], result["id"], result["hits"]), ("root", "tip", 9))
		excerpts = result["excerpts"]
		self.assertEqual([(e["text"], e["quality"], e["timestamp"], e["role"]) for e in excerpts[:5]], [
			("second rollout", 3, 2000, "assistant"), ("plan a rollout", 3, 1000, "user"), ("rollouts", 2, 4000, "user"),
			("preRollout 5", 1, 5005, "assistant"), ("preRollout 4", 1, 5004, "assistant")])
		self.assertEqual(len({e["message_id"] for e in excerpts}), 9)
		self.assertNotIn("message_id", result)

	def test_all_distinct_excerpts_survive_repeats_and_keep_the_best_message(self):
		with NativeWriter(self.db_path) as db:
			for index in range(22):
				db.append_message("tip", "assistant", f"phase {index} rollout", timestamp=2000 + index)
			# The newest duplicates alone fill a page, even though their whitespace or text beyond the cut varies.
			for index in range(23):
				db.append_message("tip", "assistant", "plan   a\nrollout", timestamp=3000 + index)
				db.append_message("tip", "user", "rollout " + "detail " * 50 + str(index), timestamp=4000 + index)
		result, = self.search("rollout")["results"]
		self.assertEqual(result["hits"], 69)
		excerpts = result["excerpts"]
		self.assertEqual(len(excerpts), 24)
		self.assertEqual([(e["timestamp"], e["role"]) for e in excerpts[:2]], [(4022, "user"), (3022, "assistant")])
		self.assertEqual(excerpts[1]["text"], "plan a\nrollout")
		self.assertEqual([e["text"] for e in excerpts[2:]], [f"phase {i} rollout" for i in reversed(range(22))])

	def test_equal_context_merges_even_when_both_visible_ends_differ(self):
		context = "before " * 8 + "beacon " + "after " * 10
		with NativeWriter(self.db_path) as db:
			db.append_message("tip", "user", "old " + context + "one", timestamp=1000)
			db.append_message("tip", "assistant", "new " + context.upper() + "two", timestamp=2000)
			db.append_message("tip", "user", context.replace("beacon", "beacon detected"), timestamp=1500)
		result, = self.search("beacon")["results"]
		self.assertEqual(result["hits"], 3)
		self.assertEqual([e["timestamp"] for e in result["excerpts"]], [2000, 1500])
		self.assertNotIn("distinct", result)

	def test_search_projects_cards_in_one_batch_with_session_activity_not_match_time(self):
		from hermes_cli import projects_db

		with closing(projects_db.connect(self.db_path.parent / "projects.db")) as catalog:
			projects_db.create_project(catalog, name="Tools", folders=["/repo"], icon="tools", color="#123456")
		with NativeWriter(self.db_path) as db:
			db.update_session_cwd("tip", "/repo/src")
			db.update_token_counts("root", input_tokens=100, output_tokens=20)
			db.update_token_counts("tip", input_tokens=200, output_tokens=30, model="model", billing_provider="anthropic")
			db.create_session("child", "subagent", parent_session_id="root", model_config={"_delegate_from": "root"})
			db.update_token_counts("child", input_tokens=300, output_tokens=40)
			db._conn.execute("UPDATE messages SET timestamp = 1000 WHERE session_id IN ('root', 'tip', 'old')")
			db.append_message("tip", "user", "Later unrelated work", timestamp=3000)
			db._conn.execute("UPDATE sessions SET last_activity_at = CASE id WHEN 'old' THEN 4000 ELSE 2000 END")
		with patch.object(backend, "open_session_db", side_effect=lambda profile: NativeStore(self.db_path)), \
			patch.object(backend, "VOCABULARIES", SimpleNamespace(get=lambda path: (None, "ready"))), \
			patch.object(backend, "card_rows", wraps=backend.card_rows) as cards, patch.object(NativeStore, "list_sessions_rich", side_effect=AssertionError("no rich paging")):
			results = {item["id"]: item for item in backend.native_message_search("exact", "elastic")["results"]}
		cards.assert_called_once()
		row = results["tip"]
		self.assertEqual((row["project"]["name"], row["project"]["icon"], row["project"]["color"]), ("Tools", "tools", "#123456"))
		self.assertEqual((row["provider"], row["input_tokens"], row["output_tokens"], row["total_tokens"]), ("anthropic", 600, 90, 690))
		self.assertEqual((row["excerpts"][0]["timestamp"], row["last_active"], results["old"]["last_active"]), (1000, 3000, 4000))
		self.assertNotIn("model_config", row)

	def test_a_compressed_conversation_is_named_and_archived_as_the_sidebar_lists_it(self):
		with closing(sqlite3.connect(self.db_path)) as connection, connection:
			connection.execute("UPDATE sessions SET title = NULL WHERE id = 'tip'")
			connection.execute("UPDATE sessions SET title = 'Elastic upgrade', archived = 1 WHERE id = 'root'")
		result = next(r for r in self.search("elastic")["results"] if r["root"] == "root")
		self.assertEqual((result["id"], result["title"], result["archived"]), ("tip", "Elastic upgrade", True))

	def test_results_carry_archive_state_title_and_a_snippet_around_the_match(self):
		results = {r["id"]: r for r in self.search("float")["results"]}
		self.assertEqual(results["old"]["archived"], True)
		self.assertEqual(results["old"]["title"], "Index mapping")
		self.assertIn("float", results["old"]["excerpts"][0]["text"])

	def test_window_keeps_lines_word_boundaries_and_open_spans(self):
		def window(text):
			return search_module._window(text, ["needle"], 360)[0]

		self.assertEqual(window("   needle   in\tthe\n  hay   \n\n\n   stack  "),
			{"text": "needle in the\nhay\n\nstack", "lead": False, "tail": False, "open": {}})
		long = "word " * 80 + "needle in here** " + "boundary " * 80
		cut = window("**bold " + long)
		self.assertTrue(cut["lead"] and cut["tail"])
		self.assertTrue(cut["text"].startswith("word ") and cut["text"].endswith("boundary"))
		self.assertIn("needle", cut["text"])
		self.assertLessEqual(len(cut["text"]), 360)
		self.assertEqual(cut["open"], {"code": False, "bold": True})
		self.assertEqual(window(r"\** `inside ** " + long)["open"], {"code": True, "bold": False})
		self.assertEqual(window("```py\n" + long)["open"], {"fence": True})
		self.assertEqual(window("```py\ncode\n```\n" + long)["open"], {})
		self.assertIn("needle", window("/path" * 80 + "/needle")["text"])

	def test_typos_find_vocabulary_words_and_rank_below_real_matches(self):
		with closing(sqlite3.connect(self.db_path.as_uri() + "?mode=ro", uri=True)) as connection:
			vocabulary = search_module.group_words(search_module.count_words(connection)[0])
		# "elastic" is in five messages; "speed" in one only, so it is no correction target.
		self.assertIn("elastic", {word for words in vocabulary.values() for word, _ in words})
		self.assertNotIn("speed", {word for words in vocabulary.values() for word, _ in words})
		found = self.search("elastik", vocabulary)
		self.assertEqual(found["expansions"], {"elastik": ["elastic"]})
		self.assertEqual({r["id"] for r in found["results"]}, {"rotate", "old", "tip"})
		self.assertEqual({r["excerpts"][0]["quality"] for r in found["results"]}, {search_module.TYPO_QUALITY})
		self.assertEqual(self.search("speeed", vocabulary)["results"], [])
		both = self.search("tokn elastic", vocabulary)
		self.assertEqual((both["expansions"], [r["id"] for r in both["results"]]), ({"tokn": ["token"]}, ["rotate"]))

	def test_accents_are_ignored_both_ways_and_rank_as_the_word_itself(self):
		with NativeWriter(self.db_path) as db:
			for session, texts in {"accented": ["Mon écran reste noir", "Les écrans et l'été"], "plain": ["Un ecran externe", "encore un ecran", "un ete chaud", "cet ete"], "accented-again": ["Quel écran ?", "un été"]}.items():
				db.create_session(session, "desktop")
				for text in texts:
					db.append_message(session, "user", text)
		with closing(sqlite3.connect(self.db_path.as_uri() + "?mode=ro", uri=True)) as connection:
			vocabulary = search_module.group_words(search_module.count_words(connection)[0])
		for query in ("ecran", "écran", "ete", "Été"):
			found = self.search(query, vocabulary)
			self.assertEqual({r["id"]: r["excerpts"][0]["quality"] for r in found["results"]}, {"accented": 3, "plain": 3, "accented-again": 3}, query)
		# A typo in a word typed without its accent is still one typo.
		near = {r["id"]: r["excerpts"][0]["quality"] for r in self.search("ecrsn", vocabulary)["results"]}
		self.assertEqual(near, dict.fromkeys(("accented", "plain", "accented-again"), search_module.TYPO_QUALITY))

	def test_korean_words_sharing_only_initial_consonants_do_not_match(self):
		self.assertEqual(search_module.accent_variants("강남역", {3: [("국내외", 2)]}), [])

	def test_the_excerpt_shows_the_match_that_ranked_it_rather_than_an_earlier_near_spelling(self):
		with NativeWriter(self.db_path) as db:
			db.create_session("state", "desktop")
			db.append_message("state", "user", "Il était tard. " + "mot " * 400 + "Voici l'état du serveur.")
		vocabulary = search_module.Vocabulary({4: [("état", 5)], 5: [("était", 9)]})
		found = self.search("etat", vocabulary)["results"][0]["excerpts"][0]
		self.assertEqual(found["quality"], 3)
		self.assertIn("l'état du", found["text"])
		with closing(NativeStore(self.db_path)) as store:
			self.assertIn("l'état du", search_module.excerpt(store.connection, found["message_id"], "etat", vocabulary)["text"])

	def test_an_exact_match_outranks_any_number_of_typo_matches(self):
		vocabulary = search_module.Vocabulary({5: [("token", 40)]})
		ranked = [r["id"] for r in self.search("tokn", vocabulary)["results"]]
		self.assertEqual(ranked[0], "exact")
		self.assertIn("many", ranked)

	def test_expansion_keeps_the_first_letter_and_allows_two_typos_from_eight_letters(self):
		vocabulary = {7: [("elastic", 9), ("plastic", 50)], 13: [("elasticsearch", 3)]}
		self.assertEqual(search_module.expand("elastik", vocabulary), ["elastic"])
		self.assertEqual(search_module.expand("elasticsaerch", vocabulary), ["elasticsearch"])
		self.assertEqual(search_module.expand("ela", vocabulary), [])

	def test_a_query_scans_each_vocabulary_once_and_a_rebuilt_one_afresh(self):
		class Counted(search_module.Vocabulary):
			scans = 0

			def items(self):
				self.scans += 1
				return super().items()

		first, rebuilt = Counted({5: [("token", 40)]}), Counted({5: [("tokyn", 40)]})
		found = self.search("tokn", first)
		self.assertEqual(found["expansions"], {"tokn": ["token"]})
		message_id = found["results"][0]["excerpts"][0]["message_id"]
		found["expansions"]["tokn"].append("spoiled")
		with closing(NativeStore(self.db_path)) as store:
			for _ in range(3):
				search_module.excerpt(store.connection, message_id, "tokn", first)
		self.assertEqual(self.search("tokn", first)["expansions"], {"tokn": ["token"]}, "a caller cannot change what is remembered")
		self.assertEqual(first.scans, 1)
		self.assertEqual(self.search("tokn", rebuilt)["expansions"], {"tokn": ["tokyn"]})
		for index in range(3 * search_module.REMEMBERED_WORDS):
			first.variants(f"tokn{index}")
		self.assertLessEqual(len(first._variants), search_module.REMEMBERED_WORDS)

	def test_the_vocabulary_builds_off_the_request_and_refreshes_when_old(self):
		now = [1000.0]
		vocabularies = search_module.Vocabularies(clock=lambda: now[0], max_age=60)

		def settle():
			# The build reads the store on its own thread; the store must outlive it.
			deadline = time.monotonic() + 10
			while any(entry["building"] for entry in vocabularies._entries.values()) and time.monotonic() < deadline:
				time.sleep(0.02)

		self.assertEqual(vocabularies.get(self.db_path), (None, "building"), "the first search does not wait for the build")
		settle()
		first, state = vocabularies.get(self.db_path)
		self.assertEqual(state, "ready")
		self.assertIn(7, first)
		with NativeWriter(self.db_path) as db:
			for _ in range(2):
				db.append_message("old", "user", "elastic freshword")
		counts = lambda vocabulary: {word: count for words in vocabulary.values() for word, count in words}  # noqa: E731
		now[0] += 61
		self.assertIs(vocabularies.get(self.db_path)[0], first, "an old vocabulary keeps serving while the next one builds")
		settle()
		second = counts(vocabularies.get(self.db_path)[0])
		self.assertEqual(second, {**counts(first), "freshword": 2, "elastic": counts(first)["elastic"] + 2}, "a refresh adds the new messages and counts none twice")

	def test_a_vocabulary_first_built_on_an_empty_history_counts_later_words_across_refreshes(self):
		path = Path(self.temp.name) / "empty" / "state.db"
		path.parent.mkdir()
		vocabularies, entry = search_module.Vocabularies(), {"words": None, "counts": search_module.Counter(), "last": 0, "built_at": None, "building": True}
		with NativeWriter(path) as db:
			db.create_session("only", "desktop")
			vocabularies._build(str(path), entry)
			for _ in range(2):
				db.append_message("only", "user", "novelty")
				vocabularies._build(str(path), entry)
		self.assertEqual(entry["words"], {7: [("novelty", 2)]})

	def test_a_failed_build_reports_unavailable_and_is_not_retried_by_every_poll(self):
		missing = Path(self.temp.name) / "missing.db"
		vocabularies = search_module.Vocabularies(clock=lambda: 1000.0, max_age=60)
		vocabularies.get(missing)
		deadline = time.monotonic() + 10
		while vocabularies._entries[str(missing.resolve())]["building"] and time.monotonic() < deadline:
			time.sleep(0.02)
		with patch.object(search_module.threading, "Thread") as thread:
			self.assertEqual(vocabularies.get(missing), (None, "unavailable"))
		thread.assert_not_called()

	def test_excerpt_route_scopes_the_wide_window_and_hides_non_conversation_rows(self):
		with NativeWriter(self.db_path) as db:
			for source in ("cron", "subagent"):
				db.create_session(source, source)
				db.append_message(source, "assistant", f"private {source} text")
			db.create_session("delegated", "desktop", parent_session_id="old", model_config={"_delegate_from": "old"})
			db.append_message("delegated", "assistant", "private delegated text")
			db.append_message("old", "assistant", "before " * 140 + "beacon " + "boundary " * 200)
			invisible = [row[0] for row in db._conn.execute("SELECT id FROM messages WHERE session_id IN ('job', 'secret', 'cron', 'subagent', 'delegated') OR role = 'tool' OR display_kind IN ('hidden', 'process_complete') OR content LIKE '[IMPORTANT:%'")]
		app = FastAPI()
		app.include_router(backend.create_router(self.db_path.parent / "metadata.sqlite3", profile_reader=lambda: "exact"))
		with TestClient(app) as client, patch.object(backend, "open_session_db", side_effect=lambda profile: NativeStore(self.db_path)), \
			patch.object(backend, "VOCABULARIES", SimpleNamespace(get=lambda path: (search_module.Vocabulary({6: [("beacon", 4)]}), "ready"))):
			line = client.get("/search?q=becon").json()["results"][0]["excerpts"][0]
			params = {"message_id": line["message_id"], "q": "becon", "profile": "exact"}
			wide = client.get("/search/excerpt", params=params).json()
			self.assertEqual(set(wide), {"text", "lead", "tail", "open"})
			self.assertTrue(wide["lead"] and wide["tail"])
			self.assertTrue(380 < wide["text"].index("beacon") <= 400)
			self.assertTrue(1180 < len(wide["text"]) <= 1200)
			self.assertTrue(wide["text"].endswith("boundary"))
			self.assertIn(line["text"], wide["text"])
			self.assertEqual(len(invisible), 9)
			for message_id in [*invisible, 999999]:
				response = client.get("/search/excerpt", params={**params, "message_id": message_id})
				self.assertEqual(response.status_code, 404, message_id)
			self.assertEqual(client.get("/search/excerpt", params={**params, "profile": "other"}).status_code, 422)
			self.assertEqual(client.get("/search/excerpt", params={**params, "extra": "1"}).status_code, 422)

	def test_the_route_answers_for_the_served_profile_only(self):
		app = FastAPI()
		app.include_router(backend.create_router(Path(self.temp.name) / "metadata.sqlite3", profile_reader=lambda: "exact"))
		client = TestClient(app)
		self.addCleanup(client.close)
		no_vocabulary = SimpleNamespace(get=lambda path: (None, "building"))
		with patch.object(backend, "open_session_db", side_effect=lambda profile: NativeStore(self.db_path)), patch.object(backend, "VOCABULARIES", no_vocabulary):
			response = client.get("/search", params={"q": "elastic token"})
			self.assertEqual(response.status_code, 200)
			body = response.json()
			self.assertEqual((body["profile"], body["query"]), ("exact", "elastic token"))
			self.assertEqual([r["id"] for r in body["results"]], ["rotate"])
			self.assertEqual(body["typos"], "building")
			self.assertEqual(client.get("/search", params={"q": "elastic", "profile": "other"}).status_code, 422)
			self.assertEqual(client.get("/search", params={"q": "elastic", "limit": "5"}).status_code, 422)
			self.assertEqual(client.get("/search", params={"q": "x" * 201}).status_code, 422)


if __name__ == "__main__":
	unittest.main()
