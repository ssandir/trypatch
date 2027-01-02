# Contributing to trypatch

Bug reports, fixes and improvements are welcome. For anything bigger than a small fix, open an issue first so we can agree on the approach before you spend time on it.

## Setup

Requires Node 22.12+ and [Rust](https://rustup.rs).

```bash
cd js
npm install
npm run build:core
npm run e2e:setup
```

`npm install` also installs a pre-commit hook that lints the staged files and type-checks the project. `npm run build:core` compiles the Rust core, which takes a few minutes the first time; run it again after a change in `core/` or `js/binding/`. `npm run e2e:setup` builds the library and installs it into `js/e2e/`, which `npm run lint` needs. It makes no provider calls.

## Checks

Run these in `js/` before opening a pull request; CI runs the same ones:

```bash
npm run build
npm run type-check
npm run lint
npm test
```

`npm run lint` is part of type safety here, not just style: type-aware ESLint rules catch mistakes `tsc` lets through.

Changes in `core/` need [Rust](https://rustup.rs) and a C compiler. Run these in `core/`:

```bash
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

Changes in `python/` need Rust and [uv](https://docs.astral.sh/uv/). Run these in `python/`:

```bash
uv run ruff format --check
uv run ruff check
uv run mypy
uv run pytest
```

[js/AGENTS.md](js/AGENTS.md) describes how the library is put together and the conventions the code follows.

## End-to-end tests

`js/e2e/` and `python/e2e/` run real investigations against Claude, so they cost money and aren't part of the normal tests. Maintainers run them on pull requests when a change needs it. If you have your own Anthropic API key, [js/e2e/README.md](js/e2e/README.md) and [python/e2e/README.md](python/e2e/README.md) explain how to run them locally.

## Pull requests

- CI runs on pull requests once they're out of draft.
- Pull requests are squash-merged, so don't worry about tidying up commit history. There is no commit message convention.
- Releases are cut by maintainers; don't bump the version in your pull request.

## Sign your commits (DCO)

Every commit must be signed off to certify the [Developer Certificate of Origin](https://developercertificate.org/): that you wrote the change, or otherwise have the right to submit it under this project's license. Add the sign-off with `-s`:

```bash
git commit -s -m "Fix the thing"
```

This appends a `Signed-off-by: Your Name <you@example.com>` line matching your git identity. To sign off commits you've already made on your branch:

```bash
git rebase --signoff main
```

## License

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE), the same license as the project.
