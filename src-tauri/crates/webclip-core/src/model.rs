use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClipFormat {
    Html,
    Pdf,
    Image,
    Video,
    Epub,
    Bundle,
}

impl ClipFormat {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Html => "html",
            Self::Pdf => "pdf",
            Self::Image => "image",
            Self::Video => "video",
            Self::Epub => "epub",
            Self::Bundle => "bundle",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "html" => Some(Self::Html),
            "pdf" => Some(Self::Pdf),
            "image" => Some(Self::Image),
            "video" => Some(Self::Video),
            "epub" => Some(Self::Epub),
            "bundle" => Some(Self::Bundle),
            _ => None,
        }
    }
}

/// Raindrop.io 12-color canonical palette (ADR-01).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MarkerColor {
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

impl MarkerColor {
    pub const ALL: [Self; 12] = [
        Self::Yellow,
        Self::Orange,
        Self::Red,
        Self::Pink,
        Self::Purple,
        Self::Indigo,
        Self::Blue,
        Self::Cyan,
        Self::Teal,
        Self::Green,
        Self::Brown,
        Self::Gray,
    ];

    pub const fn as_str(self) -> &'static str {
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

    /// Normalizes canonical 12-color names and legacy 4-color aliases (`amber` -> `yellow`, `violet` -> `purple`).
    pub fn normalize(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "yellow" | "amber" => Self::Yellow,
            "orange" => Self::Orange,
            "red" => Self::Red,
            "pink" => Self::Pink,
            "purple" | "violet" => Self::Purple,
            "indigo" => Self::Indigo,
            "blue" => Self::Blue,
            "cyan" => Self::Cyan,
            "teal" => Self::Teal,
            "green" => Self::Green,
            "brown" => Self::Brown,
            "gray" => Self::Gray,
            _ => Self::Yellow,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum SortOption {
    #[default]
    #[serde(rename = "saved-desc")]
    SavedDesc,
    #[serde(rename = "saved-asc")]
    SavedAsc,
    #[serde(rename = "title-asc")]
    TitleAsc,
    #[serde(rename = "title-desc")]
    TitleDesc,
}

/// Content SSOT record in `catalog.jsonl` (02-data-schema.md §3).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogRecord {
    pub schema: u32,
    pub id: String,
    pub title: String,
    pub url: String,
    pub host: String,
    pub format: ClipFormat,
    pub path: String,
    #[serde(default)]
    pub file_stem: String,
    pub saved_at: String,
    pub updated_at: String,
    pub size_bytes: u64,
    pub excerpt: String,
    #[serde(default)]
    pub cover_url: Option<String>,
    #[serde(default)]
    pub cover_path: Option<String>,
    #[serde(default)]
    pub link_only: bool,
    #[serde(default)]
    pub pages: Option<u32>,
    #[serde(default)]
    pub duration_sec: Option<u32>,
    #[serde(default)]
    pub dimensions: Option<String>,
    #[serde(default)]
    pub children: Vec<CatalogBundleChild>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogBundleChild {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub host: String,
    pub file_rel_path: String,
    pub saved_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub size_bytes: u64,
    #[serde(default)]
    pub excerpt: String,
    #[serde(default)]
    pub headings: Vec<String>,
}

/// Frontend/IPC DTOs matching `src/core/types/clip.ts` (camelCase JSON wire format).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionNode {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_system: Option<bool>,
    pub children: Vec<CollectionNode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipItem {
    pub id: String,
    pub title: String,
    pub host: String,
    pub url: String,
    pub format: ClipFormat,
    pub saved: String,
    pub updated: String,
    pub collection: String,
    pub tags: Vec<String>,
    pub unread: bool,
    pub fav: bool,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_stem: Option<String>,
    pub excerpt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cover_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cover_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumb_path: Option<String>,
    pub size: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pages: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dimensions: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link_only: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trashed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trashed_by: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleChild {
    pub id: String,
    pub bundle_id: String,
    pub sort_order: i64,
    pub title: String,
    pub url: String,
    pub host: String,
    pub file_rel_path: String,
    pub excerpt: String,
    pub headings: Vec<String>,
    pub saved: String,
    pub updated: String,
    pub size_bytes: u64,
    pub unread: bool,
    pub fav: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trashed_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Marker {
    pub id: String,
    pub item_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub child_id: Option<String>,
    pub order: f64,
    pub color: MarkerColor,
    pub quote: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub anchor: String,
    pub created: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manual: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListEntry {
    pub item: ClipItem,
    pub quote_count: u64,
    pub has_note: bool,
    pub match_reason: String,
    pub match_snippet: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ListQuery {
    pub nav: String,
    pub search: String,
    #[serde(default)]
    pub sort: SortOption,
    #[serde(default)]
    pub formats: Option<Vec<ClipFormat>>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(default)]
    pub colors: Option<Vec<MarkerColor>>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub offset: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NavCounts {
    pub all: u64,
    pub unread: u64,
    pub fav: u64,
    pub noted: u64,
    pub trash: u64,
    pub collections: BTreeMap<String, u64>,
    pub tags: BTreeMap<String, u64>,
    pub colors: BTreeMap<String, u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexDocument {
    pub item_id: String,
    pub title: String,
    pub url: String,
    pub quotes: String,
    pub note: String,
    pub body: String,
    pub tags: String,
    pub excerpt: String,
    pub content_hash: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SearchHit {
    pub item_id: String,
    pub score: f64,
}

pub fn format_size_bytes(bytes: u64) -> String {
    if bytes == 0 {
        return "—".into();
    }
    const KB: f64 = 1024.0;
    const MB: f64 = KB * 1024.0;
    let b = bytes as f64;
    if b >= MB {
        format!("{:.1} MB", b / MB)
    } else if b >= KB {
        format!("{} KB", (b / KB).round() as u64)
    } else {
        format!("{bytes} B")
    }
}

pub fn format_duration_sec(sec: u32) -> String {
    let mins = sec / 60;
    let rem = sec % 60;
    format!("{mins}:{rem:02}")
}
