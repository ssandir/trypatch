import json
import logging
from contextlib import AsyncExitStack
from typing import Any

import httpx2

from .._core import Investigation
from ..failed_call.error_text import summarize_error
from ..options.resolved_outcome import OutcomeSource, ResolvedOutcome
from .memory_storage import MemoryStorage
from .outcome import OutcomeApplier
from .runtimes import HttpRequest, Runtime
from .tool_runner import ToolRunner

logger = logging.getLogger("trypatch")

# By their names in the core.
OUTCOME_SOURCES: dict[str, OutcomeSource] = {
    "investigation": "investigation",
    "memory": "memory",
    "memoryConfirmation": "memory_confirmation",
}


class InvestigationFailed(Exception):
    """Not a `RuntimeError`, because the caller would get it when that is a custom error with `propagate=True`."""


async def run_steps(
    investigation: Investigation,
    runtime: Runtime,
    tool_runner: ToolRunner,
    memory_storage: MemoryStorage,
    outcome_applier: OutcomeApplier,
    # `Any`, because `AiInvestigator` checked that it fits the runtime, which type checkers can't see.
    limiter: Any,
) -> ResolvedOutcome:
    """`Step` in the core's `steps/mod.rs` describes each step and its reply."""
    resolved_outcome: ResolvedOutcome | None = None
    # Also gives the slot back when the investigation ends before the core asks for that.
    async with AsyncExitStack() as held_limiter_slot:
        reply: object = None
        step = json.loads(investigation.next_step())
        while step["type"] != "finished":
            match step["type"]:
                case "sendHttpRequest":
                    headers = [(name, value) for name, value in step["headers"]]
                    reply = await _send_http_request(
                        runtime, HttpRequest(step["method"], step["url"], headers, step["body"])
                    )
                case "wait":
                    await runtime.wait(step["milliseconds"])
                    reply = None
                case "log":
                    logger.warning("%s", step["message"])
                    reply = None
                case "connectMcpServers":
                    reply = await tool_runner.connect_mcp_servers()
                case "runTools":
                    reply = await tool_runner.run_all(step["calls"])
                case "readMemory":
                    reply = await memory_storage.read(step["key"], runtime)
                case "writeMemory":
                    reply = await memory_storage.write(step["key"], step["value"], runtime)
                case "checkOutcome":
                    reply = outcome_applier.find_problem(step["outcome"])
                case "applyOutcome":
                    source = OUTCOME_SOURCES[step["source"]]
                    resolved_outcome = await outcome_applier.apply(step["outcome"], source, runtime)
                    reply = None
                    if step["outcome"]["type"] == "resultTool" and resolved_outcome.error is not None:
                        reply = summarize_error(resolved_outcome.error)
                case "acquireLimiterSlot":
                    if limiter is not None:
                        await held_limiter_slot.enter_async_context(runtime.hold_limiter_slot(limiter))
                    reply = None
                case "releaseLimiterSlot":
                    await held_limiter_slot.aclose()
                    reply = None
                case "failed":
                    raise InvestigationFailed(step["message"])
                case unknown:
                    raise InvestigationFailed(f"The core asked for an unknown step: {unknown}")
            step = json.loads(investigation.next_step(json.dumps(reply)))
    if resolved_outcome is None:
        raise InvestigationFailed("The investigation finished without an outcome")
    return resolved_outcome


async def _send_http_request(runtime: Runtime, request: HttpRequest) -> dict[str, object]:
    try:
        response = await runtime.send_http_request(request)
    except httpx2.HTTPError as error:
        return {"noResponse": str(error) or type(error).__name__}
    return {
        "response": {
            "status": response.status,
            "headers": response.headers,
            "body": response.body,
        }
    }
