from collections.abc import Callable
from types import FunctionType

from trypatch.failed_call.source_code import read_source_code


def recover(*, api_key: str) -> Callable[[Callable[..., object]], FunctionType]:
    def decorate(function: Callable[..., object]) -> FunctionType:
        assert api_key
        assert isinstance(function, FunctionType)
        return function

    return decorate


class Prices:
    @recover(
        api_key="secret",
    )
    async def get(self, sku: str) -> int:
        # The price in cents.
        return len(sku)

    def load(self) -> str:
        return """
SELECT *
    FROM prices
"""


in_a_lambda = recover(api_key="secret")(lambda: 1)


def test_leaves_out_the_decorators() -> None:
    assert read_source_code(Prices.get) == (
        "async def get(self, sku: str) -> int:\n    # The price in cents.\n    return len(sku)"
    )


def test_reads_a_method_with_an_unindented_text() -> None:
    assert isinstance(Prices.load, FunctionType)
    assert read_source_code(Prices.load) == ('def load(self) -> str:\n    return """\nSELECT *\nFROM prices\n"""')


def test_gives_up_on_code_it_cant_find_or_separate_from_the_decorator() -> None:
    names: dict[str, object] = {}
    exec("def get(): ...", names)  # noqa: S102
    assert isinstance(names["get"], FunctionType)
    assert read_source_code(names["get"]) is None
    assert read_source_code(in_a_lambda) is None
