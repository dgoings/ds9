"""``ds9 install-sweep`` and ``ds9 uninstall-sweep``: the hourly launchd job.

The template is ``launchd/com.ds9.sweep.plist`` in the repo. Installing fills
in the repo path, the Python, the ``PATH`` of the installing shell (launchd's
own lacks /opt/homebrew/bin, where ``sbx``, ``tailscale`` and ``gh`` live) and
the home folder, writes the result to ``~/Library/LaunchAgents``, and loads it
with ``launchctl bootstrap``. Every launchctl call goes through the runner.
"""
from __future__ import annotations

import os
import time
from typing import Any, Dict, List, Optional
from xml.sax.saxutils import escape

from ds9.run import CommandError

LABEL = "com.ds9.sweep"
DEFAULT_PYTHON = "/usr/bin/python3"
# Patched by tests.
_sleep = time.sleep
# `launchctl bootstrap` exits 5 for a moment after a `bootout`.
BOOTSTRAP_TRIES = 3
# Settings of the installing shell that the job needs too.
PASSED_ENV = ("DS9_HOME", "DS9_T3_CLI", "DS9_CLAUDE_IMAGE")
_PLACEHOLDERS = {"__REPO__": "repo", "__PYTHON__": "python", "__PATH__": "path", "__HOME__": "home"}


def repo_root() -> str:
    return os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def template_path(repo: Optional[str] = None) -> str:
    return os.path.join(repo or repo_root(), "launchd", "%s.plist" % LABEL)


def render_plist(template: str, *, repo: str, python: str, path: str, home: str,
                 extra_env: Optional[Dict[str, str]] = None) -> str:
    """The template at ``template`` with each placeholder replaced (XML-escaped).

    ``extra_env`` adds more environment variables to the job.
    """
    with open(template, encoding="utf-8") as f:
        text = f.read()
    extra = "".join(
        "\n        <key>%s</key>\n        <string>%s</string>" % (escape(k), escape(v))
        for k, v in sorted((extra_env or {}).items())
    )
    text = text.replace("__EXTRA_ENV__", extra)
    values = {"repo": repo, "python": python, "path": path, "home": home}
    for placeholder, key in _PLACEHOLDERS.items():
        text = text.replace(placeholder, escape(values[key]))
    return text


def plist_path(home: str) -> str:
    return os.path.join(home, "Library", "LaunchAgents", "%s.plist" % LABEL)


def install_sweep(
    runner,
    *,
    repo: str,
    path: str,
    home: str,
    uid: int,
    python: str = DEFAULT_PYTHON,
    extra_env: Optional[Dict[str, str]] = None,
    dry_run: bool = False,
) -> Dict[str, Any]:
    """Write the filled plist and load it (booting out a loaded copy first).

    A dry run returns the plist and the commands without writing a file,
    making a folder or running anything.
    """
    content = render_plist(template_path(repo), repo=repo, python=python, path=path, home=home,
                             extra_env=extra_env)
    target = plist_path(home)
    log_dir = os.path.join(home, ".ds9", "log")
    domain = "gui/%d" % uid
    service = "%s/%s" % (domain, LABEL)
    commands: List[List[str]] = [
        ["mkdir", "-p", log_dir],
        ["write", target],
        ["launchctl", "bootout", service],  # only if it is loaded
        ["launchctl", "bootstrap", domain, target],
    ]
    done: Dict[str, Any] = {"plist": target, "content": content, "written": False, "loaded": False,
                            "commands": commands}
    if dry_run:
        return done

    os.makedirs(log_dir, exist_ok=True)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    tmp = target + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(content)
    os.replace(tmp, target)
    done["written"] = True

    if _loaded(runner, service):
        runner.run(["launchctl", "bootout", service])
    _bootstrap(runner, domain, target)
    done["loaded"] = True
    return done


def _bootstrap(runner, domain: str, target: str) -> None:
    argv = ["launchctl", "bootstrap", domain, target]
    for attempt in range(1, BOOTSTRAP_TRIES + 1):
        result = runner.run(argv, check=False)
        if result.code == 0:
            return
        if result.code != 5 or attempt == BOOTSTRAP_TRIES:
            raise CommandError(argv, result)
        _sleep(1)


def uninstall_sweep(runner, *, home: str, uid: int, dry_run: bool = False) -> Dict[str, Any]:
    """Boot the job out (if loaded) and delete its plist."""
    target = plist_path(home)
    service = "gui/%d/%s" % (uid, LABEL)
    commands: List[List[str]] = [["launchctl", "bootout", service], ["rm", target]]
    done: Dict[str, Any] = {"plist": target, "removed": False, "commands": commands}
    if dry_run:
        return done
    if _loaded(runner, service):
        runner.run(["launchctl", "bootout", service])
    try:
        os.remove(target)
        done["removed"] = True
    except FileNotFoundError:
        pass
    return done


def _loaded(runner, service: str) -> bool:
    return runner.run(["launchctl", "print", service], check=False).code == 0
