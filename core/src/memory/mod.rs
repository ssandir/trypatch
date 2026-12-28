//! Lets the model write down how to recognize a failure and which outcome it gets, and gives later calls that outcome.
mod builder;
mod confirmation_answer;
mod entries;
mod learning_answer;
mod prompts;

use crate::conversation::Conversation;
use crate::conversation::redaction::ConversationRedactor;
use crate::conversation::tools::Toolset;
use crate::expressions::{CallData, CallVariables, Matcher};
use crate::options::{CheckedOptions, MemoryOptions};
use crate::outcome::{Outcome, OutcomeSource, parse_offered_outcome};
use crate::steps::stepped_investigation::LanguageLibrary;
use builder::{BuildError, Builder, BuilderResult};
use chrono::{DateTime, Utc};
use confirmation_answer::{ConfirmationAnswer, Verdict, build_confirmation_schema};
use entries::{EntryFailure, MemoryEntries, MemoryEntry, accepts_call};
use learning_answer::{LearnedExpressions, LearningAnswer, build_learning_schema};
use prompts::{
    ENTRY_REJECTS_CALL_NOW, confirmation_instructions, expression_retry_prompt,
    learning_instructions,
};
use serde_json::{Map, Value, json};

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
            let call_data = self.call_data.error_and_args_as_plain_json()?;
            conversation.redactor.redact_tool_output(call_data)?;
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

    async fn confirm(
        &self,
        conversation: &mut Conversation<'_>,
        toolset: &Toolset<'_>,
        user_prompt: &str,
        entry: MemoryEntry,
        built: BuiltOutcome,
    ) -> Result<DecidedOutcome, String> {
        let failed_entries = self.entries.find_failed(&self.call_variables).await?;
        let redactor = &mut conversation.redactor;
        let step_results = redactor.redact_tool_output(json!(built.step_results))?;
        let outcome = redactor.redact_tool_output(json!(built.outcome))?;
        let instructions =
            confirmation_instructions(&entry, &step_results, &outcome, &failed_entries)?;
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

    /// The outcome counts even when the model writes no entry, or none that passes its check.
    async fn investigate_and_learn(
        &self,
        conversation: &mut Conversation<'_>,
        user_prompt: &str,
    ) -> Result<DecidedOutcome, String> {
        let failed_entries = self.entries.find_failed(&self.call_variables).await?;
        let learning_instructions = learning_instructions(&failed_entries)?;
        let user_prompt = format!("{user_prompt}\n\n{learning_instructions}");
        let LearningAnswer { outcome, memory } =
            self.ask_to_learn(conversation, &user_prompt).await?;
        let outcome = parse_offered_outcome(outcome, &self.checked_options.options)?;
        let mut decided = DecidedOutcome {
            outcome,
            source: OutcomeSource::Investigation,
            entry: None,
        };
        let Some(learned) = memory else {
            return Ok(decided);
        };
        let outcome = &decided.outcome;
        // This outcome fails when it's applied, so later calls shouldn't get it.
        if self.library.check_outcome(outcome.clone()).await?.is_some() {
            return Ok(decided);
        }
        let learned = self
            .check_or_let_model_fix(conversation, learned, outcome)
            .await?;
        if let Some(LearnedExpressions { matcher, builder }) = learned {
            let entry = MemoryEntry {
                matcher,
                builder,
                confirmations: 1,
                explanation: outcome.explanation().to_owned(),
                first_call: self.call_data.clone(),
                non_matching_calls: Vec::new(),
                remembered_at: self.call_failed_at,
                last_matched_at: self.call_failed_at,
            };
            // Stored before the outcome is applied, so calls that fail meanwhile already find it.
            self.entries.remember(entry.clone()).await?;
            decided.entry = Some(entry);
        }
        Ok(decided)
    }

    async fn ask_to_learn(
        &self,
        conversation: &mut Conversation<'_>,
        user_prompt: &str,
    ) -> Result<LearningAnswer, String> {
        let learning_schema = build_learning_schema(&self.checked_options.answer_schema);
        let answer = conversation
            .ask_model(user_prompt, &learning_schema)
            .await?;
        serde_json::from_value(answer)
            .map_err(|error| format!("Invalid investigation answer: {error}"))
    }

    /// `None` when the model gives up or its last try still fails.
    async fn check_or_let_model_fix(
        &self,
        conversation: &mut Conversation<'_>,
        mut learned: LearnedExpressions,
        outcome: &Outcome,
    ) -> Result<Option<LearnedExpressions>, String> {
        let mut retries_left = self.memory_options.expression_retries;
        while let Err(problem) = self.check_learned(&learned, outcome) {
            if retries_left == 0 {
                let message = format!(
                    "Memory expressions still fail their check, so this failure isn't remembered: {problem}"
                );
                self.library.log_warning(message).await?;
                return Ok(None);
            }
            retries_left -= 1;
            let retry_prompt = expression_retry_prompt(&problem);
            // The first outcome stays, because it's the one that was checked.
            let answer = self.ask_to_learn(conversation, &retry_prompt).await?;
            let Some(fixed) = answer.memory else {
                return Ok(None);
            };
            learned = fixed;
        }
        Ok(Some(learned))
    }

    /// The error is written for the model.
    fn check_learned(
        &self,
        LearnedExpressions { matcher, builder }: &LearnedExpressions,
        outcome: &Outcome,
    ) -> Result<(), String> {
        if !Matcher::compile(matcher)?.accepts(&self.call_variables)? {
            return Err(
                "The matcher returns false for the current call; it must be true for it".to_owned(),
            );
        }
        let built = Builder::compile(builder)?.build_without_tools(&self.call_variables)?;
        let Some(built) = built else {
            return Ok(());
        };
        let built_outcome = self.add_explanation(built.clone(), outcome.explanation())?;
        if built_outcome != *outcome {
            return Err(format!(
                "The builder doesn't reproduce your outcome for the current call; it returned {built}"
            ));
        }
        Ok(())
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

fn cannot_use(problem: &str) -> String {
    format!("The builder's result can't be used: {problem}")
}
