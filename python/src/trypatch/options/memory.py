from collections.abc import Awaitable
from dataclasses import dataclass
from typing import Protocol, runtime_checkable

from ..errors import TrypatchConfigError
from .core_names import CORE_NAMES


# Pydantic only accepts a protocol it can check a value with.
@runtime_checkable
class InvestigationMemoryStore(Protocol):
    """Keeps one text for each key. A Redis client already fits. The methods can be async for an async function."""

    def get(self, key: str, /) -> str | bytes | None | Awaitable[str | bytes | None]:
        """Returns what `set` last stored for the key, or `None`."""
        ...

    def set(self, key: str, value: str, /) -> object:
        """Replaces what is stored for the key. What it returns isn't used."""
        ...


@dataclass(frozen=True, kw_only=True)
class InvestigationMemory:
    """Remembers how failures were resolved, so calls that fail the same way need no new investigation."""

    __pydantic_config__ = CORE_NAMES

    store: InvestigationMemoryStore | None = None
    """Shares memory between processes and keeps it after a restart. By default, each decorated function remembers in its
    own process."""
    namespace: str | None = None
    """Required with a store: keeps this function's memory apart from others in the same store."""
    confirmations_required: int | None = None
    """How many investigations have to agree on an outcome, the first one included, before it's reused without asking the
    AI. 3 by default."""
    expression_retries: int | None = None
    """How often the AI may fix what it wrote for memory when it fails its check. 1 by default."""
    max_non_matching_calls: int | None = None
    """How many calls may be wrongly recognized as a remembered failure before it's forgotten. 3 by default."""

    def __post_init__(self) -> None:
        if self.store is not None and not self.namespace:
            raise TrypatchConfigError(
                "InvestigationMemory needs a namespace with a store, so functions don't share memory"
            )
