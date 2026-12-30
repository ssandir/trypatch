//! Stops an expression that creates too much data. The `cel` library limits loop rounds but not memory, and running out of
//! memory stops the consumer's whole program.
use super::values::{read_text, unexpected_type};
use cel::common::ast::{CallExpr, EntryExpr, Expr, operators};
use cel::common::value::CowVal;
use cel::extractors::This;
use cel::parser::Expression;
use cel::{Context, DeclarationError, ExecutionError, FunctionContext, Value};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

pub const MOST_CREATED_BYTES: usize = 20_000_000;
/// Roughly what a value takes besides its text.
const BYTES_PER_VALUE: usize = 32;

// The model can't write these names itself, because CEL doesn't allow `@` in them.
const COUNT: &str = "@count";
const REPLACE_ALL: &str = "@replaceAll";
const REPLACE_FIRST: &str = "@replaceFirst";
const JOIN: &str = "@join";
const JOIN_WITH_SEPARATOR: &str = "@joinWithSeparator";

type CelFunction = Box<
    dyn for<'context, 'call> Fn(
            &mut FunctionContext<'context, 'call>,
        ) -> Result<CowVal<'context, 'call>, ExecutionError>
        + Send
        + Sync,
>;

/// Changes the expression so that it counts the data it creates. It only works in a context with
/// [`add_counting_functions`].
pub fn rewrite_to_count_created_data(expression: &mut Expression) {
    match &mut expression.expr {
        Expr::Call(call) => {
            if let Some(target) = &mut call.target {
                rewrite_to_count_created_data(target);
            }
            call.args.iter_mut().for_each(rewrite_to_count_created_data);
            count_created_by_call(expression);
        }
        Expr::Select(select) => rewrite_to_count_created_data(&mut select.operand),
        Expr::List(list) => list.elements.iter_mut().for_each(count_whole_value),
        Expr::Map(map) => {
            for entry in &mut map.entries {
                if let EntryExpr::MapEntry(entry) = &mut entry.expr {
                    count_whole_value(&mut entry.key);
                    count_whole_value(&mut entry.value);
                }
            }
        }
        Expr::Comprehension(comprehension) => {
            rewrite_to_count_created_data(&mut comprehension.iter_range);
            count_whole_value(&mut comprehension.accu_init);
            rewrite_to_count_created_data(&mut comprehension.loop_cond);
            rewrite_to_count_created_data(&mut comprehension.loop_step);
            rewrite_to_count_created_data(&mut comprehension.result);
        }
        Expr::Unspecified | Expr::Ident(_) | Expr::Literal(_) | Expr::Struct(_) => {}
    }
}

fn count_created_by_call(expression: &mut Expression) {
    let Expr::Call(call) = &mut expression.expr else {
        return;
    };
    // CEL also finds a function by its name with a dot in front.
    let function_name = call.func_name.trim_start_matches('.');
    // One call of these can already create too much, so our own versions count before they create anything.
    let counting_version = match (function_name, call.args.len()) {
        ("replace", 2) => Some(REPLACE_ALL),
        ("replace", 3) => Some(REPLACE_FIRST),
        ("join", 0) => Some(JOIN),
        ("join", 1) => Some(JOIN_WITH_SEPARATOR),
        _ => None,
    };
    if let Some(counting_version) = counting_version {
        call.func_name = counting_version.to_owned();
        return;
    }
    let is_named_function = function_name.starts_with(char::is_alphabetic);
    let adds = call.func_name == operators::ADD && !adds_to_loop_result(call);
    if is_named_function || adds {
        count_result(expression);
    }
}

/// `map` and `filter` add every item to one list, where only the item is new.
fn adds_to_loop_result(call: &CallExpr) -> bool {
    let first = call.args.first().map(|first| &first.expr);
    matches!(first, Some(Expr::Ident(name)) if name.starts_with('@'))
}

/// A value in a list, a map or `cel.bind` is a copy, even when it's only a variable.
fn count_whole_value(expression: &mut Expression) {
    rewrite_to_count_created_data(expression);
    count_result(expression);
}

fn count_result(expression: &mut Expression) {
    let id = expression.id;
    let call = CallExpr {
        func_name: COUNT.to_owned(),
        target: None,
        args: vec![std::mem::take(expression)],
    };
    *expression = Expression {
        id,
        expr: Expr::Call(call),
    };
}

/// The count starts at zero in every context, so each evaluation needs its own.
pub fn add_counting_functions(context: &mut Context) -> Result<(), DeclarationError> {
    let created_bytes = Arc::new(AtomicUsize::new(0));
    let count = move |bytes: usize| {
        let before = created_bytes.fetch_add(bytes, Ordering::Relaxed);
        if before.saturating_add(bytes) > MOST_CREATED_BYTES {
            // `exists`, `||` and others ignore any other error and go on.
            return Err(ExecutionError::Interrupted);
        }
        Ok(())
    };
    let count_value = count.clone();
    let count_and_return: CelFunction = Box::new(move |function_context| {
        let counted = function_context.args.pop();
        let counted = counted.ok_or_else(|| function_context.error("no value to count"))?;
        count_value(size_in_bytes(&Value::try_from(counted.as_ref())?))?;
        // Not the converted value, because that turns a type such as `string` into text.
        Ok(counted)
    });
    context.add_function(COUNT, count_and_return)?;

    let count_replaced = count.clone();
    let replace = move |This(text): This<Value>, from: Value, to: Value, most: usize| {
        let (text, from, to) = (read_text(&text)?, read_text(&from)?, read_text(&to)?);
        let replaced = text.matches(from).take(most).count();
        count_replaced(text.len().saturating_add(replaced.saturating_mul(to.len())))?;
        Ok(Value::from(text.replacen(from, to, most)))
    };
    let replace_first = replace.clone();
    context.add_function(
        REPLACE_ALL,
        move |text: This<Value>, from: Value, to: Value| replace(text, from, to, usize::MAX),
    )?;
    context.add_function(
        REPLACE_FIRST,
        move |text: This<Value>, from: Value, to: Value, most: Value| {
            let Value::Int(most) = most else {
                return Err(unexpected_type(&most, "int"));
            };
            // A negative number replaces all.
            replace_first(text, from, to, usize::try_from(most).unwrap_or(usize::MAX))
        },
    )?;

    let join = move |This(texts): This<Value>, separator: &Value| {
        let Value::List(texts) = &texts else {
            return Err(unexpected_type(&texts, "list"));
        };
        let texts = texts.iter().map(read_text).collect::<Result<Vec<_>, _>>()?;
        let separator = read_text(separator)?;
        let text_bytes: usize = texts.iter().map(|text| text.len()).sum();
        count(text_bytes.saturating_add(texts.len().saturating_mul(separator.len())))?;
        Ok(Value::from(texts.join(separator)))
    };
    let join_without_separator = join.clone();
    context.add_function(JOIN, move |texts: This<Value>| {
        join_without_separator(texts, &Value::from(""))
    })?;
    context.add_function(
        JOIN_WITH_SEPARATOR,
        move |texts: This<Value>, separator: Value| join(texts, &separator),
    )
}

/// A value that's in a list twice counts twice, because it's also written twice in the result.
fn size_in_bytes(value: &Value) -> usize {
    let content = match value {
        Value::String(text) => text.len(),
        Value::Bytes(bytes) => bytes.len(),
        Value::List(items) => items.iter().map(size_in_bytes).sum(),
        Value::Map(map) => {
            let entries = map.map.iter();
            entries
                .map(|(key, entry)| key.to_string().len() + size_in_bytes(entry))
                .sum()
        }
        _ => 0,
    };
    BYTES_PER_VALUE + content
}
