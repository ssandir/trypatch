//! One failed call, from the prompt to the applied outcome.
mod prompt;

use crate::checked_options::CheckedOptions;
use crate::conversation::Conversation;
use crate::conversation::tools::Toolset;
use crate::memory::{DecidedOutcome, Memory};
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
    let mut reused = None;
    if let Some(memory) = &memory {
        reused = memory.reuse_trusted_entry(&toolset).await?;
    }
    let DecidedOutcome {
        outcome,
        source,
        entry,
    } = match reused {
        Some(reused) => reused,
        None => {
            library.acquire_limiter_slot().await?;
            let decided = decide_in_conversation(
                &library,
                checked_options,
                &toolset,
                memory.as_ref(),
                failed_call,
            )
            .await?;
            // Before the outcome is applied, because a slow result tool shouldn't keep other calls from the model.
            library.release_limiter_slot().await?;
            decided
        }
    };
    let result_tool_error = library.apply_outcome(outcome.clone(), source).await?;
    if let (Some(memory), Some(entry)) = (memory, entry) {
        memory
            .update_entry(&entry, &outcome, result_tool_error)
            .await?;
    }
    Ok(())
}

async fn decide_in_conversation(
    library: &LanguageLibrary,
    checked_options: &CheckedOptions,
    toolset: &Toolset<'_>,
    memory: Option<&Memory<'_>>,
    failed_call: FailedCall,
) -> Result<DecidedOutcome, String> {
    let options = &checked_options.options;
    let system_prompt = options.investigation_behavior.system_prompt.as_deref();
    let mut conversation = Conversation::start(
        library,
        options,
        system_prompt.unwrap_or(DEFAULT_SYSTEM_PROMPT),
        toolset,
    )
    .await?;
    let user_prompt = failed_call.into_user_prompt();
    if let Some(memory) = memory {
        return memory
            .confirm_or_learn(&mut conversation, toolset, &user_prompt)
            .await;
    }
    let answer_schema = &checked_options.answer_schema;
    let answer = conversation.ask_model(&user_prompt, answer_schema).await?;
    Ok(DecidedOutcome {
        outcome: parse_answer(answer, options)?,
        source: OutcomeSource::Investigation,
        entry: None,
    })
}
