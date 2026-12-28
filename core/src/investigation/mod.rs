//! One failed call, from the prompt to the applied outcome.
mod prompt;

use crate::conversation::ask_model;
use crate::options::CheckedOptions;
use crate::outcome::{OutcomeSource, parse_offered_outcome};
use crate::steps::stepped_investigation::LanguageLibrary;
use prompt::{DEFAULT_SYSTEM_PROMPT, FailedCall};
use std::sync::Arc;

pub async fn investigate(
    library: LanguageLibrary,
    checked_options: Arc<CheckedOptions>,
    failed_call: FailedCall,
) -> Result<(), String> {
    let CheckedOptions {
        options,
        answer_schema,
    } = checked_options.as_ref();
    let call_failed_at = failed_call.failed_at();
    let system_prompt = options.investigation_behavior.system_prompt.as_deref();
    let answer = ask_model(
        &library,
        options,
        system_prompt.unwrap_or(DEFAULT_SYSTEM_PROMPT),
        &failed_call.into_user_prompt(),
        answer_schema,
        call_failed_at,
    )
    .await?;
    let outcome = parse_offered_outcome(answer, options)?;
    library
        .apply_outcome(outcome, OutcomeSource::Investigation)
        .await
}
