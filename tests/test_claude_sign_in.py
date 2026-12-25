"""Hermes's real sign-in endpoints drive a stand-in CLI: it prints a page, then waits for a code, as `claude auth login` does."""

import os
from pathlib import Path
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from test_backend import backend

PROVIDER = "claude-plugin"
PREFIX = "/usage/limits/sign-in"
PAGE = "https://claude.ai/oauth/authorize?x=1"
CLI = f"""#!{sys.executable}
import pathlib, sys, time
print("Open this page: {PAGE}\\nPaste code here if prompted > ", end="", flush=True)
for line in sys.stdin:
	if line.strip() == "good#code":
		pathlib.Path(__file__).with_name("signed-in").touch()
		sys.exit(0)
	print("Invalid code\\nPaste code here if prompted > ", end="", flush=True)
time.sleep(60)
"""


class ClaudeSignInTests(unittest.TestCase):
	def setUp(self):
		from hermes_cli import web_server_oauth
		from hermes_cli.web_routers import oauth, oauth_cli_login

		root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="t3-sign-in-")))
		self.enterContext(patch.dict(os.environ, {"HERMES_HOME": str(root)}))
		self.cli = root / "claude"
		self.cli.write_text(CLI, encoding="utf-8")
		self.cli.chmod(0o700)
		self.profile = SimpleNamespace(name=PROVIDER, auth_type="external_process", login_args=("auth", "login"), login_dir_env_var="")
		self.sessions = self.enterContext(patch.dict(web_server_oauth._oauth_sessions, clear=True))
		self.enterContext(patch.object(oauth, "_build_oauth_catalog", lambda: [{"id": PROVIDER, "flow": "external", "cli_command": "claude auth login"}]))
		self.enterContext(patch.object(oauth, "_require_token", lambda request: None))
		self.enterContext(patch.object(oauth_cli_login, "cli_login_profile", lambda provider: self.profile if provider == PROVIDER else None))
		self.enterContext(patch("hermes_cli.auth_external_process.external_process_command_and_path", lambda profile: ("claude", str(self.cli))))
		self.processes = []
		spawn = oauth_cli_login.spawn_owned

		def record(*args, **kwargs):
			self.processes.append(spawn(*args, **kwargs))
			return self.processes[-1]

		self.enterContext(patch.object(oauth_cli_login, "spawn_owned", record))
		self.addCleanup(self.stop_everything)
		self.serving = PROVIDER
		self.enterContext(patch.object(backend.usage_limits, "claude_code_provider", lambda symbols: self.serving))
		self.runs = []
		app = FastAPI()
		app.include_router(backend.create_router(root / "state.sqlite3", profile_reader=lambda: "default", limits_path=root / "limits.sqlite3",
			limits_sampler=lambda: SimpleNamespace(run_once=lambda: self.runs.append(1), status=lambda: None)))
		self.client = self.enterContext(TestClient(app))

	def stop_everything(self):
		for process in self.processes:
			if process.poll() is None:
				process.kill()
			process.wait(timeout=30)
		for thread in threading.enumerate():
			if thread.name.startswith("cli-login"):
				thread.join(30)
		for process in self.processes:
			process.stdin.close()
			process.stdout.close()

	def start(self):
		response = self.client.post(f"{PREFIX}?profile=default")
		self.assertEqual(response.status_code, 200, response.text)
		value = response.json()
		self.assertEqual(value["provider"], PROVIDER)
		return value["session"]

	def poll_until(self, session, done):
		deadline = time.monotonic() + 30
		while time.monotonic() < deadline:
			value = self.client.get(f"{PREFIX}/{PROVIDER}/{session}?wait=1").json()
			if done(value):
				return value
		self.fail(f"last state: {value}")

	def test_the_page_and_code_travel_through_hermes_and_the_limits_are_read_once_signed_in(self):
		session = self.start()
		state = self.poll_until(session, lambda value: value["auth_url"])
		self.assertEqual((state["auth_url"], state["status"], self.runs), (PAGE, "pending", []))
		code = f"{PREFIX}/{PROVIDER}/{session}/code"
		self.assertEqual(self.client.post(code, json={"code": "bad"}).json(), {"ok": True})
		self.assertEqual(self.poll_until(session, lambda value: value["message"])["message"], "Invalid code")
		self.assertEqual(self.client.post(code, json={"code": "good#code"}).status_code, 200)
		self.poll_until(session, lambda value: value["status"] == "approved")
		self.assertEqual((self.cli.with_name("signed-in").exists(), self.runs), (True, [1]))

	def test_cancelling_stops_the_cli(self):
		session = self.start()
		process = self.sessions[session]["_proc"]
		self.assertIsNone(process.poll())
		self.assertEqual(self.client.delete(f"{PREFIX}/{session}").json(), {"ok": True})
		self.assertNotEqual(process.wait(timeout=30), 0)

	def test_without_a_provider_that_runs_claude_code_no_other_sign_in_is_started(self):
		self.serving = "anthropic"
		response = self.client.post(PREFIX)
		self.assertEqual(response.status_code, 409)
		self.assertIn("claude auth login", response.json()["detail"])
		self.assertEqual(self.sessions, {})

	def test_a_code_is_one_line_and_belongs_to_a_known_session(self):
		session = self.start()
		for code in ("", "two\nlines", "good#code\n", "a b", 5):
			self.assertEqual(self.client.post(f"{PREFIX}/{PROVIDER}/{session}/code", json={"code": code}).status_code, 422, code)
		self.assertEqual(self.client.post(f"{PREFIX}/other/{session}/code", json={"code": "good#code"}).status_code, 400)
		self.assertEqual(self.client.get(f"{PREFIX}/{PROVIDER}/unknown").status_code, 404)
		self.assertEqual(self.client.post(f"{PREFIX}?profile=other").status_code, 422)
		self.client.delete(f"{PREFIX}/{session}")


if __name__ == "__main__":
	unittest.main()
