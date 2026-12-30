import datetime
import enum
import json
import uuid
from collections import deque
from dataclasses import dataclass
from decimal import Decimal
from fractions import Fraction

import pytest

from trypatch.failed_call.expression_data import convert_to_expression_data


class Size(enum.Enum):
    LARGE = "large"


@dataclass
class Item:
    sku: str
    price: Decimal

    @property
    def stock(self) -> int:
        raise AssertionError("would query a database")


@pytest.mark.parametrize(
    ("value", "converted"),
    [
        (Item("pen", Decimal("2.5")), {"sku": "pen", "price": 2.5}),
        (Size.LARGE, "large"),
        (Fraction(1, 2), 0.5),
        (float("nan"), None),
        (2**64, str(2**64)),
        (deque([1, "a", None, True]), [1, "a", None, True]),
        ({1: "a", (1, 2): "b"}, {"1": "a", "(1, 2)": "b"}),
        (uuid.UUID(int=0), "00000000-0000-0000-0000-000000000000"),
        (
            datetime.datetime(2026, 12, 28, tzinfo=datetime.UTC),
            {"$trypatch": {"timestamp": "2026-12-28T00:00:00+00:00"}},
        ),
        (b"\xff", {"$trypatch": {"bytes": "/w=="}}),
    ],
    ids=lambda value: type(value).__name__,
)
def test_converts_what_json_doesnt_have(value: object, converted: object) -> None:
    assert convert_to_expression_data(value) == converted


def test_describes_an_error_with_what_belongs_to_it() -> None:
    error = ExceptionGroup("two failed", [KeyError("a")])
    error.__cause__ = OSError("offline")
    error.status = 429  # type: ignore[attr-defined]
    converted = convert_to_expression_data(error)
    assert isinstance(converted, dict)
    assert (converted["name"], converted["message"], converted["status"]) == (
        "ExceptionGroup",
        "two failed",
        429,
    )
    assert converted["cause"]["name"] == "OSError"
    assert converted["exceptions"][0]["name"] == "KeyError"


def test_leaves_out_what_cant_be_read() -> None:
    class Order:
        def __init__(self) -> None:
            self.id = 5
            self.itself = self

    class Unreadable(Exception):
        def __str__(self) -> str:
            raise RuntimeError

    assert convert_to_expression_data({"order": Order(), "error": Unreadable()}) == {
        "order": {"id": 5, "itself": None},
        "error": None,
    }


def test_converts_large_values_less_deep() -> None:
    @dataclass
    class Customer:
        orders: list["Order"]

    @dataclass
    class Order:
        id: int
        customer: Customer

    customer = Customer([])
    orders = [Order(id, customer) for id in range(1_000)]
    # Another list, as a database library creates it.
    customer.orders = list(orders)
    converted = convert_to_expression_data({"orders": orders})
    assert isinstance(converted, dict)
    assert [order["id"] for order in converted["orders"]] == list(range(1_000))
    # Not a million orders, 1,000 for each customer.
    assert len(json.dumps(converted)) < 1_000_000
