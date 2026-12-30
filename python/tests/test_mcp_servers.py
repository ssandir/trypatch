import asyncio
import json
import logging
import sys
import time
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import anyio
import anyio.lowlevel
import psutil
import pytest
from mcp import Client, StdioServerParameters
from mcp.server import MCPServer
from scripted_provider import ScriptedProvider, ToolCalls, write_answer

from trypatch import AiInvestigation, InvestigationLimiter, McpServer, TrypatchConfigError, trypatch

FIVE = write_answer({"type": "result", "result": 5})
EVENT_LOOPS = pytest.mark.parametrize("event_loop", [None, "asyncio", "trio"], ids=["sync", "asyncio", "trio"])
SERVER_PROCESS = Path(__file__).parent / "mcp_server_process.py"

prices = MCPServer("prices")


@prices.tool()
def find_price(sku: str) -> dict[str, object]:
    """Finds a price."""
    if sku == "unknown":
        raise ValueError
    return {"sku": sku, "price": 5}


@prices.tool()
def delete_price(sku: str) -> None:
    """Deletes a price."""


@prices.tool()
async def wait_for_price() -> None:
    """Waits."""
    await anyio.sleep(30)


def connect_to_prices() -> Client:
    return Client(prices)


def connect_to_process(process_id_file: Path) -> McpServer:
    parameters = StdioServerParameters(command=sys.executable, args=[str(SERVER_PROCESS), str(process_id_file)])
    return McpServer(name="process", connect=lambda: Client(parameters))


def is_running(process_id_file: Path) -> bool:
    return psutil.pid_exists(int(process_id_file.read_text()))


def create_function(event_loop: str | None, provider: ScriptedProvider, **options: Any) -> Callable[[], Any]:
    timeout_ms = options.pop("timeout_ms", None)
    ai_investigation = AiInvestigation(
        investigation_provider=provider.create_options(is_async=event_loop is not None),
        # Its search patterns take a while to compile on first use, which would use up the short timeouts here.
        redact_config=False,
        **options,
    )
    decorate = trypatch(ai_investigation=ai_investigation, timeout_ms=timeout_ms)

    def fail() -> int:
        raise ValueError("no price")

    async def fail_async() -> int:
        raise ValueError("no price")

    return decorate(fail) if event_loop is None else decorate(fail_async)


def get_price(event_loop: str | None, provider: ScriptedProvider, **options: Any) -> int:
    function = create_function(event_loop, provider, **options)
    price: int = function() if event_loop is None else anyio.run(function, backend=event_loop)
    return price


@EVENT_LOOPS
def test_the_ai_calls_the_allowed_tools(event_loop: str | None) -> None:
    calls: ToolCalls = [
        {"name": "shop__find_price", "input": {"sku": "pen"}},
        {"name": "warehouse__find_price", "input": {"sku": "unknown"}},
    ]
    provider = ScriptedProvider("claude", [calls, FIVE])
    mcp_servers = [
        McpServer(name="shop", connect=connect_to_prices, allowed_tools=["find_price"]),
        McpServer(name="warehouse", connect=connect_to_prices),
    ]
    assert get_price(event_loop, provider, mcp_servers=mcp_servers) == 5
    offered_tools = {tool["name"]: tool for tool in json.loads(provider.requests[0])["tools"]}
    assert {name for name in offered_tools if not name.startswith("trypatch")} == {
        "shop__find_price",
        "warehouse__find_price",
        "warehouse__delete_price",
        "warehouse__wait_for_price",
    }
    assert offered_tools["shop__find_price"]["description"] == "Finds a price."
    assert list(offered_tools["shop__find_price"]["input_schema"]["properties"]) == ["sku"]
    [first_result, _] = json.loads(provider.requests[1])["messages"][-1]["content"]
    assert json.loads(first_result["content"][0]["text"])["structuredContent"] == {"sku": "pen", "price": 5}
    assert "McpToolError: Error executing tool find_price" in provider.requests[1]


@EVENT_LOOPS
def test_connects_once_for_each_failed_call(event_loop: str | None) -> None:
    clients: list[Client] = []

    def connect() -> Client:
        clients.append(connect_to_prices())
        return clients[-1]

    calls: ToolCalls = [{"name": "shop__find_price", "input": {"sku": "pen"}}]
    provider = ScriptedProvider("claude", [calls, calls, FIVE, FIVE])
    mcp_servers = [McpServer(name="shop", connect=connect)]
    for connected in (1, 2):
        assert get_price(event_loop, provider, mcp_servers=mcp_servers) == 5
        assert len(clients) == connected


@EVENT_LOOPS
def test_works_without_the_servers_it_cant_reach(event_loop: str | None, caplog: pytest.LogCaptureFixture) -> None:
    def connect_without_token() -> Client:
        raise KeyError("GRAFANA_TOKEN")

    calls: ToolCalls = [{"name": "shop__find_price", "input": {"sku": "pen"}}]
    provider = ScriptedProvider("claude", [calls, FIVE])
    mcp_servers = [
        McpServer(name="grafana", connect=connect_without_token),
        McpServer(name="database", connect=lambda: Client(StdioServerParameters(command="not-installed"))),
        McpServer(name="shop", connect=connect_to_prices),
    ]
    assert get_price(event_loop, provider, mcp_servers=mcp_servers) == 5
    assert "structuredContent" in provider.requests[1]
    warnings = [record for record in caplog.records if record.name == "trypatch"]
    assert [record.levelno for record in warnings] == [logging.WARNING, logging.WARNING]
    assert "The MCP server grafana is unavailable" in caplog.text
    assert "GRAFANA_TOKEN" in caplog.text
    assert "The MCP server database is unavailable" in caplog.text


@EVENT_LOOPS
def test_a_crashing_server_doesnt_stop_the_others(event_loop: str | None, tmp_path: Path) -> None:
    crash: ToolCalls = [{"name": "process__crash", "input": {}}]
    find_price: ToolCalls = [{"name": "shop__find_price", "input": {"sku": "pen"}}]
    provider = ScriptedProvider("claude", [crash, find_price, FIVE])
    mcp_servers = [connect_to_process(tmp_path / "id"), McpServer(name="shop", connect=connect_to_prices)]
    assert get_price(event_loop, provider, mcp_servers=mcp_servers) == 5
    assert "ConnectionClosedError" in provider.requests[1]
    assert "structuredContent" in provider.requests[2]


@EVENT_LOOPS
def test_the_timeout_ends_a_tool(event_loop: str | None, caplog: pytest.LogCaptureFixture) -> None:
    provider = ScriptedProvider("claude", [[{"name": "shop__wait_for_price", "input": {}}]])
    mcp_servers = [McpServer(name="shop", connect=connect_to_prices)]
    started = time.monotonic()
    with pytest.raises(ValueError, match="no price"):
        get_price(event_loop, provider, mcp_servers=mcp_servers, timeout_ms=700)
    assert time.monotonic() - started < 5
    assert len(provider.requests) == 1
    assert "Investigation timed out after 700 ms" in caplog.text


def test_the_timeout_ends_the_server_of_a_sync_function(tmp_path: Path) -> None:
    provider = ScriptedProvider("claude", [[{"name": "process__wait", "input": {}}]])
    with pytest.raises(ValueError, match="no price"):
        get_price(None, provider, mcp_servers=[connect_to_process(tmp_path / "id")], timeout_ms=4_000)
    assert len(provider.requests) == 1
    assert not is_running(tmp_path / "id")


def test_a_server_that_doesnt_close_cant_hold_up_a_sync_function_after_the_timeout() -> None:
    class ClientThatDoesntClose:
        async def __aenter__(self) -> None: ...

        async def __aexit__(self, *_error: object) -> None:
            await anyio.sleep(30)

        async def list_tools(self, *, cursor: str | None) -> SimpleNamespace:
            time.sleep(0.3)  # noqa: ASYNC251 - until the time is over, even for the event loop.
            return SimpleNamespace(tools=[], next_cursor=None)

    def connect() -> Any:
        return ClientThatDoesntClose()

    started = time.monotonic()
    with pytest.raises(ValueError, match="no price"):
        get_price(
            None, ScriptedProvider("claude", []), mcp_servers=[McpServer(name="x", connect=connect)], timeout_ms=200
        )
    assert time.monotonic() - started < 5


def test_cancelling_a_call_ends_its_servers(tmp_path: Path) -> None:
    provider = ScriptedProvider("claude", [[{"name": "process__wait", "input": {}}]])
    function = create_function("asyncio", provider, mcp_servers=[connect_to_process(tmp_path / "id")])

    async def cancel_while_the_tool_runs() -> None:
        call = asyncio.create_task(function())
        while not provider.requests:
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.1)
        call.cancel()
        with pytest.raises(asyncio.CancelledError):
            await call

    asyncio.run(cancel_while_the_tool_runs())
    assert not is_running(tmp_path / "id")


@EVENT_LOOPS
def test_a_skipped_investigation_is_only_a_warning(event_loop: str | None, caplog: pytest.LogCaptureFixture) -> None:
    limiter = InvestigationLimiter(max_concurrent=1, wait_for_free_slot=False)
    mcp_servers = [McpServer(name="shop", connect=connect_to_prices)]
    with limiter, pytest.raises(ValueError, match="no price"):
        get_price(event_loop, ScriptedProvider("claude", []), mcp_servers=mcp_servers, limiter=limiter)
    assert [record.levelno for record in caplog.records if record.name == "trypatch"] == [logging.WARNING]


def test_offers_the_tools_of_every_page() -> None:
    class ClientWithPages:
        async def __aenter__(self) -> None: ...

        async def __aexit__(self, *_error: object) -> None: ...

        async def list_tools(self, *, cursor: str | None) -> SimpleNamespace:
            name, next_cursor = ("first", "2") if cursor is None else ("second", None)
            tool = SimpleNamespace(name=name, description=None, input_schema={"type": "object"})
            return SimpleNamespace(tools=[tool], next_cursor=next_cursor)

    def connect() -> Any:
        return ClientWithPages()

    provider = ScriptedProvider("claude", [FIVE])
    assert get_price(None, provider, mcp_servers=[McpServer(name="pages", connect=connect)]) == 5
    assert '"pages__first"' in provider.requests[0]
    assert '"pages__second"' in provider.requests[0]


def test_an_async_function_can_connect_asynchronously() -> None:
    async def connect() -> Client:
        await anyio.lowlevel.checkpoint()
        return connect_to_prices()

    mcp_servers = [McpServer(name="shop", connect=connect)]
    provider = ScriptedProvider("claude", [FIVE])
    assert get_price("asyncio", provider, mcp_servers=mcp_servers) == 5
    assert "shop__find_price" in provider.requests[0]
    with pytest.raises(TrypatchConfigError, match="connect of the MCP server shop can't be async"):
        get_price(None, provider, mcp_servers=mcp_servers)


def test_rejects_a_server_name_the_ai_couldnt_use() -> None:
    with pytest.raises(TrypatchConfigError, match="my shop"):
        get_price(
            None, ScriptedProvider("claude", []), mcp_servers=[McpServer(name="my shop", connect=connect_to_prices)]
        )


def test_rejects_one_text_instead_of_a_list_of_allowed_tools() -> None:
    server = McpServer(name="shop", connect=connect_to_prices, allowed_tools="find_price")
    with pytest.raises(TrypatchConfigError, match='string "find_price", expected a sequence'):
        get_price(None, ScriptedProvider("claude", []), mcp_servers=[server])
