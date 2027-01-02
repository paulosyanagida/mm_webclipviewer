//! Pure 3-way merge logic for the bidirectional sync engine (03-raindrop-sync-spec.md §5).
//!
//! Everything in this module is IO-free and deterministically testable: snapshot shapes,
//! canonical normalization, and the per-field merge decision. The sync engine translates
//! these decisions into catalog/state/companion writes or conflict rows.

use serde::{Deserialize, Serialize};

/// One highlight inside the base snapshot. Identity for upstream deletion tracking is
/// `remote_id`; equality for merge purposes is content-based (text/color/note) because
/// content is what the user sees and edits — ids are sync-internal tracking only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseHighlight {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_id: Option<String>,
    pub text: String,
    pub color: String,
    #[serde(default)]
    pub note: String,
}

impl BaseHighlight {
    /// Content-only canonical key used for set equality: the remote id is deliberately
    /// excluded — a re-created highlight with identical user-visible content is the same
    /// highlight for merge purposes.
    pub fn content_key(&self) -> String {
        // Unit separators cannot appear in user content positions meaningfully and keep
        // the key unambiguous without length-prefix plumbing.
        format!(
            "{}\u{1f}{}\u{1f}{}",
            self.text,
            self.color.to_ascii_lowercase(),
            self.note
        )
    }
}

/// The last-synced field baseline persisted in `items.sync_base_json`. Every value is
/// stored in canonical normalized form so equality is byte-stable across runtimes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncBaseSnapshot {
    pub title: String,
    pub url: String,
    /// Remote collection identity (`-1` = Unsorted) — comparisons happen in the remote
    /// id space because that is the only space both sides can express losslessly.
    pub collection_raindrop_id: i64,
    /// Sorted + deduped + empties-removed.
    pub tags: Vec<String>,
    pub fav: bool,
    /// Note body without the on-disk H1 header, trailing whitespace normalized away.
    pub note: String,
    pub trashed: bool,
    /// Content-canonical sorted set — order of creation is not a merge dimension.
    pub highlights: Vec<BaseHighlight>,
}

/// Canonicalize a tag set: trim, drop empties, dedupe, sort ascending.
pub fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut out: Vec<String> = tags
        .iter()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .collect();
    out.sort();
    out.dedup();
    out
}

/// Canonicalize note text for comparison: trailing whitespace differences between the
/// disk format and the upstream plain field must never produce phantom divergences.
pub fn normalize_note(body: &str) -> String {
    body.trim_end().to_string()
}

/// Canonicalize a highlight set for equality comparison: content-keyed, sorted.
pub fn normalize_highlights(highlights: &[BaseHighlight]) -> Vec<String> {
    let mut keys: Vec<String> = highlights.iter().map(BaseHighlight::content_key).collect();
    keys.sort();
    keys
}

/// Per-field 3-way decision. The type parameter is irrelevant to the decision itself —
/// equality of the three witnesses decides everything — so the outcome is a plain enum
/// and callers supply the values they already hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldMerge {
    /// `local == base && remote != base` — adopt the remote value locally.
    AdoptRemote,
    /// `local != base && remote == base` — the local value is a pending local change;
    /// keep it (Push will carry it upstream).
    KeepLocal,
    /// `local == remote` (including both unchanged) — converged; just advance the base.
    Converged,
    /// Both sides diverged from base differently — quarantine, never overwrite.
    Conflict,
}

/// The single decision rule of the sync engine (03-raindrop-sync-spec.md §5 step 2).
pub fn merge_field<T: PartialEq>(base: &T, local: &T, remote: &T) -> FieldMerge {
    if local == remote {
        return FieldMerge::Converged;
    }
    let local_changed = local != base;
    let remote_changed = remote != base;
    match (local_changed, remote_changed) {
        (false, true) => FieldMerge::AdoptRemote,
        (true, false) => FieldMerge::KeepLocal,
        (false, false) => FieldMerge::Converged,
        (true, true) => FieldMerge::Conflict,
    }
}

/// Item-level field identifiers used for conflict rows and reporting. String values
/// match the `sync_conflicts.field_name` contract consumed by the resolution API.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncField {
    Title,
    Url,
    Collection,
    Tags,
    Fav,
    Note,
    Trashed,
    Highlights,
}

impl SyncField {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Title => "title",
            Self::Url => "url",
            Self::Collection => "collection",
            Self::Tags => "tags",
            Self::Fav => "fav",
            Self::Note => "note",
            Self::Trashed => "trashed",
            Self::Highlights => "highlights",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_rule_truth_table() {
        // converged — all three equal
        assert_eq!(
            merge_field(&"a", &"a", &"a"),
            FieldMerge::Converged,
            "unchanged everywhere"
        );
        // converged — both sides changed to the same value independently
        assert_eq!(
            merge_field(&"a", &"b", &"b"),
            FieldMerge::Converged,
            "independent identical edits converge"
        );
        // adopt remote — only the remote side moved
        assert_eq!(merge_field(&"a", &"a", &"b"), FieldMerge::AdoptRemote);
        // keep local — only the local side moved
        assert_eq!(merge_field(&"a", &"b", &"a"), FieldMerge::KeepLocal);
        // conflict — both moved differently
        assert_eq!(merge_field(&"a", &"b", &"c"), FieldMerge::Conflict);
    }

    #[test]
    fn tags_normalize_sort_dedupe_trim() {
        let tags = normalize_tags(&[
            " beta ".into(),
            "alpha".into(),
            "".into(),
            "beta".into(),
            "  ".into(),
        ]);
        assert_eq!(tags, vec!["alpha".to_string(), "beta".to_string()]);
    }

    #[test]
    fn note_normalization_strips_trailing_whitespace_only() {
        assert_eq!(normalize_note("body\n\n"), "body");
        assert_eq!(normalize_note("body"), "body");
        assert_eq!(normalize_note("  leading kept\n"), "  leading kept");
        assert_eq!(normalize_note(""), "");
    }

    #[test]
    fn highlight_content_key_ignores_remote_identity() {
        let a = BaseHighlight {
            remote_id: Some("hl-1".into()),
            text: "quote".into(),
            color: "indigo".into(),
            note: "memo".into(),
        };
        let b = BaseHighlight {
            remote_id: None,
            text: "quote".into(),
            color: "INDIGO".into(),
            note: "memo".into(),
        };
        assert_eq!(
            a.content_key(),
            b.content_key(),
            "identity and color case are not merge dimensions"
        );
    }

    #[test]
    fn highlight_set_normalization_is_order_independent() {
        let h1 = BaseHighlight {
            remote_id: None,
            text: "a".into(),
            color: "blue".into(),
            note: String::new(),
        };
        let h2 = BaseHighlight {
            remote_id: None,
            text: "b".into(),
            color: "red".into(),
            note: String::new(),
        };
        assert_eq!(
            normalize_highlights(&[h1.clone(), h2.clone()]),
            normalize_highlights(&[h2, h1]),
        );
    }
}
