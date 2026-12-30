import datetime
import functools
import sys
from collections.abc import Callable
from types import FunctionType

import pytest

from trypatch.failed_call.call import FailedCall, read_failed_call


class Prices:
    def get(self, sku: str, /, *discounts: int, currency: str = "EUR", **options: object) -> None: ...

    @classmethod
    def load(cls, path: str) -> None: ...

    @staticmethod
    def convert(amount: int) -> None: ...


class SalePrices(Prices):
    pass


def read_call(function: object, *args: object, **kwargs: object) -> FailedCall:
    assert isinstance(function, FunctionType)
    return read_failed_call(
        function, args, kwargs, error=ValueError(), started_at=datetime.datetime.now(datetime.UTC), duration_ms=1
    )


def test_names_every_argument() -> None:
    call = read_call(Prices.get, Prices(), "abc", 5, 10, region="SI")
    assert call.arguments == {"sku": "abc", "discounts": (5, 10), "currency": "EUR", "options": {"region": "SI"}}


def test_names_a_method_after_the_class_it_was_called_on() -> None:
    def get_quote(order: str) -> None: ...

    assert read_call(Prices.get, SalePrices(), "abc").function_name == "SalePrices.get"
    assert read_call(Prices.load.__func__, SalePrices, "a.csv").function_name == "SalePrices.load"  # type: ignore[attr-defined]
    assert read_call(Prices.convert, 1).function_name == "Prices.convert"
    assert read_call(get_quote, "abc").function_name == "get_quote"


@pytest.mark.skipif(sys.version_info < (3, 14), reason="older versions refuse such a type hint without quotes")
def test_reads_a_function_with_a_type_hint_only_type_checkers_know() -> None:
    names: dict[str, object] = {}
    exec("def total(prices: Sequence[int]) -> None: ...", names)  # noqa: S102
    assert read_call(names["total"], [1]).arguments == {"prices": [1]}


def test_names_the_arguments_a_decorator_below_was_called_with() -> None:
    def with_session(function: Callable[..., None]) -> Callable[..., None]:
        @functools.wraps(function)
        def call_with_session(*args: object, **kwargs: object) -> None:
            function("session", *args, **kwargs)

        return call_with_session

    @with_session
    def save(session: str, sku: str) -> None: ...

    assert read_call(save, "pen").arguments == {"args": ("pen",), "kwargs": {}}


def test_raises_when_the_arguments_dont_fit_the_function() -> None:
    with pytest.raises(TypeError, match="missing a required argument: 'path'"):
        read_call(Prices.load.__func__, Prices)  # type: ignore[attr-defined]
