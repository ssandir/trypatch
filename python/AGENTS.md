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

## Testing

One build works on every Python version from 3.12 on. Try another one with `uv run --isolated --python 3.15 pytest`.
