"""Loopback-only integration fixture; never used by the installed plugin."""
# First Hermes import, as in `npm run test:backend`: it activates Hermes's managed dependency environment, without which Hermes's storage interface and fastapi do not import.
import hermes_bootstrap  # noqa: F401
import importlib.util
from pathlib import Path
import socket
import sys
import tempfile
from contextlib import closing

from types import ModuleType
from fastapi import FastAPI
import uvicorn

root = Path(__file__).resolve().parents[1]
# hermes_bootstrap may relaunch this script through runpy, which does not put the script's own folder on the path.
sys.path.insert(0, str(root / "tests"))
from native_fixture import NativeWriter, native_fixture  # noqa: E402
spec = importlib.util.spec_from_file_location("hermes_t3sidebar_integration_backend", root / "dashboard/plugin_api.py")
assert spec is not None and spec.loader is not None
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)

with tempfile.TemporaryDirectory(prefix="hermes-t3sidebar-http-") as directory:
	# Only this temporary native history is reachable by the native listing adapter.
	db_path = Path(directory) / "state.db"
	with closing(native_fixture(db_path)) as db:
		db.create_session("durable", "cli", cwd="/old-project")
		db.update_session_cwd("durable", "/old-project", git_branch="retained")
		for i in range(500):
			db.create_session(f"recent-{i}", "cli", cwd="/recent")
		db.create_session("external-archived", "cli", cwd="/archived-project")
		db.set_session_archived("external-archived", True, notify=False)
	native = ModuleType("hermes_cli.web_server_sessions")
	def open_core_db(profile, *, read_only):
		# Core's own seam still takes the access mode; the plugin never calls it.
		assert profile == "default" and read_only is True
		return module.native_store.NativeStore(db_path)
	setattr(native, "_open_session_db_for_profile", open_core_db)
	def open_db(profile):
		assert profile == "default"
		return module.native_store.NativeStore(db_path)
	module.open_session_db = open_db
	# Routes that need only the store's location (the drafts' project catalog) find this scratch store, never the home the process inherits.
	module.session_db_path = lambda: db_path
	sys.modules[native.__name__] = native
	async def runtime_reader(request, profile):
		# Injected fixture; native active_list itself is exercised in test_native_contracts.
		return {"sessions": [{"session_key": "recent-0", "status": "waiting"}]}
	completion_store = module.CompletionStore(Path(directory) / "state.sqlite3")
	# Real server-side ledger write before any HTTP/UI client exists.
	completion_store.record("durable", "fixture-offline-turn")
	app = FastAPI()
	@app.post("/fixture/complete")
	def complete(params: dict):
		# Test-only producer seam; production has no endpoint for creating Done.
		completion_store.record(params["session_id"], params["turn_id"])
		return {"ok": True}

	edits = []
	async def native_sidebar_edit(request, profile, session_id, kind, **fields):
		# Test-only stand-in for core's authenticated PATCH /api/sessions/{id}: the native lineage archive write, in this scratch DB.
		assert profile == "default" and kind == "archive" and type(fields["archived"]) is bool
		with closing(NativeWriter(db_path)) as writer:
			assert writer.set_session_archived(session_id, fields["archived"], notify=False)
		edits.append({"session_id": session_id, **fields})
		return {"ok": True, "session_id": session_id, "operation": "sidebar"}
	module.native_sidebar_edit = native_sidebar_edit

	@app.get("/fixture/edits")
	def native_edits():
		return edits

	# Its own Limits store: by default /usage/limits reads the inherited home's plugin data.
	app.include_router(module.create_router(Path(directory) / "state.sqlite3", profile_reader=lambda: "default", runtime_reader=runtime_reader, limits_path=Path(directory) / "usage-limits.sqlite3"), prefix="/api/plugins/hermes-t3sidebar")
	with socket.socket() as listener:
		listener.bind(("127.0.0.1", 0))
		print(listener.getsockname()[1], flush=True)
		server = uvicorn.Server(uvicorn.Config(app, log_level="error", access_log=False))
		server.run(sockets=[listener])
