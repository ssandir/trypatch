//! What one decorated function remembers. Nothing else writes it.
use super::builder::BuilderSource;
use crate::expressions::CallData;
use crate::shared::json;
use crate::steps::stepped_investigation::LanguageLibrary;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;

/// Raise it when the stored format changes: memory then starts over instead of converting. JavaScript's own format
/// went up to 4.
const STORED_VERSION: u32 = 5;

#[derive(Serialize, Deserialize)]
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
    pub last_matched_at: DateTime<Utc>,
}

#[derive(Default, Deserialize)]
struct StoredEntries {
    entries: Vec<MemoryEntry>,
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

    /// Reads again before it writes, to keep what other calls remembered in the meantime.
    pub async fn remember(&self, entry: MemoryEntry) -> Result<(), String> {
        let mut stored = self.read().await?;
        // At the end, because the first of several entries for the same failure is the one that counts.
        stored.entries.push(entry);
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
        let stored_text = json!({ "version": STORED_VERSION, "entries": stored.entries });
        self.library
            .write_memory(self.store_key.clone(), stored_text.to_string())
            .await
    }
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
