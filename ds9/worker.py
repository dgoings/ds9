"""A worker's metadata file, and finding a worker by its host.

``/home/agent/.ds9/worker.json`` travels with the sandbox through moves, so
any hub can tell what a worker is for. See the design spec, Component B.
"""
from __future__ import annotations

import json
from dataclasses import MISSING, dataclass, field, fields
from typing import Any, Dict, Optional, Tuple

from ds9.tools import Sbx

META_PATH = "/home/agent/.ds9/worker.json"

_WRITE = (
    "umask 077; mkdir -p ~/.ds9; "
    "cat > ~/.ds9/worker.json.tmp && mv ~/.ds9/worker.json.tmp ~/.ds9/worker.json"
)


@dataclass
class WorkerMeta:
    host: str
    owner: str
    repo: str
    branch: str
    created_at: str
    project_id: Optional[str] = None
    clone_path: Optional[str] = None
    hub_host: Optional[str] = None
    hub_thread_id: Optional[str] = None
    board: Optional[str] = None
    task_id: Optional[str] = None
    task_title: Optional[str] = None
    # Keys this version doesn't know, kept so a newer ds9's file survives.
    extra: Dict[str, Any] = field(default_factory=dict)

    def to_json(self) -> str:
        data: Dict[str, Any] = dict(self.extra)
        for f in fields(self):
            value = getattr(self, f.name)
            if f.name != "extra" and value is not None:
                data[f.name] = value
        return json.dumps(data, indent=2, sort_keys=True) + "\n"

    @classmethod
    def from_json(cls, text: str) -> "WorkerMeta":
        data = json.loads(text)
        if not isinstance(data, dict):
            raise ValueError("worker.json must contain a JSON object")
        known = {f.name for f in fields(cls)} - {"extra"}
        required = [f.name for f in fields(cls) if f.default is MISSING and f.default_factory is MISSING]
        missing = [k for k in required if k not in data]
        if missing:
            raise ValueError("worker.json is missing %s" % ", ".join(missing))
        values = {k: v for k, v in data.items() if k in known}
        extra = {k: v for k, v in data.items() if k not in known}
        return cls(extra=extra, **values)


def read_meta(sbx: Sbx, name: str, timeout: Optional[float] = None) -> Optional[WorkerMeta]:
    """The worker's metadata, or None if it has no file.

    A file that exists but isn't valid raises ``ValueError`` naming the
    sandbox. Any other failure (the exec itself, permissions) raises
    ``RuntimeError``: treating it as "no file" could let a caller write
    fresh metadata over the real file. A ``timeout`` that runs out is such a
    failure.
    """
    result = sbx.exec(name, ["cat", META_PATH], check=False, timeout=timeout)
    if result.code != 0:
        if "no such file" in (result.stderr + result.stdout).lower():
            return None
        raise RuntimeError("%s: could not read %s: %s"
                           % (name, META_PATH, (result.stderr or result.stdout).strip()))
    try:
        return WorkerMeta.from_json(result.stdout)
    except ValueError as exc:  # json.JSONDecodeError is a ValueError
        raise ValueError("%s: bad %s: %s" % (name, META_PATH, exc)) from None


def write_meta(sbx: Sbx, name: str, meta: WorkerMeta) -> None:
    """Write atomically with mode 0600. The content goes on stdin, not argv."""
    sbx.exec(name, ["sh", "-c", _WRITE], input=meta.to_json())


def find_worker(cfg, runner, host: str) -> Optional[Tuple[str, str]]:
    """``(side, sbx_name)`` of the sandbox that is worker ``host``, or None.

    A sandbox whose name is ``host`` wins, local before cloud, except that a
    stopped local one with a same-named cloud sandbox is a move source and
    the cloud copy is the worker. Only when
    neither side has that name (a moved worker can come back with another
    name) does it read ``worker.json`` from running ``ds9-`` sandboxes. A
    stopped sandbox is never exec'd: that would start it.
    """
    sides = [(side, Sbx(runner, side)) for side in ("local", "cloud")]
    listings = []
    for side, sbx in sides:
        rows = sbx.ls()
        match = next((row for row in rows if row.get("name") == host), None)
        if match is not None:
            if side == "local" and match.get("status") != "running" and _in_cloud(sides[1][1], host):
                return "cloud", host
            return side, host
        listings.append((side, sbx, rows))
    for side, sbx, rows in listings:
        for row in rows:
            name = row.get("name") or ""
            if row.get("status") != "running" or not name.startswith("ds9-"):
                continue
            try:
                meta = read_meta(sbx, name)
            except (ValueError, RuntimeError):
                continue  # unreadable: not a worker we can identify
            if meta is not None and meta.host == host:
                return side, name
    return None


def _in_cloud(cloud: Sbx, host: str) -> bool:
    try:
        return any(row.get("name") == host for row in cloud.ls())
    except Exception:  # not signed in to cloud: there is no twin we can see
        return False
