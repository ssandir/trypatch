from quick_start import Quote
from shared import pricing_client

# region custom-investigation
import httpx2

from trypatch import CustomInvestigation, FailedCall, trypatch


class QuoteUnavailableError(Exception):
    pass


def read_cached_quote(failed_call: FailedCall) -> Quote:
    product_id = failed_call.arguments["product_id"]
    response = httpx2.get(f"https://pricing-cache.example.com/{product_id}")
    if response.is_error:
        raise QuoteUnavailableError(f"No cached quote for {product_id}")
    return Quote.model_validate_json(response.text)


@trypatch(
    custom_investigation=CustomInvestigation(
        investigate=read_cached_quote,
        custom_errors=[QuoteUnavailableError],
    ),
)
def get_quote(product_id: str) -> Quote:
    return pricing_client.fetch_quote(product_id)


# endregion custom-investigation
