"""Recovers failed function calls at runtime."""

from .decorator import trypatch
from .errors import (
    TrypatchCannotDetermineError,
    TrypatchConfigError,
    TrypatchFatalError,
    TrypatchNoApplicableOutcomeError,
    TrypatchTimeoutError,
    TrypatchUncertainResultError,
)
from .failed_call.call import DeployContext, FailedCall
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
from .options.resolved_outcome import OutcomeSource, ResolvedOutcome
from .options.tools import Tool, tool

__all__ = [
    "AiInvestigation",
    "Claude",
    "CustomError",
    "DeployContext",
    "FailedCall",
    "InvestigationBehavior",
    "InvestigationMemory",
    "InvestigationMemoryStore",
    "InvestigationProvider",
    "OpenAi",
    "OpenAiCompatible",
    "OutcomeSource",
    "RedactConfig",
    "RedactPattern",
    "ResolvedOutcome",
    "Tool",
    "TrypatchCannotDetermineError",
    "TrypatchConfigError",
    "TrypatchFatalError",
    "TrypatchNoApplicableOutcomeError",
    "TrypatchTimeoutError",
    "TrypatchUncertainResultError",
    "tool",
    "trypatch",
]
