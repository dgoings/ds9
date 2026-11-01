"""The ``ds9`` command line."""
import argparse
import sys
from typing import List, Optional

COMMANDS = ["create", "adopt", "link", "ls", "pair", "move", "stop", "rm", "sweep"]


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="ds9", description="Run subagents in Docker sandboxes.")
    sub = parser.add_subparsers(dest="command", metavar="command")
    for name in COMMANDS:
        p = sub.add_parser(name, help="(not implemented yet)")
        p.add_argument("--json", action="store_true", help="machine-readable output")
    return parser


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.command is None:
        parser.print_help()
        return 2
    print("ds9 %s: not implemented" % args.command, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
