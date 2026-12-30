from collections.abc import Mapping
from types import MemberDescriptorType
from typing import Protocol, TypeGuard

HTTP_LIBRARIES = ("requests", "httpx", "httpx2")


class LibraryResponse(Protocol):
    status_code: int
    headers: Mapping[str, str]
    text: str


def read_stored_attributes(value: object) -> dict[str, object]:
    """The public attributes a value holds itself. Properties are left out, because reading one runs application code,
    which could query a database."""
    if _is_http_response(value):
        return _read_http_response(value)
    attributes = dict(vars(value)) if hasattr(value, "__dict__") else {}
    for own_or_parent_class in type(value).__mro__:
        for name, member in vars(own_or_parent_class).items():
            # Python stores these outside `__dict__`: `__slots__`, and attributes of built-in types such as `OSError.errno`.
            if isinstance(member, MemberDescriptorType):
                try:
                    attributes[name] = member.__get__(value)
                except AttributeError:
                    continue  # Not set yet.
    return {name: attribute for name, attribute in attributes.items() if not name.startswith("_")}


def read_error_attributes(error: BaseException) -> dict[str, object]:
    """Also what Python keeps outside of the attributes: the message, and the errors that belong to it."""
    attributes: dict[str, object] = {"message": str(error)}
    # As in a traceback, which leaves out the error before `raise … from None`.
    cause = error.__cause__ or (None if error.__suppress_context__ else error.__context__)
    if cause is not None:
        attributes["cause"] = cause
    if isinstance(error, BaseExceptionGroup):
        attributes["exceptions"] = error.exceptions
    return attributes | read_stored_attributes(error)


def _is_http_response(value: object) -> TypeGuard[LibraryResponse]:
    library = type(value).__module__.partition(".")[0]
    return library in HTTP_LIBRARIES and type(value).__name__ == "Response"


def _read_http_response(response: LibraryResponse) -> dict[str, object]:
    """What the server said, instead of the connection details the libraries also store. They keep the body privately."""
    attributes: dict[str, object] = {"status_code": response.status_code, "headers": dict(response.headers)}
    # Before the body has arrived, `text` would wait for it or raise.
    if isinstance(vars(response).get("_content"), bytes):
        attributes["text"] = response.text
    return attributes
