//! What the model answers when it's asked whether an entry is right for a call: `{ "verdict": … }`.
use super::builder::BuilderSource;
use super::learning_answer::{build_builder_schema, described};
use crate::outcome::answer_schema::{closed_object_schema, text_schema};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfirmationAnswer {
    pub verdict: Verdict,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum Verdict {
    Confirm {
        explanation: String,
    },
    /// `None` keeps the entry's own matcher or builder.
    Adjust {
        explanation: String,
        matcher: Option<String>,
        builder: Option<BuilderSource>,
    },
}

pub fn build_confirmation_schema() -> Value {
    let explanation = text_schema("Why this verdict fits the current call.");
    let confirm = described(
        "The remembered outcome is correct for this call.",
        closed_object_schema([
            ("type", json!({ "enum": ["confirm"] })),
            ("explanation", explanation.clone()),
        ]),
    );
    let matcher = text_schema(
        "Replacement matcher: true for the first remembered call and false for every call the matcher must not match. Make it false for this call when this call fails differently.",
    );
    let builder = build_builder_schema(
        "Replacement builder: keeps the first remembered call's outcome, and builds this call's correct outcome when the matcher still accepts this call.",
    );
    let keep = |kept: &str| json!({ "type": "null", "description": format!("Keep the {kept}.") });
    let adjust = described(
        "The remembered matcher or builder is wrong for this call: replace either or both.",
        closed_object_schema([
            ("type", json!({ "enum": ["adjust"] })),
            ("explanation", explanation),
            ("matcher", json!({ "anyOf": [matcher, keep("matcher")] })),
            ("builder", json!({ "anyOf": [builder, keep("builder")] })),
        ]),
    );
    Value::Object(closed_object_schema([(
        "verdict",
        json!({ "anyOf": [confirm, adjust] }),
    )]))
}
