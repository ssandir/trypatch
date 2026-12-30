# trypatch e2e for Python

> **Vibecoded.** This folder was written with an AI assistant and hasn't been reviewed to the standards of the library itself. Don't treat it as example code.

Runs the cases in [`spec/e2eCases.json`](../../spec/e2eCases.json) against Claude, with the package built and installed as a consumer would get it. The [JavaScript README](../../js/e2e/README.md#what-it-tests) describes the two cases in more detail.

## Running

Requires [uv](https://docs.astral.sh/uv/), [Rust](https://rustup.rs) and an Anthropic API key.

```bash
cd python/e2e
echo 'ANTHROPIC_API_KEY=sk-ant-...' > .env
uv run pytest
```

This builds the package, installs it here and runs the tests. The first build takes a few minutes, because it compiles the core. The run fails if the key is missing. The memory case spends at least 18 seconds waiting.

To run a single test:

```bash
# Changed response format, with a sync function
uv run pytest test_claude.py

# Transient failure with Retry-After, remembered, with an async function
uv run pytest test_claude_memory.py
```

## Running in CI

Comment `[e2e python]` on a pull request, or `[e2e]` to run JavaScript's tests too. It works as described in the [JavaScript README](../../js/e2e/README.md#running-in-ci), reports an `e2e (python)` status and uploads the reports as `e2e-reports-python`.

## Reading the output

Every run writes `output/claude-<timestamp>.json` and `output/claude-memory-<timestamp>.json`, even when a test fails. `exchanges` has every request to Anthropic with its answer, so it shows exactly what the provider saw, after redaction. The API key is masked. `soft` has checks that are recorded but don't fail the test.

The first test also prints the system prompt, the first user message, the returned quote and the explanation.
