"""Run the backend unittest suite one module per task across worker processes, reporting like unittest.

The suite's cost is spread evenly (hundreds of tests, none near a second), so a serial run costs their sum; modules share no state, and separate processes keep them isolated. Workers take the next module as they free up, so no static split needs tuning. Each module gets a fresh process, so no test depends on which module a worker ran before (patched sys.modules entries can otherwise outlive their test). T3SIDEBAR_TEST_JOBS overrides the worker count.
"""
import io
import multiprocessing
import os
import sys
import time
import unittest
from pathlib import Path

TESTS = Path(__file__).resolve().parent


class _Lines(io.StringIO):
	def writeln(self, text=""):
		self.write(text + "\n")


def _start_worker():
	sys.path.insert(0, str(TESTS))
	import hermes_bootstrap  # noqa: F401 - the serial command imports it before discovery too


def _run_module(name):
	stream = _Lines()
	started = time.perf_counter()
	try:
		suite = unittest.defaultTestLoader.loadTestsFromName(name)
	except Exception as error:  # an import failure is a failed module, not a crashed run
		return name, 0, False, 0, f"ERROR: cannot load {name}: {error!r}\n", time.perf_counter() - started
	result = unittest.TextTestResult(stream, descriptions=True, verbosity=0)
	suite(result)
	# Errors only: the parent prints the one summary for the whole run.
	result.printErrors()
	return name, result.testsRun, result.wasSuccessful(), len(result.skipped), stream.getvalue().strip(), time.perf_counter() - started


def main():
	modules = sorted((path for path in TESTS.glob("test_*.py")), key=lambda path: path.stat().st_size, reverse=True)
	jobs = int(os.environ.get("T3SIDEBAR_TEST_JOBS") or min(8, max(1, (os.cpu_count() or 2) // 2)))
	started = time.perf_counter()
	ran = skipped = 0
	failed, timings = [], []
	with multiprocessing.get_context("spawn").Pool(jobs, initializer=_start_worker, maxtasksperchild=1) as pool:
		for name, count, ok, skips, output, seconds in pool.imap_unordered(_run_module, [path.stem for path in modules]):
			if output:
				sys.stdout.write(f"\n== {name} ({count} tests, {seconds:.2f}s)\n{output}\n")
				sys.stdout.flush()
			ran += count
			skipped += skips
			timings.append((seconds, name))
			if not ok:
				failed.append(name)
	print("\nSlowest modules: " + ", ".join(f"{name} {seconds:.2f}s" for seconds, name in sorted(timings, reverse=True)[:5]))
	print("-" * 70)
	print(f"Ran {ran} tests in {time.perf_counter() - started:.3f}s ({jobs} workers)\n")
	if failed:
		print(f"FAILED (modules: {', '.join(sorted(failed))})")
		return 1
	print("OK" + (f" (skipped={skipped})" if skipped else ""))
	return 0


if __name__ == "__main__":
	sys.exit(main())
