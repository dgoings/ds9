import unittest

from ds9.project import prepare_project
from ds9.run import Result
from ds9.tools import Sbx
from ds9.worker import WorkerMeta
from tests.fakes import FakeRunner

UUID = "0b8a7c5e-3f0d-4c55-9d52-1a2b3c4d5e6f"
PATH = "/home/agent/workbook"
EXEC = ["sbx", "exec", "ds9-a", "--"]
GIT = EXEC + ["git", "-C", PATH]


def ok(stdout=""):
    return Result(0, stdout, "")


def added(path=PATH, uuid=UUID):
    return ok("Added project %s (workbook) at %s.\n" % (uuid, path))


def meta(**kw):
    values = dict(host="ds9-a", owner="dylan", repo="dgoings/workbook", branch="ds9/ds9-a",
                  created_at="2026-11-01T12:00:00Z")
    values.update(kw)
    return WorkerMeta(**values)


def prepare(runner, **kw):
    kw.setdefault("repo", "dgoings/workbook")
    kw.setdefault("host", "ds9-a")
    return prepare_project(Sbx(runner, "local"), "ds9-a", **kw)


def argvs(runner):
    return [c[0] for c in runner.calls]


def changing(runner):
    words = ("clone", "switch", "fetch", "add")
    return [a for a in argvs(runner) if any(w in a for w in words)]


class FreshProjectTests(unittest.TestCase):
    def fresh(self, extra=None):
        # No clone yet, on the default branch, no ds9 branch anywhere.
        return FakeRunner([
            (EXEC + ["test", "-e", PATH + "/.git"], Result(1, "", "")),
            (GIT + ["branch", "--show-current"], ok("main\n")),
            (GIT + ["show-ref", "--verify", "--quiet", "refs/heads/ds9/ds9-a"], Result(1, "", "")),
            (GIT + ["ls-remote"], Result(2, "", "")),
            (GIT + ["symbolic-ref"], ok("origin/main\n")),
            (EXEC + ["t3", "project", "add"], added()),
        ] + (extra or []))

    def test_clones_registers_and_branches_from_the_default(self):
        runner = self.fresh()
        result = prepare(runner)
        self.assertEqual(result, (UUID, PATH, "ds9/ds9-a"))
        self.assertIn(
            EXEC + ["git", "clone", "https://github.com/dgoings/workbook.git", PATH], argvs(runner)
        )
        self.assertIn(
            EXEC + ["t3", "project", "add", "--base-dir", "/home/agent/.t3", "--title", "workbook",
                    PATH],
            argvs(runner),
        )
        self.assertIn(GIT + ["switch", "-c", "ds9/ds9-a", "origin/main"], argvs(runner))
        self.assertNotIn(GIT + ["fetch", "origin", "ds9/ds9-a"], argvs(runner))

    def test_every_call_goes_through_sbx_exec(self):
        runner = self.fresh()
        prepare(runner)
        for argv in argvs(runner):
            self.assertEqual(argv[:4], EXEC, argv)

    def test_clone_precedes_project_add_precedes_branch(self):
        runner = self.fresh()
        prepare(runner)
        flat = [" ".join(a) for a in argvs(runner)]
        clone = next(i for i, a in enumerate(flat) if " clone " in a)
        add = next(i for i, a in enumerate(flat) if "project add" in a)
        switch = next(i for i, a in enumerate(flat) if " switch " in a)
        self.assertLess(clone, add)
        self.assertLess(add, switch)

    def test_project_add_output_is_found_among_other_lines(self):
        runner = self.fresh()
        runner.responses = [r for r in runner.responses if "project" not in r[0]]
        runner.responses.append((EXEC + ["t3", "project", "add"],
                                 ok("note: something\n" + added().stdout)))
        self.assertEqual(prepare(runner)[0], UUID)

    def test_unexpected_project_add_output_raises_with_it(self):
        runner = self.fresh()
        runner.responses = [r for r in runner.responses if "project" not in r[0]]
        runner.responses.append((EXEC + ["t3", "project", "add"], ok("Project already exists\n")))
        with self.assertRaises(RuntimeError) as cm:
            prepare(runner)
        self.assertIn("Project already exists", str(cm.exception))

    def test_a_uuid_not_at_the_line_start_is_rejected(self):
        runner = self.fresh()
        runner.responses = [r for r in runner.responses if "project" not in r[0]]
        runner.responses.append(
            (EXEC + ["t3", "project", "add"], ok("Error: Added project %s (x)\n" % UUID))
        )
        with self.assertRaises(RuntimeError):
            prepare(runner)

    def test_no_branch_changes_happen_when_project_add_fails(self):
        runner = self.fresh()
        runner.responses = [r for r in runner.responses if "project" not in r[0]]
        runner.responses.append((EXEC + ["t3", "project", "add"], ok("nope")))
        with self.assertRaises(RuntimeError):
            prepare(runner)
        self.assertFalse([a for a in argvs(runner) if "switch" in a])

    def test_bad_repo_is_rejected_before_any_call(self):
        for bad in ("workbook", "a/b/c", "../x", "a/..", "a b/c", "a/b\n"):
            runner = FakeRunner()
            with self.assertRaises(ValueError, msg=bad):
                prepare(runner, repo=bad)
            self.assertEqual(runner.calls, [])


class BranchTests(unittest.TestCase):
    def base(self, branch_responses):
        return FakeRunner([
            (EXEC + ["test", "-e", PATH + "/.git"], ok()),
            (EXEC + ["t3", "project", "add"], added()),
        ] + branch_responses)

    def test_existing_remote_branch_is_fetched_and_switched_not_recreated(self):
        runner = self.base([
            (GIT + ["branch", "--show-current"], ok("main\n")),
            (GIT + ["show-ref", "--verify", "--quiet", "refs/heads/feature/x"], Result(1, "", "")),
            (GIT + ["ls-remote", "--exit-code", "--heads", "origin", "refs/heads/feature/x"],
             ok("abc\trefs/heads/feature/x\n")),
        ])
        result = prepare(runner, branch="feature/x")
        self.assertEqual(result[2], "feature/x")
        self.assertIn(GIT + ["fetch", "origin", "refs/heads/feature/x:refs/remotes/origin/feature/x"],
                      argvs(runner))
        self.assertIn(GIT + ["switch", "feature/x"], argvs(runner))
        self.assertFalse([a for a in argvs(runner) if "-c" in a[len(GIT):]])

    def test_existing_local_branch_is_switched_without_the_network(self):
        runner = self.base([
            (GIT + ["branch", "--show-current"], ok("main\n")),
            (GIT + ["show-ref", "--verify", "--quiet", "refs/heads/feature/x"], ok()),
        ])
        prepare(runner, branch="feature/x")
        self.assertIn(GIT + ["switch", "feature/x"], argvs(runner))
        self.assertFalse([a for a in argvs(runner) if "ls-remote" in a or "fetch" in a])

    def test_recorded_branch_is_used_when_none_is_requested(self):
        runner = self.base([
            (GIT + ["branch", "--show-current"], ok("main\n")),
            (GIT + ["show-ref", "--verify", "--quiet", "refs/heads/ds9/recorded"], Result(1, "", "")),
            (GIT + ["ls-remote"], ok("abc\trefs/heads/ds9/recorded\n")),
        ])
        result = prepare(runner, meta=meta(branch="ds9/recorded"))
        self.assertEqual(result[2], "ds9/recorded")
        self.assertIn(GIT + ["switch", "ds9/recorded"], argvs(runner))

    def test_requested_branch_beats_the_recorded_one(self):
        runner = self.base([
            (GIT + ["branch", "--show-current"], ok("main\n")),
            (GIT + ["show-ref", "--verify", "--quiet", "refs/heads/feature/x"], ok()),
        ])
        result = prepare(runner, branch="feature/x", meta=meta(branch="ds9/recorded"))
        self.assertEqual(result[2], "feature/x")

    def test_missing_requested_branch_is_created_under_its_name(self):
        runner = self.base([
            (GIT + ["branch", "--show-current"], ok("main\n")),
            (GIT + ["show-ref", "--verify", "--quiet", "refs/heads/new-work"], Result(1, "", "")),
            (GIT + ["ls-remote", "--exit-code", "--heads", "origin", "refs/heads/new-work"],
             Result(2, "", "")),
            (GIT + ["symbolic-ref"], ok("origin/trunk\n")),
        ])
        result = prepare(runner, branch="new-work")
        self.assertEqual(result[2], "new-work")
        self.assertIn(GIT + ["switch", "-c", "new-work", "origin/trunk"], argvs(runner))
        self.assertFalse([a for a in argvs(runner) if "ds9/ds9-a" in a])

    def test_missing_requested_branch_is_created_even_when_on_the_ds9_branch(self):
        runner = self.base([
            (GIT + ["branch", "--show-current"], ok("ds9/ds9-a\n")),
            (GIT + ["show-ref", "--verify", "--quiet", "refs/heads/new-work"], Result(1, "", "")),
            (GIT + ["ls-remote"], Result(2, "", "")),
            (GIT + ["symbolic-ref"], ok("origin/main\n")),
        ])
        self.assertEqual(prepare(runner, branch="new-work")[2], "new-work")
        self.assertIn(GIT + ["switch", "-c", "new-work", "origin/main"], argvs(runner))

    def test_unsafe_branch_names_are_rejected_before_any_call(self):
        for bad in ("-x", "--discard-changes", "a b", "feat*", "a..b", "a//b", "a/", "x.lock",
                    "/abs", ".hidden", "x\n"):
            runner = FakeRunner()
            with self.assertRaises(ValueError, msg=bad):
                prepare(runner, branch=bad)
            self.assertEqual(runner.calls, [], bad)
        runner = FakeRunner()
        with self.assertRaises(ValueError):
            prepare(runner, meta=meta(branch="--force"))
        self.assertEqual(runner.calls, [])

    def test_repo_parts_starting_with_a_dash_are_rejected(self):
        for bad in ("-o/x", "o/-x"):
            runner = FakeRunner()
            with self.assertRaises(ValueError, msg=bad):
                prepare(runner, repo=bad)
            self.assertEqual(runner.calls, [])

    def test_an_existing_ds9_branch_is_reused_when_the_meta_was_lost(self):
        runner = self.base([
            (GIT + ["branch", "--show-current"], ok("main\n")),
            (GIT + ["show-ref", "--verify", "--quiet", "refs/heads/ds9/ds9-a"], ok()),
        ])
        result = prepare(runner)
        self.assertEqual(result[2], "ds9/ds9-a")
        self.assertIn(GIT + ["switch", "ds9/ds9-a"], argvs(runner))
        self.assertFalse([a for a in argvs(runner) if "-c" in a[len(GIT):]])

    def test_already_on_the_requested_branch_changes_nothing(self):
        runner = self.base([(GIT + ["branch", "--show-current"], ok("feature/x\n"))])
        prepare(runner, branch="feature/x")
        self.assertFalse([a for a in argvs(runner) if "switch" in a or "fetch" in a or "ls-remote" in a])

    def test_already_on_the_ds9_branch_changes_nothing(self):
        runner = self.base([(GIT + ["branch", "--show-current"], ok("ds9/ds9-a\n"))])
        self.assertEqual(prepare(runner)[2], "ds9/ds9-a")
        self.assertFalse([a for a in argvs(runner) if "switch" in a or "fetch" in a or "ls-remote" in a])

    def test_detached_head_still_gets_a_branch(self):
        runner = self.base([
            (GIT + ["branch", "--show-current"], ok("\n")),
            (GIT + ["show-ref", "--verify", "--quiet", "refs/heads/ds9/ds9-a"], Result(1, "", "")),
            (GIT + ["ls-remote"], Result(2, "", "")),
            (GIT + ["symbolic-ref"], ok("origin/main\n")),
        ])
        prepare(runner)
        self.assertIn(GIT + ["switch", "-c", "ds9/ds9-a", "origin/main"], argvs(runner))


class RerunTests(unittest.TestCase):
    def test_existing_clone_and_project_id_make_no_changing_calls(self):
        runner = FakeRunner([
            (EXEC + ["test", "-e", PATH + "/.git"], ok()),
            (GIT + ["branch", "--show-current"], ok("ds9/ds9-a\n")),
        ])
        m = meta(project_id="existing-id", branch="ds9/ds9-a")
        result = prepare(runner, meta=m)
        self.assertEqual(result, ("existing-id", PATH, "ds9/ds9-a"))
        self.assertEqual(changing(runner), [])
        self.assertFalse([a for a in argvs(runner) if "project" in a])

    def test_existing_clone_without_a_project_id_still_registers(self):
        runner = FakeRunner([
            (EXEC + ["test", "-e", PATH + "/.git"], ok()),
            (EXEC + ["t3", "project", "add"], added()),
            (GIT + ["branch", "--show-current"], ok("ds9/ds9-a\n")),
        ])
        result = prepare(runner)
        self.assertEqual(result[0], UUID)
        self.assertFalse([a for a in argvs(runner) if "clone" in a])


if __name__ == "__main__":
    unittest.main()
