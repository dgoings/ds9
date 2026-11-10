"""``ds9 pair``, ``ds9 stop`` and ``ds9 rm`` on one worker.

See the design spec, Components C and D, and "Backups".
"""
from __future__ import annotations

import re
import sys
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Set, Tuple
from urllib.parse import quote

from ds9.backup import BackupError, BackupReport, backup_worker
from ds9.config import Config
from ds9.create import CreateError, _https_up, _poll, _tailscale_state, running_local_workers, worker_url
from ds9.inventory import environments_for
from ds9.names import validate_host
from ds9.tools import Sbx, T3, Tailnet
from ds9.worker import find_worker, read_meta

DEFAULT_DEVICE = "phone"
PAIR_TTL = "10m"
MINT_TIMEOUT = 60

_TOKEN_RE = re.compile(r"^Token:\s*(\S+)", re.M)
# A label is passed to `t3 pair --label`: nothing that could read as an option.
_DEVICE_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}")


class RemoveError(RuntimeError):
    """``ds9 rm`` stopped before removing anything."""


class StartError(RuntimeError):
    """``ds9 start`` started the sandbox but the worker isn't reachable."""


# -- pair -------------------------------------------------------------------


def pair_worker(cfg: Config, runner, host: str, device: str = DEFAULT_DEVICE) -> Dict[str, str]:
    """Mint a pairing token in worker ``host`` and return ``{url, appLink}``.

    The token is a credential. It exists only in this function's locals and
    in the returned URLs: it is not in argv, stdin, logs, files, or any
    error message (a failed mint says nothing about the command's output).
    """
    validate_host(host)
    if not _DEVICE_RE.fullmatch(device):
        raise ValueError("invalid device label %r: use letters, digits, spaces, '.', '_' or '-'" % (device,))
    found = find_worker(cfg, runner, host)
    if found is None:
        raise ValueError("no worker %s on this machine or in cloud" % host)
    side, name = found
    sbx = Sbx(runner, side)
    row = next((r for r in sbx.ls() if r.get("name") == name), None)
    if row is not None and row.get("status") != "running":
        raise ValueError("%s is %s: pairing needs a running worker" % (host, row.get("status")))
    suffix = Tailnet(runner).tailnet_suffix()

    result = sbx.exec(name, ["t3", "pair", "--label", device, "--ttl", PAIR_TTL], check=False,
                      timeout=MINT_TIMEOUT)
    found_token = _TOKEN_RE.search(result.stdout + "\n" + result.stderr) if result.code == 0 else None
    if not found_token:
        # No output in the message: it may hold the token.
        raise RuntimeError("could not mint a pairing token in %s (is t3 running there?)" % host)
    url = "https://%s.%s/pair#token=%s" % (host, suffix, found_token.group(1))
    return {"url": url, "appLink": "t3code://pair?pairingUrl=" + quote(url, safe="")}


# -- stop -------------------------------------------------------------------


def stop_worker(cfg: Config, runner, host: str) -> Tuple[str, str]:
    """Stop worker ``host`` on the side it's on; return ``(side, sbx_name)``."""
    validate_host(host)
    found = find_worker(cfg, runner, host)
    if found is None:
        raise ValueError("no worker %s on this machine or in cloud" % host)
    side, name = found
    Sbx(runner, side).stop(name)
    return side, name


# -- start ------------------------------------------------------------------


def start_worker(
    cfg: Config, runner, host: str, *, log: Optional[Callable[[str], None]] = None
) -> Tuple[Dict[str, str], bool]:
    """Start a stopped worker; return ``({host, sbx_name, side, url}, started)``.

    ``started`` is False when it was running already. Once the sandbox is
    up this waits for tailscaled and for HTTPS at the worker's URL. A node
    that needs a login is not logged in here: ``ds9 create --host`` does
    that, and a ``StartError`` says so. Its threads keep their history.
    """
    validate_host(host)
    log = log or (lambda message: None)
    found = find_worker(cfg, runner, host)
    if found is None:
        raise ValueError("no worker %s on this machine or in cloud" % host)
    side, name = found
    sbx = Sbx(runner, side)
    row = next((r for r in sbx.ls() if r.get("name") == name), None)
    status = row.get("status") if row is not None else None
    url = worker_url(runner, host)
    info = {"host": host, "sbx_name": name, "side": side, "url": url}
    if status == "running":
        return info, False
    if status not in ("stopped", "stopping"):
        raise ValueError("%s is %s: only a stopped worker can be started" % (host, status or "not listed"))

    if side == "local":
        # A stopped local sandbox with a cloud twin is a move source, and
        # find_worker can only rule that out when the cloud listing reads.
        try:
            Sbx(runner, "cloud").ls()
        except Exception as exc:
            raise ValueError(
                "can't list cloud sandboxes (%s), so ds9 can't tell whether local %s "
                "was moved to cloud. It isn't started: fix the cloud sign-in and run "
                "`ds9 start %s` again." % (str(exc).strip() or type(exc).__name__, name, host)
            ) from None
        running = running_local_workers(sbx.ls(), name)
        if len(running) >= cfg.max_local_workers:
            raise ValueError(
                "%d local workers are already running (the limit is %d): %s. "
                "Stop one with `ds9 stop <host>`, or move one with `ds9 move <host> --to cloud`."
                % (len(running), cfg.max_local_workers, ", ".join(running))
            )
    log("starting %s sandbox %s" % (side, name))
    sbx.start(name)
    try:
        log("waiting for tailscaled")
        state = _poll("tailscaled", host, lambda: _tailscale_state(sbx, name))
        if state != "Running":
            raise StartError(
                "%s is running but tailscaled there is %s, so it isn't on the tailnet. "
                "`ds9 create %s --host %s` finishes it."
                % (host, state, _repo_of(sbx, name), host)
            )
        log("waiting for HTTPS at %s" % url)
        _poll("HTTPS at %s" % url, host, lambda: _https_up(runner, url))
    except CreateError as exc:
        raise StartError(
            "%s\n%s is running; `ds9 start %s` checks again, `ds9 rm %s` removes it."
            % (exc.detail, host, host, host)
        ) from None
    return info, True


def _repo_of(sbx: Sbx, name: str) -> str:
    try:
        meta = read_meta(sbx, name, timeout=MINT_TIMEOUT)
    except Exception:
        meta = None
    return meta.repo if meta is not None else "<repo>"


# -- rm ---------------------------------------------------------------------


@dataclass
class RemoveReport:
    host: str
    already_gone: bool = False
    backup: Optional[BackupReport] = None
    backup_skipped: bool = False
    removed: List[str] = field(default_factory=list)
    failed: List[str] = field(default_factory=list)
    notes: List[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.failed

    def to_dict(self) -> Dict[str, Any]:
        return {
            "host": self.host,
            "ok": self.ok,
            "alreadyGone": self.already_gone,
            "backedUp": self.backup is not None,
            "backupPushed": list(self.backup.pushed) if self.backup else [],
            "backupSkipped": self.backup_skipped,
            "removed": list(self.removed),
            "failed": list(self.failed),
            "notes": list(self.notes),
        }

    def text(self) -> str:
        lines = []
        if self.already_gone:
            lines.append("%s: the sandbox was already gone; cleaned up what was left" % self.host)
        if self.backup is not None:
            lines.append("backed up: " + ", ".join(self.backup.pushed) if self.backup.pushed
                         else "backup: nothing to push")
        elif self.backup_skipped:
            lines.append("backup: skipped (--force)")
        lines += ["removed: " + item for item in self.removed]
        lines += ["note: " + item for item in self.notes]
        lines += ["FAILED: " + item for item in self.failed]
        if not lines:
            lines.append("nothing to remove for %s" % self.host)
        return "\n".join(lines)


def remove_worker(
    cfg: Config,
    runner,
    api,
    host: str,
    *,
    force: bool = False,
    warn: Optional[Callable[[str], None]] = None,
) -> RemoveReport:
    """Remove worker ``host``: back it up, free its tailnet node, unlink it, delete it.

    Only the backup can stop the removal (``RemoveError``, before anything is
    removed); ``force`` skips it. Every later step is best effort: a failure
    is recorded in the report and the rest continue. ``api`` is the
    Tailscale API client (``free_hostname``).
    """
    validate_host(host)
    warn = warn or _warn
    report = RemoveReport(host)
    found = find_worker(cfg, runner, host)
    listings, unknown = _listings(runner)

    victims: List[Tuple[str, str]] = []
    if found is None:
        report.already_gone = True
    else:
        side, name = found
        if force:
            report.backup_skipped = True
            warn("--force: skipping the backup, so unsaved work in %s will be lost" % host)
        else:
            _back_up(runner, report, side, name, host)
        victims.append((side, name))
        if side == "cloud":
            # Move sources: stopped local sandboxes with this host's name.
            victims += [("local", r["name"]) for r in listings.get("local", [])
                        if r.get("name") == host and r.get("status") == "stopped"]

    _free_node(api, report, host, victims, listings, unknown)
    _unlink(cfg, runner, report, host)

    worker_removed = False
    for i, (side, name) in enumerate(victims):
        try:
            Sbx(runner, side).rm(name)
        except Exception as exc:
            report.failed.append("%s sandbox %s: %s" % (side, name, _brief(exc)))
        else:
            report.removed.append("%s sandbox %s" % (side, name))
            worker_removed = worker_removed or i == 0
    if found is not None and found[0] == "cloud" and worker_removed:
        _remove_template(runner, report, found[1], listings.get("cloud", []))
    return report


def _back_up(runner, report: RemoveReport, side: str, name: str, host: str) -> None:
    try:
        report.backup = backup_worker(runner, Sbx(runner, side), name, host=host, reason="removal")
    except Exception as exc:  # a push failure, or anything that stops us reading the worker
        what = ("could not back up %s" % host) if not isinstance(exc, BackupError) else str(exc)
        if not isinstance(exc, BackupError):
            what += ": " + _brief(exc)
        raise RemoveError(
            "%s\nNothing was removed. Fix that and retry, or `ds9 rm %s --force` to remove it "
            "anyway (unsaved work is lost)." % (what, host)
        ) from None


def _listings(runner) -> Tuple[Dict[str, List[Dict[str, Any]]], Set[str]]:
    """Each side's sandbox rows, and the sides that could not be listed."""
    rows: Dict[str, List[Dict[str, Any]]] = {}
    unknown: Set[str] = set()
    for side in ("local", "cloud"):
        try:
            rows[side] = Sbx(runner, side).ls()
        except Exception:
            unknown.add(side)
    return rows, unknown


def _free_node(api, report: RemoveReport, host: str, victims, listings, unknown) -> None:
    holders = [
        "%s sandbox %s" % (side, row.get("name"))
        for side, rows in listings.items()
        for row in rows
        if row.get("name") == host and (side, row.get("name")) not in victims
    ]
    if holders:
        report.notes.append(
            "kept the tailnet node for %s: another sandbox (%s) still holds that name" % (host, holders[0])
        )
        return
    if unknown:
        report.failed.append(
            "tailnet node for %s: could not list %s sandboxes to check nothing else holds the name"
            % (host, "/".join(sorted(unknown)))
        )
        return
    try:
        freed = api.free_hostname(host)
    except Exception as exc:
        report.failed.append("tailnet node for %s: %s" % (host, _brief(exc)))
        return
    if freed:
        report.removed.append("tailnet node for %s" % host)
    else:
        report.notes.append("no tailnet node for %s" % host)


def _unlink(cfg: Config, runner, report: RemoveReport, host: str) -> None:
    t3 = T3(runner, cfg.t3_cli)
    try:
        envs = environments_for(t3.environment_list(), host, Tailnet(runner).tailnet_suffix())
    except Exception as exc:
        report.failed.append("T3 links for %s: could not list them: %s" % (host, _brief(exc)))
        return
    for env in envs:
        env_id = env.get("environmentId")
        try:
            t3.environment_unlink(env_id)
        except Exception as exc:
            report.failed.append("T3 link %s: %s" % (env_id, _brief(exc)))
        else:
            report.removed.append("T3 link %s" % env_id)


def _remove_template(runner, report: RemoveReport, name: str, cloud_rows: List[Dict[str, Any]]) -> None:
    """Remove the worker's move template, if it is a ``moved-*`` one nothing else uses."""
    row = next((r for r in cloud_rows if r.get("name") == name), None)
    template_id = row.get("template") if row else None
    if not template_id:
        return
    if any(r.get("template") == template_id for r in cloud_rows if r is not row):
        return
    sbx = Sbx(runner, "cloud")
    try:
        template = next((t for t in sbx.templates() if t.get("id") == template_id), None)
        if template is None or not (template.get("name") or "").startswith("moved-"):
            return
        sbx.template_rm(template_id)
    except Exception as exc:
        report.failed.append("template %s: %s" % (template_id, _brief(exc)))
    else:
        report.removed.append("template %s" % template_id)


def _warn(message: str) -> None:
    print("ds9: warning: %s" % message, file=sys.stderr)


def _brief(exc: BaseException) -> str:
    text = str(exc).strip().splitlines()
    return (text[0] if text else type(exc).__name__)[:300]
