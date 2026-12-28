//! One failed call, from the prompt to the applied outcome.
mod prompt;

use crate::conversation::Conversation;
use crate::conversation::tools::Toolset;
use crate::memory::Memory;
use crate::options::CheckedOptions;
use crate::outcome::{OutcomeSource, parse_answer};
use crate::steps::stepped_investigation::LanguageLibrary;
use prompt::{DEFAULT_SYSTEM_PROMPT, FailedCall};
use std::sync::Arc;

pub async fn investigate(
    library: LanguageLibrary,
    checked_options: Arc<CheckedOptions>,
    mut failed_call: FailedCall,
) -> Result<(), String> {
    let checked_options = checked_options.as_ref();
    let options = &checked_options.options;
    let call_failed_at = failed_call.failed_at();
    let memory = match &options.memory {
        Some(memory_options) => Some(Memory::new(
            &library,
            checked_options,
            memory_options,
            failed_call.take_data()?,
            call_failed_at,
        )),
        None => None,
    };
    let call_variables = memory.as_ref().map(Memory::call_variables).cloned();
    let toolset = Toolset::new(&library, options, call_failed_at, call_variables);
    let system_prompt = options.investigation_behavior.system_prompt.as_deref();
    let mut conversation = Conversation::start(
        &library,
        options,
        system_prompt.unwrap_or(DEFAULT_SYSTEM_PROMPT),
        &toolset,
    )
    .await?;
    let user_prompt = failed_call.into_user_prompt();
    let outcome = match memory {
        Some(memory) => {
            memory
                .investigate_and_learn(&mut conversation, &user_prompt)
                .await?
        }
        None => {
            let answer_schema = &checked_options.answer_schema;
            let answer = conversation.ask_model(&user_prompt, answer_schema).await?;
            parse_answer(answer, options)?
        }
    };
    library
        .apply_outcome(outcome, OutcomeSource::Investigation)
        .await
}
