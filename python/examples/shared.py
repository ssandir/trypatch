"""Stand-ins for the application the examples belong to."""

import os
from dataclasses import dataclass
from typing import Protocol

from quick_start import Quote


class PricingClient(Protocol):
    def fetch_quote(self, product_id: str) -> Quote: ...


class AsyncPricingClient(Protocol):
    async def fetch_quote(self, product_id: str) -> Quote: ...


class HttpPricingClient:
    def fetch_quote(self, product_id: str) -> Quote:
        raise ConnectionError(f"No quote for {product_id}")


class AsyncHttpPricingClient:
    async def fetch_quote(self, product_id: str) -> Quote:
        raise ConnectionError(f"No quote for {product_id}")


pricing_client: PricingClient = HttpPricingClient()
async_pricing_client: AsyncPricingClient = AsyncHttpPricingClient()


@dataclass
class Report:
    title: str
    lines: list[str]


async def build_report(report_id: str) -> Report:
    raise TimeoutError(f"Report {report_id} isn't ready")


class RedisClient:
    def get(self, key: str) -> bytes | None:
        raise ConnectionError(key)

    def set(self, key: str, value: str) -> bool:
        raise ConnectionError(key)


redis = RedisClient()


class SharedQuota:
    async def try_take(self, name: str) -> bool:
        raise ConnectionError(name)


shared_quota = SharedQuota()


def report_error(error: Exception, **details: str) -> None:
    """Such as `sentry_sdk.capture_exception`."""


def count(metric: str) -> None:
    """Such as a StatsD counter."""


def query_customer(customer_id: str) -> dict[str, str]:
    raise ConnectionError(customer_id)


def read_grafana_token() -> str:
    return os.environ["GRAFANA_TOKEN"]
