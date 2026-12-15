use std::fs::{self, File};
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::Path;

use crate::model::CatalogRecord;
use crate::{CoreError, CoreResult};

/// Reads `catalog.jsonl` (1 JSON record per non-empty line).
pub fn read_catalog_jsonl(path: &Path) -> CoreResult<Vec<CatalogRecord>> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let file = File::open(path)?;
    let reader = BufReader::new(file);
    let mut records = Vec::new();
    for (idx, line_res) in reader.lines().enumerate() {
        let line = line_res?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let rec: CatalogRecord =
            serde_json::from_str(trimmed).map_err(|err| CoreError::InvalidCatalogLine {
                line: idx + 1,
                message: err.to_string(),
            })?;
        records.push(rec);
    }
    Ok(records)
}

/// Atomically writes `catalog.jsonl` via sibling temp file + sync_all + rename (REQ-DATA-03).
pub fn write_catalog_jsonl_atomic(path: &Path, records: &[CatalogRecord]) -> CoreResult<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_path = path.with_extension("jsonl.tmp");
    {
        let file = File::create(&tmp_path)?;
        let mut writer = BufWriter::new(&file);
        for rec in records {
            serde_json::to_writer(&mut writer, rec)?;
            writer.write_all(b"\n")?;
        }
        writer.flush()?;
        file.sync_all()?;
    }
    fs::rename(&tmp_path, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::ClipFormat;
    use tempfile::tempdir;

    #[test]
    fn round_trips_catalog_jsonl_atomically() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("catalog.jsonl");

        let sample = vec![CatalogRecord {
            schema: 1,
            id: "wc-20261031-0142-a9k2".into(),
            title: "SQLite FTS5 trigram で日本語全文検索を組む".into(),
            url: "https://zenn.dev/example/articles/sqlite-fts5-trigram".into(),
            host: "zenn.dev".into(),
            format: ClipFormat::Html,
            path: "clips/2026/10/31/wc-20261031-0142-a9k2-sqlite-fts5/".into(),
            file_stem: "sqlite-fts5".into(),
            saved_at: "2026-10-31T01:42:00Z".into(),
            updated_at: "2026-11-02T14:02:00Z".into(),
            size_bytes: 421_888,
            excerpt: "3文字単位の索引".into(),
            cover_url: Some("https://zenn.dev/og/sqlite-fts5.png".into()),
            cover_path: Some("clips/2026/10/31/wc-20261031-0142-a9k2-sqlite-fts5/cover.png".into()),
            link_only: false,
            pages: None,
            duration_sec: None,
            dimensions: None,
            children: Vec::new(),
        }];

        write_catalog_jsonl_atomic(&path, &sample).expect("atomic write");
        assert!(!path.with_extension("jsonl.tmp").exists());

        let loaded = read_catalog_jsonl(&path).expect("read catalog");
        assert_eq!(loaded, sample);
    }
}
