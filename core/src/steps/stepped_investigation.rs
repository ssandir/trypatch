//! An investigation is ordinary async code that each step suspends until the library passes the reply in.
use crate::outcome::{Outcome, OutcomeSource};
use crate::shared::json;
use crate::steps::{
    HttpReply, HttpRequest, LogLevel, McpTool, ReadMemoryReply, Step, ToolCall, ToolReply,
};
use serde::de::DeserializeOwned;
use std::collections::HashMap;
use std::future::poll_fn;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::task::{Context, Poll, Waker};
use std::time::Duration;

#[derive(Default)]
struct StepAndReply {
    step: Option<Step>,
    reply_json: Option<String>,
}

/// The language library as the investigation sees it: asks for a step and waits for the reply.
#[derive(Clone, Default)]
pub struct LanguageLibrary {
    step_and_reply: Arc<Mutex<StepAndReply>>,
}

impl LanguageLibrary {
    pub async fn send_http_request(&self, request: HttpRequest) -> Result<HttpReply, String> {
        self.ask_for(Step::SendHttpRequest(request)).await
    }

    pub async fn wait(&self, delay: Duration) -> Result<(), String> {
        let milliseconds = delay.as_millis();
        self.ask_for(Step::Wait { milliseconds }).await
    }

    pub async fn acquire_limiter_slot(&self) -> Result<(), String> {
        self.ask_for(Step::AcquireLimiterSlot).await
    }

    pub async fn release_limiter_slot(&self) -> Result<(), String> {
        self.ask_for(Step::ReleaseLimiterSlot).await
    }

    pub async fn log_warning(&self, message: String) -> Result<(), String> {
        let level = LogLevel::Warn;
        self.ask_for(Step::Log { level, message }).await
    }

    pub async fn connect_mcp_servers(&self) -> Result<HashMap<String, Vec<McpTool>>, String> {
        self.ask_for(Step::ConnectMcpServers).await
    }

    pub async fn run_tools(&self, calls: Vec<ToolCall>) -> Result<Vec<ToolReply>, String> {
        self.ask_for(Step::RunTools { calls }).await
    }

    pub async fn read_memory(&self, key: String) -> Result<Option<String>, String> {
        match self.ask_for(Step::ReadMemory { key }).await? {
            ReadMemoryReply::Value(value) => Ok(value),
            ReadMemoryReply::Error(error) => Err(format!("Reading memory failed: {error}")),
        }
    }

    pub async fn write_memory(&self, key: String, value: String) -> Result<(), String> {
        match self.ask_for(Step::WriteMemory { key, value }).await? {
            None => Ok(()),
            Some::<String>(error) => Err(format!("Writing memory failed: {error}")),
        }
    }

    /// What's wrong with the outcome's payload, or `None` when it fits the consumer's schemas.
    pub async fn check_outcome(&self, outcome: Outcome) -> Result<Option<String>, String> {
        self.ask_for(Step::CheckOutcome { outcome }).await
    }

    /// Why the outcome's result tool failed, or `None` when it didn't.
    pub async fn apply_outcome(
        &self,
        outcome: Outcome,
        source: OutcomeSource,
    ) -> Result<Option<String>, String> {
        self.ask_for(Step::ApplyOutcome { outcome, source }).await
    }

    async fn ask_for<Reply: DeserializeOwned>(&self, step: Step) -> Result<Reply, String> {
        self.lock_step_and_reply().step = Some(step);
        let reply_json = poll_fn(|_| self.poll_reply_json()).await;
        json::parse(&reply_json)
            .map_err(|error| format!("The language library sent an invalid reply: {error}"))
    }

    /// `Pending` pauses the investigation until the next `next_step` call.
    fn poll_reply_json(&self) -> Poll<String> {
        match self.lock_step_and_reply().reply_json.take() {
            Some(reply_json) => Poll::Ready(reply_json),
            None => Poll::Pending,
        }
    }

    fn lock_step_and_reply(&self) -> MutexGuard<'_, StepAndReply> {
        self.step_and_reply
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }
}

type RunningInvestigation = Pin<Box<dyn Future<Output = Result<(), String>> + Send>>;

/// Runs an investigation from one step to the next.
pub struct SteppedInvestigation {
    library: LanguageLibrary,
    /// `None` once the last step was given out.
    running: Option<RunningInvestigation>,
}

impl SteppedInvestigation {
    pub fn new<Investigating>(start: impl FnOnce(LanguageLibrary) -> Investigating) -> Self
    where
        Investigating: Future<Output = Result<(), String>> + Send + 'static,
    {
        let library = LanguageLibrary::default();
        Self {
            running: Some(Box::pin(start(library.clone()))),
            library,
        }
    }

    pub fn next_step(&mut self, reply_json: Option<&str>) -> Step {
        let Some(running) = &mut self.running else {
            return failed("The investigation has already ended");
        };
        self.library.lock_step_and_reply().reply_json = reply_json.map(str::to_owned);
        let polled = running
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()));
        if polled.is_pending()
            && let Some(step) = self.library.lock_step_and_reply().step.take()
        {
            return step;
        }
        self.running = None;
        match polled {
            Poll::Ready(Ok(())) => Step::Finished,
            Poll::Ready(Err(message)) => Step::Failed { message },
            Poll::Pending => failed("The language library sent no reply to the last step"),
        }
    }
}

fn failed(message: &str) -> Step {
    Step::Failed {
        message: message.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn investigation_sending_one_request() -> SteppedInvestigation {
        SteppedInvestigation::new(|library| async move {
            let request = HttpRequest {
                method: "GET".into(),
                url: String::new(),
                headers: vec![],
                body: String::new(),
            };
            library.send_http_request(request).await.map(|_| ())
        })
    }

    #[test]
    fn stays_ended_after_the_last_step() {
        let mut investigation = investigation_sending_one_request();
        investigation.next_step(None);
        assert_eq!(
            investigation.next_step(Some(r#"{ "noResponse": "offline" }"#)),
            Step::Finished
        );
        assert_eq!(
            investigation.next_step(None),
            failed("The investigation has already ended")
        );
    }

    #[test]
    fn fails_when_the_library_sends_no_reply_or_an_invalid_one() {
        let mut without_reply = investigation_sending_one_request();
        without_reply.next_step(None);
        assert_eq!(
            without_reply.next_step(None),
            failed("The language library sent no reply to the last step")
        );

        let mut with_invalid_reply = investigation_sending_one_request();
        with_invalid_reply.next_step(None);
        let Step::Failed { message } = with_invalid_reply.next_step(Some("{}")) else {
            panic!("an invalid reply must end the investigation");
        };
        assert!(message.starts_with("The language library sent an invalid reply"));
    }
}
