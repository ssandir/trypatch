import threading

import httpx2
import pydantic
import pytest
from scripted_provider import ScriptedProvider, write_answer

from trypatch import AiInvestigation, CustomError, TrypatchConfigError, trypatch


def raise_custom_error(definition: CustomError, parameters: object) -> None:
    name = definition.name or definition.error_class.__name__
    answer = write_answer({"type": "error", "error": name, "errorSchema": parameters})
    provider = ScriptedProvider("claude", [answer])

    @trypatch(
        ai_investigation=AiInvestigation(
            investigation_provider=provider.create_options(is_async=False), custom_errors=[definition]
        )
    )
    def get_price() -> int:
        raise ValueError("original")

    get_price()


class OutOfStock(Exception):
    def __init__(self, sku: str, *, left: int = 0) -> None:
        super().__init__(f"{sku}: {left} left")


class SoldOut(Exception): ...


class Details(pydantic.BaseModel):
    sku: str


def test_fills_in_the_parameters_of_init() -> None:
    with pytest.raises(OutOfStock, match="pen: 2 left") as raised:
        raise_custom_error(CustomError(error_class=OutOfStock, propagate=True), {"sku": "pen", "left": 2})
    assert str(raised.value.__cause__) == "original"


def test_creates_an_exception_without_parameters() -> None:
    with pytest.raises(SoldOut) as raised:
        raise_custom_error(CustomError(error_class=SoldOut, name="sold_out", propagate=True), {})
    assert raised.value.args == ()


@pytest.mark.parametrize(
    ("parameters_type", "parameters", "argument"),
    [(str, "All sold.", "All sold."), (Details, {"sku": "pen"}, Details(sku="pen"))],
    ids=["a message", "a model"],
)
def test_creates_an_exception_with_one_value(parameters_type: object, parameters: object, argument: object) -> None:
    definition = CustomError(error_class=SoldOut, parameters=parameters_type, propagate=True)
    with pytest.raises(SoldOut) as raised:
        raise_custom_error(definition, parameters)
    assert raised.value.args == (argument,)


def test_rejects_an_init_the_ai_cant_fill_in() -> None:
    class LockLost(Exception):
        def __init__(self, lock: threading.Event) -> None: ...

    with pytest.raises(TrypatchConfigError, match="custom error LockLost can't be described to the AI"):
        raise_custom_error(CustomError(error_class=LockLost), {})


def test_rejects_an_instance_instead_of_the_class() -> None:
    with pytest.raises(TrypatchConfigError, match="error_class of CustomError takes exception classes, not SoldOut"):
        CustomError(error_class=SoldOut())  # type: ignore[arg-type]


def test_a_failed_investigation_isnt_a_custom_error() -> None:
    provider = ScriptedProvider("claude", [httpx2.Response(401, text="invalid key")])

    @trypatch(
        ai_investigation=AiInvestigation(
            investigation_provider=provider.create_options(is_async=False),
            custom_errors=[CustomError(error_class=RuntimeError, propagate=True)],
        )
    )
    def get_price() -> int:
        raise ValueError("original")

    with pytest.raises(ValueError, match="original"):
        get_price()
