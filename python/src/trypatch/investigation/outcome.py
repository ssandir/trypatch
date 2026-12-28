import json
from dataclasses import dataclass
from typing import Any

import pydantic

from ..errors import (
    TrypatchCannotDetermineError,
    TrypatchFatalError,
    TrypatchNoApplicableOutcomeError,
    TrypatchUncertainResultError,
)
from ..options.ai_investigation import AiInvestigation
from ..options.custom_errors import CustomErrorFactory
from .runtimes import Runtime
from .tool_runner import run_tool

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
    propagates: bool = False
    """Whether the caller gets `error` instead of the original one."""


class OutcomeApplier:
    def __init__(
        self,
        options: AiInvestigation,
        runtime: Runtime,
        result_type: pydantic.TypeAdapter[Any] | None,
        custom_errors: list[CustomErrorFactory],
    ) -> None:
        self._runtime = runtime
        self._result_type = result_type
        self._result_tools = {tool.name: tool for tool in options.result_tools}
        self._custom_errors = {custom_error.name: custom_error for custom_error in custom_errors}
        propagating_classes = [definition.error_class for definition in options.custom_errors if definition.propagate]
        self._propagating_classes: tuple[type[Exception], ...] = (TrypatchFatalError, *propagating_classes)

    async def apply(self, outcome: dict[str, Any]) -> AppliedOutcome:
        explanation = outcome["explanation"]
        try:
            return AppliedOutcome(explanation=explanation, value=await self._get_value_or_raise(outcome))
        except Exception as error:  # noqa: BLE001 - a result tool can raise anything.
            propagates = isinstance(error, self._propagating_classes)
            return AppliedOutcome(explanation=explanation, error=error, propagates=propagates)

    async def _get_value_or_raise(self, outcome: dict[str, Any]) -> object:
        match outcome["type"]:
            case "result":
                return self._parse_result(outcome["result"])
            case "resultTool":
                result_tool = self._result_tools[outcome["toolName"]]
                return await run_tool(self._runtime, result_tool, outcome["input"])
            case "error":
                raise self._custom_errors[outcome["error"]].create(outcome["errorSchema"])
            case fallback:
                raise FALLBACK_ERRORS[fallback](outcome["reason"])

    def _parse_result(self, result: object) -> object:
        if self._result_type is None:
            raise RuntimeError("The core returned a result for a function that returns nothing")
        # As JSON, because Pydantic then also reads types JSON doesn't have, such as a date or a tuple.
        return self._result_type.validate_json(json.dumps(result))
