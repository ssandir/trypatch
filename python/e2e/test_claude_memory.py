"""Real Claude calls with the built package. The carrier is overloaded for a moment and answers 503 with a `Retry-After`
header, once for each of three orders. A retry before that time gets 503 again, so the first investigation has to wait
with `trypatch_builtin_wait` before it picks the retry tool. With two confirmations, memory gets the wait and the retry
from the first failure, the second one confirms them, and the third is recovered without a request to Claude. The third
`Retry-After` is longer, so remembering how long the first wait was isn't enough.

The decorated method is an async one. `test_claude.py` has a sync one."""

import asyncio
import dataclasses
import logging
import os
import secrets
import time
from datetime import UTC, datetime
from typing import Any, Literal

import httpx2
import pytest
from carrier_stub import CarrierStub, run_carrier_stub
from pydantic import BaseModel, ConfigDict
from recorder import ProviderRecorder, print_section, write_report

from trypatch import (
    AiInvestigation,
    Claude,
    InvestigationBehavior,
    InvestigationMemory,
    RedactConfig,
    ResolvedOutcome,
    tool,
    trypatch,
)

WAIT_TOOL_NAME = "trypatch_builtin_wait"

CARRIER_API_KEY = f"ck_live_{secrets.token_hex(12)}"
CARRIER_ACCESS_TOKEN = f"ct_{secrets.token_hex(16)}"

provider_recorder = ProviderRecorder()
outcomes: list[ResolvedOutcome] = []
retry_calls: list[dict[str, object]] = []


# ---- "Application code" ----


@dataclasses.dataclass
class Address:
    line1: str
    city: str
    postal_code: str
    country: str


@dataclasses.dataclass
class Parcel:
    weight_grams: int


@dataclasses.dataclass
class Order:
    order_id: str
    customer_name: str
    destination: Address
    parcels: list[Parcel]


class Quote(BaseModel):
    model_config = ConfigDict(strict=True)

    quote_id: str
    carrier: str
    service: Literal["standard", "express"]
    price_cents: int
    currency: Literal["EUR"]
    eta_days: int


@dataclasses.dataclass
class CarrierRequest:
    url: str
    headers: dict[str, str]
    body: dict[str, object]


@dataclasses.dataclass
class CarrierResponse:
    status: int
    headers: dict[str, str]
    body: object


class CarrierError(Exception):
    """Like an HTTP client's error, it has the request it made and the response it got."""

    def __init__(self, message: str, request: CarrierRequest, response: CarrierResponse) -> None:
        super().__init__(message)
        self.request = request
        self.response = response


async def send_quote_request(request: CarrierRequest) -> Quote:
    async with httpx2.AsyncClient() as http_client:
        response = await http_client.post(request.url, headers=request.headers, json=request.body)
    if response.is_error:
        raise CarrierError(
            f"Carrier quote request failed with {response.status_code}",
            request,
            CarrierResponse(response.status_code, dict(response.headers), response.json()),
        )
    return Quote.model_validate_json(response.text)


failed_requests: dict[str, CarrierRequest] = {}


@tool
async def retry_quote_request(order_id: str) -> Quote:
    """Sends the failed carrier quote request for an order again and returns the quote it gets. Fails if the carrier still
    rejects it."""
    retry_calls.append({"order_id": order_id, "at": datetime.now(UTC)})
    if order_id not in failed_requests:
        raise LookupError(f"No failed quote request recorded for order {order_id}")
    return await send_quote_request(failed_requests[order_id])


class ShippingQuoteClient:
    def __init__(self, base_url: str, api_key: str, access_token: str) -> None:
        self._base_url = base_url
        self._api_key = api_key
        self._access_token = access_token

    @trypatch(
        timeout_ms=120_000,
        ai_investigation=AiInvestigation(
            investigation_provider=Claude(
                api_key=os.environ["ANTHROPIC_API_KEY"], http_client=provider_recorder.create_async_client()
            ),
            result_tools=[retry_quote_request],
            redact_config=RedactConfig(terms=[CARRIER_API_KEY]),
            # The only correct quote is one the carrier serves, so recovery has to go through the retry.
            investigation_behavior=InvestigationBehavior(allow_direct_result_creation=False),
            memory=InvestigationMemory(confirmations_required=2),
            on_ai_investigation_end=lambda _failed_call, outcome: outcomes.append(outcome),
        ),
    )
    async def get_quote(self, order: Order) -> Quote:
        request = CarrierRequest(
            url=f"{self._base_url}/v2/quotes?api_key={self._api_key}",
            headers={"authorization": f"Bearer {self._access_token}"},
            body=dataclasses.asdict(order),
        )
        try:
            return await send_quote_request(request)
        except CarrierError:
            failed_requests[order.order_id] = request
            raise


# ---- Test ----


@dataclasses.dataclass
class ThrottledCall:
    retry_after_seconds: int
    order: Order
    quote: Quote | None = None
    raised: Exception | None = None
    provider_requests: int = 0
    duration_ms: int = 0
    served_quotes: list[dict[str, Any]] = dataclasses.field(default_factory=list)


def create_throttled_calls() -> list[ThrottledCall]:
    """Short waits, because the test spends them. The third is longer than the first, and memory retries right after its
    wait, so it would be too early with the first call's seconds."""
    berlin = Address("Torstraße 1", "Berlin", "10119", "DE")
    hamburg = Address("Schanzenstraße 5", "Hamburg", "20357", "DE")
    munich = Address("Marienplatz 8", "München", "80331", "DE")
    return [
        ThrottledCall(5, Order("ord_2001", "Jonas Weber", berlin, [Parcel(1200)])),
        ThrottledCall(5, Order("ord_2002", "Lea Hoffmann", hamburg, [Parcel(800)])),
        ThrottledCall(8, Order("ord_2003", "Emil Schulz", munich, [Parcel(2600)])),
    ]


async def make_throttled_calls(stub: CarrierStub, calls: list[ThrottledCall]) -> None:
    client = ShippingQuoteClient(stub.base_url, CARRIER_API_KEY, CARRIER_ACCESS_TOKEN)
    for call in calls:
        stub.throttle(call.retry_after_seconds)
        requests_before, served_before = len(provider_recorder.exchanges), len(stub.served_quotes)
        started = time.monotonic()
        try:
            call.quote = await client.get_quote(call.order)
        except Exception as error:  # noqa: BLE001 - the report has to include it before the test fails.
            call.raised = error
        call.duration_ms = round((time.monotonic() - started) * 1000)
        call.provider_requests = len(provider_recorder.exchanges) - requests_before
        call.served_quotes = stub.served_quotes[served_before:]


def read_tool_uses(exchange: dict[str, Any]) -> list[dict[str, Any]]:
    answer = exchange["response_body"]
    content = answer.get("content", []) if isinstance(answer, dict) else []
    return [block for block in content if block["type"] == "tool_use"]


def test_it_waits_and_retries_then_confirms_that_and_reuses_it(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG, logger="trypatch")
    calls = create_throttled_calls()
    with run_carrier_stub(CARRIER_API_KEY, CARRIER_ACCESS_TOKEN) as stub:
        asyncio.run(make_throttled_calls(stub, calls))

    sources = [outcome.source for outcome in outcomes]
    requests = provider_recorder.read_request_texts()
    first_call_exchanges = provider_recorder.exchanges[: calls[0].provider_requests]
    tool_uses = [tool_use for exchange in first_call_exchanges for tool_use in read_tool_uses(exchange)]
    wait_calls = [tool_use for tool_use in tool_uses if tool_use["name"] == WAIT_TOOL_NAME]
    learning_answer = str(first_call_exchanges[-1]["response_body"]) if first_call_exchanges else ""
    soft = {
        "single_wait_in_investigation": len(wait_calls) == 1,
        "builder_calls_wait_tool": "toolCall" in learning_answer and WAIT_TOOL_NAME in learning_answer,
        "builder_reads_retry_after": "retry-after" in learning_answer,
        "one_retry_per_call": len(retry_calls) == len(calls),
    }
    seconds = ", ".join(str(call.retry_after_seconds) for call in calls)
    report_file = write_report(
        "claude-memory",
        {
            "scenario": f"carrier answers 503 with Retry-After ({seconds} seconds), with confirmations_required=2",
            "model": provider_recorder.read_model(),
            "results": calls,
            "sources": sources,
            "investigation_ends": outcomes,
            "wait_calls": wait_calls,
            "retry_calls": retry_calls,
            "request_log": stub.request_log,
            "exchanges": provider_recorder.exchanges,
            "logs": [f"{record.levelname} {record.getMessage()}" for record in caplog.records],
            "soft": soft,
        },
    )
    print_section("Report", report_file)
    print_section("Sources", sources)
    print_section("Provider requests per call", [call.provider_requests for call in calls])
    print_section("Durations (ms)", [call.duration_ms for call in calls])
    print_section("Returned", "\n".join(str(call.quote or repr(call.raised)) for call in calls))
    print_section("Soft checks", soft)

    # The stub answers 503 until `Retry-After` has passed, so a served quote means that the retry waited long enough.
    for call in calls:
        assert call.raised is None
        assert call.quote is not None
        assert [call.quote.model_dump()] == call.served_quotes

    assert sources == ["investigation", "memory_confirmation", "memory"]
    assert calls[0].provider_requests > 0
    assert calls[1].provider_requests > 0
    assert calls[2].provider_requests == 0
    assert wait_calls

    assert all("/v1/messages" in exchange["url"] for exchange in provider_recorder.exchanges)
    assert WAIT_TOOL_NAME in requests[0]
    assert "retry-after" in requests[0]
    assert "Memory expressions are CEL" in requests[0]
    assert any(
        "A remembered matcher accepted this call" in request for request in requests[calls[0].provider_requests :]
    )
    for secret in (CARRIER_API_KEY, CARRIER_ACCESS_TOKEN):
        assert all(secret not in request for request in requests)

    assert [record for record in caplog.records if record.levelno >= logging.ERROR] == []
