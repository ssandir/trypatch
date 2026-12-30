"""Types the AI gets as a JSON Schema and Pydantic checks its answers with."""

import functools
import json
from collections.abc import Callable
from typing import Any

import pydantic

from ..errors import TrypatchConfigError


def create_type_adapter(described_type: Any, *, used_for: str) -> pydantic.TypeAdapter[Any]:
    try:
        type_adapter = pydantic.TypeAdapter(described_type)
        type_adapter.json_schema()
    except (pydantic.errors.PydanticUserError, pydantic.errors.PydanticSchemaGenerationError) as error:
        raise TrypatchConfigError(f"{used_for} can't be described to the AI: {error}") from error
    return type_adapter


def create_parameters_type_adapter(
    function: Callable[..., Any], *, used_for: str
) -> pydantic.TypeAdapter[dict[str, Any]]:
    """Turns JSON with a value for each parameter into the arguments to call the function with."""

    # Pydantic calls what it's given with the arguments it checked, but the function itself has to run later.
    @functools.wraps(function)
    def return_arguments(**arguments: Any) -> dict[str, Any]:
        return arguments

    try:
        parameters_type = create_type_adapter(return_arguments, used_for=used_for)
    except NameError as error:
        raise TrypatchConfigError(f"{used_for} can't be read, because of a missing import: {error}") from error
    if parameters_type.json_schema()["type"] != "object":
        raise TrypatchConfigError(f"{used_for} can't be positional-only, because the AI gives each value by name")
    return parameters_type


def parse_ai_value[Parsed](ai_value: object, type_adapter: pydantic.TypeAdapter[Parsed]) -> Parsed:
    # As JSON, because Pydantic then also reads types JSON doesn't have, such as a date or a tuple.
    return type_adapter.validate_json(json.dumps(ai_value))
