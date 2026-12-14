pub mod catalog;
pub mod index;
pub mod model;

use thiserror::Error;

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("Invalid catalog record at line {line}: {message}")]
    InvalidCatalogLine { line: usize, message: String },
}

pub type CoreResult<T> = Result<T, CoreError>;
