"""Which kits a worker for a repo is created with.

The base kits (``kits/harness``, ``kits/tailnet``) come first, then whatever
the repo declares in ``.ds9/sandbox.json``::

    {"kits": ["./.ds9/kit", "docker.io/acme/kit:1.0"]}

An entry is a kit reference (has a ``/`` and a ``:`` or ``@``, handed to sbx
as is) or a folder inside the repo (starts with ``./``), which is fetched at
the repo's ref into ``<ds9 home>/cache/kits``. Everything external goes
through the injected ``Runner``.
"""
from __future__ import annotations

import base64
import binascii
import json
import os
import posixpath
import re
import shutil
from typing import List, Optional, Tuple
from urllib.parse import quote

from ds9.config import Config, ds9_home

DECLARATION = ".ds9/sandbox.json"

_KITS_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "kits")
_REPO_RE = re.compile(r"^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$")
_SHA_RE = re.compile(r"^[0-9a-f]{40}$")


class KitError(ValueError):
    """A repo's kit declaration can't be used. The message names the repo."""


def base_kits() -> List[str]:
    return [os.path.join(_KITS_DIR, "harness"), os.path.join(_KITS_DIR, "tailnet")]


def resolve_kits(cfg: Config, runner, repo: str, branch: Optional[str] = None) -> List[str]:
    """The ``--kit`` values for a worker for ``repo`` (``owner/name``) at ``branch``.

    ``branch`` None means the repo's default branch.
    """
    if not _REPO_RE.fullmatch(repo):
        raise KitError("%r is not an owner/name GitHub repo" % repo)
    kits = base_kits()
    if branch and not _branch_exists(runner, repo, branch):
        # The worker creates the branch from the default branch, so that
        # branch's declaration is the one that applies.
        branch = None
    entries = _read_declaration(runner, repo, branch)
    if not entries:
        return kits
    # Check every entry before fetching any of them.
    parsed = [(entry,) + _classify(repo, entry) for entry in entries]
    sha: Optional[str] = None
    for entry, kind, value in parsed:
        if kind == "reference":
            kits.append(value)
            continue
        if sha is None:
            sha = _commit_sha(runner, repo, branch)
        kits.append(_fetch_folder(runner, repo, sha, entry, value))
    return kits


def _branch_exists(runner, repo: str, branch: str) -> bool:
    result = runner.run(["gh", "api", "repos/%s/branches/%s" % (repo, quote(branch, safe="/"))], check=False)
    if result.code == 0:
        return True
    detail = result.stderr + result.stdout
    if "Not Found" in detail or "HTTP 404" in detail or "Branch not found" in detail:
        return False
    raise KitError("%s: could not check branch %s: %s" % (repo, branch, detail.strip() or "gh failed"))


def _read_declaration(runner, repo: str, branch: Optional[str]) -> List[str]:
    endpoint = "repos/%s/contents/%s" % (repo, DECLARATION)
    if branch:
        endpoint += "?ref=" + quote(branch, safe="/")
    result = runner.run(["gh", "api", endpoint], check=False)
    if result.code != 0:
        detail = result.stderr + result.stdout
        if "Not Found" in detail or "HTTP 404" in detail:
            return []
        raise KitError("%s: could not read %s: %s" % (repo, DECLARATION, detail.strip() or "gh failed"))
    try:
        body = json.loads(result.stdout)
        text = base64.b64decode(body["content"]).decode("utf-8")
        data = json.loads(text)
    except (ValueError, KeyError, TypeError, binascii.Error) as e:
        raise KitError("%s: %s is not readable JSON (%s)" % (repo, DECLARATION, e))
    kits = data.get("kits") if isinstance(data, dict) else None
    if not isinstance(kits, list) or not all(isinstance(k, str) and k for k in kits):
        raise KitError('%s: %s must be {"kits": ["<kit reference or ./path>", ...]}' % (repo, DECLARATION))
    return kits


def _classify(repo: str, entry: str) -> Tuple[str, str]:
    """``("reference", entry)`` or ``("path", repo-relative folder)``."""
    if entry.startswith("./"):
        folder = posixpath.normpath(entry)
        if folder == "." or folder == ".." or folder.startswith("../") or posixpath.isabs(folder):
            raise KitError("%s: kit entry %r: a path must stay inside the repo" % (repo, entry))
        if any(part.startswith("-") for part in folder.split("/")):
            # It would reach git as an option.
            raise KitError("%s: kit entry %r: path parts can't start with '-'" % (repo, entry))
        return "path", folder
    # A reference never looks like a host path or an option to sbx.
    if "/" in entry and (":" in entry or "@" in entry) and entry[0] not in "./~-":
        return "reference", entry
    raise KitError(
        "%s: kit entry %r is neither a kit reference (registry/name:tag) nor a ./path in the repo"
        % (repo, entry)
    )


def _commit_sha(runner, repo: str, branch: Optional[str]) -> str:
    ref = quote(branch, safe="/") if branch else "HEAD"
    result = runner.run(["gh", "api", "repos/%s/commits/%s" % (repo, ref), "--jq", ".sha"], check=False)
    sha = result.stdout.strip()
    if result.code != 0 or not _SHA_RE.match(sha):
        raise KitError(
            "%s: could not find the commit for %s: %s"
            % (repo, branch or "the default branch", (result.stderr or result.stdout).strip() or "gh failed")
        )
    return sha


def _fetch_folder(runner, repo: str, sha: str, entry: str, folder: str) -> str:
    """The cached copy of ``folder`` at ``sha``, fetched if it isn't there."""
    root = os.path.join(ds9_home(), "cache", "kits", "%s-%s" % (repo.replace("/", "-"), sha))
    dest = os.path.join(root, *folder.split("/"))
    if os.path.isdir(dest):
        return dest
    os.makedirs(os.path.dirname(root), exist_ok=True)
    # A scratch clone beside the cache entry, so the move into place stays on
    # one filesystem and a half-finished fetch is never a cache hit.
    scratch = "%s.fetch-%d" % (root, os.getpid())
    shutil.rmtree(scratch, ignore_errors=True)
    try:
        _sparse_checkout(runner, repo, sha, entry, folder, scratch)
        fetched = os.path.join(scratch, *folder.split("/"))
        # The repo controls the checkout, so a symlink anywhere on the path
        # could point outside it; the real path must stay under the scratch clone.
        inside = os.path.realpath(fetched).startswith(os.path.realpath(scratch) + os.sep)
        if not inside or os.path.islink(fetched) or not os.path.isdir(fetched):
            raise KitError("%s: kit entry %r is not a folder at %s" % (repo, entry, sha[:12]))
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        try:
            os.rename(fetched, dest)
        except OSError:
            if not os.path.isdir(dest):  # a concurrent fetch of the same folder is fine
                raise
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    return dest


def _sparse_checkout(runner, repo: str, sha: str, entry: str, folder: str, scratch: str) -> None:
    git = ["git", "-C", scratch]
    # The host's git may not have a credential for a private repo; gh does.
    # `checkout` fetches the filtered-out blobs, so it needs the helper too;
    # git passes `-c` settings on to the fetch it starts.
    helper = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"]
    # Fail on a missing credential instead of waiting at a prompt.
    no_prompt = dict(os.environ, GIT_TERMINAL_PROMPT="0")
    steps = [
        ("init", ["git", "init", "--quiet", scratch]),
        ("remote add", git + ["remote", "add", "origin", "https://github.com/%s.git" % repo]),
        ("sparse-checkout", git + ["sparse-checkout", "set", folder]),
        ("fetch", git + helper + ["fetch", "--quiet", "--depth", "1", "--filter=blob:none", "origin", sha]),
        ("checkout", git + helper + ["checkout", "--quiet", "FETCH_HEAD"]),
    ]
    for label, argv in steps:
        network = label in ("fetch", "checkout")
        result = runner.run(argv, check=False, env=no_prompt if network else None)
        if result.code != 0:
            raise KitError(
                "%s: kit entry %r: git %s failed: %s"
                % (repo, entry, label, (result.stderr or result.stdout).strip())
            )
