from quick_start import Quote
from shared import count, pricing_client, report_error

# region monitoring
import os

from trypatch import AiInvestigation, FailedCall, OpenAi, ResolvedOutcome, trypatch


def report_failure(failed_call: FailedCall) -> None:
    report_error(failed_call.error, function=failed_call.function_name)


def report_outcome(failed_call: FailedCall, outcome: ResolvedOutcome) -> None:
    if outcome.error is None:
        count("pricing.quote_recovered")
    else:
        report_error(outcome.error, function=failed_call.function_name, explanation=outcome.explanation)


@trypatch(
    on_investigation_start=report_failure,
    ai_investigation=AiInvestigation(
        investigation_provider=OpenAi(api_key=os.environ["OPENAI_API_KEY"]),
        on_ai_investigation_end=report_outcome,
    ),
)
def get_quote(product_id: str) -> Quote:
    return pricing_client.fetch_quote(product_id)


# endregion monitoring
