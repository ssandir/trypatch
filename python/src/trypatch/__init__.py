"""Recovers failed function calls at runtime."""

from .decorator import trypatch
from .errors import (
    TrypatchCannotDetermineError,
    TrypatchConfigError,
    TrypatchFatalError,
    TrypatchLimitedError,
    TrypatchNoApplicableOutcomeError,
    TrypatchTimeoutError,
    TrypatchUncertainResultError,
)
from .failed_call.call import DeployContext, FailedCall
from .investigation.investigation_limiter import InvestigationLimiter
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
from .options.custom_investigation import CustomInvestigation
from .options.mcp_servers import McpServer
from .options.memory import InvestigationMemory, InvestigationMemoryStore
from .options.resolved_outcome import OutcomeSource, ResolvedOutcome
from .options.tools import Tool, tool

__all__ = [
    "AiInvestigation",
    "Claude",
    "CustomError",
    "CustomInvestigation",
    "DeployContext",
    "FailedCall",
    "InvestigationBehavior",
    "InvestigationLimiter",
    "InvestigationMemory",
    "InvestigationMemoryStore",
    "InvestigationProvider",
    "McpServer",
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
    "TrypatchLimitedError",
    "TrypatchNoApplicableOutcomeError",
    "TrypatchTimeoutError",
    "TrypatchUncertainResultError",
    "tool",
    "trypatch",
]
