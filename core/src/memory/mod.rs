//! Lets the model write down how to recognize a failure and which outcome it gets.
mod builder;
mod entries;
mod learning_answer;
mod prompts;

use crate::conversation::Conversation;
use crate::expressions::{CallData, CallVariables, Matcher};
use crate::options::{CheckedOptions, MemoryOptions};
use crate::outcome::{Outcome, parse_offered_outcome};
use crate::steps::stepped_investigation::LanguageLibrary;
use builder::Builder;
use chrono::{DateTime, Utc};
use entries::{MemoryEntries, MemoryEntry};
use learning_answer::{LearnedExpressions, LearningAnswer, build_learning_schema};
use prompts::{expression_retry_prompt, learning_instructions};
use serde_json::Value;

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

    /// The outcome counts even when the model writes no entry, or none that passes its check.
    pub async fn investigate_and_learn(
        &self,
        conversation: &mut Conversation<'_>,
        user_prompt: &str,
    ) -> Result<Outcome, String> {
        let user_prompt = format!("{user_prompt}\n\n{}", learning_instructions());
        let LearningAnswer { outcome, memory } =
            self.ask_to_learn(conversation, &user_prompt).await?;
        let outcome = parse_offered_outcome(outcome, &self.checked_options.options)?;
        let Some(learned) = memory else {
            return Ok(outcome);
        };
        // This outcome fails when it's applied, so later calls shouldn't get it.
        if self.library.check_outcome(outcome.clone()).await?.is_some() {
            return Ok(outcome);
        }
        let learned = self
            .check_or_let_model_fix(conversation, learned, &outcome)
            .await?;
        if let Some(LearnedExpressions { matcher, builder }) = learned {
            // Stored before the outcome is applied, so calls that fail meanwhile already find it.
            self.entries
                .remember(MemoryEntry {
                    matcher,
                    builder,
                    confirmations: 1,
                    explanation: outcome.explanation().to_owned(),
                    first_call: self.call_data.clone(),
                    non_matching_calls: Vec::new(),
                    remembered_at: self.call_failed_at,
                    last_matched_at: self.call_failed_at,
                })
                .await?;
        }
        Ok(outcome)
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
            .map_err(|error| format!("The builder's result can't be used: {error}"))
    }
}
