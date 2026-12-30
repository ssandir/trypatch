from shared import query_customer

# region redaction
import os

from pydantic import BaseModel

from trypatch import AiInvestigation, OpenAi, RedactConfig, RedactPattern, trypatch


class Customer(BaseModel):
    id: str
    name: str


@trypatch(
    ai_investigation=AiInvestigation(
        investigation_provider=OpenAi(api_key=os.environ["OPENAI_API_KEY"]),
        # Hidden on top of what the default detectors find
        redact_config=RedactConfig(
            terms=[os.environ["DB_PASSWORD"]],
            patterns=[RedactPattern(id="customer_id", pattern="cus_[a-z0-9]+")],
        ),
    ),
)
def get_customer(customer_id: str) -> Customer:
    # Even if the password appears in the error, it won't reach OpenAI
    return Customer.model_validate(query_customer(customer_id))


# endregion redaction
