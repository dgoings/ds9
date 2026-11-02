import contextlib
import io
import json
import unittest

from ds9.backup import BackupError, BackupReport, BackupStartError, backup_worker
from ds9.run import Result
from ds9.tools import Sbx
from tests.fakes import FakeRunner

EX = ["sbx", "exec", "w1", "--"]
REPO = "/home/agent/repo"
OTHER = "/home/agent/other"
REASON = "moving to cloud"
MESSAGE = "ds9: WIP before moving to cloud"


def ok(stdout=""):
    return Result(0, stdout, "")


def fail(stderr="", code=1):
    return Result(code, "", stderr)


def git(repo, *args):
    return EX + ["git", "-C", repo] + list(args)


def worktrees(*entries):
    """`git worktree list --porcelain` for ``(path, branch-or-None)`` entries."""
    out = ""
    for path, branch in entries:
        out += "worktree %s\nHEAD abc123\n" % path
        out += ("branch refs/heads/%s\n" % branch) if branch else "detached\n"
        out += "\n"
    return out


def ls(status="running"):
    return (["sbx", "ls"], ok(json.dumps([{"name": "other"}, {"name": "w1", "status": status}])))


def discover(*repos):
    return (EX + ["sh", "-c"], ok("".join(r + "\n" for r in repos)))


def repo_state(repo, entries, default="main"):
    """Responses for listing worktrees and finding the default branch."""
    return [
        (git(repo, "worktree"), ok(worktrees(*entries))),
        (git(repo, "symbolic-ref"), ok("origin/%s\n" % default)),
    ]


def dirty(repo, times=1):
    return [(git(repo, "status"), ok(" M a.py\n")) for _ in range(times)]


def name_free(repo):
    """A candidate WIP branch name that exists neither locally nor on origin."""
    return [(git(repo, "show-ref"), fail()), (git(repo, "show-ref"), fail())]


def never_pushed(repo):
    return (git(repo, "rev-parse", "--verify"), fail())


def only_here(repo, n):
    """``n`` commits that no origin branch has."""
    return (git(repo, "rev-list", "--count"), ok("%d\n" % n))


def run_backup(responses):
    runner = FakeRunner(responses)
    stderr = io.StringIO()
    with contextlib.redirect_stderr(stderr):
        report = backup_worker(runner, Sbx(runner, "local"), "w1", host="box", reason=REASON)
    return report, runner, stderr.getvalue()


def argvs(runner):
    return [argv for argv, _ in runner.calls]


class BackupWorkerTests(unittest.TestCase):
    def test_dirty_feature_branch_commits_then_pushes(self):
        report, runner, _ = run_backup(
            [ls(), discover(REPO)]
            + repo_state(REPO, [(REPO, "feature")])
            + dirty(REPO)
            + [(git(REPO, "rev-parse", "HEAD"), ok("sha1\n"))]
        )
        calls = argvs(runner)
        commit = git(REPO, "commit", "-m", MESSAGE)
        push = git(REPO, "push", "-u", "origin", "feature")
        self.assertIn(commit, calls)
        self.assertIn(push, calls)
        self.assertLess(calls.index(commit), calls.index(push))
        self.assertEqual(report, BackupReport(
            pushed=[REPO + ":feature"], skipped=[], wip_commits=["sha1"], started=False))

    def test_dirty_default_branch_moves_to_wip_branch_and_never_pushes_default(self):
        report, runner, _ = run_backup(
            [ls(), discover(REPO)]
            + repo_state(REPO, [(REPO, "main")])
            + dirty(REPO, 2)
            + name_free(REPO)
            + [(git(REPO, "rev-parse", "HEAD"), ok("sha1\n"))]
        )
        calls = argvs(runner)
        switch = git(REPO, "switch", "-c", "ds9/box-wip", "HEAD")
        commit = git(REPO, "commit", "-m", MESSAGE)
        self.assertIn(switch, calls)
        self.assertLess(calls.index(switch), calls.index(commit))
        pushes = [c for c in calls if "push" in c]
        self.assertEqual(pushes, [git(REPO, "push", "-u", "origin", "ds9/box-wip")])
        self.assertEqual(report.pushed, [REPO + ":ds9/box-wip"])
        self.assertEqual(report.wip_commits, ["sha1"])

    def test_clean_default_branch_is_skipped_and_never_pushed(self):
        report, runner, _ = run_backup(
            [ls(), discover(REPO)] + repo_state(REPO, [(REPO, "main")])
        )
        self.assertEqual(report, BackupReport(pushed=[], skipped=[REPO], wip_commits=[]))
        self.assertEqual([c for c in argvs(runner) if "push" in c or "commit" in c], [])

    def test_clean_pushed_feature_branch_makes_no_commit_or_push(self):
        report, runner, _ = run_backup(
            [ls(), discover(REPO)]
            + repo_state(REPO, [(REPO, "feature")])
            + [(git(REPO, "rev-list"), ok("0\n"))]
        )
        self.assertEqual(report, BackupReport(pushed=[], skipped=[REPO], wip_commits=[]))
        calls = argvs(runner)
        self.assertEqual([c for c in calls if "push" in c or "commit" in c or "add" in c], [])

    def test_clean_but_unpushed_feature_branch_is_pushed_without_a_commit(self):
        report, runner, _ = run_backup(
            [ls(), discover(REPO)]
            + repo_state(REPO, [(REPO, "feature")])
            + [(git(REPO, "rev-parse", "--verify"), ok("sha\n")), (git(REPO, "rev-list"), ok("3\n"))]
        )
        self.assertEqual(report.pushed, [REPO + ":feature"])
        self.assertEqual(report.wip_commits, [])
        self.assertEqual([c for c in argvs(runner) if "commit" in c], [])

    def test_a_fresh_worker_branch_that_adds_nothing_is_skipped_not_pushed(self):
        report, runner, _ = run_backup(
            [ls(), discover(REPO)]
            + repo_state(REPO, [(REPO, "ds9/box")])
            + [never_pushed(REPO), only_here(REPO, 0)]
        )
        self.assertEqual(report, BackupReport(pushed=[], skipped=[REPO], wip_commits=[]))
        self.assertEqual([c for c in argvs(runner) if "push" in c], [])

    def test_push_failure_raises_with_checkout_and_stops(self):
        linked = "/home/agent/repo-wt"
        runner = FakeRunner(
            [ls(), discover(REPO)]
            + repo_state(REPO, [(REPO, "feature"), (linked, "other-feature")])
            + [never_pushed(REPO), only_here(REPO, 1), (git(REPO, "push"), fail("remote: permission denied"))]
            + dirty(linked)
        )
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(BackupError) as caught:
                backup_worker(runner, Sbx(runner, "local"), "w1", host="box", reason=REASON)
        self.assertEqual(caught.exception.checkout, REPO)
        self.assertIn(REPO, str(caught.exception))
        self.assertIn("remote: permission denied", str(caught.exception))
        # The second checkout was never touched.
        self.assertEqual(argvs(runner)[-1], git(REPO, "push", "-u", "origin", "feature"))
        self.assertFalse(any(linked in " ".join(c) and "worktree" not in c for c in argvs(runner)))

    def test_two_worktrees_are_both_handled(self):
        linked = "/home/agent/repo-wt"
        report, runner, _ = run_backup(
            [ls(), discover(REPO)]
            + repo_state(REPO, [(REPO, "feature"), (linked, "other-feature")])
            + dirty(REPO)
            + [(git(REPO, "rev-parse", "HEAD"), ok("sha1\n"))]
            + dirty(linked)
            + [(git(linked, "rev-parse", "HEAD"), ok("sha2\n"))]
        )
        self.assertEqual(report.pushed, [REPO + ":feature", linked + ":other-feature"])
        self.assertEqual(report.wip_commits, ["sha1", "sha2"])

    def test_linked_worktree_found_from_two_repos_is_handled_once(self):
        linked = "/home/agent/repo-wt"
        entries = [(REPO, "feature"), (linked, "other-feature")]
        report, runner, _ = run_backup(
            [ls(), discover(REPO, linked)]
            + repo_state(REPO, entries)
            + repo_state(linked, entries)
            + dirty(REPO)
            + [(git(REPO, "rev-parse", "HEAD"), ok("sha1\n"))]
            + dirty(linked)
            + [(git(linked, "rev-parse", "HEAD"), ok("sha2\n"))]
        )
        self.assertEqual(report.pushed, [REPO + ":feature", linked + ":other-feature"])
        commits = [c for c in argvs(runner) if "commit" in c]
        self.assertEqual(commits, [git(REPO, "commit", "-m", MESSAGE),
                                   git(linked, "commit", "-m", MESSAGE)])

    def test_worktrees_outside_home_agent_are_ignored(self):
        report, runner, _ = run_backup(
            [ls(), discover(REPO)]
            + repo_state(REPO, [(REPO, "main"), ("/tmp/scratch", "feature")])
        )
        self.assertEqual(report.skipped, [REPO])
        self.assertFalse(any("/tmp/scratch" in " ".join(c) for c in argvs(runner)))

    def test_no_repos_gives_an_empty_report(self):
        report, _, _ = run_backup([ls(), discover()])
        self.assertEqual(report, BackupReport(pushed=[], skipped=[], wip_commits=[]))

    def test_discovery_runs_one_exec_listing_repos_with_a_git_entry(self):
        _, runner, _ = run_backup([ls(), discover()])
        argv = argvs(runner)[1]
        self.assertEqual(argv[: len(EX) + 2], EX + ["sh", "-c"])
        self.assertIn("/home/agent/*/", argv[-1])
        self.assertIn(".git", argv[-1])

    def test_existing_wip_branch_gives_the_next_free_name(self):
        report, runner, _ = run_backup(
            [ls(), discover(REPO)]
            + repo_state(REPO, [(REPO, "main")])
            + dirty(REPO, 2)
            + [(git(REPO, "show-ref"), ok())]  # ds9/box-wip exists locally
            + name_free(REPO)  # -wip-2 is free
            + [(git(REPO, "rev-parse", "HEAD"), ok("sha1\n"))]
        )
        self.assertIn(git(REPO, "switch", "-c", "ds9/box-wip-2", "HEAD"), argvs(runner))
        self.assertEqual(report.pushed, [REPO + ":ds9/box-wip-2"])

    def test_wip_name_taken_only_on_origin_is_also_skipped(self):
        report, runner, _ = run_backup(
            [ls(), discover(REPO)]
            + repo_state(REPO, [(REPO, "main")])
            + dirty(REPO, 2)
            + [(git(REPO, "show-ref"), fail()), (git(REPO, "show-ref"), ok())]  # origin/ds9/box-wip
            + name_free(REPO)
            + [(git(REPO, "rev-parse", "HEAD"), ok("sha1\n"))]
        )
        self.assertEqual(report.pushed, [REPO + ":ds9/box-wip-2"])

    def test_dirty_detached_head_gets_a_numbered_wip_branch(self):
        report, runner, _ = run_backup(
            [ls(), discover(REPO)]
            + repo_state(REPO, [(REPO, None)])
            + dirty(REPO, 2)
            + name_free(REPO)
            + [(git(REPO, "rev-parse", "HEAD"), ok("sha1\n"))]
        )
        self.assertIn(git(REPO, "switch", "-c", "ds9/box-wip-2", "HEAD"), argvs(runner))
        self.assertIn(git(REPO, "commit", "-m", MESSAGE), argvs(runner))
        self.assertEqual(report.pushed, [REPO + ":ds9/box-wip-2"])

    def test_clean_detached_head_on_a_remote_branch_is_skipped(self):
        report, runner, _ = run_backup(
            [ls(), discover(REPO)] + repo_state(REPO, [(REPO, None)])
            + [(git(REPO, "branch", "-r", "--contains"), ok("  origin/main\n"))]
        )
        self.assertEqual(report.skipped, [REPO])
        self.assertEqual(report.pushed, [])
        self.assertEqual([c for c in argvs(runner) if "push" in c], [])

    def test_clean_detached_head_with_commits_on_no_remote_is_pushed(self):
        report, runner, _ = run_backup(
            [ls(), discover(REPO)] + repo_state(REPO, [(REPO, None)])
            + [(git(REPO, "branch", "-r", "--contains"), ok(""))]
            + name_free(REPO) + [never_pushed(REPO), only_here(REPO, 2)]
        )
        self.assertEqual(report.pushed, [REPO + ":ds9/box-wip-2"])
        self.assertEqual(report.wip_commits, [])
        self.assertIn(git(REPO, "push", "-u", "origin", "ds9/box-wip-2"), argvs(runner))

    def test_clean_default_branch_with_unpushed_commits_goes_to_a_wip_branch(self):
        report, runner, _ = run_backup(
            [ls(), discover(REPO)] + repo_state(REPO, [(REPO, "main")])
            + [(git(REPO, "rev-list", "--count"), ok("2\n"))]
            + name_free(REPO) + [never_pushed(REPO), only_here(REPO, 2)]
        )
        self.assertEqual(report.pushed, [REPO + ":ds9/box-wip"])
        pushes = [c for c in argvs(runner) if "push" in c]
        self.assertEqual(pushes, [git(REPO, "push", "-u", "origin", "ds9/box-wip")])

    def test_discovery_script_always_exits_zero(self):
        import subprocess, tempfile, os
        from ds9 import backup
        with tempfile.TemporaryDirectory() as home:
            os.makedirs(os.path.join(home, "a", ".git"))
            os.makedirs(os.path.join(home, "my repo", ".git"))
            os.makedirs(os.path.join(home, "z"))
            script = backup._FIND_REPOS.replace(backup.HOME, home)
            out = subprocess.run(["sh", "-c", script], capture_output=True, text=True)
            self.assertEqual(out.returncode, 0)
            self.assertEqual(out.stdout.splitlines(), [home + "/a", home + "/my repo"])
        with tempfile.TemporaryDirectory() as empty:
            out = subprocess.run(["sh", "-c", backup._FIND_REPOS.replace(backup.HOME, empty)],
                                 capture_output=True, text=True)
            self.assertEqual((out.returncode, out.stdout), (0, ""))

    def test_repo_paths_with_spaces_survive_discovery(self):
        spaced = "/home/agent/my repo"
        report, runner, _ = run_backup(
            [ls(), discover(spaced)] + repo_state(spaced, [(spaced, "main")])
        )
        self.assertEqual(report.skipped, [spaced])

    def test_stopped_worker_is_started_and_says_so(self):
        report, runner, stderr = run_backup([ls("stopped"), ls("stopped"), discover()])
        self.assertTrue(report.started)
        self.assertEqual(stderr, "ds9: starting stopped worker w1 to back it up\n")
        calls = argvs(runner)
        self.assertEqual(calls[0], ["sbx", "ls", "--json"])  # read before the first exec
        # Started explicitly, before any other exec.
        self.assertEqual(calls[2], EX + ["true"])
        self.assertEqual(calls[3][:len(EX) + 2], EX + ["sh", "-c"])

    def test_a_stopped_cloud_worker_is_started_explicitly_too(self):
        cloud_ex = ["sbx", "--cloud", "exec", "w1", "--"]
        runner = FakeRunner([
            (["sbx", "--cloud", "ls"], ok(json.dumps([{"name": "w1", "status": "stopped"}]))),
            (["sbx", "--cloud", "ls"], ok(json.dumps([{"name": "w1", "status": "stopped"}]))),
            (cloud_ex + ["sh", "-c"], ok("")),
        ])
        with contextlib.redirect_stderr(io.StringIO()):
            report = backup_worker(runner, Sbx(runner, "cloud"), "w1", host="box", reason=REASON)
        self.assertTrue(report.started)
        calls = argvs(runner)
        self.assertEqual(calls[2], cloud_ex + ["true"])
        self.assertEqual(calls[3][:len(cloud_ex) + 2], cloud_ex + ["sh", "-c"])

    def test_a_start_failure_stops_the_backup_with_a_backup_error(self):
        for side, prefix in (("local", ["sbx"]), ("cloud", ["sbx", "--cloud"])):
            runner = FakeRunner([
                (prefix + ["ls"], ok(json.dumps([{"name": "w1", "status": "stopped"}]))),
                (prefix + ["ls"], ok(json.dumps([{"name": "w1", "status": "stopped"}]))),
                (prefix + ["exec", "w1", "--", "true"], fail("no capacity", 125)),
            ])
            with contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(BackupError) as ctx:
                    backup_worker(runner, Sbx(runner, side), "w1", host="box", reason=REASON)
            self.assertIsInstance(ctx.exception, BackupStartError)
            self.assertIn("w1", str(ctx.exception))
            self.assertIn("no capacity", str(ctx.exception))
            self.assertIn("start", str(ctx.exception))
            # Nothing else ran in the worker.
            self.assertEqual([a for a in argvs(runner) if a[len(prefix):][:1] == ["exec"]],
                             [prefix + ["exec", "w1", "--", "true"]])

    def test_running_worker_is_not_reported_started(self):
        report, _, stderr = run_backup([ls("running"), discover()])
        self.assertFalse(report.started)
        self.assertEqual(stderr, "")

    def test_reason_goes_into_the_commit_message(self):
        runner = FakeRunner(
            [ls(), discover(REPO)]
            + repo_state(REPO, [(REPO, "feature")])
            + dirty(REPO)
        )
        backup_worker(runner, Sbx(runner, "local"), "w1", host="box", reason="removal")
        self.assertIn(git(REPO, "commit", "-m", "ds9: WIP before removal"), argvs(runner))


if __name__ == "__main__":
    unittest.main()
