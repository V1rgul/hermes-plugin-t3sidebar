
import json
from pathlib import Path
import tempfile
import unittest

from fastapi import FastAPI
from hermes_cli.web_server_dashboard import _discover_dashboard_plugins, _mount_one_plugin_api, _plugin_api_mount_lock
import yaml


ROOT = Path(__file__).resolve().parents[1]


class ReleaseVersions(unittest.TestCase):
	def test_plugin_and_dashboard_manifests_carry_the_same_version(self):
		plugin = yaml.safe_load((ROOT / "plugin.yaml").read_text(encoding="utf-8"))
		dashboard = json.loads((ROOT / "dashboard/manifest.json").read_text(encoding="utf-8"))
		name = "hermes-t3sidebar"
		self.assertEqual((plugin["name"], dashboard["name"]), (name, name))
		self.assertIsInstance(plugin["version"], str)
		self.assertRegex(plugin["version"], r"\A\d+\.\d+\.\d+\Z")
		self.assertEqual(plugin["version"], dashboard["version"], "plugin.yaml and dashboard/manifest.json must be released with the same version")
		self.assertIs(dashboard["tab"]["hidden"], True)

		with tempfile.TemporaryDirectory(prefix="t3-package-") as temp:
			plugins = Path(temp)
			(plugins / name).symlink_to(ROOT, target_is_directory=True)
			entries = _discover_dashboard_plugins([(plugins, "bundled")])
			self.assertEqual([entry["name"] for entry in entries], [name], entries)
			app = FastAPI()
			with _plugin_api_mount_lock:
				self.assertTrue(_mount_one_plugin_api(app, entries[0], enabled_set={name}, disabled_set=set()), entries[0])
			for route in ("state", "search", "search/excerpt"):
				self.assertIn("get", app.openapi()["paths"][f"/api/plugins/{name}/{route}"])


if __name__ == "__main__":
	unittest.main()
