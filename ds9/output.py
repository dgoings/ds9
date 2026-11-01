"""Output for both audiences: one JSON line for agents, text for people."""
import json


def emit(obj, as_json: bool, text: str) -> None:
    print(json.dumps(obj) if as_json else text)
