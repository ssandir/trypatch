import inspect
from collections.abc import Callable, Mapping, Sequence
from contextlib import AbstractAsyncContextManager, AbstractContextManager
from dataclasses import dataclass, field
from typing import Any, Literal

import httpx2

from ..errors import TrypatchConfigError
from ..failed_call.call import FailedCall
from .core_names import CORE_NAMES
from .custom_errors import CustomError
from .mcp_servers import McpServer
from .memory import InvestigationMemory
from .resolved_outcome import ResolvedOutcome
from .tools import Tool


@dataclass(frozen=True, kw_only=True)
class _ProviderOptions:
    __pydantic_config__ = CORE_NAMES

    max_tool_iterations: int | None = None
    """Most model turns spent calling tools before it has to answer. Unlimited by default."""
    max_tokens: int | None = None
    """Most tokens the model may generate per turn."""
    http_client: httpx2.Client | httpx2.AsyncClient | None = field(default=None, repr=False)
    """Used for the requests to the provider, e.g. to go through a proxy. An async function needs an `AsyncClient`."""


@dataclass(frozen=True, kw_only=True)
class Claude(_ProviderOptions):
    """Anthropic's Messages API."""

    api_key: str = field(repr=False)
    """Read it yourself, such as from an environment variable or a secret manager."""
    model: str | None = None
    """`claude-sonnet-5` by default."""
    base_url: str | None = None
    """`https://api.anthropic.com` by default. Without the `/v1` suffix."""
    api_version: str | None = None
    """Sent as the `anthropic-version` header."""


@dataclass(frozen=True, kw_only=True)
class OpenAi(_ProviderOptions):
    """OpenAI's Responses API."""

    api_key: str = field(repr=False)
    """Read it yourself, such as from an environment variable or a secret manager."""
    model: str | None = None
    """`gpt-5.5` by default."""
    base_url: str | None = None
    """`https://api.openai.com/v1` by default."""
    organization: str | None = None
    """Sent as the `OpenAI-Organization` header."""
    project: str | None = None
    """Sent as the `OpenAI-Project` header."""


@dataclass(frozen=True, kw_only=True)
class OpenAiCompatible(_ProviderOptions):
    """Any service with an OpenAI-compatible Chat Completions API, such as Gemini, Mistral, Groq, Ollama or vLLM."""

    base_url: str
    """The root of its API, such as `https://openrouter.ai/api/v1` for OpenRouter."""
    model: str
    """As the service names it."""
    api_key: str | None = field(default=None, repr=False)
    """Not needed for a service without one, such as a local Ollama."""
    headers: Mapping[str, str] | None = field(default=None, repr=False)
    """Sent with every request."""
    supports_structured_outputs: bool = False
    """Whether the service enforces a JSON Schema. Without it, the model is only asked to follow the schema."""


type InvestigationProvider = Claude | OpenAi | OpenAiCompatible
"""The AI service that investigates."""


@dataclass(frozen=True, kw_only=True)
class InvestigationBehavior:
    """The prompts, and what the AI may see and answer."""

    __pydantic_config__ = CORE_NAMES

    prompt: str | Callable[[FailedCall], str] | None = None
    """Replaces the default description of the failed call. A function gets the call after `sanitize_args`."""
    system_prompt: str | None = None
    """Replaces the default one."""
    sanitize_args: Callable[[dict[str, Any]], dict[str, Any]] | None = None
    """Gets the arguments by parameter name, and returns the ones the AI and memory see. The values are the caller's own
    objects, so replace them instead of changing them."""
    allow_function_source: bool = False
    """Whether the AI sees the function's code. It's sent to the provider."""
    allow_direct_result_creation: bool = True
    """Whether the AI may write the return value itself. It never can for a function that returns `None`."""
    allow_cannot_determine: bool = True
    """Whether the AI may answer that it has too little information, which ends in `TrypatchCannotDetermineError`."""
    allow_uncertain_result: bool = True
    """Whether the AI may answer that it isn't confident enough, which ends in `TrypatchUncertainResultError`."""
    allow_no_applicable_outcome: bool = True
    """Whether the AI may answer that no outcome fits, which ends in `TrypatchNoApplicableOutcomeError`."""
    allow_safe_toolbox: bool = True
    """Whether the AI also gets trypatch's own tools, which wait, encode and decode text, and read parts of the failed call
    the prompt cut short."""

    def __post_init__(self) -> None:
        for name, function in {"prompt": self.prompt, "sanitize_args": self.sanitize_args}.items():
            if inspect.iscoroutinefunction(function):
                raise TrypatchConfigError(f"The {name} of InvestigationBehavior can't be async")


@dataclass(frozen=True, kw_only=True)
class RedactPattern:
    """Hides text a regular expression finds."""

    id: str
    """The AI sees it in place of the text, such as `[FR_ORDER_ID_…]` for `order_id`."""
    pattern: str
    """Uses only basic syntax, such as `[0-9]` instead of `\\d`."""


@dataclass(frozen=True, kw_only=True)
class RedactConfig:
    """What is hidden from the AI provider, besides the API keys, tokens, emails and similar that always are."""

    __pydantic_config__ = CORE_NAMES

    terms: Sequence[str] = ()
    """Words to always hide."""
    terms_case_sensitive: bool = False
    """Whether `terms` have to match in upper and lower case."""
    patterns: Sequence[RedactPattern] = ()
    """Regular expressions for text to always hide."""
    allow: Sequence[str] = ()
    """Values to never hide."""
    enable: Sequence[str] = ()
    """More of flare-redact's detectors, by id or tag."""
    disable: Sequence[str] = ()
    """Default detectors to turn off, by id or tag."""
    only: Sequence[str] = ()
    """The only detectors to use, instead of the default ones."""


@dataclass(frozen=True, kw_only=True)
class AiInvestigation:
    """Investigates failures with an AI provider."""

    investigation_provider: InvestigationProvider
    """The AI that investigates."""
    result_schema: object = None
    """The type a recovered value must have, when the function's return annotation can't be used."""
    investigation_behavior: InvestigationBehavior = field(default_factory=InvestigationBehavior)
    """The prompts, and what the AI may see and answer."""
    investigation_tools: Sequence[Tool[..., Any]] = ()
    """The AI can call them before it answers, so they should only read."""
    mcp_servers: Sequence[McpServer] = ()
    """Their tools work like `investigation_tools`."""
    result_tools: Sequence[Tool[..., Any]] = ()
    """The AI can choose one as its answer, and the caller gets what it returns."""
    custom_errors: Sequence[CustomError] = ()
    """Exceptions the AI can choose as its answer."""
    memory: InvestigationMemory | None = None
    """Off by default."""
    limiter: AbstractContextManager[object] | AbstractAsyncContextManager[object] | None = None
    """An `InvestigationLimiter`, or your own that investigations enter with `with`, or `async with` for an async function,
    while they ask the AI. It's entered many times, so it can't be the result of a `@contextmanager` function."""
    redact_config: RedactConfig | Literal[False] = field(default_factory=RedactConfig)
    """`False` sends everything as it is."""
    on_ai_investigation_end: Callable[[FailedCall, ResolvedOutcome], object] | None = None
    """Called with the AI's outcome before the caller gets it, but not when the investigation itself fails. When it raises,
    the caller gets the original error, unless it raised a `TrypatchFatalError` or a custom error with `propagate=True`."""
