# Redaction

API keys, tokens, emails and similar are hidden from the AI provider by default. [`redact_config`][AiInvestigation.redact_config] adds your own `terms` and `patterns` or changes which detectors of [flare-redact](https://crates.io/crates/flare-redact) are used, and `redact_config=False` turns redaction off.

<<< ../examples/redaction.py#redaction

## How it works

1. Before the prompt goes to the provider, trypatch replaces the secrets it finds with placeholders.
2. The AI investigates the redacted data.
3. When the AI calls an investigation tool or an MCP tool, placeholders in its arguments are replaced with the real values before the tool runs, and what it returns is redacted before it goes back.
4. Placeholders in the AI's answer are replaced with the real values before your caller gets the value.

## What is not redacted

- Callbacks get the real values: the error and the arguments as they were, and the AI's explanation with the real values in it.
- The explanation is also logged with them, at `INFO` level.
- Descriptions of tools and types are sent as they are.
- To keep a value out of the prompt entirely, use [`sanitize_args`][InvestigationBehavior.sanitize_args].
