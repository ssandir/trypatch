"""Plays the AI provider: writes replies in each service's format and keeps the requests."""

import dataclasses
import json
import re
from collections.abc import Callable, Mapping, Sequence
from typing import Any, Literal

import httpx2

from trypatch import Claude, InvestigationProvider, OpenAi, OpenAiCompatible

type ServiceName = Literal["claude", "openai", "openai-compatible"]
type ToolCalls = list[dict[str, Any]]
"""Each with a `name` and an `input`."""
SERVICE_NAMES: tuple[ServiceName, ...] = ("claude", "openai", "openai-compatible")


class ScriptedProvider:
    def __init__(self, service_name: ServiceName, replies: Sequence[httpx2.Response | str | ToolCalls]) -> None:
        """A text is the model's whole answer. `$EMAIL_PLACEHOLDER` in a reply becomes what the request showed instead of an
        email."""
        self._service_name = service_name
        self._replies = replies
        self.requests: list[str] = []

    def create_options(self, *, is_async: bool, **changed: Any) -> InvestigationProvider:
        return dataclasses.replace(self._create_default_options(is_async=is_async), **changed)

    def _create_default_options(self, *, is_async: bool) -> InvestigationProvider:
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
        write = WRITE_ANSWER if isinstance(reply, str) else WRITE_TOOL_CALLS
        text = json.dumps(write[self._service_name](reply))
        placeholder = re.search(r"\[FR_EMAIL_[0-9a-f]+\]", self.requests[-1])
        return httpx2.Response(200, text=text.replace("$EMAIL_PLACEHOLDER", placeholder[0] if placeholder else ""))


def write_answer(outcome: Mapping[str, object], **beside_outcome: object) -> str:
    return json.dumps({"outcome": {"explanation": "because", **outcome}, **beside_outcome})


FIVE = write_answer({"type": "result", "result": 5})


def _write_claude_answer(text: str) -> dict[str, object]:
    return _write_claude_message([{"type": "text", "text": text}], stop_reason="end_turn")


def _write_claude_tool_calls(calls: ToolCalls) -> dict[str, object]:
    content = [{"type": "tool_use", "id": f"call_{index}", **call} for index, call in enumerate(calls)]
    return _write_claude_message(content, stop_reason="tool_use")


def _write_claude_message(content: list[dict[str, Any]], *, stop_reason: str) -> dict[str, object]:
    return {
        "id": "message",
        "type": "message",
        "role": "assistant",
        "model": "model",
        "content": content,
        "stop_reason": stop_reason,
        "stop_sequence": None,
        "usage": {"input_tokens": 1, "output_tokens": 1},
    }


def _write_openai_answer(text: str) -> dict[str, object]:
    message: dict[str, object] = {
        "id": "message",
        "type": "message",
        "role": "assistant",
        "status": "completed",
        "content": [{"type": "output_text", "text": text, "annotations": []}],
    }
    return _write_openai_response([message])


def _write_openai_tool_calls(calls: ToolCalls) -> dict[str, object]:
    return _write_openai_response(
        [
            {
                "type": "function_call",
                "id": f"function_{index}",
                "call_id": f"call_{index}",
                "name": call["name"],
                "arguments": json.dumps(call["input"]),
                "status": "completed",
            }
            for index, call in enumerate(calls)
        ]
    )


def _write_openai_response(output: list[dict[str, object]]) -> dict[str, object]:
    return {
        "id": "response",
        "object": "response",
        "created_at": 1,
        "status": "completed",
        "model": "model",
        "output": output,
        "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
    }


def _write_openai_compatible_answer(text: str) -> dict[str, object]:
    return _write_completion({"role": "assistant", "content": text}, finish_reason="stop")


def _write_openai_compatible_tool_calls(calls: ToolCalls) -> dict[str, object]:
    tool_calls = [
        {
            "id": f"call_{index}",
            "type": "function",
            "function": {"name": call["name"], "arguments": json.dumps(call["input"])},
        }
        for index, call in enumerate(calls)
    ]
    message: dict[str, object] = {"role": "assistant", "content": None, "tool_calls": tool_calls}
    return _write_completion(message, finish_reason="tool_calls")


def _write_completion(message: dict[str, object], *, finish_reason: str) -> dict[str, object]:
    return {
        "id": "completion",
        "object": "chat.completion",
        "created": 1,
        "model": "model",
        "choices": [{"index": 0, "finish_reason": finish_reason, "message": message}],
        "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
    }


WRITE_ANSWER: dict[ServiceName, Callable[[Any], dict[str, object]]] = {
    "claude": _write_claude_answer,
    "openai": _write_openai_answer,
    "openai-compatible": _write_openai_compatible_answer,
}
WRITE_TOOL_CALLS: dict[ServiceName, Callable[[Any], dict[str, object]]] = {
    "claude": _write_claude_tool_calls,
    "openai": _write_openai_tool_calls,
    "openai-compatible": _write_openai_compatible_tool_calls,
}
