"""Test doubles shared by every task's tests."""
from __future__ import annotations

from typing import Dict, List, Optional, Tuple

from ds9.run import CommandError, Result


class FakeRunner:
    """Stands in for ``ds9.run.Runner``.

    Each call takes the first unused response whose argv is a prefix of the
    call's argv; with none left it returns ``Result(0, "", "")``. ``calls``
    records ``(argv, input)`` for every call.
    """

    def __init__(self, responses: Optional[List[Tuple[List[str], Result]]] = None):
        self.responses = list(responses or [])
        self.calls: List[Tuple[List[str], Optional[str]]] = []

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
        argv = list(argv)
        self.calls.append((argv, input))
        result = Result(0, "", "")
        for i, (prefix, response) in enumerate(self.responses):
            if argv[: len(prefix)] == list(prefix):
                result = response
                del self.responses[i]
                break
        if check and result.code != 0:
            raise CommandError(argv, result)
        return result
