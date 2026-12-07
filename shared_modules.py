from hashlib import sha256
from importlib import import_module
from importlib.machinery import ModuleSpec
from importlib.util import module_from_spec
from pathlib import Path
import sys


def load_limits_module():
	# Hermes loads the agent package and API under unrelated names, so ordinary imports would split sampler state.
	root = Path(__file__).resolve().parent
	name = "_hermes_t3sidebar_shared_" + sha256(str(root).encode("utf-8")).hexdigest()
	package = module_from_spec(ModuleSpec(name, loader=None, is_package=True))
	package.__path__ = [str(root)]
	sys.modules.setdefault(name, package)
	# Import locking keeps concurrent agent registration and API loads from seeing a half-initialized sampler.
	return import_module(name + ".usage_limits")
