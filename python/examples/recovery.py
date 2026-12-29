from quick_start import Quote
from shared import pricing_client

# region custom-errors
import os

from trypatch import AiInvestigation, CustomError, InvestigationBehavior, OpenAi, trypatch


class ProductDiscontinuedError(Exception):
    def __init__(self, product_id: str, replacement_id: str | None) -> None:
        super().__init__(f"{product_id} is discontinued")
        self.product_id = product_id
        self.replacement_id = replacement_id


@trypatch(
    ai_investigation=AiInvestigation(
        investigation_provider=OpenAi(api_key=os.environ["OPENAI_API_KEY"]),
        custom_errors=[
            CustomError(
                error_class=ProductDiscontinuedError,
                description="The pricing API says that the product is no longer sold",
                propagate=True,
            ),
        ],
    ),
)
def get_quote(product_id: str) -> Quote:
    return pricing_client.fetch_quote(product_id)


# endregion custom-errors

function_source_options = AiInvestigation(
    investigation_provider=OpenAi(api_key=os.environ["OPENAI_API_KEY"]),
    # region function-source
    investigation_behavior=InvestigationBehavior(allow_function_source=True),
    # endregion function-source
)
