use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use crate::catalog::{read_catalog_jsonl, write_catalog_jsonl_atomic};
use crate::companion::{
    format_note_for_disk, serialize_quotation_markdown, strip_note_disk_header, write_text_atomic,
};
use crate::index::SearchIndex;
use crate::model::{
    AppSettings, BackupResult, BundleChild, CatalogRecord, ClipItem, CollectionNode,
    ConflictResolution, ConflictResolutionResult, DuplicatePolicy, ExternalNoteChange,
    IndexDocument, IngestClipInput, IngestClipResult, ItemLinksData, ListEntry, ListQuery, Marker,
    MarkerColor, NavCounts,
};
use crate::patch::{PatchApplyReport, PatchConflict, WebclipPatch, hash_text_deterministic};
use crate::query::{match_clip_item, parse_search_query, sort_list_entries};
use crate::state::{StateStore, normalize_canonical_url};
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
        let Some(mut item) = self.state.get_item_including_trashed(id)? else {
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
        let Some(item) = self.state.get_item_including_trashed(item_id)? else {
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

        let stored_rows = if query.nav == "trash" {
            let mut rows = self.state.load_trashed_rows()?;
            if let Some(ref ids) = candidate_ids {
                let allowed: HashSet<&str> = ids.iter().map(String::as_str).collect();
                rows.retain(|r| allowed.contains(r.item.id.as_str()));
            }
            rows
        } else {
            self.state.load_active_rows(candidate_ids.as_deref())?
        };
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

    pub fn reorder_bundle_children(
        &mut self,
        bundle_id: &str,
        child_ids: &[String],
    ) -> CoreResult<Vec<BundleChild>> {
        self.state.reorder_bundle_children(bundle_id, child_ids)
    }

    pub fn create_bundle(
        &mut self,
        item_ids: &[String],
        title: Option<&str>,
        now_iso: &str,
    ) -> CoreResult<Option<ClipItem>> {
        let stamp = now_iso.replace(['-', ':', 'T', 'Z'], "");
        let bundle_id = format!("wc-bundle-{}", &stamp[..stamp.len().min(14)]);
        let created = self
            .state
            .create_bundle_from_items(&bundle_id, title, item_ids, now_iso)?;
        if let Some(ref item) = created {
            for old_id in item_ids {
                let _ = self.index.delete_document(old_id);
            }
            self.sync_item_index(&item.id)?;
        }
        Ok(created)
    }

    pub fn set_items_read(&mut self, ids: &[String], unread: bool) -> CoreResult<()> {
        self.state.bulk_set_read(ids, unread)
    }

    pub fn add_tag_to_items(&mut self, ids: &[String], tag: &str) -> CoreResult<()> {
        self.state.bulk_add_tag(ids, tag)?;
        for id in ids {
            self.sync_item_index(id)?;
        }
        Ok(())
    }

    pub fn remove_tag_from_items(&mut self, ids: &[String], tag: &str) -> CoreResult<()> {
        self.state.bulk_remove_tag(ids, tag)?;
        for id in ids {
            self.sync_item_index(id)?;
        }
        Ok(())
    }

    pub fn move_items_to_collection(
        &mut self,
        ids: &[String],
        collection_name_or_id: &str,
    ) -> CoreResult<()> {
        let col_id = self
            .state
            .resolve_collection_id(collection_name_or_id)?
            .unwrap_or_else(|| crate::state::UNSORTED_COLLECTION_ID.to_string());
        self.state.bulk_move_collection(ids, &col_id)
    }

    /// Logical soft delete: marks `trashed_at`/`trashed_by` without moving physical files (REQ-DATA-04).
    pub fn trash_items(
        &mut self,
        ids: &[String],
        trashed_at: &str,
        trashed_by: &str,
    ) -> CoreResult<()> {
        for id in ids {
            self.state.soft_delete_item(id, trashed_at, trashed_by)?;
        }
        Ok(())
    }

    pub fn restore_items(&mut self, ids: &[String]) -> CoreResult<()> {
        for id in ids {
            self.state.restore_item(id)?;
        }
        Ok(())
    }

    /// Permanent purge: deletes SQLite row (CASCADE), `index.db` doc, physical clip dir, and `catalog.jsonl` entry.
    pub fn purge_items(&mut self, ids: &[String]) -> CoreResult<()> {
        let mut purged_ids = HashSet::new();
        let canon_root = fs::canonicalize(&self.root)?;

        for id in ids {
            let Some(item) = self.state.purge_item(id)? else {
                continue;
            };
            purged_ids.insert(item.id.clone());
            self.index.delete_document(&item.id)?;

            if !item.path.is_empty()
                && let Ok(clip_dir) = self.safe_join(&item.path)
                && clip_dir.exists()
                && let Ok(canon_dir) = fs::canonicalize(&clip_dir)
                && canon_dir.starts_with(&canon_root)
                && canon_dir != canon_root
            {
                let _ = fs::remove_dir_all(&canon_dir);
            }

            if let Ok(notes_dir) = self.safe_join(&format!("notes/{}", item.id))
                && notes_dir.exists()
                && let Ok(canon_notes) = fs::canonicalize(&notes_dir)
                && canon_notes.starts_with(&canon_root)
                && canon_notes != canon_root
            {
                let _ = fs::remove_dir_all(&canon_notes);
            }
        }

        if !purged_ids.is_empty() {
            let catalog_path = self.root.join("catalog.jsonl");
            if catalog_path.exists() {
                let mut records = read_catalog_jsonl(&catalog_path)?;
                records.retain(|r| !purged_ids.contains(&r.id));
                write_catalog_jsonl_atomic(&catalog_path, &records)?;
            }
        }
        Ok(())
    }

    /// Non-destructively merges a `.webclip-patch.json` exported from Single-HTML (ADR-05 / ADR-09).
    /// When a local `_note.md` diverged from `base_note_hash`, preserves local note and writes
    /// incoming note atomically to `<file_stem>_note.conflict-<ts>.md` (zero data loss).
    pub fn apply_patch(
        &mut self,
        patch: &WebclipPatch,
        now_iso: &str,
    ) -> CoreResult<PatchApplyReport> {
        let stamp = now_iso.replace([':', '.'], "-");
        let mut applied_items = 0usize;
        let mut skipped_items = 0usize;
        let mut updated_markers = 0usize;
        let mut updated_notes = 0usize;
        let mut conflicts = Vec::new();

        for change in &patch.items {
            let Some(current) = self.state.get_item_including_trashed(&change.item_id)? else {
                skipped_items += 1;
                continue;
            };

            if let Some(fav) = change.fav
                && fav != current.fav
            {
                self.state.toggle_item_fav(&current.id)?;
            }
            if let Some(unread) = change.unread
                && unread != current.unread
            {
                self.state.toggle_item_read(&current.id)?;
            }
            if let Some(ref col) = change.collection {
                self.move_items_to_collection(std::slice::from_ref(&current.id), col)?;
            }
            if let Some(ref tags_add) = change.tags_add {
                for tag in tags_add {
                    self.state
                        .bulk_add_tag(std::slice::from_ref(&current.id), tag)?;
                }
            }
            if let Some(ref tags_rem) = change.tags_remove {
                for tag in tags_rem {
                    self.state
                        .bulk_remove_tag(std::slice::from_ref(&current.id), tag)?;
                }
            }
            if let Some(ref trash_opt) = change.trashed_at {
                match trash_opt {
                    Some(ts) => self.state.soft_delete_item(&current.id, ts, "patch")?,
                    None => self.state.restore_item(&current.id)?,
                }
            }

            if let Some(ref incoming_markers) = change.markers {
                let mut existing = self.state.get_markers(&current.id)?;
                for inc in incoming_markers {
                    let mut normalized = inc.clone();
                    normalized.item_id = current.id.clone();
                    if let Some(slot) = existing.iter_mut().find(|m| m.id == normalized.id) {
                        *slot = normalized;
                    } else {
                        existing.push(normalized);
                    }
                    updated_markers += 1;
                }
                existing.sort_by(|a, b| a.order.total_cmp(&b.order).then_with(|| a.id.cmp(&b.id)));
                self.replace_markers(&current.id, &existing)?;
            }

            if let Some(ref incoming_note_raw) = change.note {
                let local_note = self.get_note(&current.id)?;
                let incoming_note = strip_note_disk_header(incoming_note_raw);
                let local_hash = hash_text_deterministic(&local_note);
                let can_fast_forward = local_note == incoming_note
                    || local_note.is_empty()
                    || change.base_note_hash.as_deref() == Some(local_hash.as_str());

                if can_fast_forward {
                    self.save_note(&current.id, &incoming_note)?;
                    updated_notes += 1;
                } else if let Some(note_path) = self.resolve_note_path(&current)? {
                    let stem = current
                        .file_stem
                        .as_deref()
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&current.id);
                    let conflict_name = format!("{stem}_note.conflict-{stamp}.md");
                    let conflict_path = note_path.with_file_name(&conflict_name);
                    let disk = format_note_for_disk(&current.title, &incoming_note);
                    write_text_atomic(&conflict_path, &disk)?;
                    conflicts.push(PatchConflict {
                        item_id: current.id.clone(),
                        field: "note".into(),
                        conflict_file: conflict_name,
                        reason:
                            "ローカルメモがスナップショット以降に更新されているため退避しました"
                                .into(),
                    });
                }
            }

            self.sync_item_index(&current.id)?;
            applied_items += 1;
        }

        Ok(PatchApplyReport {
            applied_items,
            skipped_items,
            updated_markers,
            updated_notes,
            conflicts,
        })
    }

    pub fn create_collection(
        &mut self,
        name: &str,
        parent_id: Option<&str>,
        now_iso: &str,
    ) -> CoreResult<CollectionNode> {
        let slug = sanitize_slug(name);
        let stamp = now_iso.replace(['-', ':', 'T', 'Z', '.'], "");
        let suffix = &stamp[stamp.len().saturating_sub(6)..];
        let id = format!("col-{slug}-{suffix}");
        self.state.create_collection(&id, name, parent_id, now_iso)
    }

    pub fn get_item_links(&self, item_id: &str) -> CoreResult<ItemLinksData> {
        self.state.get_item_links(item_id)
    }

    pub fn add_item_link(
        &mut self,
        source_id: &str,
        target_id: &str,
        now_iso: &str,
    ) -> CoreResult<ItemLinksData> {
        self.state.add_item_link(source_id, target_id, now_iso)
    }

    pub fn remove_item_link(
        &mut self,
        source_id: &str,
        target_id: &str,
    ) -> CoreResult<ItemLinksData> {
        self.state.remove_item_link(source_id, target_id)
    }

    pub fn update_item_url(
        &mut self,
        item_id: &str,
        url: &str,
        now_iso: &str,
    ) -> CoreResult<Option<ClipItem>> {
        let host = extract_host(url);
        let updated = self.state.update_item_url(item_id, url, &host, now_iso)?;
        if updated.is_some() {
            self.sync_item_index(item_id)?;
        }
        Ok(updated)
    }

    /// Manual URL / local file ingest with ADR-07 duplicate URL detection & non-destructive update.
    pub fn ingest_clip(
        &mut self,
        input: &IngestClipInput,
        now_iso: &str,
    ) -> CoreResult<IngestClipResult> {
        let canonical = normalize_canonical_url(&input.url);
        let settings = self.state.get_app_settings()?;
        let max_bytes = u64::from(settings.max_import_size_mb) * 1024 * 1024;
        let size_bytes = input.size_bytes.unwrap_or_else(|| {
            input
                .body
                .as_deref()
                .map_or(0, |b| b.len() as u64)
                .max(input.original_html.as_deref().map_or(0, |h| h.len() as u64))
        });

        let mut warning = input.failure_reason.clone();
        let link_only = input.link_only.unwrap_or(false) || size_bytes > max_bytes;
        if size_bytes > max_bytes && warning.is_none() {
            warning = Some(format!(
                "ファイルサイズが上限（{} MB）を超えたためリンクのみ保存しました",
                settings.max_import_size_mb
            ));
        }

        if !canonical.is_empty()
            && let Some(existing) = self.state.find_active_by_canonical_url(&canonical)?
        {
            match input.duplicate_policy {
                DuplicatePolicy::Detect => {
                    return Ok(IngestClipResult {
                        status: "duplicate_found".into(),
                        item: existing,
                        canonical_url: canonical,
                        warning,
                    });
                }
                DuplicatePolicy::Update => {
                    let body = input.body.as_deref().unwrap_or("");
                    let excerpt = input
                        .excerpt
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .map(ToOwned::to_owned)
                        .unwrap_or_else(|| build_excerpt(body));
                    if !link_only && !existing.path.is_empty() {
                        let item_dir = self.safe_join(&existing.path)?;
                        fs::create_dir_all(&item_dir)?;
                        if !body.is_empty() {
                            write_text_atomic(&item_dir.join("article.md"), body)?;
                        }
                        if let Some(ref html) = input.original_html
                            && !html.is_empty()
                        {
                            write_text_atomic(&item_dir.join("original.html"), html)?;
                        }
                    }
                    let next_title = if input.title.trim().is_empty() {
                        existing.title.as_str()
                    } else {
                        input.title.trim()
                    };
                    let updated = self
                        .state
                        .update_item_content_projection(
                            &existing.id,
                            next_title,
                            &excerpt,
                            size_bytes,
                            now_iso,
                        )?
                        .unwrap_or(existing);
                    if let Some(ref tags) = input.tags {
                        for tag in tags {
                            self.state
                                .bulk_add_tag(std::slice::from_ref(&updated.id), tag)?;
                        }
                    }
                    self.sync_item_index(&updated.id)?;
                    let refreshed = self.get_item(&updated.id)?.unwrap_or(updated);
                    return Ok(IngestClipResult {
                        status: "updated".into(),
                        item: refreshed,
                        canonical_url: canonical,
                        warning,
                    });
                }
                DuplicatePolicy::CreateNew => {}
            }
        }

        let date_part = now_iso.get(..10).unwrap_or("2026-12-15");
        let ymd: Vec<&str> = date_part.split('-').collect();
        let (yyyy, mm, dd) = (
            ymd.first().copied().unwrap_or("2026"),
            ymd.get(1).copied().unwrap_or("12"),
            ymd.get(2).copied().unwrap_or("15"),
        );
        let hhmm = now_iso.get(11..16).unwrap_or("00:00").replace(':', "");
        let entropy = hash_text_deterministic(&format!("{now_iso}|{}|{}", input.url, input.title));
        let suffix = &entropy[..4];
        let id = format!("wc-{yyyy}{mm}{dd}-{hhmm}-{suffix}");
        let slug = sanitize_slug(if input.title.trim().is_empty() {
            "clip"
        } else {
            input.title.trim()
        });
        let rel_path = if link_only {
            String::new()
        } else {
            format!("clips/{yyyy}/{mm}/{dd}/{id}-{slug}/")
        };

        let body = input.body.as_deref().unwrap_or("");
        let excerpt = input
            .excerpt
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| {
                if let Some(ref reason) = warning {
                    format!("リンクのみ保存（{reason}）")
                } else {
                    build_excerpt(body)
                }
            });

        if !rel_path.is_empty() {
            let item_dir = self.safe_join(&rel_path)?;
            fs::create_dir_all(&item_dir)?;
            if !body.is_empty() {
                write_text_atomic(&item_dir.join("article.md"), body)?;
            }
            if let Some(ref html) = input.original_html
                && !html.is_empty()
            {
                write_text_atomic(&item_dir.join("original.html"), html)?;
            }
        }

        let title = if input.title.trim().is_empty() {
            input.url.trim().to_string()
        } else {
            input.title.trim().to_string()
        };
        let host = extract_host(&input.url);
        let rec = CatalogRecord {
            schema: 1,
            id: id.clone(),
            title,
            url: input.url.trim().to_string(),
            host,
            format: input.format,
            path: rel_path,
            file_stem: slug,
            saved_at: now_iso.to_string(),
            updated_at: now_iso.to_string(),
            size_bytes,
            excerpt,
            cover_url: None,
            cover_path: None,
            link_only,
            pages: None,
            duration_sec: None,
            dimensions: None,
            children: Vec::new(),
        };

        let catalog_path = self.root.join("catalog.jsonl");
        let mut records = if catalog_path.exists() {
            read_catalog_jsonl(&catalog_path)?
        } else {
            Vec::new()
        };
        records.push(rec.clone());
        write_catalog_jsonl_atomic(&catalog_path, &records)?;
        self.state.project_catalog(&[rec])?;

        if let Some(ref col) = input.collection
            && !col.trim().is_empty()
        {
            self.move_items_to_collection(std::slice::from_ref(&id), col)?;
        }
        if let Some(ref tags) = input.tags {
            for tag in tags {
                self.state.bulk_add_tag(std::slice::from_ref(&id), tag)?;
            }
        }

        self.sync_item_index(&id)?;
        let created = self
            .get_item(&id)?
            .ok_or_else(|| CoreError::NotFound("failed to read ingested clip".into()))?;
        Ok(IngestClipResult {
            status: "created".into(),
            item: created,
            canonical_url: canonical,
            warning,
        })
    }

    /// Checks whether `<file_stem>_note.md` on disk changed externally relative to `last_known_hash` (ADR-09).
    pub fn check_external_note_change(
        &self,
        item_id: &str,
        last_known_hash: &str,
    ) -> CoreResult<ExternalNoteChange> {
        let disk_note = self.get_note(item_id)?;
        let disk_hash = hash_text_deterministic(&disk_note);
        let changed = !last_known_hash.is_empty() && disk_hash != last_known_hash;
        Ok(ExternalNoteChange {
            item_id: item_id.to_string(),
            disk_note,
            disk_hash,
            changed,
        })
    }

    /// Resolves an external editor vs Viewer note conflict non-destructively (ADR-09):
    /// ALWAYS saves the losing side atomically to `<file_stem>_note.conflict-<ts>.md`.
    pub fn resolve_note_conflict(
        &mut self,
        item_id: &str,
        viewer_note: &str,
        resolution: ConflictResolution,
        now_iso: &str,
    ) -> CoreResult<ConflictResolutionResult> {
        let item = self
            .state
            .get_item_including_trashed(item_id)?
            .ok_or_else(|| CoreError::NotFound(format!("item not found: {item_id}")))?;
        let external_note = self.get_note(item_id)?;
        let cleaned_viewer = strip_note_disk_header(viewer_note);
        let stamp = now_iso.replace([':', '.'], "-");
        let stem = item
            .file_stem
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(&item.id);
        let conflict_file = format!("{stem}_note.conflict-{stamp}.md");

        let (winner, loser) = match resolution {
            ConflictResolution::KeepExternal => (external_note.clone(), cleaned_viewer),
            ConflictResolution::KeepViewer => (cleaned_viewer, external_note),
        };

        if let Some(note_path) = self.resolve_note_path(&item)? {
            let conflict_path = note_path.with_file_name(&conflict_file);
            let loser_disk = format_note_for_disk(&item.title, &loser);
            write_text_atomic(&conflict_path, &loser_disk)?;
        }

        self.save_note(item_id, &winner)?;
        let active_hash = hash_text_deterministic(&winner);
        Ok(ConflictResolutionResult {
            active_note: winner,
            active_hash,
            conflict_file,
        })
    }

    pub fn get_app_settings(&self) -> CoreResult<AppSettings> {
        self.state.get_app_settings()
    }

    pub fn save_app_settings(&mut self, settings: &AppSettings) -> CoreResult<AppSettings> {
        self.state.save_app_settings(settings)
    }

    /// Creates a consistent SQLite `VACUUM INTO` snapshot inside `<root>/backups/` (REQ-NFR-02).
    pub fn export_backup(&self, now_iso: &str) -> CoreResult<BackupResult> {
        let stamp = now_iso.replace([':', '.'], "-");
        let backups_dir = self.root.join("backups");
        let dest = backups_dir.join(format!("state-{stamp}.db"));
        self.state.backup_to(&dest)?;
        let size_bytes = fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
        Ok(BackupResult {
            destination: dest.to_string_lossy().into_owned(),
            size_bytes,
            created_at: now_iso.to_string(),
            snapshot_json: None,
        })
    }

    /// Clears disposable `cache/` directory safely without touching SSOT assets (REQ-MGMT-03).
    pub fn clear_cache(&mut self) -> CoreResult<()> {
        let cache_dir = self.safe_join("cache")?;
        if cache_dir.exists() {
            let canon_root = fs::canonicalize(&self.root)?;
            let canon_cache = fs::canonicalize(&cache_dir)?;
            if canon_cache.starts_with(&canon_root) && canon_cache != canon_root {
                fs::remove_dir_all(&canon_cache)?;
            }
        }
        Ok(())
    }

    /// Ensures companion `_note.md` or `_quotation.md` exists and returns its safe absolute path.
    pub fn ensure_companion_file(&self, item_id: &str, kind: &str) -> CoreResult<PathBuf> {
        let item = self
            .state
            .get_item_including_trashed(item_id)?
            .ok_or_else(|| CoreError::NotFound(format!("item not found: {item_id}")))?;
        let path_opt = if kind == "quotation" {
            self.resolve_quotation_path(&item)?
        } else {
            self.resolve_note_path(&item)?
        };
        let path = path_opt.ok_or_else(|| CoreError::PathTraversal {
            path: item.path.clone(),
        })?;
        if !path.exists() {
            let initial = if kind == "quotation" {
                format!("# {}_quotation\n\n", item.title)
            } else {
                format_note_for_disk(&item.title, "")
            };
            write_text_atomic(&path, &initial)?;
        }
        Ok(path)
    }

    /// Resolves the clip directory or companion note directory safely within workspace root for Finder reveal.
    pub fn resolve_reveal_path(&self, item_id: &str) -> CoreResult<PathBuf> {
        let item = self
            .state
            .get_item_including_trashed(item_id)?
            .ok_or_else(|| CoreError::NotFound(format!("item not found: {item_id}")))?;
        if !item.path.is_empty() {
            let dir = self.safe_join(&item.path)?;
            if dir.exists() {
                return Ok(dir);
            }
        }
        Ok(self.root.clone())
    }

    /// Atomically saves `<file_stem>_note.md`, updates `state.db.items.has_note`, and refreshes `index.db`.
    pub fn save_note(&mut self, item_id: &str, body_markdown: &str) -> CoreResult<()> {
        let Some(item) = self.state.get_item_including_trashed(item_id)? else {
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
        let Some(item) = self.state.get_item_including_trashed(item_id)? else {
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
        let Some(item) = self.state.get_item_including_trashed(item_id)? else {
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

fn extract_host(raw_url: &str) -> String {
    let trimmed = raw_url.trim();
    let Some((_, rest)) = trimmed.split_once("://") else {
        return String::new();
    };
    let authority = rest.split('/').next().unwrap_or(rest);
    authority
        .split(':')
        .next()
        .unwrap_or(authority)
        .to_ascii_lowercase()
}

fn sanitize_slug(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 32 {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "clip".into()
    } else {
        trimmed
    }
}

fn build_excerpt(body: &str) -> String {
    let plain = body
        .replace(['#', '*', '`', '>'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut chars = plain.chars();
    let head: String = chars.by_ref().take(140).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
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

    #[test]
    fn handles_bundles_bulk_ops_soft_purge_and_patch_conflict_merge_in_tempdir() {
        use crate::patch::{WebclipPatch, WebclipPatchItemChange, hash_text_deterministic};

        let dir = tempdir().expect("tempdir");
        let clip_a_rel = "clips/2026/12/15/wc-2b-a/";
        let clip_b_rel = "clips/2026/12/15/wc-2b-b/";
        let clip_c_rel = "clips/2026/12/15/wc-2b-c/";
        for rel in [clip_a_rel, clip_b_rel, clip_c_rel] {
            let p = dir.path().join(rel);
            fs::create_dir_all(&p).expect("mkdir");
            fs::write(p.join("article.md"), "テスト記事本文").expect("write md");
        }

        let make_rec = |id: &str, title: &str, rel: &str| CatalogRecord {
            schema: 1,
            id: id.into(),
            title: title.into(),
            url: format!("https://example.test/{id}"),
            host: "example.test".into(),
            format: ClipFormat::Html,
            path: rel.into(),
            file_stem: id.into(),
            saved_at: "2026-12-15T00:00:00Z".into(),
            updated_at: "2026-12-15T00:00:00Z".into(),
            size_bytes: 2048,
            excerpt: "抜粋".into(),
            cover_url: None,
            cover_path: None,
            link_only: false,
            pages: None,
            duration_sec: None,
            dimensions: None,
            children: Vec::new(),
        };

        let records = vec![
            make_rec("wc-2b-a", "記事 A", clip_a_rel),
            make_rec("wc-2b-b", "記事 B", clip_b_rel),
            make_rec("wc-2b-c", "記事 C", clip_c_rel),
        ];
        write_catalog_jsonl_atomic(&dir.path().join("catalog.jsonl"), &records).expect("catalog");

        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        ws.state_mut()
            .upsert_collection("design", "デザイン", None, None, 1)
            .expect("col");

        // 1. Bulk tag, move, read
        let ab = vec!["wc-2b-a".to_string(), "wc-2b-b".to_string()];
        ws.add_tag_to_items(&ab, "phase2b").expect("add tag");
        ws.move_items_to_collection(&ab, "デザイン").expect("move");
        ws.set_items_read(&ab, false).expect("mark read");
        let item_a = ws.get_item("wc-2b-a").expect("get").expect("some");
        assert_eq!(item_a.collection, "デザイン");
        assert!(!item_a.unread);
        assert!(item_a.tags.contains(&"phase2b".to_string()));

        // 2. Patch merge: clean note update + divergent conflict backup `.conflict-<ts>.md`
        ws.save_note("wc-2b-a", "ベースメモ").expect("base note");
        let base_hash = hash_text_deterministic("ベースメモ");
        ws.save_note("wc-2b-a", "ローカルで後から編集したメモ")
            .expect("local diverge");

        let patch = WebclipPatch {
            schema: 1,
            exported_at: "2026-12-15T12:00:00Z".into(),
            base_snapshot_at: "2026-12-15T10:00:00Z".into(),
            source_runtime: "singlehtml-memory".into(),
            items: vec![
                WebclipPatchItemChange {
                    item_id: "wc-2b-a".into(),
                    updated_at: "2026-12-15T12:00:00Z".into(),
                    fav: Some(true),
                    unread: None,
                    collection: None,
                    tags_add: Some(vec!["from-patch".into()]),
                    tags_remove: None,
                    trashed_at: None,
                    markers: Some(vec![Marker {
                        id: "mk-patch-1".into(),
                        item_id: "wc-2b-a".into(),
                        child_id: None,
                        order: 10.0,
                        color: MarkerColor::Teal,
                        quote: "パッチ経由のハイライト".into(),
                        note: Some("パッチ引用メモ".into()),
                        anchor: String::new(),
                        created: "2026-12-15".into(),
                        manual: Some(true),
                    }]),
                    note: Some("Single-HTML 側で書いた別メモ".into()),
                    base_note_hash: Some(base_hash),
                },
                WebclipPatchItemChange {
                    item_id: "wc-2b-b".into(),
                    updated_at: "2026-12-15T12:00:00Z".into(),
                    fav: None,
                    unread: None,
                    collection: None,
                    tags_add: None,
                    tags_remove: None,
                    trashed_at: None,
                    markers: None,
                    note: Some("競合なしクリーンメモ".into()),
                    base_note_hash: Some(hash_text_deterministic("")),
                },
            ],
        };

        let report = ws
            .apply_patch(&patch, "2026-12-15T12:05:00Z")
            .expect("apply patch");
        assert_eq!(report.applied_items, 2);
        assert_eq!(report.updated_markers, 1);
        assert_eq!(report.updated_notes, 1);
        assert_eq!(report.conflicts.len(), 1);
        // Local note preserved & conflict file written atomically
        assert_eq!(
            ws.get_note("wc-2b-a").expect("note"),
            "ローカルで後から編集したメモ"
        );
        let conflict_path = dir
            .path()
            .join(clip_a_rel)
            .join(&report.conflicts[0].conflict_file);
        assert!(conflict_path.exists());
        assert!(
            fs::read_to_string(&conflict_path)
                .expect("read conflict")
                .contains("Single-HTML 側で書いた別メモ")
        );
        // Clean fast-forward note on B succeeded
        assert_eq!(
            ws.get_note("wc-2b-b").expect("note b"),
            "競合なしクリーンメモ"
        );

        // 3. Soft delete preserves physical dir, trash query lists item, restore recovers it
        ws.trash_items(&["wc-2b-c".to_string()], "2026-12-15T12:10:00Z", "local")
            .expect("trash");
        assert!(dir.path().join(clip_c_rel).exists());
        let trashed = ws
            .query_items(
                &ListQuery {
                    nav: "trash".into(),
                    search: String::new(),
                    sort: SortOption::SavedDesc,
                    ..Default::default()
                },
                "2026-12-15",
            )
            .expect("query trash");
        assert_eq!(trashed.len(), 1);
        assert_eq!(trashed[0].item.id, "wc-2b-c");

        // 4. Permanent purge physically removes dir, SQLite row, catalog.jsonl record, and index doc
        ws.purge_items(&["wc-2b-c".to_string()]).expect("purge");
        assert!(!dir.path().join(clip_c_rel).exists());
        assert!(ws.get_item("wc-2b-c").expect("get purged").is_none());
        let remaining_catalog =
            read_catalog_jsonl(&dir.path().join("catalog.jsonl")).expect("read catalog");
        assert_eq!(remaining_catalog.len(), 2);

        // 5. Bundle creation + child reordering
        let bundle = ws
            .create_bundle(&ab, Some("結合バンドル"), "2026-12-15T12:20:00Z")
            .expect("create bundle")
            .expect("some bundle");
        assert_eq!(bundle.format, ClipFormat::Bundle);
        let children = ws.get_bundle_children(&bundle.id).expect("children");
        assert_eq!(children.len(), 2);
        let reversed_ids = vec![children[1].id.clone(), children[0].id.clone()];
        let reordered = ws
            .reorder_bundle_children(&bundle.id, &reversed_ids)
            .expect("reorder");
        assert_eq!(reordered[0].id, reversed_ids[0]);
        assert_eq!(reordered[1].id, reversed_ids[1]);
    }

    #[test]
    fn handles_phase3_links_url_edit_ingest_duplicates_external_conflict_settings_and_backup_in_tempdir()
     {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");

        // 1. Create custom collection & ingest 2 clips
        let col = ws
            .create_collection("設計ノート", None, "2026-12-15T10:00:00Z")
            .expect("create collection");
        assert_eq!(col.name, "設計ノート");

        let first = ws
            .ingest_clip(
                &IngestClipInput {
                    title: "Rust Async Patterns".into(),
                    url: "https://Example.TEST/async/#section".into(),
                    format: ClipFormat::Html,
                    collection: Some("設計ノート".into()),
                    tags: Some(vec!["rust".into()]),
                    body: Some("## Tokio\n非同期ランタイムの設計メモ。".into()),
                    original_html: Some("<article><h1>Rust Async Patterns</h1></article>".into()),
                    excerpt: None,
                    size_bytes: None,
                    file_name: None,
                    link_only: None,
                    failure_reason: None,
                    duplicate_policy: DuplicatePolicy::Detect,
                },
                "2026-12-15T10:01:00Z",
            )
            .expect("ingest first");
        assert_eq!(first.status, "created");
        assert_eq!(first.canonical_url, "https://example.test/async");

        // Save companion note & marker on first item before testing duplicate update
        ws.save_note(&first.item.id, "初期メモ本文")
            .expect("save note");

        // 2. Duplicate URL detection -> returns duplicate_found without mutating
        let dup = ws
            .ingest_clip(
                &IngestClipInput {
                    title: "Updated Async Patterns".into(),
                    url: "https://example.test:443/async/".into(),
                    format: ClipFormat::Html,
                    collection: None,
                    tags: Some(vec!["async".into()]),
                    body: Some("## Updated Body".into()),
                    original_html: None,
                    excerpt: None,
                    size_bytes: None,
                    file_name: None,
                    link_only: None,
                    failure_reason: None,
                    duplicate_policy: DuplicatePolicy::Detect,
                },
                "2026-12-15T10:02:00Z",
            )
            .expect("detect dup");
        assert_eq!(dup.status, "duplicate_found");
        assert_eq!(dup.item.id, first.item.id);

        // Duplicate Update preserves existing note while updating body & tags
        let updated = ws
            .ingest_clip(
                &IngestClipInput {
                    title: "Updated Async Patterns".into(),
                    url: "https://example.test/async".into(),
                    format: ClipFormat::Html,
                    collection: None,
                    tags: Some(vec!["async".into()]),
                    body: Some("## Updated Body".into()),
                    original_html: None,
                    excerpt: None,
                    size_bytes: None,
                    file_name: None,
                    link_only: None,
                    failure_reason: None,
                    duplicate_policy: DuplicatePolicy::Update,
                },
                "2026-12-15T10:03:00Z",
            )
            .expect("update dup");
        assert_eq!(updated.status, "updated");
        assert_eq!(updated.item.title, "Updated Async Patterns");
        assert!(updated.item.tags.contains(&"async".to_string()));
        assert_eq!(ws.get_note(&first.item.id).expect("note"), "初期メモ本文");

        // 3. Ingest second clip, add link -> verify outgoing & backlinks -> remove link
        let second = ws
            .ingest_clip(
                &IngestClipInput {
                    title: "SQLite WAL Notes".into(),
                    url: "https://sqlite.org/wal.html".into(),
                    format: ClipFormat::Html,
                    collection: None,
                    tags: None,
                    body: Some("WAL mode details".into()),
                    original_html: None,
                    excerpt: None,
                    size_bytes: None,
                    file_name: None,
                    link_only: None,
                    failure_reason: None,
                    duplicate_policy: DuplicatePolicy::Detect,
                },
                "2026-12-15T10:04:00Z",
            )
            .expect("ingest second");
        let links_first = ws
            .add_item_link(&first.item.id, &second.item.id, "2026-12-15T10:05:00Z")
            .expect("add link");
        assert_eq!(links_first.outgoing.len(), 1);
        assert_eq!(links_first.outgoing[0].id, second.item.id);
        let links_second = ws.get_item_links(&second.item.id).expect("backlinks");
        assert_eq!(links_second.backlinks.len(), 1);
        assert_eq!(links_second.backlinks[0].id, first.item.id);

        // 4. Inline URL edit updates canonical URL & host
        let edited = ws
            .update_item_url(
                &second.item.id,
                "https://docs.sqlite.example/wal",
                "2026-12-15T10:06:00Z",
            )
            .expect("url edit")
            .expect("some item");
        assert_eq!(edited.host, "docs.sqlite.example");

        // 5. External editor change detection & ADR-09 non-destructive conflict resolution
        let base_hash = hash_text_deterministic("初期メモ本文");
        let note_file = ws
            .ensure_companion_file(&first.item.id, "note")
            .expect("companion path");
        write_text_atomic(
            &note_file,
            &format_note_for_disk(&updated.item.title, "外部エディターで編集した内容"),
        )
        .expect("simulate external edit");

        let change = ws
            .check_external_note_change(&first.item.id, &base_hash)
            .expect("check ext");
        assert!(change.changed);
        assert_eq!(change.disk_note, "外部エディターで編集した内容");

        let resolved = ws
            .resolve_note_conflict(
                &first.item.id,
                "Viewer で編集中だった内容",
                ConflictResolution::KeepViewer,
                "2026-12-15T10:07:00Z",
            )
            .expect("resolve conflict");
        assert_eq!(resolved.active_note, "Viewer で編集中だった内容");
        let backup_path = note_file.with_file_name(&resolved.conflict_file);
        assert!(backup_path.exists());
        assert!(
            fs::read_to_string(&backup_path)
                .expect("read conflict backup")
                .contains("外部エディターで編集した内容")
        );

        // 6. Settings persistence + VACUUM INTO backup
        let saved_settings = ws
            .save_app_settings(&AppSettings {
                theme: "Light".into(),
                reading_font_size: 18,
                reading_font_family: "serif".into(),
                external_editor_command: "mm_editor".into(),
                watch_debounce_ms: 300,
                max_import_size_mb: 100,
            })
            .expect("save settings");
        assert_eq!(ws.get_app_settings().expect("get settings"), saved_settings);

        let backup = ws
            .export_backup("2026-12-15T10:08:00Z")
            .expect("export backup");
        assert!(Path::new(&backup.destination).exists());
        assert!(backup.size_bytes > 0);
    }
}
