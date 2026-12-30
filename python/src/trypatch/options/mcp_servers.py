from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from mcp import Client


@dataclass(frozen=True, kw_only=True)
class McpServer:
    """An MCP server whose tools the AI can call before it answers, so they should only read."""

    name: str
    """The AI sees the tools as `<name>__<tool>`."""
    connect: "Callable[[], Client] | Callable[[], Awaitable[Client]]"
    """Creates a new client of the `mcp` library that isn't connected yet. Called at most once for each failed call. When the
    server can't be reached, the AI works without its tools."""
    allowed_tools: Sequence[str] | None = None
    """The only tools the AI may call, by their names on the server. All of them by default."""
