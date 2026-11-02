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

import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, List, Optional, Tuple

from ds9.config import Config
from ds9.create import _WORKER_NAME_RE, link
from ds9.inventory import survey
from ds9.manage import RemoveError, remove_worker
from ds9.move import _parse_time
from ds9.tools import ExecRunner, Sbx, T3
from ds9.worker import read_meta

# Renew a link that expires within this long.
RENEW_WITHIN = timedelta(days=7)
# Seconds to wait for worker.json, and for one `t3 thread list`, inside a sandbox.
META_TIMEOUT = 15
THREAD_TIMEOUT = 30

# `moved-<sandbox name>-<hash>`, for a sandbox name ds9 generated.
_MOVED_TEMPLATE_RE = re.compile(r"^moved-ds9-[a-z0-9-]+-[a-z0-9]{4}(?:-[a-z0-9]+)?$")
_REMOVED_SANDBOX_RE = re.compile(r"^(?:local|cloud) sandbox ")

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

    def to_dict(self) -> Dict[str, Any]:
        return {"actions": [a.to_dict() for a in self.actions], "warnings": list(self.warnings)}

    def text(self) -> str:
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


def plan_sweep(cfg: Config, inventory: Dict[str, List[Dict[str, Any]]], now: datetime) -> List[Action]:
    """What to do, in order: stops, link renewals, removals, move sources, move templates.

    ``inventory`` is ``{"workers": [...], "sources": [...], "templates": [...]}``.
    A worker is ``{host, sbx_name, side, status, busy, last_turn, stopped_since,
    created_at, link_expires}`` with times as aware datetimes or None (unknown).
    A source is ``{host, sbx_name}``; a template is ``{id, name}``. Anything
    whose name isn't one ds9 generated is ignored. An unknown time never
    causes a stop or a removal.
    """
    workers = sorted((w for w in inventory.get("workers", []) if _is_worker(w.get("sbx_name"))),
                     key=lambda w: (w["host"], w["side"]))
    stops: List[Action] = []
    renews: List[Action] = []
    removes: List[Action] = []
    for w in workers:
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
        if _is_worker(s.get("sbx_name")) and s["host"] not in removed_hosts
    ]
    templates = [
        Action("remove_template", t["name"], t["id"], "cloud", "unused move template %s" % t["name"])
        for t in sorted(inventory.get("templates", []), key=lambda t: t.get("name") or "")
        if _MOVED_TEMPLATE_RE.fullmatch(t.get("name") or "") and t.get("id")
    ]
    return stops + renews + removes + sources + templates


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
    if side == "local" and w["status"] != "stopped":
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
) -> SweepResult:
    """Survey, plan, and (unless ``dry_run``) carry out the plan.

    Raises only if the sweep can't run at all (``sbx ls`` fails). A dry run
    makes listing and read calls only. ``api`` is the Tailscale API client
    that ``remove_worker`` frees nodes with.
    """
    now = now or datetime.now(timezone.utc)
    warn = _Warnings()
    inventory = _build_inventory(cfg, runner, now, warn)
    actions = plan_sweep(cfg, inventory, now)
    if not dry_run:
        for action in actions:
            _execute(cfg, runner, api, action, warn)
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
    return {"workers": workers, "sources": sources, "templates": found["templates"]}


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
        warn("%s: not stopping it for idleness: it has no threads yet" % name)
        return False, None
    busy = any(t.get("status") == "running" for t in threads)
    times = [_parse_time(t.get("updatedAt")) for t in threads]
    if any(t is None for t in times):
        if not busy:
            warn("%s: not stopping it for idleness: a thread's update time is missing or unreadable" % name)
        return busy, None
    return busy, max(times)


def _execute(cfg: Config, runner, api, action: Action, warn: Callable[[str], None]) -> None:
    try:
        if action.kind == "stop":
            Sbx(runner, "local").stop(action.sbx_name)
            action.done = True
        elif action.kind == "renew":
            link(cfg, runner, action.host)
            action.done = True
        elif action.kind == "remove":
            report = remove_worker(cfg, runner, api, action.host, force=False, warn=warn)
            action.done = any(_REMOVED_SANDBOX_RE.match(item) for item in report.removed)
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


def _brief(exc: BaseException) -> str:
    text = str(exc).strip().splitlines()
    return (text[0] if text else type(exc).__name__)[:300]
