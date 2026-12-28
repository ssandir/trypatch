from typing import final

__all__ = ["DecoratedFunction", "Investigation"]

@final
class DecoratedFunction:
    def __new__(cls, options_json: str) -> DecoratedFunction: ...
    def start_investigation(self, failed_call_json: str) -> Investigation: ...

@final
class Investigation:
    def next_step(self, reply_json: str | None = None) -> str: ...
