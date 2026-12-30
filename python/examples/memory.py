from quick_start import Quote
from shared import pricing_client, redis

# region memory
import os

from trypatch import AiInvestigation, InvestigationMemory, OpenAi, trypatch

openai = OpenAi(api_key=os.environ["OPENAI_API_KEY"])


@trypatch(
    ai_investigation=AiInvestigation(
        investigation_provider=openai,
        memory=InvestigationMemory(confirmations_required=2),
    ),
)
def get_quote(product_id: str) -> Quote:
    return pricing_client.fetch_quote(product_id)


# endregion memory


# region memory-store
@trypatch(
    ai_investigation=AiInvestigation(
        investigation_provider=openai,
        # `redis` is a Redis client
        memory=InvestigationMemory(store=redis, namespace="pricing.get_wholesale_quote"),
    ),
)
def get_wholesale_quote(product_id: str) -> Quote:
    return pricing_client.fetch_quote(f"wholesale-{product_id}")


# endregion memory-store
