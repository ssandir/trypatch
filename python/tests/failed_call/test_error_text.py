import pytest

from trypatch.failed_call.error_text import format_error


class ApiError(Exception):
    def __init__(self, status: int) -> None:
        super().__init__(f"HTTP {status}")
        self.status = status


def raise_after_a_timeout() -> None:
    try:
        raise ApiError(504)  # A comment in the consumer's code.
    except ApiError as error:
        error.add_note("A note from the consumer")
        raise ExceptionGroup("all servers failed", [ApiError(502), ApiError(503)]) from error


def test_shows_what_every_error_stores_but_not_the_consumers_code() -> None:
    with pytest.raises(ExceptionGroup) as raised:
        raise_after_a_timeout()
    text = format_error(raised.value)
    for expected in [
        "in raise_after_a_timeout\n",
        "ApiError: HTTP 504\nA note from the consumer\nAttributes: {'status': 504}\n",
        "The above exception was the direct cause of the following exception:",
        "ExceptionGroup: all servers failed (2 sub-exceptions)",
        "ApiError: HTTP 502\n    | Attributes: {'status': 502}\n",
        "ApiError: HTTP 503\n    | Attributes: {'status': 503}\n",
    ]:
        assert expected in text
    assert "raise ApiError" not in text
    assert "A comment" not in text


def test_doesnt_change_the_consumers_error() -> None:
    error = ApiError(503)
    error.add_note("A note from the consumer")
    format_error(error)
    assert error.__notes__ == ["A note from the consumer"]


def test_leaves_out_an_error_that_python_hides() -> None:
    try:
        try:
            raise ApiError(503)
        except ApiError:
            raise ValueError("no price") from None
    except ValueError as error:
        text = format_error(error)
    assert text.endswith("ValueError: no price")
    assert "503" not in text


def test_ends_when_errors_cause_each_other() -> None:
    first, second = ApiError(1), ApiError(2)
    first.__cause__, second.__cause__ = second, first
    assert format_error(first).count("Attributes: {'status': ") == 2


def test_keeps_the_start_and_end_of_a_long_error() -> None:
    text = format_error(ValueError(f"start{'a' * 300_000}end"))
    assert text.startswith("ValueError: start")
    assert text.endswith("end")
    assert "more characters" in text
    assert len(text) < 201_000
