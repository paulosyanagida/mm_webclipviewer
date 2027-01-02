//! Typed Raindrop REST v1 API schemas and boundary validation (03-raindrop-sync-spec.md §3).
//!
//! The 12 highlight colors map 1:1 and non-destructively (ADR-01): unknown inbound colors are
//! rejected as validation errors rather than silently coerced, and note text is never truncated
//! implicitly — [`RAINDROP_NOTE_MAX_CHARS`] is the hard contract boundary callers must honor
//! (over-length notes are held back as `note_truncated` conflicts by the sync engine).

use serde::{Deserialize, Serialize};

/// Raindrop bookmark `note` hard upper bound (03-raindrop-sync-spec.md §3, ADR-02).
pub const RAINDROP_NOTE_MAX_CHARS: usize = 10_000;

/// Raindrop bookmark title hard upper bound (03-raindrop-sync-spec.md §3).
pub const RAINDROP_TITLE_MAX_CHARS: usize = 1_000;

/// Raindrop system collection ids: `-1` Unsorted, `-99` Trash, `0` all non-trash.
pub const RAINDROP_COLLECTION_ALL: i64 = 0;
pub const RAINDROP_COLLECTION_UNSORTED: i64 = -1;
pub const RAINDROP_COLLECTION_TRASH: i64 = -99;

/// The canonical 12 highlight colors (ADR-01). Deserialization is strict: any unknown
/// color string fails loudly instead of being crushed into a neighbor color.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HighlightColor {
    Yellow,
    Orange,
    Red,
    Pink,
    Purple,
    Indigo,
    Blue,
    Cyan,
    Teal,
    Green,
    Brown,
    Gray,
}

impl HighlightColor {
    /// Strict constructor — unknown colors are rejected, never coerced (spec §3).
    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "yellow" => Self::Yellow,
            "orange" => Self::Orange,
            "red" => Self::Red,
            "pink" => Self::Pink,
            "purple" => Self::Purple,
            "indigo" => Self::Indigo,
            "blue" => Self::Blue,
            "cyan" => Self::Cyan,
            "teal" => Self::Teal,
            "green" => Self::Green,
            "brown" => Self::Brown,
            "gray" => Self::Gray,
            _ => return None,
        })
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Yellow => "yellow",
            Self::Orange => "orange",
            Self::Red => "red",
            Self::Pink => "pink",
            Self::Purple => "purple",
            Self::Indigo => "indigo",
            Self::Blue => "blue",
            Self::Cyan => "cyan",
            Self::Teal => "teal",
            Self::Green => "green",
            Self::Brown => "brown",
            Self::Gray => "gray",
        }
    }
}

/// One highlight as exchanged over the wire. `note` is the in-highlight note field that
/// round-trips with the local quotation memo (ADR-02). Deletion is expressed upstream by
/// sending `{ "_id": ..., "text": "" }` — see the client.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RaindropHighlight {
    #[serde(rename = "_id", default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default)]
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<HighlightColor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created: Option<String>,
}

/// Raindrop's `_id` key style in nested objects (`{ "$id": 123 }`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct RaindropRef {
    #[serde(rename = "$id")]
    pub id: i64,
}

/// A bookmark ("raindrop") as exchanged over the wire. Unknown inbound fields are ignored;
/// known fields are strictly typed so malformed payloads fail at the boundary instead of
/// propagating half-parsed state into the merge engine.
/// Serialization helper: zero is never a real upstream id — it marks a not-yet-created
/// bookmark, and `POST /raindrop` must omit the key entirely rather than send `"_id": 0`.
fn id_is_zero(id: &i64) -> bool {
    *id == 0
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RaindropBookmark {
    #[serde(rename = "_id", skip_serializing_if = "id_is_zero")]
    pub id: i64,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub link: String,
    #[serde(default)]
    pub excerpt: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub important: bool,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collection: Option<RaindropRef>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub highlights: Vec<RaindropHighlight>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_update: Option<String>,
}

/// Minimal collection shape needed for hierarchy reconciliation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RaindropCollection {
    #[serde(rename = "_id")]
    pub id: i64,
    #[serde(default)]
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<RaindropRef>,
    #[serde(default)]
    pub count: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_update: Option<String>,
}

/// Minimal account profile used for connectivity checks. Never contains credentials.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RaindropUser {
    #[serde(rename = "_id")]
    pub id: i64,
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub full_name: String,
}

/// Standard Raindrop envelope shapes: every response carries `result`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(bound(deserialize = "T: serde::Deserialize<'de>"))]
pub struct ItemsEnvelope<T> {
    #[serde(default)]
    pub result: bool,
    #[serde(default)]
    pub items: Vec<T>,
    #[serde(default)]
    pub count: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(bound(deserialize = "T: serde::Deserialize<'de>"))]
pub struct ItemEnvelope<T> {
    #[serde(default)]
    pub result: bool,
    #[serde(default)]
    pub item: Option<T>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserEnvelope {
    #[serde(default)]
    pub result: bool,
    #[serde(default)]
    pub user: Option<RaindropUser>,
}

/// Uniform access to the envelope-level success flag so the decode boundary can
/// reject `result: false` on every endpoint without per-shape duplication.
pub trait EnvelopeResult {
    fn envelope_result(&self) -> bool;
}

impl EnvelopeResult for UserEnvelope {
    fn envelope_result(&self) -> bool {
        self.result
    }
}

impl<T> EnvelopeResult for ItemsEnvelope<T> {
    fn envelope_result(&self) -> bool {
        self.result
    }
}

impl<T> EnvelopeResult for ItemEnvelope<T> {
    fn envelope_result(&self) -> bool {
        self.result
    }
}

/// Minimal probe for bodied delete responses: only the success flag matters.
#[derive(Debug, Deserialize)]
pub struct ResultOnlyEnvelope {
    #[serde(default)]
    pub result: bool,
}
