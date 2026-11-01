import json
import os
import unittest

from ds9.config import Config
from ds9.run import Result
from ds9.tools import Sbx
from ds9.worker import META_PATH, WorkerMeta, find_worker, read_meta, write_meta
from tests.fakes import FakeRunner

FIXTURES = os.path.join(os.path.dirname(__file__), "fixtures")


def fixture(name):
    with open(os.path.join(FIXTURES, name)) as f:
        return f.read()


def ok(stdout=""):
    return Result(0, stdout, "")


def meta(**kw):
    values = dict(host="ds9-a", owner="dylan", repo="dgoings/workbook", branch="ds9/ds9-a",
                  created_at="2026-11-01T12:00:00Z")
    values.update(kw)
    return WorkerMeta(**values)


def exec_cat(name, side="local"):
    prefix = ["sbx", "--cloud"] if side == "cloud" else ["sbx"]
    return prefix + ["exec", name, "--", "cat", META_PATH]


class WorkerMetaTests(unittest.TestCase):
    def test_round_trip(self):
        m = meta(project_id="p1", clone_path="/home/agent/workbook", hub_host="ao-laptop",
                 hub_thread_id="t1", board="workbook", task_id="DS9-1", task_title="Do it")
        self.assertEqual(WorkerMeta.from_json(m.to_json()), m)

    def test_optional_fields_are_left_out_when_unset(self):
        data = json.loads(meta().to_json())
        self.assertEqual(
            sorted(data), ["branch", "created_at", "host", "owner", "repo"]
        )

    def test_unknown_keys_survive(self):
        text = json.dumps(dict(json.loads(meta().to_json()), future_field={"a": 1}))
        m = WorkerMeta.from_json(text)
        self.assertEqual(m.extra, {"future_field": {"a": 1}})
        self.assertEqual(json.loads(m.to_json())["future_field"], {"a": 1})

    def test_missing_required_key_raises(self):
        with self.assertRaises(ValueError):
            WorkerMeta.from_json(json.dumps({"host": "x"}))

    def test_not_an_object_raises(self):
        with self.assertRaises(ValueError):
            WorkerMeta.from_json("[1]")


class ReadWriteTests(unittest.TestCase):
    def test_read_meta_parses_the_file(self):
        runner = FakeRunner([(exec_cat("ds9-a"), ok(meta().to_json()))])
        self.assertEqual(read_meta(Sbx(runner, "local"), "ds9-a"), meta())
        self.assertEqual(runner.calls[0][0], exec_cat("ds9-a"))

    def test_read_meta_missing_file_is_none(self):
        runner = FakeRunner([(exec_cat("ds9-a"), Result(1, "", "cat: no such file"))])
        self.assertIsNone(read_meta(Sbx(runner, "local"), "ds9-a"))

    def test_read_meta_other_failures_raise_instead_of_meaning_no_file(self):
        runner = FakeRunner([(exec_cat("ds9-a"), Result(1, "", "error: sandbox 'ds9-a' not found"))])
        with self.assertRaises(RuntimeError) as cm:
            read_meta(Sbx(runner, "local"), "ds9-a")
        self.assertIn("ds9-a", str(cm.exception))

    def test_read_meta_passes_its_timeout_and_a_timeout_raises(self):
        seen = {}

        class TimingOutSbx:
            def exec(self, name, argv, input=None, check=True, *, cwd=None, timeout=None):
                seen["timeout"] = timeout
                return Result(124, "", "timed out after 15s")

        with self.assertRaises(RuntimeError):
            read_meta(TimingOutSbx(), "ds9-a", timeout=15)
        self.assertEqual(seen["timeout"], 15)

    def test_read_meta_malformed_raises_naming_the_sandbox(self):
        runner = FakeRunner([(exec_cat("ds9-a"), ok("{not json"))])
        with self.assertRaises(ValueError) as cm:
            read_meta(Sbx(runner, "local"), "ds9-a")
        self.assertIn("ds9-a", str(cm.exception))

    def test_write_goes_on_stdin_not_argv(self):
        runner = FakeRunner()
        m = meta(task_title="secret-looking title")
        write_meta(Sbx(runner, "cloud"), "ds9-a", m)
        argv, stdin = runner.calls[0]
        self.assertEqual(argv[:6], ["sbx", "--cloud", "exec", "-i", "ds9-a", "--"])
        self.assertEqual(argv[6:8], ["sh", "-c"])
        self.assertIn("umask 077", argv[8])
        self.assertIn("worker.json.tmp", argv[8])
        self.assertEqual(WorkerMeta.from_json(stdin), m)
        self.assertNotIn("secret-looking title", " ".join(argv))


class FindWorkerTests(unittest.TestCase):
    cfg = Config()

    def ls(self, side):
        prefix = ["sbx", "--cloud", "ls"] if side == "cloud" else ["sbx", "ls"]
        return prefix

    def test_local_hit_by_sbx_name_skips_cloud(self):
        runner = FakeRunner([(self.ls("local"), ok(fixture("sbx_ls_local.json")))])
        self.assertEqual(find_worker(self.cfg, runner, "ds9-tail"), ("local", "ds9-tail"))
        self.assertEqual(len(runner.calls), 1)

    def test_cloud_hit_by_sbx_name(self):
        runner = FakeRunner([
            (self.ls("local"), ok(fixture("sbx_ls_local.json"))),
            (self.ls("cloud"), ok(fixture("sbx_ls_cloud.json"))),
        ])
        self.assertEqual(
            find_worker(self.cfg, runner, "ds9-sp1-cloud"), ("cloud", "ds9-sp1-cloud")
        )
        self.assertFalse([c for c in runner.calls if "exec" in c[0]])

    def test_a_stopped_sandbox_with_that_name_still_matches_without_exec(self):
        runner = FakeRunner([(self.ls("local"), ok(fixture("sbx_ls_local.json")))])
        self.assertEqual(find_worker(self.cfg, runner, "ds9-bare"), ("local", "ds9-bare"))
        self.assertFalse([c for c in runner.calls if "exec" in c[0]])

    def test_a_stopped_local_move_source_loses_to_its_live_cloud_copy(self):
        local = json.dumps([{"name": "ds9-m", "status": "stopped"}])
        cloud = json.dumps([{"name": "ds9-m", "status": "running"}])
        runner = FakeRunner([(self.ls("local"), ok(local)), (self.ls("cloud"), ok(cloud))])
        self.assertEqual(find_worker(self.cfg, runner, "ds9-m"), ("cloud", "ds9-m"))
        self.assertFalse([c for c in runner.calls if "exec" in c[0]])

    def test_a_stopped_local_sandbox_is_still_found_when_cloud_cannot_be_listed(self):
        local = json.dumps([{"name": "ds9-m", "status": "stopped"}])
        runner = FakeRunner([(self.ls("local"), ok(local)),
                             (self.ls("cloud"), Result(1, "", "not signed in"))])
        self.assertEqual(find_worker(self.cfg, runner, "ds9-m"), ("local", "ds9-m"))

    def test_a_running_local_sandbox_wins_over_a_cloud_one_of_the_same_name(self):
        local = json.dumps([{"name": "ds9-m", "status": "running"}])
        runner = FakeRunner([(self.ls("local"), ok(local))])
        self.assertEqual(find_worker(self.cfg, runner, "ds9-m"), ("local", "ds9-m"))
        self.assertEqual(len(runner.calls), 1)

    def test_moved_worker_found_by_its_worker_json_host(self):
        # The cloud sandbox was renamed by the move; its worker.json still says
        # which host it is.
        local = json.dumps([
            {"name": "ds9-old", "status": "stopped"},
            {"name": "other-box", "status": "running"},
        ])
        cloud = json.dumps([
            {"name": "ds9-a-2", "status": "running"},
            {"name": "ds9-b", "status": "running"},
        ])
        runner = FakeRunner([
            (self.ls("local"), ok(local)),
            (self.ls("cloud"), ok(cloud)),
            (exec_cat("ds9-b", "cloud"), ok(meta(host="ds9-b").to_json())),
            (exec_cat("ds9-a-2", "cloud"), ok(meta(host="ds9-a").to_json())),
        ])
        self.assertEqual(find_worker(self.cfg, runner, "ds9-a"), ("cloud", "ds9-a-2"))

    def test_never_execs_a_stopped_sandbox_or_a_non_ds9_one(self):
        local = json.dumps([
            {"name": "ds9-stopped", "status": "stopped"},
            {"name": "other-box", "status": "running"},
        ])
        cloud = json.dumps([{"name": "ds9-cloud-stopped", "status": "stopped"}])
        runner = FakeRunner([(self.ls("local"), ok(local)), (self.ls("cloud"), ok(cloud))])
        self.assertIsNone(find_worker(self.cfg, runner, "ds9-a"))
        self.assertFalse([c for c in runner.calls if "exec" in c[0]], runner.calls)

    def test_local_is_searched_before_cloud_for_worker_json_hosts(self):
        local = json.dumps([{"name": "ds9-l", "status": "running"}])
        cloud = json.dumps([{"name": "ds9-c", "status": "running"}])
        runner = FakeRunner([
            (self.ls("local"), ok(local)),
            (self.ls("cloud"), ok(cloud)),
            (exec_cat("ds9-l"), ok(meta(host="ds9-a").to_json())),
        ])
        self.assertEqual(find_worker(self.cfg, runner, "ds9-a"), ("local", "ds9-l"))
        self.assertEqual(len([c for c in runner.calls if "exec" in c[0]]), 1)

    def test_none_when_nothing_matches(self):
        local = json.dumps([{"name": "ds9-l", "status": "running"}])
        runner = FakeRunner([
            (self.ls("local"), ok(local)),
            (self.ls("cloud"), ok("[]")),
            (exec_cat("ds9-l"), ok(meta(host="ds9-z").to_json())),
        ])
        self.assertIsNone(find_worker(self.cfg, runner, "ds9-a"))

    def test_sandbox_without_or_with_broken_worker_json_is_skipped(self):
        local = json.dumps([
            {"name": "ds9-nofile", "status": "running"},
            {"name": "ds9-broken", "status": "running"},
            {"name": "ds9-good", "status": "running"},
        ])
        runner = FakeRunner([
            (self.ls("local"), ok(local)),
            (self.ls("cloud"), ok("[]")),
            (exec_cat("ds9-nofile"), Result(1, "", "no such file")),
            (exec_cat("ds9-broken"), ok("{oops")),
            (exec_cat("ds9-good"), ok(meta(host="ds9-a").to_json())),
        ])
        self.assertEqual(find_worker(self.cfg, runner, "ds9-a"), ("local", "ds9-good"))


if __name__ == "__main__":
    unittest.main()
