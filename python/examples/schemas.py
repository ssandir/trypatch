from shared import pricing_client

# region result-schema
import os
from typing import Annotated, Any

from pydantic import Field

from trypatch import AiInvestigation, OpenAi, trypatch


@trypatch(
    ai_investigation=AiInvestigation(
        investigation_provider=OpenAi(api_key=os.environ["OPENAI_API_KEY"]),
        result_schema=Annotated[int, Field(ge=0, description="Price in cents")],
    ),
)
def get_price(product_id: str) -> Any:
    return pricing_client.fetch_quote(product_id).price


# endregion result-schema
