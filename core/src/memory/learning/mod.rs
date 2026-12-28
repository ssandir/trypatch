//! Asks the model for an outcome, and for an entry that gives it to later calls.
mod answer;

use super::builder::Builder;
use super::entries::MemoryEntry;
use super::prompts::{expression_retry_prompt, learning_instructions};
use super::{DecidedOutcome, Memory};
use crate::conversation::Conversation;
use crate::expressions::Matcher;
use crate::outcome::{Outcome, OutcomeSource, parse_offered_outcome};
use answer::{LearnedExpressions, LearningAnswer, build_learning_schema};

impl Memory<'_> {
    /// The outcome counts even when the model writes no entry, or none that passes its check.
    pub(super) async fn investigate_and_learn(
        &self,
        conversation: &mut Conversation<'_>,
        user_prompt: &str,
    ) -> Result<DecidedOutcome, String> {
        let failed_entries = self.entries.find_failed(&self.call_variables).await?;
        let learning_instructions = learning_instructions(&self.call_data, &failed_entries);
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
        let accepted = Matcher::compile(matcher)
            .and_then(|matcher| matcher.accepts(&self.call_variables))
            .map_err(|error| format!("matcher: {error}"))?;
        if !accepted {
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
}
