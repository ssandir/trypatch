"""Plays the AI provider: writes replies in each service's format and keeps the requests."""

import json
from collections.abc import Callable, Mapping
from typing import Literal

import httpx2

from trypatch import Claude, InvestigationProvider, OpenAi, OpenAiCompatible

type ServiceName = Literal["claude", "openai", "openai-compatible"]
SERVICE_NAMES: tuple[ServiceName, ...] = ("claude", "openai", "openai-compatible")


class ScriptedProvider:
    def __init__(self, service_name: ServiceName, replies: list[httpx2.Response | str]) -> None:
        """A text is the model's whole answer."""
        self._service_name = service_name
        self._replies = replies
        self.requests: list[str] = []

    def create_options(self, *, is_async: bool) -> InvestigationProvider:
        transport = httpx2.MockTransport(self._reply)
        http_client = httpx2.AsyncClient(transport=transport) if is_async else httpx2.Client(transport=transport)
        match self._service_name:
            case "claude":
                return Claude(api_key="key", http_client=http_client)
            case "openai":
                return OpenAi(api_key="key", http_client=http_client)
            case "openai-compatible":
                return OpenAiCompatible(
                    base_url="http://localhost/v1",
                    model="model",
                    supports_structured_outputs=True,
                    http_client=http_client,
                )

    def _reply(self, request: httpx2.Request) -> httpx2.Response:
        self.requests.append(request.content.decode())
        reply = self._replies[len(self.requests) - 1]
        if isinstance(reply, httpx2.Response):
            return reply
        return httpx2.Response(200, json=WRITE_ANSWER[self._service_name](reply))


def write_answer(outcome: Mapping[str, object]) -> str:
    return json.dumps({"outcome": {"explanation": "because", **outcome}})


def _write_claude_answer(text: str) -> dict[str, object]:
    return {
        "id": "message",
        "type": "message",
        "role": "assistant",
        "model": "model",
        "content": [{"type": "text", "text": text}],
        "stop_reason": "end_turn",
        "stop_sequence": None,
        "usage": {"input_tokens": 1, "output_tokens": 1},
    }


def _write_openai_answer(text: str) -> dict[str, object]:
    message = {
        "id": "message",
        "type": "message",
        "role": "assistant",
        "status": "completed",
        "content": [{"type": "output_text", "text": text, "annotations": []}],
    }
    return {
        "id": "response",
        "object": "response",
        "created_at": 1,
        "status": "completed",
        "model": "model",
        "output": [message],
        "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
    }


def _write_openai_compatible_answer(text: str) -> dict[str, object]:
    message = {"role": "assistant", "content": text}
    return {
        "id": "completion",
        "object": "chat.completion",
        "created": 1,
        "model": "model",
        "choices": [{"index": 0, "finish_reason": "stop", "message": message}],
        "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
    }


WRITE_ANSWER: dict[ServiceName, Callable[[str], dict[str, object]]] = {
    "claude": _write_claude_answer,
    "openai": _write_openai_answer,
    "openai-compatible": _write_openai_compatible_answer,
}
