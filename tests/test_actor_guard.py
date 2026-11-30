"""The profile boundary of the three native entry points, refusal by refusal: synthetic actors, grants and authorities over a scratch home, no native store or registry."""
import asyncio
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
from gateway.session_contract import SessionActor
from persistence_assembly import profile_scope
from starlette.datastructures import QueryParams

from test_backend import backend


class Admitted(Exception):
	"""Raised by the first step after the guard, so a case that passes the boundary is told apart from every refusal."""


class PassedRoute(BaseException):
	"""Admitted's signal through the route, whose failure mapping would turn an Exception into its 503."""


class ActorGuard(unittest.TestCase):
	def setUp(self):
		self.temp = tempfile.TemporaryDirectory(prefix="t3-actor-guard-")
		self.addCleanup(self.temp.cleanup)
		self.home = Path(self.temp.name).resolve() / "home"
		self.home.mkdir()
		self.foreign = self.home.parent / "foreign"
		patcher = patch("hermes_constants.get_hermes_home", return_value=self.home)
		patcher.start()
		self.addCleanup(patcher.stop)

	def actor(self, profile_id=None, capabilities=("session:read", "session:control")):
		return SessionActor("owner", str(self.home) if profile_id is None else profile_id, frozenset(capabilities), "http")

	def authority(self, profile_id=None, store_home=None):
		return SimpleNamespace(profile_id=str(self.home) if profile_id is None else profile_id,
			persistence=SimpleNamespace(scope=profile_scope(home=self.home if store_home is None else store_home)))

	def request(self, grant=None, hosted=None, principal=None):
		state = SimpleNamespace()
		if grant is not None:
			state.native_http_principal = {"profile_id": grant}
		if principal is not None:
			state.native_http_principal = principal
		if hosted is not None:
			state.hosted_http_authenticated = hosted
		return SimpleNamespace(state=state, query_params=QueryParams(""))

	def standalone(self, request, actor, authority):
		# The standalone reader has no authority; it is given the actor its caller resolved.
		with patch.dict(sys.modules, {"tui_gateway.server": None}):
			try:
				backend.standalone_runtime(request, "fixture", actor)
			except HTTPException as exc:
				if exc.detail == "standalone_runtime_unavailable":
					raise Admitted() from exc
				raise

	def runtime(self, request, actor, authority):
		with patch("hermes_cli.web_server_sessions._session_mutation_context", return_value=(authority, actor)), \
			patch("gateway.session_active_list.active_list", AsyncMock(side_effect=Admitted())), \
			patch.dict(sys.modules, {"tui_gateway.server": None}):
			try:
				asyncio.run(backend.native_runtime(request, "fixture"))
			except HTTPException as exc:
				if exc.detail == "standalone_runtime_unavailable":
					raise Admitted() from exc
				raise

	def control(self, request, actor, authority):
		with patch("hermes_cli.web_server_sessions._session_mutation_context", return_value=(authority, actor)):
			backend.native_control_guard(request, "fixture", "native_control_unavailable")
		raise Admitted()

	def route(self, request, actor, authority):
		# The real /runtime endpoint, whose failure mapping answers any other Exception, a malformed native object's included, with its 503.
		api = backend.create_router(Path(self.temp.name) / "state.sqlite3", profile_reader=lambda: "fixture")
		endpoint = next(route.endpoint for route in api.routes if route.path == "/runtime")
		with patch("hermes_cli.web_server_sessions._session_mutation_context", return_value=(authority, actor)), \
			patch("gateway.session_active_list.active_list", AsyncMock(side_effect=PassedRoute())), \
			patch.dict(sys.modules, {"tui_gateway.server": None}):
			try:
				asyncio.run(endpoint(request))
			except PassedRoute as exc:
				raise Admitted() from exc

	def outcome(self, site, request, actor, authority):
		try:
			getattr(self, site)(request, actor, authority)
		except Admitted:
			return "admitted"
		except HTTPException as exc:
			return exc.status_code, exc.detail
		self.fail("neither admitted nor refused")

	def test_each_entry_point_refuses_each_boundary_violation_with_its_own_status(self):
		home, foreign = str(self.home), str(self.foreign)
		read_only = ("session:read",)
		control_only = ("session:control",)
		cases = {
			# name: (request, actor, authority) -> {site: expected}
			"valid with authority": ((self.request(), self.actor(), self.authority()), {"runtime": "admitted", "control": "admitted"}),
			"valid without authority": ((self.request(), self.actor(), None), {"standalone": "admitted", "runtime": "admitted", "control": "admitted"}),
			"missing actor with authority": ((self.request(), None, self.authority()), {"runtime": (403, "profile_mismatch"), "control": (503, "native_control_unavailable")}),
			"missing actor without authority": ((self.request(), None, None), {"standalone": (503, "session_authority_unavailable"), "runtime": (503, "session_authority_unavailable"), "control": (503, "native_control_unavailable")}),
			"relative actor home": ((self.request(), self.actor("home"), self.authority()), {"runtime": (403, "profile_mismatch"), "control": (403, "profile_mismatch")}),
			"relative actor home, no authority": ((self.request(), self.actor("home"), None), {"standalone": (403, "profile_mismatch")}),
			"foreign actor home": ((self.request(), self.actor(foreign), self.authority()), {"runtime": (403, "profile_mismatch"), "control": (403, "profile_mismatch")}),
			"foreign actor home, no authority": ((self.request(), self.actor(foreign), None), {"standalone": (403, "profile_mismatch")}),
			"actor home through a dotted path": ((self.request(), self.actor(str(self.home / ".." / "home")), self.authority()), {"runtime": "admitted", "control": "admitted"}),
			"foreign native grant": ((self.request(grant=foreign), self.actor(), self.authority()), {"runtime": (403, "profile_mismatch"), "control": (403, "profile_mismatch")}),
			"foreign native grant, no authority": ((self.request(grant=foreign), self.actor(), None), {"standalone": (403, "profile_mismatch"), "runtime": (403, "profile_mismatch"), "control": (403, "profile_mismatch")}),
			"matching native grant": ((self.request(grant=home), self.actor(), self.authority()), {"runtime": "admitted", "control": "admitted"}),
			# A grant that is present but names no home is not one for this home.
			"empty native grant": ((self.request(principal={}), self.actor(), self.authority()), {"runtime": (403, "profile_mismatch"), "control": (403, "profile_mismatch")}),
			"empty native grant, no authority": ((self.request(principal={}), self.actor(), None), {"standalone": (403, "profile_mismatch"), "runtime": (403, "profile_mismatch"), "control": (403, "profile_mismatch")}),
			"read-only actor": ((self.request(), self.actor(capabilities=read_only), self.authority()), {"runtime": "admitted", "control": (403, "permission_denied")}),
			"control-only actor": ((self.request(), self.actor(capabilities=control_only), self.authority()), {"runtime": (403, "permission_denied"), "control": "admitted"}),
			"control-only actor, no authority": ((self.request(), self.actor(capabilities=control_only), None), {"standalone": (403, "permission_denied"), "runtime": (403, "permission_denied")}),
			"foreign authority": ((self.request(), self.actor(), self.authority(profile_id=foreign)), {"runtime": (403, "profile_mismatch"), "control": (403, "profile_mismatch")}),
			"foreign authority store": ((self.request(), self.actor(), self.authority(store_home=self.foreign)), {"runtime": (403, "profile_mismatch"), "control": (403, "profile_mismatch")}),
			# Both wrong: the authority store wins at the runtime, the capability at the control guard, as each always checked them.
			"foreign authority and missing capability": ((self.request(), self.actor(capabilities=()), self.authority(profile_id=foreign)), {"runtime": (403, "profile_mismatch"), "control": (403, "permission_denied")}),
			"hosted admission": ((self.request(hosted=True), self.actor(), self.authority()), {"runtime": (503, "session_authority_unavailable"), "control": (503, "native_control_unavailable")}),
			# The runtime refuses only a hosted admission that is exactly True; the control guard any recorded value.
			"hosted admission recorded as false": ((self.request(hosted=False), self.actor(), self.authority()), {"runtime": "admitted", "control": (503, "native_control_unavailable")}),
			# Decided, not accidental: the runtime checks the authority before reading the actor, so a foreign authority is refused before a profile id that is not a path is read.
			"actor profile id not a path, foreign authority": ((self.request(), self.actor(99), self.authority(profile_id=foreign)), {"route": (403, "profile_mismatch")}),
			# Decided, not accidental: an authority without a profile id fails before the missing actor is noticed, and the route maps that failure to its 503.
			"authority without a profile id, missing actor": ((self.request(), None, SimpleNamespace(persistence=SimpleNamespace(scope=profile_scope(home=self.home)))), {"route": (503, "native_runtime_unavailable")}),
			"valid with authority, through the route": ((self.request(), self.actor(), self.authority()), {"route": "admitted"}),
		}
		for name, ((request, actor, authority), expected) in cases.items():
			for site, outcome in expected.items():
				with self.subTest(name, site=site):
					self.assertEqual(self.outcome(site, request, actor, authority), outcome)


if __name__ == "__main__":
	unittest.main()
