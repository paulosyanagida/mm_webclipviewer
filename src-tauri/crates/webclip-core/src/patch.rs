use serde::{Deserialize, Serialize};

use crate::model::Marker;

/// Deterministic 64-bit FNV-1a hex hash matching `src/core/patch/patchMerge.ts::hashTextDeterministic`
/// byte-for-byte across TypeScript and Rust (ADR-05 / ADR-09).
pub fn hash_text_deterministic(input: &str) -> String {
    let normalized = input.replace("\r\n", "\n");
    let trimmed = normalized.trim();
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    const PRIME: u64 = 0x0000_0100_0000_01b3;
    for byte in trimmed.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(PRIME);
    }
    format!("{hash:016x}")
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebclipPatchItemChange {
    pub item_id: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fav: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unread: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collection: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags_add: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags_remove: Option<Vec<String>>,
    /// Three-state trash field: absent = untouched, `Some(None)` = restore, `Some(Some(ts))` = trash.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trashed_at: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub markers: Option<Vec<Marker>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_note_hash: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebclipPatchOutOfScope {
    pub new_items: usize,
    pub content_items: usize,
    pub removed_items: usize,
    pub structure_changes: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebclipPatch {
    pub schema: u32,
    pub exported_at: String,
    pub base_snapshot_at: String,
    pub source_runtime: String,
    pub items: Vec<WebclipPatchItemChange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub out_of_scope: Option<WebclipPatchOutOfScope>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchConflict {
    pub item_id: String,
    pub field: String,
    pub conflict_file: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchApplyReport {
    pub applied_items: usize,
    pub skipped_items: usize,
    pub updated_markers: usize,
    pub updated_notes: usize,
    pub conflicts: Vec<PatchConflict>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes_empty_ascii_and_japanese_deterministically() {
        // Exact FNV-1a 64-bit offset basis for empty string
        assert_eq!(hash_text_deterministic(""), "cbf29ce484222325");
        assert_eq!(
            hash_text_deterministic("  hello\r\nworld  "),
            hash_text_deterministic("hello\nworld")
        );
        assert_eq!(hash_text_deterministic("日本語メモ").len(), 16);
        assert_eq!(
            hash_text_deterministic("wc-target\u{1f}patch-shared-marker\u{1f}0"),
            "95b6a10130b7d1ea"
        );
    }
}
