use std::path::Path;

use rusqlite::{Connection, params};
use unicode_normalization::UnicodeNormalization;

use crate::CoreResult;
use crate::model::{IndexDocument, SearchHit};

/// Normalizes text identically to TypeScript (`input.normalize('NFKC').toLowerCase()`).
pub fn normalize_search_text(input: &str) -> String {
    input.nfkc().collect::<String>().to_lowercase()
}

/// Reconstructable SQLite WAL + FTS5 trigram index aligned with 02-data-schema.md v1.1
/// and 06-search-contract.md (Title -> URL -> Quotes -> Note -> Body -> Tags -> Excerpt).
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
                quotes TEXT NOT NULL,
                note TEXT NOT NULL,
                body TEXT NOT NULL,
                tags TEXT NOT NULL,
                excerpt TEXT NOT NULL,
                content_hash TEXT NOT NULL
            );

            CREATE VIRTUAL TABLE IF NOT EXISTS doc_fts USING fts5(
                title,
                url,
                quotes,
                note,
                body,
                tags,
                excerpt,
                content='doc_corpus',
                content_rowid='doc_rowid',
                tokenize='trigram'
            );

            CREATE TRIGGER IF NOT EXISTS doc_corpus_ai AFTER INSERT ON doc_corpus BEGIN
                INSERT INTO doc_fts(rowid, title, url, quotes, note, body, tags, excerpt)
                VALUES (new.doc_rowid, new.title, new.url, new.quotes, new.note, new.body, new.tags, new.excerpt);
            END;

            CREATE TRIGGER IF NOT EXISTS doc_corpus_ad AFTER DELETE ON doc_corpus BEGIN
                INSERT INTO doc_fts(doc_fts, rowid, title, url, quotes, note, body, tags, excerpt)
                VALUES ('delete', old.doc_rowid, old.title, old.url, old.quotes, old.note, old.body, old.tags, old.excerpt);
            END;

            CREATE TRIGGER IF NOT EXISTS doc_corpus_au AFTER UPDATE ON doc_corpus BEGIN
                INSERT INTO doc_fts(doc_fts, rowid, title, url, quotes, note, body, tags, excerpt)
                VALUES ('delete', old.doc_rowid, old.title, old.url, old.quotes, old.note, old.body, old.tags, old.excerpt);
                INSERT INTO doc_fts(rowid, title, url, quotes, note, body, tags, excerpt)
                VALUES (new.doc_rowid, new.title, new.url, new.quotes, new.note, new.body, new.tags, new.excerpt);
            END;
            ",
        )?;
        Ok(Self { conn })
    }

    pub fn upsert_document(&self, doc: &IndexDocument) -> CoreResult<()> {
        let title = normalize_search_text(&doc.title);
        let url = normalize_search_text(&doc.url);
        let quotes = normalize_search_text(&doc.quotes);
        let note = normalize_search_text(&doc.note);
        let body = normalize_search_text(&doc.body);
        let tags = normalize_search_text(&doc.tags);
        let excerpt = normalize_search_text(&doc.excerpt);

        self.conn.execute(
            "
            INSERT INTO doc_corpus (item_id, title, url, quotes, note, body, tags, excerpt, content_hash)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
            ON CONFLICT(item_id) DO UPDATE SET
                title = excluded.title,
                url = excluded.url,
                quotes = excluded.quotes,
                note = excluded.note,
                body = excluded.body,
                tags = excluded.tags,
                excerpt = excluded.excerpt,
                content_hash = excluded.content_hash
            ",
            params![
                doc.item_id,
                title,
                url,
                quotes,
                note,
                body,
                tags,
                excerpt,
                doc.content_hash
            ],
        )?;
        Ok(())
    }

    /// Searches using FTS5 trigram when normalized term length >= 3 Unicode scalars,
    /// automatically falling back to escaped LIKE for 1-2 char terms (e.g. 日本語2文字「索引」).
    pub fn search(&self, term: &str, limit: usize) -> CoreResult<Vec<SearchHit>> {
        let normalized = normalize_search_text(term.trim());
        if normalized.is_empty() {
            return Ok(Vec::new());
        }

        let limit_i64 = i64::try_from(limit).unwrap_or(100);
        if normalized.chars().count() < 3 {
            let pattern = format!("%{}%", escape_like(&normalized));
            let mut stmt = self.conn.prepare(
                "
                SELECT
                    item_id,
                    CASE
                        WHEN title LIKE ?1 ESCAPE '\\' THEN -10.0
                        WHEN url LIKE ?1 ESCAPE '\\' THEN -8.0
                        WHEN quotes LIKE ?1 ESCAPE '\\' THEN -6.0
                        WHEN note LIKE ?1 ESCAPE '\\' THEN -5.0
                        WHEN body LIKE ?1 ESCAPE '\\' THEN -3.0
                        WHEN tags LIKE ?1 ESCAPE '\\' THEN -2.0
                        ELSE -1.0
                    END AS rank
                FROM doc_corpus
                WHERE title LIKE ?1 ESCAPE '\\'
                   OR url LIKE ?1 ESCAPE '\\'
                   OR quotes LIKE ?1 ESCAPE '\\'
                   OR note LIKE ?1 ESCAPE '\\'
                   OR body LIKE ?1 ESCAPE '\\'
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
        let mut stmt = self.conn.prepare(
            "
            SELECT c.item_id, bm25(doc_fts, 10.0, 8.0, 6.0, 5.0, 3.0, 2.0, 1.0) AS rank
            FROM doc_fts
            JOIN doc_corpus c ON c.doc_rowid = doc_fts.rowid
            WHERE doc_fts MATCH ?1
            ORDER BY rank ASC, c.item_id DESC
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

    #[test]
    fn passes_shared_search_conformance_fixture() {
        let raw = include_str!("../../../../tests/fixtures/search-conformance.json");
        let fixture: ConformanceFixture =
            serde_json::from_str(raw).expect("parse search-conformance.json");
        let idx = SearchIndex::open_in_memory().expect("open index");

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
}
