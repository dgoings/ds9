import os
import plistlib
import tempfile
import unittest

from ds9 import launchd
from ds9.run import Result
from tests.sticky import StickyRunner

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TEMPLATE = os.path.join(REPO, "launchd", "com.ds9.sweep.plist")
PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
LABEL = "com.ds9.sweep"


class TemplateTests(unittest.TestCase):
    def test_the_template_is_in_the_repo_with_its_placeholders(self):
        with open(TEMPLATE) as f:
            text = f.read()
        for placeholder in ("__REPO__", "__PYTHON__", "__PATH__", "__HOME__"):
            self.assertIn(placeholder, text)


class RenderTests(unittest.TestCase):
    def render(self, **kw):
        values = dict(repo="/src/ds9", python="/usr/bin/python3", path=PATH, home="/Users/dylan")
        values.update(kw)
        return plistlib.loads(launchd.render_plist(TEMPLATE, **values).encode())

    def test_the_job_runs_ds9_sweep_every_hour(self):
        plist = self.render()
        self.assertEqual(plist["Label"], LABEL)
        self.assertEqual(plist["ProgramArguments"], ["/usr/bin/python3", "-m", "ds9", "sweep"])
        self.assertEqual(plist["StartInterval"], 3600)
        self.assertIs(plist["RunAtLoad"], False)

    def test_it_logs_to_the_ds9_log_folder(self):
        plist = self.render()
        self.assertEqual(plist["StandardOutPath"], "/Users/dylan/.ds9/log/sweep.log")
        self.assertEqual(plist["StandardErrorPath"], "/Users/dylan/.ds9/log/sweep.log")

    def test_the_environment_has_the_repo_and_the_installing_shells_path(self):
        plist = self.render()
        self.assertEqual(plist["EnvironmentVariables"], {"PYTHONPATH": "/src/ds9", "PATH": PATH})

    def test_no_placeholder_is_left(self):
        text = launchd.render_plist(TEMPLATE, repo="/r", python="/p", path="/a", home="/h")
        self.assertNotIn("__", text)

    def test_values_are_escaped_for_xml(self):
        plist = self.render(repo="/src/a&b", path="/x<y>:/bin")
        self.assertEqual(plist["EnvironmentVariables"]["PYTHONPATH"], "/src/a&b")
        self.assertEqual(plist["EnvironmentVariables"]["PATH"], "/x<y>:/bin")

    def test_a_missing_template_is_an_error(self):
        with self.assertRaises(FileNotFoundError):
            launchd.render_plist("/nonexistent/x.plist", repo="/r", python="/p", path="/a", home="/h")


class InstallTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = tmp.name
        self.plist = os.path.join(self.home, "Library", "LaunchAgents", "com.ds9.sweep.plist")
        self.log_dir = os.path.join(self.home, ".ds9", "log")

    def install(self, runner, **kw):
        values = dict(repo=REPO, python="/usr/bin/python3", path=PATH, home=self.home, uid=501)
        values.update(kw)
        return launchd.install_sweep(runner, **values)

    def test_it_writes_the_plist_makes_the_log_folder_and_bootstraps(self):
        runner = StickyRunner([(["launchctl", "print"], Result(113, "", "not found"))])
        done = self.install(runner)
        with open(self.plist, "rb") as f:
            plist = plistlib.load(f)
        self.assertEqual(plist["EnvironmentVariables"], {"PYTHONPATH": REPO, "PATH": PATH})
        self.assertEqual(plist["StandardOutPath"], os.path.join(self.log_dir, "sweep.log"))
        self.assertTrue(os.path.isdir(self.log_dir))
        launchctl = [c[0] for c in runner.calls if c[0][0] == "launchctl"]
        self.assertEqual(launchctl, [["launchctl", "print", "gui/501/" + LABEL],
                                     ["launchctl", "bootstrap", "gui/501", self.plist]])
        self.assertEqual(done["plist"], self.plist)
        self.assertTrue(done["written"])
        self.assertTrue(done["loaded"])

    def test_a_loaded_job_is_booted_out_first(self):
        runner = StickyRunner()  # `launchctl print` exits 0: it is loaded
        self.install(runner)
        launchctl = [c[0] for c in runner.calls if c[0][0] == "launchctl"]
        self.assertEqual(launchctl, [["launchctl", "print", "gui/501/" + LABEL],
                                     ["launchctl", "bootout", "gui/501/" + LABEL],
                                     ["launchctl", "bootstrap", "gui/501", self.plist]])

    def test_a_dry_run_writes_and_runs_nothing(self):
        runner = StickyRunner()
        done = self.install(runner, dry_run=True)
        self.assertEqual(runner.calls, [])
        self.assertFalse(os.path.exists(os.path.join(self.home, "Library")))
        self.assertFalse(os.path.exists(os.path.join(self.home, ".ds9")))
        self.assertFalse(done["written"])
        self.assertFalse(done["loaded"])
        self.assertEqual(plistlib.loads(done["content"].encode())["Label"], LABEL)
        joined = [" ".join(c) for c in done["commands"]]
        self.assertIn("launchctl bootstrap gui/501 " + self.plist, joined)
        self.assertTrue(any(c.startswith("launchctl bootout") for c in joined))

    def test_a_failed_bootstrap_is_an_error(self):
        runner = StickyRunner([(["launchctl", "print"], Result(113, "", "")),
                               (["launchctl", "bootstrap"], Result(5, "", "Bootstrap failed: 5"))])
        with self.assertRaises(Exception) as caught:
            self.install(runner)
        self.assertIn("Bootstrap failed", str(caught.exception))

    def test_a_reinstall_replaces_the_file(self):
        runner = StickyRunner([(["launchctl", "print"], Result(113, "", ""))])
        self.install(runner, path="/old/bin")
        self.install(runner, path="/new/bin")
        with open(self.plist, "rb") as f:
            self.assertEqual(plistlib.load(f)["EnvironmentVariables"]["PATH"], "/new/bin")


class UninstallTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = tmp.name
        self.plist = os.path.join(self.home, "Library", "LaunchAgents", "com.ds9.sweep.plist")
        os.makedirs(os.path.dirname(self.plist))
        with open(self.plist, "w") as f:
            f.write("<plist/>")

    def test_it_boots_out_and_removes_the_file(self):
        runner = StickyRunner()
        done = launchd.uninstall_sweep(runner, home=self.home, uid=501)
        launchctl = [c[0] for c in runner.calls if c[0][0] == "launchctl"]
        self.assertEqual(launchctl, [["launchctl", "print", "gui/501/" + LABEL],
                                     ["launchctl", "bootout", "gui/501/" + LABEL]])
        self.assertFalse(os.path.exists(self.plist))
        self.assertTrue(done["removed"])

    def test_not_loaded_is_not_an_error(self):
        runner = StickyRunner([(["launchctl", "print"], Result(113, "", ""))])
        launchd.uninstall_sweep(runner, home=self.home, uid=501)
        self.assertEqual([c for c in runner.calls if c[0][:2] == ["launchctl", "bootout"]], [])
        self.assertFalse(os.path.exists(self.plist))

    def test_a_dry_run_changes_nothing(self):
        runner = StickyRunner()
        done = launchd.uninstall_sweep(runner, home=self.home, uid=501, dry_run=True)
        self.assertEqual(runner.calls, [])
        self.assertTrue(os.path.exists(self.plist))
        self.assertFalse(done["removed"])


if __name__ == "__main__":
    unittest.main()
