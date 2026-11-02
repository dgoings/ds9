"""Wrappers around ``sbx``, ``t3``, ``tailscale`` and ``git``.

Argv building and output parsing only. Every process starts through the
``Runner`` passed in, so tests use ``tests.fakes.FakeRunner`` and fixtures
copied from real output. Inside a worker, ``T3`` and ``Git`` take an
``ExecRunner`` and run through ``Sbx.exec``.
"""
from __future__ import annotations

import json
import re
import time
from typing import Any, Dict, List, Optional, Tuple

from ds9.run import CommandError, Result

# `sbx move --to cloud` prints these lines (see docs/spikes.md, "sbx move").
_MOVED_RE = re.compile(r"^Moved to cloud sandbox (?P<name>\S+) \((?P<id>\S+)\)\s*$", re.M)
_TEMPLATE_RE = re.compile(r"^\s*Template:\s+(?P<id>tmpl_\S+)", re.M)


# Patched by tests.
_sleep = time.sleep
_clock = time.monotonic

# `sbx create` (a cloud one uploads the kits) and `sbx move` can take minutes.
LONG_CALL_TIMEOUT = 1800
START_STOPPING_WAIT = 120
START_POLL = 5
START_EXEC_TIMEOUT = 120


class SbxTimeout(RuntimeError):
    """A long ``sbx`` call ran out of time. The message names the step."""


class Sbx:
    """The ``sbx`` CLI, local or cloud (``--cloud``)."""

    def __init__(self, runner, side: str):
        if side not in ("local", "cloud"):
            raise ValueError("side must be 'local' or 'cloud', not %r" % (side,))
        self.runner = runner
        self.side = side

    def _argv(self, *args: str) -> List[str]:
        prefix = ["sbx", "--cloud"] if self.side == "cloud" else ["sbx"]
        return prefix + list(args)

    def _require_cloud(self) -> None:
        if self.side != "cloud":
            raise ValueError("this is a cloud-only operation")

    def create(
        self,
        name: str,
        image: str,
        kits: List[str],
        ttl: Optional[str] = None,
        env: Optional[Dict[str, str]] = None,
    ) -> None:
        """Create a sandbox with no workspace mount.

        Egress comes from the kits' network rules, never ``--allow-network``.
        Cloud requires ``ttl``; local ignores it. stdin is closed so a prompt
        fails fast instead of hanging. ``env`` is the whole environment for
        the ``sbx`` process (``Runner.run`` replaces it, not merges), e.g.
        ``dict(os.environ, BUILDX_BUILDER="ds9-builder")``.
        """
        args = ["create", "--name", name, "--cpus", "4", "--memory", "8g"]
        if self.side == "cloud":
            if not ttl:
                raise ValueError("a cloud sandbox needs a ttl")
            args += ["--ttl", ttl, "--on-timeout", "stop", "--no-progress"]
        args.append(image)
        for kit in kits:
            args += ["--kit", kit]
        self._long(args[0], self._argv(*args), env=env)

    def _long(self, step: str, argv: List[str], env: Optional[Dict[str, str]] = None) -> Result:
        """Run a call that may take minutes, with stdin closed and a 30-minute limit."""
        try:
            return self.runner.run(argv, input="", env=env, timeout=LONG_CALL_TIMEOUT)
        except CommandError as exc:
            if exc.result.code == 124:  # Runner.run reports a timeout as code 124
                raise SbxTimeout("sbx %s timed out after %d minutes" % (step, LONG_CALL_TIMEOUT // 60)) from None
            raise

    def exec(
        self,
        name: str,
        argv: List[str],
        input: Optional[str] = None,
        check: bool = True,
        *,
        cwd: Optional[str] = None,
        timeout: Optional[float] = None,
    ) -> Result:
        # No --user: cloud rejects it. `-i` only when there is stdin to send.
        args = ["exec"]
        if input is not None:
            args.append("-i")
        if cwd is not None:
            args += ["-w", cwd]
        args += [name, "--"] + list(argv)
        return self.runner.run(self._argv(*args), input=input, check=check, timeout=timeout)

    def cp(self, src: str, dst: str) -> None:
        self.runner.run(self._argv("cp", src, dst))

    def start(self, name: str) -> None:
        """Start a stopped sandbox.

        ``sbx`` has no start command: an exec starts a stopped sandbox (about
        a second; its progress goes to stderr). One that is still ``stopping``
        refuses exec, so that is waited out first, up to two minutes. A cloud
        sandbox's TTL begins again at its original TTL when it starts.
        """
        deadline = _clock() + START_STOPPING_WAIT
        while self._status(name) == "stopping":
            if _clock() >= deadline:
                raise RuntimeError(
                    "%s is still stopping after %ds; try again in a minute" % (name, START_STOPPING_WAIT)
                )
            _sleep(START_POLL)
        self.exec(name, ["true"], timeout=START_EXEC_TIMEOUT)

    def _status(self, name: str) -> Optional[str]:
        row = next((r for r in self.ls() if r.get("name") == name), None)
        return row.get("status") if row else None

    def stop(self, name: str) -> None:
        self.runner.run(self._argv("stop", name))

    def rm(self, name: str) -> None:
        self.runner.run(self._argv("rm", "--force", name))

    def ls(self) -> List[Dict[str, Any]]:
        return _json_list(self.runner.run(self._argv("ls", "--json")).stdout)

    def move_to_cloud(self, name: str, ttl: str) -> Tuple[str, str]:
        """Move a local sandbox to cloud; return ``(new_name, template_id)``.

        ``--name`` asks sbx to keep the name, as the move spike did.
        ``new_name`` is the name sbx printed, so a suffix it added on a
        collision is kept. The template backs the sandbox and has to be
        removed after it (``template_rm``).
        """
        if self.side != "local":
            raise ValueError("move_to_cloud runs on the local side")
        out = self._long(
            "move",
            self._argv("move", name, "--to", "cloud", "--ttl", ttl, "--on-timeout", "stop", "-f",
                       "--name", name),
        ).stdout
        moved = _MOVED_RE.search(out)
        template = _TEMPLATE_RE.search(out)
        if not moved or not template:
            raise RuntimeError("could not read the new sandbox from `sbx move` output: %r" % out[-500:])
        return moved.group("name"), template.group("id")

    def templates(self) -> List[Dict[str, Any]]:
        self._require_cloud()
        return _json_list(self.runner.run(self._argv("template", "ls", "--json")).stdout)

    def template_rm(self, template_id: str) -> None:
        self._require_cloud()
        self.runner.run(self._argv("template", "rm", "--force", template_id))


class ExecRunner:
    """A ``Runner`` that runs inside one sandbox, through ``Sbx.exec``."""

    def __init__(self, sbx: Sbx, name: str):
        self.sbx = sbx
        self.name = name

    def run(
        self,
        argv: List[str],
        *,
        input: Optional[str] = None,
        check: bool = True,
        cwd: Optional[str] = None,
        env: Optional[Dict[str, str]] = None,
        timeout: Optional[float] = None,
    ) -> Result:
        if env is not None:
            # Environment values would end up in `sbx exec` argv.
            raise ValueError("ExecRunner does not pass an environment")
        return self.sbx.exec(self.name, argv, input=input, check=check, cwd=cwd, timeout=timeout)


class T3:
    def __init__(self, runner, cli: str):
        self.runner = runner
        self.cli = cli

    def _run(self, *args: str, input: Optional[str] = None) -> Result:
        return self.runner.run([self.cli] + list(args), input=input)

    def environment_link(self, url: str, pairing_code: str) -> str:
        """Link an environment and return its id.

        ``t3 environment link`` reads the code only from ``--pairing-code``;
        its help documents no stdin form. So the code is in argv for the life
        of the process (and, through ``ExecRunner``, in ``sbx exec``'s argv).
        The code is single-use and short-lived, and never logged here.
        """
        try:
            self._run("environment", "link", url, "--pairing-code", pairing_code, "--access", "full-access")
        except CommandError as exc:
            raise _redacted(exc, pairing_code) from None
        wanted = url.rstrip("/")
        for env in self.environment_list():
            if any(u.rstrip("/") == wanted for u in env.get("urls", [])):
                return env["environmentId"]
        raise RuntimeError("linked %s but it is not in `t3 environment list`" % url)

    def environment_list(self) -> List[Dict[str, Any]]:
        return _json_list(self._run("environment", "list", "--json").stdout)

    def environment_unlink(self, environment_id: str) -> None:
        self._run("environment", "unlink", environment_id)

    def thread_list(self, project: str) -> List[Dict[str, Any]]:
        return _json_list(self._run("thread", "list", "--project", project, "--json").stdout)

    def thread_show(self, thread_id: str, messages: int = 1) -> Dict[str, Any]:
        out = self._run("thread", "show", thread_id, "--messages", str(messages), "--json").stdout
        return json.loads(out)

    def thread_send(self, thread_id: str, message: str) -> None:
        # `-` makes t3 read the message from stdin.
        self._run("thread", "send", thread_id, "-", input=message)


def _redacted(exc: CommandError, secret: str) -> CommandError:
    """The same failure with ``secret`` removed from argv and output."""

    def scrub(text: str) -> str:
        return text.replace(secret, "<redacted>")

    result = Result(exc.result.code, scrub(exc.result.stdout), scrub(exc.result.stderr))
    return CommandError([scrub(a) for a in exc.argv], result)


class Tailnet:
    def __init__(self, runner):
        self.runner = runner

    def _status(self) -> Dict[str, Any]:
        status = json.loads(self.runner.run(["tailscale", "status", "--json"]).stdout)
        if not status.get("Self"):
            raise RuntimeError("tailscale has no node here (state %s)" % status.get("BackendState"))
        return status

    def self_login(self) -> str:
        status = self._status()
        return status["User"][str(status["Self"]["UserID"])]["LoginName"]

    def self_dns(self) -> str:
        return self._status()["Self"]["DNSName"].rstrip(".")

    def tailnet_suffix(self) -> str:
        status = self._status()
        suffix = status.get("MagicDNSSuffix")
        if suffix:
            return suffix
        return status["Self"]["DNSName"].rstrip(".").partition(".")[2]


class Git:
    """Git in one directory. Uses ``-C`` so any ``Runner`` works."""

    def __init__(self, runner, cwd: str):
        self.runner = runner
        self.cwd = cwd

    def _run(self, *args: str, check: bool = True) -> Result:
        return self.runner.run(["git", "-C", self.cwd] + list(args), check=check)

    def worktrees(self) -> List[Tuple[str, Optional[str]]]:
        """``(path, branch)`` for every worktree; ``branch`` is None if detached."""
        out = self._run("worktree", "list", "--porcelain").stdout
        found: List[Tuple[str, Optional[str]]] = []
        path: Optional[str] = None
        branch: Optional[str] = None
        for line in out.splitlines() + [""]:
            if line.startswith("worktree "):
                path, branch = line[len("worktree "):], None
            elif line.startswith("branch "):
                ref = line[len("branch "):]
                branch = ref[len("refs/heads/"):] if ref.startswith("refs/heads/") else ref
            elif not line and path is not None:
                found.append((path, branch))
                path, branch = None, None
        return found

    def current_branch(self) -> Optional[str]:
        return self._run("branch", "--show-current").stdout.strip() or None

    def default_branch(self) -> str:
        head = self._run("symbolic-ref", "--short", "refs/remotes/origin/HEAD", check=False)
        if head.code == 0 and head.stdout.strip():
            name = head.stdout.strip()
            return name[len("origin/"):] if name.startswith("origin/") else name
        for name in ("main", "master"):
            if self._run("show-ref", "--verify", "--quiet", "refs/remotes/origin/" + name, check=False).code == 0:
                return name
        raise RuntimeError("cannot tell the default branch of %s" % self.cwd)

    def is_dirty(self) -> bool:
        return bool(self._run("status", "--porcelain").stdout.strip())

    def commit_all(self, message: str) -> Optional[str]:
        """Commit everything, untracked files included. None if nothing changed."""
        if not self.is_dirty():
            return None
        self._run("add", "-A")
        self._run("commit", "-m", message)
        return self._run("rev-parse", "HEAD").stdout.strip()

    def switch_new(self, branch: str, start: str) -> None:
        self._run("switch", "-c", branch, start)

    def switch(self, branch: str) -> None:
        self._run("switch", branch)

    def fetch_branch(self, branch: str) -> None:
        # Full refs, so the name can't be read as a pattern or another ref.
        self._run("fetch", "origin", "refs/heads/%s:refs/remotes/origin/%s" % (branch, branch))

    def local_branch_exists(self, branch: str) -> bool:
        return self._run("show-ref", "--verify", "--quiet", "refs/heads/" + branch, check=False).code == 0

    def remote_branch_exists(self, branch: str) -> bool:
        """Ask origin (network). ``ls-remote --exit-code`` exits 2 for no match.

        The full ref is asked for: a bare name would match by tail
        (``dev`` matches ``refs/heads/feature/dev``).
        """
        result = self._run("ls-remote", "--exit-code", "--heads", "origin", "refs/heads/" + branch,
                           check=False)
        if result.code == 0:
            return True
        if result.code == 2:
            return False
        raise CommandError(["git", "-C", self.cwd, "ls-remote", "origin", branch], result)

    def push(self, branch: str) -> None:
        self._run("push", "-u", "origin", branch)

    def branch_exists(self, branch: str) -> bool:
        """True if ``branch`` exists locally or as ``origin/<branch>`` (no network)."""
        for ref in ("refs/heads/" + branch, "refs/remotes/origin/" + branch):
            if self._run("show-ref", "--verify", "--quiet", ref, check=False).code == 0:
                return True
        return False

    def unpushed(self, branch: str) -> bool:
        """True if ``branch`` has commits origin lacks.

        A branch origin doesn't have counts only the commits no origin branch
        has: a new branch that adds nothing (a fresh worker's) has nothing to
        back up. Compares against remote-tracking refs, which a push updates,
        so it needs no network.
        """
        remote = "refs/remotes/origin/" + branch
        if self._run("rev-parse", "--verify", "--quiet", remote, check=False).code != 0:
            count = self._run("rev-list", "--count", branch, "--not", "--remotes=origin").stdout.strip()
            return int(count or "0") > 0
        count = self._run("rev-list", "--count", "origin/%s..%s" % (branch, branch)).stdout.strip()
        return int(count or "0") > 0


def _json_list(text: str) -> List[Dict[str, Any]]:
    return json.loads(text) if text.strip() else []
