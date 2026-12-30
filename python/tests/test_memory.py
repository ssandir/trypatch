import asyncio
import datetime
from collections.abc import Awaitable
from decimal import Decimal

import pytest
from scripted_provider import ScriptedProvider, write_answer

from trypatch import AiInvestigation, InvestigationMemory, InvestigationMemoryStore, TrypatchConfigError, trypatch


def write_learned_answer(result: float, *, matcher: str, result_expression: str) -> str:
    outcome_expression = f"{{'type': 'result', 'result': {result_expression}}}"
    return write_answer(
        {"type": "result", "result": result},
        memory={"matcher": matcher, "builder": {"steps": [], "outcomeExpression": outcome_expression}},
    )


LEARNED_FIVE = write_learned_answer(5, matcher="error.name == 'ValueError'", result_expression="5.0")


class SyncStore:
    """Returns bytes, as Redis clients do by default."""

    def __init__(self) -> None:
        self.texts: dict[str, str] = {}

    def get(self, key: str) -> bytes | None:
        return self.texts[key].encode() if key in self.texts else None

    def set(self, key: str, value: str) -> None:
        self.texts[key] = value


class AsyncStore:
    def __init__(self) -> None:
        self.texts: dict[str, str] = {}

    async def get(self, key: str) -> str | None:
        return self.texts.get(key)

    async def set(self, key: str, value: str) -> None:
        self.texts[key] = value


class StoreWithHiddenAsync(AsyncStore):
    """Nothing says that its methods are async before they're called, as with Redis's async client."""

    def get(self, key: str) -> Awaitable[str | None]:  # type: ignore[override]
        return super().get(key)

    def set(self, key: str, value: str) -> Awaitable[None]:  # type: ignore[override]
        return super().set(key, value)


class StoreThatCantRead(SyncStore):
    def get(self, key: str) -> bytes | None:
        raise ConnectionError("store is down")


class StoreThatCantWrite(SyncStore):
    def set(self, key: str, value: str) -> None:
        raise ConnectionError("store is full")


def remember_at_once(store: InvestigationMemoryStore | None = None) -> InvestigationMemory:
    return InvestigationMemory(store=store, namespace="get_price", confirmations_required=1)


def test_expressions_read_real_dates_and_numbers() -> None:
    class RateLimited(Exception):
        def __init__(self, retry_at: datetime.datetime) -> None:
            super().__init__("rate limited")
            self.retry_at = retry_at

    answer = write_learned_answer(
        5, matcher="error.retry_at > timing.startedAt", result_expression="args.price * double(size(args.skus))"
    )
    provider = ScriptedProvider("claude", [answer])

    @trypatch(
        ai_investigation=AiInvestigation(
            investigation_provider=provider.create_options(is_async=False), memory=remember_at_once()
        )
    )
    def get_total(price: Decimal, skus: tuple[str, ...]) -> float:
        raise RateLimited(datetime.datetime.now(datetime.UTC) + datetime.timedelta(minutes=1))

    assert get_total(Decimal("2.5"), ("a", "b")) == 5
    assert get_total(Decimal("1.5"), ("a", "b", "c")) == 4.5
    assert len(provider.requests) == 1


def test_every_function_has_its_own_memory_without_a_store() -> None:
    provider = ScriptedProvider("claude", [LEARNED_FIVE, LEARNED_FIVE])
    decorate = trypatch(
        ai_investigation=AiInvestigation(
            investigation_provider=provider.create_options(is_async=False), memory=remember_at_once()
        )
    )

    def get_price() -> float:
        raise ValueError

    get_first_price, get_second_price = decorate(get_price), decorate(get_price)
    assert [get_first_price(), get_first_price(), get_second_price(), get_second_price()] == [5, 5, 5, 5]
    assert len(provider.requests) == 2


@pytest.mark.parametrize("store", [SyncStore(), AsyncStore(), StoreWithHiddenAsync()], ids=lambda s: type(s).__name__)
def test_an_async_function_can_have_any_store(store: SyncStore | AsyncStore) -> None:
    provider = ScriptedProvider("claude", [LEARNED_FIVE])

    async def call_after_a_restart() -> float:
        @trypatch(
            ai_investigation=AiInvestigation(
                investigation_provider=provider.create_options(is_async=True), memory=remember_at_once(store)
            )
        )
        async def get_price() -> float:
            raise ValueError

        return await get_price()

    assert [asyncio.run(call_after_a_restart()) for _ in range(2)] == [5, 5]
    assert len(provider.requests) == 1
    [key] = store.texts
    assert "get_price" in key


def raise_with_store(store: InvestigationMemoryStore) -> None:
    provider = ScriptedProvider("claude", [LEARNED_FIVE])

    @trypatch(
        ai_investigation=AiInvestigation(
            investigation_provider=provider.create_options(is_async=False), memory=remember_at_once(store)
        )
    )
    def get_price() -> float:
        raise ValueError("no price")

    get_price()


@pytest.mark.parametrize(
    ("store", "logged"),
    [
        (StoreThatCantRead(), "Reading memory failed: ConnectionError: store is down"),
        (StoreThatCantWrite(), "Writing memory failed: ConnectionError: store is full"),
        (StoreWithHiddenAsync(), "StoreWithHiddenAsync.get is async"),
    ],
    ids=["can't read", "can't write", "async"],
)
def test_raises_the_original_error_when_the_store_fails(
    store: InvestigationMemoryStore, logged: str, caplog: pytest.LogCaptureFixture
) -> None:
    with pytest.raises(ValueError, match="no price"):
        raise_with_store(store)
    assert logged in caplog.text


def test_rejects_memory_that_cant_work() -> None:
    with pytest.raises(TrypatchConfigError, match="needs a namespace with a store"):
        InvestigationMemory(store=SyncStore())
    with pytest.raises(TrypatchConfigError, match="its memory store can't be async"):
        raise_with_store(AsyncStore())
