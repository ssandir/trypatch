//! Runs the CEL expressions the model writes for memory. They can only read the values they're given and compute with
//! them.
mod created_data;
mod values;

pub use values::{CallData, CallVariables, convert_to_plain_json};

use cel::parser::Expression;
use cel::{Context, Env, ExecutionError, RuntimeOptions, extensions};
use created_data::{MOST_CREATED_BYTES, add_counting_functions, rewrite_to_count_created_data};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::sync::{Arc, LazyLock};
use values::{parse_json, to_cel, to_json};

const LONGEST_SOURCE_BYTES: usize = 8_000;
/// The parser uses more stack for every level, and running out of it stops the consumer's whole program. This many
/// levels fit in 512 KB, which is all some threads have.
const DEEPEST_NESTING: u16 = 32;
const MOST_LOOP_ROUNDS: u64 = 20_000;
const LARGEST_RESULT_BYTES: usize = 1_000_000;

static ENVIRONMENT: LazyLock<Result<Arc<Env>, String>> = LazyLock::new(|| {
    let mut environment = Env::stdlib().with_optional_support(false);
    environment
        .add_library(extensions::Strings::default())
        .and_then(|()| environment.add_extension(extensions::bindings))
        .map_err(|error| error.to_string())?;
    environment.set_options(RuntimeOptions::default().with_max_iterations(MOST_LOOP_ROUNDS));
    Ok(Arc::new(environment))
});

/// Decides whether a call fails the same way as the one it was written for.
pub struct Matcher(Expression);

impl Matcher {
    pub fn compile(source: &str) -> Result<Self, String> {
        compile(source).map(Self)
    }

    pub fn accepts(&self, call_variables: &CallVariables) -> Result<bool, String> {
        match evaluate(&self.0, new_context(call_variables)?)? {
            cel::Value::Bool(accepts) => Ok(accepts),
            other => Err(format!(
                "CEL matcher must return a bool, but returned {}",
                other.type_of()
            )),
        }
    }
}

/// Computes an outcome or a value it needs.
pub struct BuilderExpression(Expression);

impl BuilderExpression {
    pub fn compile(source: &str) -> Result<Self, String> {
        compile(source).map(Self)
    }

    /// The expression reads `step_results` as `steps`.
    pub fn evaluate(
        &self,
        call_variables: &CallVariables,
        step_results: &Map<String, Value>,
    ) -> Result<Value, String> {
        let mut context = new_context(call_variables)?;
        let step_results = step_results.iter();
        let steps: HashMap<_, _> = step_results
            .map(|(name, result)| (name.as_str(), to_cel(result)))
            .collect();
        context.add_variable_from_value("steps", steps);
        let result = to_json(&evaluate(&self.0, context)?)?;
        if result.to_string().len() > LARGEST_RESULT_BYTES {
            return Err("CEL evaluation failed: the result is too large".to_owned());
        }
        Ok(result)
    }
}

fn compile(source: &str) -> Result<Expression, String> {
    if source.len() > LONGEST_SOURCE_BYTES {
        return Err(format!(
            "Invalid CEL expression: longer than {LONGEST_SOURCE_BYTES} bytes"
        ));
    }
    let parser = ENVIRONMENT.as_ref()?.parser();
    let mut expression = parser
        .max_recursion_depth(DEEPEST_NESTING)
        .parse(source)
        .map_err(|error| format!("Invalid CEL expression: {error}"))?;
    rewrite_to_count_created_data(&mut expression);
    Ok(expression)
}

fn new_context(call_variables: &CallVariables) -> Result<Context<'static, 'static>, String> {
    let mut context = Context::with_env(Arc::clone(ENVIRONMENT.as_ref()?));
    context
        .add_function("parseJson", parse_json)
        .map_err(|error| error.to_string())?;
    add_counting_functions(&mut context).map_err(|error| error.to_string())?;
    call_variables.add_to(&mut context);
    Ok(context)
}

fn evaluate(expression: &Expression, context: Context) -> Result<cel::Value, String> {
    cel::Value::resolve(expression, &context).map_err(|error| {
        // The library's own messages for these two print the values, which can be the whole error or all arguments.
        let message = match error {
            ExecutionError::UnsupportedBinaryOperator(operator, left, right) => format!(
                "no operator '{operator}' for {} and {}",
                left.type_of(),
                right.type_of()
            ),
            ExecutionError::UnsupportedKeyType(key) => {
                format!("a {} can't be a map's key", key.type_of())
            }
            ExecutionError::Interrupted => {
                format!("the expression creates more than {MOST_CREATED_BYTES} bytes of data")
            }
            other => other.to_string(),
        };
        format!("CEL evaluation failed: {message}")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn call_data() -> CallData {
        CallData {
            function_name: "PricingService.getQuote".to_owned(),
            error: json!({ "name": "HttpError", "status": 429, "body": "{\"wait\": 3}", "code": null }),
            args: json!([{ "qty": 3, "placedAt": { "$trypatch": { "timestamp": "2026-12-24T08:00:00Z" } } }]),
            started_at: "2026-12-24T10:00:00Z".parse().unwrap(),
            duration_ms: 1_200.0,
        }
    }

    fn call_variables() -> CallVariables {
        CallVariables::new(&call_data())
    }

    fn build(source: &str) -> Result<Value, String> {
        let Value::Object(step_results) = json!({ "quote": { "price": 2.5 } }) else {
            unreachable!()
        };
        BuilderExpression::compile(source)?.evaluate(&call_variables(), &step_results)
    }

    fn accepts(source: &str) -> Result<bool, String> {
        Matcher::compile(source)?.accepts(&call_variables())
    }

    #[test]
    fn reads_the_failed_call() {
        for source in [
            "error.status == 429 && error.code == null",
            "functionName == 'PricingService.getQuote'",
            "timing.durationMs > 1000.0",
            "args[0].placedAt == timing.startedAt - duration('2h')",
            "parseJson(error.body).wait == 3",
            "type(error.body) == string",
            "type(error.status) != string && type(error.status) in [string, double]",
        ] {
            assert_eq!(accepts(source), Ok(true), "{source}");
        }
    }

    #[test]
    fn builds_plain_json() {
        for (source, expected) in [
            (
                "{'type': 'result', 'result': {'price': steps.quote.price * args[0].qty}}",
                json!({ "type": "result", "result": { "price": 7.5 } }),
            ),
            // Python tells 6 and 6.0 apart.
            ("args[0].qty * 2.0", json!(6)),
            ("parseJson(error.body).wait * 1000.0", json!(3_000)),
            ("'sku-' + string(int(args[0].qty))", json!("sku-3")),
            ("string(timing.startedAt)", json!("2026-12-24T10:00:00Z")),
            ("'a-b-c'.replace('-', '')", json!("abc")),
            ("'a-b-c'.replace('-', '', 1)", json!("ab-c")),
            ("'a-b-c'.replace('-', '', -1)", json!("abc")),
            ("'a-b-c'.split('-').map(x, x + '!').join()", json!("a!b!c!")),
            ("'a-b-c'.split('-').join('+')", json!("a+b+c")),
            (
                "timing.startedAt + duration('1h')",
                json!("2026-12-24T11:00:00+00:00"),
            ),
        ] {
            assert_eq!(build(source), Ok(expected), "{source}");
        }
    }

    #[test]
    fn keeps_whole_numbers_that_a_double_would_round() {
        let ids = json!({
            "id": 9_007_199_254_740_993_i64,
            "negativeId": -9_007_199_254_740_993_i64,
            "largestId": u64::MAX,
        });
        let call_variables = CallVariables::new(&CallData {
            args: json!([ids]),
            ..call_data()
        });
        let build = |source: &str| {
            BuilderExpression::compile(source)?.evaluate(&call_variables, &Map::new())
        };
        assert_eq!(build("args[0]"), Ok(ids));
        for (source, expected) in [
            ("args[0].id == 9007199254740993", json!(true)),
            ("args[0].id == 9007199254740992", json!(false)),
            ("string(args[0].id)", json!("9007199254740993")),
            ("double(args[0].id) / 2.0 > 1.0", json!(true)),
        ] {
            assert_eq!(build(source), Ok(expected), "{source}");
        }
    }

    #[test]
    fn writes_only_dates_and_bytes_as_text_for_the_model() {
        let not_json = |value: Value| json!({ "$trypatch": value });
        let value = json!({
            "placedAt": [not_json(json!({ "timestamp": "2026-12-24T08:00:00Z" }))],
            "label": not_json(json!({ "bytes": "aGk=" })),
            "id": 9_007_199_254_740_993_i64,
            "unknown": not_json(json!({ "color": "red" })),
        });
        let expected = json!({
            "placedAt": ["2026-12-24T08:00:00Z"],
            "label": "aGk=",
            "id": 9_007_199_254_740_993_i64,
            "unknown": not_json(json!({ "color": "red" })),
        });
        assert_eq!(convert_to_plain_json(value), expected);
    }

    #[test]
    fn says_what_is_wrong_without_showing_the_calls_values() {
        for (source, expected) in [
            (
                "error.name",
                "CEL matcher must return a bool, but returned string",
            ),
            (
                "error.nope == 1",
                "CEL evaluation failed: No such key: nope",
            ),
            (
                "error + 1 == 2",
                "CEL evaluation failed: no operator 'add' for map and int",
            ),
            (
                "size({error: 1}) == 1",
                "CEL evaluation failed: a map can't be a map's key",
            ),
            (
                "[error].join() == ''",
                "CEL evaluation failed: Unexpected type: got 'map', want 'string'",
            ),
            (
                "parseJson(error).wait == 3",
                "CEL evaluation failed: Unexpected type: got 'map', want 'string'",
            ),
            (
                "'a'.replace('a', 'b', error) == ''",
                "CEL evaluation failed: Unexpected type: got 'map', want 'int'",
            ),
            (
                "size(steps) == 0",
                "CEL evaluation failed: Undeclared reference to 'steps'",
            ),
        ] {
            assert_eq!(accepts(source), Err(expected.to_owned()));
        }
        let syntax_error = accepts("error.status ==").unwrap_err();
        assert!(syntax_error.starts_with("Invalid CEL expression: "));
    }

    fn assert_stops_at_every_limit() {
        let nested = format!("{}1{}", "(".repeat(2_000), ")".repeat(2_000));
        let too_many_rounds =
            "size([0,1,2,3,4,5,6,7,8,9].map(a, ".repeat(6) + "1" + &"))".repeat(6);
        let too_long = "1 + ".repeat(3_000) + "1";
        let too_large = "'aaaaaaaaaa'".to_owned() + &".replace('a', 'aaaaaaaaaa')".repeat(6);
        let growing_replacements =
            "'aaaaaaaaaa'".to_owned() + &".replace('a', 'aaaaaaaaaa')".repeat(9);
        let doubled = |doubling: &str| {
            let bindings = format!("cel.bind(a, {doubling}, ").repeat(24);
            format!(
                "cel.bind(a, ['some text'], {bindings}size(a){}",
                ")".repeat(25)
            )
        };
        let thousand_letters = "'a'".to_owned() + &".replace('a', 'aaaaaaaaaa')".repeat(3);
        let long_separator =
            format!("cel.bind(a, {thousand_letters}, a.split('').join(a).split('').join(a))");
        // `exists` ignores errors as long as another item could still make it true.
        let ignored_error = format!("[1, 2].exists(a, a == 2 || size({growing_replacements}) > 0)");
        let hundred_thousand_letters = "'a'".to_owned() + &".replace('a', 'aaaaaaaaaa')".repeat(5);
        let copied_variable = format!(
            "cel.bind(a, {hundred_thousand_letters}.split(''), {}1{}",
            "cel.bind(b, a, ".repeat(25),
            ")".repeat(26)
        );
        let dot_before_function = format!(
            "cel.bind(a, {hundred_thousand_letters}, {thousand_letters}.split('').map(b, size(.string(a))))"
        );
        for (source, expected) in [
            (nested, "Recursion limit of 33 exceeded"),
            (too_many_rounds, "iteration budget of 20000 exceeded"),
            (too_long, "longer than 8000 bytes"),
            (too_large, "the result is too large"),
            (growing_replacements, "creates more than 20000000 bytes"),
            (doubled("a + a"), "creates more than 20000000 bytes"),
            (doubled("[a, a]"), "creates more than 20000000 bytes"),
            (long_separator, "creates more than 20000000 bytes"),
            (ignored_error, "creates more than 20000000 bytes"),
            (copied_variable, "creates more than 20000000 bytes"),
            (dot_before_function, "creates more than 20000000 bytes"),
        ] {
            let error = build(&source).unwrap_err();
            assert!(error.contains(expected), "{error}");
        }
    }

    #[test]
    fn stops_expressions_that_would_use_too_much() {
        // Without optimizations the parser needs far more stack than the limit is meant for.
        let thread = std::thread::Builder::new().stack_size(32 * 1024 * 1024);
        thread
            .spawn(assert_stops_at_every_limit)
            .unwrap()
            .join()
            .unwrap();
    }
}
