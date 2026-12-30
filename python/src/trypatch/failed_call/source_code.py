import ast
import inspect
import re
from types import FunctionType


def read_source_code(function: FunctionType) -> str | None:
    """The function's code without its decorators, or `None` when Python can't find it."""
    try:
        indented_code = inspect.getsource(function)
        indentation = indented_code[: len(indented_code) - len(indented_code.lstrip())]
        # Not `textwrap.dedent`, which removes nothing when a line of a multi-line text has no indentation.
        source_code = re.sub(f"^{indentation}", "", indented_code, flags=re.MULTILINE)
        statement = ast.parse(source_code).body[0]
    except (OSError, SyntaxError):
        return None
    # For a lambda it's the whole statement around it, which can be the call of the decorator.
    if not isinstance(statement, ast.FunctionDef | ast.AsyncFunctionDef):
        return None
    return "\n".join(source_code.splitlines()[statement.lineno - 1 :])
