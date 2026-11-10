"""``ds9 move <host> --to cloud``: move a local worker to Docker's cloud.

See the design spec, Component F and "Backups", and ``docs/spikes.md``
("sbx move" -> "Decision"; "Moving a worker mid-task"). The order matters:
back up, pack the Claude folders, move, unpack them, then log in to the
tailnet, so ``ds9-t3-serve`` (which starts ``t3 serve`` only after a login)
never runs before the transcripts are back. A link survives a move, so
there is no relink.
"""
from __future__ import annotations

import re
import sys
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, List, Optional

from ds9.backup import BackupError, backup_worker
from ds9.config import Config
from ds9.create import CreateError, _https_up, _poll, _tailscale_state, worker_url
from ds9.names import validate_host
from ds9.run import CommandError
from ds9.tools import ExecRunner, Sbx, T3
from ds9.worker import WorkerMeta, find_worker, read_meta

CARRY = "/home/agent/.ds9/carry/claude.tgz"
FOLDERS = ("projects", "sessions", "todos", "shell-snapshots", "statsig")
EXEC_TIMEOUT = 120
META_TIMEOUT = 30
RESUME_WINDOW = timedelta(hours=24)
RESUME_MESSAGE = (
    "This sandbox just moved from local to cloud. Running processes were stopped; "
    "restart anything you need (dev servers, watchers) and carry on where you left off."
)

# Constants: nothing user-supplied goes into either script. The pack script
# prints "packed" when it made an archive and "none" when no folder existed.
PACK_SCRIPT = (
    "umask 077; "
    "mkdir -p /home/agent/.ds9/carry || exit 1; rm -f %(carry)s || exit 1; "
    "[ -d /home/agent/.claude ] || { echo none; exit 0; }; "
    # A ~/.claude that's there but can't be entered fails the pack, so the
    # move never goes ahead without the transcripts.
    "cd /home/agent/.claude || exit 1; "
    "set --; for d in %(folders)s; do [ -e \"$d\" ] && set -- \"$@\" \"$d\"; done; "
    # GNU tar (the sandbox's) exits 1 when a file changed while it was read:
    # an agent mid-task appends to its transcript, and the archive is still
    # good. Fatal errors are 2.
    "if [ \"$#\" -eq 0 ]; then echo none; else tar czf %(carry)s \"$@\"; rc=$?; "
    "if [ \"$rc\" -le 1 ]; then echo packed; else exit \"$rc\"; fi; fi"
) % {"carry": CARRY, "folders": " ".join(FOLDERS)}
UNPACK_SCRIPT = (
    "mkdir -p /home/agent/.claude && tar xzf %(carry)s -C /home/agent/.claude && rm -f %(carry)s"
) % {"carry": CARRY}


def _now() -> datetime:
    return datetime.now(timezone.utc)


class MoveError(RuntimeError):
    """The move stopped. The message says whether anything moved and what to do."""


def move_to_cloud(
    cfg: Config,
    runner,
    api,
    host: str,
    *,
    warn: Optional[Callable[[str], None]] = None,
) -> Dict[str, Any]:
    """Move worker ``host`` from this machine to cloud and return its description.

    ``api`` is the Tailscale API client (``free_hostname``,
    ``mint_login_key``). Refusals (unknown host, already in cloud) raise
    ``ValueError`` before any state changes. A backup or pack failure, or a
    failed ``sbx move``, raises ``MoveError`` with nothing moved; a failure
    after the move raises ``MoveError`` naming the step and how to finish.
    Failing to resume the worker's threads is only a warning.
    """
    validate_host(host)
    warn = warn or _warn
    found = find_worker(cfg, runner, host)
    if found is None:
        raise ValueError("no worker %s on this machine or in cloud" % host)
    side, name = found
    if side == "cloud":
        raise ValueError("%s is already in cloud" % host)
    local = Sbx(runner, "local")
    # Worked out before anything changes: the URL stays the same through the move.
    try:
        url = worker_url(runner, host)
    except Exception as exc:
        raise MoveError("could not work out %s's tailnet URL: %s\nNothing was moved." % (host, _detail(exc))) from None

    try:
        backup_worker(runner, local, name, host=host, reason="moving to cloud")
    except BackupError as exc:
        raise MoveError("%s\nNothing was moved. Fix that and retry." % exc) from None

    # Read the metadata now: the worker is local and running (the backup
    # started it if it wasn't).
    warnings: List[str] = []
    meta = _read_meta(local, name, warnings, warn)

    packed = _pack(local, name)

    try:
        new_name, template_id = local.move_to_cloud(name, cfg.cloud_ttl)
    except CommandError as exc:
        detail = exc.result.stderr.strip() or exc.result.stdout.strip() or str(exc)
        raise MoveError("sbx could not move %s: %s\nThe local sandbox is unchanged." % (name, detail)) from None
    except RuntimeError as exc:
        raise MoveError(
            "%s\nThe move may have happened: check `ds9 ls` and `sbx --cloud ls`." % exc
        ) from None

    return _after_move(cfg, runner, api, host, url, new_name, template_id, packed, meta, warnings, warn)


# -- steps -------------------------------------------------------------------


def _pack(local: Sbx, name: str) -> bool:
    try:
        result = local.exec(name, ["sh", "-c", PACK_SCRIPT], timeout=EXEC_TIMEOUT)
    except Exception as exc:
        raise MoveError(
            "could not pack the Claude folders in %s: %s\nNothing was moved." % (name, _detail(exc))
        ) from None
    return result.stdout.strip().splitlines()[-1:] == ["packed"]


def _after_move(cfg, runner, api, host, url, new_name, template_id, packed, meta, warnings, warn):
    cloud = Sbx(runner, "cloud")
    repo = meta.repo if meta is not None else "<owner/repo>"

    def fail(step: str, exc: BaseException, extra: str = "") -> MoveError:
        return MoveError(
            "%s failed: %s\n%s was moved: the worker is now in cloud as %s.%s\n"
            "`ds9 create %s --cloud --host %s` finishes its login and HTTPS."
            % (step, _detail(exc), host, new_name, extra, repo, host)
        )

    if packed:
        try:
            cloud.exec(new_name, ["sh", "-c", UNPACK_SCRIPT], timeout=EXEC_TIMEOUT)
        except Exception as exc:
            raise fail("unpacking the Claude folders", exc,
                       "\nThe transcripts are still at %s in the worker." % CARRY) from None

    try:
        # The copy's hooks start tailscaled; `tailscale up` fails until it answers.
        _poll("tailscaled", host, lambda: _tailscale_state(cloud, new_name))
    except CreateError as exc:
        raise fail("waiting for tailscaled", RuntimeError(str(exc).splitlines()[0])) from None
    try:
        # The old node holding this hostname must go, or the new one becomes <host>-1.
        api.free_hostname(host)
    except Exception as exc:
        raise fail("deleting the old tailnet node", exc) from None
    try:
        cloud.exec(new_name, ["ds9-tailscale-login", host], input=api.mint_login_key(), timeout=120)
    except Exception as exc:
        raise fail("the tailnet login", exc) from None

    try:
        _poll("HTTPS at %s" % url, host, lambda: _https_up(runner, url))
    except CreateError as exc:
        raise fail("waiting for HTTPS", RuntimeError(str(exc).splitlines()[0])) from None

    notified = _resume(runner, cloud, new_name, meta, warnings, warn)
    return {
        "host": host,
        "sbx_name": new_name,
        "side": "cloud",
        "url": url,
        "template_id": template_id,
        "notified": notified,
        "warnings": warnings,
    }


def _read_meta(local: Sbx, name: str, warnings: List[str], warn: Callable[[str], None]) -> Optional[WorkerMeta]:
    try:
        meta = read_meta(local, name, timeout=META_TIMEOUT)
    except Exception as exc:
        _warning(warnings, warn, "could not read worker.json, so the threads get no resume message: %s"
                 % _detail(exc))
        return None
    if meta is None:
        _warning(warnings, warn, "%s has no worker.json, so the threads get no resume message" % name)
    return meta


def _resume(runner, cloud: Sbx, new_name: str, meta: Optional[WorkerMeta], warnings, warn) -> List[str]:
    """Send the resume message to every recent, unarchived thread; return their IDs."""
    if meta is None:
        return []
    if not meta.project_id:
        _warning(warnings, warn, "worker.json has no project_id, so the threads get no resume message")
        return []
    t3 = T3(ExecRunner(cloud, new_name), "t3")
    try:
        threads = t3.thread_list(meta.project_id)
    except Exception as exc:
        _warning(warnings, warn, "could not list the threads to send the resume message: %s" % _detail(exc))
        return []
    cutoff = _now() - RESUME_WINDOW
    notified: List[str] = []
    for row in threads:
        thread_id = row.get("threadId")
        updated = _parse_time(row.get("updatedAt"))
        if not thread_id or row.get("archived") or updated is None or updated < cutoff:
            continue
        try:
            t3.thread_send(thread_id, RESUME_MESSAGE)
        except Exception as exc:
            _warning(warnings, warn, "could not send the resume message to thread %s: %s"
                     % (thread_id, _detail(exc)))
        else:
            notified.append(thread_id)
    return notified


_TIME_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$")


def _parse_time(text: Any) -> Optional[datetime]:
    """An ISO-8601 time as UTC, or None. (3.9's ``fromisoformat`` can't read ``Z``.)"""
    found = _TIME_RE.match(text) if isinstance(text, str) else None
    if not found:
        return None
    zone = found.group(3)
    try:
        when = datetime.strptime("%sT%s" % found.group(1, 2), "%Y-%m-%dT%H:%M:%S")
        if zone and zone != "Z":
            sign = 1 if zone[0] == "+" else -1
            digits = zone[1:].replace(":", "")
            offset = timedelta(hours=int(digits[:2]), minutes=int(digits[2:]))
            return (when - sign * offset).replace(tzinfo=timezone.utc)
    except ValueError:
        return None
    return when.replace(tzinfo=timezone.utc)


def _warning(warnings: List[str], warn: Callable[[str], None], message: str) -> None:
    warnings.append(message)
    warn(message)


def _warn(message: str) -> None:
    print("ds9: warning: %s" % message, file=sys.stderr)


def _detail(exc: BaseException) -> str:
    """First line of what went wrong, without stdin (a CommandError never has it)."""
    if isinstance(exc, CommandError):
        text = exc.result.stderr.strip() or exc.result.stdout.strip() or str(exc)
    else:
        text = str(exc).strip()
    lines = text.splitlines()
    return (lines[0] if lines else type(exc).__name__)[:300]
