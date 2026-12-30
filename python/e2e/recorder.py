"""Keeps what an investigation sends and receives, and writes the report of a test."""

import json
from collections.abc import Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx2
from pydantic_core import to_json

OUTPUT_FOLDER = Path(__file__).parent / "output"
SECRET_HEADERS = {"x-api-key", "authorization"}


class ProviderRecorder:
    """Its clients record every request to the provider and the answer."""

    def __init__(self) -> None:
        self.exchanges: list[dict[str, Any]] = []

    def create_client(self) -> httpx2.Client:
        def record(response: httpx2.Response) -> None:
            response.read()
            self._record(response)

        return httpx2.Client(event_hooks={"response": [record]})

    def create_async_client(self) -> httpx2.AsyncClient:
        async def record(response: httpx2.Response) -> None:
            await response.aread()
            self._record(response)

        return httpx2.AsyncClient(event_hooks={"response": [record]})

    def read_request_texts(self) -> list[str]:
        return [json.dumps(exchange["request_body"], ensure_ascii=False) for exchange in self.exchanges]

    def read_model(self) -> object:
        return self.exchanges[0]["request_body"].get("model") if self.exchanges else None

    def read_first_system_prompt(self) -> str:
        return _join_texts(self.exchanges[0]["request_body"]["system"]) if self.exchanges else "(none)"

    def read_first_user_message(self) -> str:
        return _join_texts(self.exchanges[0]["request_body"]["messages"][0]["content"]) if self.exchanges else "(none)"

    def _record(self, response: httpx2.Response) -> None:
        request = response.request
        self.exchanges.append(
            {
                "url": str(request.url),
                "method": request.method,
                "request_headers": _mask_secrets(request.headers),
                "request_body": _parse_if_json(request.content.decode()),
                "status": response.status_code,
                "response_body": _parse_if_json(response.text),
                "duration_ms": round(response.elapsed.total_seconds() * 1000),
            }
        )


def _join_texts(content: str | list[dict[str, str]]) -> str:
    return content if isinstance(content, str) else "\n\n".join(block["text"] for block in content)


def _mask_secrets(headers: Mapping[str, str]) -> dict[str, str]:
    return {name: f"{value[:7]}…(masked)" if name in SECRET_HEADERS else value for name, value in headers.items()}


def _parse_if_json(text: str) -> Any:
    try:
        return json.loads(text)
    except ValueError:
        return text


def write_report(name: str, report: Mapping[str, object]) -> Path:
    OUTPUT_FOLDER.mkdir(exist_ok=True)
    file = OUTPUT_FOLDER / f"{name}-{datetime.now(UTC):%Y-%m-%dT%H-%M-%S-%f}.json"
    file.write_bytes(to_json(report, indent=2, fallback=_describe_for_report))
    return file


def _describe_for_report(value: object) -> object:
    if isinstance(value, BaseException):
        return {
            "type": type(value).__name__,
            "message": str(value),
            "cause": value.__cause__,
            "attributes": vars(value),
        }
    return repr(value)


def print_section(title: str, value: object) -> None:
    print(f"\n--- {title} ---\n{value}")
