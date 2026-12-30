from collections.abc import Callable, Sequence
from dataclasses import dataclass

from ..errors import TrypatchConfigError
from ..failed_call.call import FailedCall


@dataclass(frozen=True, kw_only=True)
class CustomInvestigation:
    """Investigates failures with your own function instead of an AI provider."""

    investigate: Callable[[FailedCall], object]
    """The caller gets what it returns. When it raises, the caller gets the original error, unless `custom_errors` has the
    raised one."""
    custom_errors: Sequence[type[Exception]] = ()
    """Errors of `investigate` that the caller gets instead of the original one."""

    def __post_init__(self) -> None:
        for error_class in self.custom_errors:
            if not (isinstance(error_class, type) and issubclass(error_class, Exception)):
                raise TrypatchConfigError(
                    f"The custom_errors of CustomInvestigation have to be exception classes, not {error_class!r}"
                )
