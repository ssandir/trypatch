# trypatch for Python

The Python library, for Python 3.12 and later. It will carry out the steps that [`core/`](../core/AGENTS.md) decides on.

```bash
cd python
uv run pytest
uv run mypy
uv run ruff check
uv run ruff format
```

## Structure

- `binding/` is the Rust code that lets Python call the core, as the module `trypatch._core`. It passes the core's JSON texts through and decides nothing itself.
- `uv run` compiles the core again when its code or the binding's changed (`cache-keys` in `pyproject.toml`).
- `src/trypatch/_core.pyi` tells type checkers what is in `trypatch._core`. It's written by hand, so compare it with the compiled module after a change: `uv run stubtest trypatch._core`.
- `src/trypatch/failed_call/` turns a failed call into what the core shows the model. An application's object shows its stored public attributes, because its properties and its own `__repr__` could query a database. The rest is printed by `reprlib`, which can still run a `__repr__` inside a few types, such as a named tuple or `orders.values()`; that's accepted to keep the code small. The response of a known HTTP library also shows its headers and body, which are private but often explain the failure.

## Testing

One build works on every Python version from 3.12 on. Try another one with `uv run --isolated --python 3.15 pytest`.
