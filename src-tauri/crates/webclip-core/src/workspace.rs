use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use crate::catalog::read_catalog_jsonl;
use crate::companion::{
    format_note_for_disk, serialize_quotation_markdown, strip_note_disk_header, write_text_atomic,
};
use crate::index::SearchIndex;
use crate::model::{
    BundleChild, ClipItem, CollectionNode, IndexDocument, ListEntry, ListQuery, Marker,
    MarkerColor, NavCounts,
};
use crate::query::{match_clip_item, parse_search_query, sort_list_entries};
use crate::state::StateStore;
use crate::{CoreError, CoreResult};

/// Unified read-only/projection workspace facade over `<root>/{catalog.jsonl, state.db, index.db, clips/**}`.
/// Designed to sit directly behind thin Tauri IPC commands (`src-tauri/src/commands.rs`).
pub struct LibraryWorkspace {
    root: PathBuf,
    state: StateStore,
    index: SearchIndex,
}

impl LibraryWorkspace {
    /// Opens an existing or fresh workspace at `root`, runs forward SQLite migrations,
    /// and projects `catalog.jsonl` into `state.db` if present.
    pub fn open(root: &Path) -> CoreResult<Self> {
        fs::create_dir_all(root)?;
        let mut state = StateStore::open_file(&root.join("state.db"))?;
        let index = SearchIndex::open_file(&root.join("index.db"))?;

        let catalog_path = root.join("catalog.jsonl");
        if catalog_path.exists() {
            let records = read_catalog_jsonl(&catalog_path)?;
            state.project_catalog(&records)?;
        }

        Ok(Self {
            root: root.to_path_buf(),
            state,
            index,
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn state(&self) -> &StateStore {
        &self.state
    }

    pub fn state_mut(&mut self) -> &mut StateStore {
        &mut self.state
    }

    pub fn index(&self) -> &SearchIndex {
        &self.index
    }

    pub fn index_mut(&mut self) -> &mut SearchIndex {
        &mut self.index
    }

    pub fn list_collections(&self) -> CoreResult<Vec<CollectionNode>> {
        self.state.list_collections()
    }

    pub fn list_known_tags(&self) -> CoreResult<Vec<String>> {
        self.state.list_known_tags()
    }

    pub fn get_nav_counts(&self) -> CoreResult<NavCounts> {
        self.state.get_nav_counts()
    }

    pub fn get_item(&self, id: &str) -> CoreResult<Option<ClipItem>> {
        let Some(mut item) = self.state.get_item(id)? else {
            return Ok(None);
        };
        item.body = self.read_item_body(&item).unwrap_or_default();
        Ok(Some(item))
    }

    pub fn get_markers(&self, item_id: &str) -> CoreResult<Vec<Marker>> {
        self.state.get_markers(item_id)
    }

    pub fn get_bundle_children(&self, bundle_id: &str) -> CoreResult<Vec<BundleChild>> {
        self.state.get_bundle_children(bundle_id)
    }

    /// Reads `<file_stem>_note.md` (stripping the leading `# <title>_note` H1 header) with path-traversal protection.
    pub fn get_note(&self, item_id: &str) -> CoreResult<String> {
        let Some(item) = self.state.get_item(item_id)? else {
            return Ok(String::new());
        };
        let Some(note_path) = self.resolve_note_path(&item)? else {
            return Ok(String::new());
        };
        if !note_path.exists() {
            return Ok(String::new());
        }
        let raw = fs::read_to_string(&note_path)?;
        Ok(strip_note_disk_header(&raw))
    }

    /// Queries active items combining left nav, toolbar filters, structured operators,
    /// Two-Tier SQLite `SearchIndex` candidate narrowing, match reason/snippet extraction,
    /// deterministic sorting, and optional pagination (`offset`/`limit`).
    pub fn query_items(
        &self,
        query: &ListQuery,
        reference_iso_date: &str,
    ) -> CoreResult<Vec<ListEntry>> {
        let has_toolbar_filters = query.formats.as_ref().is_some_and(|v| !v.is_empty())
            || query.tags.as_ref().is_some_and(|v| !v.is_empty())
            || query.colors.as_ref().is_some_and(|v| !v.is_empty());

        if query.search.trim().is_empty()
            && !has_toolbar_filters
            && matches!(query.nav.as_str(), "all" | "unread" | "fav" | "noted")
            && matches!(
                query.sort,
                crate::model::SortOption::SavedDesc | crate::model::SortOption::SavedAsc
            )
            && let Some(limit) = query.limit
        {
            let ascending = matches!(query.sort, crate::model::SortOption::SavedAsc);
            let rows = self.state.load_active_page_by_saved(
                &query.nav,
                ascending,
                limit,
                query.offset.unwrap_or(0),
            )?;
            return Ok(rows
                .into_iter()
                .map(|row| ListEntry {
                    item: row.item,
                    quote_count: row.quote_count,
                    has_note: row.has_note,
                    match_reason: String::new(),
                    match_snippet: String::new(),
                })
                .collect());
        }

        let parsed = parse_search_query(&query.search);

        // When free-text terms exist, narrow candidates via Two-Tier SearchIndex first
        let candidate_ids: Option<Vec<String>> = if parsed.text.is_empty() {
            None
        } else {
            let mut intersected: Option<HashSet<String>> = None;
            let search_cap = 5_000;
            for term in &parsed.text {
                let hits = self.index.search(term, search_cap)?;
                let ids: HashSet<String> = hits.into_iter().map(|h| h.item_id).collect();
                intersected = Some(match intersected {
                    None => ids,
                    Some(prev) => prev.intersection(&ids).cloned().collect(),
                });
            }
            Some(intersected.unwrap_or_default().into_iter().collect())
        };

        let stored_rows = self.state.load_active_rows(candidate_ids.as_deref())?;
        let need_markers = !parsed.text.is_empty()
            || query.nav.starts_with("color-")
            || query.colors.as_ref().is_some_and(|c| !c.is_empty());
        let markers_by_item: HashMap<String, Vec<Marker>> = if !need_markers {
            HashMap::new()
        } else if candidate_ids.is_some() {
            let mut map = HashMap::with_capacity(stored_rows.len());
            for r in &stored_rows {
                if r.quote_count > 0 {
                    map.insert(r.item.id.clone(), self.state.get_markers(&r.item.id)?);
                }
            }
            map
        } else {
            self.state.get_all_markers_grouped()?
        };

        let mut entries = Vec::new();
        for mut row in stored_rows {
            // Left nav filter
            if query.nav == "unread" && !row.item.unread {
                continue;
            }
            if query.nav == "fav" && !row.item.fav {
                continue;
            }
            if query.nav == "noted" && !row.has_note {
                continue;
            }
            if let Some(col_id) = query.nav.strip_prefix("col-") {
                if row.collection_id != col_id && row.item.collection != col_id {
                    continue;
                }
            } else if let Some(tag) = query.nav.strip_prefix("tag-") {
                if !row.item.tags.iter().any(|t| t.eq_ignore_ascii_case(tag)) {
                    continue;
                }
            } else if let Some(color_raw) = query.nav.strip_prefix("color-") {
                let target = MarkerColor::normalize(color_raw);
                let item_mks = markers_by_item
                    .get(&row.item.id)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                if !item_mks.iter().any(|m| m.color == target) {
                    continue;
                }
            }

            // Toolbar multi-select filters
            if let Some(formats) = &query.formats
                && !formats.is_empty()
                && !formats.contains(&row.item.format)
            {
                continue;
            }
            if let Some(tags) = &query.tags
                && !tags.is_empty()
                && !row
                    .item
                    .tags
                    .iter()
                    .any(|t| tags.iter().any(|wanted| t.eq_ignore_ascii_case(wanted)))
            {
                continue;
            }
            if let Some(colors) = &query.colors
                && !colors.is_empty()
            {
                let item_mks = markers_by_item
                    .get(&row.item.id)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                if !item_mks.iter().any(|m| colors.contains(&m.color)) {
                    continue;
                }
            }

            let item_mks = markers_by_item
                .get(&row.item.id)
                .map(Vec::as_slice)
                .unwrap_or(&[]);

            let (match_reason, match_snippet) = if query.search.trim().is_empty() {
                (String::new(), String::new())
            } else {
                let note_text = if !parsed.text.is_empty() && row.has_note {
                    self.resolve_note_path(&row.item)
                        .ok()
                        .flatten()
                        .and_then(|p| fs::read_to_string(p).ok())
                        .map(|raw| strip_note_disk_header(&raw))
                        .unwrap_or_default()
                } else {
                    String::new()
                };
                if !parsed.text.is_empty() {
                    row.item.body = self.read_item_body(&row.item).unwrap_or_default();
                }
                let outcome =
                    match_clip_item(&row.item, &parsed, item_mks, &note_text, reference_iso_date);
                if !outcome.ok {
                    continue;
                }
                (outcome.reason, outcome.snippet)
            };

            entries.push(ListEntry {
                item: row.item,
                quote_count: row.quote_count,
                has_note: row.has_note,
                match_reason,
                match_snippet,
            });
        }

        sort_list_entries(&mut entries, query.sort);

        if let Some(offset) = query.offset {
            if offset >= entries.len() {
                return Ok(Vec::new());
            }
            entries = entries.split_off(offset);
        }
        if let Some(limit) = query.limit {
            entries.truncate(limit);
        }
        Ok(entries)
    }

    pub fn toggle_fav(&mut self, item_id: &str) -> CoreResult<Option<ClipItem>> {
        self.state.toggle_item_fav(item_id)
    }

    pub fn toggle_read(&mut self, item_id: &str) -> CoreResult<Option<ClipItem>> {
        self.state.toggle_item_read(item_id)
    }

    /// Atomically saves `<file_stem>_note.md`, updates `state.db.items.has_note`, and refreshes `index.db`.
    pub fn save_note(&mut self, item_id: &str, body_markdown: &str) -> CoreResult<()> {
        let Some(item) = self.state.get_item(item_id)? else {
            return Ok(());
        };
        let cleaned = strip_note_disk_header(body_markdown);
        if let Some(note_path) = self.resolve_note_path(&item)? {
            if cleaned.is_empty() {
                if note_path.exists() {
                    fs::remove_file(&note_path)?;
                }
            } else {
                let disk = format_note_for_disk(&item.title, &cleaned);
                write_text_atomic(&note_path, &disk)?;
            }
        }
        self.state.set_item_has_note(item_id, !cleaned.is_empty())?;
        self.sync_item_index(item_id)?;
        Ok(())
    }

    /// Upserts a 12-color marker into `state.db`, atomically writes `<file_stem>_quotation.md`, and refreshes `index.db`.
    pub fn upsert_marker(&mut self, marker: &Marker) -> CoreResult<Marker> {
        self.state.upsert_marker(marker)?;
        self.persist_quotation_file(&marker.item_id)?;
        self.sync_item_index(&marker.item_id)?;
        Ok(marker.clone())
    }

    /// Deletes a single marker from `state.db`, atomically rewrites `<file_stem>_quotation.md`, and refreshes `index.db`.
    pub fn delete_marker(&mut self, item_id: &str, marker_id: &str) -> CoreResult<()> {
        self.state.delete_marker(item_id, marker_id)?;
        self.persist_quotation_file(item_id)?;
        self.sync_item_index(item_id)?;
        Ok(())
    }

    /// Atomically replaces all markers for an item (used by 20-step Undo restoration).
    pub fn replace_markers(
        &mut self,
        item_id: &str,
        markers: &[Marker],
    ) -> CoreResult<Vec<Marker>> {
        let updated = self.state.replace_markers(item_id, markers)?;
        self.persist_quotation_file(item_id)?;
        self.sync_item_index(item_id)?;
        Ok(updated)
    }

    /// Reads `<item.path>/original.html` safely within the workspace root.
    pub fn get_original_html(&self, item_id: &str) -> CoreResult<Option<String>> {
        let Some((bytes, _)) = self.read_clip_asset(item_id, "original.html")? else {
            return Ok(None);
        };
        Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
    }

    /// Serves a clip asset strictly scoped inside `<workspace_root>/<item.path>` with canonicalize
    /// prefix validation against `../` and symlink escapes (07-security-and-benchmarks.md §1.1).
    pub fn read_clip_asset(
        &self,
        item_id: &str,
        rel_path: &str,
    ) -> CoreResult<Option<(Vec<u8>, &'static str)>> {
        let Some(item) = self.state.get_item(item_id)? else {
            return Ok(None);
        };
        if item.path.is_empty() {
            return Ok(None);
        }
        let item_dir = self.safe_join(&item.path)?;
        if !item_dir.exists() {
            return Ok(None);
        }
        let rel = Path::new(rel_path);
        if rel.is_absolute()
            || rel
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return Err(CoreError::PathTraversal {
                path: rel_path.to_string(),
            });
        }
        let candidate = item_dir.join(rel);
        if !candidate.exists() {
            return Ok(None);
        }
        let canon_root = fs::canonicalize(&self.root)?;
        let canon_dir = fs::canonicalize(&item_dir)?;
        let canon_file = fs::canonicalize(&candidate)?;
        if !canon_dir.starts_with(&canon_root) || !canon_file.starts_with(&canon_dir) {
            return Err(CoreError::PathTraversal {
                path: rel_path.to_string(),
            });
        }
        let bytes = fs::read(&canon_file)?;
        Ok(Some((bytes, mime_type_for_path(&canon_file))))
    }

    fn persist_quotation_file(&self, item_id: &str) -> CoreResult<()> {
        let Some(item) = self.state.get_item(item_id)? else {
            return Ok(());
        };
        let Some(q_path) = self.resolve_quotation_path(&item)? else {
            return Ok(());
        };
        let markers = self.state.get_markers(item_id)?;
        if markers.is_empty() {
            if q_path.exists() {
                fs::remove_file(&q_path)?;
            }
        } else {
            let md = serialize_quotation_markdown(&item.title, &markers);
            write_text_atomic(&q_path, &md)?;
        }
        Ok(())
    }

    fn sync_item_index(&mut self, item_id: &str) -> CoreResult<()> {
        let Some(item) = self.state.get_item(item_id)? else {
            return Ok(());
        };
        let markers = self.state.get_markers(item_id)?;
        let quotes = markers
            .iter()
            .map(|m| match m.note.as_deref() {
                Some(n) if !n.trim().is_empty() => format!("{} {}", m.quote, n.trim()),
                _ => m.quote.clone(),
            })
            .collect::<Vec<_>>()
            .join("\n");
        let note = self.get_note(item_id)?;
        let body = self.read_item_body(&item).unwrap_or_default();
        self.index.upsert_document(&IndexDocument {
            item_id: item.id,
            title: item.title,
            url: item.url,
            quotes,
            note,
            body,
            tags: item.tags.join(" "),
            excerpt: item.excerpt,
            content_hash: format!("v2a-{}-{}", item.updated, markers.len()),
        })
    }

    fn read_item_body(&self, item: &ClipItem) -> CoreResult<String> {
        if item.path.is_empty() {
            return Ok(String::new());
        }
        let candidate = self.safe_join(&item.path)?.join("article.md");
        if candidate.exists() {
            return Ok(fs::read_to_string(candidate)?);
        }
        Ok(String::new())
    }

    fn resolve_note_path(&self, item: &ClipItem) -> CoreResult<Option<PathBuf>> {
        let stem = item
            .file_stem
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(&item.id);
        let file_name = format!("{stem}_note.md");
        if item.path.is_empty() || item.link_only.unwrap_or(false) {
            let dir = self.safe_join(&format!("notes/{}", item.id))?;
            return Ok(Some(dir.join(file_name)));
        }
        let dir = self.safe_join(&item.path)?;
        Ok(Some(dir.join(file_name)))
    }

    fn resolve_quotation_path(&self, item: &ClipItem) -> CoreResult<Option<PathBuf>> {
        let stem = item
            .file_stem
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(&item.id);
        let file_name = format!("{stem}_quotation.md");
        if item.path.is_empty() || item.link_only.unwrap_or(false) {
            let dir = self.safe_join(&format!("notes/{}", item.id))?;
            return Ok(Some(dir.join(file_name)));
        }
        let dir = self.safe_join(&item.path)?;
        Ok(Some(dir.join(file_name)))
    }

    /// Rejects any `..` or absolute path escape outside the workspace root (REQ-INGEST-04).
    fn safe_join(&self, rel: &str) -> CoreResult<PathBuf> {
        let rel_path = Path::new(rel);
        if rel_path.is_absolute()
            || rel_path
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return Err(CoreError::PathTraversal {
                path: rel.to_string(),
            });
        }
        Ok(self.root.join(rel_path))
    }
}

fn mime_type_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("pdf") => "application/pdf",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;
    use tempfile::tempdir;

    use super::*;
    use crate::catalog::write_catalog_jsonl_atomic;
    use crate::model::{CatalogRecord, ClipFormat, IndexDocument, SortOption};

    #[derive(Deserialize)]
    struct ConformanceFixture {
        #[serde(rename = "referenceDate")]
        reference_date: String,
        documents: Vec<ConformanceDoc>,
        #[serde(rename = "freeTextCases")]
        free_text_cases: Vec<FreeTextCase>,
        #[serde(rename = "operatorCases")]
        operator_cases: Vec<OperatorCase>,
        #[serde(rename = "sortCases")]
        sort_cases: Vec<SortCase>,
    }

    #[derive(Deserialize)]
    struct ConformanceDoc {
        id: String,
        title: String,
        url: String,
        host: String,
        format: ClipFormat,
        collection: String,
        tags: Vec<String>,
        unread: bool,
        fav: bool,
        #[serde(rename = "linkOnly")]
        link_only: bool,
        saved: String,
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
        #[serde(rename = "expectedTopReason")]
        expected_top_reason: String,
    }

    #[derive(Deserialize)]
    struct OperatorCase {
        name: String,
        query: String,
        #[serde(rename = "expectedIds")]
        expected_ids: Vec<String>,
    }

    #[derive(Deserialize)]
    struct SortCase {
        name: String,
        sort: SortOption,
        #[serde(rename = "expectedIds")]
        expected_ids: Vec<String>,
    }

    #[test]
    fn workspace_end_to_end_matches_shared_search_conformance_fixture() {
        let raw = include_str!("../../../../tests/fixtures/search-conformance.json");
        let fixture: ConformanceFixture =
            serde_json::from_str(raw).expect("parse search-conformance.json");
        let tmp = tempdir().expect("tempdir");

        // Write catalog.jsonl + clip article.md + companion _note.md into temp workspace
        let mut catalog_records = Vec::new();
        for doc in &fixture.documents {
            let rel_dir = if doc.link_only {
                String::new()
            } else {
                format!("clips/{}/", doc.id)
            };
            if !rel_dir.is_empty() {
                let abs_dir = tmp.path().join(&rel_dir);
                fs::create_dir_all(&abs_dir).expect("mkdir clip");
                fs::write(abs_dir.join("article.md"), &doc.body).expect("write body");
                if !doc.note.is_empty() {
                    fs::write(
                        abs_dir.join(format!("{}_note.md", doc.id)),
                        format!("# {}_note\n\n{}\n", doc.title, doc.note),
                    )
                    .expect("write note");
                }
            }
            catalog_records.push(CatalogRecord {
                schema: 1,
                id: doc.id.clone(),
                title: doc.title.clone(),
                url: doc.url.clone(),
                host: doc.host.clone(),
                format: doc.format,
                path: rel_dir,
                file_stem: doc.id.clone(),
                saved_at: format!("{}T00:00:00Z", doc.saved),
                updated_at: format!("{}T00:00:00Z", doc.saved),
                size_bytes: 2048,
                excerpt: doc.excerpt.clone(),
                cover_url: None,
                cover_path: None,
                link_only: doc.link_only,
                pages: None,
                duration_sec: None,
                dimensions: None,
                children: Vec::new(),
            });
        }
        write_catalog_jsonl_atomic(&tmp.path().join("catalog.jsonl"), &catalog_records)
            .expect("write catalog");

        let mut ws = LibraryWorkspace::open(tmp.path()).expect("open workspace");
        ws.state_mut()
            .upsert_collection("dev", "開発", None, None, 10)
            .expect("col dev");
        ws.state_mut()
            .upsert_collection("dev-rust", "Rust", Some("dev"), None, 20)
            .expect("col rust");
        ws.state_mut()
            .upsert_collection("design", "デザイン", None, None, 30)
            .expect("col design");

        let mut index_docs = Vec::new();
        for doc in &fixture.documents {
            let col_id = match doc.collection.as_str() {
                "開発" => "dev",
                "Rust" => "dev-rust",
                "デザイン" => "design",
                _ => "unsorted",
            };
            ws.state_mut()
                .set_item_collection(&doc.id, col_id)
                .expect("set col");
            ws.state_mut()
                .set_item_flags(&doc.id, doc.unread, doc.fav, !doc.note.is_empty())
                .expect("set flags");
            ws.state_mut()
                .set_item_tags(&doc.id, &doc.tags)
                .expect("set tags");
            for (idx, q) in doc.quotes.iter().enumerate() {
                ws.state_mut()
                    .upsert_marker(&Marker {
                        id: format!("{}-m{idx}", doc.id),
                        item_id: doc.id.clone(),
                        child_id: None,
                        order: ((idx + 1) * 10) as f64,
                        color: MarkerColor::Yellow,
                        quote: q.clone(),
                        note: doc.quote_notes.get(idx).cloned(),
                        anchor: String::new(),
                        created: doc.saved.clone(),
                        manual: None,
                    })
                    .expect("upsert marker");
            }
            let mut quote_parts = doc.quotes.clone();
            quote_parts.extend(doc.quote_notes.iter().cloned());
            index_docs.push(IndexDocument {
                item_id: doc.id.clone(),
                title: doc.title.clone(),
                url: format!("{} {}", doc.host, doc.url),
                quotes: quote_parts.join(" "),
                note: doc.note.clone(),
                body: doc.body.clone(),
                tags: doc.tags.join(" "),
                excerpt: doc.excerpt.clone(),
                content_hash: "test-v1".into(),
            });
        }
        ws.index_mut().bulk_upsert(&index_docs).expect("index docs");

        // Verify note disk H1 stripping
        assert_eq!(
            ws.get_note("wc-20261031-0142").expect("get note"),
            "実装メモ：外部コンテンツテーブルを使う"
        );

        // Verify all freeTextCases via SQLite StateStore + Two-Tier SearchIndex
        for tc in &fixture.free_text_cases {
            let entries = ws
                .query_items(
                    &ListQuery {
                        nav: "all".into(),
                        search: tc.term.clone(),
                        sort: SortOption::SavedDesc,
                        ..Default::default()
                    },
                    &fixture.reference_date,
                )
                .expect("query freeText");
            let actual_ids: Vec<String> = entries.iter().map(|e| e.item.id.clone()).collect();
            assert_eq!(
                actual_ids, tc.expected_ids,
                "workspace freeText: {}",
                tc.name
            );
            assert_eq!(
                entries[0].match_reason, tc.expected_top_reason,
                "workspace reason: {}",
                tc.name
            );
        }

        // Verify all operatorCases
        for tc in &fixture.operator_cases {
            let entries = ws
                .query_items(
                    &ListQuery {
                        nav: "all".into(),
                        search: tc.query.clone(),
                        sort: SortOption::SavedDesc,
                        ..Default::default()
                    },
                    &fixture.reference_date,
                )
                .expect("query operator");
            let actual_ids: Vec<String> = entries.iter().map(|e| e.item.id.clone()).collect();
            assert_eq!(
                actual_ids, tc.expected_ids,
                "workspace operator: {}",
                tc.name
            );
        }

        // Verify all sortCases
        for sc in &fixture.sort_cases {
            let entries = ws
                .query_items(
                    &ListQuery {
                        nav: "all".into(),
                        search: String::new(),
                        sort: sc.sort,
                        ..Default::default()
                    },
                    &fixture.reference_date,
                )
                .expect("query sort");
            let actual_ids: Vec<String> = entries.iter().map(|e| e.item.id.clone()).collect();
            assert_eq!(actual_ids, sc.expected_ids, "workspace sort: {}", sc.name);
        }

        // Reject path traversal
        assert!(matches!(
            ws.safe_join("../etc/passwd"),
            Err(CoreError::PathTraversal { .. })
        ));
    }

    #[test]
    fn persists_companion_md_atomically_refreshes_index_and_blocks_asset_escape() {
        let dir = tempdir().expect("tempdir");
        let outside = tempdir().expect("outside tempdir");
        let secret_file = outside.path().join("secret.txt");
        fs::write(&secret_file, "do-not-leak").expect("write secret");

        let clip_rel = "clips/2026/12/15/wc-2a-001-demo/";
        let clip_dir = dir.path().join(clip_rel);
        fs::create_dir_all(&clip_dir).expect("mkdir clip");
        fs::write(clip_dir.join("article.md"), "テスト本文のテキスト").expect("write md");
        fs::write(
            clip_dir.join("original.html"),
            "<h1>Original HTML</h1><p>Safe text</p>",
        )
        .expect("write html");

        let rec = CatalogRecord {
            schema: 1,
            id: "wc-2a-001".into(),
            title: "Phase 2A Demo".into(),
            url: "https://example.test/demo".into(),
            host: "example.test".into(),
            format: ClipFormat::Html,
            path: clip_rel.into(),
            file_stem: "demo".into(),
            saved_at: "2026-12-15T00:00:00Z".into(),
            updated_at: "2026-12-15T00:00:00Z".into(),
            size_bytes: 1024,
            excerpt: "demo excerpt".into(),
            cover_url: None,
            cover_path: None,
            link_only: false,
            pages: None,
            duration_sec: None,
            dimensions: None,
            children: Vec::new(),
        };
        write_catalog_jsonl_atomic(&dir.path().join("catalog.jsonl"), &[rec]).expect("catalog");

        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");

        // Toggle fav & read
        let fav_item = ws.toggle_fav("wc-2a-001").expect("fav").expect("item");
        assert!(fav_item.fav);
        let read_item = ws.toggle_read("wc-2a-001").expect("read").expect("item");
        assert!(!read_item.unread);

        // Atomic note save + index searchability + clear removal
        ws.save_note(
            "wc-2a-001",
            "## 設計メモ\n\n> [!TIP] 確認済み\n> 原子書き込み",
        )
        .expect("save note");
        let note_disk = fs::read_to_string(clip_dir.join("demo_note.md")).expect("read note file");
        assert!(note_disk.starts_with("# Phase 2A Demo_note\n\n"));
        assert_eq!(ws.get_nav_counts().expect("counts").noted, 1);

        let note_hits = ws
            .query_items(
                &ListQuery {
                    nav: "all".into(),
                    search: "原子書き込み".into(),
                    sort: SortOption::SavedDesc,
                    ..Default::default()
                },
                "2026-12-15",
            )
            .expect("query note");
        assert_eq!(note_hits.len(), 1);
        assert_eq!(note_hits[0].match_reason, "メモ");

        // Atomic 12-color marker upsert + inline quote note + delete + replace_markers Undo
        let m1 = Marker {
            id: "mk-101".into(),
            item_id: "wc-2a-001".into(),
            child_id: None,
            order: 10.0,
            color: MarkerColor::Orange,
            quote: "テスト本文のテキスト".into(),
            note: Some("引用内注釈キーワード".into()),
            anchor: "§1".into(),
            created: "2026-12-15".into(),
            manual: None,
        };
        ws.upsert_marker(&m1).expect("upsert marker");
        let q_disk =
            fs::read_to_string(clip_dir.join("demo_quotation.md")).expect("read quotation");
        assert!(q_disk.contains("color=orange"));
        assert!(q_disk.contains("引用内注釈キーワード"));

        ws.delete_marker("wc-2a-001", "mk-101")
            .expect("delete marker");
        assert!(ws.get_markers("wc-2a-001").expect("empty").is_empty());
        assert!(!clip_dir.join("demo_quotation.md").exists());

        ws.replace_markers("wc-2a-001", std::slice::from_ref(&m1))
            .expect("undo replace markers");
        assert_eq!(ws.get_markers("wc-2a-001").expect("restored").len(), 1);
        assert!(clip_dir.join("demo_quotation.md").exists());

        // Clear note removes file and updates has_note
        ws.save_note("wc-2a-001", "").expect("clear note");
        assert!(!clip_dir.join("demo_note.md").exists());
        assert_eq!(ws.get_nav_counts().expect("counts").noted, 0);

        // Clip asset isolation: valid original.html succeeds; ../ and symlink escapes fail
        let (bytes, mime) = ws
            .read_clip_asset("wc-2a-001", "original.html")
            .expect("read asset")
            .expect("some asset");
        assert_eq!(mime, "text/html; charset=utf-8");
        assert!(String::from_utf8_lossy(&bytes).contains("Original HTML"));

        assert!(matches!(
            ws.read_clip_asset("wc-2a-001", "../outside.html"),
            Err(CoreError::PathTraversal { .. })
        ));

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&secret_file, clip_dir.join("escape.html"))
                .expect("create symlink");
            assert!(matches!(
                ws.read_clip_asset("wc-2a-001", "escape.html"),
                Err(CoreError::PathTraversal { .. })
            ));
        }
    }
}
