import inspect
import sys
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime
from types import FunctionType
from typing import Any
from urllib.parse import urlsplit

from ..errors import TrypatchConfigError

if sys.version_info >= (3, 14):
    import annotationlib


@dataclass(frozen=True, kw_only=True)
class DeployContext:
    """Which code is running, so an AI that can read your repository reads the right version."""

    repository: str | None = None
    """Its URL, such as `https://github.com/acme/api`. It's sent to the AI provider."""
    commit: str | None = None
    """Its id, such as from an environment variable your build sets."""

    def __post_init__(self) -> None:
        if self.repository is not None:
            _check_repository_url(self.repository)
        # Usually a build variable without a value.
        if self.commit is not None and not self.commit.strip():
            raise TrypatchConfigError("The commit of DeployContext is empty")


def _check_repository_url(repository: str) -> None:
    try:
        url = urlsplit(repository)
    except ValueError:
        url = urlsplit("")
    if not url.scheme or not url.hostname:
        raise TrypatchConfigError(
            "The repository of DeployContext has to be a URL, such as https://github.com/acme/api"
        )
    if url.username or url.password:
        raise TrypatchConfigError(
            "The repository of DeployContext can't contain credentials, because the AI provider gets it"
        )


@dataclass(frozen=True, kw_only=True)
class FailedCall:
    """What callbacks and custom prompts get."""

    error: Exception
    """What the function raised."""
    function_name: str
    """With its class, such as `PricingService.get_quote`."""
    arguments: dict[str, Any]
    """By parameter name, with defaults filled in and without `self` or `cls`."""
    receiver: Any = None
    """The `self` or `cls` of a method."""
    started_at: datetime
    """In UTC."""
    duration_ms: int
    """How long the call ran before it failed."""
    deploy_context: DeployContext | None = None
    """The `deploy_context` option."""


def read_failed_call(
    function: FunctionType,
    args: tuple[object, ...],
    kwargs: Mapping[str, object],
    *,
    error: Exception,
    started_at: datetime,
    duration_ms: int,
    deploy_context: DeployContext | None = None,
) -> FailedCall:
    try:
        bound = _read_signature(function, follow_wrapped=True).bind(*args, **kwargs)
    except TypeError:
        # A decorator below trypatch can take other arguments than the function it wraps, such as one that opens a session.
        bound = _read_signature(function, follow_wrapped=False).bind(*args, **kwargs)
    bound.apply_defaults()
    arguments = dict(bound.arguments)
    function_name = _remove_enclosing_functions(function.__qualname__)
    receiver = None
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
        receiver=receiver,
        started_at=started_at,
        duration_ms=duration_ms,
        deploy_context=deploy_context,
    )


def _read_signature(function: FunctionType, *, follow_wrapped: bool) -> inspect.Signature:
    if sys.version_info >= (3, 14):
        # Otherwise it raises when a type hint uses a name that is only imported for type checkers.
        return inspect.signature(
            function, follow_wrapped=follow_wrapped, annotation_format=annotationlib.Format.FORWARDREF
        )
    return inspect.signature(function, follow_wrapped=follow_wrapped)


def _remove_enclosing_functions(qualified_name: str) -> str:
    return qualified_name.rpartition("<locals>.")[2]
