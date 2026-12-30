import asyncio
import contextvars
import datetime
import json
import threading
from collections.abc import Callable
from typing import TYPE_CHECKING, Annotated, Any

import pydantic
import pytest
from scripted_provider import ScriptedProvider, ToolCalls, write_answer

from trypatch import AiInvestigation, Tool, TrypatchConfigError, TrypatchFatalError, tool, trypatch

if TYPE_CHECKING:
    from decimal import Decimal

FIVE = write_answer({"type": "result", "result": 5})


def recover_price(*replies: str | ToolCalls, **options: Any) -> tuple[int, ScriptedProvider]:
    provider = ScriptedProvider("claude", replies)
    ai_investigation = AiInvestigation(investigation_provider=provider.create_options(is_async=False), **options)

    @trypatch(ai_investigation=ai_investigation)
    def get_price(sku: str) -> int:
        raise ValueError("no price")

    return get_price("abc"), provider


def read_tool_replies(provider: ScriptedProvider) -> list[str]:
    """What the AI got in its second request."""
    return [block["content"][0]["text"] for block in json.loads(provider.requests[1])["messages"][-1]["content"]]


def test_describes_a_function_to_the_ai() -> None:
    @tool
    def find_offers(day: datetime.date, limit: Annotated[int, pydantic.Field(description="At most 10.")] = 3) -> str:
        """Finds the offers of a day."""
        return ""

    _, provider = recover_price(FIVE, investigation_tools=[find_offers])
    [described] = [sent for sent in json.loads(provider.requests[0])["tools"] if sent["name"] == "find_offers"]
    assert described["description"] == "Finds the offers of a day."
    schema = described["input_schema"]
    assert schema["properties"]["day"]["format"] == "date"
    assert schema["properties"]["limit"]["description"] == "At most 10."
    assert schema["properties"]["limit"]["default"] == 3
    assert schema["required"] == ["day"]


def test_calls_a_tool_with_real_types_and_its_defaults() -> None:
    runs: list[object] = []

    @tool(name="find offers", description="Finds offers.")
    def find(day: datetime.date, limit: int = 3) -> None:
        runs.append((day, limit))

    calls = [{"name": "find_offers", "input": {"day": "2026-12-28"}}]
    recover_price(calls, FIVE, investigation_tools=[find])
    assert runs == [(datetime.date(2026, 12, 28), 3)]


def test_sends_what_a_tool_returns_as_json() -> None:
    class Offer(pydantic.BaseModel):
        day: datetime.date

    class Basket:
        def __init__(self) -> None:
            self.items = ["pen"]
            self.itself = self

    outputs = [Offer(day=datetime.date(2026, 12, 28)), {"id": 2**70, "ratio": float("nan")}, Basket(), b"\xff"]

    @tool
    def read_output(index: int) -> object:
        """Reads an output."""
        return outputs[index]

    calls = [{"name": "read_output", "input": {"index": index}} for index in range(5)]
    _, provider = recover_price(calls, FIVE, investigation_tools=[read_output])
    offer, numbers, basket, data, failure = read_tool_replies(provider)
    assert json.loads(offer) == {"day": "2026-12-28"}
    assert json.loads(numbers) == {"id": str(2**70), "ratio": "NaN"}
    assert "Basket(items=['pen'], itself=<circular>)" in basket
    assert "_w==" in data
    assert "IndexError: list index out of range" in failure


def test_says_when_it_cuts_a_long_text() -> None:
    calls: ToolCalls = [{"name": "trypatch_builtin_read_call_context", "input": {"root": "args", "path": ["page"]}}]
    provider = ScriptedProvider("claude", [calls, FIVE])

    @trypatch(ai_investigation=AiInvestigation(investigation_provider=provider.create_options(is_async=False)))
    def count_words(page: str) -> int:
        raise ValueError

    assert count_words("a " * 60_000) == 5
    [page] = read_tool_replies(provider)
    assert page.endswith("a ... 20000 more characters")


def test_reads_what_the_prompt_cut_short() -> None:
    provider = ScriptedProvider(
        "claude",
        [
            [
                {"name": "trypatch_builtin_read_call_context", "input": {"root": "args", "path": ["skus", 150]}},
                {"name": "trypatch_builtin_read_call_context", "input": {"root": "error", "path": ["cause", "code"]}},
                {"name": "trypatch_builtin_read_call_context", "input": {"root": "error", "path": ["status"]}},
            ],
            FIVE,
        ],
    )

    @trypatch(ai_investigation=AiInvestigation(investigation_provider=provider.create_options(is_async=False)))
    def get_total(skus: list[str]) -> int:
        cause = OSError("offline")
        cause.code = "E42"  # type: ignore[attr-defined]
        raise ValueError("no price") from cause

    assert get_total([f"sku-{index}" for index in range(200)]) == 5
    assert "sku-150" not in provider.requests[0]
    sku, code, missing = read_tool_replies(provider)
    assert (sku, code) == ("sku-150", "E42")
    assert "The ValueError has no 'status', only ['message', 'cause']" in missing


def test_runs_tools_of_an_async_function_at_the_same_time_without_blocking_it() -> None:
    user = contextvars.ContextVar("user", default="nobody")
    both_run = threading.Barrier(2, timeout=10)
    async_tool_ran = asyncio.Event()
    users: list[str] = []

    @tool
    def wait_for_the_other_thread() -> None:
        """Waits."""
        both_run.wait()
        users.append(user.get())

    @tool
    async def run_in_the_event_loop() -> None:
        """Runs."""
        async_tool_ran.set()

    calls: ToolCalls = [
        {"name": name, "input": {}}
        for name in ("wait_for_the_other_thread", "run_in_the_event_loop", "wait_for_the_other_thread")
    ]
    provider = ScriptedProvider("claude", [calls, FIVE])

    @trypatch(
        ai_investigation=AiInvestigation(
            investigation_provider=provider.create_options(is_async=True),
            investigation_tools=[wait_for_the_other_thread, run_in_the_event_loop],
        )
    )
    async def get_price() -> int:
        raise ValueError

    async def call_as_ana() -> int:
        user.set("ana")
        return await get_price()

    assert asyncio.run(call_as_ana()) == 5
    assert users == ["ana", "ana"]
    assert async_tool_ran.is_set()


def test_a_fatal_error_keeps_what_caused_it() -> None:
    @tool
    def fetch_again() -> int:
        """Fetches the price again."""
        try:
            raise KeyError("PRICE_URL")
        except KeyError as error:
            raise TrypatchFatalError("not configured") from error

    with pytest.raises(TrypatchFatalError, match="not configured") as raised:
        recover_price(
            write_answer({"type": "resultTool", "toolName": "fetch_again", "input": {}}), result_tools=[fetch_again]
        )
    assert isinstance(raised.value.__cause__, KeyError)


def test_bound_methods_can_be_tools_and_tools_can_be_called() -> None:
    class Prices:
        def find(self, sku: str) -> str:
            """Finds a price."""
            return f"price of {sku}"

    find: Tool[..., str] = tool(Prices().find)
    assert find("abc") == "price of abc"
    _, provider = recover_price([{"name": "find", "input": {"sku": "pen"}}], FIVE, investigation_tools=[find])
    assert read_tool_replies(provider) == ["price of pen"]


def test_rejects_functions_the_ai_cant_call() -> None:
    class PriceList:
        def find(self, sku: str) -> None:
            """Finds."""

    def without_docstring() -> None: ...

    def with_any_arguments(*skus: str) -> None:
        """Finds."""

    def with_type_for_type_checkers(price: "Decimal") -> None:
        """Finds."""

    def with_unknown_type(lock: threading.Event) -> None:
        """Finds."""

    functions: list[tuple[Callable[..., Any], str]] = [
        (without_docstring, "needs a docstring or a description"),
        (with_any_arguments, "the AI gives each value by name"),
        (with_type_for_type_checkers, "'Decimal' is not defined"),
        (with_unknown_type, "can't be described to the AI"),
        (print, "not a builtin_function_or_method"),
        (PriceList.find, r"PriceList.find has no object to run on, so pass the method of one"),
    ]
    for function, message in functions:
        with pytest.raises(TrypatchConfigError, match=message):
            tool(function)


def test_a_sync_function_cant_have_an_async_tool() -> None:
    @tool
    async def find() -> None:
        """Finds."""

    for option in ("investigation_tools", "result_tools"):
        with pytest.raises(TrypatchConfigError, match="is a sync function, so tool find can't be async"):
            recover_price(**{option: [find]})


def test_rejects_two_tools_with_one_name() -> None:
    @tool
    def find() -> None:
        """Finds."""

    with pytest.raises(TrypatchConfigError, match="More than one investigation tool is named find"):
        recover_price(investigation_tools=[find, find])
