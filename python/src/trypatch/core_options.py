import json
from collections.abc import Mapping
from dataclasses import fields
from typing import Any

import pydantic
from pydantic.alias_generators import to_camel

from ._core import DecoratedFunction
from .errors import TrypatchConfigError
from .options import AiInvestigation, Claude, InvestigationBehavior, InvestigationProvider, OpenAi, OpenAiCompatible

PROVIDER_NAMES = {Claude: "claude", OpenAi: "openai", OpenAiCompatible: "openai-compatible"}


def create_core_function(
    ai_investigation: AiInvestigation, result_type: pydantic.TypeAdapter[object] | None
) -> DecoratedFunction:
    core_options = {
        "investigationProvider": _convert_provider(ai_investigation.investigation_provider),
        "investigationBehavior": _convert_behavior(ai_investigation.investigation_behavior, result_type),
        "resultSchema": None if result_type is None else result_type.json_schema(),
    }
    try:
        return DecoratedFunction(json.dumps(core_options))
    except ValueError as error:
        raise TrypatchConfigError(str(error)) from None


def _convert_provider(provider: InvestigationProvider) -> dict[str, object]:
    return {"provider": PROVIDER_NAMES[type(provider)], **_convert_fields(provider, left_out="http_client")}


def _convert_behavior(
    behavior: InvestigationBehavior, result_type: pydantic.TypeAdapter[object] | None
) -> dict[str, object]:
    # An invented `None` would hide that the function didn't do its work.
    returns_nothing = {"allowDirectResultCreation": False} if result_type is None else {}
    return {
        **_convert_fields(behavior, left_out="allow_function_source"),
        **returns_nothing,
        # The library can't run this toolbox's tools yet.
        "allowSafeToolbox": False,
    }


def _convert_fields(options: Any, *, left_out: str) -> dict[str, object]:
    """The core has the same options in camelCase. Those the consumer didn't set are left out."""
    values = {field.name: getattr(options, field.name) for field in fields(options) if field.name != left_out}
    return {
        "baseURL" if name == "base_url" else to_camel(name): dict(value) if isinstance(value, Mapping) else value
        for name, value in values.items()
        if value is not None
    }
