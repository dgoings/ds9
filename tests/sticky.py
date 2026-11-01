"""A runner for tests that script a whole world of answers."""
from __future__ import annotations

from ds9.run import CommandError, Result


class StickyRunner:
    """Answers by argv prefix, as often as asked.

    ``answers`` is a list of ``(prefix, Result)`` or ``(prefix, callable)``;
    a callable gets ``(argv, input)`` and returns a ``Result``. The first
    matching entry wins, so put specific prefixes first. Anything without an
    answer gets ``Result(0, "", "")``. ``calls`` records ``(argv, input)``.
    """

    def __init__(self, answers=None):
        self.answers = list(answers or [])
        self.calls = []

    def run(self, argv, *, input=None, check=True, cwd=None, env=None, timeout=None):
        argv = list(argv)
        self.calls.append((argv, input))
        result = Result(0, "", "")
        for prefix, response in self.answers:
            if argv[: len(prefix)] == list(prefix):
                result = response(argv, input) if callable(response) else response
                break
        if check and result.code != 0:
            raise CommandError(argv, result)
        return result

    def called(self, *prefix):
        return [c for c in self.calls if c[0][: len(prefix)] == list(prefix)]
