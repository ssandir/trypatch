# trypatch for Python

The Python library, for Python 3.12 and later. It carries out the steps that [`core/`](../core/AGENTS.md) decides on.

```bash
cd python
uv run pytest
uv run mypy
uv run ruff check
uv run ruff format
uv run python scripts/build_docs.py
```

## Structure

- `binding/` is the Rust code that lets Python call the core, as the module `trypatch._core`. It passes the core's JSON texts through and decides nothing itself.
- `uv run` compiles the core again when its code or the binding's changed (`cache-keys` in `pyproject.toml`).
- `src/trypatch/_core.pyi` tells type checkers what is in `trypatch._core`. It's written by hand, so compare it with the compiled module after a change: `uv run stubtest trypatch._core`.
- `src/trypatch/failed_call/` turns a failed call into what the core shows the model. An application's object shows its stored public attributes, because its properties and its own `__repr__` could query a database. The rest is printed by `reprlib`, which can still run a `__repr__` inside a few types, such as a named tuple or `orders.values()`; that's accepted to keep the code small. The response of a known HTTP library also shows its body, which is private but often explains the failure.
- `src/trypatch/investigation/` carries out the core's steps. It's written once as `async` code for sync and async functions: `runtimes.py` has the few things that differ, and `run_without_event_loop` runs the code to its end for a sync function, whose runtime never suspends. So every new kind of waiting belongs in a runtime.
- Pydantic reads the parameters of a tool or a custom error, writes their JSON Schema and checks the AI's values (`described_types.py`). It needs every type hint to be a real import. The decorated function is often existing code, so `return_type.py` reads only its return type, and its parameters may use types that are only imported for type checkers.
- `failed_call/expression_data.py` gives memory's expressions the failed call as data, with the same attribute names as the prompt. It isn't done by Pydantic, which runs computed properties and writes dates as text, while expressions need real ones. What a tool returns does go through Pydantic, so its dates are text.
- Callbacks get the original `FailedCall`. The prompt, memory and `read_call_context` get a copy after `sanitize_args`, so anything else that shows the call to the AI has to use that copy too.
- Everything that can take long goes through a `Runtime` method, because that's where the time limits are. An async one is stopped by the event loop. A sync one gives requests, waits and MCP calls only the time that's left. It can't stop the consumer's functions, so it checks the time after each one. When it's over, it raises `DeadlinePassed`, which isn't an `Exception`, so nothing in between takes it for a failed tool.
- For an async function, every sync function the consumer passes (tools, callbacks, a memory store) runs in a thread through `Runtime.call`, because it could block the event loop. Only `sanitize_args` and a `prompt` function run in the event loop.
- `run_steps` holds the limiter's slot in an `AsyncExitStack`, so it's given back however the investigation ends. A sync `with limiter` can't be told how much of `timeout_ms` is left, so `SyncRuntime` uses `InvestigationLimiter.wait_at_most` instead, and waits for a consumer's own limiter without a time limit.
- `McpConnections` has a task of its own for each server, because the `mcp` library cancels the task it connected in when the connection breaks. The library is async only, so a sync function's connections run in the event loop of another thread. Nothing in `src/` imports `mcp` when it loads, because that takes almost a second.
- Async code uses `anyio` instead of `asyncio`, so that async functions also work on Trio.
- An investigation tool's error always goes back to the AI. A result tool or a callback can end the call with `TrypatchFatalError` or a custom error that propagates.
- `decorator.py` decides what the caller gets and doesn't know which kind of investigation runs: `AiInvestigator` and `CustomInvestigator` have the same methods and `propagating_errors`.
- `src/trypatch/options/` has what consumers write. Options have the names of the JavaScript library's in snake_case, and Pydantic writes them in the core's camelCase.

## Documentation

`scripts/build_docs.py` writes the website's pages to `docs-md/`, and the website repository copies them. CI runs it with `--check`, which fails on a public name without a docstring and on links that lead nowhere.

- Docstrings of exported names: what an option does, in one or two sentences. Editors and the reference show them. A new export also goes into `GROUPS` in the script.
- `docs/*.md`: guides for concepts that span options. They're written apart from JavaScript's, because most sentences name options or language features. A guide about the same topic needs the same title in both, because the website's language switch opens the same page of the other language.
- `examples/*.py`: the code of the guides, which mypy checks and `tests/test_examples.py` imports. A line `<<< ../examples/<file>.py#<region>` in a guide includes it.
- `README.md` shows a copy of `examples/quick_start.py`, which a test compares. Its links are whole addresses, because PyPI shows it too.

## Package

`pyproject.toml` describes the package, and maturin builds it. The compiled part contains Rust libraries whose licenses have to come along, so a release needs `THIRD_PARTY_LICENSES.txt`. [`cargo-about`](https://github.com/EmbarkStudios/cargo-about) writes it from `binding/about.toml`:

```bash
cargo install cargo-about --locked --features cli
cd python/binding
cargo about generate --locked --fail about.hbs -o ../THIRD_PARTY_LICENSES.txt
```

- maturin builds the package without the file too, and doesn't warn. The workflow makes the file first and passes it to every build.
- `cargo about` fails on a license that isn't in `accepted`. Add only permissive ones, because trypatch is Apache-2.0.
- `<year> <copyright holders>` or `<year> <owner>` in the file means that a library's own license text wasn't found, so it needs an entry in `about.toml`. The workflow checks for it.

`python-packages.yml` builds the package for every platform and runs all tests on each one. It uses [`cibuildwheel`](https://cibuildwheel.pypa.io), whose settings are in `pyproject.toml`. With Docker, the Linux builds also run locally, from the root of a clean checkout, because the whole folder is copied into the container. This one is for Alpine only:

```bash
CIBW_SKIP="*-manylinux*" uv tool run cibuildwheel@4.4.0 python
```

A new platform goes into the workflow and into `targets` in `about.toml`. `cibuildwheel` adds libraries that a platform may lack to the package. `about.hbs` lists those by hand, with their version, so check it after an update of `cibuildwheel`: `tests/test_package.py` only notices a new library.

## Testing

- `tests/test_shared_cases.py` runs [`../spec/`](../spec/README.md) for every service, for sync functions and for async ones on asyncio and on Trio.
- `tests/scripted_provider.py` plays the AI provider. No test calls a real one.

- [`e2e/`](e2e/AGENTS.md) runs the built package against real Claude, with its own command. It isn't part of `uv run pytest`, but mypy and ruff check it.

One build works on every Python version from 3.12 on. Try another one with `uv run --isolated --python 3.15 pytest`.
