from dataclasses import dataclass
from types import FunctionType, MethodType
from typing import Any

import pydantic

from .checks import check_exception_class
from .described_types import create_parameters_type_adapter, create_type_adapter, parse_ai_value


@dataclass(frozen=True, kw_only=True)
class CustomError:
    """An exception the AI can choose when no return value would be right."""

    error_class: type[Exception]
    """Created with what the AI fills in."""
    name: str | None = None
    """What the AI sees, the name of the class by default."""
    description: str | None = None
    """Tells the AI when to choose it."""
    parameters: object = None
    """The type of the one value the exception is created with, such as `str` for a message. By default, the AI fills in the
    parameters of the class's own `__init__`."""
    propagate: bool = False
    """Whether the caller gets this exception and its subclasses. Otherwise it's logged, and the caller gets the original
    error."""

    def __post_init__(self) -> None:
        check_exception_class(self.error_class, "error_class of CustomError")


@dataclass(frozen=True)
class CustomErrorFactory:
    """Creates one custom error from the AI's answer."""

    definition: CustomError
    name: str
    parameters_type: pydantic.TypeAdapter[Any] | None
    """`None` for an exception that is created without arguments."""

    def parse(self, parameters: object) -> Any:
        return None if self.parameters_type is None else parse_ai_value(parameters, self.parameters_type)

    def create(self, parameters: object) -> Exception:
        error_class = self.definition.error_class
        parsed = self.parse(parameters)
        if self.parameters_type is None:
            return error_class()
        return error_class(**parsed) if self.definition.parameters is None else error_class(parsed)


def prepare_custom_error(definition: CustomError) -> CustomErrorFactory:
    name = definition.name or definition.error_class.__name__
    return CustomErrorFactory(definition, name, _read_parameters_type(definition, name))


def _read_parameters_type(definition: CustomError, name: str) -> pydantic.TypeAdapter[Any] | None:
    used_for = f"The parameters of custom error {name}"
    if definition.parameters is not None:
        return create_type_adapter(definition.parameters, used_for=used_for)
    initialize = definition.error_class.__init__
    # Most of Python's own exceptions accept any arguments, so there is nothing the AI could fill in.
    if not isinstance(initialize, FunctionType):
        return None
    # Bound to something, so that `self` isn't one of the parameters.
    return create_parameters_type_adapter(MethodType(initialize, object()), used_for=used_for)
