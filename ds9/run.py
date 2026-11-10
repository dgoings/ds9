"""The one place ds9 starts external processes.

Host code takes a ``Runner`` so tests can swap in ``tests.fakes.FakeRunner``.
"""
from __future__ import annotations

import shlex
import subprocess
from dataclasses import dataclass
from typing import Dict, List, Optional


@dataclass(frozen=True)
class Result:
    code: int
    stdout: str
    stderr: str


class CommandError(Exception):
    """A command exited non-zero. The message never includes stdin."""

    def __init__(self, argv: List[str], result: Result):
        self.argv = list(argv)
        self.result = result
        detail = result.stderr.strip() or result.stdout.strip()
        message = "%s exited %d" % (shlex.join(self.argv), result.code)
        if detail:
            message += ": " + detail
        super().__init__(message)


class Runner:
    def run(
        self,
        argv: List[str],
        *,
        input: Optional[str] = None,
        check: bool = True,
        cwd: Optional[str] = None,
        env: Optional[Dict[str, str]] = None,
        timeout: Optional[float] = None,
    ) -> Result:
        try:
            proc = subprocess.run(
                argv,
                input=input,
                capture_output=True,
                text=True,
                cwd=cwd,
                env=env,
                timeout=timeout,
            )
            result = Result(proc.returncode, proc.stdout, proc.stderr)
        except subprocess.TimeoutExpired:
            result = Result(124, "", "timed out after %ss" % timeout)
        if check and result.code != 0:
            raise CommandError(argv, result)
        return result
