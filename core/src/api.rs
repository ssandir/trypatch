//! What the language libraries call. Everything goes in and out as JSON text.
use crate::checked_options::CheckedOptions;
use crate::investigation::investigate;
use crate::shared::json;
use crate::steps::stepped_investigation::SteppedInvestigation;
use serde_json::json;
use std::sync::Arc;

/// The options of one decorated function, shared by all its investigations.
pub struct DecoratedFunction(Arc<CheckedOptions>);

impl DecoratedFunction {
    /// Fails on options that no investigation could work with.
    pub fn new(options_json: &str) -> Result<Self, String> {
        Ok(Self(Arc::new(CheckedOptions::parse(options_json)?)))
    }

    pub fn start_investigation(&self, failed_call_json: &str) -> Result<Investigation, String> {
        let failed_call = json::parse(failed_call_json)
            .map_err(|error| format!("Invalid failed call: {error}"))?;
        let checked_options = Arc::clone(&self.0);
        Ok(Investigation(SteppedInvestigation::new(|library| {
            investigate(library, checked_options, failed_call)
        })))
    }
}

pub struct Investigation(SteppedInvestigation);

impl Investigation {
    /// The next step, given the reply to the last one, or `None` for the first step.
    pub fn next_step(&mut self, reply_json: Option<&str>) -> String {
        json!(self.0.next_step(reply_json)).to_string()
    }
}
