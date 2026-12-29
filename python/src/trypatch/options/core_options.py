import json
from collections.abc import Sequence
from typing import Any

import pydantic

from .._core import DecoratedFunction
from ..errors import TrypatchConfigError
from .ai_investigation import AiInvestigation, Claude, OpenAi, OpenAiCompatible
from .custom_errors import CustomErrorFactory
from .mcp_servers import McpServer
from .tools import Tool

PROVIDER_NAMES = {Claude: "claude", OpenAi: "openai", OpenAiCompatible: "openai-compatible"}


def create_core_function(
    ai_investigation: AiInvestigation,
    result_type: pydantic.TypeAdapter[Any] | None,
    custom_errors: list[CustomErrorFactory],
) -> DecoratedFunction:
    provider = ai_investigation.investigation_provider
    behavior = _convert_to_core_names(ai_investigation.investigation_behavior)
    if result_type is None:
        # An invented `None` would hide that the function didn't do its work.
        behavior["allowDirectResultCreation"] = False
    core_options = {
        "investigationProvider": {"provider": PROVIDER_NAMES[type(provider)], **_convert_to_core_names(provider)},
        "investigationBehavior": behavior,
        "resultSchema": None if result_type is None else result_type.json_schema(),
        "investigationTools": _describe_tools(ai_investigation.investigation_tools),
        "mcpServers": [_describe_mcp_server(server) for server in ai_investigation.mcp_servers],
        "resultTools": _describe_tools(ai_investigation.result_tools),
        "customErrors": [_describe_custom_error(custom_error) for custom_error in custom_errors],
        "memory": ai_investigation.memory and _convert_to_core_names(ai_investigation.memory),
        "redactConfig": ai_investigation.redact_config and _convert_to_core_names(ai_investigation.redact_config),
    }
    try:
        return DecoratedFunction(json.dumps(core_options))
    except ValueError as error:
        raise TrypatchConfigError(str(error)) from None


def _describe_tools(tools: Sequence[Tool[..., Any]]) -> list[dict[str, object]]:
    return [
        {"name": tool.name, "description": tool.description, "parameters": tool.parameters_type.json_schema()}
        for tool in tools
    ]


def _describe_mcp_server(server: McpServer) -> dict[str, object]:
    return {
        "name": server.name,
        "allowedTools": None if server.allowed_tools is None else list(server.allowed_tools),
    }


def _describe_custom_error(custom_error: CustomErrorFactory) -> dict[str, object]:
    parameters_type = custom_error.parameters_type
    return {
        "name": custom_error.name,
        "description": custom_error.definition.description,
        "errorParameterSchema": None if parameters_type is None else parameters_type.json_schema(),
    }


def _convert_to_core_names(options: Any) -> dict[str, Any]:
    converted: dict[str, Any] = pydantic.TypeAdapter(type(options)).dump_python(
        options,
        mode="json",
        by_alias=True,
        exclude_none=True,
        # The core doesn't know these.
        exclude={"http_client", "store", "prompt", "sanitize_args", "allow_function_source"},
        # They could show an API key of the wrong type, which the core rejects anyway.
        warnings=False,
    )
    return converted
