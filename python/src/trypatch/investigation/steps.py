import json
import logging

import httpx2

from .._core import Investigation
from ..failed_call.error_text import summarize_error
from .memory_storage import MemoryStorage
from .outcome import AppliedOutcome, OutcomeApplier
from .runtimes import HttpRequest, Runtime
from .tool_runner import ToolRunner

logger = logging.getLogger("trypatch")


async def run_steps(
    investigation: Investigation,
    runtime: Runtime,
    tool_runner: ToolRunner,
    memory_storage: MemoryStorage,
    outcome_applier: OutcomeApplier,
) -> AppliedOutcome:
    """`Step` in the core's `steps/mod.rs` describes each step and its reply."""
    applied_outcome: AppliedOutcome | None = None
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
            case "runTools":
                reply = await tool_runner.run_all(step["calls"])
            case "readMemory":
                reply = await memory_storage.read(step["key"])
            case "writeMemory":
                reply = await memory_storage.write(step["key"], step["value"])
            case "checkOutcome":
                reply = outcome_applier.find_problem(step["outcome"])
            case "applyOutcome":
                applied_outcome = await outcome_applier.apply(step["outcome"], step["source"])
                reply = None
                if step["outcome"]["type"] == "resultTool" and applied_outcome.error is not None:
                    reply = summarize_error(applied_outcome.error)
            case "acquireLimiterSlot" | "releaseLimiterSlot":
                reply = None
            case "failed":
                raise RuntimeError(step["message"])
            case unknown:
                raise RuntimeError(f"The core asked for an unknown step: {unknown}")
        step = json.loads(investigation.next_step(json.dumps(reply)))
    if applied_outcome is None:
        raise RuntimeError("The investigation finished without an outcome")
    return applied_outcome


async def _send_http_request(runtime: Runtime, request: HttpRequest) -> dict[str, object]:
    try:
        response = await runtime.send_http_request(request)
    except httpx2.HTTPError as error:
        return {"noResponse": str(error) or type(error).__name__}
    return {
        "response": {
            "status": response.status_code,
            "headers": response.headers.multi_items(),
            "body": response.text,
        }
    }
