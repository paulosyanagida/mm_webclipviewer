pub mod catalog;
pub mod companion;
pub mod index;
pub mod model;
pub mod patch;
pub mod query;
pub mod raindrop;
pub mod rebuild;
pub mod state;
pub mod svg;
pub mod sync_store;
pub mod workspace;
pub mod workspace_state;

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
    #[error("Database migration failed: {message}")]
    Migration { message: String },
    #[error("System collection 'unsorted' cannot be modified or deleted")]
    ProtectedSystemCollection,
    #[error("Rejected unsafe path outside workspace root: {path}")]
    PathTraversal { path: String },
    #[error("Entity not found: {0}")]
    NotFound(String),
    #[error("Invalid input: {0}")]
    InvalidInput(String),
    #[error("secret store error: {message}")]
    SecretStore { message: String },
}

pub type CoreResult<T> = Result<T, CoreError>;
