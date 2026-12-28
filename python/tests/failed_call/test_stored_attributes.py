import threading
from collections.abc import Callable, Iterator
from http.server import BaseHTTPRequestHandler, HTTPServer

import httpx
import httpx2
import pytest
import requests

from trypatch.failed_call.error_text import format_error
from trypatch.failed_call.stored_attributes import read_stored_attributes

BODY = '{"error": "počakaj"}'


class TooManyRequests(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        body = BODY.encode()
        self.send_response(429)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Retry-After", "3")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None: ...


@pytest.fixture(scope="module")
def url() -> Iterator[str]:
    with HTTPServer(("127.0.0.1", 0), TooManyRequests) as server:
        threading.Thread(target=server.serve_forever).start()
        yield f"http://127.0.0.1:{server.server_port}/"
        server.shutdown()


@pytest.mark.parametrize("get", [requests.get, httpx.get, httpx2.get], ids=["requests", "httpx", "httpx2"])
def test_shows_what_the_server_said(get: Callable[[str], requests.Response | httpx.Response], url: str) -> None:
    with pytest.raises(Exception, match="429") as raised:
        get(url).raise_for_status()
    text = format_error(raised.value).lower()
    assert "'response': response(status_code=429, headers={" in text
    assert "'retry-after': '3'" in text
    assert f"text='{BODY}'" in text


def test_doesnt_wait_for_a_body_that_hasnt_arrived(url: str) -> None:
    with requests.get(url, stream=True) as response:
        assert read_stored_attributes(response).keys() == {"status_code", "headers"}
        assert response.text == BODY
        assert read_stored_attributes(response)["text"] == BODY
    with httpx2.stream("GET", url) as streamed:
        assert read_stored_attributes(streamed).keys() == {"status_code", "headers"}
