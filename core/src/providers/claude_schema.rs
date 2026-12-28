//! Rewrites a JSON Schema with only keywords Claude enforces, because it rejects a request with most of the others:
//! <https://platform.claude.com/docs/en/build-with-claude/structured-outputs/schema-rules>
use serde_json::{Map, Value, json};

// Limits of the models up to Claude 5.5. Later ones have none, but the prompt works there too.
const MAX_OPTIONAL_PROPERTIES: usize = 24;
const MAX_UNIONS: usize = 16;

const ENFORCED_FORMATS: [&str; 10] = [
    "date-time",
    "time",
    "date",
    "duration",
    "email",
    "hostname",
    "uri",
    "ipv4",
    "ipv6",
    "uuid",
];
const ANNOTATIONS: [&str; 10] = [
    "title",
    "description",
    "default",
    "examples",
    "deprecated",
    "readOnly",
    "writeOnly",
    "$comment",
    "discriminator",
    "contentMediaType",
];
/// Constraints the model is told about in the description. The consumer's own schema checks them afterwards.
const DESCRIBED_CONSTRAINTS: [&str; 14] = [
    "format",
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "multipleOf",
    "minLength",
    "maxLength",
    "pattern",
    "minItems",
    "maxItems",
    "uniqueItems",
    "minProperties",
    "maxProperties",
];

/// `None` when Claude can't enforce the schema, such as one for an object with any keys.
pub fn to_enforceable_schema(schema: &Value) -> Option<Value> {
    let mut rewriter = Rewriter::default();
    let enforceable = rewriter.rewrite(schema)?;
    let is_within_limits =
        rewriter.optional_properties <= MAX_OPTIONAL_PROPERTIES && rewriter.unions <= MAX_UNIONS;
    is_within_limits.then_some(enforceable)
}

/// Rewrites schemas and counts what Claude limits. Every method returns `None` for a schema Claude can't enforce.
#[derive(Default)]
struct Rewriter {
    optional_properties: usize,
    unions: usize,
}

impl Rewriter {
    fn rewrite(&mut self, schema: &Value) -> Option<Value> {
        let keywords = schema.as_object()?;
        let mut rewritten = self.rewrite_without_description(keywords)?;
        let description = describe(keywords, rewritten.contains_key("format"));
        if !description.is_empty() {
            rewritten.insert("description".to_owned(), json!(description));
        }
        Some(Value::Object(rewritten))
    }

    fn rewrite_without_description(
        &mut self,
        keywords: &Map<String, Value>,
    ) -> Option<Map<String, Value>> {
        for keyword in ["anyOf", "oneOf"] {
            if let Some(branches) = keywords.get(keyword) {
                let branches = branches.as_array()?.iter();
                let branches = branches
                    .map(|branch| self.rewrite(branch))
                    .collect::<Option<Vec<_>>>()?;
                return has_only(keywords, &[keyword]).then(|| self.union(branches));
            }
        }
        if let Some(values) = allowed_values(keywords) {
            let is_simple = |value: &Value| !value.is_object() && !value.is_array();
            return values
                .iter()
                .all(is_simple)
                .then(|| single_keyword_schema("enum", json!(values)));
        }
        match keywords.get("type")? {
            Value::String(name) => {
                has_only(keywords, type_keywords(name)).then_some(())?;
                self.rewrite_type(name, keywords)
            }
            Value::Array(names) => {
                let names_text = names.iter().filter_map(Value::as_str);
                let own_keywords: Vec<_> = names_text.flat_map(type_keywords).copied().collect();
                has_only(keywords, &own_keywords).then_some(())?;
                let branches = names
                    .iter()
                    .map(|name| Some(Value::Object(self.rewrite_type(name.as_str()?, keywords)?)))
                    .collect::<Option<Vec<_>>>()?;
                Some(self.union(branches))
            }
            _ => None,
        }
    }

    fn union(&mut self, branches: impl IntoIterator<Item = Value>) -> Map<String, Value> {
        self.unions += 1;
        single_keyword_schema("anyOf", branches.into_iter().collect())
    }

    fn rewrite_type(
        &mut self,
        name: &str,
        keywords: &Map<String, Value>,
    ) -> Option<Map<String, Value>> {
        let mut rewritten = single_keyword_schema("type", json!(name));
        match name {
            "object" => rewritten.extend(self.rewrite_properties(keywords)?),
            "array" => {
                let items = self.rewrite(keywords.get("items")?)?;
                rewritten.insert("items".to_owned(), items);
            }
            "string" => {
                let format = keywords.get("format");
                let enforced = format.filter(|format| ENFORCED_FORMATS.iter().any(|f| format == f));
                rewritten.extend(enforced.map(|format| ("format".to_owned(), format.clone())));
            }
            "number" | "integer" | "boolean" | "null" => {}
            _ => return None,
        }
        Some(rewritten)
    }

    fn rewrite_properties(&mut self, keywords: &Map<String, Value>) -> Option<Map<String, Value>> {
        let no_properties = Map::new();
        let properties = match (
            keywords.get("properties"),
            keywords.get("additionalProperties"),
        ) {
            (Some(properties), None | Some(Value::Bool(false))) => properties.as_object()?,
            (None, Some(Value::Bool(false))) => &no_properties,
            // The object can have keys the schema doesn't list, but Claude only writes listed ones.
            _ => return None,
        };
        let required = keywords.get("required").and_then(Value::as_array);
        let is_required =
            |name: &str| required.is_some_and(|required| required.iter().any(|item| item == name));
        // Claude writes properties in this order, and models up to 5.5 can skip an optional one before a required one.
        let (required, optional): (Vec<_>, Vec<_>) =
            properties.iter().partition(|(name, _)| is_required(name));
        self.optional_properties += optional.len();
        let required_names: Vec<_> = required.iter().map(|(name, _)| name).collect();
        let required_names = json!(required_names);
        let rewritten = required
            .into_iter()
            .chain(optional)
            .map(|(name, property)| Some((name.clone(), self.rewrite(property)?)))
            .collect::<Option<Map<_, _>>>()?;
        Some(Map::from_iter([
            ("properties".to_owned(), Value::Object(rewritten)),
            ("required".to_owned(), required_names),
            ("additionalProperties".to_owned(), json!(false)),
        ]))
    }
}

fn type_keywords(name: &str) -> &'static [&'static str] {
    match name {
        "object" => &["type", "properties", "required", "additionalProperties"],
        "array" => &["type", "items"],
        _ => &["type"],
    }
}

fn single_keyword_schema(keyword: &str, value: Value) -> Map<String, Value> {
    Map::from_iter([(keyword.to_owned(), value)])
}

fn has_only(keywords: &Map<String, Value>, allowed: &[&str]) -> bool {
    keywords.keys().map(String::as_str).all(|keyword| {
        allowed.contains(&keyword)
            || ANNOTATIONS.contains(&keyword)
            || DESCRIBED_CONSTRAINTS.contains(&keyword)
    })
}

fn allowed_values(keywords: &Map<String, Value>) -> Option<Vec<Value>> {
    match keywords.get("const") {
        Some(value) => Some(vec![value.clone()]),
        None => keywords.get("enum")?.as_array().cloned(),
    }
}

fn describe(keywords: &Map<String, Value>, is_format_enforced: bool) -> String {
    let own_description = keywords.get("description").and_then(Value::as_str);
    let constraints = keywords.iter().filter(|(keyword, value)| {
        match keyword.as_str() {
            // Schema libraries write the format's own pattern next to it, which adds nothing.
            "format" | "pattern" => !is_format_enforced,
            // The model could read "default: null" as advice.
            "default" => !value.is_null(),
            keyword => DESCRIBED_CONSTRAINTS.contains(&keyword),
        }
    });
    let constraints = constraints.map(|(keyword, value)| format!("{keyword}: {value}"));
    own_description
        .map(str::to_owned)
        .into_iter()
        .chain(constraints)
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn describes_what_claude_cant_enforce() {
        let schema = json!({
            "type": "object",
            "properties": {
                "note": { "type": ["string", "null"], "default": "none", "maxLength": 9 },
                "email": { "type": "string", "format": "email", "pattern": "@" },
                "phone": { "type": "string", "format": "phone", "description": "Work phone." },
                "total": { "type": "number", "minimum": 0, "title": "Money", "description": "With tax." },
                "status": { "const": "open" },
            },
            "required": ["email", "phone", "total", "status"],
        });
        assert_eq!(
            to_enforceable_schema(&schema).unwrap(),
            json!({
                "type": "object",
                "properties": {
                    "email": { "type": "string", "format": "email" },
                    "phone": { "type": "string", "description": "Work phone.\nformat: \"phone\"" },
                    "total": { "type": "number", "description": "With tax.\nminimum: 0" },
                    "status": { "enum": ["open"] },
                    "note": {
                        "anyOf": [{ "type": "string" }, { "type": "null" }],
                        "description": "default: \"none\"\nmaxLength: 9",
                    },
                },
                "required": ["email", "phone", "total", "status"],
                "additionalProperties": false,
            })
        );
    }

    #[test]
    fn writes_optional_properties_after_required_ones() {
        let schema = json!({
            "type": "object",
            "properties": { "note": { "type": "string" }, "price": { "type": "number" } },
            "required": ["price"],
        });
        let enforceable = to_enforceable_schema(&schema).unwrap();
        let names: Vec<_> = enforceable["properties"]
            .as_object()
            .unwrap()
            .keys()
            .collect();
        assert_eq!(names, ["price", "note"]);
    }

    #[test]
    fn finds_nothing_enforceable_in_schemas_claude_rejects_or_answers_wrongly() {
        let optional_properties = |count: usize| {
            let names = (0..count).map(|index| (index.to_string(), json!({ "type": "string" })));
            json!({ "type": "object", "properties": Map::from_iter(names) })
        };
        let unions = |count: usize| {
            let branches = vec![json!({ "type": ["string", "null"] }); count - 1];
            json!({ "anyOf": branches })
        };
        assert!(to_enforceable_schema(&optional_properties(24)).is_some());
        assert!(to_enforceable_schema(&unions(16)).is_some());
        for schema in [
            json!(true),
            json!({}),
            json!({ "type": "object" }),
            json!({ "type": "object", "additionalProperties": { "type": "number" } }),
            json!({ "type": "object", "properties": {}, "additionalProperties": true }),
            json!({ "type": "array" }),
            json!({ "type": "string", "nullable": true }),
            json!({ "type": ["string", "null"], "nullable": true }),
            json!({ "type": "string", "anyOf": [{ "type": "string" }] }),
            json!({ "enum": [{ "price": 1 }] }),
            optional_properties(25),
            unions(17),
        ] {
            assert_eq!(to_enforceable_schema(&schema), None, "{schema}");
        }
    }
}
