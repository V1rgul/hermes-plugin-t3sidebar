"""Background processes whose completion the Hermes gateway still owes a conversation as a turn.

The gateway delivers a process completion through a notify watcher it arms when the process starts and retires once the follow-up turn is admitted, refusals and retries included; native restart-when-idle waits on exactly these watchers. The registry's own completion queue, which the standalone predicate reads, is drained and dropped by the gateway every two seconds, so a fast follow-up turn can end while its own completion is still queued there. Watch-only processes deliver a turn only on a match, and the gateway counts none of them.
"""
import sys
import time


def gateway_runner():
	"""This process's live gateway runner, or None outside a gateway (standalone backend, classic CLI)."""
	ref = getattr(sys.modules.get("gateway.run"), "_gateway_runner_ref", None)
	return ref() if callable(ref) else None


def owed_processes(runner):
	"""``(session_key, owner)`` of every process whose completion turn the gateway still owes, its owner matched as native ``process.list`` matches it."""
	from gateway.restart_when_idle import process_units
	from terminal_backends.process_registry import process_registry

	owed = []
	for unit in process_units(runner, time.time()):
		process = process_registry.get(unit["process_id"])
		if process is not None:
			owed.append((process.session_key, process.owner_task_id or process.task_id))
	return owed
