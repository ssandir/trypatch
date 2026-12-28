import json
from dataclasses import dataclass
from typing import Any

import pydantic

from ..errors import TrypatchCannotDetermineError, TrypatchNoApplicableOutcomeError, TrypatchUncertainResultError

FALLBACK_ERRORS: dict[str, type[Exception]] = {
    "cannotDetermine": TrypatchCannotDetermineError,
    "uncertain": TrypatchUncertainResultError,
    "noApplicableOutcome": TrypatchNoApplicableOutcomeError,
}


@dataclass(frozen=True, kw_only=True)
class AppliedOutcome:
    explanation: str
    value: object = None
    error: Exception | None = None
    """Set when the outcome is an error, or when applying it failed."""


class OutcomeApplier:
    def __init__(self, result_type: pydantic.TypeAdapter[object] | None) -> None:
        self._result_type = result_type

    def apply(self, outcome: dict[str, Any]) -> AppliedOutcome:
        explanation = outcome["explanation"]
        if outcome["type"] in FALLBACK_ERRORS:
            return AppliedOutcome(explanation=explanation, error=FALLBACK_ERRORS[outcome["type"]](outcome["reason"]))
        try:
            return AppliedOutcome(explanation=explanation, value=self._parse_result(outcome["result"]))
        except pydantic.ValidationError as error:
            return AppliedOutcome(explanation=explanation, error=error)

    def _parse_result(self, result: object) -> object:
        if self._result_type is None:
            raise RuntimeError("The core returned a result for a function that returns nothing")
        # As JSON, because Pydantic then also reads types JSON doesn't have, such as a date or a tuple.
        return self._result_type.validate_json(json.dumps(result))
