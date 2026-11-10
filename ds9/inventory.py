"""``ds9 ls``: what workers exist, worked out from live state only.

Combines ``sbx ls`` (local and cloud), the tailnet's ``tag:sbx`` devices,
T3's environment links and each running worker's ``worker.json``. There is
no registry and no cache: a stopped worker's metadata is not read (that
would start it), so its repo shows as unknown. See the design spec,
Component D.

``ls`` degrades rather than fails. If the Tailscale API, T3 or the cloud
listing can't be used, the affected fields are null (or the cloud rows are
left out) and one warning line goes to stderr.
"""
from __future__ import annotations

import re
import sys
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional
from urllib.parse import urlsplit

from ds9.config import Config
from ds9.names import HOST_RE
from ds9.tools import Sbx, T3, Tailnet
from ds9.worker import WorkerMeta, read_meta

Warn = Callable[[str], None]

# Seconds to wait for one sandbox's worker.json before showing its row without it.
META_TIMEOUT = 15

_TIME_RE = re.compile(r"^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(?:Z|\+00:00)?$")


def stderr_warning(message: str) -> None:
    print("ds9: warning: %s" % message, file=sys.stderr)


def survey(
    cfg: Config,
    runner,
    api,
    *,
    warn: Optional[Warn] = None,
    now: Optional[datetime] = None,
) -> Dict[str, List[Dict[str, Any]]]:
    """``{"workers": [...], "sources": [...], "templates": [...]}``.

    A worker is ``{host, sbx_name, side, status, repo, branch, task_id,
    task_title, age, created_at, linked, link_status, link_expires, url,
    node_online}``. ``linked``, ``link_status`` and ``node_online`` are None
    when T3 or the Tailscale API could not be asked. Move sources are
    stopped local sandboxes whose host is live in cloud, and move templates
    are ``moved-*`` cloud templates no sandbox uses; neither is listed as a
    worker.
    """
    warn = warn or stderr_warning
    now = now or datetime.now(timezone.utc)

    local_rows = Sbx(runner, "local").ls()
    cloud_rows: Optional[List[Dict[str, Any]]] = None
    try:
        cloud_rows = Sbx(runner, "cloud").ls()
    except Exception as exc:  # not signed in, offline: show what is local
        warn("could not list cloud sandboxes (%s); cloud workers are not shown" % _brief(exc))

    nodes = _nodes(api, warn)
    suffix = _suffix(runner, warn)
    environments = _environments(cfg, runner, warn)

    workers: List[Dict[str, Any]] = []
    for side, rows in (("local", local_rows), ("cloud", cloud_rows or [])):
        sbx = Sbx(runner, side)
        for row in rows:
            worker = _worker(sbx, side, row, now)
            if worker is not None:
                workers.append(worker)

    cloud_hosts = {w["host"] for w in workers if w["side"] == "cloud"}
    sources = []
    for w in list(workers):
        if w["side"] == "local" and w["status"] != "running" and w["host"] in cloud_hosts:
            workers.remove(w)
            sources.append({"host": w["host"], "sbx_name": w["sbx_name"], "side": "local",
                            "status": w["status"]})

    for w in workers:
        host = w["host"]
        w["url"] = "https://%s.%s" % (host, suffix) if suffix else None
        w["node_online"] = None if nodes is None else _node_online(nodes, host)
        if environments is None or suffix is None:
            w["linked"] = w["link_status"] = w["link_expires"] = None
        else:
            found = environment_for(environments, host, suffix)
            w["linked"] = found is not None
            w["link_status"] = found.get("status") if found else None
            w["link_expires"] = found.get("expiresAt") if found else None
    workers.sort(key=lambda w: (w["host"], w["side"]))

    templates = _move_templates(runner, cloud_rows, warn) if cloud_rows is not None else []
    return {"workers": workers, "sources": sources, "templates": templates}


def list_workers(cfg: Config, runner, api, **kwargs: Any) -> List[Dict[str, Any]]:
    return survey(cfg, runner, api, **kwargs)["workers"]


def environment_for(environments: List[Dict[str, Any]], host: str, suffix: str) -> Optional[Dict[str, Any]]:
    """The T3 environment linked to worker ``host``, or None (see ``environments_for``)."""
    found = environments_for(environments, host, suffix)
    return max(found, key=lambda e: e.get("expiresAt") or "") if found else None


def environments_for(environments: List[Dict[str, Any]], host: str, suffix: str) -> List[Dict[str, Any]]:
    """Every environment whose URL host is ``<host>.<tailnet suffix>``."""
    wanted = ("%s.%s" % (host, suffix)).lower()
    return [
        e for e in environments
        if any((urlsplit(u).hostname or "").lower() == wanted for u in e.get("urls") or [])
    ]


def format_ls(result: Dict[str, List[Dict[str, Any]]], now: Optional[datetime] = None) -> str:
    """The table for people: host, side, status, repo@branch, task, age, linked."""
    now = now or datetime.now(timezone.utc)
    workers = result["workers"]
    if not workers and not result["sources"] and not result["templates"]:
        return "no workers"
    lines = []
    if workers:
        table = [["HOST", "SIDE", "STATUS", "REPO@BRANCH", "TASK", "AGE", "LINKED"]]
        for w in workers:
            repo = "%s@%s" % (w["repo"], w["branch"]) if w["repo"] else "?"
            table.append([w["host"], w["side"], w["status"] or "?", repo, _task(w),
                          w["age"] or "?", _link_word(w, now)])
        widths = [max(len(r[i]) for r in table) for i in range(len(table[0]))]
        lines += ["  ".join(c.ljust(widths[i]) for i, c in enumerate(r)).rstrip() for r in table]
    else:
        lines.append("no workers")
    if result["sources"] or result["templates"]:
        lines += ["", "Leftovers (`ds9 rm <host>` removes a worker's move sources; `ds9 sweep` removes unused templates):"]
        for s in result["sources"]:
            lines.append("  move source: %s (stopped, local; %s is live in cloud)" % (s["sbx_name"], s["host"]))
        for t in result["templates"]:
            lines.append("  move template: %s (%s)" % (t["id"], t["name"]))
    return "\n".join(lines)


# -- pieces ----------------------------------------------------------------


def _worker(sbx: Sbx, side: str, row: Dict[str, Any], now: datetime) -> Optional[Dict[str, Any]]:
    name = row.get("name") or ""
    status = row.get("status")
    meta: Optional[WorkerMeta] = None
    if status == "running":  # a stopped sandbox is never exec'd: that would start it
        try:
            # Bounded, so one hung sandbox degrades its row instead of stalling ls.
            meta = read_meta(sbx, name, timeout=META_TIMEOUT)
        except (ValueError, RuntimeError):
            meta = None  # unreadable: show it with an unknown repo
    is_ds9 = name.startswith("ds9-") and re.fullmatch(HOST_RE, name) is not None
    if not is_ds9 and meta is None:
        return None
    created = row.get("created_at")
    return {
        "host": meta.host if meta else name,
        "sbx_name": name,
        "side": side,
        "status": status,
        "repo": meta.repo if meta else None,
        "branch": meta.branch if meta else None,
        "task_id": meta.task_id if meta else None,
        "task_title": meta.task_title if meta else None,
        "age": _age(created, now),
        "created_at": created,
        "linked": None,
        "link_status": None,
        "link_expires": None,
        "url": None,
        "node_online": None,
    }


def _nodes(api, warn: Warn) -> Optional[List[Dict[str, Any]]]:
    try:
        return api.list_sbx_nodes()
    except (RuntimeError, OSError, ValueError) as exc:  # API error, keychain, network
        warn("tailnet node status unavailable (%s); node_online is null" % _brief(exc))
        return None


def _suffix(runner, warn: Warn) -> Optional[str]:
    try:
        return Tailnet(runner).tailnet_suffix() or None
    except Exception as exc:
        warn("could not read the tailnet name (%s); URLs and links are null" % _brief(exc))
        return None


def _environments(cfg: Config, runner, warn: Warn) -> Optional[List[Dict[str, Any]]]:
    try:
        return T3(runner, cfg.t3_cli).environment_list()
    except Exception as exc:
        warn("could not list T3 environments (%s); links are null" % _brief(exc))
        return None


def _node_online(nodes: List[Dict[str, Any]], host: str) -> bool:
    # Same rule as TailscaleAPI.find_nodes: a name clash shows as `<host>-<n>`.
    clash = re.compile("^%s(-[0-9]+)?$" % re.escape(host))
    return any(
        n.get("online")
        for n in nodes
        if n.get("hostname") == host or clash.match((n.get("name") or "").split(".", 1)[0])
    )


def _move_templates(runner, cloud_rows: List[Dict[str, Any]], warn: Warn) -> List[Dict[str, Any]]:
    """``moved-*`` cloud templates that no cloud sandbox uses."""
    try:
        templates = Sbx(runner, "cloud").templates()
    except Exception as exc:
        warn("could not list cloud templates (%s); move templates are not shown" % _brief(exc))
        return []
    in_use = {row.get("template") for row in cloud_rows}
    return [
        {"id": t.get("id"), "name": t.get("name"), "created_at": t.get("created_at")}
        for t in templates
        if (t.get("name") or "").startswith("moved-") and t.get("id") not in in_use
    ]


def _parse_time(text: Any) -> Optional[datetime]:
    found = _TIME_RE.match(text) if isinstance(text, str) else None
    if not found:
        return None
    year, month, day, hour, minute, second = (int(g) for g in found.groups())
    return datetime(year, month, day, hour, minute, second, tzinfo=timezone.utc)


def _age(created: Any, now: datetime) -> Optional[str]:
    start = _parse_time(created)
    if start is None:
        return None
    minutes = max(0, int((now - start).total_seconds() // 60))
    if minutes < 60:
        return "%dm" % minutes
    if minutes < 24 * 60:
        return "%dh" % (minutes // 60)
    return "%dd" % (minutes // (24 * 60))


def _task(w: Dict[str, Any]) -> str:
    if w["task_id"]:
        return w["task_id"]
    if w["task_title"]:
        return w["task_title"][:28]
    return "-"


def _link_word(w: Dict[str, Any], now: datetime) -> str:
    if w["linked"] is None:
        return "?"
    if not w["linked"]:
        return "no"
    expires = _parse_time(w["link_expires"])
    if expires is not None and expires <= now:
        return "expired"
    if w["link_status"] == "unreachable":
        return "unreachable"
    return "yes"


def _brief(exc: BaseException) -> str:
    text = str(exc).strip().splitlines()
    return (text[0] if text else type(exc).__name__)[:200]
