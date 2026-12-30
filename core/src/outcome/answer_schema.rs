//! The JSON Schema of the model's answer, `{ "outcome": … }`.
use crate::options::Options;
use serde_json::{Map, Value, json};
use unbinder::{CircularPolicy, dereference_schema_with};

const WHY_CORRECT_VALUE: &str = "why this outcome gives a correct return value for it.";

pub fn build_answer_schema(options: &Options) -> Result<Value, String> {
    let mut outcomes = custom_error_schemas(options)?;
    outcomes.extend(result_tool_schemas(options)?);
    let behavior = &options.investigation_behavior;
    if behavior.allow_direct_result_creation {
        outcomes.push(result_schema(options)?);
    }
    if behavior.allow_cannot_determine {
        outcomes.push(outcome_schema(
            "cannotDetermine",
            Some("There is not enough information to work out a correct return value for this call. Use this instead of fabricating one."),
            "what is missing to work out a correct return value.",
            [("reason", text_schema("Short summary of why no return value could be determined."))],
        ));
    }
    if behavior.allow_uncertain_result {
        outcomes.push(outcome_schema(
            "uncertain",
            Some("A plausible return value exists, but confidence that it is correct is too low to return it. Use this instead of guessing."),
            "what the candidate return value is and why confidence in it is too low.",
            [("reason", text_schema("Short summary of why a return value cannot be determined with sufficient confidence."))],
        ));
    }
    if behavior.allow_no_applicable_outcome {
        outcomes.push(outcome_schema(
            "noApplicableOutcome",
            Some("None of the other available outcomes (result, result tools, custom errors) actually fit this situation."),
            "why none of the other available outcomes fit it.",
            [("reason", text_schema("Short summary of why none of the other available outcomes fit."))],
        ));
    }
    if outcomes.is_empty() {
        return Err("AI investigation has no possible outcome".to_owned());
    }
    let answer_schema = closed_object_schema([("outcome", json!({ "anyOf": outcomes }))]);
    Ok(Value::Object(answer_schema))
}

fn custom_error_schemas(options: &Options) -> Result<Vec<Value>, String> {
    let custom_errors = options.custom_errors.iter();
    custom_errors
        .map(|custom_error| {
            let parameter_schema = custom_error.error_parameter_schema.as_ref();
            Ok(outcome_schema(
                "error",
                custom_error.description.as_deref(),
                "why this error is the right outcome for it.",
                [
                    ("error", json!({ "enum": [custom_error.name] })),
                    (
                        "errorSchema",
                        inline_references(&input_schema(parameter_schema))?,
                    ),
                ],
            ))
        })
        .collect()
}

fn result_tool_schemas(options: &Options) -> Result<Vec<Value>, String> {
    let result_tools = options.result_tools.iter();
    result_tools
        .map(|tool| {
            let description = format!(
                "Call the \"{}\" result tool; its return value is returned in place of the error. Tool description: {}",
                tool.name, tool.description
            );
            Ok(outcome_schema(
                "resultTool",
                Some(&description),
                WHY_CORRECT_VALUE,
                [
                    ("toolName", json!({ "enum": [tool.name] })),
                    (
                        "input",
                        inline_references(&input_schema(tool.parameters.as_ref()))?,
                    ),
                ],
            ))
        })
        .collect()
}

fn result_schema(options: &Options) -> Result<Value, String> {
    let result = match &options.result_schema {
        Some(schema) => inline_references(schema)?,
        None => text_schema(
            "The return value, JSON-encoded. It is parsed as JSON and returned in place of the error.",
        ),
    };
    Ok(outcome_schema(
        "result",
        Some(
            "Return this value in place of the error. It must be a correct return value for this call.",
        ),
        WHY_CORRECT_VALUE,
        [("result", result)],
    ))
}

fn outcome_schema<const COUNT: usize>(
    outcome_type: &str,
    description: Option<&str>,
    what_to_explain: &str,
    payload: [(&str, Value); COUNT],
) -> Value {
    let explanation = text_schema(&format!("Why the call failed, and {what_to_explain}"));
    let common = [
        ("type", json!({ "enum": [outcome_type] })),
        ("explanation", explanation),
    ];
    let mut schema = closed_object_schema(common.into_iter().chain(payload));
    if let Some(description) = description {
        schema.insert("description".to_owned(), json!(description));
    }
    Value::Object(schema)
}

pub fn closed_object_schema<'a>(
    properties: impl IntoIterator<Item = (&'a str, Value)>,
) -> Map<String, Value> {
    let properties: Map<String, Value> = properties
        .into_iter()
        .map(|(name, schema)| (name.to_owned(), schema))
        .collect();
    let required = properties.keys().cloned().collect::<Vec<_>>();
    Map::from_iter([
        ("type".to_owned(), json!("object")),
        ("properties".to_owned(), Value::Object(properties)),
        ("required".to_owned(), json!(required)),
        ("additionalProperties".to_owned(), json!(false)),
    ])
}

pub fn text_schema(description: &str) -> Value {
    json!({ "type": "string", "description": description })
}

pub fn described(description: &str, mut schema: Map<String, Value>) -> Value {
    schema.insert("description".to_owned(), json!(description));
    Value::Object(schema)
}

/// References in a consumer's schema would point at the wrong place inside the answer schema.
fn inline_references(schema: &Value) -> Result<Value, String> {
    let options = unbinder::Options {
        circular: CircularPolicy::Reject,
        ..Default::default()
    };
    let inlined = dereference_schema_with(schema, &options);
    let mut schema = inlined
        .map_err(|error| format!("Unsupported schema: {error}"))?
        .schema;
    if let Some(keywords) = schema.as_object_mut() {
        for keyword in ["$schema", "$id", "$defs", "definitions"] {
            keywords.remove(keyword);
        }
    }
    Ok(schema)
}

fn input_schema(schema: Option<&Value>) -> Value {
    schema
        .cloned()
        .unwrap_or_else(|| Value::Object(closed_object_schema([])))
}
