# Tools

A tool is a function with the [`tool`][tool] decorator. There are two kinds:

- **Investigation tools** ([`investigation_tools`][AiInvestigation.investigation_tools]): the AI calls them while it investigates and reads what they return, which never reaches your caller. They should only read.
- **Result tools** ([`result_tools`][AiInvestigation.result_tools]): the AI picks one as its outcome, with its arguments, and trypatch calls it once the investigation is done. **The caller gets what it returns**, so this is where recovery belongs: retries, fallbacks, cache reads.

<<< ../examples/tools.py#tools

## What the AI knows about a tool

- Its name, its docstring, and its parameters with their types. A tool needs a docstring or a `description`.
- [Schemas](./schemas.md#parameters-of-a-tool) explains how to describe parameters.
- A decorated tool can still be called like the function itself.

## Investigation tools

- The AI can call them over several turns before it picks an outcome. [`max_tool_iterations`][Claude.max_tool_iterations] of the provider limits the turns.
- When one raises an error or gets arguments that don't fit, the AI gets the error and can try something else.
- With redaction on, placeholders in the arguments are replaced with the real values before a tool runs, and what it returns is redacted before the AI sees it. See [Redaction](./redaction.md).
- With [memory](./memory.md), a remembered outcome can call them again for later calls, and no AI reads what they return.

## Result tools

- When one raises an error, the caller gets the original error, unless it's [one that replaces it](./recovery.md#when-there-is-no-value).
- What it returns isn't checked, since it's your code.

## Built-in tools

Unless [`allow_safe_toolbox`][InvestigationBehavior.allow_safe_toolbox] is `False`, the AI also gets tools with names starting with `trypatch_builtin_`. They're never result tools:

- `wait`, such as for a rate limit to reset
- `read_call_context`: reads parts of the error or the arguments the prompt cut short, after `sanitize_args`
- `decode` and `encode`: base64, hex and JWTs (JWTs are only decoded, never verified)
