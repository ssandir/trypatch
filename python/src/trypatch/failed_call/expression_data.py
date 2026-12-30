import math
from base64 import b64encode
from collections import deque
from datetime import datetime
from decimal import Decimal
from enum import Enum
from numbers import Integral, Real

from .stored_attributes import read_error_attributes, read_stored_attributes
from .value_text import MAX_NESTING_DEPTH, is_printed_by_python

# Whole numbers the core keeps exact.
MIN_CORE_INTEGER = -(2**63)
MAX_CORE_INTEGER = 2**64 - 1

MAX_CONVERTED_VALUES = 100_000


def convert_to_expression_data(value: object) -> object:
    """JSON data that memory's expressions can compute with. The attributes have the same names as in the prompt, and what
    can't be read is `None`."""
    # Objects that list each other can be millions of values. Less deep, all of a list stays readable, not only its start.
    for max_nesting_depth in range(MAX_NESTING_DEPTH, 0, -1):
        converter = _ExpressionDataConverter(max_nesting_depth)
        converted = converter.convert(value, ())
        if converter.converted_values <= MAX_CONVERTED_VALUES:
            return converted
    return None


def keep_integer_exact(integer: int) -> int | str:
    """As text when the core would round it."""
    return integer if MIN_CORE_INTEGER <= integer <= MAX_CORE_INTEGER else str(integer)


class _ExpressionDataConverter:
    def __init__(self, max_nesting_depth: int) -> None:
        self._max_nesting_depth = max_nesting_depth
        self.converted_values = 0

    def convert(self, value: object, outer_values: tuple[object, ...]) -> object:
        self.converted_values += 1
        if self.converted_values > MAX_CONVERTED_VALUES:
            return None
        match value:
            case None | bool() | str() if not isinstance(value, Enum):
                return value
            case Enum():
                return self.convert(value.value, outer_values)
            case Integral():
                return keep_integer_exact(int(value))
            case Real() | Decimal():
                number = float(value)
                return number if math.isfinite(number) else None
            case datetime() if value.tzinfo is not None:
                return {"$trypatch": {"timestamp": value.isoformat()}}
            case bytes() | bytearray():
                return {"$trypatch": {"bytes": b64encode(value).decode()}}
        # Objects often point back at each other, such as an order and its customer.
        if len(outer_values) >= self._max_nesting_depth or any(value is outer for outer in outer_values):
            return None
        try:
            return self._convert_inner_values(value, (*outer_values, value))
        except Exception:  # noqa: BLE001 - such as Flask's `request` outside of a request.
            return None

    def _convert_inner_values(self, value: object, outer_values: tuple[object, ...]) -> object:
        if isinstance(value, list | tuple | set | frozenset | deque):
            return [self.convert(item, outer_values) for item in value]
        if isinstance(value, dict):
            inner_values = dict(value)
        elif isinstance(value, BaseException):
            inner_values = {"name": type(value).__name__, **read_error_attributes(value)}
        elif is_printed_by_python(value):
            return str(value)
        else:
            inner_values = dict(read_stored_attributes(value))
        return {str(name): self.convert(inner, outer_values) for name, inner in inner_values.items()}
