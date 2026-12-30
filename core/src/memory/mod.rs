//! Lets the model write down how to recognize a failure and which outcome it gets, and gives later calls that outcome.
mod builder;
mod confirmation;
mod entries;
mod learning;
mod prompts;

use crate::checked_options::CheckedOptions;
use crate::conversation::Conversation;
use crate::conversation::redaction::ConversationRedactor;
use crate::conversation::tools::Toolset;
use crate::expressions::{CallData, CallVariables};
use crate::options::MemoryOptions;
use crate::outcome::{Outcome, OutcomeSource, parse_offered_outcome};
use crate::steps::stepped_investigation::LanguageLibrary;
use builder::{BuildError, Builder, BuilderResult};
use chrono::{DateTime, Utc};
use entries::{EntryFailure, MemoryEntries, MemoryEntry};
use serde_json::{Map, Value};

pub struct DecidedOutcome {
    pub outcome: Outcome,
    pub source: OutcomeSource,
    /// The entry that gave the outcome or was learned from it. `None` when nothing was remembered.
    pub entry: Option<MemoryEntry>,
}

struct BuiltOutcome {
    outcome: Outcome,
    step_results: Map<String, Value>,
}

/// The memory of the function whose call failed, as this one investigation uses it.
pub struct Memory<'a> {
    library: &'a LanguageLibrary,
    checked_options: &'a CheckedOptions,
    memory_options: &'a MemoryOptions,
    entries: MemoryEntries<'a>,
    call_data: CallData,
    call_variables: CallVariables,
    /// Stands in for the current time, which the core can't read.
    call_failed_at: DateTime<Utc>,
}

impl<'a> Memory<'a> {
    pub fn new(
        library: &'a LanguageLibrary,
        checked_options: &'a CheckedOptions,
        memory_options: &'a MemoryOptions,
        call_data: CallData,
        call_failed_at: DateTime<Utc>,
    ) -> Self {
        Self {
            library,
            checked_options,
            memory_options,
            entries: MemoryEntries::new(library, memory_options.namespace.as_deref()),
            call_variables: CallVariables::new(&call_data),
            call_data,
            call_failed_at,
        }
    }

    pub fn call_variables(&self) -> &CallVariables {
        &self.call_variables
    }

    /// The outcome of the first trusted entry that works for the call, without asking the model. `None` when it has to be
    /// asked.
    pub async fn reuse_trusted_entry(
        &self,
        toolset: &Toolset<'_>,
    ) -> Result<Option<DecidedOutcome>, String> {
        // The model never sees what the builder computes here, so nothing in it has to be hidden.
        let mut redactor = ConversationRedactor::new(None)?;
        for entry in self.entries.find_matching(&self.call_variables).await? {
            // The oldest entry that works is the one that counts, so a trusted one after it doesn't.
            if !self.is_trusted(&entry) {
                return Ok(None);
            }
            let built = self
                .build_or_mark_failed(&entry, toolset, &mut redactor)
                .await?;
            if let Some(BuiltOutcome { outcome, .. }) = built {
                return Ok(Some(DecidedOutcome {
                    outcome,
                    source: OutcomeSource::Memory,
                    entry: Some(entry),
                }));
            }
        }
        Ok(None)
    }

    fn is_trusted(&self, entry: &MemoryEntry) -> bool {
        entry.confirmations >= self.memory_options.confirmations_required
    }

    /// Asks the model about the first entry that works for the call, or without one, for a new outcome and entry.
    pub async fn confirm_or_learn(
        &self,
        conversation: &mut Conversation<'_>,
        toolset: &Toolset<'_>,
        user_prompt: &str,
    ) -> Result<DecidedOutcome, String> {
        let matching_entries = self.entries.find_matching(&self.call_variables).await?;
        if !matching_entries.is_empty() {
            // The redactor has to know the call's secrets before a builder encodes one, or it can't hide the encoded text.
            let call_data = self.call_data.error_and_args_as_plain_json();
            conversation.redactor.convert_to_redacted_text(call_data)?;
        }
        for entry in matching_entries {
            let built = self
                .build_or_mark_failed(&entry, toolset, &mut conversation.redactor)
                .await?;
            let Some(built) = built else {
                continue;
            };
            // Other calls can have confirmed the entry while this one waited for its limiter slot.
            if self.is_trusted(&entry) {
                return Ok(DecidedOutcome {
                    outcome: built.outcome,
                    source: OutcomeSource::Memory,
                    entry: Some(entry),
                });
            }
            return self
                .confirm(conversation, toolset, user_prompt, entry, built)
                .await;
        }
        self.investigate_and_learn(conversation, user_prompt).await
    }

    async fn build_or_mark_failed(
        &self,
        entry: &MemoryEntry,
        toolset: &Toolset<'_>,
        redactor: &mut ConversationRedactor,
    ) -> Result<Option<BuiltOutcome>, String> {
        match self.build_outcome(entry, toolset, redactor).await {
            Ok(built) => Ok(Some(built)),
            Err(BuildError::BuilderFailed(message)) => {
                let failure = EntryFailure::BuilderFailed { message };
                self.warn_and_mark_failed(entry, failure).await?;
                Ok(None)
            }
            Err(BuildError::InvestigationFailed(error)) => Err(error),
        }
    }

    async fn build_outcome(
        &self,
        entry: &MemoryEntry,
        toolset: &Toolset<'_>,
        redactor: &mut ConversationRedactor,
    ) -> Result<BuiltOutcome, BuildError> {
        let builder = Builder::compile(&entry.builder).map_err(BuildError::BuilderFailed)?;
        let BuilderResult {
            outcome_without_explanation,
            step_results,
        } = builder
            .build(&self.call_variables, toolset, redactor)
            .await?;
        let outcome = self
            .add_explanation(outcome_without_explanation, &entry.explanation)
            .map_err(BuildError::BuilderFailed)?;
        match self.library.check_outcome(outcome.clone()).await {
            Ok(None) => Ok(BuiltOutcome {
                outcome,
                step_results,
            }),
            Ok(Some(problem)) => Err(BuildError::BuilderFailed(cannot_use(&problem))),
            Err(error) => Err(BuildError::InvestigationFailed(error)),
        }
    }

    /// Call it once the entry's outcome was applied.
    pub async fn update_entry(
        &self,
        entry: &MemoryEntry,
        outcome: &Outcome,
        result_tool_error: Option<String>,
    ) -> Result<(), String> {
        let updated = match (outcome, result_tool_error) {
            (Outcome::ResultTool { tool_name, .. }, Some(message)) => {
                let tool_name = tool_name.clone();
                let failure = EntryFailure::ResultToolFailed { tool_name, message };
                self.warn_and_mark_failed(entry, failure).await
            }
            _ => self.entries.record_match(entry, self.call_failed_at).await,
        };
        // The call already has its outcome, so the investigation can't fail anymore.
        if let Err(error) = updated {
            let message = format!("Memory wasn't updated after its outcome was used: {error}");
            self.library.log_warning(message).await?;
        }
        Ok(())
    }

    async fn warn_and_mark_failed(
        &self,
        entry: &MemoryEntry,
        failure: EntryFailure,
    ) -> Result<(), String> {
        let reason = match &failure {
            EntryFailure::BuilderFailed { message } => format!("its builder failed: {message}"),
            EntryFailure::ResultToolFailed { tool_name, message } => {
                format!("its result tool {tool_name} failed: {message}")
            }
        };
        let message = format!("A memory entry won't be used anymore, because {reason}");
        self.library.log_warning(message).await?;
        self.entries
            .mark_failed(
                entry,
                &self.call_data,
                &self.call_variables,
                self.call_failed_at,
                failure,
            )
            .await
    }

    fn add_explanation(&self, built: Value, explanation: &str) -> Result<Outcome, String> {
        let Value::Object(mut built) = built else {
            return Err(
                r#"The builder must return the outcome as a map, e.g. {"type": "result", "result": ...}"#
                    .to_owned(),
            );
        };
        built.insert("explanation".to_owned(), explanation.into());
        parse_offered_outcome(Value::Object(built), &self.checked_options.options)
            .map_err(|error| cannot_use(&error))
    }
}

fn cannot_use(problem: &str) -> String {
    format!("The builder's result can't be used: {problem}")
}
