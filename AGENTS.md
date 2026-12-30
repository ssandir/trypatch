# trypatch

Recovers failed function calls at runtime. Each language has its own folder with its own `AGENTS.md`; read that one before working there:

- [`js/`](js/AGENTS.md): the JavaScript and TypeScript library, `@ssandir/trypatch` on npm
- [`python/`](python/AGENTS.md): the Python library, `trypatch` on PyPI

[`core/`](core/AGENTS.md) is the Rust library that will make the decisions for all of them; only Python uses it so far. The root `Cargo.toml` joins it with the languages' bindings, so they all build with the versions in one `Cargo.lock`.

[`spec/`](spec/README.md) has the cases every language's library must pass.

## End-to-end tests

Each language has its own in `<language>/e2e/`, with its own command. They run the built package against a real AI provider, so they cost money and are never part of a language's normal tests.

- [`spec/e2eCases.json`](spec/e2eCases.json) lists the cases every language has to cover, with what each one checks. A new case goes there first. The normal tests of every language compare their e2e test files with the list, so CI fails when a case is missing in one of them.
- Those tests only compare names, so keep the content the same by hand: when a case changes in one language, change the list and the other languages with it.
- A language may differ in what only it has. In Python, for example, some cases decorate a sync function and some an async one, so that both are covered.

## Documentation

- Consumer docs state each fact once.
- Each language has its own guides and reference, written in its folder. The website shows them at `/docs/js/` and `/docs/python/`.
- They describe behavior consumers can observe (what callers get, what's logged, what callbacks receive), not internals they never see. Internals belong in the language's `AGENTS.md`.

## CI and releases

- The ruleset for `main` requires the checks in `ci.yml` by name, so a pull request can't merge when a job was renamed or skipped by a path filter.
- The same version number means about the same features in every language, at least for major versions. A new language's first release takes the current version of the others.
- Release tags carry the language: `js-v1.2.3`. Tags up to `v0.8.0` are JavaScript releases from before that.
- `prepare-release.yml` opens a release pull request for JavaScript, Python or both, and merging it makes `release.yml` publish. Releasing both gives them the same number, the next one after the higher of the two.
- `release.yml` publishes a language when the push changed the version in its `package.json` or `pyproject.toml`. It uploads nothing until the packages of every language in the release are built and tested.
- npm and PyPI only accept releases from a workflow with the file name `release.yml`.
- `release.yml` skips a version whose tag already exists, so never create a release tag by hand.
