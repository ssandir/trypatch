//! Asks the model whether an entry is right for a call, and uses its adjustment when it isn't.
mod answer;

use super::builder::{BuildError, Builder};
use super::entries::{MemoryEntry, accepts_call};
use super::prompts::{ENTRY_REJECTS_CALL_NOW, confirmation_instructions};
use super::{BuiltOutcome, DecidedOutcome, Memory};
use crate::conversation::Conversation;
use crate::conversation::tools::Toolset;
use crate::expressions::{CallVariables, Matcher};
use crate::outcome::OutcomeSource;
use answer::{ConfirmationAnswer, Verdict, build_confirmation_schema};
use serde_json::json;

impl Memory<'_> {
    pub(super) async fn confirm(
        &self,
        conversation: &mut Conversation<'_>,
        toolset: &Toolset<'_>,
        user_prompt: &str,
        entry: MemoryEntry,
        built: BuiltOutcome,
    ) -> Result<DecidedOutcome, String> {
        let failed_entries = self.entries.find_failed(&self.call_variables).await?;
        let redactor = &mut conversation.redactor;
        let step_results = redactor.convert_to_redacted_text(json!(built.step_results))?;
        let outcome = redactor.convert_to_redacted_text(json!(built.outcome))?;
        let instructions = confirmation_instructions(
            &self.call_data,
            &entry,
            &step_results,
            &outcome,
            &failed_entries,
        );
        let user_prompt = format!("{user_prompt}\n\n{instructions}");
        let answer = conversation
            .ask_model(&user_prompt, &build_confirmation_schema())
            .await?;
        let ConfirmationAnswer { verdict } = serde_json::from_value(answer)
            .map_err(|error| format!("Invalid confirmation answer: {error}"))?;
        match verdict {
            Verdict::Confirm { explanation } => {
                self.entries.record_confirmation(&entry).await?;
                Ok(DecidedOutcome {
                    outcome: built.outcome.with_explanation(explanation),
                    source: OutcomeSource::MemoryConfirmation,
                    entry: Some(entry),
                })
            }
            Verdict::Adjust {
                matcher: None,
                builder: None,
                ..
            } => Err("The model adjusted a memory entry without changing it".to_owned()),
            Verdict::Adjust {
                explanation,
                matcher,
                builder,
            } => {
                let adjusted = MemoryEntry {
                    matcher: matcher.unwrap_or_else(|| entry.matcher.clone()),
                    builder: builder.unwrap_or_else(|| entry.builder.clone()),
                    confirmations: 1,
                    ..entry.clone()
                };
                self.use_adjusted(conversation, toolset, &entry, adjusted, explanation)
                    .await
            }
        }
    }

    /// Learns a new entry when the adjusted one no longer accepts the call.
    async fn use_adjusted(
        &self,
        conversation: &mut Conversation<'_>,
        toolset: &Toolset<'_>,
        entry: &MemoryEntry,
        mut adjusted: MemoryEntry,
        explanation: String,
    ) -> Result<DecidedOutcome, String> {
        check_adjusted(&adjusted, entry).map_err(|error| cannot_adjust(&error))?;
        if !accepts_call(&adjusted.matcher, &self.call_variables) {
            adjusted.non_matching_calls.push(self.call_data.clone());
            self.replace_or_forget(entry, adjusted).await?;
            return self
                .investigate_and_learn(conversation, ENTRY_REJECTS_CALL_NOW)
                .await;
        }
        // Built before it's stored, so the entry stays as it was when the new builder fails for this call.
        let built = self
            .build_outcome(&adjusted, toolset, &mut conversation.redactor)
            .await;
        let BuiltOutcome { outcome, .. } = built.map_err(|error| match error {
            BuildError::BuilderFailed(error) => cannot_adjust(&error),
            BuildError::InvestigationFailed(error) => error,
        })?;
        self.entries.replace(entry, adjusted.clone()).await?;
        Ok(DecidedOutcome {
            outcome: outcome.with_explanation(explanation),
            source: OutcomeSource::MemoryConfirmation,
            entry: Some(adjusted),
        })
    }

    async fn replace_or_forget(
        &self,
        entry: &MemoryEntry,
        adjusted: MemoryEntry,
    ) -> Result<(), String> {
        let most_calls = self.memory_options.max_non_matching_calls;
        if adjusted.non_matching_calls.len() <= most_calls {
            return self.entries.replace(entry, adjusted).await;
        }
        let message = format!(
            "Forgetting a memory entry, because its matcher wrongly accepted more than {most_calls} calls"
        );
        self.library.log_warning(message).await?;
        self.entries.forget(entry).await
    }
}

/// An adjusted entry still has to be right about the calls it was checked with before.
fn check_adjusted(adjusted: &MemoryEntry, entry: &MemoryEntry) -> Result<(), String> {
    let first_call = CallVariables::new(&entry.first_call);
    if !Matcher::compile(&adjusted.matcher)?.accepts(&first_call)? {
        return Err("the matcher returns false for the first remembered call".to_owned());
    }
    for (index, call_data) in entry.non_matching_calls.iter().enumerate() {
        if accepts_call(&adjusted.matcher, &CallVariables::new(call_data)) {
            let number = index + 1;
            return Err(format!(
                "the matcher returns true for call {number} it must not match"
            ));
        }
    }
    let first_outcome = Builder::compile(&entry.builder)?.build_without_tools(&first_call)?;
    let adjusted_outcome = Builder::compile(&adjusted.builder)?.build_without_tools(&first_call)?;
    if first_outcome.is_some() && adjusted_outcome.is_some() && first_outcome != adjusted_outcome {
        return Err("the builder changes the outcome of the first remembered call".to_owned());
    }
    Ok(())
}

fn cannot_adjust(problem: &str) -> String {
    format!("The model's adjustment of a memory entry can't be used: {problem}")
}
