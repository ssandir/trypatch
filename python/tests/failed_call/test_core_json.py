import datetime
import json

from trypatch._core import DecoratedFunction
from trypatch.failed_call.call import FailedCall
from trypatch.failed_call.core_json import convert_to_core_json


def test_the_core_shows_the_call_to_the_model() -> None:
    failed_call = FailedCall(
        error=ValueError("no price for \ud83d"),  # Half an emoji, which isn't valid Unicode.
        function_name="Prices.get",
        arguments={"sku": "abc"},
        started_at=datetime.datetime(2026, 12, 28, 10, tzinfo=datetime.UTC),
        duration_ms=12,
    )
    core_json = convert_to_core_json(
        failed_call,
        function_kind="Python async function",
        source_code="async def get(self, sku): ...",
        has_memory=False,
        user_prompt=None,
    )
    function = DecoratedFunction(json.dumps({"investigationProvider": {"provider": "claude", "apiKey": "key"}}))
    investigation = function.start_investigation(core_json)
    investigation.next_step()
    request = json.loads(investigation.next_step("null"))
    assert json.loads(request["body"])["messages"][0]["content"][0]["text"] == (
        "Python async function: Prices.get\n"
        "Call started at 2026-12-28T10:00:00.000Z and failed after 12 ms\n"
        "Source code:\nasync def get(self, sku): ...\n"
        "Arguments: {'sku': 'abc'}\n"
        "Error:\nValueError: no price for \ufffd\n"
        "Your outcome replaces this failed call to Prices.get."
    )
