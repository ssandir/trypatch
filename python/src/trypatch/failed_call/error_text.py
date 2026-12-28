from collections.abc import Iterator
from traceback import FrameSummary, StackSummary, TracebackException

from .stored_attributes import read_stored_attributes
from .value_text import format_value

MAX_TRACEBACK_CHARACTERS = 200_000


def summarize_error(error: BaseException) -> str:
    return f"{type(error).__name__}: {error}"


def format_error(error: BaseException) -> str:
    """The traceback without source lines, which are the consumer's code, but with what each error stores, such as a
    status."""
    traceback = TracebackException.from_exception(error, lookup_lines=False)
    for printed_error, original_error in _pair_with_original_errors(traceback, error):
        _remove_source_lines(printed_error)
        _add_attributes(printed_error, original_error)
    return _shorten_middle("".join(traceback.format()).rstrip())


def _pair_with_original_errors(
    traceback: TracebackException, error: BaseException
) -> Iterator[tuple[TracebackException, BaseException]]:
    """Every error the traceback prints, because Python's `TracebackException` doesn't hold the error itself."""
    unvisited: list[tuple[TracebackException | None, BaseException | None]] = [(traceback, error)]
    while unvisited:
        printed_error, original_error = unvisited.pop()
        if printed_error is None or original_error is None:
            continue
        yield printed_error, original_error
        unvisited.append((printed_error.__cause__, original_error.__cause__))
        unvisited.append((printed_error.__context__, original_error.__context__))
        if isinstance(original_error, BaseExceptionGroup):
            unvisited.extend(zip(printed_error.exceptions or (), original_error.exceptions, strict=True))


def _remove_source_lines(printed_error: TracebackException) -> None:
    printed_error.stack = StackSummary.from_list(
        # Python looks up the line itself unless it gets one.
        [FrameSummary(frame.filename, frame.lineno, frame.name, line="") for frame in printed_error.stack]
    )


def _add_attributes(printed_error: TracebackException, original_error: BaseException) -> None:
    attributes = read_stored_attributes(original_error)
    if attributes:
        # Python prints notes right below their error. This is a new list, because the old one belongs to the original.
        notes = printed_error.__notes__ or []
        printed_error.__notes__ = [*notes, f"Attributes: {format_value(attributes)}"]


def _shorten_middle(text: str) -> str:
    """The first error and the last one say the most."""
    hidden = len(text) - MAX_TRACEBACK_CHARACTERS
    if hidden <= 0:
        return text
    half = MAX_TRACEBACK_CHARACTERS // 2
    return f"{text[:half]}\n... {hidden} more characters\n{text[-half:]}"
