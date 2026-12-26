# trypatch core

Decides what an investigation does next, once for all languages. A language library decorates functions, passes in the failed call, and carries out each step the core asks for: HTTP requests, tools, storage, waiting. The core is never published on its own.

```bash
cd core
cargo test
cargo clippy --all-targets -- -D warnings
cargo fmt
```

## Structure

- `api` is the only public module. Everything crosses it as JSON text, so a language needs only a thin binding.
- `steps` is the only way out: a new kind of work for the language libraries is a new `Step`. Nothing else may do I/O, read the clock or start threads, because the core also runs as WebAssembly.
- `providers` is the only module that knows a provider's format. rig writes and reads it, since formats written by hand missed many provider quirks. Nothing outside `providers` uses rig.
- Consumers' schemas are only shown to the model. Checking a value with them, running tools and creating errors is the language library's work.
- Options have the names of the JavaScript library's. Error messages don't name options, because each language spells them its own way.

## Testing

- `tests/shared_cases.rs` runs [`../spec/`](../spec/README.md) with a simulated language library, once for each provider. It lists the cases the core can't pass yet.
- `tests/claude.rs` and `tests/openai.rs` check what the shared cases can't see, such as the request itself.
