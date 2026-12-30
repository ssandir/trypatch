//! Replaces secrets and personal data with placeholders before the model sees them, and restores them in what it writes.
mod detectors;

pub use detectors::check_redact_options;

use crate::expressions::convert_to_plain_json;
use crate::options::RedactOptions;
use crate::steps::ToolReply;
use detectors::get_or_compile_detectors;
use flare_redact::{Error, Options, Term, Vault};
use serde_json::{Value, json};

/// Uses the same placeholder for the same value throughout one conversation.
pub struct ConversationRedactor {
    /// `None` when redaction is turned off.
    vault: Option<Vault>,
}

impl ConversationRedactor {
    pub fn new(options: Option<&RedactOptions>) -> Result<Self, String> {
        let vault = options.map(create_vault).transpose();
        Ok(Self {
            vault: vault.map_err(describe_error)?,
        })
    }

    pub fn redact_text(&mut self, text: &str) -> Result<String, String> {
        match &mut self.vault {
            Some(vault) => vault.redact_str(text).map_err(describe_error),
            None => Ok(text.to_owned()),
        }
    }

    pub fn redact_tool_reply(&mut self, reply: ToolReply) -> Result<ToolReply, String> {
        match reply {
            ToolReply::Output(output) => {
                let text = self.convert_to_redacted_text(output)?;
                Ok(ToolReply::Output(Value::String(text)))
            }
            ToolReply::Error(message) => self.redact_text(&message).map(ToolReply::Error),
        }
    }

    /// The data as the model sees it. `redact` finds values under names such as `pin`, and `redact_text` finds secrets in the
    /// names themselves.
    pub fn convert_to_redacted_text(&mut self, data: Value) -> Result<String, String> {
        let mut data = convert_to_plain_json(data);
        if let Some(vault) = &mut self.vault {
            data = vault.redact(&data).map_err(describe_error)?;
        }
        match data {
            Value::String(text) => self.redact_text(&text),
            data => self.redact_text(&data.to_string()),
        }
    }

    /// `encoded_text`, or a placeholder for it when `text` has a redacted value in it. Once a value is encoded,
    /// redaction doesn't find it anymore.
    pub fn redact_encoded_text(
        &mut self,
        text: &str,
        encoded_text: String,
    ) -> Result<Value, String> {
        let Some(vault) = &mut self.vault else {
            return Ok(json!(encoded_text));
        };
        let mut redacted_values = vault.entries().into_iter().map(|(_, value)| value);
        if !redacted_values.any(|value| !value.is_empty() && text.contains(&value)) {
            return Ok(json!(encoded_text));
        }
        // flare-redact replaces any text that has this name.
        let mut redacted = vault
            .redact(&json!({ "secret": encoded_text }))
            .map_err(describe_error)?;
        Ok(redacted["secret"].take())
    }

    /// `restore` leaves placeholders in property names, and `restore_str` alone would break JSON inside a string.
    pub fn restore_value(&self, value: Value) -> Result<Value, String> {
        let Some(vault) = &self.vault else {
            return Ok(value);
        };
        let restored_json = vault.restore_str(&vault.restore(&value).to_string());
        serde_json::from_str(&restored_json).map_err(|error| describe_error(error.into()))
    }
}

fn describe_error(error: Error) -> String {
    format!("Redaction failed: {error}")
}

fn create_vault(options: &RedactOptions) -> Result<Vault, Error> {
    let mut only = options.only.clone();
    if !only.is_empty() {
        only.extend(options.patterns.iter().map(|pattern| pattern.id.clone()));
    }
    Vault::new(Options {
        only,
        enable: options.enable.clone(),
        disable: options.disable.clone(),
        allow: options.allow.clone(),
        terms: options.terms.iter().map(Term::new).collect(),
        terms_case_sensitive: options.terms_case_sensitive,
        pack: Some(get_or_compile_detectors(&options.patterns)?),
        ..Options::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn redactor(options: Value) -> ConversationRedactor {
        let options: RedactOptions = serde_json::from_value(options).unwrap();
        ConversationRedactor::new(Some(&options)).unwrap()
    }

    #[test]
    fn restores_everything_it_redacted_in_a_tool_output() {
        let mut redactor = redactor(json!({ "terms": ["the \"big\" one"] }));
        let output = json!({
            "joe@example.com": [{ "pin": "1234" }],
            "customer": "the \"big\" one",
            "json": json!({ "customer": "the \"big\" one" }).to_string(),
        });
        let redacted = redactor.convert_to_redacted_text(output.clone()).unwrap();
        for secret in ["joe@example.com", "1234", "big"] {
            assert!(!redacted.contains(secret), "{secret} in {redacted}");
        }
        let redacted = serde_json::from_str(&redacted).unwrap();
        assert_eq!(redactor.restore_value(redacted).unwrap(), output);
    }

    #[test]
    fn redacts_the_consumers_patterns_along_with_the_selected_detectors() {
        let order_id = json!([{ "id": "order_id", "pattern": "ORD-[0-9]+" }]);
        for (options, expected_placeholders) in [
            (json!({ "patterns": order_id }), ["ORDER_ID", "EMAIL"]),
            (
                json!({ "patterns": order_id, "only": ["email"] }),
                ["ORDER_ID", "EMAIL"],
            ),
            (
                json!({ "patterns": order_id, "disable": ["email"] }),
                ["ORDER_ID", "joe@example.com"],
            ),
        ] {
            let mut redactor = redactor(options);
            let redacted = redactor.redact_text("ORD-12 of joe@example.com").unwrap();
            assert!(!redacted.contains("ORD-12"), "{redacted}");
            for expected in expected_placeholders {
                assert!(redacted.contains(expected), "{expected} not in {redacted}");
            }
        }
    }
}
