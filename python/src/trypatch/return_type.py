import sys
import typing
from types import FunctionType
from typing import Any

import pydantic

from .errors import TrypatchConfigError

if sys.version_info >= (3, 14):
    import annotationlib


def read_result_type(function: FunctionType, result_schema: object) -> pydantic.TypeAdapter[object] | None:
    """What a recovered value has to fit, or `None` for a function that returns nothing. Raises `NameError` when the return
    type isn't defined yet."""
    return_type: Any = result_schema if result_schema is not None else _read_return_annotation(function)
    if return_type is type(None):
        return None
    try:
        result_type: pydantic.TypeAdapter[object] = pydantic.TypeAdapter(return_type)
        result_type.json_schema()
    except (pydantic.errors.PydanticUserError, pydantic.errors.PydanticSchemaGenerationError) as error:
        message = (
            f"The return type of {function.__qualname__} can't be described to the AI, so set result_schema: {error}"
        )
        raise TrypatchConfigError(message) from error
    return result_type


def _read_return_annotation(function: FunctionType) -> object:
    if sys.version_info >= (3, 14):
        # Otherwise a parameter's type that is only imported for type checkers raises too.
        annotations = annotationlib.get_annotations(function, format=annotationlib.Format.FORWARDREF)
    else:
        annotations = function.__annotations__
    if "return" not in annotations:
        raise TrypatchConfigError(
            f"{function.__qualname__} needs a return annotation or result_schema, so the AI knows what to return"
        )
    only_return = type("OnlyReturn", (), {"__annotations__": {"return": annotations["return"]}})
    return typing.get_type_hints(only_return, function.__globals__, include_extras=True)["return"]
