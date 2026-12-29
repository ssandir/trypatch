"""An MCP server that a test starts as a process. Writes its process id to the file it gets as its argument."""

import os
import sys
from pathlib import Path

import anyio
from mcp.server import MCPServer

server = MCPServer("process")


@server.tool()
def crash() -> None:
    """Crashes."""
    os._exit(1)


@server.tool()
async def wait() -> None:
    """Waits."""
    await anyio.sleep(30)


if __name__ == "__main__":
    Path(sys.argv[1]).write_text(str(os.getpid()))
    server.run()
