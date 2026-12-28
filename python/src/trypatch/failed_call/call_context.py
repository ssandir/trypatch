from collections import deque
from collections.abc import Sequence
from typing import Any

from .call import FailedCall
from .error_text import format_error
from .stored_attributes import read_stored_attributes
from .value_text import MAX_TOTAL_CHARACTERS, format_value


def read_call_context(failed_call: FailedCall, root: str, path: Sequence[str | int]) -> str:
    """Runs the built-in tool `read_call_context`, with which the AI reads what the prompt cut short."""
    value: object = failed_call.error if root == "error" else failed_call.arguments
    for key in path:
        value = _read_inner_value(value, key)
    if isinstance(value, str):
        return value[:MAX_TOTAL_CHARACTERS]
    return format_error(value) if isinstance(value, BaseException) else format_value(value)


def _read_inner_value(value: object, key: str | int) -> object:
    # As text, because the AI can't tell the key 1 from "1".
    inner_values = {str(name): inner_value for name, inner_value in _list_inner_values(value).items()}
    if str(key) not in inner_values:
        raise LookupError(f"The {type(value).__name__} has no {key!r}, only {format_value(list(inner_values))}")
    return inner_values[str(key)]


def _list_inner_values(value: object) -> dict[Any, object]:
    if isinstance(value, dict):
        return dict(value)
    if isinstance(value, list | tuple | set | frozenset | deque):
        return dict(enumerate(value))
    if isinstance(value, BaseException):
        named: dict[Any, object] = {"message": str(value), "cause": value.__cause__ or value.__context__}
        if isinstance(value, BaseExceptionGroup):
            named["exceptions"] = value.exceptions
        return {**named, **read_stored_attributes(value)}
    return {**read_stored_attributes(value)}
