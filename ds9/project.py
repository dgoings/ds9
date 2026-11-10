"""Clone a repo into a worker, register it with T3, and pick its branch.

Every step runs inside the worker through ``sbx exec``. See the design spec,
Component B, and ``docs/spikes.md`` ("Cloning into a linked worker").
"""
from __future__ import annotations

import re
from typing import Callable, Optional, Tuple

from ds9.names import validate_host
from ds9.tools import ExecRunner, Git, Sbx
from ds9.worker import WorkerMeta

HOME = "/home/agent"
T3_BASE_DIR = HOME + "/.t3"

_REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_UUID = r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
_ADDED_RE = re.compile(r"^Added project (?P<id>%s) \(" % _UUID, re.M)
# Branch names reach git argv, so they can't start with "-" or hold globs,
# spaces or ".." (a subset of git's own ref rules).
_BRANCH_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9._/-]*$")


def prepare_project(
    sbx: Sbx,
    name: str,
    *,
    repo: str,
    host: str,
    branch: Optional[str] = None,
    meta: Optional[WorkerMeta] = None,
    on_project: Optional[Callable[[str, str], None]] = None,
) -> Tuple[str, str, str]:
    """Return ``(project_id, clone_path, branch)``; re-running finishes what's missing.

    ``repo`` is ``owner/name``. The branch is, in order: ``branch``, the one
    ``meta`` recorded, then ``ds9/<host>``. If it exists (here or on the
    remote) it is switched to; otherwise it is created under that name from
    the default branch, so a backup never pushes to the default branch.
    ``on_project(project_id, clone_path)`` is called right after a project is
    added, so the caller can record the ID before the checkout can fail.
    """
    owner, _, repo_name = repo.partition("/")
    if (not _REPO_RE.fullmatch(repo) or repo_name in (".", "..") or owner in (".", "..")
            or owner.startswith("-") or repo_name.startswith("-")):
        raise ValueError("repo must look like owner/name, not %r" % (repo,))
    validate_host(host)
    wanted = branch or (meta.branch if meta else None)
    if wanted is not None:
        _check_branch(wanted)
    path = "%s/%s" % (HOME, repo_name)
    in_worker = ExecRunner(sbx, name)

    if sbx.exec(name, ["test", "-e", path + "/.git"], check=False).code != 0:
        sbx.exec(name, ["git", "clone", "https://github.com/%s.git" % repo, path])

    project_id = meta.project_id if meta is not None else None
    if not project_id:
        project_id = _add_project(sbx, name, repo_name, path)
        if on_project is not None:
            on_project(project_id, path)

    chosen = _checkout(Git(in_worker, path), wanted, host)
    return project_id, path, chosen


def _check_branch(branch: str) -> None:
    if (not _BRANCH_RE.fullmatch(branch) or ".." in branch or "//" in branch
            or branch.endswith(("/", ".", ".lock"))):
        raise ValueError("not a usable branch name: %r" % (branch,))


def _add_project(sbx: Sbx, name: str, title: str, path: str) -> str:
    result = sbx.exec(
        name, ["t3", "project", "add", "--base-dir", T3_BASE_DIR, "--title", title, path]
    )
    found = _ADDED_RE.search(result.stdout)
    if not found:
        output = (result.stdout + result.stderr).strip()
        raise RuntimeError("could not read the project ID from `t3 project add` output: %r" % output)
    return found.group("id")


def _checkout(git: Git, wanted: Optional[str], host: str) -> str:
    target = wanted or "ds9/" + host
    if git.current_branch() == target or _switch_to_existing(git, target):
        return target
    git.switch_new(target, "origin/" + git.default_branch())
    return target


def _switch_to_existing(git: Git, branch: str) -> bool:
    if git.local_branch_exists(branch):
        git.switch(branch)
        return True
    if git.remote_branch_exists(branch):
        git.fetch_branch(branch)
        git.switch(branch)
        return True
    return False
