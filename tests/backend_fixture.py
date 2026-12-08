# Import Hermes bootstrap before FastAPI so it can activate the managed dependencies.
import hermes_bootstrap  # noqa: F401
import argparse
import importlib.util
from pathlib import Path
import signal
import socket
import sys
import tempfile
import time
from contextlib import closing

from types import ModuleType
from fastapi import FastAPI
import uvicorn

root = Path(__file__).resolve().parents[1]
# Hermes bootstrap can relaunch through runpy without adding the script directory to sys.path.
sys.path.insert(0, str(root / "tests"))
from native_fixture import NativeWriter, native_fixture  # noqa: E402
spec = importlib.util.spec_from_file_location("hermes_t3sidebar_integration_backend", root / "dashboard/plugin_api.py")
assert spec is not None and spec.loader is not None
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)

parser = argparse.ArgumentParser()
parser.add_argument("seed", nargs="?", choices=("full", "drafts"), default="full")
drafts_only = parser.parse_args().seed == "drafts"

with tempfile.TemporaryDirectory(prefix="hermes-t3sidebar-http-") as directory:
	db_path = Path(directory) / "state.db"
	with closing(native_fixture(db_path)) as db:
		if not drafts_only:
			db.create_session("durable", "cli", cwd="/old-project")
			db.update_session_cwd("durable", "/old-project", git_branch="retained")
		for i in (1, 2) if drafts_only else range(500):
			db.create_session(f"recent-{i}", "cli", cwd="/recent")
		if not drafts_only:
			db.create_session("external-archived", "cli", cwd="/archived-project")
			db.set_session_archived("external-archived", True, notify=False)
	native = ModuleType("hermes_cli.web_server_sessions")
	def open_core_db(profile, *, read_only):
		assert profile == "default" and read_only is True
		return module.native_store.NativeStore(db_path)
	setattr(native, "_open_session_db_for_profile", open_core_db)
	def open_db(profile):
		assert profile == "default"
		return module.native_store.NativeStore(db_path)
	module.open_session_db = open_db
	module.session_db_path = lambda: db_path
	sys.modules[native.__name__] = native
	async def runtime_reader(request, profile):
		return {"sessions": [] if drafts_only else [{"session_key": "recent-0", "status": "waiting"}]}
	app = FastAPI()
	if not drafts_only:
		completion_store = module.CompletionStore(Path(directory) / "state.sqlite3")
		completion_store.record("durable", "fixture-offline-turn")
		@app.post("/fixture/complete")
		def complete(params: dict):
			# Production has no endpoint for creating Done.
			completion_store.record(params["session_id"], params["turn_id"])
			return {"ok": True}

	edits = []
	async def native_sidebar_edit(request, profile, session_id, kind, **fields):
		# Stand-in for core's authenticated PATCH /api/sessions/{id}.
		assert profile == "default" and kind == "archive" and type(fields["archived"]) is bool
		with closing(NativeWriter(db_path)) as writer:
			assert writer.set_session_archived(session_id, fields["archived"], notify=False)
		edits.append({"session_id": session_id, **fields})
		return {"ok": True, "session_id": session_id, "operation": "sidebar"}
	module.native_sidebar_edit = native_sidebar_edit

	@app.get("/fixture/edits")
	def native_edits():
		return edits

	# Waking a snooze needs the server's clock past wake_at; advancing it replaces a real wait that raced the request's own latency.
	skew = [0.0]
	fixture_epoch = time.time()
	def clock():
		return (fixture_epoch if drafts_only else time.time()) + skew[0]
	@app.post("/fixture/advance")
	def advance(params: dict):
		skew[0] += float(params["seconds"])
		return {"ok": True}

	# Without a path override, Limits reads the inherited home's plugin data.
	app.include_router(module.create_router(Path(directory) / "state.sqlite3", clock, profile_reader=lambda: "default", runtime_reader=runtime_reader, limits_path=Path(directory) / "usage-limits.sqlite3"), prefix="/api/plugins/hermes-t3sidebar")
	# Uvicorn re-raises the SIGTERM that stopped it once it has shut down; with the default handler that kills the process before this block removes its directory.
	signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
	with socket.socket() as listener:
		listener.bind(("127.0.0.1", 0))
		# Listening before announcing the port queues early connections until uvicorn accepts them, so clients need no retry loop.
		listener.listen()
		print(listener.getsockname()[1], flush=True)
		server = uvicorn.Server(uvicorn.Config(app, log_level="error", access_log=False))
		server.run(sockets=[listener])
