import json
import os
import tempfile
import unittest
from unittest import mock

from ds9.config import Config, load_config


class ConfigTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = self.tmp.name
        env = {k: v for k, v in os.environ.items() if not k.startswith("DS9_")}
        patcher = mock.patch.dict(os.environ, env, clear=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def write(self, data):
        with open(os.path.join(self.home, "config.json"), "w") as f:
            json.dump(data, f)

    def test_defaults_when_no_file(self):
        c = load_config(self.home)
        self.assertEqual(c.t3_cli, os.path.expanduser("~/.t3/bin/t3"))
        self.assertEqual(c.claude_image, "docker.io/docker/sbx-kit-claude:latest")
        self.assertIsNone(c.owner_login)
        self.assertEqual(c.default_model, "claude-sonnet-5-5")
        self.assertEqual(c.cloud_ttl, "8h")
        self.assertEqual(c.max_local_workers, 3)
        self.assertEqual(c.idle_stop_hours, 4)
        self.assertEqual(c.stopped_max_age_hours, 72)
        self.assertEqual(c.cloud_max_age_hours, 24)

    def test_file_overrides_defaults(self):
        self.write({"owner_login": "dylan@example.com", "max_local_workers": 5})
        c = load_config(self.home)
        self.assertEqual(c.owner_login, "dylan@example.com")
        self.assertEqual(c.max_local_workers, 5)
        self.assertEqual(c.cloud_ttl, "8h")

    def test_env_overrides(self):
        os.environ["DS9_T3_CLI"] = "/opt/t3"
        os.environ["DS9_CLAUDE_IMAGE"] = "example/img:1"
        c = load_config(self.home)
        self.assertEqual(c.t3_cli, "/opt/t3")
        self.assertEqual(c.claude_image, "example/img:1")

    def test_ds9_home_env_selects_directory(self):
        self.write({"cloud_ttl": "2h"})
        os.environ["DS9_HOME"] = self.home
        self.assertEqual(load_config().cloud_ttl, "2h")

    def test_unknown_key_raises_naming_key(self):
        self.write({"bogus_key": 1})
        with self.assertRaises(ValueError) as cm:
            load_config(self.home)
        self.assertIn("bogus_key", str(cm.exception))

    def test_config_is_a_dataclass_with_defaults(self):
        self.assertEqual(Config().max_local_workers, 3)

    def test_wrong_types_raise_naming_key_type_and_file(self):
        bad = [("max_local_workers", "3", "int"), ("idle_stop_hours", 4.5, "int"),
               ("stopped_max_age_hours", True, "int"), ("cloud_max_age_hours", None, "int"),
               ("cloud_ttl", 8, "str"), ("t3_cli", ["t3"], "str"), ("default_model", None, "str"),
               ("owner_login", 5, "str")]
        for key, value, expected in bad:
            with self.subTest(key=key, value=value):
                self.write({key: value})
                with self.assertRaises(ValueError) as cm:
                    load_config(self.home)
                message = str(cm.exception)
                self.assertIn(key, message)
                self.assertIn(expected, message)
                self.assertIn(os.path.join(self.home, "config.json"), message)

    def test_right_types_are_accepted(self):
        self.write({"max_local_workers": 2, "cloud_ttl": "1h", "owner_login": None})
        c = load_config(self.home)
        self.assertEqual((c.max_local_workers, c.cloud_ttl, c.owner_login), (2, "1h", None))
        self.write({"owner_login": "me@example.com"})
        self.assertEqual(load_config(self.home).owner_login, "me@example.com")


if __name__ == "__main__":
    unittest.main()
