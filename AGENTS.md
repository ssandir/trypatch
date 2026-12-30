# trypatch

Recovers failed function calls at runtime. Each language has its own folder with its own `AGENTS.md`; read that one before working there:

- [`js/`](js/AGENTS.md): the JavaScript and TypeScript library, `@ssandir/trypatch` on npm
- [`python/`](python/AGENTS.md): the Python library, not published yet

[`core/`](core/AGENTS.md) is the Rust library that will make the decisions for all of them; only Python uses it so far. The root `Cargo.toml` joins it with the languages' bindings, so they all build with the versions in one `Cargo.lock`.

[`spec/`](spec/README.md) has the cases every language's library must pass.

## Documentation

- Consumer docs state each fact once.
- Each language has its own guides and reference, written in its folder. The website shows them at `/docs/js/` and `/docs/python/`.
- They describe behavior consumers can observe (what callers get, what's logged, what callbacks receive), not internals they never see. Internals belong in the language's `AGENTS.md`.

## CI and releases

- The ruleset for `main` requires the checks in `ci.yml` by name, so a pull request can't merge when a job was renamed or skipped by a path filter.
- The same version number means about the same features in every language, at least for major versions. A new language's first release takes the current version of the others.
- Release tags carry the language: `js-v1.2.3`. Tags up to `v0.8.0` are JavaScript releases from before that.
- `prepare-release.yml` opens a release pull request, and merging it makes `release.yml` publish. npm only accepts releases from a workflow with that file name.
- `release.yml` skips a version whose tag already exists, so never create a release tag by hand.
