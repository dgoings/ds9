"""The ``ds9`` command line."""
import argparse
import sys
import time
from typing import Dict, List, Optional

from ds9 import qr
from ds9.config import load_config
from ds9.create import LazyTailscaleAPI, create_worker, link, worker_url
from ds9.inventory import format_ls, survey
from ds9.manage import DEFAULT_DEVICE, PAIR_TTL, pair_worker, remove_worker, stop_worker
from ds9.move import move_to_cloud
from ds9.output import emit
from ds9.run import Runner
from ds9.tailscale_api import TailscaleAPI

COMMANDS = ["create", "link", "ls", "pair", "move", "stop", "rm", "sweep"]
IMPLEMENTED = ["create", "link", "ls", "pair", "move", "stop", "rm"]


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="ds9", description="Run subagents in Docker sandboxes.")
    sub = parser.add_subparsers(dest="command", metavar="command")
    for name in COMMANDS:
        if name in IMPLEMENTED:
            continue
        p = sub.add_parser(name, help="(not implemented yet)")
        p.add_argument("--json", action="store_true", help="machine-readable output")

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
    p.add_argument("--json", action="store_true", help="machine-readable output: {url, appLink}")

    p = sub.add_parser("move", help="move a worker between this machine and cloud (only --to cloud so far)")
    p.add_argument("host")
    p.add_argument("--to", required=True, choices=["cloud", "local"], help="where to move it")
    p.add_argument("--json", action="store_true", help="machine-readable output")

    p = sub.add_parser("stop", help="stop a worker (its disk is kept)")
    p.add_argument("host")
    p.add_argument("--json", action="store_true", help="machine-readable output")

    p = sub.add_parser("rm", help="back up and remove a worker, its tailnet node and its link")
    p.add_argument("host")
    p.add_argument("--force", action="store_true", help="remove without a backup, losing unsaved work")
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
    # The URL and app link are credentials: this is the only place they are printed.
    text = "\n".join([
        "Pairing URL (single use, expires in %s):" % PAIR_TTL,
        "  " + done["url"],
        "",
        "App link:",
        "  " + done["appLink"],
        "",
        qr.render(qr.encode(done["url"].encode())),
    ])
    emit(done, args.json, text)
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


_HANDLERS = {"create": _create, "link": _link, "ls": _ls, "pair": _pair, "move": _move, "stop": _stop, "rm": _rm}


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.command is None:
        parser.print_help()
        return 2
    handler = _HANDLERS.get(args.command)
    if handler is None:
        print("ds9 %s: not implemented" % args.command, file=sys.stderr)
        return 2
    try:
        return handler(args)
    except Exception as exc:  # the message is the report; CreateError names the cleanup
        print("ds9 %s: %s" % (args.command, exc), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
