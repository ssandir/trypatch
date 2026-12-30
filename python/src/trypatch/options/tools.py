import inspect
import json
import re
from collections.abc import Callable, Coroutine
from dataclasses import dataclass
from types import FunctionType, MethodType
from typing import Any, overload

import pydantic

from ..errors import TrypatchConfigError
from .checks import check_timeout
from .described_types import describe_parameters


@dataclass(frozen=True, kw_only=True)
class Tool[**Params, Returned]:
    """A function the AI can call, created with `tool`. It can still be called like the function itself."""

    name: str
    description: str
    function: Callable[Params, Returned]
    is_async: bool
    parameters_type: pydantic.TypeAdapter[dict[str, Any]]
    timeout_ms: int | None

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
@overload
def tool[**Params, Returned](
    *, name: str | None = None, description: str | None = None, timeout_ms: int
) -> Callable[[Callable[Params, Coroutine[Any, Any, Returned]]], Tool[Params, Coroutine[Any, Any, Returned]]]: ...
def tool(
    function: Any = None,
    /,
    *,
    name: str | None = None,
    description: str | None = None,
    timeout_ms: int | None = None,
) -> Any:
    """Lets the AI call a function. It sees the function's name, docstring and parameters with their types.

    A call that takes longer than `timeout_ms` fails with `TrypatchTimeoutError`. Only an `async def` tool can have one,
    because Python can't stop a sync function while it runs."""

    def create_tool(function: Any) -> Tool[..., Any]:
        if not isinstance(function, FunctionType | MethodType):
            raise TrypatchConfigError(f"A tool has to be a function or a bound method, not a {type(function).__name__}")
        if isinstance(function, FunctionType) and function.__code__.co_varnames[:1] == ("self",):
            raise TrypatchConfigError(
                f"{function.__qualname__} has no object to run on, so pass the method of one, such as tool(prices.find)"
            )
        # Providers refuse other characters.
        tool_name = re.sub(r"[^a-zA-Z0-9_-]", "_", name or function.__name__)
        tool_description = description or inspect.getdoc(function)
        if not tool_description:
            raise TrypatchConfigError(
                f"Tool {tool_name} needs a docstring or a description, so the AI knows when to use it"
            )
        is_async = inspect.iscoroutinefunction(function)
        if timeout_ms is not None and not is_async:
            raise TrypatchConfigError(
                f"Tool {tool_name} has a timeout_ms, which only works for an async def function. "
                "Limit the time inside the tool instead, such as with the timeout of its HTTP client"
            )
        return Tool(
            name=tool_name,
            description=tool_description,
            function=function,
            is_async=is_async,
            timeout_ms=check_timeout(timeout_ms, f"tool {tool_name}"),
            parameters_type=describe_parameters(function, used_for=f"The parameters of tool {tool_name}"),
        )

    return create_tool if function is None else create_tool(function)
