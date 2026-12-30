import inspect
import sys
import typing
from collections.abc import Callable
from types import FunctionType
from typing import Any

import pydantic

from ..errors import TrypatchConfigError
from ..options.described_types import create_type_adapter

if sys.version_info >= (3, 14):
    import annotationlib


def read_result_type(function: FunctionType, result_schema: object) -> pydantic.TypeAdapter[Any] | None:
    """What a recovered value has to fit, or `None` for a function that returns nothing. Raises `NameError` when the return
    type isn't defined yet."""
    return_type = result_schema if result_schema is not None else _read_return_type(function)
    if return_type is type(None):
        return None
    return create_type_adapter(
        return_type, used_for=f"The return type of {function.__qualname__}, or its result_schema,"
    )


def _read_return_type(function: FunctionType) -> object:
    # Without its decorators, because one from another module would hide the names the return type uses.
    undecorated: Callable[..., Any] = inspect.unwrap(function)
    if sys.version_info >= (3, 14):
        annotations = annotationlib.get_annotations(undecorated, format=annotationlib.Format.FORWARDREF)
    else:
        annotations = undecorated.__annotations__
    if "return" not in annotations:
        raise TrypatchConfigError(
            f"{function.__qualname__} needs a return annotation or result_schema, so the AI knows what to return"
        )
    # Alone, because the parameters may use types that are only imported for type checkers.
    only_return = type("OnlyReturn", (), {"__annotations__": {"return": annotations["return"]}})
    return typing.get_type_hints(only_return, undecorated.__globals__, include_extras=True)["return"]
