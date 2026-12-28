import json
from typing import Any

from pydantic_core import to_json

from ..failed_call.call import FailedCall
from ..failed_call.call_context import read_call_context
from ..failed_call.value_text import format_value
from ..options.ai_investigation import AiInvestigation
from ..options.tools import Tool
from .runtimes import Runtime

# The largest whole number the core keeps exact.
MAX_CORE_INTEGER = 2**64 - 1
MIN_CORE_INTEGER = -(2**63)


class ToolRunner:
    """Runs the investigation tools the AI calls for one failed call."""

    def __init__(self, options: AiInvestigation, runtime: Runtime, failed_call: FailedCall) -> None:
        self._tools = {tool.name: tool for tool in options.investigation_tools}
        self._runtime = runtime
        self._failed_call = failed_call

    async def run_all(self, calls: list[dict[str, Any]]) -> list[dict[str, object]]:
        """One reply for each call, in the same order."""
        return await self._runtime.run_all([self._run(call["name"], call["input"]) for call in calls])

    async def _run(self, name: str, tool_input: Any) -> dict[str, object]:
        try:
            if name == "trypatch_builtin_read_call_context":
                return {"output": read_call_context(self._failed_call, tool_input["root"], tool_input["path"])}
            output = await run_tool(self._runtime, self._tools[name], tool_input)
            return {"output": convert_to_json_data(output)}
        except Exception as error:  # noqa: BLE001 - the AI reads it and can try something else.
            return {"error": f"{type(error).__name__}: {error}"}


async def run_tool(runtime: Runtime, tool: Tool[..., Any], tool_input: object) -> object:
    arguments = tool.parameters_type.validate_json(json.dumps(tool_input))
    return await runtime.call_tool(tool, arguments)


def convert_to_json_data(output: object) -> object:
    try:
        output_json = to_json(output, bytes_mode="base64", inf_nan_mode="strings", fallback=format_value)
    except ValueError:
        # Such as for objects that point back at each other.
        return format_value(output)
    return json.loads(output_json, parse_int=_parse_core_integer)


def _parse_core_integer(digits: str) -> int | str:
    return int(digits) if MIN_CORE_INTEGER <= int(digits) <= MAX_CORE_INTEGER else digits
