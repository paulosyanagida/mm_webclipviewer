use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClipFormat {
    Html,
    Pdf,
    Image,
    Video,
    Epub,
    Bundle,
}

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
