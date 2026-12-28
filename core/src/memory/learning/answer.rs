//! What the model answers when it should also write an entry: `{ "outcome": …, "memory": … }`.
use crate::memory::builder::{BuilderSource, build_builder_schema};
use crate::outcome::answer_schema::{closed_object_schema, described, text_schema};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LearningAnswer {
    pub outcome: Value,
    /// `None` when the model decided that later calls shouldn't reuse the outcome.
    pub memory: Option<LearnedExpressions>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LearnedExpressions {
    pub matcher: String,
    pub builder: BuilderSource,
}

/// `answer_schema` with the property `memory` added.
pub fn build_learning_schema(answer_schema: &Value) -> Value {
    let learned_expressions = described(
        "A matcher and builder that let later calls failing the same way get this outcome without an investigation.",
        closed_object_schema([
            (
                "matcher",
                text_schema(
                    "CEL bool expression that is true for calls failing the same way as this one, and false otherwise.",
                ),
            ),
            (
                "builder",
                build_builder_schema("Builds this outcome for any call the matcher accepts."),
            ),
        ]),
    );
    let not_reusable = json!({ "type": "null", "description": "This failure should not be reused for later calls." });
    let outcome_schema = answer_schema["properties"]["outcome"].clone();
    Value::Object(closed_object_schema([
        ("outcome", outcome_schema),
        (
            "memory",
            json!({ "anyOf": [learned_expressions, not_reusable] }),
        ),
    ]))
}
