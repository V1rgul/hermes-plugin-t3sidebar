
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from test_backend import backend


limits = backend.usage_limits
NATIVE_SAMPLER = limits.LimitsSampler
WATCHDOG_S = 30


class Context:
	def __init__(self):
		self.unloads = []

	def on_unload(self, callback):
		self.unloads.append(callback)


class SamplerUnloadLock(unittest.TestCase):
	def setUp(self):
		self.temp = tempfile.TemporaryDirectory(prefix="t3-sampler-unload-")
		self.addCleanup(self.temp.cleanup)
		home = Path(self.temp.name)
		for patcher in (patch.object(limits, "_default_home", return_value=home),
				patch.object(limits, "LimitsSampler", side_effect=self.make_sampler)):
			patcher.start()
			self.addCleanup(patcher.stop)
		self.entered, self.release = threading.Event(), threading.Event()
		self.samplers, self.contexts = [], []
		self.addCleanup(self.stop_samplers)
		self.store = SimpleNamespace(record=lambda readings, checked_at: 0, write_status=lambda status: None, read_status=lambda: None)
		self.key = (limits.os.getpid(), limits._home_key(home))

	def stop_samplers(self):
		self.release.set()
		try:
			for context in self.contexts:
				for unload in context.unloads:
					unload()
		finally:
			for sampler in self.samplers:
				sampler.stop(WATCHDOG_S)
		self.assertFalse(any(sampler._thread is not None and sampler._thread.is_alive() for sampler in self.samplers))

	def make_sampler(self, store, **kwargs):
		def collector():
			self.entered.set()
			self.release.wait()
			return []
		sampler = NATIVE_SAMPLER(store, first_delay_s=0, collector=collector, **kwargs)
		self.samplers.append(sampler)
		return sampler

	def context(self):
		context = Context()
		self.contexts.append(context)
		return context

	def hold_join(self, sampler):
		joining = threading.Event()
		def join(_timeout=None):
			joining.set()
			self.release.wait()
			native_join(WATCHDOG_S)
		native_join = sampler._thread.join
		self.enterContext(patch.object(sampler._thread, "join", join))
		return joining

	def test_unload_joins_a_busy_sampler_outside_the_owners_lock(self):
		context = self.context()
		limits.register_limits_sampler(context)
		sampler = limits.start_limits_sampler(self.store)
		joining = self.hold_join(sampler)
		pool = self.enterContext(ThreadPoolExecutor(max_workers=1))
		self.addCleanup(self.release.set)
		self.assertTrue(self.entered.wait(WATCHDOG_S))
		closing = pool.submit(context.unloads[0])
		self.assertTrue(joining.wait(WATCHDOG_S), "unload entered the old sampler join")
		self.assertTrue(sampler._stop.is_set())
		acquired = limits._OWNERS_LOCK.acquire(blocking=False)
		if acquired:
			limits._OWNERS_LOCK.release()
		self.assertTrue(acquired, "the owners lock is held while the sampler thread is joined")
		self.assertFalse(closing.done())
		self.assertIsNone(limits.start_limits_sampler(self.store))
		self.release.set()
		closing.result(timeout=WATCHDOG_S)
		self.assertFalse(sampler._thread.is_alive())

	def test_a_re_registration_starts_a_fresh_sampler_while_the_old_one_finishes_its_tick(self):
		context = self.context()
		limits.register_limits_sampler(context)
		old = limits.start_limits_sampler(self.store)
		replacement = self.context()
		joining = self.hold_join(old)
		pool = self.enterContext(ThreadPoolExecutor(max_workers=2))
		self.addCleanup(self.release.set)
		self.assertTrue(self.entered.wait(WATCHDOG_S))
		registering = pool.submit(limits.register_limits_sampler, replacement)
		self.assertTrue(joining.wait(WATCHDOG_S), "re-registration entered the old sampler join")
		self.assertTrue(old._stop.is_set())
		new = pool.submit(limits.start_limits_sampler, self.store).result(timeout=WATCHDOG_S)
		self.assertFalse(registering.done(), "replacement started before the old join completed")
		self.assertIsNot(new, old)
		self.assertTrue(new.is_running())
		self.release.set()
		registering.result(timeout=WATCHDOG_S)
		self.assertFalse(old._thread.is_alive())
		self.assertIs(limits._REGISTRY.get(self.key), new)


if __name__ == "__main__":
	unittest.main()
