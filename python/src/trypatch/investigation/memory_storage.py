from ..failed_call.error_text import summarize_error
from ..options.memory import InvestigationMemory
from .runtimes import Runtime


class MemoryStorage:
    """Where one decorated function's memory is kept: the consumer's store, or this process."""

    def __init__(self, memory: InvestigationMemory | None, runtime: Runtime) -> None:
        self._store = None if memory is None else memory.store
        self._runtime = runtime
        self._texts_in_process: dict[str, str] = {}

    async def read(self, key: str) -> dict[str, object]:
        if self._store is None:
            return {"value": self._texts_in_process.get(key)}
        try:
            text = await self._runtime.call(self._store.get, key)
        except Exception as error:  # noqa: BLE001 - a store can raise anything.
            return {"error": summarize_error(error)}
        # Redis clients return bytes by default.
        return {"value": text.decode() if isinstance(text, bytes) else text}

    async def write(self, key: str, text: str) -> str | None:
        """Returns why it failed."""
        if self._store is None:
            self._texts_in_process[key] = text
            return None
        try:
            await self._runtime.call(self._store.set, key, text)
        except Exception as error:  # noqa: BLE001 - a store can raise anything.
            return summarize_error(error)
        return None
