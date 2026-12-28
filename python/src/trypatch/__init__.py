"""Recovers failed function calls at runtime."""

from .decorator import trypatch
from .errors import (
    TrypatchCannotDetermineError,
    TrypatchConfigError,
    TrypatchFatalError,
    TrypatchNoApplicableOutcomeError,
    TrypatchUncertainResultError,
)
from .options.ai_investigation import (
    AiInvestigation,
    Claude,
    InvestigationBehavior,
    InvestigationProvider,
    OpenAi,
    OpenAiCompatible,
    RedactConfig,
    RedactPattern,
)
from .options.custom_errors import CustomError
from .options.memory import InvestigationMemory, InvestigationMemoryStore
from .options.tools import Tool, tool

__all__ = [
    "AiInvestigation",
    "Claude",
    "CustomError",
    "InvestigationBehavior",
    "InvestigationMemory",
    "InvestigationMemoryStore",
    "InvestigationProvider",
    "OpenAi",
    "OpenAiCompatible",
    "RedactConfig",
    "RedactPattern",
    "Tool",
    "TrypatchCannotDetermineError",
    "TrypatchConfigError",
    "TrypatchFatalError",
    "TrypatchNoApplicableOutcomeError",
    "TrypatchUncertainResultError",
    "tool",
    "trypatch",
]
