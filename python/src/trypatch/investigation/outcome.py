from collections.abc import Sequence
from typing import Any

import pydantic

from ..errors import (
    TrypatchCannotDetermineError,
    TrypatchNoApplicableOutcomeError,
    TrypatchUncertainResultError,
)
from ..failed_call.error_text import summarize_error
from ..options.custom_errors import CustomErrorFactory
from ..options.described_types import parse_ai_value
from ..options.resolved_outcome import OutcomeSource, ResolvedOutcome
from ..options.tools import Tool
from .runtimes import Runtime
from .tool_runner import run_tool

FALLBACK_ERRORS: dict[str, type[Exception]] = {
    "cannotDetermine": TrypatchCannotDetermineError,
    "uncertain": TrypatchUncertainResultError,
    "noApplicableOutcome": TrypatchNoApplicableOutcomeError,
}


class OutcomeApplier:
    def __init__(
        self,
        result_type: pydantic.TypeAdapter[Any] | None,
        result_tools: Sequence[Tool[..., Any]],
        custom_error_factories: list[CustomErrorFactory],
        propagating_errors: tuple[type[Exception], ...],
    ) -> None:
        self._result_type = result_type
        self._result_tools = {tool.name: tool for tool in result_tools}
        self._custom_error_factories = {factory.name: factory for factory in custom_error_factories}
        self._propagating_errors = propagating_errors

    def find_problem(self, outcome: dict[str, Any]) -> str | None:
        """Checks what the outcome contains, but doesn't run its result tool."""
        try:
            match outcome["type"]:
                case "result":
                    self._parse_result(outcome["result"])
                case "resultTool":
                    self._result_tools[outcome["toolName"]].parse(outcome["input"])
                case "error":
                    self._custom_error_factories[outcome["error"]].parse(outcome["errorSchema"])
        except Exception as error:  # noqa: BLE001 - the consumer's types can have their own validators.
            return summarize_error(error)
        return None

    async def apply(self, outcome: dict[str, Any], source: OutcomeSource, runtime: Runtime) -> ResolvedOutcome:
        explanation = outcome["explanation"]
        try:
            result = await self._get_result_or_raise(outcome, runtime)
            return ResolvedOutcome(explanation=explanation, source=source, result=result)
        except Exception as error:  # noqa: BLE001 - a result tool can raise anything.
            propagates = isinstance(error, self._propagating_errors)
            return ResolvedOutcome(explanation=explanation, source=source, error=error, propagates=propagates)

    async def _get_result_or_raise(self, outcome: dict[str, Any], runtime: Runtime) -> object:
        match outcome["type"]:
            case "result":
                return self._parse_result(outcome["result"])
            case "resultTool":
                result_tool = self._result_tools[outcome["toolName"]]
                return await run_tool(runtime, result_tool, outcome["input"])
            case "error":
                raise self._custom_error_factories[outcome["error"]].create(outcome["errorSchema"])
            case fallback:
                raise FALLBACK_ERRORS[fallback](outcome["reason"])

    def _parse_result(self, result: object) -> object:
        if self._result_type is None:
            raise RuntimeError("The core returned a result for a function that returns nothing")
        return parse_ai_value(result, self._result_type)
