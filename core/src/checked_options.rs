//! Checks a decorated function's options. Not in `options`, because the checks need modules that use the options themselves.
use crate::conversation::built_in_tools::BUILT_IN_TOOL_PREFIX;
use crate::conversation::redaction::check_redact_options;
use crate::options::{InvestigationTool, McpServer, Options};
use crate::outcome::answer_schema::build_answer_schema;
use crate::providers::{check_requests_can_be_written, is_allowed_in_tool_name};
use crate::shared::json;
use serde_json::Value;
use std::collections::HashSet;

/// Options that passed every check, and the schema they give the model's answer.
pub struct CheckedOptions {
    pub options: Options,
    pub answer_schema: Value,
}

impl CheckedOptions {
    pub fn parse(options_json: &str) -> Result<Self, String> {
        let options: Options =
            json::parse(options_json).map_err(|error| format!("Invalid options: {error}"))?;
        let custom_error_names = options.custom_errors.iter().map(|error| &error.name);
        reject_empty_or_repeated_names("custom error", custom_error_names)?;
        let investigation_tool_names = options.investigation_tools.iter().map(|tool| &tool.name);
        reject_empty_or_repeated_names("investigation tool", investigation_tool_names)?;
        reject_built_in_tool_names(&options.investigation_tools)?;
        let mcp_server_names = options.mcp_servers.iter().map(|server| &server.name);
        reject_empty_or_repeated_names("MCP server", mcp_server_names)?;
        reject_unusable_mcp_server_names(&options.mcp_servers)?;
        let result_tool_names = options.result_tools.iter().map(|tool| &tool.name);
        reject_empty_or_repeated_names("result tool", result_tool_names)?;
        if let Some(redact_options) = &options.redact_config {
            let pattern_ids = redact_options.patterns.iter().map(|pattern| &pattern.id);
            reject_empty_or_repeated_names("redaction pattern", pattern_ids)?;
            check_redact_options(redact_options)?;
        }
        if let Some(memory_options) = &options.memory
            && memory_options.confirmations_required == 0
        {
            return Err("Memory needs at least one confirmation".to_owned());
        }
        check_requests_can_be_written(&options.investigation_provider)?;
        Ok(Self {
            answer_schema: build_answer_schema(&options)?,
            options,
        })
    }
}

/// The model picks a tool or an error by its name, and a placeholder shows a redaction pattern's name, so two of one kind
/// can't share one.
fn reject_empty_or_repeated_names<'a>(
    kind: &str,
    names: impl Iterator<Item = &'a String>,
) -> Result<(), String> {
    let mut seen = HashSet::new();
    for name in names {
        if name.trim().is_empty() {
            return Err(format!("Every {kind} needs a non-empty name"));
        }
        if !seen.insert(name) {
            return Err(format!("More than one {kind} is named {name}"));
        }
    }
    Ok(())
}

fn reject_built_in_tool_names(tools: &[InvestigationTool]) -> Result<(), String> {
    for InvestigationTool { name, .. } in tools {
        if name.starts_with(BUILT_IN_TOOL_PREFIX) {
            return Err(format!(
                "The investigation tool name {name} can't start with {BUILT_IN_TOOL_PREFIX}"
            ));
        }
    }
    Ok(())
}

/// The model sees the server's name in front of its tools' names.
fn reject_unusable_mcp_server_names(servers: &[McpServer]) -> Result<(), String> {
    for McpServer { name, .. } in servers {
        if !name.chars().all(is_allowed_in_tool_name) {
            return Err(format!(
                "The MCP server name {name} can only have the characters a-z, A-Z, 0-9, _ and -"
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse_error(changed: Value) -> String {
        let mut options =
            json!({ "investigationProvider": { "provider": "claude", "apiKey": "key" } });
        options
            .as_object_mut()
            .unwrap()
            .extend(changed.as_object().unwrap().clone());
        CheckedOptions::parse(&options.to_string())
            .err()
            .unwrap_or_default()
    }

    #[test]
    fn redacts_unless_turned_off() {
        for (redact_config, is_on) in [("{}", true), (r#"{ "redactConfig": false }"#, false)] {
            let mut options: Value = serde_json::from_str(redact_config).unwrap();
            options["investigationProvider"] = json!({ "provider": "claude", "apiKey": "key" });
            let checked_options = CheckedOptions::parse(&options.to_string()).ok().unwrap();
            assert_eq!(checked_options.options.redact_config.is_some(), is_on);
        }
    }

    #[test]
    fn rejects_options_no_investigation_could_work_with() {
        let no_outcome = json!({ "investigationBehavior": {
            "allowDirectResultCreation": false,
            "allowCannotDetermine": false,
            "allowUncertainResult": false,
            "allowNoApplicableOutcome": false,
        } });
        let tool = json!({ "name": "list_price", "description": "Returns the list price." });
        for (changed, expected) in [
            (json!({}), ""),
            (no_outcome, "AI investigation has no possible outcome"),
            (
                json!({ "investigationProvider": { "provider": "openai", "apiKey": "key\n" } }),
                "Invalid provider options: RequestError: failed to parse header value",
            ),
            (
                json!({ "customErrors": [{ "name": " " }] }),
                "Every custom error needs a non-empty name",
            ),
            (
                json!({ "resultTools": [tool, tool] }),
                "More than one result tool is named list_price",
            ),
            (
                json!({ "investigationTools": [{ "name": "trypatch_builtin_wait", "description": "Waits." }] }),
                "The investigation tool name trypatch_builtin_wait can't start with trypatch_builtin_",
            ),
            (
                json!({ "mcpServers": [{ "name": "my db" }] }),
                "The MCP server name my db can only have the characters a-z, A-Z, 0-9, _ and -",
            ),
            (
                json!({ "redactConfig": { "disable": ["emial"] } }),
                "There is no redaction detector or tag named emial",
            ),
            (
                json!({ "redactConfig": { "patterns": [{ "id": "email", "pattern": "@" }] } }),
                "A redaction pattern can't be named email, like a bundled detector or tag",
            ),
            (
                json!({ "redactConfig": { "patterns": [{ "id": "order_id", "pattern": "[" }] } }),
                "Invalid redaction pattern: flare-redact: detector \"order_id\": unterminated character class",
            ),
            (
                json!({ "memory": { "confirmationsRequired": 0 } }),
                "Memory needs at least one confirmation",
            ),
            (
                json!({ "resultSchema": { "type": "array", "items": { "$ref": "#" } } }),
                "Unsupported schema: reference `#` is circular",
            ),
        ] {
            assert_eq!(parse_error(changed), expected);
        }
    }
}
