"""Naming rules for sandboxes and tailnet hosts."""
import re

HOST_RE = r"^[a-z0-9][a-z0-9-]{1,38}$"


def validate_host(name: str) -> str:
    # fullmatch, so "$" cannot let a trailing newline through.
    if not re.fullmatch(HOST_RE, name):
        raise ValueError("invalid host name %r: must match %s" % (name, HOST_RE))
    return name
