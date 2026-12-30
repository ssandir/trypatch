//! What the model can answer an investigation with.
pub mod answer_schema;

use crate::options::Options;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// The language library checks `error_schema`, `input` and `result`, because only it has the consumer's own schemas.
#[expect(
    clippy::enum_variant_names,
    reason = "consumers know the outcome by this name"
)]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Outcome {
    Error {
        explanation: String,
        error: String,
        error_schema: Value,
    },
    ResultTool {
        explanation: String,
        tool_name: String,
        input: Map<String, Value>,
    },
    /// Without a result schema, `result` is a string of JSON, which the language library parses. It doesn't fit when it isn't
    /// valid JSON.
    Result {
        explanation: String,
        result: Value,
    },
    CannotDetermine {
        explanation: String,
        reason: String,
    },
    Uncertain {
        explanation: String,
        reason: String,
    },
    NoApplicableOutcome {
        explanation: String,
        reason: String,
    },
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum OutcomeSource {
    Investigation,
    /// An entry built it, without a request to the provider.
    Memory,
    /// An entry built it, and the model confirmed or adjusted the entry.
    MemoryConfirmation,
}

/// Reads the answer `{ "outcome": … }`.
pub fn parse_answer(answer: Value, options: &Options) -> Result<Outcome, String> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Answer {
        outcome: Value,
    }
    let Answer { outcome } = serde_json::from_value(answer)
        .map_err(|error| format!("Invalid investigation outcome: {error}"))?;
    parse_offered_outcome(outcome, options)
}

/// Fails for an outcome the options don't offer, which a model can still answer when nothing enforces the schema.
pub fn parse_offered_outcome(outcome: Value, options: &Options) -> Result<Outcome, String> {
    let outcome = serde_json::from_value(outcome)
        .map_err(|error| format!("Invalid investigation outcome: {error}"))?;
    if is_offered(&outcome, options) {
        Ok(outcome)
    } else {
        Err("Invalid investigation outcome: the options don't offer it".to_owned())
    }
}

impl Outcome {
    pub fn explanation(&self) -> &str {
        match self {
            Self::Error { explanation, .. }
            | Self::ResultTool { explanation, .. }
            | Self::Result { explanation, .. }
            | Self::CannotDetermine { explanation, .. }
            | Self::Uncertain { explanation, .. }
            | Self::NoApplicableOutcome { explanation, .. } => explanation,
        }
    }

    pub fn with_explanation(mut self, new_explanation: String) -> Self {
        let (Self::Error { explanation, .. }
        | Self::ResultTool { explanation, .. }
        | Self::Result { explanation, .. }
        | Self::CannotDetermine { explanation, .. }
        | Self::Uncertain { explanation, .. }
        | Self::NoApplicableOutcome { explanation, .. }) = &mut self;
        *explanation = new_explanation;
        self
    }
}

fn is_offered(outcome: &Outcome, options: &Options) -> bool {
    let behavior = &options.investigation_behavior;
    match outcome {
        Outcome::Error { error, .. } => options
            .custom_errors
            .iter()
            .any(|custom_error| custom_error.name == *error),
        Outcome::ResultTool { tool_name, .. } => options
            .result_tools
            .iter()
            .any(|tool| tool.name == *tool_name),
        Outcome::Result { .. } => behavior.allow_direct_result_creation,
        Outcome::CannotDetermine { .. } => behavior.allow_cannot_determine,
        Outcome::Uncertain { .. } => behavior.allow_uncertain_result,
        Outcome::NoApplicableOutcome { .. } => behavior.allow_no_applicable_outcome,
    }
}
