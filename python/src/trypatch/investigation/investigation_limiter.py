import math
import time
from collections import deque
from collections.abc import Generator
from contextlib import contextmanager

import anyio

from ..errors import TrypatchConfigError, TrypatchLimitedError

WINDOW_SECONDS = 60


class InvestigationLimiter:
    """Limits how many investigations ask the AI at the same time, or start within any 60 seconds. Decorated functions with
    the same limiter share its limits, and your own code can use them too, by `with` or `async with`.

    A call waits for a free slot, in order and at most `max_wait_ms`. With `wait_for_free_slot=False` it doesn't wait. A
    call without a slot raises `TrypatchLimitedError`, which skips its investigation, so the caller gets the original
    error."""

    def __init__(
        self,
        *,
        max_concurrent: int | None = None,
        max_per_minute: int | None = None,
        wait_for_free_slot: bool = True,
        max_wait_ms: int | None = None,
    ) -> None:
        if max_concurrent is None and max_per_minute is None:
            raise TrypatchConfigError("InvestigationLimiter needs max_concurrent, max_per_minute or both")
        _check_positive_integer("max_concurrent", max_concurrent)
        _check_positive_integer("max_per_minute", max_per_minute)
        _check_positive_integer("max_wait_ms", max_wait_ms)
        if max_wait_ms is not None and not wait_for_free_slot:
            raise TrypatchConfigError("The max_wait_ms of InvestigationLimiter only works with wait_for_free_slot")
        # Not at the top, because loading it takes a while and most programs don't need it.
        import aiologic

        self._max_concurrent = max_concurrent
        self._max_per_minute = max_per_minute
        self._wait_for_free_slot = wait_for_free_slot
        self._max_wait_ms = max_wait_ms
        # Held by the call that starts next, so that the others wait behind it in order and no two count a start at once.
        self._next_start: aiologic.Lock = aiologic.Lock()
        self._free_slots: aiologic.Semaphore | None = (
            None if max_concurrent is None else aiologic.Semaphore(max_concurrent)
        )
        # By `time.monotonic()`, the oldest first. Only as many as `max_per_minute`, because older ones don't matter.
        self._latest_starts: deque[float] = deque(maxlen=max_per_minute or 0)

    def __enter__(self) -> None:
        self._take_slot(math.inf)

    def __exit__(self, *_error: object) -> None:
        self._give_slot_back()

    @contextmanager
    def wait_at_most(self, max_seconds: float) -> Generator[None]:
        """Like `with limiter`, for a sync caller that may have less time than `max_wait_ms`."""
        self._take_slot(max_seconds)
        try:
            yield
        finally:
            self._give_slot_back()

    # Does the same as `__aenter__`, so change both.
    def _take_slot(self, max_seconds: float) -> None:
        give_up_at = self._calculate_give_up_time(max_seconds)
        if not self._next_start.green_acquire(timeout=self._get_queue_timeout(give_up_at)):
            raise self._create_limited_error("max_concurrent or max_per_minute")
        try:
            while (seconds := self._get_seconds_to_wait_or_give_up(give_up_at)) > 0:
                time.sleep(seconds)
            # Last, because nothing after it can fail and would have to give the slot back.
            if self._free_slots is not None and not self._free_slots.green_acquire(timeout=_get_timeout(give_up_at)):
                raise self._create_limited_error(f"max_concurrent of {self._max_concurrent}")
            self._latest_starts.append(time.monotonic())
        finally:
            self._next_start.green_release()

    async def __aenter__(self) -> None:
        give_up_at = self._calculate_give_up_time(math.inf)
        if not await self._next_start.async_acquire(timeout=self._get_queue_timeout(give_up_at)):
            raise self._create_limited_error("max_concurrent or max_per_minute")
        try:
            while (seconds := self._get_seconds_to_wait_or_give_up(give_up_at)) > 0:
                await anyio.sleep(seconds)
            if self._free_slots is not None and not await self._free_slots.async_acquire(
                timeout=_get_timeout(give_up_at)
            ):
                raise self._create_limited_error(f"max_concurrent of {self._max_concurrent}")
            self._latest_starts.append(time.monotonic())
        finally:
            self._next_start.async_release()

    async def __aexit__(self, *_error: object) -> None:
        self._give_slot_back()

    def _give_slot_back(self) -> None:
        if self._free_slots is not None:
            self._free_slots.release()

    def _calculate_give_up_time(self, max_seconds: float) -> float:
        if not self._wait_for_free_slot:
            return time.monotonic()
        max_wait_seconds = math.inf if self._max_wait_ms is None else self._max_wait_ms / 1000
        return time.monotonic() + min(max_wait_seconds, max_seconds)

    def _get_queue_timeout(self, give_up_at: float) -> float | None:
        # Without waiting, a call only holds `_next_start` for a moment, which doesn't mean that a limit is reached.
        return _get_timeout(give_up_at) if self._wait_for_free_slot else None

    def _get_seconds_to_wait_or_give_up(self, give_up_at: float) -> float:
        """How long until `max_per_minute` allows a start, 0 for now."""
        if self._max_per_minute is None or len(self._latest_starts) < self._max_per_minute:
            return 0
        now = time.monotonic()
        next_start_at = self._latest_starts[0] + WINDOW_SECONDS
        # `now`, because without waiting `give_up_at` has already passed, but a start can still be allowed.
        if next_start_at > max(now, give_up_at):
            raise self._create_limited_error(f"max_per_minute of {self._max_per_minute}")
        return max(0, next_start_at - now)

    def _create_limited_error(self, reached_limit: str) -> TrypatchLimitedError:
        if self._max_wait_ms is None:
            return TrypatchLimitedError(f"No free limiter slot, {reached_limit} reached")
        return TrypatchLimitedError(f"No free limiter slot within {self._max_wait_ms} ms")


def _get_timeout(give_up_at: float) -> float | None:
    return None if math.isinf(give_up_at) else max(0, give_up_at - time.monotonic())


def _check_positive_integer(name: str, value: int | None) -> None:
    if value is not None and (not isinstance(value, int) or value < 1):
        raise TrypatchConfigError(f"The {name} of InvestigationLimiter has to be a positive integer, not {value}")
