import logging
from typing import TYPE_CHECKING, Any, Self

import anyio
import anyio.abc

if TYPE_CHECKING:
    from mcp import Client
    from mcp.types import CallToolResult

logger = logging.getLogger("trypatch")


class McpToolError(Exception): ...


class McpConnections:
    """The connections of one failed call. They need an event loop, so use them through a `Runtime`."""

    def __init__(self) -> None:
        self._clients: dict[str, Client] = {}
        self._tools: dict[str, list[dict[str, object]]] = {}

    async def __aenter__(self) -> Self:
        self._can_close = anyio.Event()
        self._task_group = await anyio.create_task_group().__aenter__()
        return self

    async def __aexit__(self, _error_type: object, error: BaseException | None, _traceback: object) -> None:
        self._can_close.set()
        if error is not None:
            # Such as after a timeout, when a server that doesn't answer shouldn't hold up the caller.
            self._task_group.cancel_scope.cancel()
        # Without the error, because the task group would raise it again inside an `ExceptionGroup`.
        await self._task_group.__aexit__(None, None, None)

    async def connect(self, clients: "dict[str, Client]") -> dict[str, list[dict[str, object]]]:
        """Returns the tools of each server it could reach, as the core expects them."""
        async with anyio.create_task_group() as connecting:
            for server_name, client in clients.items():
                connecting.start_soon(self._task_group.start, self._stay_connected, server_name, client)
        return self._tools

    # In a task of its own for each server, because the `mcp` library cancels the task it connected in when the connection
    # breaks.
    async def _stay_connected(
        self, server_name: str, client: "Client", *, task_status: anyio.abc.TaskStatus[None]
    ) -> None:
        try:
            async with client:
                self._tools[server_name] = await _list_tools(client)
                self._clients[server_name] = client
                task_status.started()
                await self._can_close.wait()
        except Exception as error:
            if server_name in self._clients:
                logger.warning("The connection to the MCP server %s broke", server_name, exc_info=error)
                return
            log_unavailable_server(server_name, error)
            task_status.started()

    async def call_tool(self, server_name: str, tool_name: str, tool_input: dict[str, Any]) -> object:
        result = await self._clients[server_name].call_tool(tool_name, tool_input)
        if result.is_error:
            raise McpToolError(_read_text(result))
        return result.model_dump(
            mode="json", by_alias=True, exclude_none=True, include={"content", "structured_content"}
        )


def log_unavailable_server(server_name: str, error: Exception) -> None:
    logger.warning("The MCP server %s is unavailable, so the AI works without it", server_name, exc_info=error)


async def _list_tools(client: "Client") -> list[dict[str, object]]:
    tools: list[dict[str, object]] = []
    cursor: str | None = None
    while True:
        page = await client.list_tools(cursor=cursor)
        tools += [
            {"name": tool.name, "description": tool.description, "inputSchema": tool.input_schema}
            for tool in page.tools
        ]
        cursor = page.next_cursor
        if cursor is None:
            return tools


def _read_text(result: "CallToolResult") -> str:
    return "\n".join(content.text for content in result.content if content.type == "text")
