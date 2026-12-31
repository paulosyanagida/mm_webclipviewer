//! ADR-16 `workspace-state.json` (schema v1) mirror — the cross-runtime mutable-state
//! contract shared by Desktop (`webclip-core`) and the Single-HTML Workspace mode
//! (`FsWorkspaceBackend`). This module owns the exact serde shape, fail-soft reading,
//! deterministic writing, and content-fingerprint tracking. The fingerprint lives in
//! `state.db` `app_settings` under `workspace_state_sync_state` — deliberately NOT a
//! schema migration (Slice 3.2C: `LATEST_SCHEMA_VERSION` stays 3).

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::catalog::{CatalogFileFingerprint, sha256_hex};
use crate::{CoreError, CoreResult};

pub const WORKSPACE_STATE_FILE_NAME: &str = "workspace-state.json";
pub const WORKSPACE_STATE_SYNC_KEY: &str = "workspace_state_sync_state";

/// Flat collection row mirroring the `collections` table (ADR-16).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspaceCollectionRow {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub sort_order: i64,
    #[serde(default)]
    pub is_system: bool,
}

/// Per-item mutable state row. Every field is always written (explicit null for
/// `trashed_at`) so the mirror is a complete projection, never a partial patch.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspaceItemRow {
    #[serde(default = "default_unsorted")]
    pub collection_id: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default = "default_true")]
    pub unread: bool,
    #[serde(default)]
    pub fav: bool,
    #[serde(default)]
    pub trashed_at: Option<String>,
}

fn default_unsorted() -> String {
    "unsorted".to_string()
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspaceItemLinkRow {
    pub source_id: String,
    pub target_id: String,
    #[serde(default)]
    pub created_at: String,
}

/// The complete schema v1 mirror document.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WorkspaceStateFile {
    pub schema: u32,
    pub updated_at: String,
    #[serde(default)]
    pub collections: Vec<WorkspaceCollectionRow>,
    #[serde(default)]
    pub items: BTreeMap<String, WorkspaceItemRow>,
    #[serde(default)]
    pub item_links: Vec<WorkspaceItemLinkRow>,
}

/// Persisted sync fingerprint — same `(bytes, sha256)` contract as the catalog
/// projection so unchanged warm opens skip every mirror-related read.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspaceStateSyncState {
    pub sha256: String,
    pub bytes: u64,
}

/// Read outcome distinguishing the three cases the open path must treat differently.
#[derive(Debug)]
pub enum WorkspaceStateRead {
    /// File absent — Desktop-owned folders pre-3.2C take the initial-export branch.
    Missing,
    /// File present but unparseable — fail-soft: never crash the open, never touch
    /// `state.db`, and never overwrite the user's bytes with a regenerated mirror.
    Corrupt,
    /// Parsed content plus the exact fingerprint of the bytes read.
    Parsed(Box<WorkspaceStateFile>, CatalogFileFingerprint),
}

/// Reads `workspace-state.json` fail-soft. `is_safe` must implement the workspace's
/// symlink/real-file check; unsafe paths are treated as corrupt (never followed).
pub fn read_workspace_state_file(
    path: &Path,
    is_safe: impl Fn(&Path) -> bool,
) -> CoreResult<WorkspaceStateRead> {
    if !path.exists() {
        return Ok(WorkspaceStateRead::Missing);
    }
    if !is_safe(path) {
        return Ok(WorkspaceStateRead::Corrupt);
    }
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(_) => return Ok(WorkspaceStateRead::Corrupt),
    };
    let fingerprint = CatalogFileFingerprint {
        bytes: bytes.len() as u64,
        sha256: sha256_hex(&bytes),
    };
    let text = match String::from_utf8(bytes) {
        Ok(t) => t,
        Err(_) => return Ok(WorkspaceStateRead::Corrupt),
    };
    match serde_json::from_str::<WorkspaceStateFile>(&text) {
        Ok(file) if file.schema == 1 => Ok(WorkspaceStateRead::Parsed(Box::new(file), fingerprint)),
        _ => Ok(WorkspaceStateRead::Corrupt),
    }
}

/// Serializes the mirror in the same shape the TS writer emits: 2-space pretty JSON
/// with a trailing newline. Byte parity across runtimes is not required (each side
/// fingerprints the bytes it wrote), but keeping one visual format avoids noisy diffs
/// in shared folders.
pub fn serialize_workspace_state(file: &WorkspaceStateFile) -> CoreResult<String> {
    let mut out = serde_json::to_string_pretty(file)
        .map_err(|e| CoreError::InvalidInput(format!("workspace-state serialize failed: {e}")))?;
    out.push('\n');
    Ok(out)
}

/// Fingerprints serialized content exactly as written to disk.
pub fn fingerprint_of_text(text: &str) -> CatalogFileFingerprint {
    CatalogFileFingerprint {
        bytes: text.len() as u64,
        sha256: sha256_hex(text.as_bytes()),
    }
}
