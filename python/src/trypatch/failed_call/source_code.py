import ast
import inspect
import textwrap
from types import FunctionType


def read_source_code(function: FunctionType) -> str | None:
    """The function's code without its decorators, or `None` when Python can't find it."""
    try:
        source_code = textwrap.dedent(inspect.getsource(function))
        statement = ast.parse(source_code).body[0]
    except (OSError, SyntaxError):
        return None
    # For a lambda it's the whole statement around it, which can be the call of the decorator.
    if not isinstance(statement, ast.FunctionDef | ast.AsyncFunctionDef):
        return None
    return "\n".join(source_code.splitlines()[statement.lineno - 1 :])
