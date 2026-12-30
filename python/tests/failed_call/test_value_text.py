import enum
import uuid
from dataclasses import dataclass, field
from decimal import Decimal

import pytest

from trypatch.failed_call.value_text import MAX_TOTAL_CHARACTERS, ValuePrinter, format_value


class Status(enum.Enum):
    PAID = "paid"


@dataclass(slots=True)
class Line:
    sku: str
    amount: Decimal


@dataclass
class Order:
    lines: list[Line]
    _session: str = field(default="private")


class ApiError(Exception):
    def __init__(self, status: int) -> None:
        super().__init__(f"HTTP {status}")
        self.status = status


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (Order([Line("abc", Decimal("2.50"))]), "Order(lines=[Line(amount=Decimal('2.50'), sku='abc')])"),
        (ApiError(404), "ApiError(message='HTTP 404', status=404)"),
        (Status.PAID, "<Status.PAID: 'paid'>"),
        (uuid.UUID(int=1), "UUID('00000000-0000-0000-0000-000000000001')"),
        (object(), "<object>"),
    ],
)
def test_prints_values(value: object, expected: str) -> None:
    assert format_value(value) == expected


def test_runs_no_code_of_an_applications_object() -> None:
    class Customer:
        def __init__(self) -> None:
            self.id = 1

        @property
        def orders(self) -> list[object]:
            raise AssertionError("ran a property")

        def __repr__(self) -> str:
            raise AssertionError("ran __repr__")

    class Customers(list[Customer]): ...

    class CustomersByName(dict[str, Customers]):
        def __repr__(self) -> str:
            raise AssertionError("ran __repr__")

    customers = CustomersByName(joe=Customers([Customer()]))
    assert format_value(customers) == "CustomersByName({'joe': Customers([Customer(id=1)])})"


def test_prints_a_value_inside_itself_only_once() -> None:
    line = Line("abc", Decimal(1))
    order = Order([line, line])
    order.lines.append(order)  # type: ignore[arg-type]
    printed_line = "Line(amount=Decimal('1'), sku='abc')"
    assert format_value(order) == f"Order(lines=[{printed_line}, {printed_line}, <circular>])"


def test_shortens_deep_and_long_values() -> None:
    nested = Order([])
    for _ in range(20):
        nested = Order([nested])  # type: ignore[list-item]
    assert format_value(nested) == "Order(lines=[Order(lines=[Order(lines=[Order(...)])])])"
    long_texts = [["a" * 2_000] * 20] * 20
    assert format_value(long_texts).endswith("more characters")
    assert len(format_value(long_texts)) < 101_000


def test_stops_printing_what_the_ai_wont_see() -> None:
    @dataclass
    class Product:
        categories: list["Category"]

    @dataclass
    class Category:
        products: list[Product]

    categories = [Category([]) for _ in range(100)]
    products = [Product(list(categories)) for _ in range(100)]
    for category in categories:
        category.products = list(products)
    # Without a limit, it's 27 million characters after more than 10 seconds.
    printed_characters = len(ValuePrinter().repr(products))
    # Not in the `assert`, because pytest would print the products with their own `__repr__`, which takes minutes.
    assert printed_characters < 20 * MAX_TOTAL_CHARACTERS


def test_shows_what_caused_an_error() -> None:
    error = ValueError("no price")
    error.__cause__ = KeyError("pen")
    assert format_value([error]) == "[ValueError(message='no price', cause=KeyError(message=\"'pen'\"))]"


def test_goes_on_after_a_value_it_cant_read() -> None:
    class BrokenError(Exception):
        def __str__(self) -> str:
            raise RuntimeError

    assert format_value([BrokenError(), 1]) == "[<unreadable BrokenError>, 1]"
