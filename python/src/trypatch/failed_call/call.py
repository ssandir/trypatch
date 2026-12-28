import inspect
import sys
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime
from types import FunctionType

if sys.version_info >= (3, 14):
    import annotationlib


@dataclass(frozen=True, kw_only=True)
class FailedCall:
    error: Exception
    function_name: str
    """With its class, such as `PricingService.get_quote`."""
    arguments: dict[str, object]
    """By parameter name, with defaults filled in and without `self` or `cls`."""
    started_at: datetime
    duration_ms: int


def read_failed_call(
    function: FunctionType,
    args: tuple[object, ...],
    kwargs: Mapping[str, object],
    *,
    error: Exception,
    started_at: datetime,
    duration_ms: int,
) -> FailedCall:
    bound = _read_signature(function).bind(*args, **kwargs)
    bound.apply_defaults()
    arguments = dict(bound.arguments)
    function_name = _remove_enclosing_functions(function.__qualname__)
    first_parameter = next(iter(arguments), None)
    if first_parameter in ("self", "cls"):
        receiver = arguments.pop(first_parameter)
        # A method can be inherited, so its own name only says which class defined it.
        called_class = receiver if isinstance(receiver, type) else type(receiver)
        function_name = f"{_remove_enclosing_functions(called_class.__qualname__)}.{function.__name__}"
    return FailedCall(
        error=error,
        function_name=function_name,
        arguments=arguments,
        started_at=started_at,
        duration_ms=duration_ms,
    )


def _read_signature(function: FunctionType) -> inspect.Signature:
    if sys.version_info >= (3, 14):
        # Otherwise it raises when a type hint uses a name that is only imported for type checkers.
        return inspect.signature(function, annotation_format=annotationlib.Format.FORWARDREF)
    return inspect.signature(function)


def _remove_enclosing_functions(qualified_name: str) -> str:
    return qualified_name.rpartition("<locals>.")[2]
