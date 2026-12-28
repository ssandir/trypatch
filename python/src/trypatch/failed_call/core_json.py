import json

from .call import FailedCall
from .error_text import format_error
from .value_text import format_value


def convert_to_core_json(failed_call: FailedCall, *, function_kind: str, source_code: str | None) -> str:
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
        }
    )
