# trypatch e2e for Python (vibecoded)

**This folder is vibecoded**, like [`js/e2e/`](../../js/e2e/AGENTS.md). It checks that the built package works with a real AI provider and shows what an investigation receives. Its code isn't a reference for how library code should look.

[`../../spec/e2eCases.json`](../../spec/e2eCases.json) lists the cases that every language has to cover, by the name of the test file. The rules for keeping them the same are in the root `AGENTS.md`.

## Rules

- Each run makes real, paid API calls. Don't run it in loops, and don't add it to the library's own tests.
- A missing `ANTHROPIC_API_KEY` must fail the run, not skip it: a skipped e2e reads as a pass.
- CI runs this only when the repository owner comments `[e2e]` or `[e2e python]` on a PR (`.github/workflows/e2e.yml`); never make it run automatically on push or PR events.
- Import the library only as `trypatch`, and only its public names. This folder is a project of its own, where uv builds the package and installs it like a consumer's.
- The "application code" stays at the top of each test file, so that the case reads like a real consumer. That's why the two files repeat some of it.
- At least one case decorates a sync function and at least one an async function, because they use different HTTP clients and ways of waiting.
- mypy and ruff check this folder from `python/`, so a package that the tests import has to be in its `dev` group too.

## Layout

- `test_claude.py`: the changed response format, with a sync method.
- `test_claude_memory.py`: the retry that memory learns, confirms and reuses, with an async method.
- `carrier_stub.py`: the local fake carrier, and the log of its requests that the investigation tool reads.
- `recorder.py`: keeps the requests to the provider through the public `http_client` option, and writes the report.
- `output/` (gitignored): one JSON report per test per run, written even when the test fails.

## Assertions

Assertions cover what the case makes unambiguous. What the model may reasonably do differently, such as picking the largest value of the range, goes under `soft` in the report instead of failing the test.
