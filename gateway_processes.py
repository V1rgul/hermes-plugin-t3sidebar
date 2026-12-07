import sys
import time


def gateway_runner():
	ref = getattr(sys.modules.get("gateway.run"), "_gateway_runner_ref", None)
	return ref() if callable(ref) else None


def owed_processes(runner):
	"""Use native notify watchers: the gateway drains the standalone registry queue every two seconds, so a fast follow-up turn can finish while its own completion is still queued there."""
	from gateway.restart_when_idle import process_units
	from terminal_backends.process_registry import process_registry

	owed = []
	for unit in process_units(runner, time.time()):
		process = process_registry.get(unit["process_id"])
		if process is not None:
			owed.append((process.session_key, process.owner_task_id or process.task_id))
	return owed
