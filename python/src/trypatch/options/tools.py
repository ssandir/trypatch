import inspect
import json
import re
from collections.abc import Callable
from dataclasses import dataclass
from types import FunctionType, MethodType
from typing import Any, overload

import pydantic

from ..errors import TrypatchConfigError
from .described_types import describe_parameters


@dataclass(frozen=True, kw_only=True)
class Tool[**Params, Returned]:
    """A function the AI can call, created with `tool`. It can still be called like the function itself."""

    name: str
    description: str
    function: Callable[Params, Returned]
    is_async: bool
    parameters_type: pydantic.TypeAdapter[dict[str, Any]]

    def __call__(self, *args: Params.args, **kwargs: Params.kwargs) -> Returned:
        return self.function(*args, **kwargs)

    def parse(self, tool_input: object) -> dict[str, Any]:
        return self.parameters_type.validate_json(json.dumps(tool_input))


@overload
def tool[**Params, Returned](function: Callable[Params, Returned], /) -> Tool[Params, Returned]: ...
@overload
def tool[**Params, Returned](
    *, name: str | None = None, description: str | None = None
) -> Callable[[Callable[Params, Returned]], Tool[Params, Returned]]: ...
def tool(function: Any = None, /, *, name: str | None = None, description: str | None = None) -> Any:
    """Lets the AI call a function. It sees the function's name, docstring and parameters with their types."""

    def create_tool(function: Any) -> Tool[..., Any]:
        if not isinstance(function, FunctionType | MethodType):
            raise TrypatchConfigError(f"A tool has to be a function or a bound method, not a {type(function).__name__}")
        # Providers refuse other characters.
        tool_name = re.sub(r"[^a-zA-Z0-9_-]", "_", name or function.__name__)
        tool_description = description or inspect.getdoc(function)
        if not tool_description:
            raise TrypatchConfigError(
                f"Tool {tool_name} needs a docstring or a description, so the AI knows when to use it"
            )
        return Tool(
            name=tool_name,
            description=tool_description,
            function=function,
            is_async=inspect.iscoroutinefunction(function),
            parameters_type=describe_parameters(function, used_for=f"The parameters of tool {tool_name}"),
        )

    return create_tool if function is None else create_tool(function)
