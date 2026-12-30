# TryPatch

[![CI](https://github.com/ssandir/trypatch/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ssandir/trypatch/actions/workflows/ci.yml?query=branch%3Amain)
[![license](https://img.shields.io/npm/l/@ssandir/trypatch)](LICENSE)

**Production-ready error recovery.** When a method or function fails, `@trypatch` investigates the error immediately at runtime and returns the value it should have returned, by running your tools or having the AI build it. If no correct value can be produced, the caller gets the original error.

| Language | Package | Start here |
| --- | --- | --- |
| JavaScript, TypeScript | [`@ssandir/trypatch`](https://www.npmjs.com/package/@ssandir/trypatch) | [README](js/README.md), [docs](https://trypatch.dev/docs/js/) |
| Python | [`trypatch`](https://pypi.org/project/trypatch/) | [README](python/README.md), [docs](https://trypatch.dev/docs/python/) |

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [License](LICENSE)
