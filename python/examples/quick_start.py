# region quick-start
import os

import httpx2
from pydantic import BaseModel, Field

from trypatch import AiInvestigation, OpenAi, trypatch


class Quote(BaseModel):
    price: int = Field(description="Price in the smallest currency unit, e.g. cents")
    currency: str = Field(description="ISO 4217 currency code")


@trypatch(
    ai_investigation=AiInvestigation(
        investigation_provider=OpenAi(api_key=os.environ["OPENAI_API_KEY"]),
    ),
)
def get_quote(product_id: str) -> Quote:
    response = httpx2.get(f"https://pricing.example.com/products/{product_id}/quote")
    response.raise_for_status()
    # Raises if the API changes its response shape
    return Quote.model_validate_json(response.text)


# endregion quick-start
