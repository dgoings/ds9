"""The ``ds9`` command line."""
import argparse
import os
import sys
import time
from typing import Dict, List, Optional

from ds9 import qr
from ds9.config import load_config
from ds9.create import LazyTailscaleAPI, create_worker, link, worker_url
from ds9.inventory import format_ls, survey
from ds9.launchd import DEFAULT_PYTHON, PASSED_ENV, install_sweep, repo_root, uninstall_sweep
from ds9.manage import DEFAULT_DEVICE, PAIR_TTL, pair_worker, remove_worker, start_worker, stop_worker
from ds9.move import move_to_cloud
from ds9.output import emit
from ds9.run import Runner
from ds9.sweep import run_sweep
from ds9.tailscale_api import TailscaleAPI

COMMANDS = ["create", "link", "ls", "pair", "move", "start", "stop", "rm", "sweep", "install-sweep",
            "uninstall-sweep"]


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="ds9", description="Run subagents in Docker sandboxes.")
    sub = parser.add_subparsers(dest="command", metavar="command")
    p = sub.add_parser("create", help="create a worker sandbox, ready for delegation")
    p.add_argument("repo", help="GitHub repo, owner/name")
    p.add_argument("--branch", help="branch to work on (default: a new ds9/<host> branch)")
    side = p.add_mutually_exclusive_group()
    side.add_argument("--local", dest="side", action="store_const", const="local",
                      help="run on this machine (the default)")
    side.add_argument("--cloud", dest="side", action="store_const", const="cloud",
                      help="run in Docker's cloud")
    p.set_defaults(side="local")
    p.add_argument("--host", help="an existing ds9 worker to finish, or a name for a new one")
    p.add_argument("--task-id", help="board task ID, recorded in the worker's metadata")
    p.add_argument("--task-title", help="board task title")
    p.add_argument("--board", help="board name")
    p.add_argument("--json", action="store_true", help="machine-readable output")

    p = sub.add_parser("link", help="link a worker to this machine's T3 (renews an expired link)")
    p.add_argument("host")
    p.add_argument("--json", action="store_true", help="machine-readable output")

    p = sub.add_parser("ls", help="list workers, local and cloud")
    p.add_argument("--json", action="store_true", help="machine-readable output")

    p = sub.add_parser("pair", help="print a pairing link and QR code for a worker (a credential: show it only to its owner)")
    p.add_argument("host")
    p.add_argument("--device", default=DEFAULT_DEVICE, help="label for the paired device (default: %(default)s)")
    p.add_argument("--json", action="store_true", help="machine-readable output: {url, appLink, qr}")

    p = sub.add_parser("move", help="move a worker between this machine and cloud (only --to cloud so far)")
    p.add_argument("host")
    p.add_argument("--to", required=True, choices=["cloud", "local"], help="where to move it")
    p.add_argument("--json", action="store_true", help="machine-readable output")

    p = sub.add_parser("start", help="start a stopped worker and wait until it is reachable")
    p.add_argument("host")
    p.add_argument("--json", action="store_true", help="machine-readable output: {host, sbx_name, side, url}")

    p = sub.add_parser("stop", help="stop a worker (its disk is kept)")
    p.add_argument("host")
    p.add_argument("--json", action="store_true", help="machine-readable output")

    p = sub.add_parser("rm", help="back up and remove a worker, its tailnet node and its link")
    p.add_argument("host")
    p.add_argument("--force", action="store_true", help="remove without a backup, losing unsaved work")
    p.add_argument("--json", action="store_true", help="machine-readable output")

    p = sub.add_parser("sweep", help="stop idle workers and remove finished ones (the hourly job runs this)")
    p.add_argument("--dry-run", action="store_true", help="print what would happen; change nothing")
    p.add_argument("--json", action="store_true", help="machine-readable output: {actions, warnings}")

    p = sub.add_parser("install-sweep", help="install and load the hourly sweep job (launchd)")
    p.add_argument("--dry-run", action="store_true", help="print the job file and the commands; change nothing")
    p.add_argument("--json", action="store_true", help="machine-readable output")

    p = sub.add_parser("uninstall-sweep", help="unload and delete the hourly sweep job")
    p.add_argument("--dry-run", action="store_true", help="print the commands; change nothing")
    p.add_argument("--json", action="store_true", help="machine-readable output")
    return parser


def _progress(command: str):
    def log(message: str) -> None:
        print("[%s %s] %s" % (command, time.strftime("%H:%M:%S"), message), file=sys.stderr)

    return log


def _create(args) -> int:
    cfg = load_config()
    runner = Runner()
    task: Dict[str, str] = {}
    for key, value in (("task_id", args.task_id), ("task_title", args.task_title), ("board", args.board)):
        if value:
            task[key] = value
    # The keychain is read only if a tailnet login is needed.
    api = LazyTailscaleAPI(lambda: TailscaleAPI.from_keychain(runner))
    done = create_worker(cfg, runner, api, repo=args.repo, branch=args.branch, side=args.side,
                         host=args.host, task=task, log=_progress("create"))
    text = "\n".join(
        "%-14s %s" % (key + ":", done[key])
        for key in ("host", "side", "url", "environmentId", "projectId", "repo", "branch")
    )
    emit(done, args.json, text)
    return 0


def _link(args) -> int:
    cfg = load_config()
    runner = Runner()
    environment_id = link(cfg, runner, args.host)
    done = {"host": args.host, "url": worker_url(runner, args.host), "environmentId": environment_id}
    emit(done, args.json, "linked %s as %s" % (args.host, environment_id))
    return 0


def _lazy_api(runner) -> LazyTailscaleAPI:
    return LazyTailscaleAPI(lambda: TailscaleAPI.from_keychain(runner))


def _ls(args) -> int:
    cfg = load_config()
    runner = Runner()
    result = survey(cfg, runner, _lazy_api(runner))
    emit(result, args.json, format_ls(result))
    return 0


def _pair(args) -> int:
    cfg = load_config()
    done = pair_worker(cfg, Runner(), args.host, device=args.device)
    matrix = qr.encode(done["url"].encode())
    # The URL, app link and QR are credentials: this is the only place they are printed.
    # Colour escapes only for a terminal; the plain one goes in --json for a chat's code block.
    text = "\n".join([
        "Pairing URL (single use, expires in %s):" % PAIR_TTL,
        "  " + done["url"],
        "",
        "App link:",
        "  " + done["appLink"],
        "",
        qr.render(matrix, color=sys.stdout.isatty()),
    ])
    emit(dict(done, qr=qr.render(matrix, color=False)), args.json, text)
    return 0


def _move(args) -> int:
    if args.to == "local":
        # Checked before anything is loaded or run.
        print("ds9 move: Moving to local isn't built yet.", file=sys.stderr)
        return 2
    cfg = load_config()
    runner = Runner()
    done = move_to_cloud(cfg, runner, _lazy_api(runner), args.host)
    lines = ["moved %s to cloud as %s" % (args.host, done["sbx_name"]), "url:  " + done["url"]]
    if done["notified"]:
        lines.append("sent the resume message to %d thread(s)" % len(done["notified"]))
    emit(done, args.json, "\n".join(lines))
    return 0


def _start(args) -> int:
    info, started = start_worker(load_config(), Runner(), args.host, log=_progress("start"))
    text = ("started %s (%s): %s" if started else "%s is already running (%s): %s") % (
        args.host, info["side"], info["url"])
    emit(info, args.json, text)
    return 0


def _stop(args) -> int:
    side, name = stop_worker(load_config(), Runner(), args.host)
    emit({"host": args.host, "side": side, "sbx_name": name, "status": "stopped"}, args.json,
         "stopped %s (%s)" % (args.host, side))
    return 0


def _rm(args) -> int:
    cfg = load_config()
    runner = Runner()
    report = remove_worker(cfg, runner, _lazy_api(runner), args.host, force=args.force)
    emit(report.to_dict(), args.json, report.text())
    return 0 if report.ok else 1


def _sweep(args) -> int:
    cfg = load_config()
    runner = Runner()
    result = run_sweep(cfg, runner, _lazy_api(runner), dry_run=args.dry_run)
    # A failure on one worker is a warning in the result; only a sweep that couldn't run exits 1.
    emit(result.to_dict(), args.json, result.text())
    return 0


def _commands_text(commands) -> str:
    return "\n".join("  " + " ".join(c) for c in commands)


def _install_sweep(args) -> int:
    done = install_sweep(Runner(), repo=repo_root(), path=os.environ.get("PATH", ""),
                         home=os.path.expanduser("~"), uid=os.getuid(), python=DEFAULT_PYTHON,
                         extra_env={k: os.environ[k] for k in PASSED_ENV if os.environ.get(k)},
                         dry_run=args.dry_run)
    if args.dry_run:
        text = "%s\n\nWould write %s and run:\n%s\n(bootout runs only if the job is already loaded)" % (
            done["content"].rstrip(), done["plist"], _commands_text(done["commands"]))
    else:
        text = "installed and loaded %s\nIt runs `ds9 sweep` every hour; the log is ~/.ds9/log/sweep.log" % done["plist"]
    emit(done, args.json, text)
    return 0


def _uninstall_sweep(args) -> int:
    done = uninstall_sweep(Runner(), home=os.path.expanduser("~"), uid=os.getuid(), dry_run=args.dry_run)
    if args.dry_run:
        text = "Would run:\n" + _commands_text(done["commands"])
    else:
        text = ("removed %s" if done["removed"] else "nothing to remove at %s") % done["plist"]
    emit(done, args.json, text)
    return 0


_HANDLERS = {"create": _create, "link": _link, "ls": _ls, "pair": _pair, "move": _move, "start": _start, "stop": _stop, "rm": _rm,
             "sweep": _sweep, "install-sweep": _install_sweep, "uninstall-sweep": _uninstall_sweep}


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.command is None:
        parser.print_help()
        return 2
    try:
        return _HANDLERS[args.command](args)
    except Exception as exc:  # the message is the report; CreateError names the cleanup
        print("ds9 %s: %s" % (args.command, exc), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
