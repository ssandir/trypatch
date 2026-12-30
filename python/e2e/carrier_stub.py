"""A fake shipping carrier API, plus the request log an application would have in production.

Remote routes (Canary Islands) come back with `eta_days: null` and an `eta_range` instead. `throttle` makes quote requests
answer 503 with a `Retry-After` header until that time has passed, like an overloaded service."""

import json
import math
import re
import threading
import time
from collections.abc import Generator
from contextlib import contextmanager
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlsplit

# Timers can fire slightly early.
TIMER_MARGIN_SECONDS = 0.05


class CarrierStub:
    def __init__(self, api_key: str, access_token: str) -> None:
        self._api_key = api_key
        self._access_token = access_token
        self._throttled_until_monotonic_seconds = 0.0
        self.base_url = ""
        self.served_quotes: list[dict[str, Any]] = []
        self.request_log: list[dict[str, object]] = []
        """Every request with its answer, the oldest first."""

    def throttle(self, seconds: float) -> None:
        self._throttled_until_monotonic_seconds = time.monotonic() + seconds

    def answer(self, method: str, target: str, authorization: str | None, body: bytes) -> tuple[int, dict[str, Any]]:
        url = urlsplit(target)
        if parse_qs(url.query).get("api_key") != [self._api_key]:
            return 401, {"error": "invalid_api_key"}
        if authorization != f"Bearer {self._access_token}":
            return 401, {"error": "invalid_access_token"}
        if (method, url.path) != ("POST", "/v2/quotes"):
            return 404, {"error": "not_found"}
        if self.read_throttled_seconds() > 0:
            return 503, {"error": "service_unavailable", "message": "Quote service is temporarily overloaded"}
        quote = _create_quote(json.loads(body), sequence=len(self.served_quotes))
        self.served_quotes.append(quote)
        return 200, quote

    def read_throttled_seconds(self) -> float:
        seconds = self._throttled_until_monotonic_seconds - time.monotonic()
        return seconds if seconds > TIMER_MARGIN_SECONDS else 0


def _create_quote(order: dict[str, Any], *, sequence: int) -> dict[str, Any]:
    weight = sum(parcel["weight_grams"] for parcel in order["parcels"])
    destination = order["destination"]
    quote: dict[str, Any] = {
        "quote_id": f"q_{0x81F00 + sequence:x}",
        "carrier": "dhl",
        "service": "standard",
        "price_cents": 499 + math.ceil(weight / 500) * 120,
        "currency": "EUR",
    }
    # Las Palmas (35xxx) and Santa Cruz de Tenerife (38xxx)
    if destination["country"] == "ES" and re.match("3[58]", destination["postal_code"]):
        quote["price_cents"] += 1850
        return {**quote, "eta_days": None, "eta_range": {"min": 4, "max": 9}}
    return {**quote, "eta_days": 2 if destination["country"] == "DE" else 3}


@contextmanager
def run_carrier_stub(api_key: str, access_token: str) -> Generator[CarrierStub]:
    stub = CarrierStub(api_key, access_token)

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            started_at, started = datetime.now(UTC), time.monotonic()
            request_body = self.rfile.read(int(self.headers["content-length"]))
            # Read first, so that the header never says 0 seconds for a 503.
            retry_after = math.ceil(stub.read_throttled_seconds()) or 1
            status, answer = stub.answer("POST", self.path, self.headers["authorization"], request_body)
            stub.request_log.append(
                {
                    "at": started_at.isoformat(),
                    "method": "POST",
                    "url": f"{stub.base_url}{self.path}",
                    "status": status,
                    "duration_ms": round((time.monotonic() - started) * 1000),
                    "response_body": answer,
                }
            )
            body = json.dumps(answer).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            if status == 503:
                self.send_header("retry-after", str(retry_after))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None: ...

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    stub.base_url = f"http://127.0.0.1:{server.server_port}"
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    try:
        yield stub
    finally:
        server.shutdown()
        server.server_close()
        thread.join()
