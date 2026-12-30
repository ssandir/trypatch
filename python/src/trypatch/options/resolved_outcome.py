from dataclasses import dataclass
from typing import Any, Literal

type OutcomeSource = Literal["investigation", "memory", "memory_confirmation"]
"""`memory` is an outcome that was reused without asking the AI, and `memory_confirmation` one that the AI confirmed."""


@dataclass(frozen=True, kw_only=True)
class ResolvedOutcome:
    """How an investigation ended."""

    explanation: str
    """Why the call failed, and why the AI chose this outcome."""
    source: OutcomeSource
    """Whether the AI investigated, or memory already had the outcome."""
    result: Any = None
    """What the caller gets, unless there is an `error`."""
    error: Exception | None = None
    """The error the AI chose, or what went wrong while its outcome was used, such as an error of a result tool."""
    propagates: bool = False
    """Whether the caller gets `error` instead of the original error."""
