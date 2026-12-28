//! What one decorated function remembers. Nothing else writes it.
use super::builder::BuilderSource;
use crate::expressions::{CallData, CallVariables, Matcher};
use crate::shared::json;
use crate::steps::stepped_investigation::LanguageLibrary;
use chrono::{DateTime, TimeDelta, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;

/// Raise it when the stored format changes: memory then starts over instead of converting. JavaScript's own format
/// went up to 4.
const STORED_VERSION: u32 = 5;
/// More of them would make the prompt longer without telling the model much more.
const MOST_FAILED_ENTRIES_PER_FAILURE: usize = 3;
/// Every write replaces the whole text, so it can undo what another process wrote at the same time.
const SHORTEST_TIME_BETWEEN_MATCH_RECORDS: TimeDelta = TimeDelta::minutes(1);

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEntry {
    /// CEL that's true for calls failing the same way.
    pub matcher: String,
    pub builder: BuilderSource,
    /// Investigations that agreed with the builder, including the one that wrote it.
    pub confirmations: u32,
    pub explanation: String,
    pub first_call: CallData,
    /// Calls the matcher accepted although they fail differently.
    pub non_matching_calls: Vec<CallData>,
    pub remembered_at: DateTime<Utc>,
    /// Up to a minute behind the latest call that reused the entry.
    pub last_matched_at: DateTime<Utc>,
}

impl MemoryEntry {
    /// An entry with other expressions is another entry, even when it was adjusted from this one.
    fn has_same_expressions(&self, other: &Self) -> bool {
        self.matcher == other.matcher && self.builder == other.builder
    }
}

/// An entry calls no longer reuse. It's kept to show the model, so it doesn't write the same expressions again.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailedEntry {
    pub matcher: String,
    pub builder: BuilderSource,
    pub explanation: String,
    pub first_call: CallData,
    /// The call it was reused for, or `first_call` again when the result tool failed right away.
    pub failed_call: CallData,
    pub failed_at: DateTime<Utc>,
    pub failure: EntryFailure,
}

#[derive(Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum EntryFailure {
    BuilderFailed { message: String },
    ResultToolFailed { tool_name: String, message: String },
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredEntries {
    entries: Vec<MemoryEntry>,
    failed_entries: Vec<FailedEntry>,
}

pub struct MemoryEntries<'a> {
    library: &'a LanguageLibrary,
    store_key: String,
}

impl<'a> MemoryEntries<'a> {
    pub fn new(library: &'a LanguageLibrary, namespace: Option<&str>) -> Self {
        // Without a store each function has its own memory in its process, so nothing has to be kept apart.
        let namespace = namespace.unwrap_or("in-process");
        Self {
            library,
            store_key: format!("trypatch:memory:{namespace}"),
        }
    }

    /// The entries whose matcher accepts the call, the oldest first.
    pub async fn find_matching(
        &self,
        call_variables: &CallVariables,
    ) -> Result<Vec<MemoryEntry>, String> {
        let mut entries = self.read().await?.entries;
        entries.retain(|entry| accepts_call(&entry.matcher, call_variables));
        Ok(entries)
    }

    /// The latest failed entries whose matcher accepts the call.
    pub async fn find_failed(
        &self,
        call_variables: &CallVariables,
    ) -> Result<Vec<FailedEntry>, String> {
        let mut failed_entries = self.read().await?.failed_entries;
        failed_entries.retain(|failed| accepts_call(&failed.matcher, call_variables));
        let older = failed_entries
            .len()
            .saturating_sub(MOST_FAILED_ENTRIES_PER_FAILURE);
        Ok(failed_entries.split_off(older))
    }

    /// Reads again before it writes, to keep what other calls remembered in the meantime.
    pub async fn remember(&self, entry: MemoryEntry) -> Result<(), String> {
        let mut stored = self.read().await?;
        // At the end, because the first of several entries for the same failure is the one that counts.
        stored.entries.push(entry);
        self.write(stored).await
    }

    pub async fn record_match(
        &self,
        entry: &MemoryEntry,
        matched_at: DateTime<Utc>,
    ) -> Result<(), String> {
        if matched_at - entry.last_matched_at < SHORTEST_TIME_BETWEEN_MATCH_RECORDS {
            return Ok(());
        }
        self.change(entry, |stored| stored.last_matched_at = matched_at)
            .await
    }

    pub async fn record_confirmation(&self, entry: &MemoryEntry) -> Result<(), String> {
        self.change(entry, |stored| stored.confirmations += 1).await
    }

    pub async fn replace(
        &self,
        entry: &MemoryEntry,
        replacement: MemoryEntry,
    ) -> Result<(), String> {
        self.change(entry, |stored| *stored = replacement).await
    }

    /// Does nothing when another call replaced or removed the entry in the meantime.
    async fn change(
        &self,
        entry: &MemoryEntry,
        change: impl FnOnce(&mut MemoryEntry),
    ) -> Result<(), String> {
        let mut stored = self.read().await?;
        let mut stored_entries = stored.entries.iter_mut();
        let Some(stored_entry) = stored_entries.find(|stored| stored.has_same_expressions(entry))
        else {
            return Ok(());
        };
        change(stored_entry);
        self.write(stored).await
    }

    pub async fn forget(&self, entry: &MemoryEntry) -> Result<(), String> {
        let mut stored = self.read().await?;
        stored
            .entries
            .retain(|stored| !stored.has_same_expressions(entry));
        self.write(stored).await
    }

    /// Turns the entry into a failed entry, and drops the oldest failed entries for the same failure.
    pub async fn mark_failed(
        &self,
        entry: &MemoryEntry,
        failed_call: &CallData,
        call_variables: &CallVariables,
        failed_at: DateTime<Utc>,
        failure: EntryFailure,
    ) -> Result<(), String> {
        let mut stored = self.read().await?;
        let entries_before = stored.entries.len();
        stored
            .entries
            .retain(|stored| !stored.has_same_expressions(entry));
        // Another call that failed at the same time already marked it.
        if stored.entries.len() == entries_before {
            return Ok(());
        }
        stored.failed_entries.push(FailedEntry {
            matcher: entry.matcher.clone(),
            builder: entry.builder.clone(),
            explanation: entry.explanation.clone(),
            first_call: entry.first_call.clone(),
            failed_call: failed_call.clone(),
            failed_at,
            failure,
        });
        let is_same_failure = |failed: &FailedEntry| accepts_call(&failed.matcher, call_variables);
        let same_failure_count = stored
            .failed_entries
            .iter()
            .filter(|failed| is_same_failure(failed))
            .count();
        let mut left_to_drop = same_failure_count.saturating_sub(MOST_FAILED_ENTRIES_PER_FAILURE);
        stored.failed_entries.retain(|failed| {
            let is_dropped = left_to_drop > 0 && is_same_failure(failed);
            left_to_drop -= usize::from(is_dropped);
            !is_dropped
        });
        self.write(stored).await
    }

    async fn read(&self) -> Result<StoredEntries, String> {
        let stored_text = self.library.read_memory(self.store_key.clone()).await?;
        let Some(stored_text) = stored_text else {
            return Ok(StoredEntries::default());
        };
        match parse_stored_entries(&stored_text) {
            Ok(stored) => Ok(stored),
            Err(error) => {
                let message = format!(
                    "Ignoring unreadable memory stored under {}, which the next change overwrites: {error}",
                    self.store_key
                );
                self.library.log_warning(message).await?;
                Ok(StoredEntries::default())
            }
        }
    }

    async fn write(&self, stored: StoredEntries) -> Result<(), String> {
        let stored_text = json!({
            "version": STORED_VERSION,
            "entries": stored.entries,
            "failedEntries": stored.failed_entries,
        });
        self.library
            .write_memory(self.store_key.clone(), stored_text.to_string())
            .await
    }
}

/// A matcher that fails accepts nothing, so a call never gets an outcome because of a broken expression.
pub fn accepts_call(matcher: &str, call_variables: &CallVariables) -> bool {
    let matcher = Matcher::compile(matcher);
    matcher.is_ok_and(|matcher| matcher.accepts(call_variables) == Ok(true))
}

fn parse_stored_entries(stored_text: &str) -> Result<StoredEntries, String> {
    #[derive(Deserialize)]
    struct StoredVersion {
        version: u32,
    }
    let describe_error = |error: serde_json::Error| error.to_string();
    let StoredVersion { version } = json::parse(stored_text).map_err(describe_error)?;
    if version != STORED_VERSION {
        return Err(format!("it has version {version}, not {STORED_VERSION}"));
    }
    json::parse(stored_text).map_err(describe_error)
}
