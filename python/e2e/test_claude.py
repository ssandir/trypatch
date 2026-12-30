"""Real Claude call with the built package. A carrier API starts to answer `eta_days: null` (plus a new `eta_range`) for
remote destinations, while the client's parser takes the field for an integer. trypatch should investigate and return a
valid quote.

The decorated method is a sync one. `test_claude_memory.py` has an async one."""

import dataclasses
import logging
import os
import secrets
from typing import Literal

import httpx2
import pytest
from carrier_stub import run_carrier_stub
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from recorder import ProviderRecorder, print_section, write_report

from trypatch import (
    AiInvestigation,
    Claude,
    FailedCall,
    InvestigationBehavior,
    RedactConfig,
    ResolvedOutcome,
    tool,
    trypatch,
)

# Random for each run, so finding one in a request can only be a leak. Only the API key is listed in `RedactConfig.terms`.
# The default detectors have to find the access token and the email.
CARRIER_API_KEY = f"ck_live_{secrets.token_hex(12)}"
CARRIER_ACCESS_TOKEN = f"ct_{secrets.token_hex(16)}"
CUSTOMER_EMAIL = f"maria.santana+{secrets.token_hex(3)}@example.com"

provider_recorder = ProviderRecorder()
failed_calls: list[FailedCall] = []
outcomes: list[ResolvedOutcome] = []
tool_calls: list[dict[str, object]] = []
request_log: list[dict[str, object]] = []
"""Filled by the carrier stub, and read by the investigation tool."""


# ---- "Application code" ----


@dataclasses.dataclass
class Address:
    line1: str
    city: str
    postal_code: str
    country: str


@dataclasses.dataclass
class Customer:
    name: str
    email: str


@dataclasses.dataclass
class Parcel:
    weight_grams: int


@dataclasses.dataclass
class Order:
    order_id: str
    customer: Customer
    destination: Address
    parcels: list[Parcel]


class Quote(BaseModel):
    model_config = ConfigDict(strict=True)

    quote_id: str
    carrier: str
    service: Literal["standard", "express"]
    price_cents: int
    currency: Literal["EUR"]
    # Without this rule a range has no single correct value, and the model rightly refuses to guess.
    eta_days: int = Field(description="Maximum days until delivery.")


class CarrierError(Exception):
    """Like an HTTP client's error, it has the request it made, with the authorization header."""

    def __init__(self, message: str, request: dict[str, object]) -> None:
        super().__init__(message)
        self.request = request


@tool
def get_recent_carrier_calls(limit: int) -> list[dict[str, object]]:
    """Returns the most recent HTTP calls to the shipping carrier API from the request log, newest last, including response
    bodies."""
    calls = request_log[-limit:]
    tool_calls.append({"limit": limit, "returned": calls})
    return calls


class ShippingQuoteClient:
    def __init__(self, base_url: str, api_key: str, access_token: str) -> None:
        self._base_url = base_url
        self._api_key = api_key
        self._access_token = access_token

    @trypatch(
        on_investigation_start=failed_calls.append,
        timeout_ms=120_000,
        ai_investigation=AiInvestigation(
            investigation_provider=Claude(
                api_key=os.environ["ANTHROPIC_API_KEY"], http_client=provider_recorder.create_client()
            ),
            investigation_tools=[get_recent_carrier_calls],
            redact_config=RedactConfig(terms=[CARRIER_API_KEY]),
            investigation_behavior=InvestigationBehavior(allow_uncertain_result=False),
            on_ai_investigation_end=lambda _failed_call, outcome: outcomes.append(outcome),
        ),
    )
    def get_quote(self, order: Order) -> Quote:
        url = f"{self._base_url}/v2/quotes?api_key={self._api_key}"
        headers = {"authorization": f"Bearer {self._access_token}"}
        body = dataclasses.asdict(order)
        request: dict[str, object] = {"method": "POST", "url": url, "headers": headers, "body": body}
        response = httpx2.post(url, headers=headers, json=body)
        if response.is_error:
            raise CarrierError(f"Carrier quote request failed with {response.status_code}", request)
        try:
            return Quote.model_validate_json(response.text)
        except ValidationError as error:
            raise CarrierError("Carrier quote response did not match the expected schema", request) from error


# ---- Test ----


def create_order(order_id: str, destination: Address, weight_grams: int) -> Order:
    return Order(order_id, Customer("Maria Santana", CUSTOMER_EMAIL), destination, [Parcel(weight_grams)])


def test_it_recovers_a_quote_when_the_carrier_answers_without_eta_days(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG, logger="trypatch")
    with run_carrier_stub(CARRIER_API_KEY, CARRIER_ACCESS_TOKEN) as stub:
        stub.request_log = request_log
        client = ShippingQuoteClient(stub.base_url, CARRIER_API_KEY, CARRIER_ACCESS_TOKEN)

        # Normal traffic first, so the request log has something to compare with.
        client.get_quote(create_order("ord_1001", Address("Torstraße 1", "Berlin", "10119", "DE"), 1200))
        client.get_quote(create_order("ord_1002", Address("12 Rue de la République", "Lyon", "69002", "FR"), 800))
        assert provider_recorder.exchanges == []

        quote, raised = None, None
        remote_address = Address("Calle Triana 40", "Las Palmas de Gran Canaria", "35002", "ES")
        try:
            quote = client.get_quote(create_order("ord_1003", remote_address, 2300))
        except Exception as error:  # noqa: BLE001 - the report has to include it before the test fails.
            raised = error

    served = stub.served_quotes[-1]
    requests = provider_recorder.read_request_texts()
    soft = {"eta_days_is_range_max": quote is not None and quote.eta_days == served["eta_range"]["max"]}
    report_file = write_report(
        "claude",
        {
            "scenario": "carrier answers eta_days: null and eta_range for a remote route",
            "model": provider_recorder.read_model(),
            "outcome": {"quote": quote, "raised": raised},
            "investigation_ends": outcomes,
            "served_remote": served,
            "captured_failed_call": failed_calls[-1] if failed_calls else None,
            "tool_calls": tool_calls,
            "exchanges": provider_recorder.exchanges,
            "logs": [f"{record.levelname} {record.getMessage()}" for record in caplog.records],
            "soft": soft,
        },
    )
    print_section("Report", report_file)
    print_section("System prompt", provider_recorder.read_first_system_prompt())
    print_section("First user message", provider_recorder.read_first_user_message())
    print_section("Returned", quote or repr(raised))
    print_section("Explanation", outcomes[0].explanation if outcomes else "(none)")
    print_section("Soft checks", soft)

    assert raised is None
    assert quote is not None
    assert quote.model_dump(exclude={"eta_days"}) == {
        "quote_id": served["quote_id"],
        "carrier": "dhl",
        "service": "standard",
        "price_cents": served["price_cents"],
        "currency": "EUR",
    }
    assert served["eta_range"]["min"] <= quote.eta_days <= served["eta_range"]["max"]

    [outcome] = outcomes
    assert (outcome.error, outcome.result) == (None, quote)
    assert outcome.explanation.strip()

    # The answer with `eta_range` is only in the log.
    assert tool_calls

    assert all("/v1/messages" in exchange["url"] for exchange in provider_recorder.exchanges)
    assert "ShippingQuoteClient.get_quote" in requests[0]
    assert "CarrierError" in requests[0]
    # Pydantic's error is the cause of the `CarrierError`.
    assert "ValidationError" in requests[0]
    assert "eta_days" in requests[0]
    # The authorization header is in the error's attributes. It has to arrive, but as a placeholder.
    assert "[FR_BEARER_TOKEN_" in requests[0]
    for secret in (CARRIER_API_KEY, CARRIER_ACCESS_TOKEN, CUSTOMER_EMAIL):
        assert all(secret not in request for request in requests)
    # Only what goes to the provider is redacted.
    assert failed_calls[-1].arguments["order"].customer.email == CUSTOMER_EMAIL

    assert [record for record in caplog.records if record.levelno >= logging.ERROR] == []
