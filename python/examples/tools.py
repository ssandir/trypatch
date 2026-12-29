from quick_start import Quote
from shared import async_pricing_client

# region tools
import os
from typing import Annotated

import anyio
import httpx2
from pydantic import Field

from trypatch import AiInvestigation, Claude, tool, trypatch


# Investigation tool: lets the AI see what the API actually sent
@tool
async def fetch_raw_quote(product_id: str) -> str:
    """Fetches the raw response of the pricing API for a product."""
    async with httpx2.AsyncClient() as client:
        response = await client.get(f"https://pricing.example.com/products/{product_id}/quote")
        return f"{response.status_code}\n{response.text}"


# Result tool: what it returns becomes what get_quote returns
@tool(timeout_ms=30_000)
async def retry_with_backoff(
    product_id: str,
    delay_seconds: Annotated[float, Field(description="Doubles after each attempt")],
    max_attempts: Annotated[int, Field(ge=1, le=5)],
) -> Quote:
    """Fetches the quote again with growing delays. Use it for failures that pass, such as timeouts and 5xx."""
    for attempt in range(1, max_attempts):
        try:
            return await async_pricing_client.fetch_quote(product_id)
        except ConnectionError:
            await anyio.sleep(delay_seconds * 2 ** (attempt - 1))
    return await async_pricing_client.fetch_quote(product_id)


@trypatch(
    ai_investigation=AiInvestigation(
        investigation_provider=Claude(api_key=os.environ["ANTHROPIC_API_KEY"]),
        investigation_tools=[fetch_raw_quote],
        result_tools=[retry_with_backoff],
    ),
)
async def get_quote(product_id: str) -> Quote:
    return await async_pricing_client.fetch_quote(product_id)


# endregion tools
