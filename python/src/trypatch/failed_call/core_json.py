import json

from .call import FailedCall
from .error_text import format_error
from .expression_data import convert_to_expression_data
from .value_text import format_value


def convert_to_core_json(
    failed_call: FailedCall, *, function_kind: str, source_code: str | None, has_memory: bool
) -> str:
    """What `FailedCall` in the core's `investigation/prompt.rs` reads."""
    return json.dumps(
        {
            "functionKind": function_kind,
            "functionName": failed_call.function_name,
            "startedAt": failed_call.started_at.isoformat(),
            "durationMs": failed_call.duration_ms,
            "sourceCode": source_code,
            "arguments": format_value(failed_call.arguments),
            "error": format_error(failed_call.error),
            "data": _convert_for_expressions(failed_call) if has_memory else None,
        }
    )


def _convert_for_expressions(failed_call: FailedCall) -> dict[str, object]:
    return {
        "error": convert_to_expression_data(failed_call.error),
        "args": convert_to_expression_data(failed_call.arguments),
    }
