import reprlib
import sys

from .stored_attributes import read_error_attributes, read_stored_attributes

MAX_TOTAL_CHARACTERS = 100_000
MAX_NESTING_DEPTH = 6


def format_value(value: object) -> str:
    return shorten_text(ValuePrinter().repr(value))


def shorten_text(text: str) -> str:
    hidden = len(text) - MAX_TOTAL_CHARACTERS
    return text if hidden <= 0 else f"{text[:MAX_TOTAL_CHARACTERS]}... {hidden} more characters"


class ValuePrinter(reprlib.Repr):
    """Python's own shortened printing, but an application's object shows its attributes, because its own `__repr__` could
    query a database."""

    def __init__(self) -> None:
        # The model can read the rest with the built-in tool read_call_context, so the prompt stays small.
        super().__init__(
            maxlevel=MAX_NESTING_DEPTH,
            maxdict=200,
            maxlist=100,
            maxtuple=100,
            maxset=100,
            maxfrozenset=100,
            maxdeque=100,
            maxstring=10_000,
            maxother=10_000,
        )

        self._outer_values: list[object] = []
        self._started_values = 0

    def repr1(self, x: object, level: int) -> str:
        """`reprlib` calls it for every value."""
        self._started_values += 1
        # Objects that list each other can print millions of values. Each takes at least one character, so none after this
        # many would be visible.
        if self._started_values > MAX_TOTAL_CHARACTERS:
            return "..."
        # Objects often point back at each other, such as an order and its customer.
        if any(x is outer for outer in self._outer_values):
            return "<circular>"
        self._outer_values.append(x)
        try:
            return super().repr1(x, level)
        finally:
            self._outer_values.pop()

    def repr_instance(self, x: object, level: int) -> str:
        """`reprlib` calls it for every value that isn't a number, a text or a plain list, dict or similar."""
        try:
            if isinstance(x, BaseException):
                return self._print_attributes(x, read_error_attributes(x), level)
            if isinstance(x, dict):
                return f"{type(x).__name__}({self.repr_dict(dict(x), level)})"
            if isinstance(x, list):
                return f"{type(x).__name__}({self.repr_list(list(x), level)})"
            if is_printed_by_python(x):
                return super().repr_instance(x, level)
            return self._print_attributes(x, read_stored_attributes(x), level)
        except Exception:  # noqa: BLE001 - such as Flask's `request` outside of a request.
            return f"<unreadable {type(x).__name__}>"

    def _print_attributes(self, value: object, attributes: dict[str, object], level: int) -> str:
        type_name = type(value).__name__
        if not attributes:
            return f"<{type_name}>"
        if level <= 0:
            return f"{type_name}(...)"
        printed = (f"{name}={self.repr1(attribute, level - 1)}" for name, attribute in attributes.items())
        return f"{type_name}({', '.join(printed)})"


def is_printed_by_python(value: object) -> bool:
    """Whether its `__repr__` is from the standard library or compiled, as for dates, enums and NumPy arrays."""
    repr_method = type(value).__repr__
    # `object`'s own only shows a memory address.
    if repr_method is object.__repr__:
        return False
    module = getattr(repr_method, "__module__", None)
    # Compiled methods have no module.
    return module is None or module.partition(".")[0] in sys.stdlib_module_names
