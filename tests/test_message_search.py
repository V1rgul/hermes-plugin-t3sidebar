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
from native_fixture import native_fixture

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
		self.assertIn("ask her first", search_module.snippet(text, ["her"]), "the snippet shows the occurrence that ranked it")

	def test_each_kind_of_match_lists_the_newest_first_whatever_its_hit_count(self):
		with closing(sqlite3.connect(self.db_path)) as connection, connection:
			# "many" has thirty whole-word "token" messages, older than rotate's single one.
			connection.execute("UPDATE messages SET timestamp = 1000 WHERE session_id = 'many'")
			connection.execute("UPDATE messages SET timestamp = 2000 WHERE session_id = 'rotate'")
		results = self.search("token")["results"]
		self.assertEqual([r["id"] for r in results][:2], ["rotate", "many"])
		self.assertEqual(results[0]["timestamp"], 2000)

	def test_parts_of_words_match_and_whole_words_rank_first(self):
		self.assertEqual({r["id"] for r in self.search("lastic")["results"]}, {"rotate", "old", "tip"})
		self.assertEqual({r["quality"] for r in self.search("lastic")["results"]}, {1})
		self.assertEqual({r["quality"] for r in self.search("elastic")["results"]}, {3})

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
		self.assertIn("float", results["old"]["snippet"])
		long = "word " * 80 + "needle at the end"
		self.assertTrue(search_module.snippet(long, ["needle"]).startswith("…"))
		self.assertIn("needle", search_module.snippet(long, ["needle"]))

	def test_typos_find_vocabulary_words_and_rank_below_real_matches(self):
		with closing(sqlite3.connect(self.db_path.as_uri() + "?mode=ro", uri=True)) as connection:
			vocabulary = search_module.build_vocabulary(connection)
		# "elastic" is in five messages; "speed" in one only, so it is no correction target.
		self.assertIn("elastic", {word for words in vocabulary.values() for word, _ in words})
		self.assertNotIn("speed", {word for words in vocabulary.values() for word, _ in words})
		found = self.search("elastik", vocabulary)
		self.assertEqual(found["expansions"], {"elastik": ["elastic"]})
		self.assertEqual({r["id"] for r in found["results"]}, {"rotate", "old", "tip"})
		self.assertEqual({r["quality"] for r in found["results"]}, {search_module.TYPO_QUALITY})
		self.assertEqual(self.search("speeed", vocabulary)["results"], [])
		both = self.search("tokn elastic", vocabulary)
		self.assertEqual((both["expansions"], [r["id"] for r in both["results"]]), ({"tokn": ["token"]}, ["rotate"]))

	def test_an_exact_match_outranks_any_number_of_typo_matches(self):
		vocabulary = {5: [("token", 40)]}
		ranked = [r["id"] for r in self.search("tokn", vocabulary)["results"]]
		self.assertEqual(ranked[0], "exact")
		self.assertIn("many", ranked)

	def test_expansion_keeps_the_first_letter_and_allows_two_typos_from_eight_letters(self):
		vocabulary = {7: [("elastic", 9), ("plastic", 50)], 13: [("elasticsearch", 3)]}
		self.assertEqual(search_module.expand("elastik", vocabulary), ["elastic"])
		self.assertEqual(search_module.expand("elasticsaerch", vocabulary), ["elasticsearch"])
		self.assertEqual(search_module.expand("ela", vocabulary), [])
		self.assertEqual(search_module.expand("elastik", None), [])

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
		now[0] += 61
		self.assertIs(vocabularies.get(self.db_path)[0], first, "an old vocabulary keeps serving while the next one builds")
		settle()
		self.assertIsNot(vocabularies.get(self.db_path)[0], first)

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
