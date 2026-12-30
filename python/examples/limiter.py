from quick_start import Quote
from shared import Report, build_report, pricing_client, shared_quota

# region limiter
import os

from trypatch import AiInvestigation, InvestigationLimiter, OpenAi, trypatch

openai = OpenAi(api_key=os.environ["OPENAI_API_KEY"])
pricing_limiter = InvestigationLimiter(max_concurrent=2, max_per_minute=20, wait_for_free_slot=False)


@trypatch(ai_investigation=AiInvestigation(investigation_provider=openai, limiter=pricing_limiter))
def get_quote(product_id: str) -> Quote:
    return pricing_client.fetch_quote(product_id)


# Shares its limits with get_quote
@trypatch(ai_investigation=AiInvestigation(investigation_provider=openai, limiter=pricing_limiter))
def get_wholesale_quote(product_id: str) -> Quote:
    return pricing_client.fetch_quote(f"wholesale-{product_id}")


# endregion limiter


# region own-limiter
from trypatch import TrypatchLimitedError


class SharedLimiter:
    async def __aenter__(self) -> None:
        if not await shared_quota.try_take("investigations"):
            raise TrypatchLimitedError("The quota of all servers is used up")

    async def __aexit__(self, *_error: object) -> None:
        pass


@trypatch(ai_investigation=AiInvestigation(investigation_provider=openai, limiter=SharedLimiter()))
async def create_report(report_id: str) -> Report:
    return await build_report(report_id)


# endregion own-limiter
