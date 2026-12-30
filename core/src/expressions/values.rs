//! Turns JSON into the values expressions compute with, and their results back into JSON.
use crate::shared::json::{self, LARGEST_EXACT_INTEGER, write_whole_numbers_as_integers};
use cel::{Context, ExecutionError};
use chrono::{DateTime, Utc};
use data_encoding::BASE64;
use serde::{Deserialize, Serialize};
use serde_json::{Number, Value, json};
use std::collections::HashMap;

/// The object `{ "$trypatch": … }` stands for a value JSON doesn't have.
const NOT_JSON_KEY: &str = "$trypatch";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum NotJson {
    Timestamp(DateTime<Utc>),
    /// As base64.
    Bytes(String),
}

/// A failed call as memory stores it.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallData {
    pub function_name: String,
    pub error: Value,
    pub args: Value,
    pub started_at: DateTime<Utc>,
    pub duration_ms: f64,
}

impl CallData {
    pub fn error_and_args_as_plain_json(&self) -> Value {
        convert_to_plain_json(json!({ "error": self.error, "args": self.args }))
    }
}

/// What every expression can read about the failed call.
#[derive(Clone)]
pub struct CallVariables(HashMap<&'static str, cel::Value>);

impl CallVariables {
    pub fn new(call_data: &CallData) -> Self {
        let timing = HashMap::from([
            (
                "startedAt",
                cel::Value::Timestamp(call_data.started_at.into()),
            ),
            ("durationMs", call_data.duration_ms.into()),
        ]);
        Self(HashMap::from([
            ("functionName", call_data.function_name.as_str().into()),
            ("error", to_cel(&call_data.error)),
            ("args", to_cel(&call_data.args)),
            ("timing", timing.into()),
        ]))
    }

    pub fn add_to(&self, context: &mut Context) {
        for (name, value) in &self.0 {
            context.add_variable_from_value(*name, value.clone());
        }
    }
}

pub fn to_cel(value: &Value) -> cel::Value {
    match value {
        Value::Null => cel::Value::Null,
        Value::Bool(boolean) => (*boolean).into(),
        Value::Number(number) => number_to_cel(number),
        Value::String(text) => text.as_str().into(),
        Value::Array(items) => items.iter().map(to_cel).collect::<Vec<_>>().into(),
        Value::Object(entries) => {
            if let Some(not_json) = entries.get(NOT_JSON_KEY).and_then(read_not_json) {
                return not_json;
            }
            let entries = entries.iter();
            entries
                .map(|(key, entry)| (key.as_str(), to_cel(entry)))
                .collect::<HashMap<_, _>>()
                .into()
        }
    }
}

/// 3 becomes a double too, because JSON doesn't say which one it is and CEL can't multiply an integer with a double. Only
/// whole numbers that a double could round, such as long ids, stay integers.
fn number_to_cel(number: &Number) -> cel::Value {
    match (number.as_i64(), number.as_u64()) {
        (Some(integer), _) if integer.unsigned_abs() > LARGEST_EXACT_INTEGER => integer.into(),
        (None, Some(integer)) => integer.into(),
        _ => number.as_f64().into(),
    }
}

/// For the model: a date or bytes are text here, as in the first prompt.
pub fn convert_to_plain_json(value: Value) -> Value {
    match value {
        Value::Array(items) => items.into_iter().map(convert_to_plain_json).collect(),
        Value::Object(entries) => {
            let not_json = entries.get(NOT_JSON_KEY).map(NotJson::deserialize);
            match not_json {
                Some(Ok(NotJson::Timestamp(time))) => json!(time),
                Some(Ok(NotJson::Bytes(base64))) => json!(base64),
                _ => entries
                    .into_iter()
                    .map(|(key, entry)| (key, convert_to_plain_json(entry)))
                    .collect(),
            }
        }
        other => other,
    }
}

fn read_not_json(value: &Value) -> Option<cel::Value> {
    match NotJson::deserialize(value).ok()? {
        NotJson::Timestamp(time) => Some(cel::Value::Timestamp(time.into())),
        NotJson::Bytes(base64) => Some(BASE64.decode(base64.as_bytes()).ok()?.into()),
    }
}

/// Dates become text and bytes become base64.
pub fn to_json(value: &cel::Value) -> Result<Value, String> {
    let json = value.json().map_err(|_| {
        let value_type = value.type_of();
        format!("CEL evaluation failed: the result, a {value_type}, can't be written as JSON")
    })?;
    let mut json = write_whole_numbers_as_integers(json);
    // CEL's maps have no order, so the same result would look different every time.
    json.sort_all_objects();
    Ok(json)
}

/// The function `parseJson` for expressions, since servers often send JSON as text, such as an HTTP error's body.
pub fn parse_json(text: cel::Value) -> Result<cel::Value, ExecutionError> {
    json::parse(read_text(&text)?)
        .map(|value: Value| to_cel(&value))
        .map_err(|error| ExecutionError::function_error("parseJson", error))
}

pub fn read_text(value: &cel::Value) -> Result<&str, ExecutionError> {
    match value {
        cel::Value::String(text) => Ok(text),
        other => Err(unexpected_type(other, "string")),
    }
}

/// The library writes the whole value into its own message when a function's parameter has any other type than
/// [`cel::Value`].
pub fn unexpected_type(value: &cel::Value, wanted: &str) -> ExecutionError {
    ExecutionError::UnexpectedType {
        got: value.type_of().to_string(),
        want: wanted.to_owned(),
    }
}
