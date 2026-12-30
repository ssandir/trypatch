# Providers

[`investigation_provider`][AiInvestigation.investigation_provider] is the AI that investigates.

## OpenAI

[`OpenAi`][OpenAi] uses OpenAI's Responses API.

<<< ../examples/providers.py#openai

## Claude (Anthropic)

[`Claude`][Claude] uses Anthropic's Messages API.

<<< ../examples/providers.py#claude

## OpenAI-compatible services

[`OpenAiCompatible`][OpenAiCompatible] works with every service that has an OpenAI-compatible Chat Completions API: Gemini, Mistral, Groq, Ollama, OpenRouter, vLLM and more.

<<< ../examples/providers.py#openai-compatible

Set [`supports_structured_outputs=True`][OpenAiCompatible.supports_structured_outputs] when the service can enforce a JSON Schema. Without it, the AI is only asked to follow the schema, and trypatch checks its answer.

## Requests

- A request that fails because of the connection, a rate limit or an error of the provider is sent up to two more times. trypatch waits as long as the provider asks for, up to a minute, or else a few seconds.
- [`http_client`][OpenAi.http_client] sends the requests through your own client, such as one with a proxy:

<<< ../examples/providers.py#http-client

- trypatch doesn't close your client, and doesn't use its timeout, because a model can think for minutes. [`timeout_ms`](./cancellation.md) limits the whole investigation.
