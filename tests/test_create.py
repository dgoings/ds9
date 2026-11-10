import contextlib
import io
import json
import os
import unittest
from unittest import mock

from ds9 import create
from ds9.config import Config
from ds9.create import CreateError, LazyTailscaleAPI, create_worker, link, make_host
from ds9.run import CommandError, Result
from ds9.worker import WorkerMeta
from tests.fakes import FakeRunner

FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures")
SUFFIX = "tailxxxxxx.ts.net"
KEY = "tskey-auth-SECRETKEY123"
CODE = "PAIRCODE9XYZ"
UUID = "0b8a7c5e-3f0d-4c55-9d52-1a2b3c4d5e6f"
ENV_ID = "bf2cbac3-b606-4538-a047-437b69690d71"
T3 = "/t3"
REPO = "dgoings/workbook"
PATH = "/home/agent/workbook"
HOST = "ds9-workbook-aaaa"
BUILDX = ["docker", "buildx"]
NO_FILE = Result(1, "", "cat: /home/agent/.ds9/worker.json: No such file or directory")


def fixture(name):
    with open(os.path.join(FIXTURES, name)) as f:
        return f.read()


def ok(stdout=""):
    return Result(0, stdout, "")


def cfg(**kw):
    values = dict(t3_cli=T3, owner_login="dylan@example.com", cloud_ttl="8h", max_local_workers=3)
    values.update(kw)
    return Config(**values)


def sbx_argv(side):
    return ["sbx", "--cloud"] if side == "cloud" else ["sbx"]


def ex(side, host, *rest):
    return sbx_argv(side) + ["exec", host, "--"] + list(rest)


def rows(*items):
    """`sbx ls --json` output: items are (name, status)."""
    return ok(json.dumps([{"name": n, "status": s} for n, s in items]))


def linked_list(host):
    return ok(json.dumps([{"environmentId": ENV_ID, "label": host,
                           "urls": ["https://%s.%s" % (host, SUFFIX)], "status": "reachable"}]))


class World(FakeRunner):
    """A FakeRunner that also records each call's env, and has sticky answers.

    Queued responses are used once, in order, as in FakeRunner. A sticky
    response answers every later call whose argv starts with its prefix.
    """

    def __init__(self, responses=None, sticky=None):
        super().__init__(responses)
        self.sticky = list(sticky or [])
        self.envs = []

    def run(self, argv, *, input=None, check=True, cwd=None, env=None, timeout=None):
        self.envs.append(env)
        argv = list(argv)
        queued = any(argv[: len(p)] == list(p) for p, _ in self.responses)
        if not queued:
            for prefix, response in self.sticky:
                if argv[: len(prefix)] == list(prefix):
                    self.calls.append((argv, input))
                    if check and response.code != 0:
                        raise CommandError(argv, response)
                    return response
        return super().run(argv, input=input, check=check, cwd=cwd, env=env, timeout=timeout)


class FakeAPI:
    """Records its calls into the runner's list, so the order shows."""

    def __init__(self, runner):
        self.runner = runner

    def free_hostname(self, host):
        self.runner.calls.append((["api", "free_hostname", host], None))
        return []

    def mint_login_key(self):
        self.runner.calls.append((["api", "mint_login_key"], None))
        return KEY


def fresh_world(side="local", host=HOST, **over):
    """A runner for a brand-new worker: every step still has to be done."""
    pending = [
        ([T3, "environment", "list"], ok("[]")),
        ([T3, "environment", "list"], linked_list(host)),
    ]
    queue = [
        (ex(side, host, "tailscale", "status", "--json"), Result(1, "", "no tailscaled yet")),
        (ex(side, host, "tailscale", "status", "--json"), ok('{"BackendState": "NeedsLogin"}')),
    ] + pending
    sticky = [
        (["gh", "api"], Result(1, "", "HTTP 404 Not Found")),
        (["tailscale", "status", "--json"], ok(fixture("tailscale_status.json"))),
        (["curl"], ok("200")),
        (ex(side, host, "t3", "pair"), ok("Server: x\nToken:        %s   (expires in 10m)\n" % CODE)),
        (ex(side, host, "git", "config", "--global", "user.email"), ok("")),
        (["git", "config", "--global", "user.name"], ok("Dylan Goings\n")),
        (["git", "config", "--global", "user.email"], ok("dylan@example.com\n")),
        (ex(side, host, "cat"), NO_FILE),
        (ex(side, host, "test", "-e"), Result(1, "", "")),
        (ex(side, host, "t3", "project", "add"),
         ok("Added project %s (workbook) at %s.\n" % (UUID, PATH))),
        (ex(side, host, "git", "-C", PATH, "branch", "--show-current"), ok("main\n")),
        (ex(side, host, "git", "-C", PATH, "show-ref"), Result(1, "", "")),
        (ex(side, host, "git", "-C", PATH, "ls-remote"), Result(2, "", "")),
        (ex(side, host, "git", "-C", PATH, "symbolic-ref"), ok("origin/main\n")),
    ]
    sticky.extend(over.pop("sticky", []))
    return World(queue + over.pop("queue", []), sticky)


def finished_world(side="local", host=HOST, **over):
    """A runner for a worker that has everything done."""
    meta = WorkerMeta(host=host, owner="dylan@example.com", repo=REPO, branch="ds9/" + host,
                      created_at="2026-11-01T12:00:00Z", project_id=UUID, clone_path=PATH)
    ls = rows((host, "running"))
    sticky = [
        (["sbx", "--cloud", "ls"], rows() if side == "local" else ls),
        (["sbx", "ls"], ls if side == "local" else rows()),
        (ex(side, host, "tailscale", "status", "--json"), ok('{"BackendState": "Running"}')),
        (["tailscale", "status", "--json"], ok(fixture("tailscale_status.json"))),
        (["curl"], ok("200")),
        ([T3, "environment", "list"], linked_list(host)),
        (ex(side, host, "git", "config", "--global", "user.email"), ok("dylan@example.com\n")),
        (ex(side, host, "cat"), ok(meta.to_json())),
        (ex(side, host, "test", "-e"), ok("")),
        (ex(side, host, "git", "-C", PATH, "branch", "--show-current"), ok("ds9/%s\n" % host)),
    ]
    sticky.extend(over.pop("sticky", []))
    return World(over.pop("queue", []), sticky)


def label(argv):
    """A call, shortened for sequence assertions."""
    if argv[:2] == ["sbx", "ls"]:
        return "ls local"
    if argv[:3] == ["sbx", "--cloud", "ls"]:
        return "ls cloud"
    rest = list(argv)
    if rest[0] == "sbx":
        rest = rest[2:] if rest[1] == "--cloud" else rest[1:]
        prefix = "cloud " if argv[1] == "--cloud" else ""
        if rest[0] == "create":
            return prefix + "create " + rest[2]
        if rest[0] == "exec":
            rest = rest[1:]
            flag = "-i " if rest[0] == "-i" else ""
            rest = rest[1:] if flag else rest
            cmd = rest[2:]
            if cmd[:2] == ["sh", "-c"]:
                return prefix + "exec write worker.json"
            return prefix + "exec " + flag + " ".join(cmd)
    if argv[0] == "curl":
        return "curl " + argv[-1]
    if argv[0] == T3 and argv[1:3] == ["environment", "link"]:
        return "t3 environment link " + argv[3]
    return " ".join(argv)


def labels(runner):
    return [label(a) for a, _ in runner.calls]


def run_create(runner, side="local", config=None, **kw):
    kw.setdefault("repo", REPO)
    with mock.patch.object(create, "_sleep"), mock.patch.object(create, "secrets") as sec:
        sec.choice.return_value = "a"
        return create_worker(config or cfg(), runner, FakeAPI(runner), side=side, **kw)


class HostNameTests(unittest.TestCase):
    def test_work_book_names_as_ds9_work_book_xxxx(self):
        with mock.patch.object(create, "secrets") as sec:
            sec.choice.return_value = "q"
            self.assertEqual(make_host("dgoings/Work_Book", set()), "ds9-work-book-qqqq")

    def test_random_chars_come_from_secrets(self):
        picks = iter("ab12")
        with mock.patch.object(create, "secrets") as sec:
            sec.choice.side_effect = lambda alphabet: next(picks)
            self.assertEqual(make_host("o/r", set()), "ds9-r-ab12")
            alphabet = sec.choice.call_args[0][0]
        self.assertEqual(set(alphabet), set("abcdefghijklmnopqrstuvwxyz0123456789"))

    def test_name_part_is_at_most_28_chars_and_the_host_is_valid(self):
        with mock.patch.object(create, "secrets") as sec:
            sec.choice.return_value = "z"
            host = make_host("o/" + "Very.Long_Repo-Name" * 5, set())
        self.assertEqual(host, "ds9-" + ("very-long-repo-name" * 5)[:28] + "-zzzz")
        self.assertEqual(len(host), len("ds9-") + 28 + len("-zzzz"))
        self.assertRegex(host, r"^[a-z0-9][a-z0-9-]{1,38}$")

    def test_a_taken_name_is_not_reused(self):
        picks = iter("aaaabbbb")
        with mock.patch.object(create, "secrets") as sec:
            sec.choice.side_effect = lambda alphabet: next(picks)
            self.assertEqual(make_host("o/r", {"ds9-r-aaaa"}), "ds9-r-bbbb")

    def test_create_uses_the_generated_name_for_the_sandbox(self):
        runner = fresh_world()
        result = run_create(runner)
        self.assertEqual(result["host"], HOST)
        self.assertIn(["sbx", "create", "--name", HOST], [a[:4] for a, _ in runner.calls])


class CapacityTests(unittest.TestCase):
    def full_world(self, **kw):
        names = ["ds9-one-ab12", "ds9-two-cd34", "ds9-six-ef56"]
        return World(sticky=[(["sbx", "ls"], rows(*[(n, "running") for n in names]))], **kw)

    def test_refuses_at_capacity_and_makes_no_other_call(self):
        runner = self.full_world()
        with mock.patch.object(create, "_sleep"):
            with self.assertRaises(ValueError) as cm:
                create_worker(cfg(), runner, FakeAPI(runner), repo=REPO, side="local")
        self.assertIn("--cloud", str(cm.exception))
        self.assertIn("ds9 stop", str(cm.exception))
        # Only the two listings it needs; nothing that builds or creates.
        self.assertEqual(labels(runner), ["ls local", "ls cloud"])

    def test_cloud_ignores_local_capacity(self):
        runner = fresh_world(side="cloud")
        result = run_create(runner, side="cloud", config=cfg(max_local_workers=0))
        self.assertEqual(result["side"], "cloud")

    def test_only_running_ds9_named_workers_count(self):
        # ds9-tail and ds9-sp1-local are not ds9's own naming; ds9-bare is stopped.
        runner = fresh_world(sticky=[(["sbx", "ls"], ok(fixture("sbx_ls_local.json")))])
        runner.sticky.insert(0, (["sbx", "ls"], ok(fixture("sbx_ls_local.json"))))
        result = run_create(runner, config=cfg(max_local_workers=1))
        self.assertEqual(result["host"], HOST)

    def test_stopped_workers_do_not_count(self):
        runner = fresh_world()
        runner.sticky.insert(0, (["sbx", "ls"], rows(("ds9-one-ab12", "stopped"))))
        run_create(runner, config=cfg(max_local_workers=1))

    def test_resuming_a_running_worker_is_not_counted_against_itself(self):
        runner = finished_world(sticky=[(["sbx", "ls"], rows((HOST, "running"), ("ds9-two-cd34", "running")))])
        runner.sticky.insert(0, (["sbx", "ls"], rows((HOST, "running"), ("ds9-two-cd34", "running"))))
        result = run_create(runner, config=cfg(max_local_workers=2), host=HOST)
        self.assertEqual(result["host"], HOST)


class SequenceTests(unittest.TestCase):
    URL = "https://%s.%s" % (HOST, SUFFIX)

    def test_local_call_sequence(self):
        runner = fresh_world()
        result = run_create(runner, branch=None)
        self.assertEqual(labels(runner), [
            "ls local",
            "ls cloud",
            "docker buildx inspect ds9-builder",
            "gh api repos/dgoings/workbook/contents/.ds9/sandbox.json",
            "create " + HOST,
            "exec tailscale status --json",
            "exec tailscale status --json",
            "api free_hostname " + HOST,
            "api mint_login_key",
            "exec -i ds9-tailscale-login " + HOST,
            "tailscale status --json",
            "curl " + self.URL + "/",
            "%s environment list --json" % T3,
            "exec t3 pair --label hub-link --ttl 10m",
            "t3 environment link " + self.URL,
            "%s environment list --json" % T3,
            "exec git config --global user.email",
            "git config --global user.name",
            "git config --global user.email",
            "exec git config --global user.name Dylan Goings",
            "exec git config --global user.email dylan@example.com",
            "exec test -e %s/.git" % PATH,
            "exec git clone https://github.com/%s.git %s" % (REPO, PATH),
            "exec t3 project add --base-dir /home/agent/.t3 --title workbook %s" % PATH,
            "tailscale status --json",
            "exec write worker.json",
            "exec git -C %s branch --show-current" % PATH,
            "exec git -C %s show-ref --verify --quiet refs/heads/ds9/%s" % (PATH, HOST),
            "exec git -C %s ls-remote --exit-code --heads origin refs/heads/ds9/%s" % (PATH, HOST),
            "exec git -C %s symbolic-ref --short refs/remotes/origin/HEAD" % PATH,
            "exec git -C %s switch -c ds9/%s origin/main" % (PATH, HOST),
        ])
        self.assertEqual(result, {
            "host": HOST, "sbx_name": HOST, "side": "local", "url": self.URL,
            "environmentId": ENV_ID, "projectId": UUID, "repo": REPO, "branch": "ds9/" + HOST,
        })

    def test_cloud_call_sequence(self):
        runner = fresh_world(side="cloud")
        result = run_create(runner, side="cloud")
        seq = labels(runner)
        self.assertEqual(seq[:6], [
            "ls cloud",
            "ls local",
            "docker buildx inspect ds9-builder",
            "gh api repos/dgoings/workbook/contents/.ds9/sandbox.json",
            "cloud create " + HOST,
            "cloud exec tailscale status --json",
        ])
        self.assertIn("cloud exec write worker.json", seq)
        self.assertEqual(result["side"], "cloud")
        create_argv = next(a for a, _ in runner.calls if a[:3] == ["sbx", "--cloud", "create"])
        self.assertEqual(create_argv[create_argv.index("--ttl") + 1], "8h")
        self.assertIn("--on-timeout", create_argv)
        # Every sandbox call went to the cloud side, except the local listing
        # that checks the name is free there too.
        for argv, _ in runner.calls:
            if argv[0] == "sbx" and argv != ["sbx", "ls", "--json"]:
                self.assertEqual(argv[1], "--cloud", argv)

    def test_create_runs_with_the_ds9_builder_merged_into_the_environment(self):
        runner = fresh_world()
        run_create(runner)
        index = next(i for i, (a, _) in enumerate(runner.calls) if a[:2] == ["sbx", "create"])
        env = runner.envs[index]
        self.assertEqual(env["BUILDX_BUILDER"], "ds9-builder")
        self.assertEqual(env.get("PATH"), os.environ.get("PATH"))  # merged, not replaced

    def test_the_builder_is_created_when_inspect_fails(self):
        runner = fresh_world(queue=[(BUILDX + ["inspect", "ds9-builder"], Result(1, "", "no such builder"))])
        run_create(runner)
        seq = labels(runner)
        self.assertEqual(seq[2:4], ["docker buildx inspect ds9-builder",
                                    "docker buildx create --name ds9-builder --driver docker-container"])

    def test_the_builder_is_left_alone_when_inspect_works(self):
        runner = fresh_world()
        run_create(runner)
        self.assertFalse([a for a in labels(runner) if a.startswith("docker buildx create")])

    def test_kits_come_from_resolve_kits(self):
        runner = fresh_world()
        with mock.patch.object(create, "resolve_kits", return_value=["/k/a", "/k/b"]) as resolve:
            run_create(runner, branch="feature/x")
        resolve.assert_called_once_with(mock.ANY, runner, REPO, "feature/x")
        argv = next(a for a, _ in runner.calls if a[:2] == ["sbx", "create"])
        self.assertEqual(argv[-4:], ["--kit", "/k/a", "--kit", "/k/b"])

    def test_the_task_and_owner_go_into_the_metadata(self):
        runner = fresh_world()
        run_create(runner, task={"task_id": "T-1", "task_title": "Fix it", "board": "main"})
        written = next(i for a, i in runner.calls if i and '"project_id"' in i)
        data = json.loads(written)
        self.assertEqual(data["owner"], "dylan@example.com")
        self.assertEqual((data["repo"], data["branch"], data["project_id"], data["clone_path"]),
                         (REPO, "ds9/" + HOST, UUID, PATH))
        self.assertEqual((data["task_id"], data["task_title"], data["board"]), ("T-1", "Fix it", "main"))
        self.assertIn("created_at", data)

    def test_the_owner_falls_back_to_the_tailnet_login(self):
        runner = fresh_world()
        runner.sticky.append((["tailscale", "status", "--json"], ok(fixture("tailscale_status.json"))))
        run_create(runner, config=cfg(owner_login=None))
        written = next(i for a, i in runner.calls if i and '"project_id"' in i)
        self.assertEqual(json.loads(written)["owner"], "owner@example.com")

    def test_the_requested_branch_is_used(self):
        runner = fresh_world(sticky=[
            (ex("local", HOST, "git", "-C", PATH, "show-ref"), ok("")),
            (ex("local", HOST, "git", "-C", PATH, "switch"), ok("")),
        ])
        result = run_create(runner, branch="feature/x")
        self.assertEqual(result["branch"], "feature/x")


    def test_the_hub_host_is_recorded(self):
        runner = fresh_world()
        run_create(runner)
        written = [json.loads(i) for a, i in runner.calls if i and '"project_id"' in i]
        self.assertTrue(written)
        for data in written:
            self.assertEqual(data["hub_host"], "ao-laptop.tailxxxxxx.ts.net")

    def test_a_hub_host_that_cannot_be_read_is_not_an_error(self):
        runner = fresh_world()
        with mock.patch.object(create.Tailnet, "self_dns", side_effect=RuntimeError("no node")):
            result = run_create(runner)
        self.assertEqual(result["projectId"], UUID)
        written = [json.loads(i) for a, i in runner.calls if i and '"project_id"' in i]
        self.assertTrue(written)
        for data in written:
            self.assertNotIn("hub_host", data)


class RerunAfterProjectAddTests(unittest.TestCase):
    """A failure after `t3 project add` must not add the project again."""

    def test_the_project_id_is_written_right_after_project_add(self):
        runner = fresh_world()
        runner.responses.insert(0, (ex("local", HOST, "git", "-C", PATH, "switch"), Result(1, "", "boom")))
        with self.assertRaises(CreateError):
            run_create(runner)
        seq = labels(runner)
        self.assertIn("exec write worker.json", seq)
        self.assertLess(
            seq.index("exec t3 project add --base-dir /home/agent/.t3 --title workbook %s" % PATH),
            seq.index("exec write worker.json"))
        data = json.loads(next(i for a, i in runner.calls if i and '"project_id"' in i))
        self.assertEqual((data["project_id"], data["clone_path"], data["repo"], data["branch"]),
                         (UUID, PATH, REPO, "ds9/" + HOST))

    def test_a_rerun_after_a_checkout_failure_finishes_without_adding_again(self):
        first = fresh_world()
        first.responses.insert(0, (ex("local", HOST, "git", "-C", PATH, "switch"), Result(1, "", "boom")))
        with self.assertRaises(CreateError):
            run_create(first)
        recorded = next(i for a, i in first.calls if i and '"project_id"' in i)

        # The worker is up, linked and cloned; only the checkout is missing.
        second = finished_world()
        second.sticky[:0] = [
            (ex("local", HOST, "cat"), ok(recorded)),
            (ex("local", HOST, "git", "-C", PATH, "branch", "--show-current"), ok("main\n")),
            (ex("local", HOST, "git", "-C", PATH, "show-ref"), Result(1, "", "")),
            (ex("local", HOST, "git", "-C", PATH, "ls-remote"), Result(2, "", "")),
            (ex("local", HOST, "git", "-C", PATH, "symbolic-ref"), ok("origin/main\n")),
        ]
        result = run_create(second, host=HOST)
        seq = labels(second)
        self.assertFalse([a for a in seq if a.startswith("exec t3 project add")], seq)
        self.assertIn("exec git -C %s switch -c ds9/%s origin/main" % (PATH, HOST), seq)
        self.assertEqual((result["projectId"], result["branch"]), (UUID, "ds9/" + HOST))


class SecretTests(unittest.TestCase):
    def test_the_login_key_is_only_on_stdin_and_the_code_only_in_the_link_argv(self):
        runner = fresh_world()
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            result = run_create(runner)
        for argv, stdin in runner.calls:
            self.assertFalse(any(KEY in a for a in argv), argv)
            if KEY in (stdin or ""):
                self.assertEqual(label(argv), "exec -i ds9-tailscale-login " + HOST)
                self.assertEqual(stdin, KEY)
            if any(CODE in a for a in argv):
                self.assertEqual(argv[:3], [T3, "environment", "link"])
            self.assertNotIn(CODE, stdin or "")
        self.assertEqual(sum(1 for _, s in runner.calls if s == KEY), 1)
        self.assertNotIn(KEY, out.getvalue())
        self.assertNotIn(CODE, out.getvalue())
        self.assertNotIn(KEY, json.dumps(result))
        self.assertNotIn(CODE, json.dumps(result))

    def test_a_failed_pairing_does_not_put_the_output_in_the_error(self):
        runner = fresh_world()
        runner.responses.insert(0, (ex("local", HOST, "t3", "pair"),
                                    Result(1, "Token: %s\n" % CODE, "boom %s" % CODE)))
        with self.assertRaises(CreateError) as cm:
            run_create(runner)
        self.assertNotIn(CODE, str(cm.exception))
        self.assertNotIn("boom", str(cm.exception))

    def test_a_failed_link_does_not_put_the_code_in_the_error(self):
        runner = fresh_world()
        runner.responses.insert(0, ([T3, "environment", "link"],
                                    Result(1, "", "bad pairing code " + CODE)))
        with self.assertRaises(CreateError) as cm:
            run_create(runner)
        self.assertNotIn(CODE, str(cm.exception))
        self.assertNotIn(CODE, repr(cm.exception.__cause__))
        self.assertIn(HOST, str(cm.exception))

    def test_a_failed_login_does_not_put_the_key_in_the_error(self):
        runner = fresh_world()
        runner.responses.insert(0, (sbx_argv("local") + ["exec", "-i"], Result(1, "", "login failed")))
        with self.assertRaises(CreateError) as cm:
            run_create(runner)
        self.assertNotIn(KEY, str(cm.exception))


class WaitTests(unittest.TestCase):
    def clock(self):
        state = {"now": 0.0, "sleeps": []}

        def sleep(seconds):
            state["sleeps"].append(seconds)
            state["now"] += seconds

        return state, mock.patch.object(create, "_sleep", sleep), \
            mock.patch.object(create, "_clock", lambda: state["now"])

    def test_tailscaled_polls_every_3s_then_times_out_naming_step_host_and_rm(self):
        state, sleep, clock = self.clock()
        runner = fresh_world(sticky=[(ex("local", HOST, "tailscale", "status"), Result(1, "", "down"))])
        runner.responses = [r for r in runner.responses if r[0][-2:] != ["status", "--json"]
                            or r[0][0] != "sbx"]
        with sleep, clock, mock.patch.object(create, "secrets") as sec:
            sec.choice.return_value = "a"
            with self.assertRaises(CreateError) as cm:
                create_worker(cfg(), runner, FakeAPI(runner), repo=REPO)
        message = str(cm.exception)
        self.assertIn("tailscaled", message)
        self.assertIn(HOST, message)
        self.assertIn("ds9 rm " + HOST, message)
        self.assertEqual(set(state["sleeps"]), {3})
        self.assertGreaterEqual(state["now"], 180)
        self.assertLess(state["now"], 190)

    def test_https_times_out_naming_step_host_and_rm(self):
        state, sleep, clock = self.clock()
        runner = fresh_world(queue=[(["curl"], ok("000"))] * 3)
        runner.sticky = [s for s in runner.sticky if s[0] != ["curl"]] + [(["curl"], ok("503"))]
        with sleep, clock, mock.patch.object(create, "secrets") as sec:
            sec.choice.return_value = "a"
            with self.assertRaises(CreateError) as cm:
                create_worker(cfg(), runner, FakeAPI(runner), repo=REPO)
        message = str(cm.exception)
        self.assertIn("HTTPS", message)
        self.assertIn(HOST + "." + SUFFIX, message)
        self.assertIn("ds9 rm " + HOST, message)
        self.assertGreaterEqual(state["now"], 180)

    def test_https_curl_asks_for_the_status_code_from_the_host(self):
        runner = fresh_world()
        run_create(runner)
        argv = next(a for a, _ in runner.calls if a[0] == "curl")
        self.assertEqual(argv, ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "5",
                                "https://%s.%s/" % (HOST, SUFFIX)])

    def test_https_retries_until_200(self):
        runner = fresh_world(queue=[(["curl"], ok("000")), (["curl"], ok("502"))])
        run_create(runner)
        self.assertEqual(len([a for a in labels(runner) if a.startswith("curl")]), 3)


class FailureTests(unittest.TestCase):
    def test_a_failure_after_create_names_the_host_and_ds9_rm(self):
        runner = fresh_world()
        runner.responses.insert(0, (ex("local", HOST, "t3", "project", "add"), Result(1, "", "no t3")))
        with self.assertRaises(CreateError) as cm:
            run_create(runner)
        self.assertIn(HOST, str(cm.exception))
        self.assertIn("ds9 rm " + HOST, str(cm.exception))
        self.assertIn("no t3", str(cm.exception))

    def test_a_create_that_timed_out_may_have_left_a_sandbox_so_it_names_rm(self):
        runner = fresh_world()
        runner.responses.insert(0, (["sbx", "create"], Result(124, "", "timed out after 1800s")))
        with self.assertRaises(CreateError) as cm:
            run_create(runner)
        self.assertIn("sbx create timed out after 30 minutes", str(cm.exception))
        self.assertIn("ds9 rm " + HOST, str(cm.exception))

    def test_a_failure_before_create_says_nothing_about_rm(self):
        runner = fresh_world()
        runner.sticky.insert(0, (BUILDX + ["inspect"], Result(1, "", "no")))
        runner.sticky.insert(0, (BUILDX + ["create"], Result(1, "", "buildx broke")))
        with self.assertRaises(CommandError) as cm:
            run_create(runner)
        self.assertNotIn("ds9 rm", str(cm.exception))
        self.assertFalse([a for a in labels(runner) if a.startswith("create")])

    def test_bad_arguments_fail_before_any_call(self):
        for kw in ({"repo": "not-a-repo"}, {"repo": "a/b", "branch": "-x"},
                   {"repo": "a/b\n"}, {"repo": REPO + "\n", "side": "cloud"},
                   {"repo": "a/b", "host": "Bad_Host"}, {"repo": "a/b", "host": "workbook"},
                   {"repo": "a/b", "side": "mars"}):
            runner = World()
            with self.assertRaises(ValueError, msg=kw):
                create_worker(cfg(), runner, FakeAPI(runner), **kw)
            self.assertEqual(runner.calls, [], kw)


class ExistingHostTests(unittest.TestCase):
    def test_a_host_on_the_other_side_is_refused(self):
        runner = World(sticky=[(["sbx", "--cloud", "ls"], rows((HOST, "running"))), (["sbx", "ls"], rows())])
        with self.assertRaises(ValueError) as cm:
            run_create(runner, host=HOST)
        self.assertIn("cloud", str(cm.exception))
        self.assertEqual([a for a in labels(runner) if "create" in a], [])
        self.assertTrue(all(a.startswith("ls") for a in labels(runner)))

    def test_a_local_host_is_refused_when_cloud_was_asked_for(self):
        runner = World(sticky=[(["sbx", "--cloud", "ls"], rows()), (["sbx", "ls"], rows((HOST, "running")))])
        with self.assertRaises(ValueError) as cm:
            run_create(runner, side="cloud", host=HOST)
        self.assertIn("local", str(cm.exception))

    def test_a_sandbox_that_is_not_a_ds9_worker_is_refused(self):
        runner = World(sticky=[(["sbx", "ls"], ok(fixture("sbx_ls_local.json"))),
                               (["sbx", "--cloud", "ls"], rows())])
        with self.assertRaises(ValueError) as cm:
            run_create(runner, host="t3test")
        self.assertIn("ds9", str(cm.exception))
        self.assertTrue(all(a.startswith("ls") for a in labels(runner)))

    def test_a_stopped_worker_is_not_exec_d(self):
        runner = World(sticky=[(["sbx", "ls"], rows((HOST, "stopped"))), (["sbx", "--cloud", "ls"], rows())])
        with self.assertRaises(ValueError) as cm:
            run_create(runner, host=HOST)
        self.assertIn("stopped", str(cm.exception))
        self.assertIn("`ds9 start %s` starts it" % HOST, str(cm.exception))
        self.assertTrue(all(a.startswith("ls") for a in labels(runner)))

    def test_a_worker_for_another_repo_is_refused(self):
        runner = finished_world()
        with self.assertRaises(ValueError) as cm:
            run_create(runner, repo="dgoings/other", host=HOST)
        self.assertNotIsInstance(cm.exception, CreateError)  # no "ds9 rm" advice for someone else's worker
        self.assertNotIn("ds9 rm", str(cm.exception))
        self.assertIn(REPO, str(cm.exception))

    def test_an_unused_new_host_is_created_under_that_name(self):
        runner = fresh_world(host="ds9-mine-0001")
        runner.sticky += [(["sbx", "ls"], rows()), (["sbx", "--cloud", "ls"], rows())]
        result = run_create(runner, host="ds9-mine-0001")
        self.assertEqual(result["host"], "ds9-mine-0001")

    def test_a_resumed_worker_that_is_not_logged_in_gets_its_node_freed_and_a_key(self):
        runner = finished_world(sticky=[
            (ex("local", HOST, "tailscale", "status", "--json"), ok('{"BackendState": "NeedsLogin"}'))])
        runner.sticky.insert(0, (ex("local", HOST, "tailscale", "status", "--json"),
                                 ok('{"BackendState": "NeedsLogin"}')))
        run_create(runner, host=HOST)
        seq = labels(runner)
        self.assertIn("api free_hostname " + HOST, seq)
        self.assertLess(seq.index("api free_hostname " + HOST), seq.index("api mint_login_key"))
        self.assertNotIn("create " + HOST, seq)


class IdempotenceTests(unittest.TestCase):
    READ_ONLY = {
        ("tailscale", "status", "--json"),
        ("git", "config", "--global", "user.email"),
        ("cat", "/home/agent/.ds9/worker.json"),
        ("test", "-e", PATH + "/.git"),
        ("git", "-C", PATH, "branch", "--show-current"),
    }

    def is_read(self, argv):
        if argv[:2] == ["sbx", "ls"] or argv[:3] == ["sbx", "--cloud", "ls"]:
            return True
        if argv[0] == "sbx":
            rest = argv[2:] if argv[1] == "--cloud" else argv[1:]
            return rest[0] == "exec" and tuple(rest[rest.index("--") + 1:]) in self.READ_ONLY
        return argv in (["tailscale", "status", "--json"], [T3, "environment", "list", "--json"]) \
            or argv[0] == "curl"

    def test_a_rerun_on_a_finished_worker_makes_only_read_calls(self):
        for side in ("local", "cloud"):
            runner = finished_world(side=side)
            api = mock.Mock()
            with mock.patch.object(create, "_sleep"):
                result = create_worker(cfg(), runner, api, repo=REPO, side=side, host=HOST)
            self.assertEqual(result["environmentId"], ENV_ID, side)
            self.assertEqual(result["projectId"], UUID)
            self.assertEqual(result["branch"], "ds9/" + HOST)
            self.assertEqual(api.mock_calls, [])
            for argv, stdin in runner.calls:
                self.assertTrue(self.is_read(argv), argv)
                self.assertIsNone(stdin)

    def test_a_rerun_does_not_touch_the_keychain(self):
        runner = finished_world()
        built = []
        lazy = LazyTailscaleAPI(lambda: built.append(1))
        with mock.patch.object(create, "_sleep"):
            create_worker(cfg(), runner, lazy, repo=REPO, host=HOST)
        self.assertEqual(built, [])

    def test_the_lazy_api_is_built_once_on_first_use(self):
        api = mock.Mock()
        api.mint_login_key.return_value = "k"
        built = []
        lazy = LazyTailscaleAPI(lambda: built.append(1) or api)
        self.assertEqual(built, [])
        lazy.free_hostname("h")
        lazy.mint_login_key()
        self.assertEqual(built, [1])
        api.free_hostname.assert_called_once_with("h")

    def test_a_rerun_finishes_only_what_is_missing(self):
        # Logged in and up, but never linked and no project: only those steps run.
        runner = finished_world(
            sticky=[(ex("local", HOST, "cat"), NO_FILE), ([T3, "environment", "list"], ok("[]"))],
            queue=[([T3, "environment", "list"], ok("[]")), ([T3, "environment", "list"], linked_list(HOST))],
        )
        runner.sticky = [
            (ex("local", HOST, "cat"), NO_FILE),
            (ex("local", HOST, "t3", "pair"), ok("Token: %s\n" % CODE)),
            (ex("local", HOST, "t3", "project", "add"), ok("Added project %s (workbook) at %s.\n" % (UUID, PATH))),
        ] + runner.sticky
        run_create(runner, host=HOST)
        seq = labels(runner)
        self.assertNotIn("create " + HOST, seq)
        self.assertNotIn("api free_hostname " + HOST, seq)
        self.assertNotIn("api mint_login_key", seq)
        self.assertIn("exec t3 pair --label hub-link --ttl 10m", seq)
        self.assertIn("exec write worker.json", seq)
        self.assertFalse([a for a in seq if a.startswith("exec git clone")])
        self.assertFalse([a for a in seq if "git config --global user." in a and a.count(" ") > 4])

    def test_an_existing_git_identity_is_not_overwritten(self):
        runner = fresh_world(sticky=[], queue=[])
        runner.sticky.insert(0, (ex("local", HOST, "git", "config", "--global", "user.email"),
                                 ok("someone@else.example\n")))
        runner.responses = [r for r in runner.responses if r[0][-1] != "user.email"]
        run_create(runner)
        sets = [a for a in labels(runner) if "git config --global user." in a]
        self.assertEqual(sets, ["exec git config --global user.email"])


class LinkTests(unittest.TestCase):
    def world(self, **kw):
        return World(
            kw.pop("queue", []),
            [
                (["sbx", "ls"], rows((HOST, "running"))),
                (["sbx", "--cloud", "ls"], rows()),
                (["tailscale", "status", "--json"], ok(fixture("tailscale_status.json"))),
                (ex("local", HOST, "t3", "pair"), ok("Server: https://x\nToken:  %s   (expires in 10m)\n" % CODE)),
                ([T3, "environment", "list"], linked_list(HOST)),
            ],
        )

    def test_mints_a_code_and_links_even_when_already_linked(self):
        runner = self.world()
        env_id = link(cfg(), runner, HOST)
        self.assertEqual(env_id, ENV_ID)
        seq = labels(runner)
        self.assertIn("exec t3 pair --label hub-link --ttl 10m", seq)
        link_call = next(a for a, _ in runner.calls if a[:3] == [T3, "environment", "link"])
        self.assertEqual(link_call, [T3, "environment", "link", "https://%s.%s" % (HOST, SUFFIX),
                                     "--pairing-code", CODE, "--access", "full-access"])

    def test_the_code_is_only_in_the_link_argv(self):
        runner = self.world()
        link(cfg(), runner, HOST)
        for argv, stdin in runner.calls:
            self.assertEqual(any(CODE in a for a in argv), argv[:3] == [T3, "environment", "link"], argv)
            self.assertNotIn(CODE, stdin or "")

    def test_a_missing_worker_is_an_error(self):
        runner = World(sticky=[(["sbx", "ls"], rows()), (["sbx", "--cloud", "ls"], rows())])
        with self.assertRaises(ValueError) as cm:
            link(cfg(), runner, "ds9-nothing-0000")
        self.assertIn("ds9-nothing-0000", str(cm.exception))

    def test_a_pairing_failure_does_not_include_the_output(self):
        runner = self.world(queue=[(ex("local", HOST, "t3", "pair"), Result(1, "Token: %s" % CODE, "oops %s" % CODE))])
        with self.assertRaises(RuntimeError) as cm:
            link(cfg(), runner, HOST)
        self.assertNotIn(CODE, str(cm.exception))
        self.assertNotIn("oops", str(cm.exception))

    def test_no_token_line_is_a_failure(self):
        runner = self.world(queue=[(ex("local", HOST, "t3", "pair"), ok("something else\n"))])
        with self.assertRaises(RuntimeError):
            link(cfg(), runner, HOST)

    def test_link_failure_redacts_the_code(self):
        runner = self.world(queue=[([T3, "environment", "link"], Result(1, "", "rejected " + CODE))])
        with self.assertRaises(CommandError) as cm:
            link(cfg(), runner, HOST)
        self.assertNotIn(CODE, str(cm.exception))


if __name__ == "__main__":
    unittest.main()


class ReviewFollowUpTests(unittest.TestCase):
    """From the Task 7 review: hung execs, passing states, both-side names."""

    def test_passing_states_keep_waiting_instead_of_logging_in(self):
        self.assertIsNone(create._tailscale_state(_StateSbx("Starting"), HOST))
        self.assertIsNone(create._tailscale_state(_StateSbx("NoState"), HOST))
        self.assertEqual(create._tailscale_state(_StateSbx("NeedsLogin"), HOST), "NeedsLogin")
        self.assertEqual(create._tailscale_state(_StateSbx("Running"), HOST), "Running")

    def test_a_timed_out_status_exec_is_retried_not_fatal(self):
        sbx = _StateSbx("Running", code=124)
        self.assertIsNone(create._tailscale_state(sbx, HOST))
        self.assertEqual(sbx.timeouts, [15])

    def test_a_generated_name_avoids_names_on_the_other_side(self):
        taken = {"ds9-workbook-aaaa"}
        with mock.patch.object(create.secrets, "choice", side_effect=list("aaaa") + list("bbbb")):
            self.assertEqual(create.make_host(REPO, taken), "ds9-workbook-bbbb")

    def test_host_must_follow_ds9_naming(self):
        for bad in ("ds9-tail", "ds9-sp1-local", "workbook-abcd"):
            with self.assertRaises(ValueError, msg=bad):
                create_worker(cfg(), FakeRunner(), FakeAPI(FakeRunner()), repo=REPO, host=bad)


class _StateSbx:
    def __init__(self, state, code=0):
        self.state, self.code, self.timeouts = state, code, []

    def exec(self, name, argv, input=None, check=True, cwd=None, timeout=None):
        self.timeouts.append(timeout)
        return Result(self.code, json.dumps({"BackendState": self.state}), "")

