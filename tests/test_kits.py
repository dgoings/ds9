import base64
import json
import os
import tempfile
import unittest

from ds9.config import Config
from ds9.kits import KitError, resolve_kits
from ds9.run import Result
from tests.fakes import FakeRunner

REPO = "dgoings/ds9"
SHA = "a" * 40
KITS_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "kits")
BASE = [os.path.join(KITS_DIR, "harness"), os.path.join(KITS_DIR, "tailnet")]
DECLARATION = ["gh", "api", "repos/%s/contents/.ds9/sandbox.json" % REPO]


def branch_check(branch):
    return ["gh", "api", "repos/%s/branches/%s" % (REPO, branch)]


def declaration_at(branch):
    return ["gh", "api", DECLARATION[2] + "?ref=" + branch]


def declaration(kits):
    body = json.dumps({"kits": kits})
    content = base64.encodebytes(body.encode()).decode()  # gh wraps lines
    return Result(0, json.dumps({"sha": "blob1", "encoding": "base64", "content": content}), "")


def raw_declaration(text):
    content = base64.b64encode(text.encode()).decode()
    return Result(0, json.dumps({"sha": "blob1", "encoding": "base64", "content": content}), "")


class KitRunner(FakeRunner):
    """A FakeRunner whose `git checkout` materialises the sparse-checked-out folders."""

    def __init__(self, responses=None, folders=("kit",)):
        super().__init__(responses)
        self.folders = folders
        self.sparse = {}

    def run(self, argv, **kwargs):
        result = super().run(argv, **kwargs)
        if argv[:1] == ["git"] and "-C" in argv:
            clone = argv[argv.index("-C") + 1]
            sub = argv[argv.index("-C") + 2 :]
            while sub[:1] == ["-c"]:
                sub = sub[2:]
            if sub[:2] == ["sparse-checkout", "set"]:
                self.sparse[clone] = sub[2:]
            if sub[:1] == ["checkout"]:
                for path in self.sparse.get(clone, []):
                    if path in self.folders:
                        os.makedirs(os.path.join(clone, path))
                        with open(os.path.join(clone, path, "kit.yaml"), "w") as f:
                            f.write("schemaVersion: '3'\n")
        return result

    def git_calls(self):
        return [argv for argv, _ in self.calls if argv[:1] == ["git"]]


class ResolveKitsTests(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        old = os.environ.get("DS9_HOME")
        os.environ["DS9_HOME"] = self.home.name
        self.addCleanup(lambda: os.environ.__setitem__("DS9_HOME", old) if old else os.environ.pop("DS9_HOME"))
        self.cfg = Config()

    def cache_dir(self, path=".ds9/kit", sha=SHA):
        return os.path.join(self.home.name, "cache", "kits", "dgoings-ds9-" + sha, path)

    def test_no_declaration_gives_base_kits_only(self):
        runner = FakeRunner([(DECLARATION, Result(1, '{"message":"Not Found"}', "gh: Not Found (HTTP 404)"))])
        self.assertEqual(resolve_kits(self.cfg, runner, REPO), BASE)
        self.assertEqual(len(runner.calls), 1)

    def test_http_404_alone_also_means_no_declaration(self):
        runner = FakeRunner([(DECLARATION, Result(1, "", "HTTP 404: Not Found"))])
        self.assertEqual(resolve_kits(self.cfg, runner, REPO), BASE)

    def test_other_gh_failure_is_an_error_naming_the_repo(self):
        runner = FakeRunner([(DECLARATION, Result(1, "", "gh: HTTP 401: Bad credentials"))])
        with self.assertRaises(KitError) as ctx:
            resolve_kits(self.cfg, runner, REPO)
        self.assertIn(REPO, str(ctx.exception))
        self.assertIn("Bad credentials", str(ctx.exception))

    def test_ref_is_passed_only_when_a_branch_is_given(self):
        runner = FakeRunner([(DECLARATION, declaration([]))])
        self.assertEqual(resolve_kits(self.cfg, runner, REPO), BASE)
        self.assertEqual(runner.calls[0][0], DECLARATION)
        runner = FakeRunner([(declaration_at("feature/x"), declaration([]))])
        resolve_kits(self.cfg, runner, REPO, "feature/x")
        self.assertEqual(runner.calls[0][0], branch_check("feature/x"))
        self.assertEqual(runner.calls[1][0], declaration_at("feature/x"))

    def test_a_missing_branch_reads_the_default_branchs_kits(self):
        # The worker's new branch will be created from the default branch.
        runner = KitRunner(
            [(branch_check("brand-new"), Result(1, '{"message":"Branch not found"}', "gh: Branch not found (HTTP 404)")),
             (DECLARATION, declaration(["./.ds9/kit"])),
             (["gh", "api", "repos/%s/commits/HEAD" % REPO], Result(0, SHA, ""))],
            folders=(".ds9/kit",),
        )
        kits = resolve_kits(self.cfg, runner, REPO, "brand-new")
        self.assertEqual(kits, BASE + [self.cache_dir()])
        asked = [argv for argv, _ in runner.calls if argv[:1] == ["gh"]]
        self.assertEqual(asked[0], branch_check("brand-new"))
        self.assertEqual(asked[1], DECLARATION)  # no ?ref=
        self.assertEqual(asked[2][:3], ["gh", "api", "repos/%s/commits/HEAD" % REPO])

    def test_an_existing_branch_with_no_declaration_gets_base_kits(self):
        runner = FakeRunner([(declaration_at("dev"), Result(1, "", "gh: Not Found (HTTP 404)"))])
        self.assertEqual(resolve_kits(self.cfg, runner, REPO, "dev"), BASE)
        self.assertEqual(len(runner.calls), 2)

    def test_a_failing_branch_check_is_an_error(self):
        runner = FakeRunner([(branch_check("dev"), Result(1, "", "gh: HTTP 401: Bad credentials"))])
        with self.assertRaises(KitError) as ctx:
            resolve_kits(self.cfg, runner, REPO, "dev")
        self.assertIn(REPO, str(ctx.exception))
        self.assertIn("Bad credentials", str(ctx.exception))
        self.assertEqual(len(runner.calls), 1)

    def test_a_trailing_newline_in_the_repo_is_rejected(self):
        runner = FakeRunner()
        with self.assertRaises(KitError):
            resolve_kits(self.cfg, runner, REPO + "\n")
        self.assertEqual(runner.calls, [])

    def test_a_kit_reference_passes_through_unchanged(self):
        ref = "docker.io/dgoings/workbook-kit:1.2"
        runner = FakeRunner([(DECLARATION, declaration([ref, "ghcr.io/acme/kit@sha256:abc"]))])
        self.assertEqual(
            resolve_kits(self.cfg, runner, REPO),
            BASE + [ref, "ghcr.io/acme/kit@sha256:abc"],
        )
        self.assertEqual(len(runner.calls), 1)  # nothing fetched

    def test_a_path_resolves_into_the_cache(self):
        runner = KitRunner(
            [
                (declaration_at("main"), declaration(["./.ds9/kit"])),
                (["gh", "api", "repos/%s/commits/main" % REPO], Result(0, SHA + "\n", "")),
            ],
            folders=(".ds9/kit",),
        )
        kits = resolve_kits(self.cfg, runner, REPO, "main")
        self.assertEqual(kits, BASE + [self.cache_dir()])
        self.assertTrue(os.path.isfile(os.path.join(self.cache_dir(), "kit.yaml")))
        commits = runner.calls[2][0]
        self.assertEqual(commits[-2:], ["--jq", ".sha"])
        fetch = [a for a in runner.git_calls() if "fetch" in a][0]
        self.assertIn("--depth", fetch)
        self.assertEqual(fetch[-2:], ["origin", SHA])
        sparse = [a for a in runner.git_calls() if "sparse-checkout" in a][0]
        self.assertEqual(sparse[-1], ".ds9/kit")
        # The scratch clone is gone, and so is anything half-finished.
        self.assertEqual(os.listdir(os.path.join(self.home.name, "cache", "kits")), ["dgoings-ds9-" + SHA])

    def test_without_a_branch_the_commit_is_looked_up_at_head(self):
        runner = KitRunner(
            [(DECLARATION, declaration(["./.ds9/kit"])),
             (["gh", "api", "repos/%s/commits/HEAD" % REPO], Result(0, SHA, ""))],
            folders=(".ds9/kit",),
        )
        self.assertEqual(resolve_kits(self.cfg, runner, REPO)[-1], self.cache_dir())

    def test_a_cache_hit_makes_no_fetch(self):
        os.makedirs(self.cache_dir())
        runner = KitRunner(
            [(declaration_at("main"), declaration(["./.ds9/kit"])),
             (["gh", "api", "repos/%s/commits/main" % REPO], Result(0, SHA, ""))]
        )
        kits = resolve_kits(self.cfg, runner, REPO, "main")
        self.assertEqual(kits, BASE + [self.cache_dir()])
        self.assertEqual(runner.git_calls(), [])

    def test_a_new_commit_is_a_new_cache_entry(self):
        os.makedirs(self.cache_dir(sha="b" * 40))
        runner = KitRunner(
            [(declaration_at("main"), declaration(["./.ds9/kit"])),
             (["gh", "api", "repos/%s/commits/main" % REPO], Result(0, SHA, ""))],
            folders=(".ds9/kit",),
        )
        self.assertEqual(resolve_kits(self.cfg, runner, REPO, "main")[-1], self.cache_dir())
        self.assertTrue(runner.git_calls())

    def test_a_missing_folder_names_the_repo_and_entry(self):
        runner = KitRunner(
            [(DECLARATION, declaration(["./nope"])),
             (["gh", "api", "repos/%s/commits/HEAD" % REPO], Result(0, SHA, ""))],
            folders=(),
        )
        with self.assertRaises(KitError) as ctx:
            resolve_kits(self.cfg, runner, REPO)
        self.assertIn(REPO, str(ctx.exception))
        self.assertIn("./nope", str(ctx.exception))
        self.assertFalse(os.path.exists(self.cache_dir("nope")))

    def test_malformed_declarations_name_the_repo(self):
        for text in ["not json", "[]", "{}", '{"kits": "./x"}', '{"kits": [1]}', '{"kits": [""]}']:
            with self.subTest(text=text):
                runner = FakeRunner([(DECLARATION, raw_declaration(text))])
                with self.assertRaises(KitError) as ctx:
                    resolve_kits(self.cfg, runner, REPO)
                self.assertIn(REPO, str(ctx.exception))
                self.assertIn(".ds9/sandbox.json", str(ctx.exception))

    def test_a_response_with_no_file_content_is_malformed(self):
        runner = FakeRunner([(DECLARATION, Result(0, "[]", ""))])
        with self.assertRaises(KitError) as ctx:
            resolve_kits(self.cfg, runner, REPO)
        self.assertIn(REPO, str(ctx.exception))

    def test_entries_that_are_neither_reference_nor_path_are_rejected(self):
        for entry in ["workbook", "kits/x", "/abs/path", "../x", "name:tag", "./", "./.", ".ds9/kit",
                      "../x:1", "~/x:1", "-flag/x:1", "./--stdin", "./a/-b"]:
            with self.subTest(entry=entry):
                runner = FakeRunner([(DECLARATION, declaration([entry]))])
                with self.assertRaises(KitError) as ctx:
                    resolve_kits(self.cfg, runner, REPO)
                self.assertIn(REPO, str(ctx.exception))
                self.assertIn(entry, str(ctx.exception))
                self.assertEqual(len(runner.calls), 1)  # rejected before any fetch

    def test_paths_that_escape_the_repo_are_rejected(self):
        for entry in ["./../x", "./a/../../x", "./.."]:
            with self.subTest(entry=entry):
                runner = FakeRunner([(DECLARATION, declaration([entry]))])
                with self.assertRaises(KitError) as ctx:
                    resolve_kits(self.cfg, runner, REPO)
                self.assertIn(REPO, str(ctx.exception))
                self.assertIn(entry, str(ctx.exception))

    def test_a_bad_repo_name_is_rejected(self):
        with self.assertRaises(KitError) as ctx:
            resolve_kits(self.cfg, FakeRunner(), "not-a-repo")
        self.assertIn("not-a-repo", str(ctx.exception))

    def test_a_failed_git_step_names_the_repo_and_entry(self):
        runner = FakeRunner(
            [(DECLARATION, declaration(["./.ds9/kit"])),
             (["gh", "api", "repos/%s/commits/HEAD" % REPO], Result(0, SHA, "")),
             (["git", "init"], Result(0, "", "")),
             (["git", "-C"], Result(0, "", "")),
             (["git", "-C"], Result(0, "", "")),
             (["git", "-C"], Result(128, "", "fatal: could not read Username"))]
        )
        with self.assertRaises(KitError) as ctx:
            resolve_kits(self.cfg, runner, REPO)
        message = str(ctx.exception)
        self.assertIn(REPO, message)
        self.assertIn("./.ds9/kit", message)
        self.assertIn("could not read Username", message)

    def test_network_steps_carry_the_gh_helper_and_never_prompt(self):
        runner = KitRunner(
            [(DECLARATION, declaration(["./.ds9/kit"])),
             (["gh", "api", "repos/%s/commits/HEAD" % REPO], Result(0, SHA, ""))],
            folders=(".ds9/kit",),
        )
        envs = []
        run = runner.run
        def spy(argv, **kwargs):
            envs.append((argv, kwargs.get("env")))
            return run(argv, **kwargs)
        runner.run = spy
        resolve_kits(self.cfg, runner, REPO)
        helper = "credential.helper=!gh auth git-credential"
        for step in ("fetch", "checkout"):
            argv, env = [(a, e) for a, e in envs if a[:1] == ["git"] and step in a][0]
            self.assertIn(helper, argv)
            self.assertEqual(env["GIT_TERMINAL_PROMPT"], "0")

    def test_a_symlinked_parent_folder_is_rejected(self):
        outside = tempfile.TemporaryDirectory()
        self.addCleanup(outside.cleanup)
        os.makedirs(os.path.join(outside.name, "kit"))

        class Linker(KitRunner):
            def run(self, argv, **kwargs):
                result = FakeRunner.run(self, argv, **kwargs)
                if argv[:1] == ["git"] and "checkout" in argv:
                    clone = argv[argv.index("-C") + 1]
                    os.makedirs(clone, exist_ok=True)
                    os.symlink(outside.name, os.path.join(clone, ".ds9"))
                return result

        runner = Linker(
            [(DECLARATION, declaration(["./.ds9/kit"])),
             (["gh", "api", "repos/%s/commits/HEAD" % REPO], Result(0, SHA, ""))]
        )
        with self.assertRaises(KitError) as ctx:
            resolve_kits(self.cfg, runner, REPO)
        self.assertIn("./.ds9/kit", str(ctx.exception))
        self.assertFalse(os.path.lexists(self.cache_dir()))
        self.assertTrue(os.path.isdir(os.path.join(outside.name, "kit")))  # not moved

    def test_a_symlinked_kit_folder_is_rejected(self):
        class Linker(KitRunner):
            def run(self, argv, **kwargs):
                result = FakeRunner.run(self, argv, **kwargs)
                if argv[:1] == ["git"] and "checkout" in argv:
                    clone = argv[argv.index("-C") + 1]
                    os.makedirs(os.path.join(clone, ".ds9"))
                    os.symlink("/etc", os.path.join(clone, ".ds9", "kit"))
                return result

        runner = Linker(
            [(DECLARATION, declaration(["./.ds9/kit"])),
             (["gh", "api", "repos/%s/commits/HEAD" % REPO], Result(0, SHA, ""))]
        )
        with self.assertRaises(KitError) as ctx:
            resolve_kits(self.cfg, runner, REPO)
        self.assertIn("./.ds9/kit", str(ctx.exception))
        self.assertFalse(os.path.lexists(self.cache_dir()))


if __name__ == "__main__":
    unittest.main()
