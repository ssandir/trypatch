"""Recovers failed function calls at runtime."""

from .decorator import trypatch
from .errors import (
    TrypatchCannotDetermineError,
    TrypatchConfigError,
    TrypatchNoApplicableOutcomeError,
    TrypatchUncertainResultError,
)
from .options import AiInvestigation, Claude, InvestigationBehavior, InvestigationProvider, OpenAi, OpenAiCompatible

__all__ = [
    "AiInvestigation",
    "Claude",
    "InvestigationBehavior",
    "InvestigationProvider",
    "OpenAi",
    "OpenAiCompatible",
    "TrypatchCannotDetermineError",
    "TrypatchConfigError",
    "TrypatchNoApplicableOutcomeError",
    "TrypatchUncertainResultError",
    "trypatch",
]
