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
- The limiter is the language library's work, because consumers can bring their own. The core asks for a slot only when it has to ask the model, and gives it back before the outcome is applied.
- The WebAssembly binding has to enable the `js` feature of `getrandom` 0.2, which flare-redact uses for its placeholders.
- `providers` is the only module that knows a provider's format. rig writes and reads it, since formats written by hand missed many provider quirks. Nothing outside `providers` uses rig.
- `conversation::redaction` replaces what flare-redact finds in the prompts and in tool replies. Tool definitions and schemas are sent as they are, because the model has to use their exact names.
- `expressions` runs the CEL expressions the model writes, so it treats them as hostile: it limits their length, nesting, loop rounds, result and the data they create. The `cel` library has no limit for the last one, so `expressions::created_data` changes the parsed expression to count it.
- `memory` stores its entries as one text, which the library keeps in the consumer's store, or in a map of its own without one. `memory::entries` is the only writer.
- The language libraries write a value JSON doesn't have, such as a date, as `{ "$trypatch": … }`. `expressions::values` lists them, gives expressions the real value and the model a text. A whole number that needs more than 64 bits has to be written as text, because the core would round it.
- Consumers' schemas are only shown to the model. Checking a value with them, running tools and creating errors is the language library's work.
- Options have the names of the JavaScript library's. Error messages don't name options, because each language spells them its own way.

## Rules for a language library

What each step asks for is described in `src/steps/mod.rs`. These rules cover the whole investigation:

- Keep asking for the next step until `Finished` or `Failed`, also after `ApplyOutcome`: memory is updated in the steps after it.
- The library can end an investigation early, such as at a timeout. It then asks for no more steps, gives back the limiter slot and closes the MCP connections.
- The library itself runs the built-in tool `trypatch_builtin_read_call_context`, because only it has the real error and arguments. `conversation::built_in_tools` defines its input, and its output is a text like the one in the prompt, with more room.

## Testing

- `tests/shared_cases.rs` runs [`../spec/`](../spec/README.md) with a simulated language library, once for each provider. It also runs them with replies, options and MCP tools broken at random, which must never panic: `ARBTEST_BUDGET_MS=60000 cargo test broken` searches for a minute.
- `tests/claude.rs` and `tests/openai.rs` check what the shared cases can't see, such as the request itself.
