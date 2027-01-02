use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use rusqlite::trace::{TraceEvent, TraceEventCodes};
use rusqlite::types::Value;
use rusqlite::{
    Connection, OpenFlags, OptionalExtension, TransactionBehavior, params, params_from_iter,
};
use serde::{Deserialize, Serialize};

use crate::catalog::CatalogFileFingerprint;
use crate::index::normalize_search_text;
use crate::model::{
    AppSettings, BundleChild, CatalogRecord, ClipFormat, ClipItem, CollectionNode, ItemLinkRef,
    ItemLinksData, Marker, MarkerColor, NavCounts, SortOption, format_duration_sec,
    format_size_bytes,
};
use crate::query::compare_natural;
use crate::workspace_state::{
    WORKSPACE_STATE_SYNC_KEY, WorkspaceCollectionRow, WorkspaceItemLinkRow, WorkspaceItemRow,
    WorkspaceStateFile, WorkspaceStateSyncState,
};
use crate::{CoreError, CoreResult};

/// Persisted cryptographic fingerprint of the last `catalog.jsonl` full projection into `state.db`
/// (stored under internal `app_settings` key `catalog_projection_state`, Slice 2E).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogProjectionState {
    pub sha256: String,
    pub bytes: u64,
    pub item_count: u64,
    pub child_count: u64,
}

/// Diagnostic SQL statement counters (Slice 1C). Counting is disabled by default so the
/// trace hook costs one atomic load per statement in production; benchmarks and regression
/// tests enable it explicitly. The counters are process-global because `sqlite3_trace_v2`
/// accepts only plain function pointers, so tests that assert exact counts must serialize.
static SQL_STATEMENT_COUNT: AtomicU64 = AtomicU64::new(0);
static SQL_COUNTING_ENABLED: AtomicBool = AtomicBool::new(false);

fn trace_statement_counter(event: TraceEvent<'_>) {
    if matches!(event, TraceEvent::Stmt(..)) && SQL_COUNTING_ENABLED.load(Ordering::Relaxed) {
        SQL_STATEMENT_COUNT.fetch_add(1, Ordering::Relaxed);
    }
}

/// Enables or disables process-global SQL statement counting (diagnostics, Slice 1C).
pub fn set_sql_statement_counting_enabled(enabled: bool) {
    SQL_COUNTING_ENABLED.store(enabled, Ordering::Relaxed);
}

/// Returns the number of SQLite statements executed since the last reset while counting
/// was enabled.
pub fn sql_statement_count() -> u64 {
    SQL_STATEMENT_COUNT.load(Ordering::Relaxed)
}

/// Resets the process-global SQL statement counter to zero.
pub fn reset_sql_statement_count() {
    SQL_STATEMENT_COUNT.store(0, Ordering::Relaxed);
}

pub const LATEST_SCHEMA_VERSION: i32 = 3;
pub const UNSORTED_COLLECTION_ID: &str = "unsorted";

/// Persisted file-state triple of an app-written `_note.md` (Slice 1C). `file_size` /
/// `file_mtime_ns` are `None` when the logical note is empty and no file is expected.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ItemNoteMeta {
    pub hash: String,
    pub file_size: Option<u64>,
    pub file_mtime_ns: Option<i64>,
}

/// Lightweight per-item metadata snapshot loaded in bulk (3 SQL queries, zero body bytes)
/// to drive Two-Phase `index.db` rebuild without holding workspace locks (Slice 2D / TD-10).
#[derive(Debug, Clone)]
pub struct RebuildItemSource {
    pub id: String,
    pub title: String,
    pub indexed_url: String,
    pub updated_day: String,
    pub tags_joined: String,
    pub excerpt: String,
    pub quotes_joined: String,
    pub marker_count: usize,
    pub path: String,
    pub file_stem: Option<String>,
    pub link_only: bool,
    pub has_note: bool,
}

const MIGRATION_V1_SQL: &str = "
CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL,
    description TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collections (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    parent_id TEXT REFERENCES collections(id) ON DELETE SET NULL,
    raindrop_id INTEGER UNIQUE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
    updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO collections (id, name, parent_id, raindrop_id, sort_order, is_system, updated_at)
VALUES ('unsorted', '未分類', NULL, -1, 0, 1, '1970-01-01T00:00:00Z');

CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    url TEXT NOT NULL DEFAULT '',
    canonical_url TEXT NOT NULL DEFAULT '',
    host TEXT NOT NULL DEFAULT '',
    format TEXT NOT NULL CHECK (format IN ('html','pdf','image','video','epub','bundle')),
    path TEXT NOT NULL DEFAULT '',
    file_stem TEXT NOT NULL DEFAULT '',
    excerpt TEXT NOT NULL DEFAULT '',
    cover_url TEXT,
    cover_path TEXT,
    thumb_path TEXT,
    media_meta_status TEXT NOT NULL DEFAULT 'ready' CHECK (media_meta_status IN ('pending','ready','failed')),
    saved_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    pages INTEGER,
    duration_sec INTEGER,
    dimensions TEXT,
    link_only INTEGER NOT NULL DEFAULT 0,
    collection_id TEXT NOT NULL DEFAULT 'unsorted' REFERENCES collections(id) ON DELETE SET DEFAULT,
    unread INTEGER NOT NULL DEFAULT 1,
    fav INTEGER NOT NULL DEFAULT 0,
    has_note INTEGER NOT NULL DEFAULT 0,
    quote_count INTEGER NOT NULL DEFAULT 0,
    trashed_at TEXT,
    trashed_by TEXT,
    raindrop_id INTEGER UNIQUE,
    sync_base_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_items_active_saved ON items(trashed_at, saved_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_items_saved_day_desc ON items(trashed_at, substr(saved_at, 1, 10) DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_items_saved_day_asc ON items(trashed_at, substr(saved_at, 1, 10) ASC, id DESC);
CREATE INDEX IF NOT EXISTS idx_items_collection ON items(collection_id) WHERE trashed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_items_flags ON items(unread, fav, has_note) WHERE trashed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_items_canonical_url ON items(canonical_url) WHERE trashed_at IS NULL AND canonical_url <> '';
CREATE INDEX IF NOT EXISTS idx_items_trashed_id ON items(id) WHERE trashed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_items_active_fav ON items(fav, substr(saved_at, 1, 10) DESC, id DESC) WHERE trashed_at IS NULL AND fav = 1;
CREATE INDEX IF NOT EXISTS idx_items_active_noted ON items(has_note, substr(saved_at, 1, 10) DESC, id DESC) WHERE trashed_at IS NULL AND has_note = 1;
CREATE INDEX IF NOT EXISTS idx_items_active_format_saved ON items(format, substr(saved_at, 1, 10) DESC, id DESC) WHERE trashed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_items_active_title ON items(title, id) WHERE trashed_at IS NULL;

CREATE TABLE IF NOT EXISTS bundle_children (
    id TEXT PRIMARY KEY,
    bundle_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    sort_order INTEGER NOT NULL,
    title TEXT NOT NULL,
    url TEXT NOT NULL DEFAULT '',
    host TEXT NOT NULL DEFAULT '',
    file_rel_path TEXT NOT NULL,
    excerpt TEXT NOT NULL DEFAULT '',
    headings_json TEXT NOT NULL DEFAULT '[]',
    saved_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    unread INTEGER NOT NULL DEFAULT 1,
    fav INTEGER NOT NULL DEFAULT 0,
    trashed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_bundle_children_order ON bundle_children(bundle_id, sort_order) WHERE trashed_at IS NULL;

CREATE TABLE IF NOT EXISTS tags (
    name TEXT PRIMARY KEY COLLATE NOCASE
);

CREATE TABLE IF NOT EXISTS item_tags (
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    tag_name TEXT NOT NULL REFERENCES tags(name) ON DELETE CASCADE,
    PRIMARY KEY (item_id, tag_name)
);

CREATE INDEX IF NOT EXISTS idx_item_tags_tag ON item_tags(tag_name, item_id);
CREATE INDEX IF NOT EXISTS idx_item_tags_tag_nocase ON item_tags(tag_name COLLATE NOCASE, item_id);

CREATE TABLE IF NOT EXISTS markers (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    child_id TEXT REFERENCES bundle_children(id) ON DELETE CASCADE,
    sort_order REAL NOT NULL,
    color TEXT NOT NULL CHECK (color IN (
        'yellow','orange','red','pink','purple','indigo',
        'blue','cyan','teal','green','brown','gray'
    )),
    quote TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    anchor_kind TEXT NOT NULL CHECK (anchor_kind IN ('text_quote','pdf_rect','epub_cfi','image_region','manual')),
    anchor_json TEXT NOT NULL,
    anchor_label TEXT NOT NULL DEFAULT '',
    manual INTEGER NOT NULL DEFAULT 0,
    anchor_linked INTEGER NOT NULL DEFAULT 1,
    raindrop_highlight_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_markers_item_order ON markers(item_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_markers_color ON markers(color, item_id);

CREATE TABLE IF NOT EXISTS item_links (
    source_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    target_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (source_id, target_id),
    CHECK (source_id <> target_id)
);

CREATE INDEX IF NOT EXISTS idx_item_links_target ON item_links(target_id);

CREATE TABLE IF NOT EXISTS sync_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    entity_type TEXT NOT NULL CHECK (entity_type IN ('collection','item','marker','note')),
    entity_id TEXT NOT NULL,
    op TEXT NOT NULL CHECK (op IN ('upsert','trash','restore','purge')),
    payload_json TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_retry_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_outbox_due ON sync_outbox(next_retry_at, id);

CREATE TABLE IF NOT EXISTS sync_conflicts (
    id TEXT PRIMARY KEY,
    item_id TEXT REFERENCES items(id) ON DELETE CASCADE,
    raindrop_id INTEGER,
    kind TEXT NOT NULL CHECK (kind IN ('field_conflict','remote_deleted','note_truncated')),
    field_name TEXT,
    local_value TEXT,
    remote_value TEXT,
    local_updated_at TEXT,
    remote_updated_at TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ran_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('ok','partial','error')),
    summary TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
);
";

/// Normalizes a URL for duplicate detection (ADR-07), byte-identical to the TypeScript
/// `normalizeCanonicalUrl` (shared vectors: tests/fixtures/url-normalization-vectors.json):
/// lowercases scheme+authority, strips default ports, strips the fragment before parsing
/// (so pathless fragments and their root-path forms converge), trims trailing slashes on
/// non-root paths, and canonicalizes an empty path to `/` — presence or absence of the
/// root slash never splits a duplicate pair, including query-only URLs.
pub use crate::sync_store::{NewOutboxEntry, OutboxEntityType, OutboxOp};

pub fn normalize_canonical_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let without_frag = trimmed.split('#').next().unwrap_or(trimmed);
    let Some((scheme, rest)) = without_frag.split_once("://") else {
        return without_frag.to_string();
    };
    let scheme_l = scheme.to_ascii_lowercase();
    let authority_end = rest.find(['/', '?']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let path_and_query = &rest[authority_end..];
    // Unicode-aware lowercase — byte-identical to the TypeScript `authorityRaw.toLowerCase()`
    // for non-ASCII hosts (e.g. BÜCHER.de → bücher.de); ASCII-only lowercasing diverges.
    let mut auth_l = authority.to_lowercase();
    let has_default_port = (scheme_l == "https" && auth_l.ends_with(":443"))
        || (scheme_l == "http" && auth_l.ends_with(":80"));
    if has_default_port && let Some((host, _)) = auth_l.rsplit_once(':') {
        auth_l = host.to_string();
    }
    let (path, query) = match path_and_query.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (path_and_query, None),
    };
    let trimmed_path = if path.len() > 1 {
        path.trim_end_matches('/')
    } else {
        path
    };
    let norm_path = if trimmed_path.is_empty() {
        "/"
    } else {
        trimmed_path
    };
    match query {
        Some(q) if !q.is_empty() => format!("{scheme_l}://{auth_l}{norm_path}?{q}"),
        _ => format!("{scheme_l}://{auth_l}{norm_path}"),
    }
}

/// SQLite WAL local state SSOT + catalog projection cache (`state.db`, Schema v1.1).
pub struct StateStore {
    conn: Connection,
    db_path: Option<PathBuf>,
}

/// Deletes the persisted `catalog.jsonl` projection fingerprint inside `tx` (Slice 2E
/// hardening): any SQLite transaction that mutates catalog-derived columns without
/// projecting the authority file must not leave a stale fingerprint behind, or warm
/// opens would skip re-projection and keep the divergence forever.
fn invalidate_catalog_projection_tx(tx: &rusqlite::Transaction<'_>) -> CoreResult<()> {
    tx.execute(
        "DELETE FROM app_settings WHERE key = 'catalog_projection_state'",
        [],
    )?;
    Ok(())
}

impl StateStore {
    pub fn open_file(path: &Path) -> CoreResult<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        conn.trace_v2(
            TraceEventCodes::SQLITE_TRACE_STMT,
            Some(trace_statement_counter),
        );
        let mut store = Self {
            conn,
            db_path: Some(path.to_path_buf()),
        };
        store.configure_and_migrate()?;
        Ok(store)
    }

    /// Opens an existing `state.db` read-only in WAL mode without running migrations or
    /// acquiring write locks — used by the background index rebuild worker (Slice 2D / TD-10).
    pub fn open_file_readonly(path: &Path) -> CoreResult<Self> {
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(path, flags)?;
        conn.execute_batch("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;")?;
        Ok(Self {
            conn,
            db_path: Some(path.to_path_buf()),
        })
    }

    pub fn open_in_memory() -> CoreResult<Self> {
        let conn = Connection::open_in_memory()?;
        conn.trace_v2(
            TraceEventCodes::SQLITE_TRACE_STMT,
            Some(trace_statement_counter),
        );
        let mut store = Self {
            conn,
            db_path: None,
        };
        store.configure_and_migrate()?;
        Ok(store)
    }

    pub fn schema_version(&self) -> CoreResult<i32> {
        let ver: i32 = self
            .conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))?;
        Ok(ver)
    }

    pub fn connection(&self) -> &Connection {
        &self.conn
    }

    /// Mutable connection access for transaction composition (REQ-SYNC-04): the sync
    /// outbox module builds atomic mutation+outbox units on this handle.
    pub(crate) fn connection_mut(&mut self) -> &mut Connection {
        &mut self.conn
    }

    /// Creates a consistent SQLite snapshot using `VACUUM INTO` (REQ-NFR-02).
    pub fn backup_to(&self, dest: &Path) -> CoreResult<()> {
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        if dest.exists() {
            std::fs::remove_file(dest)?;
        }
        let dest_str = dest.to_string_lossy();
        self.conn
            .execute("VACUUM INTO ?1", params![dest_str.as_ref()])?;
        Ok(())
    }

    fn configure_and_migrate(&mut self) -> CoreResult<()> {
        self.conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA foreign_keys = ON;
            PRAGMA cache_size = -65536;
            PRAGMA temp_store = MEMORY;
            ",
        )?;

        let current_ver = self.schema_version()?;
        if current_ver > LATEST_SCHEMA_VERSION {
            return Err(CoreError::Migration {
                message: format!(
                    "Database schema version {current_ver} is newer than supported version {LATEST_SCHEMA_VERSION}"
                ),
            });
        }

        if current_ver < LATEST_SCHEMA_VERSION {
            // Auto-backup existing on-disk database prior to forward schema migration (02-data-schema.md §4.1)
            if current_ver > 0
                && let Some(path) = &self.db_path
            {
                let ts = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                let bak_name = format!(
                    "{}.bak-v{}-{}",
                    path.file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("state.db"),
                    current_ver,
                    ts
                );
                let bak_path = path.with_file_name(bak_name);
                self.backup_to(&bak_path)?;
            }

            let tx = self.conn.transaction()?;
            if current_ver < 1 {
                tx.execute_batch(MIGRATION_V1_SQL)?;
                tx.execute(
                    "INSERT OR IGNORE INTO schema_migrations (version, applied_at, description) VALUES (1, datetime('now'), ?1)",
                    params!["Schema v1.1 initial DDL (collections/unsorted, items, bundle_children, 12-color markers, links, sync_outbox)"],
                )?;
                tx.pragma_update(None, "user_version", 1)?;
            }
            if current_ver < 2 {
                tx.execute_batch("ALTER TABLE items ADD COLUMN note_hash TEXT;")?;
                tx.execute(
                    "INSERT OR IGNORE INTO schema_migrations (version, applied_at, description) VALUES (2, datetime('now'), ?1)",
                    params!["Schema v2: items.note_hash persisted app-written note baseline hash (Slice 1C, REQ-DUAL-03a)"],
                )?;
                tx.pragma_update(None, "user_version", 2)?;
            }
            if current_ver < 3 {
                tx.execute_batch(
                    "ALTER TABLE items ADD COLUMN note_file_size INTEGER;
ALTER TABLE items ADD COLUMN note_file_mtime_ns INTEGER;",
                )?;
                tx.execute(
                    "INSERT OR IGNORE INTO schema_migrations (version, applied_at, description) VALUES (3, datetime('now'), ?1)",
                    params!["Schema v3: items.note_file_size/note_file_mtime_ns exact file-state triple for granularity-independent external note edit detection (Slice 1C)"],
                )?;
                tx.pragma_update(None, "user_version", 3)?;
            }
            tx.commit()?;
        }

        // Ensure Slice 2E covering indexes exist on pre-2E v3 databases without issuing any
        // write statement when already present (preserving read-only workspace open).
        let existing_perf_indexes: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name IN (
                'idx_item_tags_tag',
                'idx_item_tags_tag_nocase',
                'idx_items_trashed_id',
                'idx_items_active_fav',
                'idx_items_active_noted',
                'idx_items_active_format_saved',
                'idx_items_active_title'
            )",
            [],
            |r| r.get(0),
        )?;
        if existing_perf_indexes < 7 {
            self.conn.execute_batch(
                "
                CREATE INDEX IF NOT EXISTS idx_items_trashed_id ON items(id) WHERE trashed_at IS NOT NULL;
                CREATE INDEX IF NOT EXISTS idx_item_tags_tag ON item_tags(tag_name, item_id);
                CREATE INDEX IF NOT EXISTS idx_item_tags_tag_nocase ON item_tags(tag_name COLLATE NOCASE, item_id);
                CREATE INDEX IF NOT EXISTS idx_items_active_fav ON items(fav, substr(saved_at, 1, 10) DESC, id DESC) WHERE trashed_at IS NULL AND fav = 1;
                CREATE INDEX IF NOT EXISTS idx_items_active_noted ON items(has_note, substr(saved_at, 1, 10) DESC, id DESC) WHERE trashed_at IS NULL AND has_note = 1;
                CREATE INDEX IF NOT EXISTS idx_items_active_format_saved ON items(format, substr(saved_at, 1, 10) DESC, id DESC) WHERE trashed_at IS NULL;
                CREATE INDEX IF NOT EXISTS idx_items_active_title ON items(title, id) WHERE trashed_at IS NULL;
                ",
            )?;
        }

        Ok(())
    }

    /// Returns total rows in `items` (active + trashed) via covering index scan.
    pub fn total_item_count(&self) -> CoreResult<u64> {
        let count: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM items", [], |r| r.get(0))?;
        Ok(u64::try_from(count).unwrap_or(0))
    }

    /// Returns `(total_items, total_bundle_children)` for catalog projection consistency checks.
    pub fn catalog_projection_counts(&self) -> CoreResult<(u64, u64)> {
        let items = self.total_item_count()?;
        let children: i64 =
            self.conn
                .query_row("SELECT COUNT(*) FROM bundle_children", [], |r| r.get(0))?;
        Ok((items, u64::try_from(children).unwrap_or(0)))
    }

    /// Reads the persisted `catalog.jsonl` projection fingerprint from `app_settings`.
    pub fn get_catalog_projection_state(&self) -> CoreResult<Option<CatalogProjectionState>> {
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT value_json FROM app_settings WHERE key = 'catalog_projection_state'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        let Some(json) = raw else {
            return Ok(None);
        };
        Ok(serde_json::from_str::<CatalogProjectionState>(&json).ok())
    }

    /// Minimal per-item rows for the open-time companion resync (Slice 3.2C) —
    /// includes trashed rows because their companion files are still user data.
    /// Scan rows for open-time companion reconciliation. The final flag reports whether the
    /// item carries an app-written note triple (`note_hash IS NOT NULL`) — the difference
    /// between a Desktop-managed note (whose triple tracks the disk projection and must follow
    /// external edits) and an unmanaged one (whose absent triple is itself the conflict-safe
    /// patch-export signal, so sync must never fabricate it).
    #[allow(clippy::type_complexity)]
    pub fn list_companion_sync_rows(
        &self,
    ) -> CoreResult<Vec<(String, String, String, bool, i64, i64, Option<String>)>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT i.id, i.path, i.file_stem, i.link_only, i.has_note, i.quote_count,
                    i.note_hash
             FROM items i ORDER BY i.id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)? != 0,
                r.get::<_, i64>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, Option<String>>(6)?,
            ))
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Content-affecting per-item preimage for open-time index reconciliation (Slice 3.2C):
    /// `id → (updated_at, size_bytes, path)`. A changed triple means the externally rewritten
    /// catalog row carries new or relocated payload bytes, so the index document must be
    /// re-synced even when the item COUNT never moved (purge+add substitution is count-blind).
    pub fn catalog_index_preimage(
        &self,
    ) -> CoreResult<std::collections::HashMap<String, (String, i64, String)>> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT id, updated_at, size_bytes, path FROM items")?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                (
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                ),
            ))
        })?;
        Ok(rows.collect::<Result<std::collections::HashMap<_, _>, _>>()?)
    }

    /// Mirror-state preimage for index reconciliation: `id → sorted-tags key`. Tags are part
    /// of the FTS document, so a Workspace-mode tag edit must re-index the item even though
    /// no catalog byte moved. Flags/trash/collection affect SQL filters, not document content.
    pub fn mirror_index_preimage(&self) -> CoreResult<std::collections::HashMap<String, String>> {
        let mut out = std::collections::HashMap::new();
        let mut stmt = self.conn.prepare_cached(
            "SELECT i.id, IFNULL(GROUP_CONCAT(it.tag_name, '\u{1f}'), '')
             FROM items i
             LEFT JOIN item_tags it ON it.item_id = i.id
             GROUP BY i.id",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        for row in rows {
            let (id, concat) = row?;
            // GROUP_CONCAT order is unspecified — sort the fragments for a stable key.
            let mut parts: Vec<&str> = concat.split('\u{1f}').filter(|p| !p.is_empty()).collect();
            parts.sort_unstable();
            out.insert(id, parts.join("\u{1f}"));
        }
        Ok(out)
    }

    /// Reads the persisted `workspace-state.json` sync fingerprint from `app_settings`.
    pub fn get_workspace_state_sync_state(&self) -> CoreResult<Option<WorkspaceStateSyncState>> {
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT value_json FROM app_settings WHERE key = ?1",
                params![WORKSPACE_STATE_SYNC_KEY],
                |r| r.get(0),
            )
            .optional()?;
        let Some(json) = raw else {
            return Ok(None);
        };
        Ok(serde_json::from_str::<WorkspaceStateSyncState>(&json).ok())
    }

    /// Writes the sync fingerprint inside an existing transaction (the mirror write and
    /// the fingerprint update must commit or roll back together).
    pub fn set_workspace_state_sync_state(
        &mut self,
        fp: &CatalogFileFingerprint,
    ) -> CoreResult<()> {
        let state = WorkspaceStateSyncState {
            sha256: fp.sha256.clone(),
            bytes: fp.bytes,
        };
        let json = serde_json::to_string(&state)?;
        self.conn.execute(
            "
            INSERT INTO app_settings (key, value_json)
            VALUES (?1, ?2)
            ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json
            ",
            params![WORKSPACE_STATE_SYNC_KEY, json],
        )?;
        Ok(())
    }

    /// Dumps the current `state.db` mutable state into the ADR-16 mirror document shape.
    /// Deterministic ordering (sort_order/id for collections, id for items/links) keeps
    /// the written bytes stable across identical states.
    pub fn dump_workspace_state_mirror(&self, updated_at: &str) -> CoreResult<WorkspaceStateFile> {
        let mut col_stmt = self.conn.prepare_cached(
            "SELECT id, name, parent_id, sort_order, is_system FROM collections ORDER BY sort_order, id",
        )?;
        let collections: Vec<WorkspaceCollectionRow> = col_stmt
            .query_map([], |r| {
                Ok(WorkspaceCollectionRow {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    parent_id: r.get(2)?,
                    sort_order: r.get(3)?,
                    is_system: r.get::<_, i64>(4)? != 0,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let mut item_stmt = self.conn.prepare_cached(
            "SELECT id, collection_id, unread, fav, trashed_at FROM items ORDER BY id",
        )?;
        let mut items = BTreeMap::new();
        let item_rows = item_stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)? != 0,
                r.get::<_, i64>(3)? != 0,
                r.get::<_, Option<String>>(4)?,
            ))
        })?;
        for row in item_rows {
            let (id, collection_id, unread, fav, trashed_at) = row?;
            items.insert(
                id.clone(),
                WorkspaceItemRow {
                    collection_id,
                    tags: self.get_item_tags(&id)?,
                    unread,
                    fav,
                    trashed_at,
                },
            );
        }
        let mut link_stmt = self.conn.prepare_cached(
            "SELECT source_id, target_id, created_at FROM item_links ORDER BY source_id, target_id",
        )?;
        let item_links: Vec<WorkspaceItemLinkRow> = link_stmt
            .query_map([], |r| {
                Ok(WorkspaceItemLinkRow {
                    source_id: r.get(0)?,
                    target_id: r.get(1)?,
                    created_at: r.get(2)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(WorkspaceStateFile {
            schema: 1,
            updated_at: updated_at.to_string(),
            collections,
            items,
            item_links,
        })
    }

    /// Applies an externally written `workspace-state.json` (Workspace mode edits) inside a
    /// single SQLite transaction. The mirror is authoritative for the mutable-state columns
    /// it carries; content columns (`title`/`url`/…) and `raindrop_id` are never touched.
    /// Returns `(collections upserted, items applied, links synchronized)`.
    pub fn apply_workspace_state_import(
        &mut self,
        file: &WorkspaceStateFile,
    ) -> CoreResult<(usize, usize, usize)> {
        let tx = self.conn.transaction()?;

        // --- collections: upsert in topological order so FK checks never fire mid-pass;
        // rows whose parent is missing or cyclic are re-rooted (never dropped). Existing
        // `raindrop_id` values survive — the mirror does not carry them.
        let rows: Vec<&WorkspaceCollectionRow> = file.collections.iter().collect();
        let mut inserted: HashSet<String> = HashSet::new();
        let mut pending: Vec<&WorkspaceCollectionRow> = rows.clone();
        let mut collections_applied = 0usize;
        // `unsorted` first — it must always exist and mirror rows never redefine it.
        tx.execute(
            "INSERT OR IGNORE INTO collections (id, name, parent_id, raindrop_id, sort_order, is_system, updated_at)
             VALUES ('unsorted', '未分類', NULL, -1, 0, 1, '1970-01-01T00:00:00Z')",
            [],
        )?;
        inserted.insert("unsorted".to_string());
        let mut guard = 0usize;
        while !pending.is_empty() && guard <= rows.len() + 1 {
            guard += 1;
            let mut next_pending = Vec::new();
            let mut progress = false;
            for row in pending {
                let parent_ready = match &row.parent_id {
                    None => true,
                    Some(p) => inserted.contains(p),
                };
                if parent_ready {
                    let effective_parent: Option<&str> = row
                        .parent_id
                        .as_deref()
                        .filter(|p| *p != row.id && inserted.contains(*p));
                    tx.execute(
                        "
                        INSERT INTO collections (id, name, parent_id, raindrop_id, sort_order, is_system, updated_at)
                        VALUES (?1, ?2, ?3, NULL, ?4, ?5, datetime('now'))
                        ON CONFLICT(id) DO UPDATE SET
                            name = excluded.name,
                            parent_id = excluded.parent_id,
                            sort_order = excluded.sort_order,
                            is_system = excluded.is_system,
                            updated_at = excluded.updated_at
                        ",
                        params![
                            row.id,
                            row.name,
                            effective_parent,
                            row.sort_order,
                            i64::from(row.is_system),
                        ],
                    )?;
                    inserted.insert(row.id.clone());
                    collections_applied += 1;
                    progress = true;
                } else {
                    next_pending.push(row);
                }
            }
            if !progress {
                // Cyclic or dangling-parent remainder: re-root at top level.
                for row in next_pending {
                    tx.execute(
                        "
                        INSERT INTO collections (id, name, parent_id, raindrop_id, sort_order, is_system, updated_at)
                        VALUES (?1, ?2, NULL, NULL, ?3, ?4, datetime('now'))
                        ON CONFLICT(id) DO UPDATE SET
                            name = excluded.name,
                            parent_id = NULL,
                            sort_order = excluded.sort_order,
                            is_system = excluded.is_system,
                            updated_at = excluded.updated_at
                        ",
                        params![row.id, row.name, row.sort_order, i64::from(row.is_system)],
                    )?;
                    inserted.insert(row.id.clone());
                    collections_applied += 1;
                }
                break;
            }
            pending = next_pending;
        }

        let valid_collections: HashSet<String> = inserted;

        // --- items: apply mutable state only for rows that exist (mirror rows referencing
        // purged/unknown items are skipped rather than resurrecting ghosts).
        let mut items_applied = 0usize;
        {
            let mut exists_stmt = tx.prepare_cached("SELECT 1 FROM items WHERE id = ?1")?;
            let mut update_stmt = tx.prepare_cached(
                "UPDATE items SET collection_id = ?2, unread = ?3, fav = ?4,
                    trashed_at = ?5, trashed_by = ?6 WHERE id = ?1",
            )?;
            for (item_id, row) in &file.items {
                let exists = exists_stmt
                    .query_row(params![item_id], |r| r.get::<_, i64>(0))
                    .optional()?
                    .is_some();
                if !exists {
                    continue;
                }
                let collection_id: &str = if valid_collections.contains(&row.collection_id) {
                    &row.collection_id
                } else {
                    "unsorted"
                };
                let (trashed_at, trashed_by): (Option<&str>, Option<&str>) = match &row.trashed_at {
                    Some(ts) if !ts.is_empty() => (Some(ts.as_str()), Some("local")),
                    _ => (None, None),
                };
                update_stmt.execute(params![
                    item_id,
                    collection_id,
                    i64::from(row.unread),
                    i64::from(row.fav),
                    trashed_at,
                    trashed_by,
                ])?;
                // Tags are a complete replacement set in the mirror.
                Self::set_item_tags_tx(&tx, item_id, &row.tags)?;
                items_applied += 1;
            }
        }

        // --- links: authoritative sync — the mirror carries the complete edge set, so
        // edges absent from it are removed and edges present are inserted with their
        // original `created_at`. Only edges between existing items survive.
        let mut links_applied = 0usize;
        {
            let mirror_edges: HashSet<(String, String)> = file
                .item_links
                .iter()
                .map(|l| (l.source_id.clone(), l.target_id.clone()))
                .collect();
            let mut existing_stmt =
                tx.prepare_cached("SELECT source_id, target_id FROM item_links")?;
            let existing: Vec<(String, String)> = existing_stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            let mut del_stmt = tx
                .prepare_cached("DELETE FROM item_links WHERE source_id = ?1 AND target_id = ?2")?;
            for (s, t) in existing {
                if !mirror_edges.contains(&(s.clone(), t.clone())) {
                    del_stmt.execute(params![s, t])?;
                }
            }
            let mut item_exists = tx.prepare_cached("SELECT 1 FROM items WHERE id = ?1")?;
            let mut ins_stmt = tx.prepare_cached(
                "INSERT OR IGNORE INTO item_links (source_id, target_id, created_at) VALUES (?1, ?2, ?3)",
            )?;
            for link in &file.item_links {
                if link.source_id == link.target_id {
                    continue;
                }
                let src = item_exists
                    .query_row(params![link.source_id], |r| r.get::<_, i64>(0))
                    .optional()?
                    .is_some();
                let tgt = item_exists
                    .query_row(params![link.target_id], |r| r.get::<_, i64>(0))
                    .optional()?
                    .is_some();
                if !src || !tgt {
                    continue;
                }
                let created_at = if link.created_at.is_empty() {
                    "1970-01-01T00:00:00Z"
                } else {
                    link.created_at.as_str()
                };
                links_applied +=
                    ins_stmt.execute(params![link.source_id, link.target_id, created_at])?;
            }
        }

        tx.commit()?;
        Ok((collections_applied, items_applied, links_applied))
    }

    /// Projects `catalog.jsonl` content SSOT records into `state.db.items` and `bundle_children`
    /// without overwriting user-owned state columns (`collection_id`, `unread`, `fav`, `trashed_at`).
    pub fn project_catalog(&mut self, records: &[CatalogRecord]) -> CoreResult<usize> {
        self.project_catalog_inner(records, None, false, &[])
    }

    /// Projection plus sync-outbox recording inside one transaction (REQ-SYNC-04): the
    /// content-authority write and the outbox entry for each named item commit or roll
    /// back together. Only user-intent mutation paths (e.g. `update_item_url`) may use
    /// this variant — ingest/seed/import projections pass no intents and stay silent.
    pub fn project_catalog_with_item_outbox(
        &mut self,
        records: &[CatalogRecord],
        outbox_item_ids: &[String],
    ) -> CoreResult<usize> {
        self.project_catalog_inner(records, None, false, outbox_item_ids)
    }

    /// Projects `catalog.jsonl` records and atomically records the exact content fingerprint
    /// inside the same SQLite transaction so unchanged warm opens can skip re-projection.
    pub fn project_catalog_with_fingerprint(
        &mut self,
        records: &[CatalogRecord],
        fingerprint: &CatalogFileFingerprint,
    ) -> CoreResult<usize> {
        self.project_catalog_inner(records, Some(fingerprint), false, &[])
    }

    /// Full-catalog projection used exclusively by the open-time authority read (Slice 3.2C):
    /// identical to [`Self::project_catalog_with_fingerprint`] plus ghost reconciliation —
    /// items and bundle children absent from the catalog were removed externally (Workspace
    /// mode `purgeItems` / `createBundle` rewrites) and must not linger in `state.db`.
    /// Incremental mutation projections must NEVER call this: they pass partial record sets
    /// that would mass-delete everything else.
    pub fn project_full_catalog_with_fingerprint(
        &mut self,
        records: &[CatalogRecord],
        fingerprint: &CatalogFileFingerprint,
    ) -> CoreResult<usize> {
        self.project_catalog_inner(records, Some(fingerprint), true, &[])
    }

    fn project_catalog_inner(
        &mut self,
        records: &[CatalogRecord],
        fingerprint: Option<&CatalogFileFingerprint>,
        reconcile_ghosts: bool,
        outbox_item_ids: &[String],
    ) -> CoreResult<usize> {
        let tx = self.conn.transaction()?;
        let mut projected = 0usize;
        {
            let mut item_stmt = tx.prepare_cached(
                "
                INSERT INTO items (
                    id, title, url, canonical_url, host, format, path, file_stem, excerpt,
                    cover_url, cover_path, saved_at, updated_at, size_bytes,
                    pages, duration_sec, dimensions, link_only
                )
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
                ON CONFLICT(id) DO UPDATE SET
                    title = excluded.title,
                    url = excluded.url,
                    canonical_url = excluded.canonical_url,
                    host = excluded.host,
                    format = excluded.format,
                    path = excluded.path,
                    file_stem = excluded.file_stem,
                    excerpt = excluded.excerpt,
                    cover_url = excluded.cover_url,
                    cover_path = excluded.cover_path,
                    saved_at = excluded.saved_at,
                    updated_at = excluded.updated_at,
                    size_bytes = excluded.size_bytes,
                    pages = excluded.pages,
                    duration_sec = excluded.duration_sec,
                    dimensions = excluded.dimensions,
                    link_only = excluded.link_only
                ",
            )?;

            let mut child_stmt = tx.prepare_cached(
                "
                INSERT INTO bundle_children (
                    id, bundle_id, sort_order, title, url, host, file_rel_path,
                    excerpt, headings_json, saved_at, updated_at, size_bytes
                )
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                ON CONFLICT(id) DO UPDATE SET
                    bundle_id = excluded.bundle_id,
                    sort_order = excluded.sort_order,
                    title = excluded.title,
                    url = excluded.url,
                    host = excluded.host,
                    file_rel_path = excluded.file_rel_path,
                    excerpt = excluded.excerpt,
                    headings_json = excluded.headings_json,
                    saved_at = excluded.saved_at,
                    updated_at = excluded.updated_at,
                    size_bytes = excluded.size_bytes
                ",
            )?;

            for rec in records {
                project_catalog_record_stmts(rec, &mut item_stmt, &mut child_stmt)?;
                projected += 1;
            }
        }
        if reconcile_ghosts {
            // Slice 3.2C: full-catalog open-time projection only — rows missing from the
            // catalog are ghosts left by external `purgeItems` / `createBundle` rewrites.
            // The deletion rides the SAME transaction as the upserts and the fingerprint
            // write, so a failure anywhere leaves no half-projected state behind.
            let catalog_ids: HashSet<&str> = records.iter().map(|r| r.id.as_str()).collect();
            let catalog_child_ids: HashSet<&str> = records
                .iter()
                .flat_map(|r| r.children.iter().map(|c| c.id.as_str()))
                .collect();
            let mut ghost_items: Vec<String> = Vec::new();
            {
                let mut stmt = tx.prepare_cached("SELECT id FROM items")?;
                let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                for row in rows {
                    let id = row?;
                    if !catalog_ids.contains(id.as_str()) {
                        ghost_items.push(id);
                    }
                }
            }
            if !ghost_items.is_empty() {
                let mut del = tx.prepare_cached("DELETE FROM items WHERE id = ?1")?;
                for id in &ghost_items {
                    del.execute(params![id])?;
                }
            }
            let mut ghost_children: Vec<String> = Vec::new();
            {
                let mut stmt = tx.prepare_cached("SELECT id FROM bundle_children")?;
                let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                for row in rows {
                    let id = row?;
                    if !catalog_child_ids.contains(id.as_str()) {
                        ghost_children.push(id);
                    }
                }
            }
            if !ghost_children.is_empty() {
                let mut del = tx.prepare_cached("DELETE FROM bundle_children WHERE id = ?1")?;
                for id in &ghost_children {
                    del.execute(params![id])?;
                }
            }
        }
        if let Some(fp) = fingerprint {
            let item_count: i64 = tx.query_row("SELECT COUNT(*) FROM items", [], |r| r.get(0))?;
            let child_count: i64 =
                tx.query_row("SELECT COUNT(*) FROM bundle_children", [], |r| r.get(0))?;
            let state = CatalogProjectionState {
                sha256: fp.sha256.clone(),
                bytes: fp.bytes,
                item_count: u64::try_from(item_count).unwrap_or(0),
                child_count: u64::try_from(child_count).unwrap_or(0),
            };
            let json = serde_json::to_string(&state)?;
            tx.execute(
                "
                INSERT INTO app_settings (key, value_json)
                VALUES ('catalog_projection_state', ?1)
                ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json
                ",
                params![json],
            )?;
        } else {
            invalidate_catalog_projection_tx(&tx)?;
        }
        for item_id in outbox_item_ids {
            crate::sync_store::enqueue_item_outbox_tx(
                &tx,
                item_id,
                crate::sync_store::OutboxOp::Upsert,
                "",
            )?;
        }
        tx.commit()?;
        Ok(projected)
    }

    pub fn upsert_collection(
        &mut self,
        id: &str,
        name: &str,
        parent_id: Option<&str>,
        raindrop_id: Option<i64>,
        sort_order: i64,
    ) -> CoreResult<()> {
        if id == UNSORTED_COLLECTION_ID {
            return Err(CoreError::ProtectedSystemCollection);
        }
        self.conn.execute(
            "
            INSERT INTO collections (id, name, parent_id, raindrop_id, sort_order, is_system, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5, 0, datetime('now'))
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                parent_id = excluded.parent_id,
                raindrop_id = excluded.raindrop_id,
                sort_order = excluded.sort_order,
                updated_at = excluded.updated_at
            WHERE collections.is_system = 0
            ",
            params![id, name, parent_id, raindrop_id, sort_order],
        )?;
        Ok(())
    }

    pub fn delete_collection(&mut self, id: &str) -> CoreResult<()> {
        let is_system: Option<i64> = self
            .conn
            .query_row(
                "SELECT is_system FROM collections WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .optional()?;
        if is_system == Some(1) || id == UNSORTED_COLLECTION_ID {
            return Err(CoreError::ProtectedSystemCollection);
        }
        self.conn
            .execute("DELETE FROM collections WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn set_item_collection(&mut self, item_id: &str, collection_id: &str) -> CoreResult<()> {
        self.conn.execute(
            "UPDATE items SET collection_id = ?2 WHERE id = ?1",
            params![item_id, collection_id],
        )?;
        Ok(())
    }

    pub fn set_item_flags(
        &mut self,
        item_id: &str,
        unread: bool,
        fav: bool,
        has_note: bool,
    ) -> CoreResult<()> {
        self.conn.execute(
            "UPDATE items SET unread = ?2, fav = ?3, has_note = ?4 WHERE id = ?1",
            params![
                item_id,
                i32::from(unread),
                i32::from(fav),
                i32::from(has_note)
            ],
        )?;
        Ok(())
    }

    pub fn set_item_tags(&mut self, item_id: &str, tags: &[String]) -> CoreResult<()> {
        let tx = self.conn.transaction()?;
        Self::set_item_tags_tx(&tx, item_id, tags)?;
        tx.commit()?;
        Ok(())
    }

    /// Transaction-bound tag replacement shared with the workspace-state import path.
    fn set_item_tags_tx(
        tx: &rusqlite::Transaction<'_>,
        item_id: &str,
        tags: &[String],
    ) -> CoreResult<()> {
        tx.execute("DELETE FROM item_tags WHERE item_id = ?1", params![item_id])?;
        {
            let mut ins_tag = tx.prepare_cached("INSERT OR IGNORE INTO tags (name) VALUES (?1)")?;
            let mut ins_rel = tx.prepare_cached(
                "INSERT OR IGNORE INTO item_tags (item_id, tag_name) VALUES (?1, ?2)",
            )?;
            for t in tags {
                let cleaned = t.trim();
                if cleaned.is_empty() {
                    continue;
                }
                ins_tag.execute(params![cleaned])?;
                ins_rel.execute(params![item_id, cleaned])?;
            }
        }
        Ok(())
    }

    pub fn get_marker_item_id(&self, marker_id: &str) -> CoreResult<Option<String>> {
        self.conn
            .query_row(
                "SELECT item_id FROM markers WHERE id = ?1",
                params![marker_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(Into::into)
    }

    pub fn upsert_marker(&mut self, marker: &Marker) -> CoreResult<()> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        upsert_marker_tx(&tx, marker)?;
        tx.commit()?;
        Ok(())
    }

    pub fn delete_marker(&mut self, item_id: &str, marker_id: &str) -> CoreResult<()> {
        let tx = self.conn.transaction()?;
        delete_marker_tx(&tx, item_id, marker_id)?;
        tx.commit()?;
        Ok(())
    }

    pub fn replace_markers(
        &mut self,
        item_id: &str,
        markers: &[Marker],
    ) -> CoreResult<Vec<Marker>> {
        let tx = self.conn.transaction()?;
        replace_markers_tx(&tx, item_id, markers)?;
        tx.commit()?;
        self.get_markers(item_id)
    }

    pub fn toggle_item_fav(&mut self, item_id: &str) -> CoreResult<Option<ClipItem>> {
        let changed = toggle_item_fav_tx(&self.conn, item_id)?;
        if !changed {
            return Ok(None);
        }
        self.get_item(item_id)
    }

    pub fn toggle_item_read(&mut self, item_id: &str) -> CoreResult<Option<ClipItem>> {
        let changed = self.conn.execute(
            "UPDATE items SET unread = CASE WHEN unread = 0 THEN 1 ELSE 0 END WHERE id = ?1",
            params![item_id],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        self.get_item(item_id)
    }

    pub fn set_item_has_note(&mut self, item_id: &str, has_note: bool) -> CoreResult<()> {
        self.conn.execute(
            "UPDATE items SET has_note = ?2 WHERE id = ?1",
            params![item_id, i32::from(has_note)],
        )?;
        Ok(())
    }

    /// Persists the deterministic hash of the app-written `_note.md` content (Slice 1C).
    /// This is the best available session-start baseline when an external edit obscures
    /// the file before any in-app mutation; `NULL` means the app has never written the
    /// note with hash recording and the baseline is unknown (conflict-safe).
    /// Persists the exact file-state triple of the app-written `_note.md` (Slice 1C):
    /// the deterministic content hash plus the file size and mtime in nanoseconds as
    /// reported by `stat` right after the write. Comparing the stored `(size, mtime_ns)`
    /// against the current stat detects external edits without relying on wall-clock
    /// session boundaries, so coarse filesystem timestamp granularity cannot hide them.
    /// `None` size/mtime means the logical note is empty and no file is expected on disk.
    pub fn set_item_note_meta(
        &self,
        item_id: &str,
        note_hash: &str,
        file_size: Option<u64>,
        file_mtime_ns: Option<i64>,
    ) -> CoreResult<()> {
        self.conn.execute(
            "UPDATE items SET note_hash = ?2, note_file_size = ?3, note_file_mtime_ns = ?4 WHERE id = ?1",
            params![
                item_id,
                note_hash,
                file_size.map(|v| v as i64),
                file_mtime_ns
            ],
        )?;
        Ok(())
    }

    /// Reads one item's `has_note` flag without loading full rows (Slice 1C lazy capture).
    pub fn get_item_has_note(&self, item_id: &str) -> CoreResult<bool> {
        Ok(self
            .conn
            .query_row(
                "SELECT has_note FROM items WHERE id = ?1",
                params![item_id],
                |row| row.get::<_, i64>(0),
            )
            .optional()?
            .is_some_and(|value| value == 1))
    }

    /// Reads one item's persisted app-written note file-state triple, if the app has
    /// ever written the note with hash recording (Slice 1C lazy capture).
    pub fn get_item_note_meta(&self, item_id: &str) -> CoreResult<Option<ItemNoteMeta>> {
        self.conn
            .query_row(
                "SELECT note_hash, note_file_size, note_file_mtime_ns FROM items WHERE id = ?1",
                params![item_id],
                |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<i64>>(1)?,
                        row.get::<_, Option<i64>>(2)?,
                    ))
                },
            )
            .optional()
            .map(|value| {
                value.and_then(|(hash, size, mtime)| {
                    hash.map(|hash| ItemNoteMeta {
                        hash,
                        file_size: size.map(|v| v as u64),
                        file_mtime_ns: mtime,
                    })
                })
            })
            .map_err(Into::into)
    }

    /// Bulk-loads persisted note file-state triples keyed by item id (Slice 1C export).
    pub fn load_item_note_metas(&self) -> CoreResult<HashMap<String, ItemNoteMeta>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT id, note_hash, note_file_size, note_file_mtime_ns FROM items WHERE note_hash IS NOT NULL",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<i64>>(2)?,
                row.get::<_, Option<i64>>(3)?,
            ))
        })?;
        let mut out = HashMap::new();
        for row in rows {
            let (id, hash, size, mtime) = row?;
            out.insert(
                id,
                ItemNoteMeta {
                    hash,
                    file_size: size.map(|v| v as u64),
                    file_mtime_ns: mtime,
                },
            );
        }
        Ok(out)
    }

    pub fn soft_delete_item(
        &mut self,
        item_id: &str,
        trashed_at: &str,
        trashed_by: &str,
    ) -> CoreResult<()> {
        soft_delete_item_tx(&self.conn, item_id, trashed_at, trashed_by)
    }

    pub fn restore_item(&mut self, item_id: &str) -> CoreResult<()> {
        restore_item_tx(&self.conn, item_id)
    }

    pub fn purge_item(&mut self, item_id: &str) -> CoreResult<Option<ClipItem>> {
        let existing = self.get_item_including_trashed(item_id)?;
        if existing.is_none() {
            return Ok(None);
        }
        purge_item_tx(&self.conn, item_id)?;
        Ok(existing)
    }

    pub fn bulk_set_read(&mut self, ids: &[String], unread: bool) -> CoreResult<()> {
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare_cached("UPDATE items SET unread = ?2 WHERE id = ?1")?;
            for id in ids {
                stmt.execute(params![id, i32::from(unread)])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn bulk_add_tag(&mut self, ids: &[String], tag: &str) -> CoreResult<()> {
        let cleaned = tag.trim();
        if cleaned.is_empty() {
            return Ok(());
        }
        let tx = self.conn.transaction()?;
        bulk_add_tag_tx(&tx, ids, cleaned)?;
        tx.commit()?;
        Ok(())
    }

    pub fn bulk_remove_tag(&mut self, ids: &[String], tag: &str) -> CoreResult<()> {
        let cleaned = tag.trim();
        if cleaned.is_empty() {
            return Ok(());
        }
        let tx = self.conn.transaction()?;
        bulk_remove_tag_tx(&tx, ids, cleaned)?;
        tx.commit()?;
        Ok(())
    }

    pub fn resolve_collection_id(&self, name_or_id: &str) -> CoreResult<Option<String>> {
        let found: Option<String> = self
            .conn
            .query_row(
                "SELECT id FROM collections WHERE id = ?1 OR name = ?1 LIMIT 1",
                params![name_or_id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(found)
    }

    pub fn bulk_move_collection(&mut self, ids: &[String], collection_id: &str) -> CoreResult<()> {
        let tx = self.conn.transaction()?;
        bulk_move_collection_tx(&tx, ids, collection_id)?;
        tx.commit()?;
        Ok(())
    }

    pub fn reorder_bundle_children(
        &mut self,
        bundle_id: &str,
        child_ids: &[String],
    ) -> CoreResult<Vec<BundleChild>> {
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare_cached(
                "UPDATE bundle_children SET sort_order = ?3 WHERE bundle_id = ?1 AND id = ?2",
            )?;
            for (idx, child_id) in child_ids.iter().enumerate() {
                let order = i64::try_from((idx + 1) * 10).unwrap_or(10);
                stmt.execute(params![bundle_id, child_id, order])?;
            }
        }
        invalidate_catalog_projection_tx(&tx)?;
        tx.commit()?;
        self.get_bundle_children(bundle_id)
    }

    pub fn create_bundle_from_items(
        &mut self,
        bundle_id: &str,
        title: Option<&str>,
        item_ids: &[String],
        now_iso: &str,
    ) -> CoreResult<Option<ClipItem>> {
        let mut sources = Vec::new();
        for id in item_ids {
            if let Some(item) = self.get_item(id)?
                && item.format != ClipFormat::Bundle
                && item.trashed_at.is_none()
            {
                sources.push(item);
            }
        }
        if sources.len() < 2 {
            return Ok(None);
        }

        let first = &sources[0];
        let bundle_title = title
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("{} ほか {} 件", first.title, sources.len() - 1));
        let col_id = self
            .resolve_collection_id(&first.collection)?
            .unwrap_or_else(|| UNSORTED_COLLECTION_ID.to_string());
        let excerpt = format!("{} つのページをまとめたバンドル", sources.len());
        let canonical_url = normalize_canonical_url(&first.url);

        let tx = self.conn.transaction()?;
        tx.execute(
            "
            INSERT INTO items (
                id, title, url, canonical_url, host, format, path, file_stem, excerpt,
                saved_at, updated_at, size_bytes, collection_id, unread, fav, has_note, quote_count
            )
            VALUES (?1, ?2, ?3, ?8, ?4, 'bundle', '', ?1, ?5, ?6, ?6, 0, ?7, 1, 0, 0, 0)
            ",
            params![
                bundle_id,
                bundle_title,
                first.url,
                first.host,
                excerpt,
                now_iso,
                col_id,
                canonical_url
            ],
        )?;

        {
            let mut ins_child = tx.prepare_cached(
                "
                INSERT INTO bundle_children (
                    id, bundle_id, sort_order, title, url, host, file_rel_path,
                    excerpt, headings_json, saved_at, updated_at, size_bytes, unread, fav
                )
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, '[]', ?9, ?10, 0, ?11, ?12)
                ",
            )?;
            let mut del_src = tx.prepare_cached("DELETE FROM items WHERE id = ?1")?;
            for (idx, src) in sources.iter().enumerate() {
                let child_id = format!("{bundle_id}-p{}", idx + 1);
                ins_child.execute(params![
                    child_id,
                    bundle_id,
                    i64::try_from((idx + 1) * 10).unwrap_or(10),
                    src.title,
                    src.url,
                    src.host,
                    src.path,
                    src.excerpt,
                    src.saved,
                    src.updated,
                    i32::from(src.unread),
                    i32::from(src.fav),
                ])?;
                del_src.execute(params![src.id])?;
            }
        }
        invalidate_catalog_projection_tx(&tx)?;
        tx.commit()?;
        self.get_item(bundle_id)
    }

    pub fn load_trashed_rows(&self) -> CoreResult<Vec<StoredItemRow>> {
        let mut stmt = self.conn.prepare_cached(
            "
            SELECT i.id, i.title, i.host, i.url, i.format, i.saved_at, i.updated_at,
                   c.name, i.unread, i.fav, i.path, i.file_stem, i.excerpt,
                   i.cover_url, i.cover_path, i.thumb_path, i.size_bytes,
                   i.pages, i.duration_sec, i.dimensions, i.link_only,
                   i.trashed_at, i.trashed_by, i.collection_id, i.has_note, i.quote_count
            FROM items i
            JOIN collections c ON c.id = i.collection_id
            WHERE i.trashed_at IS NOT NULL
            ORDER BY i.trashed_at DESC, i.id DESC
            ",
        )?;
        let rows = stmt.query_map([], row_to_stored_item_row)?;
        let mut trashed_ids = Vec::new();
        let mut out = Vec::new();
        for row_res in rows {
            let row = row_res?;
            trashed_ids.push(row.item.id.clone());
            out.push(row);
        }
        if trashed_ids.is_empty() {
            return Ok(out);
        }
        // Bulk tag load keyed by item id — avoids the per-row N+1 loop and scans only
        // trashed rows' tags instead of the whole table (Slice 1C).
        let mut tag_map: HashMap<String, Vec<String>> = HashMap::new();
        {
            let mut tag_stmt = self.conn.prepare_cached(
                "SELECT item_id, tag_name FROM item_tags WHERE item_id IN (SELECT id FROM items WHERE trashed_at IS NOT NULL) ORDER BY tag_name COLLATE NOCASE ASC",
            )?;
            let tag_rows =
                tag_stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            for tag_row in tag_rows {
                let (item_id, tag) = tag_row?;
                tag_map.entry(item_id).or_default().push(tag);
            }
        }
        for row in &mut out {
            if let Some(tags) = tag_map.remove(&row.item.id) {
                row.item.tags = tags;
            }
        }
        Ok(out)
    }

    /// Lightweight startup loader for `capture_patch_baseline()` (Slice 2E): reads only the
    /// patch-relevant user-state columns (`collection`, `unread`, `fav`, `has_note`, `trashed_at`,
    /// `tags`) in 3 constant SQL queries without allocating unused `ClipItem` text fields or
    /// per-tag `item_id` copies.
    pub fn load_patch_baseline_scalars(
        &self,
    ) -> CoreResult<HashMap<String, PatchBaselineScalarRow>> {
        let mut col_names: HashMap<String, String> = HashMap::new();
        {
            let mut stmt = self
                .conn
                .prepare_cached("SELECT id, name FROM collections")?;
            let rows =
                stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            for row in rows {
                let (id, name) = row?;
                col_names.insert(id, name);
            }
        }

        let estimated = usize::try_from(self.total_item_count().unwrap_or(0)).unwrap_or(0);
        let mut out: HashMap<String, PatchBaselineScalarRow> = HashMap::with_capacity(estimated);
        {
            let mut stmt = self.conn.prepare_cached(
                "SELECT id, collection_id, unread, fav, has_note, trashed_at FROM items",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(r) = rows.next()? {
                let id: String = r.get(0)?;
                let col_id = r.get_ref(1)?.as_str().map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        1,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })?;
                let collection = col_names
                    .get(col_id)
                    .cloned()
                    .unwrap_or_else(|| "未分類".to_string());
                let unread = r.get::<_, i64>(2)? != 0;
                let fav = r.get::<_, i64>(3)? != 0;
                let has_note = r.get::<_, i64>(4)? != 0;
                let trashed_at: Option<String> = r.get(5)?;
                out.insert(
                    id,
                    PatchBaselineScalarRow {
                        collection,
                        unread,
                        fav,
                        has_note,
                        trashed_at,
                        tags: Vec::new(),
                    },
                );
            }
        }

        if !out.is_empty() {
            // Covering scan in `idx_item_tags_tag_nocase(tag_name COLLATE NOCASE, item_id)` order
            // (zero temp B-tree sort and zero `item_id` String clones).
            let mut tag_stmt = self.conn.prepare_cached(
                "SELECT item_id, tag_name FROM item_tags ORDER BY tag_name COLLATE NOCASE ASC",
            )?;
            let mut tag_rows = tag_stmt.query([])?;
            while let Some(r) = tag_rows.next()? {
                let item_id = r.get_ref(0)?.as_str().map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        0,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })?;
                if let Some(entry) = out.get_mut(item_id) {
                    entry.tags.push(r.get::<_, String>(1)?);
                }
            }
        }

        Ok(out)
    }

    pub fn list_collections(&self) -> CoreResult<Vec<CollectionNode>> {
        #[derive(Clone)]
        struct Row {
            id: String,
            name: String,
            parent_id: Option<String>,
            is_system: bool,
        }

        let mut stmt = self.conn.prepare_cached(
            "
            SELECT id, name, parent_id, is_system
            FROM collections
            ORDER BY is_system DESC, sort_order ASC, name ASC
            ",
        )?;
        let rows: Vec<Row> = stmt
            .query_map([], |r| {
                Ok(Row {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    parent_id: r.get(2)?,
                    is_system: r.get::<_, i64>(3)? == 1,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        let mut children_map: HashMap<Option<String>, Vec<Row>> = HashMap::new();
        for row in rows {
            children_map
                .entry(row.parent_id.clone())
                .or_default()
                .push(row);
        }

        fn build(
            parent: Option<&str>,
            map: &HashMap<Option<String>, Vec<Row>>,
        ) -> Vec<CollectionNode> {
            let key = parent.map(ToOwned::to_owned);
            let Some(list) = map.get(&key) else {
                return Vec::new();
            };
            list.iter()
                .map(|r| CollectionNode {
                    id: r.id.clone(),
                    name: r.name.clone(),
                    is_system: if r.is_system { Some(true) } else { None },
                    children: build(Some(&r.id), map),
                })
                .collect()
        }

        Ok(build(None, &children_map))
    }

    pub fn list_known_tags(&self) -> CoreResult<Vec<String>> {
        let has_trash: i64 = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM items WHERE trashed_at IS NOT NULL)",
            [],
            |r| r.get(0),
        )?;
        if has_trash == 0 {
            let mut stmt = self.conn.prepare_cached(
                "SELECT tag_name FROM item_tags GROUP BY tag_name ORDER BY tag_name COLLATE NOCASE ASC",
            )?;
            let tags = stmt
                .query_map([], |r| r.get(0))?
                .collect::<Result<Vec<String>, _>>()?;
            return Ok(tags);
        }
        let mut stmt = self.conn.prepare_cached(
            "
            SELECT tag_name
            FROM item_tags
            WHERE item_id NOT IN (SELECT id FROM items WHERE trashed_at IS NOT NULL)
            GROUP BY tag_name
            ORDER BY tag_name COLLATE NOCASE ASC
            ",
        )?;
        let tags = stmt
            .query_map([], |r| r.get(0))?
            .collect::<Result<Vec<String>, _>>()?;
        Ok(tags)
    }

    pub fn get_nav_counts(&self) -> CoreResult<NavCounts> {
        // Query 1: Force covering partial-index scan on `idx_items_flags` (without INDEXED BY,
        // SQLite's un-analyzed planner picks non-covering `idx_items_active_saved (trashed_at=?)`
        // and performs 30k random table lookups into `items`).
        let (all, unread, fav, noted): (u64, u64, u64, u64) = self.conn.query_row(
            "
            SELECT
                COUNT(*),
                COALESCE(SUM(CASE WHEN unread = 1 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN fav = 1 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN has_note = 1 THEN 1 ELSE 0 END), 0)
            FROM items INDEXED BY idx_items_flags
            WHERE trashed_at IS NULL
            ",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
        let trash: u64 = self.conn.query_row(
            "SELECT COUNT(*) FROM items WHERE trashed_at IS NOT NULL",
            [],
            |r| r.get(0),
        )?;

        // Query 2: Initialize all collections to 0, then fill counts via covering `idx_items_collection`
        // (avoids 30k random `items` lookups + temp B-tree for GROUP BY).
        let mut collections = BTreeMap::new();
        {
            let mut stmt = self.conn.prepare_cached("SELECT id FROM collections")?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            for row in rows {
                collections.insert(row?, 0u64);
            }
        }
        {
            let mut stmt = self.conn.prepare_cached(
                "SELECT collection_id, COUNT(*) FROM items INDEXED BY idx_items_collection WHERE trashed_at IS NULL GROUP BY collection_id",
            )?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u64>(1)?)))?;
            for row in rows {
                let (id, cnt) = row?;
                if let Some(slot) = collections.get_mut(&id) {
                    *slot = cnt;
                }
            }
        }

        // Query 3: Covering scan on `idx_item_tags_tag(tag_name, item_id)`.
        // `(item_id, tag_name)` is PK so COUNT(*) is exact without a DISTINCT temp B-tree.
        let mut tags = BTreeMap::new();
        {
            let sql = if trash == 0 {
                "SELECT tag_name, COUNT(*) FROM item_tags GROUP BY tag_name"
            } else {
                "SELECT tag_name, COUNT(*) FROM item_tags WHERE item_id NOT IN (SELECT id FROM items WHERE trashed_at IS NOT NULL) GROUP BY tag_name"
            };
            let mut stmt = self.conn.prepare_cached(sql)?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u64>(1)?)))?;
            for row in rows {
                let (tag, cnt) = row?;
                tags.insert(tag, cnt);
            }
        }

        // Query 4: Covering scan on `idx_markers_color(color, item_id)`.
        let mut colors = BTreeMap::new();
        for c in MarkerColor::ALL {
            colors.insert(c.as_str().to_string(), 0u64);
        }
        {
            let sql = if trash == 0 {
                "SELECT color, COUNT(DISTINCT item_id) FROM markers GROUP BY color"
            } else {
                "SELECT color, COUNT(DISTINCT item_id) FROM markers WHERE item_id NOT IN (SELECT id FROM items WHERE trashed_at IS NOT NULL) GROUP BY color"
            };
            let mut stmt = self.conn.prepare_cached(sql)?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u64>(1)?)))?;
            for row in rows {
                let (color, cnt) = row?;
                colors.insert(color, cnt);
            }
        }

        Ok(NavCounts {
            all,
            unread,
            fav,
            noted,
            trash,
            collections,
            tags,
            colors,
        })
    }

    pub fn get_markers(&self, item_id: &str) -> CoreResult<Vec<Marker>> {
        let mut stmt = self.conn.prepare_cached(
            "
            SELECT id, item_id, child_id, sort_order, color, quote, note, anchor_label, created_at, manual
            FROM markers
            WHERE item_id = ?1
            ORDER BY sort_order ASC, id ASC
            ",
        )?;
        let rows = stmt.query_map(params![item_id], |r| {
            let color_raw: String = r.get(4)?;
            let note_raw: String = r.get(6)?;
            let manual_i: i64 = r.get(9)?;
            Ok(Marker {
                id: r.get(0)?,
                item_id: r.get(1)?,
                child_id: r.get(2)?,
                order: r.get(3)?,
                color: MarkerColor::normalize(&color_raw),
                quote: r.get(5)?,
                note: if note_raw.is_empty() {
                    None
                } else {
                    Some(note_raw)
                },
                anchor: r.get(7)?,
                created: r.get(8)?,
                manual: if manual_i == 1 { Some(true) } else { None },
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    pub fn get_bundle_children(&self, bundle_id: &str) -> CoreResult<Vec<BundleChild>> {
        let mut stmt = self.conn.prepare_cached(
            "
            SELECT id, bundle_id, sort_order, title, url, host, file_rel_path,
                   excerpt, headings_json, saved_at, updated_at, size_bytes, unread, fav, trashed_at
            FROM bundle_children
            WHERE bundle_id = ?1 AND trashed_at IS NULL
            ORDER BY sort_order ASC, id ASC
            ",
        )?;
        let rows = stmt.query_map(params![bundle_id], |r| {
            let headings_json: String = r.get(8)?;
            let headings: Vec<String> = serde_json::from_str(&headings_json).unwrap_or_default();
            let saved_raw: String = r.get(9)?;
            let updated_raw: String = r.get(10)?;
            Ok(BundleChild {
                id: r.get(0)?,
                bundle_id: r.get(1)?,
                sort_order: r.get(2)?,
                title: r.get(3)?,
                url: r.get(4)?,
                host: r.get(5)?,
                file_rel_path: r.get(6)?,
                excerpt: r.get(7)?,
                headings,
                saved: date_prefix(&saved_raw),
                updated: date_prefix(&updated_raw),
                size_bytes: u64::try_from(r.get::<_, i64>(11)?).unwrap_or(0),
                unread: r.get::<_, i64>(12)? == 1,
                fav: r.get::<_, i64>(13)? == 1,
                trashed_at: r.get(14)?,
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    pub fn get_item(&self, id: &str) -> CoreResult<Option<ClipItem>> {
        let row = self
            .conn
            .query_row(
                "
                SELECT i.id, i.title, i.host, i.url, i.format, i.saved_at, i.updated_at,
                       c.name, i.unread, i.fav, i.path, i.file_stem, i.excerpt,
                       i.cover_url, i.cover_path, i.thumb_path, i.size_bytes,
                       i.pages, i.duration_sec, i.dimensions, i.link_only,
                       i.trashed_at, i.trashed_by
                FROM items i
                JOIN collections c ON c.id = i.collection_id
                WHERE i.id = ?1 AND i.trashed_at IS NULL
                ",
                params![id],
                row_to_clip_item,
            )
            .optional()?;

        let Some(mut item) = row else {
            return Ok(None);
        };
        item.tags = self.get_item_tags(&item.id)?;
        Ok(Some(item))
    }

    /// Returns true when another persisted item ID is hyphen-adjacent to `item_id` in either
    /// direction. Clip directory leaves encode the owning item ID as a prefix, so such adjacency
    /// makes journal-only ownership validation ambiguous and must fail closed.
    pub fn has_item_id_prefix_conflict(&self, item_id: &str) -> CoreResult<bool> {
        let exists = self.conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM items
                WHERE substr(?1, 1, length(id) + 1) = (id || '-')
                   OR substr(id, 1, length(?1) + 1) = (?1 || '-')
            )",
            params![item_id],
            |row| row.get::<_, i64>(0),
        )?;
        Ok(exists != 0)
    }

    pub fn get_item_including_trashed(&self, id: &str) -> CoreResult<Option<ClipItem>> {
        let row = self
            .conn
            .query_row(
                "
                SELECT i.id, i.title, i.host, i.url, i.format, i.saved_at, i.updated_at,
                       c.name, i.unread, i.fav, i.path, i.file_stem, i.excerpt,
                       i.cover_url, i.cover_path, i.thumb_path, i.size_bytes,
                       i.pages, i.duration_sec, i.dimensions, i.link_only,
                       i.trashed_at, i.trashed_by
                FROM items i
                JOIN collections c ON c.id = i.collection_id
                WHERE i.id = ?1
                ",
                params![id],
                row_to_clip_item,
            )
            .optional()?;

        let Some(mut item) = row else {
            return Ok(None);
        };
        item.tags = self.get_item_tags(&item.id)?;
        Ok(Some(item))
    }

    pub fn get_item_tags(&self, item_id: &str) -> CoreResult<Vec<String>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT tag_name FROM item_tags WHERE item_id = ?1 ORDER BY tag_name COLLATE NOCASE ASC",
        )?;
        let tags = stmt
            .query_map(params![item_id], |r| r.get(0))?
            .collect::<Result<Vec<String>, _>>()?;
        Ok(tags)
    }

    /// Lists all `(collection_id, name)` pairs for NFKC collection-operator resolution.
    pub fn list_collection_id_names(&self) -> CoreResult<Vec<(String, String)>> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT id, name FROM collections")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    /// Lists all tag names across the workspace (including tags referenced by trashed items)
    /// for NFKC tag-operator resolution.
    pub fn list_all_tag_names(&self) -> CoreResult<Vec<String>> {
        let mut stmt = self.conn.prepare_cached("SELECT name FROM tags")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    /// Bulk-loads tags for `item_ids` in chunked `IN (...)` queries (zero N+1 SQL).
    pub fn load_tags_for_items(
        &self,
        item_ids: &[String],
    ) -> CoreResult<HashMap<String, Vec<String>>> {
        let mut map: HashMap<String, Vec<String>> = HashMap::new();
        if item_ids.is_empty() {
            return Ok(map);
        }
        for chunk in item_ids.chunks(SQL_IN_CHUNK) {
            let placeholders = sql_placeholders(1, chunk.len());
            let sql = format!(
                "SELECT item_id, tag_name FROM item_tags WHERE item_id IN ({placeholders}) ORDER BY tag_name COLLATE NOCASE ASC"
            );
            let mut stmt = self.conn.prepare(&sql)?;
            let params: Vec<Value> = chunk.iter().cloned().map(Value::Text).collect();
            let rows = stmt.query_map(params_from_iter(params.iter()), |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?;
            for row in rows {
                let (item_id, tag) = row?;
                map.entry(item_id).or_default().push(tag);
            }
        }
        Ok(map)
    }

    /// Bulk-loads markers for `item_ids` in chunked `IN (...)` queries (zero N+1 SQL).
    pub fn load_markers_for_items(
        &self,
        item_ids: &[String],
    ) -> CoreResult<HashMap<String, Vec<Marker>>> {
        let mut grouped: HashMap<String, Vec<Marker>> = HashMap::new();
        if item_ids.is_empty() {
            return Ok(grouped);
        }
        for chunk in item_ids.chunks(SQL_IN_CHUNK) {
            let placeholders = sql_placeholders(1, chunk.len());
            let sql = format!(
                "
                SELECT id, item_id, child_id, sort_order, color, quote, note, anchor_label, created_at, manual
                FROM markers
                WHERE item_id IN ({placeholders})
                ORDER BY item_id ASC, sort_order ASC, id ASC
                "
            );
            let mut stmt = self.conn.prepare(&sql)?;
            let params: Vec<Value> = chunk.iter().cloned().map(Value::Text).collect();
            let rows = stmt.query_map(params_from_iter(params.iter()), |r| {
                let color_raw: String = r.get(4)?;
                let note_raw: String = r.get(6)?;
                let manual_i: i64 = r.get(9)?;
                Ok(Marker {
                    id: r.get(0)?,
                    item_id: r.get(1)?,
                    child_id: r.get(2)?,
                    order: r.get(3)?,
                    color: MarkerColor::normalize(&color_raw),
                    quote: r.get(5)?,
                    note: if note_raw.is_empty() {
                        None
                    } else {
                        Some(note_raw)
                    },
                    anchor: r.get(7)?,
                    created: r.get(8)?,
                    manual: if manual_i == 1 { Some(true) } else { None },
                })
            })?;
            for row in rows {
                let m = row?;
                grouped.entry(m.item_id.clone()).or_default().push(m);
            }
        }
        Ok(grouped)
    }

    /// Bulk-loads `StoredItemRow` records (with tags) for `ordered_ids`, preserving the exact
    /// caller-supplied ID sequence in O(chunks) SQL statements.
    pub fn load_rows_by_ids_preserving_order(
        &self,
        ordered_ids: &[String],
    ) -> CoreResult<Vec<StoredItemRow>> {
        if ordered_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut by_id: HashMap<String, StoredItemRow> = HashMap::with_capacity(ordered_ids.len());
        for chunk in ordered_ids.chunks(SQL_IN_CHUNK) {
            let placeholders = sql_placeholders(1, chunk.len());
            let sql = format!(
                "
                SELECT i.id, i.title, i.host, i.url, i.format, i.saved_at, i.updated_at,
                       c.name, i.unread, i.fav, i.path, i.file_stem, i.excerpt,
                       i.cover_url, i.cover_path, i.thumb_path, i.size_bytes,
                       i.pages, i.duration_sec, i.dimensions, i.link_only,
                       i.trashed_at, i.trashed_by, i.collection_id, i.has_note, i.quote_count
                FROM items i
                JOIN collections c ON c.id = i.collection_id
                WHERE i.id IN ({placeholders})
                "
            );
            let mut stmt = self.conn.prepare(&sql)?;
            let params: Vec<Value> = chunk.iter().cloned().map(Value::Text).collect();
            let rows = stmt.query_map(params_from_iter(params.iter()), row_to_stored_item_row)?;
            for row_res in rows {
                let row = row_res?;
                by_id.insert(row.item.id.clone(), row);
            }
        }
        let mut tag_map = self.load_tags_for_items(ordered_ids)?;
        let mut out = Vec::with_capacity(ordered_ids.len());
        for id in ordered_ids {
            if let Some(mut row) = by_id.remove(id) {
                if let Some(tags) = tag_map.remove(id) {
                    row.item.tags = tags;
                }
                out.push(row);
            }
        }
        Ok(out)
    }

    /// Evaluates structured filters (`nav`, toolbar filters, parsed search operators) combined
    /// with optional free-text `candidate_ids`, returning `(total_count, page_ids)` in
    /// deterministic order (`06-search-contract.md` §4 & §6) without N+1 SQL.
    pub fn query_structured_ids(
        &self,
        filter: &StructuredListFilter,
        candidate_ids: Option<&HashSet<String>>,
        sort: SortOption,
        offset: usize,
        limit: Option<usize>,
    ) -> CoreResult<(u64, Vec<String>)> {
        if let Some(ids) = candidate_ids
            && ids.is_empty()
        {
            return Ok((0, Vec::new()));
        }

        let (mut where_sql, mut params) = build_structured_where(filter);
        let inline_candidates = candidate_ids.filter(|ids| ids.len() <= SQL_IN_CHUNK);
        if let Some(ids) = inline_candidates {
            let start = params.len() + 1;
            let placeholders = sql_placeholders(start, ids.len());
            where_sql.push_str(&format!(" AND i.id IN ({placeholders})"));
            for id in ids {
                params.push(Value::Text(id.clone()));
            }
        }

        let collections_join = if filter.nav_collection_id_or_name.is_some() {
            "JOIN collections c ON c.id = i.collection_id"
        } else {
            ""
        };

        match sort {
            SortOption::SavedDesc | SortOption::SavedAsc => {
                let dir = if matches!(sort, SortOption::SavedAsc) {
                    "ASC"
                } else {
                    "DESC"
                };

                // Large candidate set (>500): stream ordered IDs once from SQLite and slice in Rust,
                // then bulk-fetch full rows + tags only for the requested page.
                if let Some(ids) = candidate_ids
                    && inline_candidates.is_none()
                {
                    let sql = format!(
                        "
                        SELECT i.id
                        FROM items i
                        {collections_join}
                        WHERE {where_sql}
                        ORDER BY substr(i.saved_at, 1, 10) {dir}, i.id DESC
                        "
                    );
                    let mut stmt = self.conn.prepare(&sql)?;
                    let mut rows = stmt.query(params_from_iter(params.iter()))?;
                    let mut total_count = 0u64;
                    let mut page_ids = Vec::with_capacity(limit.unwrap_or(64).min(256));
                    let max_take = limit.unwrap_or(usize::MAX);
                    while let Some(row) = rows.next()? {
                        let id = row.get_ref(0)?.as_str().map_err(|e| {
                            rusqlite::Error::FromSqlConversionFailure(
                                0,
                                rusqlite::types::Type::Text,
                                Box::new(e),
                            )
                        })?;
                        if ids.contains(id) {
                            let idx = usize::try_from(total_count).unwrap_or(usize::MAX);
                            if idx >= offset && page_ids.len() < max_take {
                                page_ids.push(id.to_string());
                            }
                            total_count += 1;
                        }
                    }
                    return Ok((total_count, page_ids));
                }

                // Keep ID-only range selection independent of item and tag hydration.
                let count_sql = format!(
                    "
                    SELECT COUNT(*)
                    FROM items i
                    {collections_join}
                    WHERE {where_sql}
                    "
                );
                let total_i64: i64 =
                    self.conn
                        .query_row(&count_sql, params_from_iter(params.iter()), |r| r.get(0))?;
                let total_count = u64::try_from(total_i64).unwrap_or(0);
                if total_count == 0 || (offset as u64) >= total_count || matches!(limit, Some(0)) {
                    return Ok((total_count, Vec::new()));
                }

                let limit_param_idx = params.len() + 1;
                let offset_param_idx = params.len() + 2;
                let limit_val = match limit {
                    Some(l) => i64::try_from(l).unwrap_or(i64::MAX),
                    None => -1,
                };
                let offset_val = i64::try_from(offset).unwrap_or(i64::MAX);
                params.push(Value::Integer(limit_val));
                params.push(Value::Integer(offset_val));

                let page_sql = format!(
                    "
                    SELECT i.id
                    FROM items i
                    {collections_join}
                    WHERE {where_sql}
                    ORDER BY substr(i.saved_at, 1, 10) {dir}, i.id DESC
                    LIMIT ?{limit_param_idx} OFFSET ?{offset_param_idx}
                    "
                );
                let mut stmt = self.conn.prepare(&page_sql)?;
                let rows = stmt
                    .query_map(params_from_iter(params.iter()), |row| {
                        row.get::<_, String>(0)
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok((total_count, rows))
            }
            SortOption::TitleAsc | SortOption::TitleDesc => {
                // Japanese natural numeric order requires Rust's `compare_natural`. Load only
                // lightweight `(id, title)` pairs, partition in O(N), and bulk-load only the page.
                let index_hint =
                    if where_sql == "i.trashed_at IS NULL" && collections_join.is_empty() {
                        "INDEXED BY idx_items_active_title"
                    } else {
                        ""
                    };
                let sql = format!(
                    "
                    SELECT i.id, i.title
                    FROM items i {index_hint}
                    {collections_join}
                    WHERE {where_sql}
                    "
                );
                let mut stmt = self.conn.prepare(&sql)?;
                let mut rows = stmt.query(params_from_iter(params.iter()))?;
                let filter_set = if inline_candidates.is_none() {
                    candidate_ids
                } else {
                    None
                };
                let mut pairs: Vec<(String, String)> = Vec::new();
                while let Some(row) = rows.next()? {
                    let id = row.get_ref(0)?.as_str().map_err(|e| {
                        rusqlite::Error::FromSqlConversionFailure(
                            0,
                            rusqlite::types::Type::Text,
                            Box::new(e),
                        )
                    })?;
                    if filter_set.is_none_or(|set| set.contains(id)) {
                        pairs.push((id.to_string(), row.get::<_, String>(1)?));
                    }
                }
                let total_count = u64::try_from(pairs.len()).unwrap_or(0);
                if offset >= pairs.len() || matches!(limit, Some(0)) {
                    return Ok((total_count, Vec::new()));
                }

                let cmp = |a: &(String, String), b: &(String, String)| {
                    let primary = match sort {
                        SortOption::TitleAsc => compare_natural(&a.1, &b.1),
                        SortOption::TitleDesc => compare_natural(&b.1, &a.1),
                        _ => unreachable!(),
                    };
                    primary.then_with(|| b.0.cmp(&a.0))
                };

                let take = limit
                    .unwrap_or(pairs.len().saturating_sub(offset))
                    .min(pairs.len().saturating_sub(offset));
                if offset > 0 {
                    pairs.select_nth_unstable_by(offset, cmp);
                }
                let tail = &mut pairs[offset..];
                if take < tail.len() {
                    tail.select_nth_unstable_by(take, cmp);
                }
                let page_slice = &mut tail[..take];
                page_slice.sort_by(cmp);
                let page_ids: Vec<String> = page_slice.iter().map(|(id, _)| id.clone()).collect();
                Ok((total_count, page_ids))
            }
        }
    }

    /// Loads active items (optionally filtered to a candidate ID list) along with their tags,
    /// collection ID, quote count, and `has_note` flag in chunked bulk queries (zero N+1 SQL).
    pub fn load_active_rows(
        &self,
        candidate_ids: Option<&[String]>,
    ) -> CoreResult<Vec<StoredItemRow>> {
        let mut out = Vec::new();
        if let Some(ids) = candidate_ids {
            if ids.is_empty() {
                return Ok(out);
            }
            for chunk in ids.chunks(SQL_IN_CHUNK) {
                let placeholders = sql_placeholders(1, chunk.len());
                let sql = format!(
                    "
                    SELECT i.id, i.title, i.host, i.url, i.format, i.saved_at, i.updated_at,
                           c.name, i.unread, i.fav, i.path, i.file_stem, i.excerpt,
                           i.cover_url, i.cover_path, i.thumb_path, i.size_bytes,
                           i.pages, i.duration_sec, i.dimensions, i.link_only,
                           i.trashed_at, i.trashed_by, i.collection_id, i.has_note, i.quote_count
                    FROM items i
                    JOIN collections c ON c.id = i.collection_id
                    WHERE i.id IN ({placeholders}) AND i.trashed_at IS NULL
                    "
                );
                let mut stmt = self.conn.prepare(&sql)?;
                let params: Vec<Value> = chunk.iter().cloned().map(Value::Text).collect();
                let rows =
                    stmt.query_map(params_from_iter(params.iter()), row_to_stored_item_row)?;
                for row_res in rows {
                    out.push(row_res?);
                }
            }
            let loaded_ids: Vec<String> = out.iter().map(|r| r.item.id.clone()).collect();
            let mut tag_map = self.load_tags_for_items(&loaded_ids)?;
            for row in &mut out {
                if let Some(tags) = tag_map.remove(&row.item.id) {
                    row.item.tags = tags;
                }
            }
            return Ok(out);
        }

        let mut tag_map: HashMap<String, Vec<String>> = HashMap::new();
        {
            let mut stmt = self.conn.prepare_cached(
                "SELECT item_id, tag_name FROM item_tags ORDER BY tag_name COLLATE NOCASE ASC",
            )?;
            let rows =
                stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            for row in rows {
                let (item_id, tag) = row?;
                tag_map.entry(item_id).or_default().push(tag);
            }
        }

        let mut stmt = self.conn.prepare_cached(
            "
            SELECT i.id, i.title, i.host, i.url, i.format, i.saved_at, i.updated_at,
                   c.name, i.unread, i.fav, i.path, i.file_stem, i.excerpt,
                   i.cover_url, i.cover_path, i.thumb_path, i.size_bytes,
                   i.pages, i.duration_sec, i.dimensions, i.link_only,
                   i.trashed_at, i.trashed_by, i.collection_id, i.has_note, i.quote_count
            FROM items i
            JOIN collections c ON c.id = i.collection_id
            WHERE i.trashed_at IS NULL
            ",
        )?;
        let rows = stmt.query_map([], row_to_stored_item_row)?;
        for row_res in rows {
            let mut row = row_res?;
            if let Some(tags) = tag_map.remove(&row.item.id) {
                row.item.tags = tags;
            }
            out.push(row);
        }
        Ok(out)
    }

    /// Fast SQL-indexed page query for `saved-desc` / `saved-asc` browsing when no free-text
    /// search is active, avoiding loading all 30,000 rows into memory.
    pub fn load_active_page_by_saved(
        &self,
        nav: &str,
        ascending: bool,
        limit: usize,
        offset: usize,
    ) -> CoreResult<Vec<StoredItemRow>> {
        let dir = if ascending { "ASC" } else { "DESC" };
        let where_extra = match nav {
            "unread" => "AND i.unread = 1",
            "fav" => "AND i.fav = 1",
            "noted" => "AND i.has_note = 1",
            _ => "",
        };
        let sql = format!(
            "
            SELECT i.id, i.title, i.host, i.url, i.format, i.saved_at, i.updated_at,
                   c.name, i.unread, i.fav, i.path, i.file_stem, i.excerpt,
                   i.cover_url, i.cover_path, i.thumb_path, i.size_bytes,
                   i.pages, i.duration_sec, i.dimensions, i.link_only,
                   i.trashed_at, i.trashed_by, i.collection_id, i.has_note, i.quote_count
            FROM items i
            JOIN collections c ON c.id = i.collection_id
            WHERE i.trashed_at IS NULL {where_extra}
            ORDER BY substr(i.saved_at, 1, 10) {dir}, i.id DESC
            LIMIT ?1 OFFSET ?2
            "
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let mut out = stmt
            .query_map(
                params![
                    i64::try_from(limit).unwrap_or(100),
                    i64::try_from(offset).unwrap_or(0)
                ],
                row_to_stored_item_row,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        let page_ids: Vec<String> = out.iter().map(|r| r.item.id.clone()).collect();
        let mut tag_map = self.load_tags_for_items(&page_ids)?;
        for row in &mut out {
            if let Some(tags) = tag_map.remove(&row.item.id) {
                row.item.tags = tags;
            }
        }
        Ok(out)
    }

    pub fn get_all_markers_grouped(&self) -> CoreResult<HashMap<String, Vec<Marker>>> {
        let mut stmt = self.conn.prepare_cached(
            "
            SELECT id, item_id, child_id, sort_order, color, quote, note, anchor_label, created_at, manual
            FROM markers
            ORDER BY item_id ASC, sort_order ASC, id ASC
            ",
        )?;
        let mut grouped: HashMap<String, Vec<Marker>> = HashMap::new();
        let rows = stmt.query_map([], |r| {
            let color_raw: String = r.get(4)?;
            let note_raw: String = r.get(6)?;
            let manual_i: i64 = r.get(9)?;
            Ok(Marker {
                id: r.get(0)?,
                item_id: r.get(1)?,
                child_id: r.get(2)?,
                order: r.get(3)?,
                color: MarkerColor::normalize(&color_raw),
                quote: r.get(5)?,
                note: if note_raw.is_empty() {
                    None
                } else {
                    Some(note_raw)
                },
                anchor: r.get(7)?,
                created: r.get(8)?,
                manual: if manual_i == 1 { Some(true) } else { None },
            })
        })?;
        for row in rows {
            let m = row?;
            grouped.entry(m.item_id.clone()).or_default().push(m);
        }
        Ok(grouped)
    }

    /// Loads lightweight metadata for every non-purged item (active and trashed) in 3 bulk SQL
    /// queries (items, tags, markers) so Two-Phase `index.db` rebuild never issues N+1 SQL or
    /// holds full article bodies in RAM (Slice 2D / TD-10).
    pub fn load_rebuild_sources(&self) -> CoreResult<Vec<RebuildItemSource>> {
        let mut tags_by_item: HashMap<String, Vec<String>> = HashMap::new();
        {
            let mut stmt = self.conn.prepare_cached(
                "SELECT item_id, tag_name FROM item_tags ORDER BY item_id ASC, tag_name ASC",
            )?;
            let rows =
                stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            for row in rows {
                let (item_id, tag_name) = row?;
                tags_by_item.entry(item_id).or_default().push(tag_name);
            }
        }

        let mut markers_by_item = self.get_all_markers_grouped()?;

        let mut stmt = self.conn.prepare_cached(
            "
            SELECT id, title, host, url, updated_at, excerpt, path, file_stem, link_only, has_note
            FROM items
            ORDER BY id ASC
            ",
        )?;
        let rows = stmt.query_map([], |r| {
            let link_only_i: i64 = r.get(8)?;
            let has_note_i: i64 = r.get(9)?;
            let file_stem_raw: String = r.get(7)?;
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                if file_stem_raw.is_empty() {
                    None
                } else {
                    Some(file_stem_raw)
                },
                link_only_i == 1,
                has_note_i == 1,
            ))
        })?;

        let mut sources = Vec::new();
        for row in rows {
            let (id, title, host, url, updated_at, excerpt, path, file_stem, link_only, has_note) =
                row?;
            let tags_joined = tags_by_item
                .remove(&id)
                .map(|t| t.join(" "))
                .unwrap_or_default();
            let markers = markers_by_item.remove(&id).unwrap_or_default();
            let marker_count = markers.len();
            let quotes_joined = markers
                .iter()
                .map(|m| match m.note.as_deref() {
                    Some(n) if !n.trim().is_empty() => format!("{} {}", m.quote, n.trim()),
                    _ => m.quote.clone(),
                })
                .collect::<Vec<_>>()
                .join("\n");
            let indexed_url = if host.is_empty()
                || normalize_search_text(&url).contains(&normalize_search_text(&host))
            {
                url
            } else {
                format!("{host} {url}")
            };
            let updated_day: String = updated_at.chars().take(10).collect();
            sources.push(RebuildItemSource {
                id,
                title,
                indexed_url,
                updated_day,
                tags_joined,
                excerpt,
                quotes_joined,
                marker_count,
                path,
                file_stem,
                link_only,
                has_note,
            });
        }
        Ok(sources)
    }

    pub fn create_collection(
        &mut self,
        id: &str,
        name: &str,
        parent_id: Option<&str>,
        now_iso: &str,
    ) -> CoreResult<CollectionNode> {
        create_collection_tx(&self.conn, id, name, parent_id, now_iso)
    }

    pub fn search_link_candidates(
        &self,
        source_id: &str,
        text: &str,
    ) -> CoreResult<Vec<ItemLinkRef>> {
        let needle = normalize_search_text(text.trim());
        let mut stmt = self.conn.prepare_cached(
            "SELECT i.id, i.title, i.host, i.format FROM items i
             WHERE i.trashed_at IS NULL AND i.id != ?1
             AND NOT EXISTS (SELECT 1 FROM item_links l WHERE l.source_id=?1 AND l.target_id=i.id)
             ORDER BY substr(i.saved_at,1,10) DESC, i.id DESC",
        )?;
        let mut rows = stmt.query(params![source_id])?;
        let mut matches = Vec::new();
        while let Some(r) = rows.next()? {
            let title: String = r.get(1)?;
            let host: String = r.get(2)?;
            if !needle.is_empty()
                && !normalize_search_text(&format!("{title} {host}")).contains(&needle)
            {
                continue;
            }
            matches.push(ItemLinkRef {
                id: r.get(0)?,
                title,
                host,
                format: ClipFormat::parse(&r.get::<_, String>(3)?).unwrap_or(ClipFormat::Html),
            });
            if matches.len() == 10 {
                break;
            }
        }
        Ok(matches)
    }

    pub fn get_item_links(&self, item_id: &str) -> CoreResult<ItemLinksData> {
        let mut out_stmt = self.conn.prepare_cached(
            "
            SELECT i.id, i.title, i.host, i.format
            FROM item_links l
            JOIN items i ON i.id = l.target_id
            WHERE l.source_id = ?1 AND i.trashed_at IS NULL
            ORDER BY l.created_at ASC, i.title COLLATE NOCASE ASC
            ",
        )?;
        let outgoing = out_stmt
            .query_map(params![item_id], |r| {
                let fmt_s: String = r.get(3)?;
                Ok(ItemLinkRef {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    host: r.get(2)?,
                    format: ClipFormat::parse(&fmt_s).unwrap_or(ClipFormat::Html),
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        let mut back_stmt = self.conn.prepare_cached(
            "
            SELECT i.id, i.title, i.host, i.format
            FROM item_links l
            JOIN items i ON i.id = l.source_id
            WHERE l.target_id = ?1 AND i.trashed_at IS NULL
            ORDER BY l.created_at ASC, i.title COLLATE NOCASE ASC
            ",
        )?;
        let backlinks = back_stmt
            .query_map(params![item_id], |r| {
                let fmt_s: String = r.get(3)?;
                Ok(ItemLinkRef {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    host: r.get(2)?,
                    format: ClipFormat::parse(&fmt_s).unwrap_or(ClipFormat::Html),
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        Ok(ItemLinksData {
            outgoing,
            backlinks,
        })
    }

    pub fn add_item_link(
        &mut self,
        source_id: &str,
        target_id: &str,
        now_iso: &str,
    ) -> CoreResult<ItemLinksData> {
        if source_id != target_id && !source_id.is_empty() && !target_id.is_empty() {
            self.conn.execute(
                "INSERT OR IGNORE INTO item_links (source_id, target_id, created_at) VALUES (?1, ?2, ?3)",
                params![source_id, target_id, now_iso],
            )?;
        }
        self.get_item_links(source_id)
    }

    pub fn remove_item_link(
        &mut self,
        source_id: &str,
        target_id: &str,
    ) -> CoreResult<ItemLinksData> {
        self.conn.execute(
            "DELETE FROM item_links WHERE source_id = ?1 AND target_id = ?2",
            params![source_id, target_id],
        )?;
        self.get_item_links(source_id)
    }

    pub fn update_item_url(
        &mut self,
        item_id: &str,
        url: &str,
        host: &str,
        now_iso: &str,
    ) -> CoreResult<Option<ClipItem>> {
        let canonical = normalize_canonical_url(url);
        let changed = {
            let tx = self.conn.transaction()?;
            let changed = tx.execute(
                "UPDATE items SET url = ?2, canonical_url = ?3, host = ?4, updated_at = ?5 WHERE id = ?1",
                params![item_id, url.trim(), canonical, host.trim(), now_iso],
            )?;
            if changed > 0 {
                invalidate_catalog_projection_tx(&tx)?;
            }
            tx.commit()?;
            changed
        };
        if changed == 0 {
            return Ok(None);
        }
        self.get_item_including_trashed(item_id)
    }

    pub fn find_active_by_canonical_url(
        &self,
        canonical_url: &str,
    ) -> CoreResult<Option<ClipItem>> {
        if canonical_url.trim().is_empty() {
            return Ok(None);
        }
        let id: Option<String> = self
            .conn
            .query_row(
                "SELECT id FROM items WHERE canonical_url = ?1 AND trashed_at IS NULL LIMIT 1",
                params![canonical_url],
                |r| r.get(0),
            )
            .optional()?;
        match id {
            Some(found_id) => self.get_item(&found_id),
            None => Ok(None),
        }
    }

    pub fn update_item_content_projection(
        &mut self,
        item_id: &str,
        title: &str,
        excerpt: &str,
        size_bytes: u64,
        now_iso: &str,
    ) -> CoreResult<Option<ClipItem>> {
        {
            let tx = self.conn.transaction()?;
            let changed = tx.execute(
                "UPDATE items SET title = ?2, excerpt = ?3, size_bytes = ?4, updated_at = ?5 WHERE id = ?1",
                params![
                    item_id,
                    title,
                    excerpt,
                    i64::try_from(size_bytes).unwrap_or(0),
                    now_iso
                ],
            )?;
            if changed > 0 {
                invalidate_catalog_projection_tx(&tx)?;
            }
            tx.commit()?;
        }
        self.get_item_including_trashed(item_id)
    }

    pub fn get_app_settings(&self) -> CoreResult<AppSettings> {
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT value_json FROM app_settings WHERE key = 'viewer_settings'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        Ok(match raw {
            Some(json) => serde_json::from_str(&json).unwrap_or_default(),
            None => AppSettings::default(),
        })
    }

    pub fn save_app_settings(&mut self, settings: &AppSettings) -> CoreResult<AppSettings> {
        let normalized = AppSettings {
            theme: if settings.theme == "Light" {
                "Light".into()
            } else {
                "Dark".into()
            },
            reading_font_size: match settings.reading_font_size {
                16..=18 => settings.reading_font_size,
                _ => 17,
            },
            reading_font_family: match settings.reading_font_family.as_str() {
                "serif" => "serif".into(),
                "custom" => "custom".into(),
                _ => "sans".into(),
            },
            reading_font_custom: sanitize_reading_font_custom(&settings.reading_font_custom),
            external_editor_command: settings.external_editor_command.trim().to_string(),
            watch_debounce_ms: settings.watch_debounce_ms.clamp(100, 5000),
            max_import_size_mb: settings.max_import_size_mb.clamp(1, 2048),
            // ADR-06: booleans need no clamping; the delay is clamped to the same
            // `1..=60` contract the TypeScript boundary enforces.
            auto_mark_read: settings.auto_mark_read,
            auto_mark_read_delay_sec: settings.auto_mark_read_delay_sec.clamp(1, 60),
            auto_mark_read_on_scroll_end: settings.auto_mark_read_on_scroll_end,
        };
        let json = serde_json::to_string(&normalized)?;
        self.conn.execute(
            "
            INSERT INTO app_settings (key, value_json)
            VALUES ('viewer_settings', ?1)
            ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json
            ",
            params![json],
        )?;
        Ok(normalized)
    }
}

/// UI-4: sanitize the user-supplied custom reading-font family name before it is
/// persisted. The value ends up inside a CSS custom property on the frontend, so CSS
/// structure-breaking characters (`;`, `{`, `}`, `\\`, `"`, `'`) and control
/// characters (including newlines) are stripped, the result trimmed and capped at 128
/// characters. Kept in sync with `sanitizeReadingFontCustom` in `src/core/types/clip.ts`.
fn sanitize_reading_font_custom(raw: &str) -> String {
    const MAX_LEN: usize = 128;
    let stripped: String = raw
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, ';' | '{' | '}' | '\\' | '"' | '\''))
        .collect();
    let trimmed = stripped.trim();
    trimmed.chars().take(MAX_LEN).collect()
}

const SQL_IN_CHUNK: usize = 500;

/// Structured filter clauses evaluated directly in SQLite by `StateStore::query_structured_ids`.
#[derive(Debug, Default)]
pub struct StructuredListFilter {
    pub trashed: bool,
    pub unread_only: bool,
    pub fav_only: bool,
    pub noted_only: bool,
    pub link_only: Option<bool>,
    pub nav_collection_id_or_name: Option<String>,
    pub nav_tag: Option<String>,
    pub nav_color: Option<MarkerColor>,
    pub toolbar_formats: Vec<ClipFormat>,
    pub parsed_types: Vec<ClipFormat>,
    pub toolbar_tags: Vec<String>,
    pub toolbar_colors: Vec<MarkerColor>,
    pub parsed_collection_ids: Option<Vec<String>>,
    pub parsed_tag_groups: Vec<Vec<String>>,
    pub saved_date_range: Option<(String, String)>,
}

fn sql_placeholders(start: usize, count: usize) -> String {
    (start..start + count)
        .map(|i| format!("?{i}"))
        .collect::<Vec<_>>()
        .join(", ")
}

fn build_structured_where(filter: &StructuredListFilter) -> (String, Vec<Value>) {
    let mut clauses: Vec<String> = Vec::new();
    let mut params: Vec<Value> = Vec::new();

    if filter.trashed {
        clauses.push("i.trashed_at IS NOT NULL".into());
    } else {
        clauses.push("i.trashed_at IS NULL".into());
    }

    if filter.unread_only {
        clauses.push("i.unread = 1".into());
    }
    if filter.fav_only {
        clauses.push("i.fav = 1".into());
    }
    if filter.noted_only {
        clauses.push("i.has_note = 1".into());
    }
    if let Some(link_only) = filter.link_only {
        clauses.push(if link_only {
            "i.link_only = 1".into()
        } else {
            "i.link_only = 0".into()
        });
    }

    if let Some(col) = &filter.nav_collection_id_or_name {
        let p1 = params.len() + 1;
        let p2 = params.len() + 2;
        clauses.push(format!("(i.collection_id = ?{p1} OR c.name = ?{p2})"));
        params.push(Value::Text(col.clone()));
        params.push(Value::Text(col.clone()));
    }

    if let Some(tag) = &filter.nav_tag {
        let p1 = params.len() + 1;
        clauses.push(format!(
            "i.id IN (SELECT it.item_id FROM item_tags it WHERE it.tag_name = ?{p1} COLLATE NOCASE)"
        ));
        params.push(Value::Text(tag.clone()));
    }

    if let Some(color) = filter.nav_color {
        let p1 = params.len() + 1;
        clauses.push(format!(
            "i.id IN (SELECT m.item_id FROM markers m WHERE m.color = ?{p1})"
        ));
        params.push(Value::Text(color.as_str().to_string()));
    }

    if !filter.toolbar_formats.is_empty() {
        let start = params.len() + 1;
        let ph = sql_placeholders(start, filter.toolbar_formats.len());
        clauses.push(format!("i.format IN ({ph})"));
        for fmt in &filter.toolbar_formats {
            params.push(Value::Text(fmt.as_str().to_string()));
        }
    }

    if !filter.parsed_types.is_empty() {
        let start = params.len() + 1;
        let ph = sql_placeholders(start, filter.parsed_types.len());
        clauses.push(format!("i.format IN ({ph})"));
        for fmt in &filter.parsed_types {
            params.push(Value::Text(fmt.as_str().to_string()));
        }
    }

    if !filter.toolbar_tags.is_empty() {
        let start = params.len() + 1;
        let ph = sql_placeholders(start, filter.toolbar_tags.len());
        clauses.push(format!(
            "i.id IN (SELECT it.item_id FROM item_tags it WHERE it.tag_name COLLATE NOCASE IN ({ph}))"
        ));
        for tag in &filter.toolbar_tags {
            params.push(Value::Text(tag.clone()));
        }
    }

    if !filter.toolbar_colors.is_empty() {
        let start = params.len() + 1;
        let ph = sql_placeholders(start, filter.toolbar_colors.len());
        clauses.push(format!(
            "i.id IN (SELECT m.item_id FROM markers m WHERE m.color IN ({ph}))"
        ));
        for color in &filter.toolbar_colors {
            params.push(Value::Text(color.as_str().to_string()));
        }
    }

    if let Some(col_ids) = &filter.parsed_collection_ids {
        let start = params.len() + 1;
        let ph = sql_placeholders(start, col_ids.len());
        clauses.push(format!("i.collection_id IN ({ph})"));
        for col_id in col_ids {
            params.push(Value::Text(col_id.clone()));
        }
    }

    for group in &filter.parsed_tag_groups {
        let start = params.len() + 1;
        let ph = sql_placeholders(start, group.len());
        clauses.push(format!(
            "i.id IN (SELECT it.item_id FROM item_tags it WHERE it.tag_name COLLATE NOCASE IN ({ph}))"
        ));
        for tag in group {
            params.push(Value::Text(tag.clone()));
        }
    }

    if let Some((min_iso, max_iso)) = &filter.saved_date_range {
        let p1 = params.len() + 1;
        let p2 = params.len() + 2;
        clauses.push(format!(
            "substr(i.saved_at, 1, 10) >= ?{p1} AND substr(i.saved_at, 1, 10) <= ?{p2} AND substr(i.saved_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'"
        ));
        params.push(Value::Text(min_iso.clone()));
        params.push(Value::Text(max_iso.clone()));
    }

    (clauses.join(" AND "), params)
}

#[derive(Debug, Clone)]
pub struct PatchBaselineScalarRow {
    pub collection: String,
    pub unread: bool,
    pub fav: bool,
    pub has_note: bool,
    pub trashed_at: Option<String>,
    pub tags: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct StoredItemRow {
    pub item: ClipItem,
    pub collection_id: String,
    pub has_note: bool,
    pub quote_count: u64,
}

fn date_prefix(iso: &str) -> String {
    iso.get(0..10).unwrap_or(iso).to_string()
}

fn row_to_clip_item(r: &rusqlite::Row<'_>) -> rusqlite::Result<ClipItem> {
    let format_str: String = r.get(4)?;
    let saved_raw: String = r.get(5)?;
    let updated_raw: String = r.get(6)?;
    let file_stem_raw: String = r.get(11)?;
    let size_bytes = u64::try_from(r.get::<_, i64>(16)?).unwrap_or(0);
    let pages: Option<i64> = r.get(17)?;
    let duration_sec: Option<i64> = r.get(18)?;
    let link_only_i: i64 = r.get(20)?;

    Ok(ClipItem {
        id: r.get(0)?,
        title: r.get(1)?,
        host: r.get(2)?,
        url: r.get(3)?,
        format: ClipFormat::parse(&format_str).unwrap_or(ClipFormat::Html),
        saved: date_prefix(&saved_raw),
        updated: date_prefix(&updated_raw),
        collection: r.get(7)?,
        tags: Vec::new(),
        unread: r.get::<_, i64>(8)? == 1,
        fav: r.get::<_, i64>(9)? == 1,
        path: r.get(10)?,
        file_stem: if file_stem_raw.is_empty() {
            None
        } else {
            Some(file_stem_raw)
        },
        excerpt: r.get(12)?,
        cover_url: r.get(13)?,
        cover_path: r.get(14)?,
        thumb_path: r.get(15)?,
        size: format_size_bytes(size_bytes),
        body: String::new(),
        pages: pages.and_then(|p| u32::try_from(p).ok()),
        duration: duration_sec
            .and_then(|d| u32::try_from(d).ok())
            .map(format_duration_sec),
        dimensions: r.get(19)?,
        link_only: if link_only_i == 1 { Some(true) } else { None },
        trashed_at: r.get(21)?,
        trashed_by: r.get(22)?,
    })
}

fn row_to_stored_item_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<StoredItemRow> {
    let item = row_to_clip_item(r)?;
    Ok(StoredItemRow {
        item,
        collection_id: r.get(23)?,
        has_note: r.get::<_, i64>(24)? == 1,
        quote_count: u64::try_from(r.get::<_, i64>(25)?).unwrap_or(0),
    })
}

// ---------------------------------------------------------------------------
// transaction-composable mutation helpers (REQ-SYNC-04)
//
// Each helper performs exactly the same writes as the public method factoring it out,
// but against any borrowed connection — a `Transaction` derefs to `Connection`, so
// callers compose several helpers plus `sync_store` enqueue primitives inside a
// single atomic unit via `StateStore::with_transaction`.
// ---------------------------------------------------------------------------

pub fn toggle_item_fav_tx(conn: &Connection, item_id: &str) -> CoreResult<bool> {
    let changed = conn.execute(
        "UPDATE items SET fav = CASE WHEN fav = 0 THEN 1 ELSE 0 END WHERE id = ?1",
        params![item_id],
    )?;
    Ok(changed > 0)
}

pub fn soft_delete_item_tx(
    conn: &Connection,
    item_id: &str,
    trashed_at: &str,
    trashed_by: &str,
) -> CoreResult<()> {
    conn.execute(
        "UPDATE items SET trashed_at = ?2, trashed_by = ?3 WHERE id = ?1",
        params![item_id, trashed_at, trashed_by],
    )?;
    Ok(())
}

pub fn restore_item_tx(conn: &Connection, item_id: &str) -> CoreResult<()> {
    conn.execute(
        "UPDATE items SET trashed_at = NULL, trashed_by = NULL WHERE id = ?1",
        params![item_id],
    )?;
    Ok(())
}

pub(crate) fn purge_item_tx(conn: &Connection, item_id: &str) -> CoreResult<()> {
    conn.execute("DELETE FROM items WHERE id = ?1", params![item_id])?;
    Ok(())
}

/// Per-record projection write shared by the batch projection path and the sync
/// engine's remote-create transaction (Slice 5B): exactly one implementation of the
/// items/bundle_children upsert shape so the two paths can never diverge.
pub(crate) fn project_catalog_record_stmts(
    rec: &CatalogRecord,
    item_stmt: &mut rusqlite::Statement<'_>,
    child_stmt: &mut rusqlite::Statement<'_>,
) -> CoreResult<()> {
    let canonical_url = normalize_canonical_url(&rec.url);
    item_stmt.execute(params![
        rec.id,
        rec.title,
        rec.url,
        canonical_url,
        rec.host,
        rec.format.as_str(),
        rec.path,
        rec.file_stem,
        rec.excerpt,
        rec.cover_url,
        rec.cover_path,
        rec.saved_at,
        rec.updated_at,
        i64::try_from(rec.size_bytes).unwrap_or(0),
        rec.pages.map(i64::from),
        rec.duration_sec.map(i64::from),
        rec.dimensions,
        i32::from(rec.link_only),
    ])?;

    for (idx, child) in rec.children.iter().enumerate() {
        let headings_json = serde_json::to_string(&child.headings)?;
        child_stmt.execute(params![
            child.id,
            rec.id,
            i64::try_from((idx + 1) * 10).unwrap_or(10),
            child.title,
            child.url,
            child.host,
            child.file_rel_path,
            child.excerpt,
            headings_json,
            child.saved_at,
            child.updated_at,
            i64::try_from(child.size_bytes).unwrap_or(0),
        ])?;
    }
    Ok(())
}

/// SQL text of the items upsert — exposed so the sync engine can prepare the identical
/// statement inside its own transaction.
pub(crate) const PROJECT_ITEM_UPSERT_SQL: &str = "
    INSERT INTO items (
        id, title, url, canonical_url, host, format, path, file_stem, excerpt,
        cover_url, cover_path, saved_at, updated_at, size_bytes,
        pages, duration_sec, dimensions, link_only
    )
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
    ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        url = excluded.url,
        canonical_url = excluded.canonical_url,
        host = excluded.host,
        format = excluded.format,
        path = excluded.path,
        file_stem = excluded.file_stem,
        excerpt = excluded.excerpt,
        cover_url = excluded.cover_url,
        cover_path = excluded.cover_path,
        saved_at = excluded.saved_at,
        updated_at = excluded.updated_at,
        size_bytes = excluded.size_bytes,
        pages = excluded.pages,
        duration_sec = excluded.duration_sec,
        dimensions = excluded.dimensions,
        link_only = excluded.link_only
    ";

pub(crate) const PROJECT_CHILD_UPSERT_SQL: &str = "
    INSERT INTO bundle_children (
        id, bundle_id, sort_order, title, url, host, file_rel_path,
        excerpt, headings_json, saved_at, updated_at, size_bytes
    )
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
    ON CONFLICT(id) DO UPDATE SET
        bundle_id = excluded.bundle_id,
        sort_order = excluded.sort_order,
        title = excluded.title,
        url = excluded.url,
        host = excluded.host,
        file_rel_path = excluded.file_rel_path,
        excerpt = excluded.excerpt,
        headings_json = excluded.headings_json,
        saved_at = excluded.saved_at,
        updated_at = excluded.updated_at,
        size_bytes = excluded.size_bytes
    ";

pub(crate) fn bulk_add_tag_tx(
    conn: &Connection,
    ids: &[String],
    cleaned_tag: &str,
) -> CoreResult<()> {
    conn.execute(
        "INSERT OR IGNORE INTO tags (name) VALUES (?1)",
        params![cleaned_tag],
    )?;
    {
        let mut stmt = conn.prepare_cached(
            "INSERT OR IGNORE INTO item_tags (item_id, tag_name) VALUES (?1, ?2)",
        )?;
        for id in ids {
            stmt.execute(params![id, cleaned_tag])?;
        }
    }
    Ok(())
}

pub(crate) fn bulk_remove_tag_tx(
    conn: &Connection,
    ids: &[String],
    cleaned_tag: &str,
) -> CoreResult<()> {
    let mut stmt = conn.prepare_cached(
        "DELETE FROM item_tags WHERE item_id = ?1 AND tag_name = ?2 COLLATE NOCASE",
    )?;
    for id in ids {
        stmt.execute(params![id, cleaned_tag])?;
    }
    Ok(())
}

pub(crate) fn bulk_move_collection_tx(
    conn: &Connection,
    ids: &[String],
    collection_id: &str,
) -> CoreResult<()> {
    let mut stmt = conn.prepare_cached("UPDATE items SET collection_id = ?2 WHERE id = ?1")?;
    for id in ids {
        stmt.execute(params![id, collection_id])?;
    }
    Ok(())
}

pub fn create_collection_tx(
    conn: &Connection,
    id: &str,
    name: &str,
    parent_id: Option<&str>,
    now_iso: &str,
) -> CoreResult<CollectionNode> {
    let cleaned = name.trim();
    let sort_order: i64 = conn.query_row(
        "SELECT COALESCE(MAX(sort_order), 0) + 10 FROM collections",
        [],
        |r| r.get(0),
    )?;
    conn.execute(
        "
        INSERT INTO collections (id, name, parent_id, sort_order, is_system, updated_at)
        VALUES (?1, ?2, ?3, ?4, 0, ?5)
        ",
        params![id, cleaned, parent_id, sort_order, now_iso],
    )?;
    Ok(CollectionNode {
        id: id.to_string(),
        name: cleaned.to_string(),
        is_system: None,
        children: Vec::new(),
    })
}

pub fn upsert_marker_tx(conn: &Connection, marker: &Marker) -> CoreResult<()> {
    if let Some(owner_item_id) = conn
        .query_row(
            "SELECT item_id FROM markers WHERE id = ?1",
            params![marker.id],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        && owner_item_id != marker.item_id
    {
        return Err(CoreError::InvalidInput(format!(
            "marker ID {} is already owned by item {owner_item_id}",
            marker.id
        )));
    }
    conn.execute(
        "
        INSERT INTO markers (
            id, item_id, child_id, sort_order, color, quote, note,
            anchor_kind, anchor_json, anchor_label, manual, anchor_linked,
            created_at, updated_at
        )
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, '{}', ?9, ?10, 1, ?11, datetime('now'))
        ON CONFLICT(id) DO UPDATE SET
            child_id = excluded.child_id,
            sort_order = excluded.sort_order,
            color = excluded.color,
            quote = excluded.quote,
            note = excluded.note,
            anchor_label = excluded.anchor_label,
            manual = excluded.manual,
            updated_at = excluded.updated_at
        ",
        params![
            marker.id,
            marker.item_id,
            marker.child_id,
            marker.order,
            marker.color.as_str(),
            marker.quote,
            marker.note.as_deref().unwrap_or(""),
            if marker.manual.unwrap_or(false) {
                "manual"
            } else {
                "text_quote"
            },
            marker.anchor,
            i32::from(marker.manual.unwrap_or(false)),
            if marker.created.is_empty() {
                "1970-01-01T00:00:00Z"
            } else {
                marker.created.as_str()
            },
        ],
    )?;
    conn.execute(
        "UPDATE items SET quote_count = (SELECT COUNT(*) FROM markers WHERE item_id = ?1) WHERE id = ?1",
        params![marker.item_id],
    )?;
    Ok(())
}

pub fn delete_marker_tx(conn: &Connection, item_id: &str, marker_id: &str) -> CoreResult<()> {
    conn.execute(
        "DELETE FROM markers WHERE item_id = ?1 AND id = ?2",
        params![item_id, marker_id],
    )?;
    conn.execute(
        "UPDATE items SET quote_count = (SELECT COUNT(*) FROM markers WHERE item_id = ?1) WHERE id = ?1",
        params![item_id],
    )?;
    Ok(())
}

pub fn replace_markers_tx(conn: &Connection, item_id: &str, markers: &[Marker]) -> CoreResult<()> {
    // Capture remote highlight identities BEFORE the delete+reinsert cycle: the remote
    // id is sync-internal state the domain model does not carry, so a naive rewrite
    // would strip it — subsequent pushes would then duplicate highlights upstream
    // instead of updating them (Slice 5A final-fix Block 2).
    let mut remote_ids: std::collections::HashMap<String, String> =
        std::collections::HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT id, raindrop_highlight_id FROM markers WHERE item_id = ?1 AND raindrop_highlight_id IS NOT NULL AND raindrop_highlight_id != ''",
        )?;
        let rows = stmt.query_map(params![item_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (id, remote) = row?;
            remote_ids.insert(id, remote);
        }
    }
    conn.execute("DELETE FROM markers WHERE item_id = ?1", params![item_id])?;
    {
        let mut stmt = conn.prepare_cached(
            "
            INSERT INTO markers (
                id, item_id, child_id, sort_order, color, quote, note,
                anchor_kind, anchor_json, anchor_label, manual, anchor_linked,
                created_at, updated_at, raindrop_highlight_id
            )
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, '{}', ?9, ?10, 1, ?11, datetime('now'), ?12)
            ",
        )?;
        for m in markers {
            stmt.execute(params![
                m.id,
                item_id,
                m.child_id,
                m.order,
                m.color.as_str(),
                m.quote,
                m.note.as_deref().unwrap_or(""),
                if m.manual.unwrap_or(false) {
                    "manual"
                } else {
                    "text_quote"
                },
                m.anchor,
                i32::from(m.manual.unwrap_or(false)),
                if m.created.is_empty() {
                    "1970-01-01T00:00:00Z"
                } else {
                    m.created.as_str()
                },
                remote_ids.get(&m.id),
            ])?;
        }
    }
    conn.execute(
        "UPDATE items SET quote_count = (SELECT COUNT(*) FROM markers WHERE item_id = ?1) WHERE id = ?1",
        params![item_id],
    )?;
    Ok(())
}

pub fn set_item_has_note_tx(conn: &Connection, item_id: &str, has_note: bool) -> CoreResult<()> {
    conn.execute(
        "UPDATE items SET has_note = ?2 WHERE id = ?1",
        params![item_id, i32::from(has_note)],
    )?;
    Ok(())
}

pub fn set_item_note_meta_tx(
    conn: &Connection,
    item_id: &str,
    note_hash: &str,
    file_size: Option<u64>,
    file_mtime_ns: Option<i64>,
) -> CoreResult<()> {
    conn.execute(
        "UPDATE items SET note_hash = ?2, note_file_size = ?3, note_file_mtime_ns = ?4 WHERE id = ?1",
        params![item_id, note_hash, file_size.map(|v| v as i64), file_mtime_ns],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::CatalogBundleChild;
    use tempfile::tempdir;

    static FIRST_WRITER_BLOCKED: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);
    static SECOND_WRITER_BLOCKED: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);

    fn first_writer_busy(count: i32) -> bool {
        FIRST_WRITER_BLOCKED.store(true, std::sync::atomic::Ordering::SeqCst);
        std::thread::sleep(std::time::Duration::from_millis(1));
        count < 5_000
    }

    fn second_writer_busy(count: i32) -> bool {
        SECOND_WRITER_BLOCKED.store(true, std::sync::atomic::Ordering::SeqCst);
        std::thread::sleep(std::time::Duration::from_millis(1));
        count < 5_000
    }

    fn sample_catalog_record(id: &str) -> CatalogRecord {
        CatalogRecord {
            schema: 1,
            id: id.into(),
            title: "和文組版バンドル".into(),
            url: "https://TYPE.EXAMPLE.JP:443/linespacing/#section".into(),
            host: "type.example.jp".into(),
            format: ClipFormat::Bundle,
            path: format!("clips/2026/10/29/{id}-bundle/"),
            file_stem: "bundle".into(),
            saved_at: "2026-10-29T15:30:00Z".into(),
            updated_at: "2026-10-29T15:30:00Z".into(),
            size_bytes: 1_153_434,
            excerpt: "バンドルの要約".into(),
            cover_url: None,
            cover_path: None,
            link_only: false,
            pages: None,
            duration_sec: None,
            dimensions: None,
            children: vec![
                CatalogBundleChild {
                    id: format!("{id}-p1"),
                    title: "第1章 行送り".into(),
                    url: "https://type.example.jp/linespacing/1".into(),
                    host: "type.example.jp".into(),
                    file_rel_path: "pages/p1.md".into(),
                    saved_at: "2026-10-29T15:30:00Z".into(),
                    updated_at: "2026-10-29T15:30:00Z".into(),
                    size_bytes: 4096,
                    excerpt: "行送り基準".into(),
                    headings: vec!["行送りの基本".into()],
                },
                CatalogBundleChild {
                    id: format!("{id}-p2"),
                    title: "第2章 約物".into(),
                    url: "https://type.example.jp/linespacing/2".into(),
                    host: "type.example.jp".into(),
                    file_rel_path: "pages/p2.md".into(),
                    saved_at: "2026-10-29T15:30:00Z".into(),
                    updated_at: "2026-10-29T15:30:00Z".into(),
                    size_bytes: 3072,
                    excerpt: "約物詰め".into(),
                    headings: vec!["句読点の扱い".into()],
                },
            ],
        }
    }

    #[test]
    fn initializes_v11_schema_protects_unsorted_and_projects_bundle_without_clobbering_state() {
        let dir = tempdir().expect("tempdir");
        let db_path = dir.path().join("state.db");
        let mut store = StateStore::open_file(&db_path).expect("open state.db");

        assert_eq!(
            store.schema_version().expect("version"),
            LATEST_SCHEMA_VERSION
        );
        assert!(matches!(
            store.delete_collection(UNSORTED_COLLECTION_ID),
            Err(CoreError::ProtectedSystemCollection)
        ));

        store
            .upsert_collection("dev", "開発", None, None, 10)
            .expect("add dev");
        store
            .upsert_collection("dev-rust", "Rust", Some("dev"), None, 20)
            .expect("add rust child");

        let cols = store.list_collections().expect("list collections");
        assert_eq!(cols[0].id, "unsorted");
        assert_eq!(cols[0].is_system, Some(true));
        assert_eq!(cols[1].children[0].id, "dev-rust");

        let mut rec = sample_catalog_record("wc-20261029-1530");
        store.project_catalog(&[rec.clone()]).expect("project 1");
        store
            .set_item_collection(&rec.id, "dev-rust")
            .expect("move col");
        store
            .set_item_flags(&rec.id, false, true, true)
            .expect("set user flags");
        store
            .set_item_tags(&rec.id, &["typography".into(), "rust".into()])
            .expect("set tags");
        store
            .upsert_marker(&Marker {
                id: "mk-1".into(),
                item_id: rec.id.clone(),
                child_id: Some("wc-20261029-1530-p1".into()),
                order: 10.0,
                color: MarkerColor::Orange,
                quote: "行送りは 1.7〜1.8 倍".into(),
                note: Some("見出しは締める".into()),
                anchor: "§1".into(),
                created: "2026-10-29".into(),
                manual: None,
            })
            .expect("upsert 12-color marker");

        // Re-projecting catalog updates title without clobbering user collection/fav/unread state
        rec.title = "和文組版バンドル（改訂）".into();
        store.project_catalog(&[rec.clone()]).expect("project 2");

        let loaded = store.get_item(&rec.id).expect("get item").expect("exists");
        assert_eq!(loaded.title, "和文組版バンドル（改訂）");
        assert_eq!(loaded.collection, "Rust");
        assert!(!loaded.unread);
        assert!(loaded.fav);
        assert_eq!(loaded.tags, vec!["rust", "typography"]);

        let children = store.get_bundle_children(&rec.id).expect("bundle children");
        assert_eq!(children.len(), 2);
        assert_eq!(children[0].headings, vec!["行送りの基本"]);

        let counts = store.get_nav_counts().expect("counts");
        assert_eq!(counts.all, 1);
        assert_eq!(counts.fav, 1);
        assert_eq!(counts.noted, 1);
        assert_eq!(counts.colors.get("orange"), Some(&1));
        assert_eq!(counts.colors.get("yellow"), Some(&0));

        // Logical soft delete hides from active & increments trash count
        store
            .soft_delete_item(&rec.id, "2026-12-15T00:00:00Z", "ユーザー操作")
            .expect("soft delete");
        let after_trash = store.get_nav_counts().expect("counts after trash");
        assert_eq!(after_trash.all, 0);
        assert_eq!(after_trash.trash, 1);

        // VACUUM INTO backup produces a readable snapshot
        let bak_path = dir.path().join("backup-state.db");
        store.backup_to(&bak_path).expect("vacuum backup");
        let restored = StateStore::open_file(&bak_path).expect("open backup");
        assert_eq!(restored.get_nav_counts().expect("backup counts").trash, 1);
    }

    #[test]
    fn normalizes_canonical_urls_consistently() {
        assert_eq!(
            normalize_canonical_url("HTTPS://Example.COM:443/article/1/#top"),
            "https://example.com/article/1"
        );
        assert_eq!(
            normalize_canonical_url("http://example.com:80/a?b=1"),
            "http://example.com/a?b=1"
        );
    }

    // ADR-07 / Slice 1F-2: every shared vector in tests/fixtures/url-normalization-vectors.json
    // must normalize byte-identically to the TypeScript implementation in
    // src/core/ingest/ingestLogic.ts, including host-trailing `#`, pathless fragments,
    // pathless query+fragment, query case preservation, and default ports.
    #[test]
    fn canonical_normalization_matches_shared_parity_fixture() {
        #[derive(serde::Deserialize)]
        struct Vector {
            input: String,
            output: String,
        }
        #[derive(serde::Deserialize)]
        struct Fixture {
            canonical: Vec<Vector>,
        }
        let raw = include_str!("../../../../tests/fixtures/url-normalization-vectors.json");
        let fixture: Fixture =
            serde_json::from_str(raw).expect("parse url-normalization-vectors.json");
        assert!(
            fixture.canonical.len() >= 20,
            "canonical fixture coverage must not shrink"
        );
        for vector in &fixture.canonical {
            let actual = normalize_canonical_url(&vector.input);
            assert_eq!(
                actual, vector.output,
                "canonical vector {:?} diverged",
                vector.input
            );
        }
    }

    #[test]
    fn concurrent_upsert_same_marker_id_preserves_owner_and_content() {
        let dir = tempdir().expect("tempdir");
        let db_path = dir.path().join("state.db");
        let first = sample_catalog_record("wc-race-first");
        let second = sample_catalog_record("wc-race-second");
        let mut lock_holder = StateStore::open_file(&db_path).expect("open lock holder");
        lock_holder
            .project_catalog(&[first.clone(), second.clone()])
            .expect("project race items");
        let mut first_store = StateStore::open_file(&db_path).expect("open first connection");
        let mut second_store = StateStore::open_file(&db_path).expect("open second connection");
        FIRST_WRITER_BLOCKED.store(false, std::sync::atomic::Ordering::SeqCst);
        SECOND_WRITER_BLOCKED.store(false, std::sync::atomic::Ordering::SeqCst);
        first_store
            .connection()
            .busy_handler(Some(first_writer_busy))
            .expect("set first busy handler");
        second_store
            .connection()
            .busy_handler(Some(second_writer_busy))
            .expect("set second busy handler");

        lock_holder
            .connection()
            .execute_batch("BEGIN IMMEDIATE")
            .expect("hold database write lock");
        let marker_for = |item_id: &str, quote: &str| Marker {
            id: "shared-race-marker".into(),
            item_id: item_id.into(),
            child_id: None,
            order: 10.0,
            color: MarkerColor::Blue,
            quote: quote.into(),
            note: None,
            anchor: quote.into(),
            created: "2026-12-15T10:00:00Z".into(),
            manual: Some(true),
        };
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(3));
        let first_barrier = barrier.clone();
        let first_id = first.id.clone();
        let first_handle = std::thread::spawn(move || {
            first_barrier.wait();
            first_store.upsert_marker(&marker_for(&first_id, "first owner quote"))
        });
        let second_barrier = barrier.clone();
        let second_id = second.id.clone();
        let second_handle = std::thread::spawn(move || {
            second_barrier.wait();
            second_store.upsert_marker(&marker_for(&second_id, "second owner quote"))
        });
        barrier.wait();
        let wait_started = std::time::Instant::now();
        while !(FIRST_WRITER_BLOCKED.load(std::sync::atomic::Ordering::SeqCst)
            && SECOND_WRITER_BLOCKED.load(std::sync::atomic::Ordering::SeqCst))
        {
            assert!(
                wait_started.elapsed() < std::time::Duration::from_secs(2),
                "both writers should be blocked behind the test write lock"
            );
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        lock_holder
            .connection()
            .execute_batch("ROLLBACK")
            .expect("release database write lock");

        let first_result = first_handle.join().expect("join first upsert");
        let second_result = second_handle.join().expect("join second upsert");
        let results = [first_result, second_result];
        assert_eq!(
            results.iter().filter(|result| result.is_ok()).count(),
            1,
            "exactly one concurrent writer may win the shared marker ID: {results:?}"
        );
        assert!(
            results.iter().any(|result| matches!(
                result,
                Err(CoreError::InvalidInput(message)) if message.contains("already owned")
            )),
            "the losing writer must receive an ownership error rather than silently overwriting: {results:?}"
        );

        let (owner, quote): (String, String) = lock_holder
            .connection()
            .query_row(
                "SELECT item_id, quote FROM markers WHERE id = 'shared-race-marker'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("load raced marker");
        assert!(
            (owner == first.id && quote == "first owner quote")
                || (owner == second.id && quote == "second owner quote"),
            "marker owner and content diverged after the race: owner={owner}, quote={quote}"
        );
    }

    #[test]
    fn nav_counts_and_known_tags_match_with_and_without_trash() {
        let dir = tempdir().expect("tempdir");
        let db_path = dir.path().join("state.db");
        let mut store = StateStore::open_file(&db_path).expect("open state");
        store
            .upsert_collection("col-dev", "開発", None, None, 10)
            .expect("col");

        let mut rec1 = sample_catalog_record("wc-1");
        rec1.url = "https://example.test/1".into();
        let mut rec2 = sample_catalog_record("wc-2");
        rec2.url = "https://example.test/2".into();
        store.project_catalog(&[rec1, rec2]).expect("project");
        store.set_item_collection("wc-1", "col-dev").expect("move");
        store.toggle_item_fav("wc-1").expect("fav");
        store.set_item_has_note("wc-1", true).expect("note");
        store
            .bulk_add_tag(&["wc-1".into(), "wc-2".into()], "shared")
            .expect("shared tag");
        store
            .bulk_add_tag(&["wc-2".into()], "trash-only")
            .expect("trash-only tag");
        store
            .upsert_marker(&Marker {
                id: "m1".into(),
                item_id: "wc-1".into(),
                child_id: None,
                order: 1.0,
                color: MarkerColor::Teal,
                quote: "q1".into(),
                note: None,
                anchor: "§1".into(),
                created: "2026-12-27".into(),
                manual: None,
            })
            .expect("m1");
        store
            .upsert_marker(&Marker {
                id: "m2".into(),
                item_id: "wc-2".into(),
                child_id: None,
                order: 1.0,
                color: MarkerColor::Teal,
                quote: "q2".into(),
                note: None,
                anchor: "§1".into(),
                created: "2026-12-27".into(),
                manual: None,
            })
            .expect("m2");
        store
            .upsert_marker(&Marker {
                id: "m3".into(),
                item_id: "wc-2".into(),
                child_id: None,
                order: 2.0,
                color: MarkerColor::Purple,
                quote: "q3".into(),
                note: None,
                anchor: "§2".into(),
                created: "2026-12-27".into(),
                manual: None,
            })
            .expect("m3");

        // Fast path: trash == 0
        let c0 = store.get_nav_counts().expect("counts trash=0");
        assert_eq!(c0.all, 2);
        assert_eq!(c0.trash, 0);
        assert_eq!(c0.fav, 1);
        assert_eq!(c0.noted, 1);
        assert_eq!(c0.collections.get("col-dev"), Some(&1));
        assert_eq!(c0.collections.get("unsorted"), Some(&1));
        assert_eq!(c0.tags.get("shared"), Some(&2));
        assert_eq!(c0.tags.get("trash-only"), Some(&1));
        assert_eq!(c0.colors.get("teal"), Some(&2));
        assert_eq!(c0.colors.get("purple"), Some(&1));
        assert_eq!(
            store.list_known_tags().expect("tags trash=0"),
            vec!["shared", "trash-only"]
        );

        // Trashed path: trash > 0 must exclude wc-2 from counts and known tags
        store
            .soft_delete_item("wc-2", "2026-12-27T12:00:00Z", "local")
            .expect("trash");
        let c1 = store.get_nav_counts().expect("counts trash=1");
        assert_eq!(c1.all, 1);
        assert_eq!(c1.trash, 1);
        assert_eq!(c1.collections.get("col-dev"), Some(&1));
        assert_eq!(c1.collections.get("unsorted"), Some(&0));
        assert_eq!(c1.tags.get("shared"), Some(&1));
        assert_eq!(c1.tags.get("trash-only"), None);
        assert_eq!(c1.colors.get("teal"), Some(&1));
        assert_eq!(c1.colors.get("purple"), Some(&0));
        assert_eq!(
            store.list_known_tags().expect("tags trash=1"),
            vec!["shared"]
        );

        // Simulate pre-2E v3 database missing Slice 2E covering indexes and verify lazy upgrade
        store
            .connection()
            .execute_batch(
                "
                DROP INDEX idx_item_tags_tag;
                DROP INDEX idx_item_tags_tag_nocase;
                DROP INDEX idx_items_trashed_id;
                DROP INDEX idx_items_active_fav;
                DROP INDEX idx_items_active_noted;
                DROP INDEX idx_items_active_format_saved;
                DROP INDEX idx_items_active_title;
                ",
            )
            .expect("drop perf indexes");
        drop(store);

        let reopened = StateStore::open_file(&db_path).expect("reopen upgrades indexes");
        let upgraded: i64 = reopened
            .connection()
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name IN (
                    'idx_item_tags_tag',
                    'idx_item_tags_tag_nocase',
                    'idx_items_trashed_id',
                    'idx_items_active_fav',
                    'idx_items_active_noted',
                    'idx_items_active_format_saved',
                    'idx_items_active_title'
                )",
                [],
                |r| r.get(0),
            )
            .expect("count upgraded indexes");
        assert_eq!(upgraded, 7);
        assert_eq!(reopened.get_nav_counts().expect("reopened counts").trash, 1);
    }

    #[test]
    fn catalog_column_mutations_invalidate_projection_fingerprint() {
        let fingerprint = CatalogFileFingerprint {
            bytes: 1234,
            sha256: "deadbeef".repeat(8),
        };
        let seed = |store: &mut StateStore| {
            let rec = sample_catalog_record("wc-fingerprint-seed");
            store
                .project_catalog_with_fingerprint(&[rec], &fingerprint)
                .expect("seed fingerprint");
            assert!(
                store
                    .get_catalog_projection_state()
                    .expect("read fp")
                    .is_some(),
                "fingerprint must be present after seeded projection"
            );
        };
        let assert_invalidated = |store: &StateStore, label: &str| {
            assert!(
                store
                    .get_catalog_projection_state()
                    .expect("read fp")
                    .is_none(),
                "catalog_projection_state must be invalidated by {label}"
            );
        };

        // 1. fingerprint-less project_catalog invalidates.
        let dir = tempfile::tempdir().expect("tempdir");
        let mut store = StateStore::open_file(&dir.path().join("state.db")).expect("open");
        seed(&mut store);
        store
            .project_catalog(&[sample_catalog_record("wc-fingerprint-seed")])
            .expect("plain project");
        assert_invalidated(&store, "project_catalog without fingerprint");

        // 2. reorder_bundle_children invalidates.
        let dir = tempfile::tempdir().expect("tempdir");
        let mut store = StateStore::open_file(&dir.path().join("state.db")).expect("open");
        seed(&mut store);
        store
            .reorder_bundle_children(
                "wc-fingerprint-seed",
                &[
                    "wc-fingerprint-seed-p2".to_string(),
                    "wc-fingerprint-seed-p1".to_string(),
                ],
            )
            .expect("reorder");
        assert_invalidated(&store, "reorder_bundle_children");

        // 3. create_bundle_from_items invalidates.
        let dir = tempfile::tempdir().expect("tempdir");
        let mut store = StateStore::open_file(&dir.path().join("state.db")).expect("open");
        seed(&mut store);
        for suffix in ["src-a", "src-b"] {
            let mut plain = sample_catalog_record(&format!("wc-fp-{suffix}"));
            plain.format = ClipFormat::Html;
            plain.children = Vec::new();
            store.project_catalog(&[plain]).expect("project source");
        }
        store
            .project_catalog_with_fingerprint(
                &[sample_catalog_record("wc-fingerprint-seed")],
                &fingerprint,
            )
            .expect("reseed fingerprint");
        assert!(
            store
                .get_catalog_projection_state()
                .expect("read fp")
                .is_some()
        );
        store
            .create_bundle_from_items(
                "wc-fp-new-bundle",
                Some("結合"),
                &["wc-fp-src-a".to_string(), "wc-fp-src-b".to_string()],
                "2026-12-15T10:00:00Z",
            )
            .expect("create bundle");
        assert_invalidated(&store, "create_bundle_from_items");

        // 4. update_item_url invalidates.
        let dir = tempfile::tempdir().expect("tempdir");
        let mut store = StateStore::open_file(&dir.path().join("state.db")).expect("open");
        seed(&mut store);
        store
            .update_item_url(
                "wc-fingerprint-seed",
                "https://type.example.jp/changed",
                "type.example.jp",
                "2026-12-15T10:00:00Z",
            )
            .expect("update url");
        assert_invalidated(&store, "update_item_url");

        // 5. update_item_content_projection invalidates.
        let dir = tempfile::tempdir().expect("tempdir");
        let mut store = StateStore::open_file(&dir.path().join("state.db")).expect("open");
        seed(&mut store);
        store
            .update_item_content_projection(
                "wc-fingerprint-seed",
                "retitled",
                "excerpt",
                42,
                "2026-12-15T10:00:00Z",
            )
            .expect("update content projection");
        assert_invalidated(&store, "update_item_content_projection");
    }
    #[test]
    fn ui4_pre_ui4_settings_json_without_reading_font_custom_deserializes_with_defaults() {
        // Backward-compatibility lock: a pre-UI-4 `viewer_settings` payload lacks
        // `readingFontCustom`. Without serde defaults the whole struct would fall back
        // to `Default`, silently resetting theme/externalEditorCommand on upgrade.
        let pre_ui4_json = r#"{
            "theme": "Light",
            "readingFontSize": 18,
            "readingFontFamily": "serif",
            "externalEditorCommand": "code --wait",
            "watchDebounceMs": 500,
            "maxImportSizeMb": 200
        }"#;
        let parsed: AppSettings =
            serde_json::from_str(pre_ui4_json).expect("pre-UI-4 JSON must deserialize");
        assert_eq!(parsed.theme, "Light");
        assert_eq!(parsed.reading_font_size, 18);
        assert_eq!(parsed.reading_font_family, "serif");
        assert_eq!(parsed.external_editor_command, "code --wait");
        assert_eq!(parsed.watch_debounce_ms, 500);
        assert_eq!(parsed.max_import_size_mb, 200);
        assert_eq!(parsed.reading_font_custom, "");
    }

    #[test]
    fn ui4_custom_reading_font_round_trips_through_state_db() {
        let dir = tempdir().expect("tempdir");
        let db_path = dir.path().join("state.db");
        let mut store = StateStore::open_file(&db_path).expect("open state.db");
        let mut settings = store.get_app_settings().expect("default settings");
        settings.reading_font_family = "custom".into();
        settings.reading_font_custom = "Hiragino Mincho ProN".into();
        let saved = store
            .save_app_settings(&settings)
            .expect("save custom font");
        assert_eq!(saved.reading_font_family, "custom");
        assert_eq!(saved.reading_font_custom, "Hiragino Mincho ProN");

        // Re-open the database to prove persistence across restarts.
        drop(store);
        let reopened = StateStore::open_file(&db_path).expect("reopen state.db");
        let loaded = reopened.get_app_settings().expect("load settings");
        assert_eq!(loaded.reading_font_family, "custom");
        assert_eq!(loaded.reading_font_custom, "Hiragino Mincho ProN");
    }

    #[test]
    fn adr06_pre4d_settings_json_deserializes_with_safe_auto_read_defaults() {
        // Pre-4D state.db JSON lacks all three auto-read keys — every pre-existing
        // field must survive while the new fields take their safe defaults:
        // master OFF, delay 3s, scroll-end ON (inert while the master is off).
        let legacy = r#"{
            "theme": "Light",
            "readingFontSize": 18,
            "readingFontFamily": "custom",
            "readingFontCustom": "Hiragino Mincho ProN",
            "externalEditorCommand": "mm_editor",
            "watchDebounceMs": 450,
            "maxImportSizeMb": 42
        }"#;
        let parsed: AppSettings =
            serde_json::from_str(legacy).expect("pre-4D JSON must still deserialize");
        assert_eq!(parsed.theme, "Light");
        assert_eq!(parsed.reading_font_size, 18);
        assert_eq!(parsed.reading_font_family, "custom");
        assert_eq!(parsed.reading_font_custom, "Hiragino Mincho ProN");
        assert_eq!(parsed.external_editor_command, "mm_editor");
        assert_eq!(parsed.watch_debounce_ms, 450);
        assert_eq!(parsed.max_import_size_mb, 42);
        assert!(!parsed.auto_mark_read, "master switch must default OFF");
        assert_eq!(parsed.auto_mark_read_delay_sec, 3);
        assert!(
            parsed.auto_mark_read_on_scroll_end,
            "scroll-end defaults ON"
        );
    }

    #[test]
    fn adr06_save_app_settings_clamps_delay_and_roundtrips() {
        let dir = tempdir().expect("tempdir");
        let mut store = StateStore::open_file(&dir.path().join("state.db")).expect("open");

        let mut settings = AppSettings {
            auto_mark_read: true,
            auto_mark_read_delay_sec: 999,
            auto_mark_read_on_scroll_end: false,
            ..AppSettings::default()
        };
        let saved = store.save_app_settings(&settings).expect("save clamped");
        assert!(saved.auto_mark_read);
        assert_eq!(
            saved.auto_mark_read_delay_sec, 60,
            "999 clamps to the 60s ceiling"
        );
        assert!(!saved.auto_mark_read_on_scroll_end);

        settings.auto_mark_read_delay_sec = 0;
        let saved = store.save_app_settings(&settings).expect("save floor");
        assert_eq!(
            saved.auto_mark_read_delay_sec, 1,
            "0 clamps to the 1s floor"
        );

        settings.auto_mark_read_delay_sec = 12;
        let saved = store.save_app_settings(&settings).expect("save exact");
        assert_eq!(saved.auto_mark_read_delay_sec, 12);

        // Roundtrip through the database proves persistence across restarts.
        drop(store);
        let reopened = StateStore::open_file(&dir.path().join("state.db")).expect("reopen");
        let loaded = reopened.get_app_settings().expect("load");
        assert!(loaded.auto_mark_read);
        assert_eq!(loaded.auto_mark_read_delay_sec, 12);
        assert!(!loaded.auto_mark_read_on_scroll_end);
    }

    #[test]
    fn ui4_save_app_settings_normalizes_family_and_sanitizes_custom_name() {
        let dir = tempdir().expect("tempdir");
        let mut store = StateStore::open_file(&dir.path().join("state.db")).expect("open");

        // Unknown family falls back to sans.
        let unknown = AppSettings {
            reading_font_family: "monospace".into(),
            ..AppSettings::default()
        };
        let saved = store
            .save_app_settings(&unknown)
            .expect("save unknown family");
        assert_eq!(saved.reading_font_family, "sans");

        // CSS-injection characters are stripped and the value is trimmed.
        let hostile = AppSettings {
            reading_font_family: "custom".into(),
            reading_font_custom: "  evil\"; } body { color: red\n".into(),
            ..AppSettings::default()
        };
        let saved = store
            .save_app_settings(&hostile)
            .expect("save hostile font");
        assert_eq!(saved.reading_font_family, "custom");
        assert!(!saved.reading_font_custom.contains(';'));
        assert!(!saved.reading_font_custom.contains('{'));
        assert!(!saved.reading_font_custom.contains('}'));
        assert!(!saved.reading_font_custom.contains('\"'));
        assert!(!saved.reading_font_custom.contains('\n'));
        assert_eq!(saved.reading_font_custom, saved.reading_font_custom.trim());

        // Length is capped at 128 characters.
        let long = AppSettings {
            reading_font_family: "custom".into(),
            reading_font_custom: "a".repeat(200),
            ..AppSettings::default()
        };
        let saved = store.save_app_settings(&long).expect("save long font");
        assert_eq!(saved.reading_font_custom.len(), 128);
    }
}
