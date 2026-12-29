import json
from typing import Any

from pydantic_core import to_json

from ..failed_call.call import FailedCall
from ..failed_call.call_context import read_call_context
from ..failed_call.error_text import summarize_error
from ..failed_call.expression_data import keep_integer_exact
from ..failed_call.value_text import format_value
from ..options.ai_investigation import AiInvestigation
from ..options.mcp_servers import McpServer
from ..options.tools import Tool
from .mcp_connections import McpConnections, log_unavailable_server
from .runtimes import Runtime


class ToolRunner:
    """Runs the investigation tools the AI calls for one failed call."""

    def __init__(
        self,
        options: AiInvestigation,
        runtime: Runtime,
        failed_call: FailedCall,
        mcp_connections: McpConnections | None,
    ) -> None:
        self._mcp_servers = options.mcp_servers
        self._mcp_connections = mcp_connections
        self._tools = {tool.name: tool for tool in options.investigation_tools}
        self._runtime = runtime
        self._failed_call = failed_call

    async def run_all(self, calls: list[dict[str, Any]]) -> list[dict[str, object]]:
        """One reply for each call, in the same order."""
        return await self._runtime.run_all(
            self._run(call.get("mcpServer"), call["name"], call["input"]) for call in calls
        )

    async def connect_mcp_servers(self) -> dict[str, list[dict[str, object]]]:
        """The tools of each server, without the servers that can't be reached."""
        if self._mcp_connections is None:
            return {}
        clients = await self._runtime.run_all(self._create_mcp_client(server) for server in self._mcp_servers)
        clients_by_server = {
            server.name: client for server, client in zip(self._mcp_servers, clients, strict=True) if client is not None
        }
        return await self._runtime.call_in_event_loop(self._mcp_connections.connect, clients_by_server)

    async def _create_mcp_client(self, server: McpServer) -> Any:
        try:
            return await self._runtime.call(server.connect)
        except Exception as error:  # noqa: BLE001 - the investigation can go on without the server.
            log_unavailable_server(server.name, error)
            return None

    async def _run(self, mcp_server: str | None, name: str, tool_input: Any) -> dict[str, object]:
        try:
            if mcp_server is not None and self._mcp_connections is not None:
                call_tool = self._mcp_connections.call_tool
                return {"output": await self._runtime.call_in_event_loop(call_tool, mcp_server, name, tool_input)}
            if name == "trypatch_builtin_read_call_context":
                return {"output": read_call_context(self._failed_call, tool_input["root"], tool_input["path"])}
            output = await run_tool(self._runtime, self._tools[name], tool_input)
            return {"output": convert_to_json_data(output)}
        except Exception as error:  # noqa: BLE001 - the AI reads it and can try something else.
            return {"error": summarize_error(error)}


async def run_tool(runtime: Runtime, tool: Tool[..., Any], tool_input: object) -> object:
    arguments = tool.parse(tool_input)
    async with runtime.limit_time(tool.timeout_ms, f"Tool {tool.name}"):
        return await runtime.call(tool.function, **arguments)


def convert_to_json_data(output: object) -> object:
    try:
        output_json = to_json(output, bytes_mode="base64", inf_nan_mode="strings", fallback=format_value)
    except ValueError:
        # Such as for objects that point back at each other.
        return format_value(output)
    return json.loads(output_json, parse_int=lambda digits: keep_integer_exact(int(digits)))
