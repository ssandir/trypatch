from collections.abc import Callable, Sequence
from dataclasses import dataclass

from ..failed_call.call import FailedCall
from .checks import check_exception_class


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
            check_exception_class(error_class, "custom_errors of CustomInvestigation")
