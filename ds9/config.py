"""Hub-local settings from ``~/.ds9/config.json``. Not shared state."""
from __future__ import annotations

import json
import os
from dataclasses import dataclass, fields
from typing import Optional, get_type_hints


@dataclass
class Config:
    t3_cli: str = "~/.t3/bin/t3"
    claude_image: str = "docker.io/docker/sbx-kit-claude:latest"
    owner_login: Optional[str] = None
    default_model: str = "claude-sonnet-5-5"
    cloud_ttl: str = "8h"
    max_local_workers: int = 3
    idle_stop_hours: int = 4
    stopped_max_age_hours: int = 72
    cloud_max_age_hours: int = 24


# Environment variables beat the file, which beats the defaults.
_ENV = {"t3_cli": "DS9_T3_CLI", "claude_image": "DS9_CLAUDE_IMAGE"}


def ds9_home(home: Optional[str] = None) -> str:
    return os.path.expanduser(home or os.environ.get("DS9_HOME") or "~/.ds9")


def load_config(home: Optional[str] = None) -> Config:
    values = {}
    path = os.path.join(ds9_home(home), "config.json")
    try:
        with open(path) as f:
            data = json.load(f)
    except FileNotFoundError:
        data = {}
    if not isinstance(data, dict):
        raise ValueError("%s must contain a JSON object" % path)
    known = {f.name for f in fields(Config)}
    for key in data:
        if key not in known:
            raise ValueError("unknown config key %r in %s" % (key, path))
    hints = get_type_hints(Config)
    for key, value in data.items():
        _check_type(key, value, hints[key], path)
    values.update(data)
    for key, var in _ENV.items():
        if os.environ.get(var):
            values[key] = os.environ[var]
    config = Config(**values)
    config.t3_cli = os.path.expanduser(config.t3_cli)
    return config


def _check_type(key: str, value, hint, path: str) -> None:
    """``hint`` is ``int``, ``str`` or ``Optional[str]``; a bool is not an int."""
    allowed = tuple(t for t in getattr(hint, "__args__", (hint,)))  # Optional[str] -> (str, NoneType)
    ok = isinstance(value, allowed) and not (isinstance(value, bool) and bool not in allowed)
    if not ok:
        wanted = " or ".join("null" if t is type(None) else t.__name__ for t in allowed)
        raise ValueError("config key %r must be %s, not %s, in %s" % (key, wanted, json.dumps(value), path))
