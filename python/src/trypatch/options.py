from collections.abc import Mapping
from dataclasses import dataclass, field

import httpx2


@dataclass(frozen=True, kw_only=True)
class _ProviderOptions:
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

    system_prompt: str | None = None
    """Replaces the default one."""
    allow_function_source: bool = False
    """Whether the AI sees the function's code. It's sent to the provider."""
    allow_direct_result_creation: bool = True
    """Whether the AI may write the return value itself. It never can for a function that returns `None`."""
    allow_cannot_determine: bool = True
    allow_uncertain_result: bool = True
    allow_no_applicable_outcome: bool = True


@dataclass(frozen=True, kw_only=True)
class AiInvestigation:
    """Investigates failures with an AI provider."""

    investigation_provider: InvestigationProvider
    result_schema: object = None
    """The type a recovered value must have, when the function's return annotation can't be used."""
    investigation_behavior: InvestigationBehavior = field(default_factory=InvestigationBehavior)
