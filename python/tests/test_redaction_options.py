from typing import Literal

import pytest
from scripted_provider import ScriptedProvider, write_answer

from trypatch import AiInvestigation, RedactConfig, RedactPattern, trypatch


@pytest.mark.parametrize(
    ("redact_config", "sent", "hidden"),
    [
        (RedactConfig(), ["order-17"], ["joe@example.com"]),
        (False, ["order-17", "joe@example.com"], []),
        (
            RedactConfig(patterns=[RedactPattern(id="order_id", pattern="order-[0-9]+")], allow=["joe@example.com"]),
            ["joe@example.com", "[FR_ORDER_ID_"],
            ["order-17"],
        ),
    ],
    ids=["by default", "turned off", "with own rules"],
)
def test_hides_what_the_options_say(
    redact_config: RedactConfig | Literal[False], sent: list[str], hidden: list[str]
) -> None:
    provider = ScriptedProvider("claude", [write_answer({"type": "result", "result": 5})])

    @trypatch(
        ai_investigation=AiInvestigation(
            investigation_provider=provider.create_options(is_async=False), redact_config=redact_config
        )
    )
    def get_price(order: str, email: str) -> int:
        raise ValueError

    assert get_price("order-17", "joe@example.com") == 5
    assert all(text in provider.requests[0] for text in sent)
    assert all(text not in provider.requests[0] for text in hidden)
