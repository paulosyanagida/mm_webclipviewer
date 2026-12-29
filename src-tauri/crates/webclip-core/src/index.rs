use std::collections::HashSet;
use std::path::Path;

use rusqlite::{Connection, Transaction, params};
use unicode_normalization::UnicodeNormalization;

use crate::CoreResult;
use crate::model::{IndexDocument, SearchHit};

/// Normalizes text identically to TypeScript (`input.normalize('NFKC').toLowerCase()`).
pub fn normalize_search_text(input: &str) -> String {
    input.nfkc().collect::<String>().to_lowercase()
}

/// Reconstructable SQLite WAL Two-Tier Search Index (Phase 0.5 Spike 1 verified):
/// - Tier 1 (fast metadata): `doc_meta` + `doc_meta_fts` (trigram) + `doc_bigrams` (2-char WITHOUT ROWID)
/// - Tier 2 (isolated full body): `doc_body` + `doc_body_fts` (trigram)
///
/// Keeps 30,000-doc 3+ char metadata p95 < 15ms and 2-char p95 < 4ms without body overflow-page scans.
pub struct SearchIndex {
    conn: Connection,
    fts_case_sensitive: bool,
}

impl SearchIndex {
    pub fn open_file(path: &Path) -> CoreResult<Self> {
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    pub fn open_in_memory() -> CoreResult<Self> {
        let conn = Connection::open_in_memory()?;
        Self::init(conn)
    }

    fn init(conn: Connection) -> CoreResult<Self> {
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA foreign_keys = ON;
            PRAGMA cache_size = -65536;
            PRAGMA temp_store = MEMORY;

            CREATE TABLE IF NOT EXISTS index_meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS doc_meta (
                doc_rowid INTEGER PRIMARY KEY,
                item_id TEXT NOT NULL UNIQUE,
                title TEXT NOT NULL,
                url TEXT NOT NULL,
                quotes TEXT NOT NULL,
                note TEXT NOT NULL,
                tags TEXT NOT NULL,
                excerpt TEXT NOT NULL,
                content_hash TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_doc_meta_rowid_item ON doc_meta(doc_rowid, item_id);

            CREATE TABLE IF NOT EXISTS doc_body (
                doc_rowid INTEGER PRIMARY KEY REFERENCES doc_meta(doc_rowid) ON DELETE CASCADE,
                body TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS doc_bigrams (
                gram TEXT NOT NULL,
                priority INTEGER NOT NULL,
                item_id TEXT NOT NULL,
                PRIMARY KEY (gram, priority, item_id)
            ) WITHOUT ROWID;

            CREATE INDEX IF NOT EXISTS idx_doc_bigrams_item ON doc_bigrams(item_id);

            CREATE VIRTUAL TABLE IF NOT EXISTS doc_meta_fts USING fts5(
                title,
                url,
                quotes,
                note,
                tags,
                excerpt,
                content='doc_meta',
                content_rowid='doc_rowid',
                tokenize='trigram case_sensitive 1'
            );

            CREATE VIRTUAL TABLE IF NOT EXISTS doc_body_fts USING fts5(
                body,
                content='doc_body',
                content_rowid='doc_rowid',
                tokenize='trigram case_sensitive 1'
            );

            CREATE TRIGGER IF NOT EXISTS doc_meta_ai AFTER INSERT ON doc_meta BEGIN
                INSERT INTO doc_meta_fts(rowid, title, url, quotes, note, tags, excerpt)
                VALUES (new.doc_rowid, new.title, new.url, new.quotes, new.note, new.tags, new.excerpt);
            END;

            CREATE TRIGGER IF NOT EXISTS doc_meta_ad AFTER DELETE ON doc_meta BEGIN
                INSERT INTO doc_meta_fts(doc_meta_fts, rowid, title, url, quotes, note, tags, excerpt)
                VALUES ('delete', old.doc_rowid, old.title, old.url, old.quotes, old.note, old.tags, old.excerpt);
            END;

            CREATE TRIGGER IF NOT EXISTS doc_meta_au AFTER UPDATE ON doc_meta BEGIN
                INSERT INTO doc_meta_fts(doc_meta_fts, rowid, title, url, quotes, note, tags, excerpt)
                VALUES ('delete', old.doc_rowid, old.title, old.url, old.quotes, old.note, old.tags, old.excerpt);
                INSERT INTO doc_meta_fts(rowid, title, url, quotes, note, tags, excerpt)
                VALUES (new.doc_rowid, new.title, new.url, new.quotes, new.note, new.tags, new.excerpt);
            END;

            CREATE TRIGGER IF NOT EXISTS doc_body_ai AFTER INSERT ON doc_body BEGIN
                INSERT INTO doc_body_fts(rowid, body) VALUES (new.doc_rowid, new.body);
            END;

            CREATE TRIGGER IF NOT EXISTS doc_body_ad AFTER DELETE ON doc_body BEGIN
                INSERT INTO doc_body_fts(doc_body_fts, rowid, body) VALUES ('delete', old.doc_rowid, old.body);
            END;

            CREATE TRIGGER IF NOT EXISTS doc_body_au AFTER UPDATE ON doc_body BEGIN
                INSERT INTO doc_body_fts(doc_body_fts, rowid, body) VALUES ('delete', old.doc_rowid, old.body);
                INSERT INTO doc_body_fts(rowid, body) VALUES (new.doc_rowid, new.body);
            END;
            ",
        )?;
        // Detect whether existing on-disk FTS5 tables were created with `case_sensitive 1`.
        // Pre-2E index.db files use default `case_sensitive 0`, which merges distinct normalized
        // code points like Greek `ς`/`σ` and requires explicit `instr()` post-filtering.
        let fts_case_sensitive = table_sql_has_case_sensitive(&conn, "doc_meta_fts")?
            && table_sql_has_case_sensitive(&conn, "doc_body_fts")?;
        Ok(Self {
            conn,
            fts_case_sensitive,
        })
    }

    pub fn upsert_document(&mut self, doc: &IndexDocument) -> CoreResult<()> {
        let tx = self.conn.transaction()?;
        upsert_in_tx(&tx, doc)?;
        tx.commit()?;
        Ok(())
    }

    /// Inserts or updates a batch of documents inside a single SQLite transaction.
    pub fn bulk_upsert(&mut self, docs: &[IndexDocument]) -> CoreResult<()> {
        let tx = self.conn.transaction()?;
        for doc in docs {
            upsert_in_tx(&tx, doc)?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Phase A batch commit: inserts pre-normalized metadata and pre-extracted 2-grams
    /// inside a single transaction after `begin_rebuild_clear()` without writing `doc_body` yet.
    pub fn bulk_upsert_prepared_meta(&mut self, docs: &[PreparedMetaDoc]) -> CoreResult<()> {
        if docs.is_empty() {
            return Ok(());
        }
        let tx = self.conn.transaction()?;
        for doc in docs {
            upsert_prepared_meta_in_tx(&tx, doc, false)?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Phase B batch commit: inserts/updates pre-normalized full bodies into `doc_body` (and via
    /// triggers `doc_body_fts`) for items already present in `doc_meta`. Items purged concurrently
    /// (missing from `doc_meta`) are safely skipped.
    pub fn bulk_upsert_prepared_body(&mut self, docs: &[PreparedBodyDoc]) -> CoreResult<()> {
        if docs.is_empty() {
            return Ok(());
        }
        let tx = self.conn.transaction()?;
        for doc in docs {
            let doc_rowid: Option<i64> = {
                let mut stmt =
                    tx.prepare_cached("SELECT doc_rowid FROM doc_meta WHERE item_id = ?1")?;
                match stmt.query_row(params![doc.item_id], |r| r.get(0)) {
                    Ok(id) => Some(id),
                    Err(rusqlite::Error::QueryReturnedNoRows) => None,
                    Err(err) => return Err(err.into()),
                }
            };
            let Some(doc_rowid) = doc_rowid else {
                continue;
            };
            let mut stmt = tx.prepare_cached(
                "
                INSERT INTO doc_body (doc_rowid, body)
                VALUES (?1, ?2)
                ON CONFLICT(doc_rowid) DO UPDATE SET body = excluded.body
                ",
            )?;
            stmt.execute(params![doc_rowid, doc.body])?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Removes an item from `doc_bigrams`, `doc_body`, and `doc_meta` (FTS triggers clean FTS5 tables).
    pub fn delete_document(&mut self, item_id: &str) -> CoreResult<()> {
        let tx = self.conn.transaction()?;
        tx.execute(
            "DELETE FROM doc_bigrams WHERE item_id = ?1",
            params![item_id],
        )?;
        tx.execute(
            "DELETE FROM doc_body WHERE doc_rowid IN (SELECT doc_rowid FROM doc_meta WHERE item_id = ?1)",
            params![item_id],
        )?;
        tx.execute("DELETE FROM doc_meta WHERE item_id = ?1", params![item_id])?;
        tx.commit()?;
        Ok(())
    }

    /// Exposes read-only SQLite connection for diagnostic/benchmark queries.
    pub fn connection(&self) -> &Connection {
        &self.conn
    }

    pub fn document_count(&self) -> CoreResult<u64> {
        let count: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM doc_meta", [], |r| r.get(0))?;
        Ok(u64::try_from(count).unwrap_or(0))
    }

    pub fn body_document_count(&self) -> CoreResult<u64> {
        let count: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM doc_body", [], |r| r.get(0))?;
        Ok(u64::try_from(count).unwrap_or(0))
    }

    /// Reads the crash-safe persisted rebuild state and degraded item count from `index_meta`.
    pub fn rebuild_persisted_state(&self) -> CoreResult<(Option<String>, u64)> {
        let state = self.get_meta(META_KEY_REBUILD_STATE)?;
        let degraded = self
            .get_meta(META_KEY_REBUILD_DEGRADED)?
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(0);
        Ok((state, degraded))
    }

    /// Persists the rebuild lifecycle marker (`in_progress_phase_a`, `in_progress_phase_b`,
    /// `ready`, or `failed`) and degraded item count inside `index_meta`.
    pub fn set_rebuild_persisted_state(
        &mut self,
        state: &str,
        degraded_count: u64,
    ) -> CoreResult<()> {
        let tx = self.conn.transaction()?;
        set_meta_in_tx(&tx, META_KEY_REBUILD_STATE, state)?;
        set_meta_in_tx(&tx, META_KEY_REBUILD_DEGRADED, &degraded_count.to_string())?;
        tx.commit()?;
        Ok(())
    }

    /// Atomically clears all derived search tables and records `in_progress_phase_a` so any
    /// interruption or crash before completion is detected on next startup.
    pub fn begin_rebuild_clear(&mut self) -> CoreResult<()> {
        let tx = self.conn.transaction()?;
        tx.execute("DELETE FROM doc_bigrams", [])?;
        tx.execute("DELETE FROM doc_body", [])?;
        tx.execute("DELETE FROM doc_meta", [])?;
        set_meta_in_tx(&tx, META_KEY_REBUILD_STATE, REBUILD_STATE_PHASE_A)?;
        set_meta_in_tx(&tx, META_KEY_REBUILD_DEGRADED, "0")?;
        tx.commit()?;
        Ok(())
    }

    fn get_meta(&self, key: &str) -> CoreResult<Option<String>> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT value FROM index_meta WHERE key = ?1")?;
        match stmt.query_row(params![key], |r| r.get::<_, String>(0)) {
            Ok(val) => Ok(Some(val)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(err) => Err(err.into()),
        }
    }

    /// Removes every derived document so the index can be rebuilt from catalog + clip files.
    pub fn clear_all(&mut self) -> CoreResult<()> {
        let tx = self.conn.transaction()?;
        tx.execute("DELETE FROM doc_bigrams", [])?;
        tx.execute("DELETE FROM doc_body", [])?;
        tx.execute("DELETE FROM doc_meta", [])?;
        tx.commit()?;
        Ok(())
    }

    /// Stage 1 fast metadata search (`<15ms` for >=3 chars, `<4ms` for 2 chars, `~35ms` for 1 char on 30k docs).
    pub fn search_stage1(&self, term: &str, limit: usize) -> CoreResult<Vec<SearchHit>> {
        let normalized = normalize_search_text(term.trim());
        if normalized.is_empty() {
            return Ok(Vec::new());
        }
        let limit_i64 = sqlite_limit(limit);
        let char_len = normalized.chars().count();

        if char_len == 2 {
            let mut stmt = self.conn.prepare_cached(
                "
                SELECT item_id, -CAST(11 - priority AS REAL) AS rank
                FROM doc_bigrams
                WHERE gram = ?1
                ORDER BY priority ASC, item_id DESC
                LIMIT ?2
                ",
            )?;
            let rows = stmt.query_map(params![normalized, limit_i64], |row| {
                Ok(SearchHit {
                    item_id: row.get(0)?,
                    score: row.get(1)?,
                })
            })?;
            return rows.collect::<Result<Vec<_>, _>>().map_err(Into::into);
        }

        if char_len < 3 {
            let pattern = format!("%{}%", escape_like(&normalized));
            let mut stmt = self.conn.prepare_cached(
                "
                SELECT
                    item_id,
                    CASE
                        WHEN title LIKE ?1 ESCAPE '\\' THEN -10.0
                        WHEN url LIKE ?1 ESCAPE '\\' THEN -8.0
                        WHEN quotes LIKE ?1 ESCAPE '\\' THEN -6.0
                        WHEN note LIKE ?1 ESCAPE '\\' THEN -5.0
                        WHEN tags LIKE ?1 ESCAPE '\\' THEN -2.0
                        ELSE -1.0
                    END AS rank
                FROM doc_meta
                WHERE title LIKE ?1 ESCAPE '\\'
                   OR url LIKE ?1 ESCAPE '\\'
                   OR quotes LIKE ?1 ESCAPE '\\'
                   OR note LIKE ?1 ESCAPE '\\'
                   OR tags LIKE ?1 ESCAPE '\\'
                   OR excerpt LIKE ?1 ESCAPE '\\'
                ORDER BY rank ASC, item_id DESC
                LIMIT ?2
                ",
            )?;
            let rows = stmt.query_map(params![pattern, limit_i64], |row| {
                Ok(SearchHit {
                    item_id: row.get(0)?,
                    score: row.get(1)?,
                })
            })?;
            return rows.collect::<Result<Vec<_>, _>>().map_err(Into::into);
        }

        let fts_phrase = format!("\"{}\"", normalized.replace('"', "\"\""));
        let mut stmt = self.conn.prepare_cached(
            "
            SELECT m.item_id, bm25(doc_meta_fts, 10.0, 8.0, 6.0, 5.0, 2.0, 1.0) AS rank
            FROM doc_meta_fts
            JOIN doc_meta m ON m.doc_rowid = doc_meta_fts.rowid
            WHERE doc_meta_fts MATCH ?1
            ORDER BY rank ASC, m.item_id DESC
            LIMIT ?2
            ",
        )?;
        let rows = stmt.query_map(params![fts_phrase, limit_i64], |row| {
            Ok(SearchHit {
                item_id: row.get(0)?,
                score: row.get(1)?,
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    /// Stage 2 full-body search (FTS5 trigram for >=3 chars, escaped LIKE for 1-2 chars).
    pub fn search_body(&self, term: &str, limit: usize) -> CoreResult<Vec<SearchHit>> {
        let normalized = normalize_search_text(term.trim());
        if normalized.is_empty() {
            return Ok(Vec::new());
        }
        let limit_i64 = sqlite_limit(limit);

        if normalized.chars().count() < 3 {
            let pattern = format!("%{}%", escape_like(&normalized));
            let mut stmt = self.conn.prepare_cached(
                "
                SELECT m.item_id, -3.0 AS rank
                FROM doc_body b
                JOIN doc_meta m ON m.doc_rowid = b.doc_rowid
                WHERE b.body LIKE ?1 ESCAPE '\\'
                ORDER BY m.item_id DESC
                LIMIT ?2
                ",
            )?;
            let rows = stmt.query_map(params![pattern, limit_i64], |row| {
                Ok(SearchHit {
                    item_id: row.get(0)?,
                    score: row.get(1)?,
                })
            })?;
            return rows.collect::<Result<Vec<_>, _>>().map_err(Into::into);
        }

        let fts_phrase = format!("\"{}\"", normalized.replace('"', "\"\""));
        let mut stmt = self.conn.prepare_cached(
            "
            SELECT m.item_id, bm25(doc_body_fts, 3.0) AS rank
            FROM doc_body_fts
            JOIN doc_meta m ON m.doc_rowid = doc_body_fts.rowid
            WHERE doc_body_fts MATCH ?1
            ORDER BY rank ASC, m.item_id DESC
            LIMIT ?2
            ",
        )?;
        let rows = stmt.query_map(params![fts_phrase, limit_i64], |row| {
            Ok(SearchHit {
                item_id: row.get(0)?,
                score: row.get(1)?,
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    /// Combined search: runs fast Stage 1 metadata search first, then appends non-duplicate
    /// Stage 2 body hits up to `limit`.
    pub fn search(&self, term: &str, limit: usize) -> CoreResult<Vec<SearchHit>> {
        let mut hits = self.search_stage1(term, limit)?;
        if hits.len() >= limit {
            return Ok(hits);
        }
        let mut seen: HashSet<String> = hits.iter().map(|h| h.item_id.clone()).collect();
        for body_hit in self.search_body(term, limit)? {
            if seen.insert(body_hit.item_id.clone()) {
                hits.push(body_hit);
                if hits.len() >= limit {
                    break;
                }
            }
        }
        hits.truncate(limit);
        Ok(hits)
    }

    /// Returns the complete unordered set of item IDs matching `term` across both metadata
    /// (Stage 1) and body (Stage 2) WITHOUT computing `bm25()` scores or temp B-tree sorting.
    /// Used by `LibraryWorkspace::query_items_page` when sorting by saved date or title (Slice 2C/2E).
    pub fn search_matching_item_ids(&self, term: &str) -> CoreResult<HashSet<String>> {
        let normalized = normalize_search_text(term.trim());
        if normalized.is_empty() {
            return Ok(HashSet::new());
        }
        let char_len = normalized.chars().count();
        let total_docs = usize::try_from(self.document_count()?).unwrap_or(0);
        if total_docs == 0 {
            return Ok(HashSet::new());
        }
        let mut matched = HashSet::new();

        if char_len == 2 {
            {
                let mut stmt = self
                    .conn
                    .prepare_cached("SELECT DISTINCT item_id FROM doc_bigrams WHERE gram = ?1")?;
                let mut rows = stmt.query(params![normalized])?;
                while let Some(row) = rows.next()? {
                    let id = row_str(row, 0)?;
                    if !matched.contains(id) {
                        matched.insert(id.to_string());
                    }
                }
            }
            if matched.len() >= total_docs {
                return Ok(matched);
            }
            {
                let pattern = format!("%{}%", escape_like(&normalized));
                let mut stmt = self.conn.prepare_cached(
                    "
                    SELECT m.item_id
                    FROM doc_body b
                    JOIN doc_meta m ON m.doc_rowid = b.doc_rowid
                    WHERE b.body LIKE ?1 ESCAPE '\\'
                    ",
                )?;
                let mut rows = stmt.query(params![pattern])?;
                while let Some(row) = rows.next()? {
                    let id = row_str(row, 0)?;
                    if !matched.contains(id) {
                        matched.insert(id.to_string());
                    }
                }
            }
            return Ok(matched);
        }

        if char_len < 3 {
            let pattern = format!("%{}%", escape_like(&normalized));
            {
                let mut stmt = self.conn.prepare_cached(
                    "
                    SELECT item_id
                    FROM doc_meta
                    WHERE title LIKE ?1 ESCAPE '\\'
                       OR url LIKE ?1 ESCAPE '\\'
                       OR quotes LIKE ?1 ESCAPE '\\'
                       OR note LIKE ?1 ESCAPE '\\'
                       OR tags LIKE ?1 ESCAPE '\\'
                       OR excerpt LIKE ?1 ESCAPE '\\'
                    ",
                )?;
                let mut rows = stmt.query(params![pattern])?;
                while let Some(row) = rows.next()? {
                    let id = row_str(row, 0)?;
                    if !matched.contains(id) {
                        matched.insert(id.to_string());
                    }
                }
            }
            if matched.len() >= total_docs {
                return Ok(matched);
            }
            {
                let mut stmt = self.conn.prepare_cached(
                    "
                    SELECT m.item_id
                    FROM doc_body b
                    JOIN doc_meta m ON m.doc_rowid = b.doc_rowid
                    WHERE b.body LIKE ?1 ESCAPE '\\'
                    ",
                )?;
                let mut rows = stmt.query(params![pattern])?;
                while let Some(row) = rows.next()? {
                    let id = row_str(row, 0)?;
                    if !matched.contains(id) {
                        matched.insert(id.to_string());
                    }
                }
            }
            return Ok(matched);
        }

        let fts_phrase = format!("\"{}\"", normalized.replace('"', "\"\""));
        let needs_instr = !self.fts_case_sensitive || normalized.contains('\0');
        if needs_instr {
            let mut stmt = self.conn.prepare_cached(
                "
                SELECT m.item_id
                FROM doc_meta_fts
                JOIN doc_meta m ON m.doc_rowid = doc_meta_fts.rowid
                WHERE doc_meta_fts MATCH ?1
                  AND (instr(m.title, ?2) OR instr(m.url, ?2) OR instr(m.quotes, ?2)
                       OR instr(m.note, ?2) OR instr(m.tags, ?2) OR instr(m.excerpt, ?2))
                ",
            )?;
            let mut rows = stmt.query(params![fts_phrase, normalized])?;
            while let Some(row) = rows.next()? {
                let id = row_str(row, 0)?;
                if !matched.contains(id) {
                    matched.insert(id.to_string());
                }
            }
        } else {
            // All indexed text and queries are NFKC+lowercased and FTS5 uses `case_sensitive 1`,
            // so trigram phrase MATCH is exact substring matching without reading text columns.
            let mut stmt = self.conn.prepare_cached(
                "
                SELECT m.item_id
                FROM doc_meta_fts
                JOIN doc_meta m ON m.doc_rowid = doc_meta_fts.rowid
                WHERE doc_meta_fts MATCH ?1
                ",
            )?;
            let mut rows = stmt.query(params![fts_phrase])?;
            while let Some(row) = rows.next()? {
                let id = row_str(row, 0)?;
                if !matched.contains(id) {
                    matched.insert(id.to_string());
                }
            }
        }
        // Every `doc_body` row references `doc_meta`; if Stage 1 already matched all documents,
        // Stage 2 cannot contribute any new item IDs.
        if matched.len() >= total_docs {
            return Ok(matched);
        }
        if needs_instr {
            let mut stmt = self.conn.prepare_cached(
                "
                SELECT m.item_id
                FROM doc_body_fts
                JOIN doc_meta m ON m.doc_rowid = doc_body_fts.rowid
                JOIN doc_body b ON b.doc_rowid = doc_body_fts.rowid
                WHERE doc_body_fts MATCH ?1 AND instr(b.body, ?2)
                ",
            )?;
            let mut rows = stmt.query(params![fts_phrase, normalized])?;
            while let Some(row) = rows.next()? {
                let id = row_str(row, 0)?;
                if !matched.contains(id) {
                    matched.insert(id.to_string());
                }
            }
        } else {
            let mut stmt = self.conn.prepare_cached(
                "
                SELECT m.item_id
                FROM doc_body_fts
                JOIN doc_meta m ON m.doc_rowid = doc_body_fts.rowid
                WHERE doc_body_fts MATCH ?1
                ",
            )?;
            let mut rows = stmt.query(params![fts_phrase])?;
            while let Some(row) = rows.next()? {
                let id = row_str(row, 0)?;
                if !matched.contains(id) {
                    matched.insert(id.to_string());
                }
            }
        }
        Ok(matched)
    }

    /// Reads the indexed `(note, body)` text for a single page item when physical companion
    /// or body files are absent (e.g., synthetic index-seeded fixtures). Never called off-page.
    pub fn get_indexed_note_and_body(&self, item_id: &str) -> CoreResult<Option<(String, String)>> {
        let mut stmt = self.conn.prepare_cached(
            "
            SELECT m.note, COALESCE(b.body, '')
            FROM doc_meta m
            LEFT JOIN doc_body b ON b.doc_rowid = m.doc_rowid
            WHERE m.item_id = ?1
            ",
        )?;
        let mut rows = stmt.query(params![item_id])?;
        if let Some(row) = rows.next()? {
            Ok(Some((row.get(0)?, row.get(1)?)))
        } else {
            Ok(None)
        }
    }
}

pub const META_KEY_REBUILD_STATE: &str = "rebuild_state";
pub const META_KEY_REBUILD_DEGRADED: &str = "rebuild_degraded_count";
pub const REBUILD_STATE_PHASE_A: &str = "in_progress_phase_a";
pub const REBUILD_STATE_PHASE_B: &str = "in_progress_phase_b";
pub const REBUILD_STATE_READY: &str = "ready";
pub const REBUILD_STATE_FAILED: &str = "failed";

/// Pre-normalized metadata + pre-extracted 2-grams computed off-lock during Phase A.
#[derive(Debug, Clone)]
pub struct PreparedMetaDoc {
    pub item_id: String,
    pub title: String,
    pub url: String,
    pub quotes: String,
    pub note: String,
    pub tags: String,
    pub excerpt: String,
    pub content_hash: String,
    pub bigrams: Vec<(String, i32)>,
}

/// Pre-normalized full body computed off-lock during Phase B.
#[derive(Debug, Clone)]
pub struct PreparedBodyDoc {
    pub item_id: String,
    pub body: String,
}

#[allow(clippy::too_many_arguments)]
pub fn prepare_meta_doc(
    item_id: String,
    raw_title: &str,
    raw_url: &str,
    raw_quotes: &str,
    raw_note: &str,
    raw_tags: &str,
    raw_excerpt: &str,
    content_hash: String,
) -> PreparedMetaDoc {
    let title = normalize_search_text(raw_title);
    let url = normalize_search_text(raw_url);
    let quotes = normalize_search_text(raw_quotes);
    let note = normalize_search_text(raw_note);
    let tags = normalize_search_text(raw_tags);
    let excerpt = normalize_search_text(raw_excerpt);

    let fields = [
        (1i32, &title),
        (2, &url),
        (3, &quotes),
        (4, &note),
        (6, &tags),
        (7, &excerpt),
    ];
    let mut seen_grams: HashSet<String> = HashSet::new();
    let mut bigrams = Vec::new();
    for (priority, field_text) in fields {
        for gram in extract_unique_bigrams(field_text) {
            if !seen_grams.contains(&gram) {
                bigrams.push((gram.clone(), priority));
                seen_grams.insert(gram);
            }
        }
    }

    PreparedMetaDoc {
        item_id,
        title,
        url,
        quotes,
        note,
        tags,
        excerpt,
        content_hash,
        bigrams,
    }
}

pub fn prepare_body_doc(item_id: String, raw_body: &str) -> PreparedBodyDoc {
    PreparedBodyDoc {
        item_id,
        body: normalize_search_text(raw_body),
    }
}

fn row_str<'a>(row: &'a rusqlite::Row<'_>, idx: usize) -> rusqlite::Result<&'a str> {
    row.get_ref(idx)?.as_str().map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(idx, rusqlite::types::Type::Text, Box::new(e))
    })
}

fn table_sql_has_case_sensitive(conn: &Connection, table_name: &str) -> CoreResult<bool> {
    let sql: Option<String> = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?1",
            params![table_name],
            |r| r.get(0),
        )
        .ok();
    Ok(sql.is_some_and(|ddl| {
        let lower = ddl.to_ascii_lowercase();
        lower.contains("case_sensitive 1") || lower.contains("case_sensitive=1")
    }))
}

fn set_meta_in_tx(tx: &Transaction<'_>, key: &str, value: &str) -> CoreResult<()> {
    let mut stmt = tx.prepare_cached(
        "
        INSERT INTO index_meta (key, value)
        VALUES (?1, ?2)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
        ",
    )?;
    stmt.execute(params![key, value])?;
    Ok(())
}

fn sqlite_limit(limit: usize) -> i64 {
    if limit == usize::MAX {
        -1
    } else {
        i64::try_from(limit).unwrap_or(100)
    }
}

fn upsert_prepared_meta_in_tx(
    tx: &Transaction<'_>,
    doc: &PreparedMetaDoc,
    delete_existing_bigrams: bool,
) -> CoreResult<()> {
    {
        let mut stmt = tx.prepare_cached(
            "
            INSERT INTO doc_meta (item_id, title, url, quotes, note, tags, excerpt, content_hash)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
            ON CONFLICT(item_id) DO UPDATE SET
                title = excluded.title,
                url = excluded.url,
                quotes = excluded.quotes,
                note = excluded.note,
                tags = excluded.tags,
                excerpt = excluded.excerpt,
                content_hash = excluded.content_hash
            ",
        )?;
        stmt.execute(params![
            doc.item_id,
            doc.title,
            doc.url,
            doc.quotes,
            doc.note,
            doc.tags,
            doc.excerpt,
            doc.content_hash
        ])?;
    }

    if delete_existing_bigrams {
        let mut del = tx.prepare_cached("DELETE FROM doc_bigrams WHERE item_id = ?1")?;
        del.execute(params![doc.item_id])?;
    }

    {
        let mut ins = tx.prepare_cached(
            "INSERT OR IGNORE INTO doc_bigrams (gram, priority, item_id) VALUES (?1, ?2, ?3)",
        )?;
        for (gram, priority) in &doc.bigrams {
            ins.execute(params![gram, priority, doc.item_id])?;
        }
    }

    Ok(())
}

fn upsert_in_tx(tx: &Transaction<'_>, doc: &IndexDocument) -> CoreResult<()> {
    let prepared_meta = prepare_meta_doc(
        doc.item_id.clone(),
        &doc.title,
        &doc.url,
        &doc.quotes,
        &doc.note,
        &doc.tags,
        &doc.excerpt,
        doc.content_hash.clone(),
    );
    upsert_prepared_meta_in_tx(tx, &prepared_meta, true)?;
    let doc_rowid: i64 = {
        let mut stmt = tx.prepare_cached("SELECT doc_rowid FROM doc_meta WHERE item_id = ?1")?;
        stmt.query_row(params![doc.item_id], |r| r.get(0))?
    };
    let body = normalize_search_text(&doc.body);
    {
        let mut stmt = tx.prepare_cached(
            "
            INSERT INTO doc_body (doc_rowid, body)
            VALUES (?1, ?2)
            ON CONFLICT(doc_rowid) DO UPDATE SET body = excluded.body
            ",
        )?;
        stmt.execute(params![doc_rowid, body])?;
    }
    Ok(())
}

fn extract_unique_bigrams(text: &str) -> HashSet<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut set = HashSet::new();
    for win in chars.windows(2) {
        if win[0].is_whitespace() || win[1].is_whitespace() {
            continue;
        }
        let mut s = String::with_capacity(8);
        s.push(win[0]);
        s.push(win[1]);
        set.insert(s);
    }
    set
}

fn escape_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if matches!(ch, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;

    use super::*;

    #[derive(Deserialize)]
    struct ConformanceFixture {
        documents: Vec<ConformanceDoc>,
        #[serde(rename = "freeTextCases")]
        free_text_cases: Vec<FreeTextCase>,
    }

    #[derive(Deserialize)]
    struct ConformanceDoc {
        id: String,
        title: String,
        url: String,
        host: String,
        tags: Vec<String>,
        excerpt: String,
        body: String,
        quotes: Vec<String>,
        #[serde(rename = "quoteNotes")]
        quote_notes: Vec<String>,
        note: String,
    }

    #[derive(Deserialize)]
    struct FreeTextCase {
        name: String,
        term: String,
        #[serde(rename = "expectedIds")]
        expected_ids: Vec<String>,
    }

    fn sample_doc(id: &str, title: &str, body: &str, note: &str) -> IndexDocument {
        IndexDocument {
            item_id: id.into(),
            title: title.into(),
            url: "https://example.com".into(),
            quotes: String::new(),
            note: note.into(),
            body: body.into(),
            tags: "sqlite rust".into(),
            excerpt: String::new(),
            content_hash: "hash-v1".into(),
        }
    }

    #[test]
    fn searches_japanese_with_trigram_and_two_char_like_fallback() {
        let mut idx = SearchIndex::open_in_memory().expect("open index");
        idx.upsert_document(&sample_doc(
            "wc-1",
            "SQLite FTS5 trigram で日本語全文検索を組む",
            "形態素解析を使わずに、3文字単位の索引で部分一致を返す。",
            "2文字以下の語は LIKE へフォールバック",
        ))
        .expect("upsert 1");
        idx.upsert_document(&sample_doc(
            "wc-2",
            "Tauri 2 のIPC設計",
            "コマンドは粗い粒度で定義する。",
            "",
        ))
        .expect("upsert 2");

        // >= 3 chars in body uses Stage 2 doc_body_fts trigram
        let hits_trigram = idx.search("形態素解析", 10).expect("trigram search");
        assert_eq!(hits_trigram.len(), 1);
        assert_eq!(hits_trigram[0].item_id, "wc-1");

        // 2 chars in body hits via Stage 2 fallback; 2 chars in title ("設計") hits Stage 1 doc_bigrams
        let hits_short_body = idx.search("索引", 10).expect("short body search");
        assert_eq!(hits_short_body.len(), 1);
        assert_eq!(hits_short_body[0].item_id, "wc-1");

        let hits_bigram_meta = idx.search_stage1("設計", 10).expect("bigram meta search");
        assert_eq!(hits_bigram_meta.len(), 1);
        assert_eq!(hits_bigram_meta[0].item_id, "wc-2");

        // Note field is indexed in Stage 1 doc_meta_fts
        let hits_note = idx
            .search_stage1("フォールバック", 10)
            .expect("note search");
        assert_eq!(hits_note.len(), 1);
        assert_eq!(hits_note[0].item_id, "wc-1");
    }

    #[test]
    fn paged_matching_verifies_normalized_substrings_before_counting() {
        let mut idx = SearchIndex::open_in_memory().expect("open index");
        for (id, title, body) in [
            ("a", "abς", ""),
            ("b", "", "abς"),
            ("c", "abσ", ""),
            ("d", "", "abσ"),
        ] {
            idx.upsert_document(&sample_doc(id, title, body, ""))
                .expect("index");
        }
        // REQ-LIST-01b: trigram case folding merges final and medial sigma.
        let mut ids: Vec<_> = idx
            .search_matching_item_ids("abσ")
            .expect("search")
            .into_iter()
            .collect();
        ids.sort();
        assert_eq!(ids, ["c", "d"]);
    }

    #[test]
    fn trigram_candidates_are_exact_filtered_for_underscored_near_matches() {
        let mut idx = SearchIndex::open_in_memory().expect("open index");
        idx.upsert_document(&sample_doc(
            "wc-pdf",
            "PDF fixture",
            "prefix REAL_DEVICE_PDF_BODY_TOKEN suffix",
            "",
        ))
        .expect("upsert pdf");
        idx.upsert_document(&sample_doc(
            "wc-png",
            "PNG fixture",
            "prefix REAL_DEVICE_PNG_BODY_TOKEN suffix",
            "",
        ))
        .expect("upsert png");

        // REQ-LIST-01b / REQ-NFR-02: trigram FTS may generate candidates, but free-text
        // search must remain exact substring semantics rather than returning near-matches.
        let hits = idx
            .search("REAL_DEVICE_PDF_BODY_TOKEN", 10)
            .expect("underscored near-match search");
        let actual_ids: Vec<String> = hits.into_iter().map(|h| h.item_id).collect();
        assert_eq!(actual_ids, vec!["wc-pdf"]);
    }

    #[test]
    fn passes_shared_search_conformance_fixture() {
        let raw = include_str!("../../../../tests/fixtures/search-conformance.json");
        let fixture: ConformanceFixture =
            serde_json::from_str(raw).expect("parse search-conformance.json");
        let mut idx = SearchIndex::open_in_memory().expect("open index");

        for doc in &fixture.documents {
            let mut quote_parts = doc.quotes.clone();
            quote_parts.extend(doc.quote_notes.iter().cloned());
            idx.upsert_document(&IndexDocument {
                item_id: doc.id.clone(),
                title: doc.title.clone(),
                url: format!("{} {}", doc.host, doc.url),
                quotes: quote_parts.join(" "),
                note: doc.note.clone(),
                body: doc.body.clone(),
                tags: doc.tags.join(" "),
                excerpt: doc.excerpt.clone(),
                content_hash: "fixture-v1".into(),
            })
            .expect("upsert fixture doc");
        }

        for tc in &fixture.free_text_cases {
            let hits = idx.search(&tc.term, 50).expect("search conformance term");
            let actual_ids: Vec<String> = hits.into_iter().map(|h| h.item_id).collect();
            assert_eq!(actual_ids, tc.expected_ids, "freeTextCase: {}", tc.name);
        }
    }

    #[test]
    fn case_sensitive_trigram_distinguishes_sigma_and_supports_legacy_pre_2e_fallback() {
        // 1. Fresh Slice 2E index uses `case_sensitive 1` and distinguishes Greek final vs medial
        //    sigma (`abς` vs `abσ`, which remain distinct after NFKC + lowercase) without scanning
        //    text columns via `instr()`.
        let mut idx = SearchIndex::open_in_memory().expect("open fresh index");
        assert!(idx.fts_case_sensitive);
        for (id, title, body) in [
            ("final-sigma-meta", "abς", ""),
            ("final-sigma-body", "", "abς"),
            ("medial-sigma-meta", "abσ", ""),
            ("medial-sigma-body", "", "abσ"),
        ] {
            idx.upsert_document(&sample_doc(id, title, body, ""))
                .expect("upsert");
        }
        let mut medial_ids: Vec<_> = idx
            .search_matching_item_ids("abσ")
            .expect("search abσ")
            .into_iter()
            .collect();
        medial_ids.sort();
        assert_eq!(medial_ids, ["medial-sigma-body", "medial-sigma-meta"]);

        let mut final_ids: Vec<_> = idx
            .search_matching_item_ids("abς")
            .expect("search abς")
            .into_iter()
            .collect();
        final_ids.sort();
        assert_eq!(final_ids, ["final-sigma-body", "final-sigma-meta"]);

        // 2. Legacy pre-2E index.db created with default `tokenize='trigram'` (case_sensitive 0)
        //    must be detected on open and fall back to exact `instr()` filtering.
        let dir = tempfile::tempdir().expect("tempdir");
        let legacy_path = dir.path().join("index.db");
        {
            let conn = Connection::open(&legacy_path).expect("create legacy db");
            conn.execute_batch(
                "
                CREATE TABLE doc_meta (
                    doc_rowid INTEGER PRIMARY KEY,
                    item_id TEXT NOT NULL UNIQUE,
                    title TEXT NOT NULL,
                    url TEXT NOT NULL,
                    quotes TEXT NOT NULL,
                    note TEXT NOT NULL,
                    tags TEXT NOT NULL,
                    excerpt TEXT NOT NULL,
                    content_hash TEXT NOT NULL
                );
                CREATE TABLE doc_body (
                    doc_rowid INTEGER PRIMARY KEY REFERENCES doc_meta(doc_rowid) ON DELETE CASCADE,
                    body TEXT NOT NULL
                );
                CREATE VIRTUAL TABLE doc_meta_fts USING fts5(
                    title, url, quotes, note, tags, excerpt,
                    content='doc_meta', content_rowid='doc_rowid', tokenize='trigram'
                );
                CREATE VIRTUAL TABLE doc_body_fts USING fts5(
                    body, content='doc_body', content_rowid='doc_rowid', tokenize='trigram'
                );
                ",
            )
            .expect("seed legacy schema");
        }

        let mut legacy = SearchIndex::open_file(&legacy_path).expect("open legacy index");
        assert!(
            !legacy.fts_case_sensitive,
            "legacy pre-2E trigram tables must trigger instr() fallback"
        );
        for (id, title, body) in [
            ("a", "abς", ""),
            ("b", "", "abς"),
            ("c", "abσ", ""),
            ("d", "", "abσ"),
        ] {
            legacy
                .upsert_document(&sample_doc(id, title, body, ""))
                .expect("upsert legacy");
        }
        let mut ids: Vec<_> = legacy
            .search_matching_item_ids("abσ")
            .expect("legacy sigma search")
            .into_iter()
            .collect();
        ids.sort();
        assert_eq!(ids, ["c", "d"]);
    }
}
