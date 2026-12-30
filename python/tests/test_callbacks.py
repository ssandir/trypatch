import asyncio
import logging
from collections.abc import Callable
from typing import Any

import pytest
from scripted_provider import ScriptedProvider, ToolCalls, write_answer

from trypatch import (
    AiInvestigation,
    CustomError,
    DeployContext,
    FailedCall,
    InvestigationBehavior,
    InvestigationMemory,
    ResolvedOutcome,
    TrypatchConfigError,
    TrypatchFatalError,
    trypatch,
)

FIVE = write_answer({"type": "result", "result": 5})


class OutOfStock(Exception): ...


class Prices:
    def __init__(self, decorate: Callable[[Any], Any]) -> None:
        self._get = decorate(Prices._raise)

    def get(self, sku: str, *, customer: str = "Ms Novak") -> int:
        price: int = self._get(self, sku, customer=customer)
        return price

    def _raise(self, sku: str, *, customer: str) -> int:
        raise ValueError("no price")


def create_prices(provider: ScriptedProvider, *, for_ai: dict[str, Any], **options: Any) -> Prices:
    ai_investigation = AiInvestigation(investigation_provider=provider.create_options(is_async=False), **for_ai)
    return Prices(trypatch(ai_investigation=ai_investigation, **options))


def test_callbacks_get_the_failed_call_and_the_outcome() -> None:
    started: list[FailedCall] = []
    ended: list[tuple[FailedCall, ResolvedOutcome]] = []
    deploy_context = DeployContext(repository="https://github.com/acme/api", commit="abc123")
    provider = ScriptedProvider("claude", [FIVE])
    prices = create_prices(
        provider,
        for_ai={"on_ai_investigation_end": lambda failed_call, outcome: ended.append((failed_call, outcome))},
        on_investigation_start=started.append,
        deploy_context=deploy_context,
    )
    assert prices.get("pen") == 5
    [failed_call] = started
    assert (failed_call.function_name, str(failed_call.error)) == ("Prices._raise", "no price")
    assert failed_call.arguments == {"sku": "pen", "customer": "Ms Novak"}
    assert failed_call.receiver is prices
    assert failed_call.deploy_context is deploy_context
    assert ended == [(failed_call, ResolvedOutcome(explanation="because", source="investigation", result=5))]
    assert "Repository: https://github.com/acme/api\\nDeployed commit: abc123" in provider.requests[0]


def test_sanitized_arguments_are_all_the_ai_and_memory_see() -> None:
    def remove_customer(arguments: dict[str, Any]) -> dict[str, Any]:
        del arguments["customer"]
        return arguments

    read_arguments: ToolCalls = [
        {"name": "trypatch_builtin_read_call_context", "input": {"root": "args", "path": []}},
        {
            "name": "trypatch_builtin_test_cel_expression",
            "input": {"kind": "matcher", "expression": "has(args.customer)"},
        },
    ]
    started: list[FailedCall] = []
    provider = ScriptedProvider("claude", [read_arguments, FIVE[:-1] + ', "memory": null}'])
    prices = create_prices(
        provider,
        for_ai={
            "investigation_behavior": InvestigationBehavior(sanitize_args=remove_customer),
            "memory": InvestigationMemory(),
        },
        on_investigation_start=started.append,
    )
    assert prices.get("pen") == 5
    assert all("Ms Novak" not in request for request in provider.requests)
    assert "{'sku': 'pen'}" in provider.requests[1]
    assert started[0].arguments["customer"] == "Ms Novak"


@pytest.mark.parametrize(
    "prompt",
    ["Fix the call for pen.", lambda failed_call: f"Fix the call for {failed_call.arguments['sku']}."],
    ids=["a text", "a function"],
)
def test_a_custom_prompt_replaces_the_default_one(prompt: Any) -> None:
    provider = ScriptedProvider("claude", [FIVE])
    prices = create_prices(provider, for_ai={"investigation_behavior": InvestigationBehavior(prompt=prompt)})
    prices.get("pen")
    assert "Fix the call for pen." in provider.requests[0]
    assert "Prices._raise" not in provider.requests[0]


def raise_error(error: Exception) -> Callable[..., None]:
    def callback(*_args: object) -> None:
        raise error

    return callback


def test_a_failing_callback_leaves_the_original_error(caplog: pytest.LogCaptureFixture) -> None:
    fail = raise_error(RuntimeError("reporting failed"))
    without_requests = ScriptedProvider("claude", [])
    with pytest.raises(ValueError, match="no price"):
        create_prices(without_requests, for_ai={}, on_investigation_start=fail).get("pen")
    with pytest.raises(ValueError, match="no price"):
        create_prices(ScriptedProvider("claude", [FIVE]), for_ai={"on_ai_investigation_end": fail}).get("pen")
    assert caplog.text.count("RuntimeError: reporting failed") == 2


def test_a_propagating_custom_error_of_the_last_callback_reaches_the_caller() -> None:
    for_ai: dict[str, Any] = {
        "custom_errors": [CustomError(error_class=OutOfStock, propagate=True)],
        "on_ai_investigation_end": raise_error(OutOfStock()),
    }
    with pytest.raises(OutOfStock):
        create_prices(ScriptedProvider("claude", [FIVE]), for_ai=for_ai).get("pen")


def test_a_fatal_error_in_a_callback_reaches_the_caller() -> None:
    fail = raise_error(TrypatchFatalError("not configured"))
    with pytest.raises(TrypatchFatalError, match="not configured"):
        create_prices(ScriptedProvider("claude", []), for_ai={}, on_investigation_start=fail).get("pen")


def test_an_async_function_can_have_async_callbacks() -> None:
    called: list[str] = []

    async def on_start(_failed_call: FailedCall) -> None:
        await asyncio.sleep(0)
        called.append("start")

    async def on_end(_failed_call: FailedCall, outcome: ResolvedOutcome) -> None:
        called.append(f"end with {outcome.result}")

    @trypatch(
        ai_investigation=AiInvestigation(
            investigation_provider=ScriptedProvider("claude", [FIVE]).create_options(is_async=True),
            on_ai_investigation_end=on_end,
        ),
        on_investigation_start=on_start,
    )
    async def get_price() -> int:
        raise ValueError

    assert asyncio.run(get_price()) == 5
    assert called == ["start", "end with 5"]
    for options in (
        {"on_investigation_start": on_start, "for_ai": {}},
        {"for_ai": {"on_ai_investigation_end": on_end}},
    ):
        with pytest.raises(TrypatchConfigError, match=r"is a sync function, so on_\w+ can't be async"):
            create_prices(ScriptedProvider("claude", []), **options)


@pytest.mark.parametrize(
    ("deploy_context", "message"),
    [
        ({"repository": "acme/api"}, "has to be a URL"),
        ({"repository": "http://[broken"}, "has to be a URL"),
        ({"repository": "https://joe:secret@github.com/acme/api"}, "can't contain credentials"),
        ({"commit": " "}, "is empty"),
    ],
    ids=["no URL", "broken URL", "credentials", "empty commit"],
)
def test_rejects_a_deploy_context_that_helps_nobody(deploy_context: dict[str, str], message: str) -> None:
    with pytest.raises(TrypatchConfigError, match=message):
        DeployContext(**deploy_context)


def test_logs_where_a_recovered_value_came_from(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.INFO, logger="trypatch")
    create_prices(ScriptedProvider("claude", [FIVE]), for_ai={}).get("pen")
    assert "Recovered a failed call of Prices._raise (source: investigation): because" in caplog.text
