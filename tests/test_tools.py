import json
import os
import unittest

from unittest import mock

from ds9 import tools
from ds9.run import CommandError, Result
from ds9.tools import ExecRunner, Git, Sbx, SbxTimeout, T3, Tailnet
from tests.fakes import FakeRunner

FIXTURES = os.path.join(os.path.dirname(__file__), "fixtures")


def fixture(name):
    with open(os.path.join(FIXTURES, name)) as f:
        return f.read()


def ok(stdout=""):
    return Result(0, stdout, "")


def one_call(runner):
    assert len(runner.calls) == 1, runner.calls
    return runner.calls[0]


class TimeoutRecorder(FakeRunner):
    def __init__(self, responses=None):
        super().__init__(responses)
        self.timeouts = []

    def run(self, argv, **kw):
        self.timeouts.append(kw.get("timeout"))
        return super().run(argv, **kw)


TIMED_OUT = Result(124, "", "timed out after 1800s")


class SbxLongCallTimeoutTests(unittest.TestCase):
    def test_create_and_move_get_a_30_minute_timeout(self):
        runner = TimeoutRecorder([(["sbx", "move"], ok(fixture("sbx_move_to_cloud.txt")))])
        Sbx(runner, "local").create("w1", "img", [])
        Sbx(runner, "local").move_to_cloud("w1", "4h")
        self.assertEqual(runner.timeouts, [1800, 1800])

    def test_a_create_timeout_names_the_step(self):
        for side, ttl in (("local", None), ("cloud", "8h")):
            runner = FakeRunner([(["sbx"], TIMED_OUT)])
            with self.assertRaises(SbxTimeout) as ctx:
                Sbx(runner, side).create("w1", "img", [], ttl=ttl)
            self.assertEqual(str(ctx.exception), "sbx create timed out after 30 minutes")

    def test_a_move_timeout_names_the_step(self):
        runner = FakeRunner([(["sbx"], TIMED_OUT)])
        with self.assertRaises(SbxTimeout) as ctx:
            Sbx(runner, "local").move_to_cloud("w1", "4h")
        self.assertEqual(str(ctx.exception), "sbx move timed out after 30 minutes")

    def test_other_failures_stay_command_errors(self):
        runner = FakeRunner([(["sbx"], Result(1, "", "boom"))])
        with self.assertRaises(CommandError):
            Sbx(runner, "local").move_to_cloud("w1", "4h")


class SbxCreateTests(unittest.TestCase):
    KITS = ["/kits/harness", "/kits/tailnet"]
    IMAGE = "docker.io/docker/sbx-kit-claude:latest"

    def test_local_create_argv(self):
        runner = FakeRunner()
        Sbx(runner, "local").create("w1", self.IMAGE, self.KITS)
        argv, stdin = one_call(runner)
        self.assertEqual(
            argv,
            ["sbx", "create", "--name", "w1", "--cpus", "4", "--memory", "8g",
             self.IMAGE, "--kit", "/kits/harness", "--kit", "/kits/tailnet"],
        )
        self.assertEqual(stdin, "")  # stdin closed so a prompt fails fast

    def test_cloud_create_argv(self):
        runner = FakeRunner()
        Sbx(runner, "cloud").create("w1", self.IMAGE, self.KITS, ttl="8h")
        argv, stdin = one_call(runner)
        self.assertEqual(
            argv,
            ["sbx", "--cloud", "create", "--name", "w1", "--cpus", "4",
             "--memory", "8g", "--ttl", "8h", "--on-timeout", "stop",
             "--no-progress", self.IMAGE, "--kit", "/kits/harness",
             "--kit", "/kits/tailnet"],
        )
        self.assertEqual(stdin, "")

    def test_create_passes_the_environment_through(self):
        class Recording(FakeRunner):
            def __init__(self):
                super().__init__()
                self.envs = []

            def run(self, argv, **kw):
                self.envs.append(kw.get("env"))
                return super().run(argv, **kw)

        runner = Recording()
        Sbx(runner, "local").create("w1", self.IMAGE, self.KITS)
        Sbx(runner, "local").create("w1", self.IMAGE, self.KITS, env={"A": "b"})
        self.assertEqual(runner.envs, [None, {"A": "b"}])

    def test_create_never_allows_network_or_mounts_a_workspace(self):
        for side, ttl in (("local", None), ("cloud", "1h")):
            runner = FakeRunner()
            Sbx(runner, side).create("w1", self.IMAGE, self.KITS, ttl=ttl)
            argv = one_call(runner)[0]
            self.assertNotIn("--allow-network", argv)
            # The image is the last positional; nothing follows it but --kit.
            rest = argv[argv.index(self.IMAGE) + 1:]
            self.assertEqual(rest[::2], ["--kit"] * len(self.KITS))

    def test_cloud_create_requires_ttl(self):
        runner = FakeRunner()
        with self.assertRaises(ValueError):
            Sbx(runner, "cloud").create("w1", self.IMAGE, self.KITS)
        self.assertEqual(runner.calls, [])

    def test_local_create_ignores_ttl(self):
        runner = FakeRunner()
        Sbx(runner, "local").create("w1", self.IMAGE, [], ttl="8h")
        self.assertNotIn("--ttl", one_call(runner)[0])

    def test_unknown_side_is_rejected(self):
        with self.assertRaises(ValueError):
            Sbx(FakeRunner(), "remote")

    def test_create_failure_raises(self):
        runner = FakeRunner([(["sbx"], Result(1, "", "boom"))])
        with self.assertRaises(CommandError):
            Sbx(runner, "local").create("w1", self.IMAGE, [])


class SbxStartTests(unittest.TestCase):
    def runner(self, *statuses, exec_result=None):
        """`sbx ls` answers the given statuses in turn; `exec` answers ``exec_result``."""
        responses = [(["sbx", "ls"], ok(json.dumps([{"name": "w1", "status": status}])))
                     for status in statuses]
        if exec_result is not None:
            responses.append((["sbx", "exec"], exec_result))
        return TimeoutRecorder(responses)

    def test_a_stopped_sandbox_is_started_by_an_exec_of_true(self):
        for side, prefix in (("local", ["sbx"]), ("cloud", ["sbx", "--cloud"])):
            runner = self.runner("stopped")
            runner.responses[0] = (prefix + ["ls"], runner.responses[0][1])
            with mock.patch.object(tools, "_sleep") as sleep:
                Sbx(runner, side).start("w1")
            self.assertEqual([a for a, _ in runner.calls],
                             [prefix + ["ls", "--json"], prefix + ["exec", "w1", "--", "true"]])
            self.assertEqual(runner.timeouts, [None, 120])
            sleep.assert_not_called()

    def test_a_stopping_sandbox_is_waited_for_every_5s_until_stopped(self):
        runner = self.runner("stopping", "stopping", "stopped")
        with mock.patch.object(tools, "_sleep") as sleep:
            Sbx(runner, "local").start("w1")
        self.assertEqual([c.args for c in sleep.call_args_list], [(5,), (5,)])
        self.assertEqual(runner.calls[-1][0], ["sbx", "exec", "w1", "--", "true"])

    def test_a_sandbox_still_stopping_after_120s_is_an_error_and_is_not_exec_d(self):
        now = [0.0]
        runner = FakeRunner()

        def run(argv, **kw):
            runner.calls.append((list(argv), kw.get("input")))
            return ok(json.dumps([{"name": "w1", "status": "stopping"}]))

        runner.run = run
        with mock.patch.object(tools, "_sleep", side_effect=lambda n: now.__setitem__(0, now[0] + n)), \
                mock.patch.object(tools, "_clock", side_effect=lambda: now[0]):
            with self.assertRaises(RuntimeError) as ctx:
                Sbx(runner, "local").start("w1")
        self.assertIn("w1", str(ctx.exception))
        self.assertIn("stopping", str(ctx.exception))
        self.assertTrue(all(a[1] == "ls" for a, _ in runner.calls))
        self.assertLessEqual(len(runner.calls), 26)

    def test_a_failing_exec_raises(self):
        runner = self.runner("stopped", exec_result=Result(125, "", "boom"))
        with self.assertRaises(CommandError):
            Sbx(runner, "local").start("w1")


class SbxCommandTests(unittest.TestCase):
    def test_exec_argv_has_no_user_flag(self):
        runner = FakeRunner([(["sbx"], ok("hi\n"))])
        result = Sbx(runner, "local").exec("w1", ["echo", "hi"])
        self.assertEqual(result.stdout, "hi\n")
        argv, stdin = one_call(runner)
        self.assertEqual(argv, ["sbx", "exec", "w1", "--", "echo", "hi"])
        self.assertIsNone(stdin)
        self.assertNotIn("--user", argv)

    def test_cloud_exec_with_input_keeps_stdin_open(self):
        runner = FakeRunner()
        Sbx(runner, "cloud").exec("sbx_1", ["cat"], input="secret")
        argv, stdin = one_call(runner)
        self.assertEqual(argv, ["sbx", "--cloud", "exec", "-i", "sbx_1", "--", "cat"])
        self.assertEqual(stdin, "secret")
        self.assertNotIn("secret", argv)

    def test_exec_check_false_returns_failure(self):
        runner = FakeRunner([(["sbx"], Result(3, "", "nope"))])
        result = Sbx(runner, "local").exec("w1", ["false"], check=False)
        self.assertEqual(result.code, 3)

    def test_exec_check_true_raises(self):
        runner = FakeRunner([(["sbx"], Result(3, "", "nope"))])
        with self.assertRaises(CommandError):
            Sbx(runner, "local").exec("w1", ["false"])

    def test_cp_stop_rm(self):
        for side, prefix in (("local", ["sbx"]), ("cloud", ["sbx", "--cloud"])):
            runner = FakeRunner()
            sbx = Sbx(runner, side)
            sbx.cp("/tmp/a", "w1:/tmp/a")
            sbx.stop("w1")
            sbx.rm("w1")
            self.assertEqual(
                [c[0] for c in runner.calls],
                [prefix + ["cp", "/tmp/a", "w1:/tmp/a"],
                 prefix + ["stop", "w1"],
                 prefix + ["rm", "--force", "w1"]],
            )

    def test_ls_parses_local_fixture(self):
        runner = FakeRunner([(["sbx"], ok(fixture("sbx_ls_local.json")))])
        rows = Sbx(runner, "local").ls()
        self.assertEqual(one_call(runner)[0], ["sbx", "ls", "--json"])
        self.assertEqual([r["name"] for r in rows],
                         ["ds9-bare", "ds9-sp1-local", "ds9-tail", "t3test"])
        self.assertEqual(rows[1]["status"], "running")

    def test_ls_parses_cloud_fixture(self):
        runner = FakeRunner([(["sbx"], ok(fixture("sbx_ls_cloud.json")))])
        rows = Sbx(runner, "cloud").ls()
        self.assertEqual(one_call(runner)[0], ["sbx", "--cloud", "ls", "--json"])
        self.assertEqual(rows[1]["id"], "sbx_001m6cmama5w5jv3vcaejqg7rzp")
        self.assertEqual(rows[1]["template"], "tmpl_001m6cm8qsnw2ypdbxz1e31f6va")

    def test_ls_with_no_output_is_empty(self):
        runner = FakeRunner([(["sbx"], ok(""))])
        self.assertEqual(Sbx(runner, "local").ls(), [])


class SbxMoveTests(unittest.TestCase):
    def test_move_to_cloud_parses_fixture(self):
        runner = FakeRunner([(["sbx"], ok(fixture("sbx_move_to_cloud.txt")))])
        new_name, template_id = Sbx(runner, "local").move_to_cloud("ds9-move-spike", "4h")
        self.assertEqual(new_name, "ds9-move-spike")
        self.assertEqual(template_id, "tmpl_001m69t8b40ettey6kzc2gtgs7m")
        argv, stdin = one_call(runner)
        self.assertEqual(
            argv,
            ["sbx", "move", "ds9-move-spike", "--to", "cloud", "--ttl", "4h",
             "--on-timeout", "stop", "-f", "--name", "ds9-move-spike"],
        )
        self.assertEqual(stdin, "")

    def test_move_to_cloud_keeps_a_suffixed_name(self):
        out = "Moved to cloud sandbox w1-2 (sbx_x)\n  Template:     tmpl_y backs it\n"
        runner = FakeRunner([(["sbx"], ok(out))])
        self.assertEqual(Sbx(runner, "local").move_to_cloud("w1", "4h"), ("w1-2", "tmpl_y"))

    def test_move_to_cloud_unparseable_output(self):
        runner = FakeRunner([(["sbx"], ok("something else\n"))])
        with self.assertRaises(RuntimeError):
            Sbx(runner, "local").move_to_cloud("w1", "4h")

    def test_move_to_cloud_only_from_local(self):
        with self.assertRaises(ValueError):
            Sbx(FakeRunner(), "cloud").move_to_cloud("w1", "4h")


class SbxTemplateTests(unittest.TestCase):
    def test_templates(self):
        runner = FakeRunner([(["sbx"], ok(fixture("sbx_template_ls.json")))])
        rows = Sbx(runner, "cloud").templates()
        self.assertEqual(one_call(runner)[0], ["sbx", "--cloud", "template", "ls", "--json"])
        self.assertEqual(rows[0]["id"], "tmpl_001m6992xezwkwtm4yxmnejjary")

    def test_template_rm(self):
        runner = FakeRunner()
        Sbx(runner, "cloud").template_rm("tmpl_1")
        self.assertEqual(
            one_call(runner)[0],
            ["sbx", "--cloud", "template", "rm", "--force", "tmpl_1"],
        )

    def test_templates_are_cloud_only(self):
        sbx = Sbx(FakeRunner(), "local")
        with self.assertRaises(ValueError):
            sbx.templates()
        with self.assertRaises(ValueError):
            sbx.template_rm("tmpl_1")


class T3Tests(unittest.TestCase):
    CLI = "/home/agent/.t3/bin/t3"

    def test_environment_list(self):
        runner = FakeRunner([([self.CLI], ok(fixture("t3_environment_list.json")))])
        rows = T3(runner, self.CLI).environment_list()
        self.assertEqual(one_call(runner)[0], [self.CLI, "environment", "list", "--json"])
        self.assertEqual(rows[0]["label"], "ds9-sp1-local")
        self.assertEqual(rows[1]["status"], "unreachable")

    def test_environment_link_returns_id_found_by_url(self):
        runner = FakeRunner([
            ([self.CLI, "environment", "link"], ok("Linked.\n")),
            ([self.CLI, "environment", "list"], ok(fixture("t3_environment_list.json"))),
        ])
        env_id = T3(runner, self.CLI).environment_link(
            "https://ds9-sp1-cloud.tailxxxxxx.ts.net/", "CODE123")
        self.assertEqual(env_id, "442938d3-b64a-4c37-9a13-e122a10d22e9")
        self.assertEqual(
            runner.calls[0][0],
            [self.CLI, "environment", "link", "https://ds9-sp1-cloud.tailxxxxxx.ts.net/",
             "--pairing-code", "CODE123", "--access", "full-access"],
        )
        self.assertEqual(runner.calls[1][0], [self.CLI, "environment", "list", "--json"])

    def test_environment_link_missing_from_list(self):
        runner = FakeRunner([([self.CLI, "environment", "list"], ok("[]"))])
        with self.assertRaises(RuntimeError) as cm:
            T3(runner, self.CLI).environment_link("https://x.ts.net", "CODE123")
        self.assertNotIn("CODE123", str(cm.exception))

    def test_environment_link_failure_redacts_the_code(self):
        failed = Result(1, "", "invalid pairing code CODE123\n")
        runner = FakeRunner([([self.CLI, "environment", "link"], failed)])
        with self.assertRaises(CommandError) as cm:
            T3(runner, self.CLI).environment_link("https://x.ts.net", "CODE123")
        exc = cm.exception
        for text in (str(exc), repr(exc), " ".join(exc.argv), exc.result.stderr):
            self.assertNotIn("CODE123", text)
        self.assertIn("<redacted>", exc.argv)
        self.assertIsNone(exc.__cause__)
        self.assertTrue(exc.__suppress_context__)

    def test_environment_unlink(self):
        runner = FakeRunner()
        T3(runner, self.CLI).environment_unlink("abc")
        self.assertEqual(one_call(runner)[0], [self.CLI, "environment", "unlink", "abc"])

    def test_thread_show(self):
        runner = FakeRunner([([self.CLI], ok(fixture("t3_thread_show.json")))])
        data = T3(runner, self.CLI).thread_show("th-1")
        self.assertEqual(
            one_call(runner)[0],
            [self.CLI, "thread", "show", "th-1", "--messages", "1", "--json"],
        )
        self.assertEqual(data["thread"]["status"], "running")
        self.assertEqual(data["messages"][0]["role"], "assistant")

    def test_thread_show_messages_count(self):
        runner = FakeRunner([([self.CLI], ok("{}"))])
        T3(runner, self.CLI).thread_show("th-1", messages=5)
        self.assertEqual(
            one_call(runner)[0],
            [self.CLI, "thread", "show", "th-1", "--messages", "5", "--json"],
        )

    def test_thread_send_uses_stdin(self):
        runner = FakeRunner()
        T3(runner, self.CLI).thread_send("th-1", "-secret message")
        argv, stdin = one_call(runner)
        self.assertEqual(argv, [self.CLI, "thread", "send", "th-1", "-"])
        self.assertEqual(stdin, "-secret message")

    def test_thread_list(self):
        runner = FakeRunner([([self.CLI], ok(fixture("t3_thread_list.json")))])
        rows = T3(runner, self.CLI).thread_list("proj-1")
        self.assertEqual(
            one_call(runner)[0],
            [self.CLI, "thread", "list", "--project", "proj-1", "--json"],
        )
        self.assertEqual(rows[0]["updatedAt"], "2026-11-01T22:41:58.312Z")

    def test_runs_inside_a_worker_through_exec_runner(self):
        inner = FakeRunner([(["sbx"], ok("[]"))])
        T3(ExecRunner(Sbx(inner, "cloud"), "sbx_1"), self.CLI).thread_send("th-1", "hi")
        argv, stdin = one_call(inner)
        self.assertEqual(
            argv,
            ["sbx", "--cloud", "exec", "-i", "sbx_1", "--", self.CLI,
             "thread", "send", "th-1", "-"],
        )
        self.assertEqual(stdin, "hi")


class ExecRunnerTests(unittest.TestCase):
    def test_forwards_input_check_and_result(self):
        inner = FakeRunner([(["sbx"], Result(2, "o", "e"))])
        runner = ExecRunner(Sbx(inner, "local"), "w1")
        result = runner.run(["git", "status"], check=False)
        self.assertEqual(result, Result(2, "o", "e"))
        self.assertEqual(one_call(inner)[0], ["sbx", "exec", "w1", "--", "git", "status"])

    def test_check_raises(self):
        inner = FakeRunner([(["sbx"], Result(2, "o", "e"))])
        with self.assertRaises(CommandError):
            ExecRunner(Sbx(inner, "local"), "w1").run(["false"])

    def test_cwd_becomes_workdir(self):
        inner = FakeRunner()
        ExecRunner(Sbx(inner, "local"), "w1").run(["ls"], cwd="/home/agent/repo")
        self.assertEqual(
            one_call(inner)[0],
            ["sbx", "exec", "-w", "/home/agent/repo", "w1", "--", "ls"],
        )

    def test_env_is_rejected(self):
        with self.assertRaises(ValueError):
            ExecRunner(Sbx(FakeRunner(), "local"), "w1").run(["ls"], env={"A": "b"})


class TailnetTests(unittest.TestCase):
    def tailnet(self):
        runner = FakeRunner([(["tailscale"], ok(fixture("tailscale_status.json")))])
        return Tailnet(runner), runner

    def test_self_login(self):
        tailnet, runner = self.tailnet()
        self.assertEqual(tailnet.self_login(), "owner@example.com")
        self.assertEqual(one_call(runner)[0], ["tailscale", "status", "--json"])

    def test_self_dns_strips_trailing_dot(self):
        tailnet, _ = self.tailnet()
        self.assertEqual(tailnet.self_dns(), "ao-laptop.tailxxxxxx.ts.net")

    def test_tailnet_suffix(self):
        tailnet, _ = self.tailnet()
        self.assertEqual(tailnet.tailnet_suffix(), "tailxxxxxx.ts.net")

    def test_tailnet_suffix_falls_back_to_dns_name(self):
        data = json.loads(fixture("tailscale_status.json"))
        del data["MagicDNSSuffix"]
        tailnet = Tailnet(FakeRunner([(["tailscale"], ok(json.dumps(data)))]))
        self.assertEqual(tailnet.tailnet_suffix(), "tailxxxxxx.ts.net")

    def test_logged_out_raises(self):
        # A logged-out tailscaled has no Self, only BackendState.
        out = json.dumps({"BackendState": "NeedsLogin", "Self": None})
        tailnet = Tailnet(FakeRunner([(["tailscale"], ok(out))]))
        with self.assertRaises(RuntimeError):
            tailnet.self_dns()


class GitTests(unittest.TestCase):
    def git(self, responses=None):
        runner = FakeRunner(responses)
        return Git(runner, "/home/agent/repo"), runner

    def argvs(self, runner):
        return [c[0] for c in runner.calls]

    def test_worktrees_parses_porcelain_with_detached(self):
        git, runner = self.git([(["git"], ok(fixture("git_worktree_list.txt")))])
        self.assertEqual(
            git.worktrees(),
            [("/home/agent/repo", "main"),
             ("/home/agent/wt-detached", None),
             ("/home/agent/wt-feature", "feature/x")],
        )
        self.assertEqual(
            one_call(runner)[0],
            ["git", "-C", "/home/agent/repo", "worktree", "list", "--porcelain"],
        )

    def test_worktrees_ignores_missing_trailing_newline(self):
        git, _ = self.git([(["git"], ok("worktree /a\nHEAD abc\nbranch refs/heads/m"))])
        self.assertEqual(git.worktrees(), [("/a", "m")])

    def test_current_branch(self):
        git, runner = self.git([(["git"], ok("feature/x\n"))])
        self.assertEqual(git.current_branch(), "feature/x")
        self.assertEqual(one_call(runner)[0][-2:], ["branch", "--show-current"])

    def test_current_branch_detached_is_none(self):
        git, _ = self.git([(["git"], ok("\n"))])
        self.assertIsNone(git.current_branch())

    def test_default_branch_from_origin_head(self):
        git, runner = self.git([(["git"], ok("origin/main\n"))])
        self.assertEqual(git.default_branch(), "main")
        self.assertEqual(
            one_call(runner)[0],
            ["git", "-C", "/home/agent/repo", "symbolic-ref", "--short",
             "refs/remotes/origin/HEAD"],
        )

    def test_default_branch_fallback_to_existing_remote_branch(self):
        git, runner = self.git([
            (["git", "-C", "/home/agent/repo", "symbolic-ref"], Result(128, "", "no")),
            (["git", "-C", "/home/agent/repo", "show-ref"], Result(1, "", "")),
            (["git", "-C", "/home/agent/repo", "show-ref"], ok("sha refs/remotes/origin/master\n")),
        ])
        self.assertEqual(git.default_branch(), "master")

    def test_default_branch_unknown_raises(self):
        git, _ = self.git([
            (["git"], Result(128, "", "no")),
            (["git"], Result(1, "", "")),
            (["git"], Result(1, "", "")),
        ])
        with self.assertRaises(RuntimeError):
            git.default_branch()

    def test_is_dirty(self):
        git, runner = self.git([(["git"], ok(" M a.py\n?? b.py\n"))])
        self.assertTrue(git.is_dirty())
        self.assertEqual(one_call(runner)[0][-2:], ["status", "--porcelain"])
        git, _ = self.git([(["git"], ok(""))])
        self.assertFalse(git.is_dirty())

    def test_commit_all_stages_untracked_and_returns_sha(self):
        git, runner = self.git([
            (["git", "-C", "/home/agent/repo", "status"], ok("?? new.txt\n")),
            (["git", "-C", "/home/agent/repo", "rev-parse"], ok("abc123\n")),
        ])
        self.assertEqual(git.commit_all("WIP"), "abc123")
        base = ["git", "-C", "/home/agent/repo"]
        self.assertEqual(
            self.argvs(runner),
            [base + ["status", "--porcelain"],
             base + ["add", "-A"],
             base + ["commit", "-m", "WIP"],
             base + ["rev-parse", "HEAD"]],
        )

    def test_commit_all_clean_tree_returns_none(self):
        git, runner = self.git([(["git"], ok(""))])
        self.assertIsNone(git.commit_all("WIP"))
        self.assertEqual(len(runner.calls), 1)

    def test_switch_new(self):
        git, runner = self.git()
        git.switch_new("ds9/x", "origin/main")
        self.assertEqual(
            one_call(runner)[0],
            ["git", "-C", "/home/agent/repo", "switch", "-c", "ds9/x", "origin/main"],
        )

    def test_push(self):
        git, runner = self.git()
        git.push("ds9/x")
        self.assertEqual(
            one_call(runner)[0],
            ["git", "-C", "/home/agent/repo", "push", "-u", "origin", "ds9/x"],
        )

    def test_unpushed_when_ahead_of_remote(self):
        git, runner = self.git([
            (["git", "-C", "/home/agent/repo", "rev-parse"], ok("sha\n")),
            (["git", "-C", "/home/agent/repo", "rev-list"], ok("2\n")),
        ])
        self.assertTrue(git.unpushed("ds9/x"))
        base = ["git", "-C", "/home/agent/repo"]
        self.assertEqual(
            self.argvs(runner),
            [base + ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/ds9/x"],
             base + ["rev-list", "--count", "origin/ds9/x..ds9/x"]],
        )

    def test_unpushed_false_when_level(self):
        git, _ = self.git([
            (["git", "-C", "/home/agent/repo", "rev-parse"], ok("sha\n")),
            (["git", "-C", "/home/agent/repo", "rev-list"], ok("0\n")),
        ])
        self.assertFalse(git.unpushed("ds9/x"))

    def test_a_never_pushed_branch_counts_commits_no_origin_branch_has(self):
        base = ["git", "-C", "/home/agent/repo"]
        git, runner = self.git([(base + ["rev-parse"], Result(1, "", "")), (base + ["rev-list"], ok("2\n"))])
        self.assertTrue(git.unpushed("ds9/x"))
        self.assertEqual(self.argvs(runner)[1], base + ["rev-list", "--count", "ds9/x", "--not", "--remotes=origin"])

    def test_a_never_pushed_branch_that_adds_nothing_is_not_unpushed(self):
        base = ["git", "-C", "/home/agent/repo"]
        git, _ = self.git([(base + ["rev-parse"], Result(1, "", "")), (base + ["rev-list"], ok("0\n"))])
        self.assertFalse(git.unpushed("ds9/x"))

    def test_branch_exists_checks_local_then_origin(self):
        git, runner = self.git([
            (["git"], Result(1, "", "")),
            (["git"], ok()),
        ])
        self.assertTrue(git.branch_exists("ds9/x"))
        base = ["git", "-C", "/home/agent/repo", "show-ref", "--verify", "--quiet"]
        self.assertEqual(
            self.argvs(runner),
            [base + ["refs/heads/ds9/x"], base + ["refs/remotes/origin/ds9/x"]],
        )

    def test_branch_exists_false_when_neither(self):
        git, runner = self.git([(["git"], Result(1, "", "")), (["git"], Result(1, "", ""))])
        self.assertFalse(git.branch_exists("ds9/x"))
        self.assertEqual(len(runner.calls), 2)

    def test_branch_exists_stops_at_local_hit(self):
        git, runner = self.git([(["git"], ok())])
        self.assertTrue(git.branch_exists("ds9/x"))
        self.assertEqual(len(runner.calls), 1)

    def test_remote_branch_exists_true_on_exit_0(self):
        git, runner = self.git([(["git"], ok("abc\trefs/heads/feature/x\n"))])
        self.assertTrue(git.remote_branch_exists("feature/x"))
        self.assertEqual(
            one_call(runner)[0],
            ["git", "-C", "/home/agent/repo", "ls-remote", "--exit-code", "--heads", "origin",
             "refs/heads/feature/x"],
        )

    def test_remote_branch_exists_false_on_exit_2(self):
        git, _ = self.git([(["git"], Result(2, "", ""))])
        self.assertFalse(git.remote_branch_exists("nope"))

    def test_remote_branch_exists_raises_on_other_failures(self):
        git, _ = self.git([(["git"], Result(128, "", "fatal: could not read from remote"))])
        with self.assertRaises(CommandError):
            git.remote_branch_exists("x")

    def test_local_branch_exists(self):
        git, runner = self.git([(["git"], ok()), (["git"], Result(1, "", ""))])
        self.assertTrue(git.local_branch_exists("a"))
        self.assertFalse(git.local_branch_exists("b"))
        self.assertEqual(
            self.argvs(runner)[0][-4:], ["show-ref", "--verify", "--quiet", "refs/heads/a"]
        )

    def test_fetch_branch_and_switch(self):
        git, runner = self.git()
        git.fetch_branch("feature/x")
        git.switch("feature/x")
        self.assertEqual(
            self.argvs(runner),
            [["git", "-C", "/home/agent/repo", "fetch", "origin",
              "refs/heads/feature/x:refs/remotes/origin/feature/x"],
             ["git", "-C", "/home/agent/repo", "switch", "feature/x"]],
        )


if __name__ == "__main__":
    unittest.main()
