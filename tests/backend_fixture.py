# Import Hermes bootstrap before FastAPI so it can activate the managed dependencies.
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
# Hermes bootstrap can relaunch through runpy without adding the script directory to sys.path.
sys.path.insert(0, str(root / "tests"))
from native_fixture import NativeWriter, native_fixture  # noqa: E402
spec = importlib.util.spec_from_file_location("hermes_t3sidebar_integration_backend", root / "dashboard/plugin_api.py")
assert spec is not None and spec.loader is not None
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)

with tempfile.TemporaryDirectory(prefix="hermes-t3sidebar-http-") as directory:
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
		return {"sessions": [{"session_key": "recent-0", "status": "waiting"}]}
	completion_store = module.CompletionStore(Path(directory) / "state.sqlite3")
	completion_store.record("durable", "fixture-offline-turn")
	app = FastAPI()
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

	# Without a path override, Limits reads the inherited home's plugin data.
	app.include_router(module.create_router(Path(directory) / "state.sqlite3", profile_reader=lambda: "default", runtime_reader=runtime_reader, limits_path=Path(directory) / "usage-limits.sqlite3"), prefix="/api/plugins/hermes-t3sidebar")
	with socket.socket() as listener:
		listener.bind(("127.0.0.1", 0))
		print(listener.getsockname()[1], flush=True)
		server = uvicorn.Server(uvicorn.Config(app, log_level="error", access_log=False))
		server.run(sockets=[listener])
