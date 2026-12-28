from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

import httpx2
import pydantic
from pydantic.alias_generators import to_camel

from .custom_errors import CustomError
from .tools import Tool


def _get_name_in_core(name: str) -> str:
    return "baseURL" if name == "base_url" else to_camel(name)


# Used by `core_options.py`, where Pydantic writes these options as JSON.
_CORE_NAMES = pydantic.ConfigDict(alias_generator=_get_name_in_core, arbitrary_types_allowed=True)


@dataclass(frozen=True, kw_only=True)
class _ProviderOptions:
    __pydantic_config__ = _CORE_NAMES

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
    model: str | None = None
    base_url: str | None = None
    """Without the `/v1` suffix."""
    api_version: str | None = None
    """Sent as the `anthropic-version` header."""


@dataclass(frozen=True, kw_only=True)
class OpenAi(_ProviderOptions):
    """OpenAI's Responses API."""

    api_key: str = field(repr=False)
    model: str | None = None
    base_url: str | None = None
    organization: str | None = None
    project: str | None = None


@dataclass(frozen=True, kw_only=True)
class OpenAiCompatible(_ProviderOptions):
    """Any service with an OpenAI-compatible Chat Completions API, such as Gemini, Mistral, Groq, Ollama or vLLM."""

    base_url: str
    model: str
    api_key: str | None = field(default=None, repr=False)
    headers: Mapping[str, str] | None = field(default=None, repr=False)
    """Sent with every request."""
    supports_structured_outputs: bool = False
    """Whether the service enforces a JSON Schema. Without it, the model is only asked to follow the schema."""


type InvestigationProvider = Claude | OpenAi | OpenAiCompatible


@dataclass(frozen=True, kw_only=True)
class InvestigationBehavior:
    """The system prompt, and what the AI may see and answer."""

    __pydantic_config__ = _CORE_NAMES

    system_prompt: str | None = None
    """Replaces the default one."""
    allow_function_source: bool = False
    """Whether the AI sees the function's code. It's sent to the provider."""
    allow_direct_result_creation: bool = True
    """Whether the AI may write the return value itself. It never can for a function that returns `None`."""
    allow_cannot_determine: bool = True
    allow_uncertain_result: bool = True
    allow_no_applicable_outcome: bool = True
    allow_safe_toolbox: bool = True
    """Whether the AI also gets trypatch's own tools, which wait, encode and decode text, and read parts of the failed call
    the prompt cut short."""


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

    __pydantic_config__ = _CORE_NAMES

    terms: Sequence[str] = ()
    """Words to always hide."""
    terms_case_sensitive: bool = False
    patterns: Sequence[RedactPattern] = ()
    allow: Sequence[str] = ()
    """Values to never hide."""
    enable: Sequence[str] = ()
    """More of flare-redact's detectors, by id or tag."""
    disable: Sequence[str] = ()
    only: Sequence[str] = ()
    """The only detectors to use, instead of the default ones."""


@dataclass(frozen=True, kw_only=True)
class AiInvestigation:
    """Investigates failures with an AI provider."""

    investigation_provider: InvestigationProvider
    result_schema: object = None
    """The type a recovered value must have, when the function's return annotation can't be used."""
    investigation_behavior: InvestigationBehavior = field(default_factory=InvestigationBehavior)
    investigation_tools: Sequence[Tool[..., Any]] = ()
    """The AI can call them before it answers, so they should only read."""
    result_tools: Sequence[Tool[..., Any]] = ()
    """The AI can choose one as its answer, and the caller gets what it returns."""
    custom_errors: Sequence[CustomError] = ()
    redact_config: RedactConfig | Literal[False] = field(default_factory=RedactConfig)
    """`False` sends everything as it is."""
