"""``ds9 sweep``: stop idle workers, remove what is finished, renew links.

Runs from launchd on the hub and by hand; plain code, no agent turn. See the
design spec, Component G.

``plan_sweep`` is pure: it takes an inventory with every time already worked
out (``run_sweep`` builds it from live state) and returns the actions.
``run_sweep`` plans, then carries the actions out one by one. A failure in one
action is a warning, never a crash, and never keeps the later actions from
running.

Only ds9's own generated worker names (``ds9-<repo>-<4 letters or digits>``)
are ever touched, along with the move sources and ``moved-*`` templates that
belong to them. Hand-made sandboxes such as ``ds9-tail`` are left alone.
"""
from __future__ import annotations

import fcntl
import os
import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

from ds9.config import Config, ds9_home
from ds9.create import _WORKER_NAME_RE, link
from ds9.inventory import survey
from ds9.manage import RemoveError, remove_worker
from ds9.move import _parse_time
from ds9.run import Result
from ds9.tools import ExecRunner, Sbx, T3
from ds9.worker import find_worker, read_meta

# Renew a link that expires within this long.
RENEW_WITHIN = timedelta(days=7)
# A `moved-*` template this young may belong to a move still in progress.
TEMPLATE_MIN_AGE = timedelta(hours=1)
# Seconds to wait for worker.json, and for one `t3 thread list`, inside a sandbox.
META_TIMEOUT = 15
THREAD_TIMEOUT = 30
# Default seconds for a host-side call that sets none: listings, and everything else
# (`sbx rm`, `sbx stop`, a backup's pushes).
LISTING_TIMEOUT = 60
ACTION_TIMEOUT = 300
# The only sandbox statuses the sweep treats as "not running, so removable".
STOPPED_STATUSES = frozenset({"stopped"})
LOCK_NAME = "sweep.lock"
LOCKED_MESSAGE = "another sweep is running"

# `moved-<sandbox name>-<hash>`, for a sandbox name ds9 generated.
_MOVED_TEMPLATE_RE = re.compile(r"^moved-ds9-[a-z0-9-]+-[a-z0-9]{4}(?:-[a-z0-9]+)?$")
_REMOVED_SANDBOX_RE = re.compile(r"^(?:local|cloud) sandbox ")

_HOST_ACTIONS = frozenset({"stop", "renew", "remove", "remove_source"})
_VERBS = {
    "stop": "stop",
    "renew": "renew link",
    "remove": "remove",
    "remove_source": "remove move source",
    "remove_template": "remove move template",
}


@dataclass
class Action:
    """One thing the sweep does (or would do).

    ``kind`` is ``stop``, ``renew``, ``remove``, ``remove_source`` or
    ``remove_template``. For a template, ``host`` is its name and
    ``sbx_name`` its id.
    """

    kind: str
    host: str
    sbx_name: str
    side: str
    reason: str
    done: bool = False
    error: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        return {"kind": self.kind, "host": self.host, "sbx_name": self.sbx_name, "side": self.side,
                "reason": self.reason, "done": self.done, "error": self.error}


@dataclass
class SweepResult:
    actions: List[Action] = field(default_factory=list)
    warnings: List[str] = field(default_factory=list)
    dry_run: bool = False
    locked: bool = False

    def to_dict(self) -> Dict[str, Any]:
        return {"actions": [a.to_dict() for a in self.actions], "warnings": list(self.warnings)}

    def text(self) -> str:
        if self.locked:
            return LOCKED_MESSAGE
        lines = []
        for a in self.actions:
            line = "%s %s: %s" % (_VERBS.get(a.kind, a.kind), a.host, a.reason)
            if self.dry_run:
                line = "[dry run] " + line
            if a.error:
                line += "  FAILED: " + a.error
            lines.append(line)
        lines += ["warning: " + w for w in self.warnings]
        return "\n".join(lines) if lines else "nothing to sweep"


# -- the plan -----------------------------------------------------------------


def plan_sweep(
    cfg: Config,
    inventory: Dict[str, List[Dict[str, Any]]],
    now: datetime,
    warn: Optional[Callable[[str], None]] = None,
) -> List[Action]:
    """What to do, in order: stops, link renewals, removals, move sources, move templates.

    ``inventory`` is ``{"workers": [...], "sources": [...], "templates": [...]}``.
    A worker is ``{host, sbx_name, side, status, busy, last_turn, stopped_since,
    created_at, link_expires}`` with times as aware datetimes or None (unknown).
    A source is ``{host, sbx_name}``; a template is ``{id, name, created_at}``
    (a datetime, or None if unknown). Anything
    whose name isn't one ds9 generated is ignored. An unknown time never
    causes a stop or a removal. A host that has a local worker (not a move
    source) and a cloud sandbox too is left alone on both sides, with a
    warning through ``warn``: ``remove_worker`` would take the local one for a
    move source.
    """
    workers = sorted((w for w in inventory.get("workers", []) if _is_worker(w.get("sbx_name"))),
                     key=lambda w: (w["host"], w["side"]))
    stops: List[Action] = []
    renews: List[Action] = []
    removes: List[Action] = []
    # Both the host and the sandbox name: remove_worker and find_worker match
    # local sandboxes by name, and a worker.json host can differ from it.
    local_hosts = {n for w in workers if w["side"] == "local" for n in (w["host"], w["sbx_name"])}
    for w in workers:
        if w["side"] == "cloud" and ({w["host"], w["sbx_name"]} & local_hosts):
            if warn is not None:
                warn("%s is both a local worker and a cloud sandbox; leaving both" % w["host"])
            continue
        if w["status"] == "running":
            stop = _idle_stop(cfg, w, now)
            if stop is not None:
                stops.append(stop)  # a stopped worker is not renewed: pairing would start it
                continue
            renew = _renewal(w, now)
            if renew is not None:
                renews.append(renew)
        else:
            remove = _removal(cfg, w, now)
            if remove is not None:
                removes.append(remove)

    # remove_worker takes a cloud worker's move sources with it.
    removed_hosts = {a.host for a in removes}
    sources = [
        Action("remove_source", s["host"], s["sbx_name"], "local",
               "move source: %s is live in cloud" % s["host"])
        for s in sorted(inventory.get("sources", []), key=lambda s: s["host"])
        if _is_worker(s.get("sbx_name")) and not ({s["host"], s["sbx_name"]} & (removed_hosts | local_hosts))
    ]
    templates = [
        Action("remove_template", t["name"], t["id"], "cloud", "unused move template %s" % t["name"])
        for t in sorted(inventory.get("templates", []), key=lambda t: t.get("name") or "")
        if _MOVED_TEMPLATE_RE.fullmatch(t.get("name") or "") and t.get("id") and _old_enough(t, now)
    ]
    return stops + renews + removes + sources + templates


def _old_enough(template: Dict[str, Any], now: datetime) -> bool:
    """A move creates its template before the sandbox that uses it, so a young one may be in use.

    An unknown age counts as young.
    """
    created = template.get("created_at")
    return created is not None and now - created >= TEMPLATE_MIN_AGE


def _is_worker(name: Any) -> bool:
    return isinstance(name, str) and _WORKER_NAME_RE.fullmatch(name) is not None


def _hours(delta: timedelta) -> int:
    return int(delta.total_seconds() // 3600)


def _idle_stop(cfg: Config, w: Dict[str, Any], now: datetime) -> Optional[Action]:
    last_turn = w.get("last_turn")
    if w["side"] != "local" or w.get("busy") or last_turn is None:
        return None
    idle = now - last_turn
    if idle < timedelta(hours=cfg.idle_stop_hours):
        return None
    return Action("stop", w["host"], w["sbx_name"], "local",
                  "idle %dh (threshold %dh)" % (_hours(idle), cfg.idle_stop_hours))


def _renewal(w: Dict[str, Any], now: datetime) -> Optional[Action]:
    expires = w.get("link_expires")
    if expires is None or expires - now > RENEW_WITHIN:
        return None
    left = expires - now
    if left >= timedelta(0):
        reason = "link expires in %s (renewing within 7d)" % _span(left)
    else:
        reason = "link expired %s ago" % _span(-left)
    return Action("renew", w["host"], w["sbx_name"], w["side"], reason)


def _span(delta: timedelta) -> str:
    hours = _hours(delta)
    return "%dd" % (hours // 24) if hours >= 24 else "%dh" % hours


def _removal(cfg: Config, w: Dict[str, Any], now: datetime) -> Optional[Action]:
    side = w["side"]
    if w["status"] not in STOPPED_STATUSES:
        return None
    stopped_since = w.get("stopped_since")
    if stopped_since is not None and now - stopped_since >= timedelta(hours=cfg.stopped_max_age_hours):
        return Action("remove", w["host"], w["sbx_name"], side,
                      "stopped %dh (limit %dh)" % (_hours(now - stopped_since), cfg.stopped_max_age_hours))
    created = w.get("created_at")
    if side == "cloud" and created is not None and now - created >= timedelta(hours=cfg.cloud_max_age_hours):
        return Action("remove", w["host"], w["sbx_name"], side,
                      "cloud age %dh (ceiling %dh)" % (_hours(now - created), cfg.cloud_max_age_hours))
    return None


# -- running it ---------------------------------------------------------------


class _NoNodes:
    """Stands in for the Tailscale API while surveying: the sweep ignores node status.

    Not reading the nodes keeps the keychain out of a sweep that removes nothing.
    """

    def list_sbx_nodes(self) -> List[Dict[str, Any]]:
        return []


class _Warnings(list):
    """The warnings so far, in order, without repeats. Calling it adds one."""

    def __call__(self, message: str) -> None:
        if message not in self:
            self.append(message)


class _BoundedRunner:
    """Wraps a runner so no host-side call can hang the job: a call that sets no
    timeout gets 60s for a listing and 300s otherwise. A call that times out
    comes back as code 124, which fails that step."""

    def __init__(self, runner):
        self._runner = runner

    def run(self, argv, *, input=None, check=True, cwd=None, env=None, timeout=None) -> Result:
        if timeout is None:
            timeout = LISTING_TIMEOUT if _is_listing(argv) else ACTION_TIMEOUT
        return self._runner.run(argv, input=input, check=check, cwd=cwd, env=env, timeout=timeout)


def _is_listing(argv: List[str]) -> bool:
    rest = argv[2:] if argv[:2] == ["sbx", "--cloud"] else argv[1:] if argv[:1] == ["sbx"] else None
    if rest is not None:
        return rest[:1] == ["ls"] or rest[:2] == ["template", "ls"]
    return argv[:2] == ["tailscale", "status"] or argv[1:3] == ["environment", "list"]


class _BoundedExec(ExecRunner):
    """An ``ExecRunner`` whose calls time out, so one hung sandbox can't hang the job."""

    def run(self, argv, *, input=None, check=True, cwd=None, env=None, timeout=None):
        return super().run(argv, input=input, check=check, cwd=cwd, env=env,
                           timeout=THREAD_TIMEOUT if timeout is None else timeout)


def run_sweep(
    cfg: Config,
    runner,
    api,
    *,
    dry_run: bool = False,
    now: Optional[datetime] = None,
    home: Optional[str] = None,
) -> SweepResult:
    """Survey, plan, and (unless ``dry_run``) carry out the plan.

    Raises only if the sweep can't run at all (``sbx ls`` fails). A dry run
    makes listing and read calls only, and takes no lock. A real run holds an
    exclusive lock on ``<ds9 home>/sweep.lock``; if another sweep holds it,
    this one does nothing and says so. ``api`` is the Tailscale API client
    that ``remove_worker`` frees nodes with.
    """
    if dry_run:
        return _sweep(cfg, runner, api, dry_run, now)
    lock = _take_lock(ds9_home(home))
    if lock is None:
        return SweepResult([], [LOCKED_MESSAGE], dry_run=False, locked=True)
    try:
        return _sweep(cfg, runner, api, dry_run, now)
    finally:
        lock.close()  # releases the flock


def _take_lock(directory: str):
    os.makedirs(directory, exist_ok=True)
    lock = open(os.path.join(directory, LOCK_NAME), "a")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:  # BlockingIOError: someone else has it
        lock.close()
        return None
    return lock


def _sweep(cfg: Config, runner, api, dry_run: bool, now: Optional[datetime]) -> SweepResult:
    now = now or datetime.now(timezone.utc)
    runner = _BoundedRunner(runner)
    warn = _Warnings()
    inventory = _build_inventory(cfg, runner, now, warn)
    actions = plan_sweep(cfg, inventory, now, warn)
    if not dry_run:
        touched: Set[str] = set()
        for action in actions:
            _execute(cfg, runner, api, action, warn, touched)
    return SweepResult(actions, list(warn), dry_run)


def _build_inventory(cfg: Config, runner, now: datetime, warn: "_Warnings") -> Dict[str, Any]:
    found = survey(cfg, runner, _NoNodes(), warn=warn, now=now)  # raises if `sbx ls` can't run
    raw: Dict[Tuple[str, str], Dict[str, Any]] = {}
    for side in ("local", "cloud"):
        try:
            rows = Sbx(runner, side).ls()
        except Exception as exc:
            if side == "local":
                raise
            if not any(w.startswith("could not list cloud sandboxes") for w in warn):
                warn("could not list cloud sandboxes (%s); cloud workers are not shown" % _brief(exc))
            rows = []
        for row in rows:
            raw[(side, row.get("name") or "")] = row

    workers = []
    for w in found["workers"]:
        name, side = w["sbx_name"], w["side"]
        row = raw.get((side, name))
        if row is None or not _is_worker(name):
            continue
        item: Dict[str, Any] = {
            "host": w["host"], "sbx_name": name, "side": side, "status": w["status"],
            "busy": False, "last_turn": None, "stopped_since": None,
            "created_at": _parse_time(row.get("created_at")), "link_expires": None,
        }
        if w["status"] == "running":
            if w.get("linked"):
                item["link_expires"] = _parse_time(w.get("link_expires"))
            if side == "local":
                item["busy"], item["last_turn"] = _last_turn(runner, name, warn)
        else:
            _stopped_times(item, row, now, warn)
        workers.append(item)

    sources = [s for s in found["sources"] if _is_worker(s["sbx_name"])]
    templates = [dict(t, created_at=_parse_time(t.get("created_at"))) for t in found["templates"]]
    return {"workers": workers, "sources": sources, "templates": templates}


def _stopped_times(item: Dict[str, Any], row: Dict[str, Any], now: datetime, warn: Callable[[str], None]) -> None:
    name = item["sbx_name"]
    if item["side"] == "local":
        item["stopped_since"] = _parse_time(row.get("last_used_at"))
        if item["stopped_since"] is None and item["status"] == "stopped":
            warn("%s: stopped, but its last-used time is missing or unreadable; not removing it" % name)
        return
    expires = _parse_time(row.get("expires_at"))
    item["stopped_since"] = expires if expires is not None and expires <= now else item["created_at"]
    if item["created_at"] is None:
        warn("%s: cloud sandbox has no usable creation time; not removing it" % name)


def _last_turn(runner, name: str, warn: Callable[[str], None]) -> Tuple[bool, Optional[datetime]]:
    """``(busy, last turn)`` for a running local worker; the turn is None when unknown."""
    sbx = Sbx(runner, "local")
    try:
        meta = read_meta(sbx, name, timeout=META_TIMEOUT)
    except Exception as exc:
        warn("%s: not stopping it for idleness: could not read worker.json (%s)" % (name, _brief(exc)))
        return False, None
    if meta is None or not meta.project_id:
        warn("%s: not stopping it for idleness: worker.json has %s"
             % (name, "no project_id" if meta is not None else "not been written yet"))
        return False, None
    try:
        threads = T3(_BoundedExec(sbx, name), "t3").thread_list(meta.project_id)
    except Exception as exc:
        warn("%s: not stopping it for idleness: could not list its threads (%s)" % (name, _brief(exc)))
        return False, None
    threads = [t for t in threads if isinstance(t, dict)]
    if not threads:
        # A worker nobody has used yet is as idle as it is old.
        created = _parse_time(meta.created_at)
        if created is None:
            warn("%s: not stopping it for idleness: it has no threads and worker.json has no usable "
                 "created_at" % name)
        return False, created
    busy = any(t.get("status") == "running" for t in threads)
    times = [_parse_time(t.get("updatedAt")) for t in threads]
    if any(t is None for t in times):
        if not busy:
            warn("%s: not stopping it for idleness: a thread's update time is missing or unreadable" % name)
        return busy, None
    return busy, max(times)


def _execute(cfg: Config, runner, api, action: Action, warn: Callable[[str], None],
             touched: Optional[Set[str]] = None) -> None:
    """Carry out one action. ``touched`` holds the hosts this sweep already acted on: stopping a
    worker can change what ``remove_worker`` takes a same-named sandbox for, so a later removal
    for such a host is skipped."""
    touched = set() if touched is None else touched
    try:
        problem = _recheck(cfg, runner, action)
        names = {action.host, action.sbx_name}
        if problem is None and action.kind in ("remove", "remove_source") and names & touched:
            problem = "%s was already acted on in this sweep" % action.host
        if action.kind in _HOST_ACTIONS:
            touched |= names
        if problem is not None:
            action.error = "skipped: " + problem
            warn("%s: skipped, %s" % (action.host, problem))
            return
        if action.kind == "stop":
            Sbx(runner, "local").stop(action.sbx_name)
            action.done = True
        elif action.kind == "renew":
            link(cfg, runner, action.host)
            action.done = True
        elif action.kind == "remove":
            report = remove_worker(cfg, runner, api, action.host, force=False, warn=warn)
            removed = any(_REMOVED_SANDBOX_RE.match(item) for item in report.removed)
            action.done = removed and not report.failed
            if report.failed:
                action.error = "; ".join(report.failed)
                for step in report.failed:
                    warn("%s: %s" % (action.host, step))
        elif action.kind == "remove_source":
            # Not remove_worker: the cloud copy is live, and that would unlink it and free its node.
            Sbx(runner, "local").rm(action.sbx_name)
            action.done = True
        elif action.kind == "remove_template":
            Sbx(runner, "cloud").template_rm(action.sbx_name)
            action.done = True
    except RemoveError as exc:
        action.error = _brief(exc)
        warn("%s: skipped, %s" % (action.host, action.error))
    except Exception as exc:  # API, keychain and network errors included: skip this action
        action.error = _brief(exc)
        warn("%s: %s failed: %s" % (action.host, _VERBS.get(action.kind, action.kind), action.error))


def _recheck(cfg: Config, runner, action: Action) -> Optional[str]:
    """Why the action must not run now, or None. State may have changed since the survey.

    A stop or a renewal needs its sandbox still running (``link`` would start a
    stopped one). A removal or a source removal needs it
    still stopped, and ``remove_worker`` (which resolves the host itself, preferring
    a running local sandbox) must resolve to exactly this sandbox.
    """
    if action.kind not in ("stop", "renew", "remove", "remove_source"):
        return None
    rows = Sbx(runner, action.side).ls()
    row = next((r for r in rows if r.get("name") == action.sbx_name), None)
    if row is None:
        return "%s sandbox %s is gone" % (action.side, action.sbx_name)
    status = row.get("status")
    if action.kind in ("stop", "renew"):
        return None if status == "running" else "%s is %s now, not running" % (action.sbx_name, status)
    if status not in STOPPED_STATUSES:
        return "%s is %s now, not stopped" % (action.sbx_name, status)
    if action.kind == "remove_source":
        # The cloud copy is what makes this a leftover; without it the sandbox is the only one.
        if not any(r.get("name") == action.host for r in Sbx(runner, "cloud").ls()):
            return "%s has no cloud copy now, so %s is not a move source" % (action.host, action.sbx_name)
    if action.kind == "remove":
        found = find_worker(cfg, runner, action.host)
        if found != (action.side, action.sbx_name):
            return "%s resolves to %s now, not the %s sandbox %s" % (
                action.host, "%s sandbox %s" % found if found else "nothing", action.side, action.sbx_name)
    return None


def _brief(exc: BaseException) -> str:
    text = str(exc).strip().splitlines()
    return (text[0] if text else type(exc).__name__)[:300]
