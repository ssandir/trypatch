# trypatch e2e (vibecoded)

**This folder is vibecoded.** It was generated with an AI assistant to check that `@ssandir/trypatch` works against real providers and to show what an investigation actually receives. It has not been reviewed to the library's standards and is not a reference for how library code should look.

## Rules that differ from the library

- The library's `AGENTS.md` conventions (comment policy, types in `types.ts`, logging format, test layout) **do not apply here**. Don't copy patterns from this folder into `src/`, and don't "fix" this folder to match `src/` unless asked.
- The library's `npm run lint` **does** cover this folder (type-aware, using `e2e/tsconfig.json`), so code here must pass it. That needs `e2e/node_modules` installed: run `npm --prefix e2e run setup` after building the library.
- Import the library only as `@ssandir/trypatch`, never from `../src`. The point is to exercise the packed tarball a consumer installs: `scripts/setup.mjs` runs `npm pack` on the library and installs the result from `.pack/trypatch.tgz`. There's no lockfile here (`package-lock=false`), since the tarball's contents change on every build and a lockfile would pin its integrity hash; this also means the library's dependencies resolve fresh, like for a consumer installing today.
- Each run makes real, paid API calls. Don't run it in loops, and don't add it to the library's `npm test`.
- A missing `ANTHROPIC_API_KEY` must fail the run, not skip it: a skipped e2e reads as a pass.
- CI runs this only when the repository owner comments `[e2e]` or `[e2e js]` on a PR (`.github/workflows/e2e.yml`); never make it run automatically on push or PR events.

- At least one case decorates a method and at least one wraps a plain function, because `trypatch` receives them differently. Legacy decorators are only covered by the library's unit tests.
- [`../../spec/e2eCases.json`](../../spec/e2eCases.json) lists the cases that every language has to cover, by the name of the test file. The rules for keeping them the same are in the root `AGENTS.md`.

## Running

```bash
cd js/e2e
npm test
```

`npm test -- <name>` runs only the named `<name>.e2e.ts` files (`scripts/test.mjs`; with no names it runs every `*.e2e.ts`). `pretest` builds the library, repacks and reinstalls the tarball, and type-checks this folder. The key comes from the environment or `e2e/.env` (gitignored).

## Layout

- `claude.e2e.ts`: the changed-response-format test, with a decorated method. The "application code" (a shipping-quote client decorated with `@trypatch`) lives at the top of the file on purpose, so the scenario reads like a real consumer.
- `claude-memory.e2e.ts`: the transient-failure and memory test, with a wrapped plain function. The stub answers 503 + `Retry-After` for three orders with `memory.confirmationsRequired: 2`: the first investigation must use the built-in `trypatch_builtin_wait` before the `retryQuoteRequest` result tool succeeds and remembers that as a builder with a wait step, the second gets a confirmation turn, the third is retried from memory with no provider request. The third `Retry-After` is longer than the first, so the builder has to read it from the error. Its application code is a trimmed copy of the first file's, with a function instead of the class, kept in the file for the same reason.
- `support/carrierStub.ts`: local fake carrier API plus an APM-style request log the investigation tool reads; `throttle(seconds)` makes it answer 503 + `Retry-After`.
- `support/recorder.ts`: captures provider HTTP traffic through the public `fetch` option, trypatch's log calls, and writes the report.
- `output/` (gitignored): one JSON report per test per run, written even when the test fails.

## Assertions

Hard assertions cover things the scenario makes unambiguous (schema validity, fields copied from the served response, `etaDays` inside the served `eta_range`, tool use, no secret in any provider request, no error logs). Judgment calls the model may reasonably make differently (e.g. picking the range's max) go under `soft` in the report instead of failing the test.
