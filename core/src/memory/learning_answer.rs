//! What the model answers when it should also write an entry: `{ "outcome": …, "memory": … }`.
use super::builder::BuilderSource;
use crate::outcome::answer_schema::{closed_object_schema, text_schema};
use serde::Deserialize;
use serde_json::{Map, Value, json};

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

pub fn build_builder_schema(description: &str) -> Value {
    let name =
        text_schema("Identifier later expressions read the step's result by, as `steps.<name>`.");
    let expression_step = described(
        "Computes a value with CEL.",
        closed_object_schema([
            ("type", json!({ "enum": ["expression"] })),
            ("name", name.clone()),
            (
                "expression",
                text_schema("CEL expression over the call and earlier `steps`."),
            ),
        ]),
    );
    let tool_call_step = described(
        "Calls an investigation tool; its result is the step's result.",
        closed_object_schema([
            ("type", json!({ "enum": ["toolCall"] })),
            ("name", name),
            ("toolName", json!({ "type": "string" })),
            (
                "inputExpression",
                text_schema(
                    "CEL expression over the call and earlier `steps` that evaluates to the tool's input map.",
                ),
            ),
        ]),
    );
    described(
        description,
        closed_object_schema([
            (
                "steps",
                json!({ "type": "array", "items": { "anyOf": [expression_step, tool_call_step] } }),
            ),
            (
                "outcomeExpression",
                text_schema(
                    "CEL expression over the call and `steps` that evaluates to the outcome, without its explanation.",
                ),
            ),
        ]),
    )
}

pub fn described(description: &str, mut schema: Map<String, Value>) -> Value {
    schema.insert("description".to_owned(), json!(description));
    Value::Object(schema)
}
