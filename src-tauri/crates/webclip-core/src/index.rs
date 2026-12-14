use std::path::Path;

use rusqlite::{Connection, params};

use crate::CoreResult;
use crate::model::{IndexDocument, SearchHit};

/// Reconstructable SQLite WAL + FTS5 trigram index with automatic <3-char LIKE fallback (REQ-DATA-04).
pub struct SearchIndex {
    conn: Connection,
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

            CREATE TABLE IF NOT EXISTS doc_corpus (
                doc_rowid INTEGER PRIMARY KEY,
                item_id TEXT NOT NULL UNIQUE,
                title TEXT NOT NULL,
                url TEXT NOT NULL,
                tags TEXT NOT NULL,
                quotes TEXT NOT NULL,
                note TEXT NOT NULL,
                body TEXT NOT NULL,
                content_hash TEXT NOT NULL
            );

            CREATE VIRTUAL TABLE IF NOT EXISTS doc_fts USING fts5(
                title,
                url,
                tags,
                quotes,
                note,
                body,
                content='doc_corpus',
                content_rowid='doc_rowid',
                tokenize='trigram'
            );

            CREATE TRIGGER IF NOT EXISTS doc_corpus_ai AFTER INSERT ON doc_corpus BEGIN
                INSERT INTO doc_fts(rowid, title, url, tags, quotes, note, body)
                VALUES (new.doc_rowid, new.title, new.url, new.tags, new.quotes, new.note, new.body);
            END;

            CREATE TRIGGER IF NOT EXISTS doc_corpus_ad AFTER DELETE ON doc_corpus BEGIN
                INSERT INTO doc_fts(doc_fts, rowid, title, url, tags, quotes, note, body)
                VALUES ('delete', old.doc_rowid, old.title, old.url, old.tags, old.quotes, old.note, old.body);
            END;

            CREATE TRIGGER IF NOT EXISTS doc_corpus_au AFTER UPDATE ON doc_corpus BEGIN
                INSERT INTO doc_fts(doc_fts, rowid, title, url, tags, quotes, note, body)
                VALUES ('delete', old.doc_rowid, old.title, old.url, old.tags, old.quotes, old.note, old.body);
                INSERT INTO doc_fts(rowid, title, url, tags, quotes, note, body)
                VALUES (new.doc_rowid, new.title, new.url, new.tags, new.quotes, new.note, new.body);
            END;
            ",
        )?;
        Ok(Self { conn })
    }

    pub fn upsert_document(&self, doc: &IndexDocument) -> CoreResult<()> {
        self.conn.execute(
            "
            INSERT INTO doc_corpus (item_id, title, url, tags, quotes, note, body, content_hash)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
            ON CONFLICT(item_id) DO UPDATE SET
                title = excluded.title,
                url = excluded.url,
                tags = excluded.tags,
                quotes = excluded.quotes,
                note = excluded.note,
                body = excluded.body,
                content_hash = excluded.content_hash
            ",
            params![
                doc.item_id,
                doc.title,
                doc.url,
                doc.tags,
                doc.quotes,
                doc.note,
                doc.body,
                doc.content_hash
            ],
        )?;
        Ok(())
    }

    /// Searches using FTS5 trigram when term length >= 3 Unicode scalars,
    /// automatically falling back to escaped LIKE for 1-2 char terms (e.g. 日本語2文字「索引」).
    pub fn search(&self, term: &str, limit: usize) -> CoreResult<Vec<SearchHit>> {
        let trimmed = term.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }

        let limit_i64 = i64::try_from(limit).unwrap_or(100);
        if trimmed.chars().count() < 3 {
            let pattern = format!("%{}%", escape_like(trimmed));
            let mut stmt = self.conn.prepare(
                "
                SELECT item_id
                FROM doc_corpus
                WHERE title LIKE ?1 ESCAPE '\\'
                   OR url LIKE ?1 ESCAPE '\\'
                   OR tags LIKE ?1 ESCAPE '\\'
                   OR quotes LIKE ?1 ESCAPE '\\'
                   OR note LIKE ?1 ESCAPE '\\'
                   OR body LIKE ?1 ESCAPE '\\'
                LIMIT ?2
                ",
            )?;
            let rows = stmt.query_map(params![pattern, limit_i64], |row| {
                Ok(SearchHit {
                    item_id: row.get(0)?,
                    score: 0.0,
                })
            })?;
            return rows.collect::<Result<Vec<_>, _>>().map_err(Into::into);
        }

        let fts_phrase = format!("\"{}\"", trimmed.replace('"', "\"\""));
        let mut stmt = self.conn.prepare(
            "
            SELECT c.item_id, bm25(doc_fts, 10.0, 4.0, 5.0, 6.0, 5.0, 1.0) AS rank
            FROM doc_fts
            JOIN doc_corpus c ON c.doc_rowid = doc_fts.rowid
            WHERE doc_fts MATCH ?1
            ORDER BY rank ASC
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
    use super::*;

    fn sample_doc(id: &str, title: &str, body: &str, note: &str) -> IndexDocument {
        IndexDocument {
            item_id: id.into(),
            title: title.into(),
            url: "https://example.com".into(),
            tags: "sqlite rust".into(),
            quotes: String::new(),
            note: note.into(),
            body: body.into(),
            content_hash: "hash-v1".into(),
        }
    }

    #[test]
    fn searches_japanese_with_trigram_and_two_char_like_fallback() {
        let idx = SearchIndex::open_in_memory().expect("open index");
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

        // >= 3 chars uses FTS5 trigram
        let hits_trigram = idx.search("形態素解析", 10).expect("trigram search");
        assert_eq!(hits_trigram.len(), 1);
        assert_eq!(hits_trigram[0].item_id, "wc-1");

        // 2 chars falls back to escaped LIKE
        let hits_short = idx.search("索引", 10).expect("short search");
        assert_eq!(hits_short.len(), 1);
        assert_eq!(hits_short[0].item_id, "wc-1");

        // Note field is also searchable
        let hits_note = idx.search("フォールバック", 10).expect("note search");
        assert_eq!(hits_note.len(), 1);
        assert_eq!(hits_note[0].item_id, "wc-1");
    }
}
