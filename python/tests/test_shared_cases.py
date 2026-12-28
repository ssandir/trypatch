"""Runs the cases in `../spec`, once for each service, with a sync and an async function."""

import asyncio
import json
import logging
import time
from collections.abc import Callable, Coroutine
from pathlib import Path
from typing import Any

import httpx2
import pydantic
import pytest
from pydantic.alias_generators import to_snake
from scripted_provider import SERVICE_NAMES, ScriptedProvider, ServiceName

from trypatch import AiInvestigation, InvestigationBehavior, trypatch

CASES_FOLDER = Path(__file__).parents[2] / "spec" / "cases"

# These need tools, custom errors, redaction options or memory, which this library doesn't have yet.
UNSUPPORTED_FILES = ["memory.json", "redaction.json", "tools.json"]
UNSUPPORTED_CASES = [
    "returns the value of the result tool the model picks",
    "rethrows the original error when the result tool fails",
    "doesn't run a result tool with input that doesn't fit",
    "propagates a fatal error from a result tool",
    "throws a custom error that propagates",
    "only reports a custom error that doesn't propagate",
    "rethrows the original error when a custom error's parameter doesn't fit",
]


def read_cases() -> list[dict[str, Any]]:
    files = [file for file in sorted(CASES_FOLDER.glob("*.json")) if file.name not in UNSUPPORTED_FILES]
    cases = [case for file in files for case in json.loads(file.read_text())]
    return [case for case in cases if case["name"] not in UNSUPPORTED_CASES]


class Quote(pydantic.BaseModel):
    model_config = pydantic.ConfigDict(extra="forbid", strict=True)
    price: float
    note: str | None = None


class HttpError(Exception):
    def __init__(self, properties: dict[str, object]) -> None:
        super().__init__("Request failed")
        self.__dict__.update(properties)


def convert_reply(reply: dict[str, Any]) -> httpx2.Response | str:
    if "httpError" in reply:
        http_error = reply["httpError"]
        body = http_error["body"]
        text = body if isinstance(body, str) else json.dumps(body)
        return httpx2.Response(http_error["status"], headers=http_error.get("headers"), text=text)
    return str(reply["text"]) if "text" in reply else json.dumps(reply["answer"])


def run_in_event_loop(
    get_quote_async: Callable[[dict[str, object]], Coroutine[object, object, Quote]],
) -> Callable[[dict[str, object]], Quote]:
    async def call(order: dict[str, object]) -> Quote:
        return await get_quote_async(order)

    return lambda order: asyncio.run(call(order))


@pytest.fixture
def _without_waiting(monkeypatch: pytest.MonkeyPatch) -> None:
    async def sleep_not_at_all(_seconds: float) -> None: ...

    monkeypatch.setattr(time, "sleep", lambda _seconds: None)
    monkeypatch.setattr(asyncio, "sleep", sleep_not_at_all)


@pytest.mark.usefixtures("_without_waiting")
@pytest.mark.parametrize("service_name", SERVICE_NAMES)
@pytest.mark.parametrize("is_async", [False, True], ids=["sync", "async"])
@pytest.mark.parametrize("case", read_cases(), ids=lambda case: case["name"])
def test_shared_case(
    case: dict[str, Any], is_async: bool, service_name: ServiceName, caplog: pytest.LogCaptureFixture
) -> None:
    provider = ScriptedProvider(service_name, [convert_reply(reply) for reply in case["providerReplies"]])
    behavior = case.get("options", {}).get("investigationBehavior", {})
    decorate = trypatch(
        ai_investigation=AiInvestigation(
            investigation_provider=provider.create_options(is_async=is_async),
            investigation_behavior=InvestigationBehavior(**{to_snake(name): value for name, value in behavior.items()}),
        )
    )
    [call] = case["calls"]
    original_error = HttpError(call["error"])

    def get_quote(order: dict[str, object]) -> Quote:
        raise original_error

    async def get_quote_async(order: dict[str, object]) -> Quote:
        raise original_error

    get = run_in_event_loop(decorate(get_quote_async)) if is_async else decorate(get_quote)
    expected = call["expected"]
    if "returns" in expected:
        assert get(call["order"]).model_dump(exclude_none=True) == expected["returns"]
    else:
        assert expected["throws"] == "originalError"
        with pytest.raises(HttpError) as raised:
            get(call["order"])
        assert raised.value is original_error
        [logged] = [record for record in caplog.records if record.levelno == logging.ERROR]
        assert logged.exc_info
        logged_error = logged.exc_info[1]
        described = {"name": type(logged_error).__name__, "message": str(logged_error)}
        assert described.items() >= ((expected["outcome"] or {}).get("error") or {}).items()
    assert len(provider.requests) == case["expected"]["providerRequests"]
