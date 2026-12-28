import json

import pytest

from trypatch._core import DecoratedFunction

OPTIONS = {"investigationProvider": {"provider": "claude", "apiKey": "key"}}
FAILED_CALL = {
    "functionKind": "Python function",
    "functionName": "get_quote",
    "startedAt": "2026-12-28T10:00:00Z",
    "durationMs": 12,
    "arguments": "{'order': {'qty': 3}}",
    "error": "HttpError: 429",
}


def test_asks_for_one_step_after_another() -> None:
    function = DecoratedFunction(json.dumps(OPTIONS))
    investigation = function.start_investigation(json.dumps(FAILED_CALL))
    assert json.loads(investigation.next_step()) == {"type": "acquireLimiterSlot"}
    request = json.loads(investigation.next_step("null"))
    assert request["type"] == "sendHttpRequest"
    assert "get_quote" in request["body"]


def test_raises_what_the_core_says_is_wrong() -> None:
    with pytest.raises(ValueError, match="missing field `investigationProvider`"):
        DecoratedFunction("{}")
    function = DecoratedFunction(json.dumps(OPTIONS))
    with pytest.raises(ValueError, match="Invalid failed call: missing field"):
        function.start_investigation("{}")
