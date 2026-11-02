"""``ds9 create`` and ``ds9 link``: make a sandbox ready for delegation.

Every step checks first and skips when it is already done, so re-running
``create --host <existing>`` finishes whatever is missing and a re-run on a
finished worker makes only read calls. See the design spec, Components B
and C, and ``docs/spikes.md`` ("Cloning into a linked worker").
"""
from __future__ import annotations

import json
import os
import re
import secrets
import time
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional

from ds9.config import Config
from ds9.kits import resolve_kits
from ds9.names import validate_host
from ds9.project import _REPO_RE, _check_branch, prepare_project
from ds9.tools import Sbx, SbxTimeout, T3, Tailnet
from ds9.worker import WorkerMeta, find_worker, read_meta, write_meta

BUILDER = "ds9-builder"
POLL_INTERVAL = 3
POLL_TIMEOUT = 180
PAIR_ARGV = ["t3", "pair", "--label", "hub-link", "--ttl", "10m"]

_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"
# ds9's own naming: `ds9-<repo>-<4 random chars>`. Sandboxes made some other
# way (ds9-tail, ds9-sp1-local) don't count against local capacity.
_WORKER_NAME_RE = re.compile(r"^ds9-[a-z0-9-]+-[a-z0-9]{4}$")
_TOKEN_RE = re.compile(r"^Token:\s*(\S+)", re.M)

# Patched by tests.
_sleep = time.sleep
_clock = time.monotonic


class CreateError(RuntimeError):
    """A step failed after the sandbox existed. The message says how to clean up."""

    def __init__(self, host: str, detail: str):
        self.host = host
        self.detail = detail
        super().__init__(
            "%s\nWorker %s exists: `ds9 rm %s` removes it, or re-run with --host %s to finish it."
            % (detail, host, host, host)
        )


class LazyTailscaleAPI:
    """Builds the real client on first use, so the keychain is read only when a login happens."""

    def __init__(self, factory: Callable[[], Any]):
        self._factory = factory
        self._api: Any = None

    def _get(self) -> Any:
        if self._api is None:
            self._api = self._factory()
        return self._api

    def free_hostname(self, hostname: str) -> List[str]:
        return self._get().free_hostname(hostname)

    def mint_login_key(self) -> str:
        return self._get().mint_login_key()

    def list_sbx_nodes(self) -> List[Dict[str, Any]]:
        return self._get().list_sbx_nodes()


def make_host(repo: str, taken: "set[str]") -> str:
    """``ds9-<repo name, a-z0-9, at most 28 chars>-<4 random a-z0-9>``, not in ``taken``."""
    name = repo.rpartition("/")[2]
    slug = re.sub(r"[^a-z0-9]", "-", name.lower())[:28]
    for _ in range(50):
        suffix = "".join(secrets.choice(_ALPHABET) for _ in range(4))
        host = "ds9-%s-%s" % (slug, suffix)
        if host not in taken:
            return validate_host(host)
    raise RuntimeError("could not find an unused host name for %s" % repo)


def create_worker(
    cfg: Config,
    runner,
    api,
    *,
    repo: str,
    branch: Optional[str] = None,
    side: str = "local",
    host: Optional[str] = None,
    task: Optional[Dict[str, str]] = None,
    log: Optional[Callable[[str], None]] = None,
) -> Dict[str, str]:
    """Create (or finish) a worker for ``repo`` and return its description.

    ``api`` is the Tailscale API client (``free_hostname``, ``mint_login_key``).
    ``task`` may hold ``task_id``, ``task_title`` and ``board``. Refusals
    before the sandbox exists raise ``ValueError``; a failure after it
    exists raises ``CreateError``.
    """
    log = log or (lambda message: None)
    if side not in ("local", "cloud"):
        raise ValueError("side must be 'local' or 'cloud', not %r" % (side,))
    _check_repo(repo)
    if branch is not None:
        _check_branch(branch)
    if host is not None:
        validate_host(host)
        if not _WORKER_NAME_RE.match(host):
            raise ValueError(
                "%s is not a ds9 worker name: they look like ds9-<repo>-<4 letters or digits>" % host
            )

    sbx = Sbx(runner, side)
    other = "cloud" if side == "local" else "local"
    # Both sides, so neither --host nor a generated name can collide with a
    # sandbox on the other side (whose tailnet node free_hostname would delete).
    # These reads come before the capacity check because it needs them.
    listings: Dict[str, List[Dict[str, Any]]] = {side: sbx.ls(), other: Sbx(runner, other).ls()}

    existing = _find_row(listings.get(side, []), host)
    if host is not None and _find_row(listings.get(other, []), host) is not None:
        raise ValueError(
            "%s is a %s sandbox, not a %s one. Use --%s, or pick another --host."
            % (host, other, side, other)
        )
    if existing is not None and existing.get("status") != "running":
        start_hint = " `ds9 start %s` starts it, or" % host if existing.get("status") == "stopped" else ""
        raise ValueError("%s is %s.%s `ds9 rm %s` removes it."
                         % (host, existing.get("status"), start_hint, host))
    if side == "local":
        _check_capacity(cfg, listings["local"], host)

    if existing is None:
        taken = {row.get("name") for rows in listings.values() for row in rows}
        host = host or make_host(repo, taken)
        _ensure_builder(runner)
        kits = resolve_kits(cfg, runner, repo, branch)
        log("creating %s sandbox %s" % (side, host))
        try:
            sbx.create(
                host,
                cfg.claude_image,
                kits,
                ttl=cfg.cloud_ttl if side == "cloud" else None,
                env=dict(os.environ, BUILDX_BUILDER=BUILDER),
            )
        except SbxTimeout as exc:
            # sbx was killed part way; the sandbox may exist.
            raise CreateError(host, str(exc)) from None
    assert host is not None

    meta = None
    if existing is not None:
        # Before the cleanup advice below applies: this is someone else's worker.
        meta = read_meta(sbx, host)
        if meta is not None and meta.repo != repo:
            raise ValueError("%s is a worker for %s, not %s" % (host, meta.repo, repo))

    try:
        return _finish(cfg, runner, api, sbx, host, repo, branch, side, task or {}, meta, log)
    except CreateError:
        raise
    except Exception as exc:
        raise CreateError(host, str(exc)) from exc


def link(cfg: Config, runner, host: str) -> str:
    """Link worker ``host`` to the hub's T3 and return the ``environmentId``.

    Always mints a new pairing code, so an expired or missing link is
    renewed (relinking keeps the same environment ID).
    """
    found = find_worker(cfg, runner, host)
    if found is None:
        raise ValueError("no worker %s on this machine or in cloud" % host)
    side, name = found
    return _link(cfg, runner, Sbx(runner, side), name, worker_url(runner, host))


def worker_url(runner, host: str) -> str:
    return "https://%s.%s" % (host, Tailnet(runner).tailnet_suffix())


# -- steps -------------------------------------------------------------------


def _finish(cfg, runner, api, sbx, host, repo, branch, side, task, meta, log):
    log("waiting for tailscaled")
    state = _poll("tailscaled", host, lambda: _tailscale_state(sbx, host))
    if state != "Running":
        log("logging %s into the tailnet" % host)
        # The old node holding this hostname (if any) must go, or the new one
        # becomes <host>-1.
        api.free_hostname(host)
        sbx.exec(host, ["ds9-tailscale-login", host], input=api.mint_login_key(), timeout=120)

    url = worker_url(runner, host)
    log("waiting for HTTPS at %s" % url)
    _poll("HTTPS at %s" % url, host, lambda: _https_up(runner, url))

    t3 = T3(runner, cfg.t3_cli)
    environment_id = _linked_environment(t3, url)
    if environment_id is None:
        log("linking %s to T3" % host)
        environment_id = _pair_and_link(t3, sbx, host, url)

    _set_git_identity(runner, sbx, host, log)

    log("setting up the project")
    hub_host = _hub_host_reader(runner)
    current = {"meta": meta}

    def record(project_id: str, clone_path: str) -> None:
        # Right after `t3 project add`: a failure later must not lose the ID,
        # or a re-run would add the project again. The branch is the one the
        # checkout will end on.
        current["meta"] = _write_meta(
            cfg, runner, sbx, host, current["meta"], repo,
            branch or (meta.branch if meta else None) or "ds9/" + host,
            project_id, clone_path, task, hub_host)

    project_id, clone_path, chosen = prepare_project(
        sbx, host, repo=repo, host=host, branch=branch, meta=meta, on_project=record
    )
    _write_meta(cfg, runner, sbx, host, current["meta"], repo, chosen, project_id, clone_path, task,
                hub_host)

    return {
        "host": host,
        "sbx_name": host,
        "side": side,
        "url": url,
        "environmentId": environment_id,
        "projectId": project_id,
        "repo": repo,
        "branch": chosen,
    }


def _check_repo(repo: str) -> None:
    owner, _, name = repo.partition("/")
    if (not _REPO_RE.fullmatch(repo) or name in (".", "..") or owner in (".", "..")
            or owner.startswith("-") or name.startswith("-")):
        raise ValueError("repo must look like owner/name, not %r" % (repo,))


def _find_row(rows: List[Dict[str, Any]], host: Optional[str]) -> Optional[Dict[str, Any]]:
    if host is None:
        return None
    return next((row for row in rows if row.get("name") == host), None)


def running_local_workers(local_rows: List[Dict[str, Any]], host: Optional[str] = None) -> List[str]:
    """Names of running local ds9 workers other than ``host``, as capacity counts them."""
    return [
        row.get("name") for row in local_rows
        if row.get("status") == "running"
        and _WORKER_NAME_RE.match(row.get("name") or "")
        and row.get("name") != host
    ]


def _check_capacity(cfg: Config, local_rows: List[Dict[str, Any]], host: Optional[str]) -> None:
    running = running_local_workers(local_rows, host)
    if len(running) >= cfg.max_local_workers:
        raise ValueError(
            "%d local workers are already running (the limit is %d): %s. "
            "Use --cloud, or stop one with `ds9 stop <host>`."
            % (len(running), cfg.max_local_workers, ", ".join(running))
        )


def _ensure_builder(runner) -> None:
    # Local kit folders are built on this machine and need an OCI-capable builder.
    if runner.run(["docker", "buildx", "inspect", BUILDER], check=False).code != 0:
        runner.run(["docker", "buildx", "create", "--name", BUILDER, "--driver", "docker-container"])


def _poll(step: str, host: str, attempt: Callable[[], Any]) -> Any:
    """Call ``attempt`` every 3s until it returns non-None, for up to 180s."""
    deadline = _clock() + POLL_TIMEOUT
    while True:
        value = attempt()
        if value is not None:
            return value
        if _clock() >= deadline:
            raise CreateError(host, "timed out after %ds waiting for %s" % (POLL_TIMEOUT, step))
        _sleep(POLL_INTERVAL)


# States that settle whether a login is needed. Others ("NoState",
# "Starting") are passing, so the wait goes on: a worker that is just coming
# back up must not be logged in again, which would delete its own node.
_SETTLED_STATES = ("Running", "NeedsLogin", "NeedsMachineAuth", "Stopped")


def _tailscale_state(sbx: Sbx, host: str) -> Optional[str]:
    # A per-call timeout, so one hung exec can't outlast the poll's deadline
    # (a timeout comes back as code 124 and is retried).
    result = sbx.exec(host, ["tailscale", "status", "--json"], check=False, timeout=15)
    if result.code != 0:
        return None
    state = _backend_state(result.stdout)
    return state if state in _SETTLED_STATES else None


def _backend_state(text: str) -> Optional[str]:
    try:
        data = json.loads(text)
    except ValueError:
        return None
    return data.get("BackendState") if isinstance(data, dict) else None


def _https_up(runner, url: str):
    result = runner.run(
        ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "5", url + "/"],
        check=False,
        timeout=15,
    )
    return True if result.stdout.strip() == "200" else None


def _linked_environment(t3: T3, url: str) -> Optional[str]:
    wanted = url.rstrip("/")
    for env in t3.environment_list():
        if any(u.rstrip("/") == wanted for u in env.get("urls", [])):
            return env["environmentId"]
    return None


def _mint_code(sbx: Sbx, name: str) -> str:
    result = sbx.exec(name, PAIR_ARGV, check=False, timeout=60)
    found = _TOKEN_RE.search(result.stdout + "\n" + result.stderr) if result.code == 0 else None
    if not found:
        # No output in the message: it may hold the code.
        raise RuntimeError("could not mint a pairing code in %s (is t3 running there?)" % name)
    return found.group(1)


def _link(cfg: Config, runner, sbx: Sbx, name: str, url: str) -> str:
    return _pair_and_link(T3(runner, cfg.t3_cli), sbx, name, url)


def _pair_and_link(t3: T3, sbx: Sbx, name: str, url: str) -> str:
    # `t3 environment link` takes the code only as an argument, so this is
    # the one place it is in argv. T3 redacts it from any failure.
    return t3.environment_link(url, _mint_code(sbx, name))


def _set_git_identity(runner, sbx: Sbx, host: str, log: Callable[[str], None]) -> None:
    """Cloud workers have no identity. Copy the hub's, but never replace one."""
    if sbx.exec(host, ["git", "config", "--global", "user.email"], check=False).stdout.strip():
        return
    name = runner.run(["git", "config", "--global", "user.name"], check=False).stdout.strip()
    email = runner.run(["git", "config", "--global", "user.email"], check=False).stdout.strip()
    if not email:
        log("warning: the hub has no global git user.email, so %s has no git identity" % host)
        return
    if name:
        sbx.exec(host, ["git", "config", "--global", "user.name", name])
    sbx.exec(host, ["git", "config", "--global", "user.email", email])


def _hub_host_reader(runner) -> Callable[[], Optional[str]]:
    """The hub's tailnet DNS name, read once and only if wanted; None if it can't be read."""
    cache: List[Optional[str]] = []

    def read() -> Optional[str]:
        if not cache:
            try:
                cache.append(Tailnet(runner).self_dns())
            except Exception:  # not worth failing a create over
                cache.append(None)
        return cache[0]

    return read


def _write_meta(cfg, runner, sbx, host, meta, repo, branch, project_id, clone_path, task,
                hub_host) -> WorkerMeta:
    """Write worker.json if it changed, and return what it holds."""
    if meta is None:
        owner = cfg.owner_login or Tailnet(runner).self_login()
        meta = WorkerMeta(
            host=host, owner=owner, repo=repo, branch=branch, created_at=_now(),
            project_id=project_id, clone_path=clone_path, board=task.get("board"),
            task_id=task.get("task_id"), task_title=task.get("task_title"),
            hub_host=hub_host(),
        )
        write_meta(sbx, host, meta)
        return meta
    # Filled in on the way, but not a reason to write on its own: a re-run on a
    # finished worker makes only read calls.
    meta.hub_host = meta.hub_host or hub_host()
    before = meta.to_json()
    meta.branch = branch
    meta.project_id = meta.project_id or project_id
    meta.clone_path = meta.clone_path or clone_path
    for key in ("board", "task_id", "task_title"):
        if getattr(meta, key) is None and task.get(key) is not None:
            setattr(meta, key, task[key])
    if meta.to_json() != before:
        write_meta(sbx, host, meta)
    return meta


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
