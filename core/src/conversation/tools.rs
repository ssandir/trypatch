//! Runs the tools the model calls.
use crate::options::InvestigationTool;
use crate::steps::stepped_investigation::LanguageLibrary;
use crate::steps::{ToolCall, ToolReply};

/// One reply for each call, in the same order. A call no tool can run gets an error, so the model can try another.
pub async fn run_tools(
    library: &LanguageLibrary,
    investigation_tools: &[InvestigationTool],
    calls: Vec<ToolCall>,
) -> Result<Vec<ToolReply>, String> {
    // `None` until the library answers the call.
    let mut replies = Vec::new();
    let mut library_calls = Vec::new();
    for call in calls {
        match check_call(investigation_tools, &call) {
            Ok(()) => {
                replies.push(None);
                library_calls.push(call);
            }
            Err(message) => replies.push(Some(ToolReply::Error(message))),
        }
    }
    let mut library_replies = Vec::new().into_iter();
    if !library_calls.is_empty() {
        library_replies = library.run_tools(library_calls).await?.into_iter();
    }
    replies
        .into_iter()
        .map(|reply| reply.or_else(|| library_replies.next()))
        .collect::<Option<_>>()
        .ok_or_else(|| "The language library sent too few tool replies".to_owned())
}

fn check_call(investigation_tools: &[InvestigationTool], call: &ToolCall) -> Result<(), String> {
    let name = &call.name;
    if !investigation_tools.iter().any(|tool| tool.name == *name) {
        return Err(format!("There is no tool named {name}"));
    }
    if !call.input.is_object() {
        return Err(format!("The input for {name} isn't a JSON object"));
    }
    Ok(())
}
