use crate::expressions::CallData;
use chrono::{DateTime, SecondsFormat, TimeDelta, Utc};
use serde::Deserialize;
use serde_json::Value;

pub const DEFAULT_SYSTEM_PROMPT: &str = "\
A function call in application code threw an error, and you stand in for that call. \
Your outcome decides what the call returns to its caller in place of the error. \
Investigate the error, then choose an outcome from the supplied schema. \
Only return a result or invoke a result tool when that gives a correct return value for this call; \
if neither does, choose one of the other outcomes instead of inventing one. \
Respond with a single JSON object that matches the supplied schema exactly.";

/// The failed call as text for the model. The language library writes `arguments` and `error` the way its language
/// prints them.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FailedCall {
    /// The consumer's own prompt, which replaces the default one.
    user_prompt: Option<String>,
    /// Such as `TypeScript method` or `Python async function`.
    function_kind: String,
    function_name: String,
    started_at: DateTime<Utc>,
    duration_ms: f64,
    repository: Option<String>,
    deployed_commit: Option<String>,
    /// Only when the consumer allows sending it.
    source_code: Option<String>,
    /// What the model should know about the source code, such as that it may be minified.
    source_code_note: Option<String>,
    arguments: String,
    error: String,
    /// The same arguments and error for the expressions memory uses, needed only when memory is on.
    data: Option<FailedCallData>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FailedCallData {
    error: Value,
    /// An array, or an object by parameter name when the language has named arguments.
    args: Value,
}

impl FailedCall {
    pub fn failed_at(&self) -> DateTime<Utc> {
        let duration = TimeDelta::try_milliseconds(self.duration_ms as i64);
        let failed_at = duration.and_then(|duration| self.started_at.checked_add_signed(duration));
        failed_at.unwrap_or(self.started_at)
    }

    /// Takes the data out instead of copying it, so it works only once.
    pub fn take_data(&mut self) -> Result<CallData, String> {
        let FailedCallData { error, args } = self
            .data
            .take()
            .ok_or("The language library sent no data of the failed call, which memory needs")?;
        Ok(CallData {
            function_name: self.function_name.clone(),
            error,
            args,
            started_at: self.started_at,
            duration_ms: self.duration_ms,
        })
    }

    pub fn into_user_prompt(self) -> String {
        match self.user_prompt {
            Some(user_prompt) => user_prompt,
            None => self.default_user_prompt(),
        }
    }

    fn default_user_prompt(&self) -> String {
        let name = &self.function_name;
        let mut lines = vec![
            format!("{}: {name}", self.function_kind),
            format!(
                "Call started at {} and failed after {} ms",
                self.started_at.to_rfc3339_opts(SecondsFormat::Millis, true),
                self.duration_ms
            ),
        ];
        if let Some(repository) = &self.repository {
            lines.push(format!("Repository: {repository}"));
        }
        if let Some(commit) = &self.deployed_commit {
            lines.push(format!("Deployed commit: {commit}"));
        }
        if let Some(source_code) = &self.source_code {
            let heading = match &self.source_code_note {
                Some(note) => format!("Source code ({note})"),
                None => "Source code".to_owned(),
            };
            lines.push(format!("{heading}:\n{source_code}"));
        }
        lines.push(format!("Arguments: {}", self.arguments));
        lines.push(format!("Error:\n{}", self.error));
        lines.push(format!("Your outcome replaces this failed call to {name}."));
        lines.join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn user_prompt(changed: Value) -> String {
        let mut failed_call = json!({
            "functionKind": "TypeScript method",
            "functionName": "PricingService.getQuote",
            "startedAt": "2026-12-24T10:00:00.000Z",
            "durationMs": 12,
            "arguments": "[{ qty: 3 }]",
            "error": "Error: 429",
        });
        failed_call
            .as_object_mut()
            .unwrap()
            .extend(changed.as_object().unwrap().clone());
        let failed_call: FailedCall = serde_json::from_value(failed_call).unwrap();
        failed_call.into_user_prompt()
    }

    #[test]
    fn describes_the_failed_call() {
        assert_eq!(
            user_prompt(json!({
                "repository": "https://github.com/acme/api",
                "deployedCommit": "abc123",
                "sourceCode": "getQuote(order) {}",
                "sourceCodeNote": "it may be minified",
            })),
            "TypeScript method: PricingService.getQuote\n\
            Call started at 2026-12-24T10:00:00.000Z and failed after 12 ms\n\
            Repository: https://github.com/acme/api\n\
            Deployed commit: abc123\n\
            Source code (it may be minified):\n\
            getQuote(order) {}\n\
            Arguments: [{ qty: 3 }]\n\
            Error:\n\
            Error: 429\n\
            Your outcome replaces this failed call to PricingService.getQuote."
        );
    }

    #[test]
    fn sends_only_the_consumers_own_prompt_when_there_is_one() {
        assert_eq!(user_prompt(json!({ "userPrompt": "Fix it." })), "Fix it.");
    }
}
