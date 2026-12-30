"""Runs the cases in `../spec`, once for each service, with a sync function and with an async one on asyncio and on Trio."""

import json
import time
from collections.abc import Callable, Coroutine
from pathlib import Path
from typing import Any

import anyio
import httpx2
import pydantic
import pytest
from pydantic.alias_generators import to_snake
from scripted_provider import SERVICE_NAMES, ScriptedProvider, ServiceName, ToolCalls

from trypatch import (
    AiInvestigation,
    CustomError,
    InvestigationBehavior,
    InvestigationMemory,
    RedactConfig,
    ResolvedOutcome,
    TrypatchFatalError,
    tool,
    trypatch,
)

SPEC_FOLDER = Path(__file__).parents[2] / "spec"
DECORATED_FUNCTION = json.loads((SPEC_FOLDER / "decoratedFunction.json").read_text(encoding="utf-8"))


def read_cases() -> list[dict[str, Any]]:
    files = sorted((SPEC_FOLDER / "cases").glob("*.json"))
    # `$ORDER` is how an expression reads the argument.
    return [
        case for file in files for case in json.loads(file.read_text(encoding="utf-8").replace("$ORDER", "args.order"))
    ]


class Quote(pydantic.BaseModel):
    model_config = pydantic.ConfigDict(extra="forbid", strict=True)
    price: float
    note: str | None = None


class HttpError(Exception):
    def __init__(self, properties: dict[str, object]) -> None:
        super().__init__("Request failed")
        self.__dict__.update(properties)


class OutOfStock(Exception):
    def __init__(self, sku: str) -> None:
        super().__init__(sku)
        self.sku = sku


class NotForSale(Exception): ...


class ToolFailure(Exception): ...


class CaseTools:
    """The tools of `decoratedFunction.json`, with the results it lists or the case's own."""

    def __init__(self, case_results: dict[str, list[dict[str, Any]]]) -> None:
        definitions = DECORATED_FUNCTION["investigationTools"] + DECORATED_FUNCTION["resultTools"]
        self._results = {definition["name"]: definition["results"] for definition in definitions} | case_results
        self.runs: list[dict[str, object]] = []

    def look_up(self, product: str) -> object:
        """Looks up a product."""
        return self._run("look_up", {"product": product})

    def list_price(self, qty: float) -> Quote:
        """Returns the list price."""
        return Quote.model_validate(self._run("list_price", {"qty": qty}))

    def _run(self, name: str, tool_input: dict[str, object]) -> object:
        earlier_runs = [run for run in self.runs if run["tool"] == name]
        self.runs.append({"tool": name, "input": tool_input})
        results = self._results[name]
        result = results[min(len(earlier_runs), len(results) - 1)]
        if "throws" in result:
            raise ToolFailure(result["throws"])
        if "throwsFatalError" in result:
            raise TrypatchFatalError(result["throwsFatalError"])
        return result["returns"]


class MemoryInTest:
    def __init__(self) -> None:
        self.texts: dict[str, str] = {}

    def get(self, key: str) -> str | None:
        return self.texts.get(key)

    def set(self, key: str, value: str) -> None:
        self.texts[key] = value

    def describe(self) -> dict[str, list[dict[str, object]]]:
        stored = json.loads(next(iter(self.texts.values()), "{}"))
        return {
            "entries": [
                {**entry, "nonMatchingCalls": len(entry["nonMatchingCalls"])} for entry in stored.get("entries", [])
            ],
            "failedEntries": [
                {**entry, "failure": entry["failure"]["type"]} for entry in stored.get("failedEntries", [])
            ],
        }


def convert_reply(reply: dict[str, Any]) -> httpx2.Response | str | ToolCalls:
    if "httpError" in reply:
        http_error = reply["httpError"]
        body = http_error["body"]
        text = body if isinstance(body, str) else json.dumps(body)
        return httpx2.Response(http_error["status"], headers=http_error.get("headers"), text=text)
    if "toolCalls" in reply:
        tool_calls: ToolCalls = reply["toolCalls"]
        return tool_calls
    return str(reply["text"]) if "text" in reply else json.dumps(reply["answer"])


def describe_error(error: BaseException | None) -> dict[str, object]:
    return {"name": type(error).__name__, "message": str(error), "parameter": vars(error)}


def rename_to_snake_case(options: dict[str, Any]) -> dict[str, Any]:
    return {to_snake(name): value for name, value in options.items()}


def run_in(
    event_loop: str, get_quote_async: Callable[[dict[str, object]], Coroutine[object, object, Quote]]
) -> Callable[[dict[str, object]], Quote]:
    return lambda order: anyio.run(get_quote_async, order, backend=event_loop)


@pytest.fixture
def _without_waiting(monkeypatch: pytest.MonkeyPatch) -> None:
    async def sleep_not_at_all(_seconds: float) -> None: ...

    monkeypatch.setattr(time, "sleep", lambda _seconds: None)
    monkeypatch.setattr(anyio, "sleep", sleep_not_at_all)


@pytest.mark.usefixtures("_without_waiting")
@pytest.mark.parametrize("service_name", SERVICE_NAMES)
@pytest.mark.parametrize("event_loop", [None, "asyncio", "trio"], ids=["sync", "asyncio", "trio"])
@pytest.mark.parametrize("case", read_cases(), ids=lambda case: case["name"])
def test_shared_case(case: dict[str, Any], event_loop: str | None, service_name: ServiceName) -> None:
    provider = ScriptedProvider(service_name, [convert_reply(reply) for reply in case["providerReplies"]])
    options = {name: rename_to_snake_case(changed) for name, changed in case.get("options", {}).items()}
    tools = CaseTools(case.get("toolResults", {}))
    store = MemoryInTest()
    outcomes: list[ResolvedOutcome] = []
    memory = (
        InvestigationMemory(store=store, namespace="get_quote", **options["memory"]) if "memory" in options else None
    )
    decorate = trypatch(
        ai_investigation=AiInvestigation(
            investigation_provider=provider.create_options(
                is_async=event_loop is not None, **options.get("investigationProvider", {})
            ),
            investigation_behavior=InvestigationBehavior(**options.get("investigationBehavior", {})),
            redact_config=RedactConfig(**options.get("redactConfig", {})),
            investigation_tools=[tool(tools.look_up)],
            result_tools=[tool(tools.list_price)],
            custom_errors=[CustomError(error_class=OutOfStock, propagate=True), CustomError(error_class=NotForSale)],
            memory=memory,
            on_ai_investigation_end=lambda _failed_call, outcome: outcomes.append(outcome),
        )
    )
    original_errors = iter([HttpError(call["error"]) for call in case["calls"]])

    def get_quote(order: dict[str, object]) -> Quote:
        raise next(original_errors)

    async def get_quote_async(order: dict[str, object]) -> Quote:
        raise next(original_errors)

    get = decorate(get_quote) if event_loop is None else run_in(event_loop, decorate(get_quote_async))
    for call in case["calls"]:
        outcomes.clear()
        check_call(get, call)
        check_outcome(outcomes, call["expected"])
    assert len(provider.requests) == case["expected"]["providerRequests"]
    tool_runs, expected_tool_runs = tools.runs, case["expected"]["toolRuns"]
    if event_loop is not None:
        # An async function runs the tools the AI calls at once in several threads, so in any order.
        tool_runs, expected_tool_runs = sorted(tool_runs, key=json.dumps), sorted(expected_tool_runs, key=json.dumps)
    assert tool_runs == expected_tool_runs
    for hidden_text in case["expected"].get("neverSentToProvider", []):
        assert all(hidden_text not in request for request in provider.requests)
    if "memory" in case["expected"]:
        for kind, expected_entries in case["expected"]["memory"].items():
            stored_entries = store.describe()[kind]
            assert len(stored_entries) == len(expected_entries)
            for stored, expected in zip(stored_entries, expected_entries, strict=True):
                assert stored.items() >= expected.items()


def check_call(get: Callable[[dict[str, object]], Quote], call: dict[str, Any]) -> None:
    expected = call["expected"]
    if "returns" in expected:
        assert get(call["order"]).model_dump(exclude_none=True) == expected["returns"]
    elif expected["throws"] == "originalError":
        with pytest.raises(HttpError) as raised:
            get(call["order"])
        assert vars(raised.value) == call["error"]
    else:
        with pytest.raises((OutOfStock, TrypatchFatalError)) as propagated:
            get(call["order"])
        assert describe_error(propagated.value).items() >= expected["throws"].items()


def check_outcome(outcomes: list[ResolvedOutcome], expected_call_end: dict[str, Any]) -> None:
    expected = expected_call_end["outcome"]
    if expected is None:
        assert outcomes == []
        return
    [outcome] = outcomes
    assert outcome.source == to_snake(expected["source"])
    if expected["type"] == "error":
        assert describe_error(outcome.error).items() >= expected["error"].items()
        assert outcome.propagates == (expected_call_end["throws"] != "originalError")
    else:
        assert outcome.error is None
        assert outcome.result.model_dump(exclude_none=True) == expected_call_end["returns"]
