"""Back up a worker's work before anything could destroy it.

Shared by ``move``, ``rm`` and ``sweep``. See the design spec, "Backups".
Every git command runs inside the worker through ``ExecRunner``.
"""
from __future__ import annotations

import sys
from dataclasses import dataclass, field
from typing import List, Optional, Tuple

from ds9.run import CommandError
from ds9.tools import ExecRunner, Git, Sbx

HOME = "/home/agent"

# Repos are the directories under HOME that have a `.git` (a directory, or a
# file for a linked worktree).
# It always exits 0: a non-repo directory or an empty HOME isn't an error.
_FIND_REPOS = 'for d in %s/*/; do if [ -e "$d.git" ]; then echo "${d%%/}"; fi; done; true' % HOME


class BackupError(Exception):
    """A push failed. The message names the checkout and git's stderr."""

    def __init__(self, checkout: str, stderr: str):
        self.checkout = checkout
        self.stderr = stderr
        super().__init__("could not push %s: %s" % (checkout, stderr))


class BackupStartError(BackupError):
    """A stopped worker would not start, so there was nothing to back up from."""

    def __init__(self, name: str, detail: str):
        self.checkout = name
        self.stderr = detail
        Exception.__init__(self, "could not start stopped worker %s to back it up: %s" % (name, detail))


@dataclass
class BackupReport:
    pushed: List[str] = field(default_factory=list)       # "<checkout>:<branch>"
    skipped: List[str] = field(default_factory=list)      # checkouts left alone
    wip_commits: List[str] = field(default_factory=list)  # new commit SHAs
    started: bool = False                                 # the worker was stopped


def backup_worker(runner, sbx: Sbx, name: str, *, host: str, reason: str) -> BackupReport:
    """Commit and push every checkout in worker ``name`` that has unsaved work.

    ``reason`` ("moving to cloud" or "removal") ends the WIP commit message.
    Branch names use ``host``, the worker's tailnet hostname, because the sbx
    name can change in a move. ``runner`` is the caller's runner; git runs
    through ``sbx`` itself, so it is not used here. A push failure raises
    ``BackupError`` at once and later checkouts are left untouched.
    """
    report = BackupReport()
    row = next((r for r in sbx.ls() if r.get("name") == name), None)
    if row is not None and row.get("status") in ("stopped", "stopping"):
        report.started = True
        print("ds9: starting stopped worker %s to back it up" % name, file=sys.stderr)
        # Not left to the first exec: a failure to start is its own error.
        try:
            sbx.start(name)
        except CommandError as exc:
            raise BackupStartError(name, exc.result.stderr.strip() or exc.result.stdout.strip()) from None
        except RuntimeError as exc:  # still stopping after the wait
            raise BackupStartError(name, str(exc)) from None

    in_worker = ExecRunner(sbx, name)
    message = "ds9: WIP before " + reason
    for checkout, branch in _checkouts(sbx, name, in_worker):
        _back_up_checkout(Git(in_worker, checkout), checkout, branch, host, message, report)
    return report


def _checkouts(sbx: Sbx, name: str, in_worker: ExecRunner) -> List[Tuple[str, Optional[str]]]:
    """``(path, branch)`` of each checkout under HOME, a worktree once only."""
    listing = sbx.exec(name, ["sh", "-c", _FIND_REPOS]).stdout
    found: List[Tuple[str, Optional[str]]] = []
    seen = set()
    for repo in listing.splitlines():
        for path, branch in Git(in_worker, repo).worktrees():
            if (path == HOME or path.startswith(HOME + "/")) and path not in seen:
                seen.add(path)
                found.append((path, branch))
    return found


def _back_up_checkout(
    git: Git, checkout: str, branch: Optional[str], host: str, message: str, report: BackupReport
) -> None:
    if branch is None or branch == git.default_branch():
        # The default branch is never committed to or pushed: changes, and
        # commits that exist only here, go to a new WIP branch.
        if not git.is_dirty() and not _commits_only_here(git, branch):
            report.skipped.append(checkout)
            return
        branch = _free_wip_name(git, host, detached=branch is None)
        git.switch_new(branch, "HEAD")
    sha = git.commit_all(message)
    if sha is not None:
        report.wip_commits.append(sha)
    elif not git.unpushed(branch):
        report.skipped.append(checkout)
        return
    try:
        git.push(branch)
    except CommandError as exc:
        raise BackupError(checkout, exc.result.stderr.strip() or exc.result.stdout.strip()) from None
    report.pushed.append("%s:%s" % (checkout, branch))


def _commits_only_here(git: Git, branch: Optional[str]) -> bool:
    """True if HEAD has commits no remote branch has (lost if the worker goes)."""
    if branch is None:
        result = git._run("branch", "-r", "--contains", "HEAD", check=False)
        return result.code != 0 or not result.stdout.strip()
    return git.unpushed(branch)


def _free_wip_name(git: Git, host: str, detached: bool) -> str:
    """``ds9/<host>-wip``, else ``-wip-2``, ``-wip-3``, ... first not taken.

    A detached HEAD skips the plain name and starts at ``-wip-2``.
    """
    base = "ds9/%s-wip" % host
    if not detached and not git.branch_exists(base):
        return base
    n = 2
    while git.branch_exists("%s-%d" % (base, n)):
        n += 1
    return "%s-%d" % (base, n)
