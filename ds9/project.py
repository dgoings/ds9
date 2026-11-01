"""Clone a repo into a worker, register it with T3, and pick its branch.

Every step runs inside the worker through ``sbx exec``. See the design spec,
Component B, and ``docs/spikes.md`` ("Cloning into a linked worker").
"""
from __future__ import annotations

import re
from typing import Optional, Tuple

from ds9.tools import ExecRunner, Git, Sbx
from ds9.worker import WorkerMeta

HOME = "/home/agent"
T3_BASE_DIR = HOME + "/.t3"

_REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_UUID = r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
_ADDED_RE = re.compile(r"^Added project (?P<id>%s) \(" % _UUID, re.M)


def prepare_project(
    sbx: Sbx,
    name: str,
    *,
    repo: str,
    host: str,
    branch: Optional[str] = None,
    meta: Optional[WorkerMeta] = None,
) -> Tuple[str, str, str]:
    """Return ``(project_id, clone_path, branch)``; re-running finishes what's missing.

    ``repo`` is ``owner/name``. The branch is, in order: ``branch``, the one
    ``meta`` recorded, then ``ds9/<host>``. One that exists is switched to; if
    the requested or recorded one is gone from the remote, ``ds9/<host>`` is
    used (created from the default branch if it doesn't exist either), so a
    backup never pushes to the default branch.
    """
    owner, _, repo_name = repo.partition("/")
    if not _REPO_RE.match(repo) or repo_name in (".", "..") or owner in (".", ".."):
        raise ValueError("repo must look like owner/name, not %r" % (repo,))
    path = "%s/%s" % (HOME, repo_name)
    in_worker = ExecRunner(sbx, name)

    if sbx.exec(name, ["test", "-e", path + "/.git"], check=False).code != 0:
        sbx.exec(name, ["git", "clone", "https://github.com/%s.git" % repo, path])

    project_id = meta.project_id if meta is not None else None
    if not project_id:
        project_id = _add_project(sbx, name, repo_name, path)

    chosen = _checkout(Git(in_worker, path), branch or (meta.branch if meta else None), host)
    return project_id, path, chosen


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
    current = git.current_branch()
    own = "ds9/" + host
    for candidate in ([wanted] if wanted and wanted != own else []) + [own]:
        if current == candidate or _switch_to_existing(git, candidate):
            return candidate
    git.switch_new(own, "origin/" + git.default_branch())
    return own


def _switch_to_existing(git: Git, branch: str) -> bool:
    if git.local_branch_exists(branch):
        git.switch(branch)
        return True
    if git.remote_branch_exists(branch):
        git.fetch_branch(branch)
        git.switch(branch)
        return True
    return False
