//! Bidirectional Raindrop sync engine (03-raindrop-sync-spec.md §5, REQ-SYNC-04).
//!
//! # Architecture — phase-separated so the UI never blocks on HTTP
//!
//! The engine is a state machine whose phases strictly alternate between
//! **workspace-touching** steps (read/apply — fast, local SQLite + files) and
//! **workspace-free** steps (HTTP — slow, rate-limited). The desktop shell exploits
//! this to release the workspace mutex during every network wait; integration tests
//! drive the same phases back-to-back through [`run_full_cycle`].
//!
//! # Echo-loop structural prevention
//!
//! Remote-originated application writes NEVER pass through the outbox-enqueueing
//! workspace mutation methods. They use the conn-level/state-level primitives
//! directly, so a pulled change can never re-enter `sync_outbox` — the echo loop is
//! absent by construction, not by filtering.

use std::collections::{HashMap, HashSet};

use crate::raindrop::client::RaindropClient;
use crate::raindrop::merge::{
    BaseHighlight, FieldMerge, SyncBaseSnapshot, SyncField, merge_field, normalize_highlights,
    normalize_note, normalize_tags,
};
use crate::raindrop::rate_limit::RaindropHttpError;
use crate::raindrop::token::SecretToken;
use crate::raindrop::types::{
    HighlightColor, RAINDROP_NOTE_MAX_CHARS, RaindropBookmark, RaindropCollection,
    RaindropHighlight, RaindropRef,
};
use crate::state::UNSORTED_COLLECTION_ID;
use crate::sync_store::{self, OutboxEntityType, OutboxEntry, OutboxOp};
use crate::workspace::LibraryWorkspace;
use crate::{CoreError, CoreResult};

/// Raindrop's fixed system collection ids (ADR-08).
pub const RAINDROP_UNSORTED_ID: i64 = -1;
pub const RAINDROP_TRASH_ID: i64 = -99;

/// Reconcile cadence: a full id-existence sweep runs at most once per 24h unless
/// manually requested (03-raindrop-sync-spec.md §4).
pub const RECONCILE_INTERVAL_SECS: u64 = 24 * 3600;

#[derive(Debug, Clone, Copy, Default)]
pub struct SyncRunOptions {
    pub full_reconcile: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncRunOutcome {
    pub status: SyncRunStatus,
    pub pulled_collections: u64,
    pub pulled_items: u64,
    pub pushed_entries: u64,
    pub new_conflicts: u64,
    pub reconciled: bool,
    pub summary: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncRunStatus {
    Ok,
    Partial,
    Error,
}

impl SyncRunStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Partial => "partial",
            Self::Error => "error",
        }
    }
}

// ---------------------------------------------------------------------------
// witnesses — the merge inputs in canonical form
// ---------------------------------------------------------------------------

/// Local item state relevant to sync, read in one pass. All values pre-canonicalized.
#[derive(Debug, Clone)]
pub struct LocalWitness {
    pub item_id: String,
    pub title: String,
    pub url: String,
    pub collection_id: String,
    pub collection_raindrop_id: i64,
    pub tags: Vec<String>,
    pub fav: bool,
    pub note: String,
    pub trashed: bool,
    pub highlights: Vec<BaseHighlight>,
    pub raindrop_id: Option<i64>,
    pub base: Option<SyncBaseSnapshot>,
    pub link_only: bool,
    pub file_stem: String,
    pub clip_path: String,
}

impl LocalWitness {
    /// Projects the witness into snapshot shape so the same canonical form is used on
    /// both sides of every comparison.
    pub fn as_snapshot(&self) -> SyncBaseSnapshot {
        SyncBaseSnapshot {
            title: self.title.clone(),
            url: self.url.clone(),
            collection_raindrop_id: self.collection_raindrop_id,
            tags: normalize_tags(&self.tags),
            fav: self.fav,
            note: normalize_note(&self.note),
            trashed: self.trashed,
            highlights: sorted_highlights(&self.highlights),
        }
    }
}

fn sorted_highlights(highlights: &[BaseHighlight]) -> Vec<BaseHighlight> {
    let mut out = highlights.to_vec();
    out.sort_by_key(BaseHighlight::content_key);
    out
}

/// Public projection used by conflict resolution — the same canonical shape the
/// engine itself diffs against, so base advancement is algebraically consistent.
pub fn snapshot_from_remote(rb: &RaindropBookmark) -> SyncBaseSnapshot {
    remote_snapshot(rb)
}

/// Reads the note body exactly as the push planner does — header stripped, Unicode
/// scalar count is the caller's concern.
/// Reads the CURRENT local note body exactly as the push witness sees it — companion
/// file on disk with the disk header stripped. Used by note_truncated resolution,
/// where the question is "does the local body fit NOW", never what the base says.
pub fn read_note_body_for_item(ws: &LibraryWorkspace, item_id: &str) -> CoreResult<String> {
    let item = ws
        .state()
        .get_item_including_trashed(item_id)?
        .ok_or_else(|| CoreError::NotFound(format!("item {item_id}")))?;
    let stem = item
        .file_stem
        .clone()
        .unwrap_or_else(|| item_id.to_string());
    let file = format!("{stem}_note.md");
    let rel = if item.path.is_empty() {
        format!("notes/{item_id}/{file}")
    } else {
        format!("{}{file}", item.path)
    };
    let abs = ws.safe_join(&rel)?;
    match std::fs::read(&abs) {
        Ok(bytes) => {
            let raw = String::from_utf8(bytes)
                .map_err(|e| CoreError::InvalidInput(format!("note not utf-8: {e}")))?;
            Ok(crate::companion::strip_note_disk_header(&raw))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(CoreError::Io(e)),
    }
}

/// Remote bookmark projected into the same canonical witness shape.
fn remote_snapshot(rb: &RaindropBookmark) -> SyncBaseSnapshot {
    SyncBaseSnapshot {
        title: rb.title.clone(),
        url: rb.link.clone(),
        collection_raindrop_id: rb.collection.map(|c| c.id).unwrap_or(RAINDROP_UNSORTED_ID),
        tags: normalize_tags(&rb.tags),
        fav: rb.important,
        note: normalize_note(&rb.note),
        trashed: false, // caller overrides for trash-feed items
        highlights: sorted_highlights(
            &rb.highlights
                .iter()
                .map(|h| BaseHighlight {
                    remote_id: h.id.clone(),
                    text: h.text.clone(),
                    color: h
                        .color
                        .map(|c| c.as_str().to_string())
                        .unwrap_or_else(|| "blue".to_string()),
                    note: h.note.clone().unwrap_or_default(),
                })
                .collect::<Vec<_>>(),
        ),
    }
}

// ---------------------------------------------------------------------------
// pull fetch results
// ---------------------------------------------------------------------------

pub struct PulledRemote {
    collections: Vec<RaindropCollection>,
    children: Vec<RaindropCollection>,
    active: Vec<RaindropBookmark>,
    trashed: Vec<RaindropBookmark>,
    max_last_update: Option<String>,
}

// ---------------------------------------------------------------------------
// push plan — everything the IO phase needs, captured while the workspace is readable
// ---------------------------------------------------------------------------

pub struct PushItemPlan {
    item_id: String,
    local_collection_id: String,
    raindrop_id: Option<i64>,
    /// fields with unresolved field_conflict rows — stripped from the push payload so a
    /// partial-field PUT never overwrites the remote half of a quarantined divergence
    conflicted_fields: Vec<String>,
    bookmark: RaindropBookmark,
    tombstones: Vec<String>,
    note_suppressed: bool,
    entry_ids: Vec<i64>,
    /// ops of ITEM-entity entries only — the lifecycle decision input. Marker/note
    /// entry ops are payload instructions, never lifecycle escalation.
    item_ops: Vec<OutboxOp>,
}

pub struct PushCollectionPlan {
    collection_id: String,
    raindrop_id: Option<i64>,
    title: String,
    parent_raindrop_id: Option<i64>,
    entry_id: i64,
}

// ---------------------------------------------------------------------------
// the cycle state machine
// ---------------------------------------------------------------------------

/// Companion-file location triple for the link-only vs clip-internal resolution rules.
struct CompanionLocation<'a, 'b> {
    file_stem: &'a str,
    clip_path: &'a str,
    title: &'b str,
}

pub struct SyncCycle<'a> {
    client: &'a RaindropClient,
    token: &'a SecretToken,
    now_iso: String,
    options: SyncRunOptions,
    stats_pulled_collections: u64,
    stats_pulled_items: u64,
    stats_pushed: u64,
    stats_conflicts: u64,
    had_partial: bool,
    fatal: Option<String>,
}

impl<'a> SyncCycle<'a> {
    pub fn new(
        client: &'a RaindropClient,
        token: &'a SecretToken,
        now_iso: &str,
        options: SyncRunOptions,
    ) -> Self {
        Self {
            client,
            token,
            now_iso: now_iso.to_string(),
            options,
            stats_pulled_collections: 0,
            stats_pulled_items: 0,
            stats_pushed: 0,
            stats_conflicts: 0,
            had_partial: false,
            fatal: None,
        }
    }

    // ——— phase 1: remote fetch (NO workspace access) ———

    /// Pulls collections and both raindrop feeds. Cursor-aware early termination:
    /// feeds arrive `sort=-lastUpdate`, so the first item older than the high-water
    /// mark ends paging. A fresh cursor (empty) means a full pull.
    pub fn fetch_remote(
        &mut self,
        cursor: Option<&str>,
    ) -> Result<PulledRemote, RaindropHttpError> {
        let collections = self.client.list_collections(self.token)?;
        let children = self.client.list_collection_children(self.token)?;
        let mut out = PulledRemote {
            collections,
            children,
            active: Vec::new(),
            trashed: Vec::new(),
            max_last_update: None,
        };
        let mut seen_max: Option<String> = None;
        for collection_id in [0, RAINDROP_TRASH_ID] {
            let mut page = 0u32;
            loop {
                let batch = self.client.list_raindrops(
                    self.token,
                    collection_id,
                    page,
                    50,
                    Some("-lastUpdate"),
                    None,
                )?;
                if batch.is_empty() {
                    break;
                }
                let mut exhausted_history = false;
                for rb in &batch {
                    if let Some(lu) = rb.last_update.as_deref() {
                        let is_newer = seen_max.as_deref().is_none_or(|m| lu > m);
                        if is_newer {
                            seen_max = Some(lu.to_string());
                        }
                        // early termination: strictly-older-than-cursor items are
                        // already synced — but process same-or-newer for idempotence
                        if let Some(c) = cursor
                            && lu < c
                        {
                            exhausted_history = true;
                            continue;
                        }
                    }
                    if collection_id == RAINDROP_TRASH_ID {
                        out.trashed.push(rb.clone());
                    } else {
                        out.active.push(rb.clone());
                    }
                }
                page += 1;
                if batch.len() < 50 || exhausted_history {
                    break;
                }
            }
        }
        out.max_last_update = seen_max;
        Ok(out)
    }

    // ——— phase 2: apply pull (workspace write) ———

    pub fn apply_pull(
        &mut self,
        ws: &mut LibraryWorkspace,
        pulled: &PulledRemote,
    ) -> CoreResult<()> {
        self.apply_collections_pull(ws, pulled)?;
        for rb in &pulled.active {
            self.apply_one_remote_item(ws, rb, false)?;
        }
        for rb in &pulled.trashed {
            self.apply_one_remote_item(ws, rb, true)?;
        }
        Ok(())
    }

    /// Collections arrive in two flat lists (roots + children). Parents are linked
    /// before children so `parent_id` always resolves; unknown parents fall back to
    /// root — mirroring the workspace-interop rule (ADR-16).
    fn apply_collections_pull(
        &mut self,
        ws: &mut LibraryWorkspace,
        pulled: &PulledRemote,
    ) -> CoreResult<()> {
        let mut all: Vec<&RaindropCollection> = pulled.collections.iter().collect();
        all.extend(pulled.children.iter());
        // topological order: roots (no parent) first, then by depth — input order is
        // already roots-then-children per the two-feed structure
        for rc in all {
            if rc.id == RAINDROP_UNSORTED_ID {
                continue; // system-fixed mapping lives in the seed DDL — never mutate
            }
            let existing = ws.state().get_collection_id_by_raindrop_id(rc.id)?;
            let parent_local = rc.parent.and_then(|p| {
                if p.id == RAINDROP_UNSORTED_ID {
                    None
                } else {
                    ws.state()
                        .get_collection_id_by_raindrop_id(p.id)
                        .ok()
                        .flatten()
                }
            });
            ws.state_mut().with_transaction(|tx| {
                if let Some(local_id) = existing {
                    tx.execute(
                        "UPDATE collections SET name = ?2, parent_id = ?3, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?1",
                        rusqlite::params![local_id, rc.title, parent_local],
                    )?;
                } else {
                    let local_id = format!("col-rd-{}", rc.id);
                    tx.execute(
                        "INSERT OR IGNORE INTO collections (id, name, parent_id, raindrop_id, sort_order, is_system, updated_at)
                         VALUES (?1, ?2, ?3, ?4, 0, 0, strftime('%Y-%m-%dT%H:%M:%SZ','now'))",
                        rusqlite::params![local_id, rc.title, parent_local, rc.id],
                    )?;
                }
                Ok(())
            })?;
            self.stats_pulled_collections += 1;
        }
        Ok(())
    }

    /// The heart of Pull: 3-way merge one remote bookmark into local state. Creates
    /// link-only items for remote-new bookmarks; quarantines divergence into
    /// `sync_conflicts` without ever overwriting the local primary copy.
    fn apply_one_remote_item(
        &mut self,
        ws: &mut LibraryWorkspace,
        rb: &RaindropBookmark,
        in_trash_feed: bool,
    ) -> CoreResult<()> {
        let existing_id = ws.state().get_item_id_by_raindrop_id(rb.id)?;
        let remote = remote_snapshot(rb);
        let remote = SyncBaseSnapshot {
            trashed: in_trash_feed,
            ..remote
        };
        match existing_id {
            None => {
                if rb.link.to_ascii_lowercase().starts_with("file:") {
                    return Ok(()); // never import file-scheme bookmarks into sync scope
                }
                if in_trash_feed {
                    // a bookmark that exists ONLY in upstream trash has no local
                    // business being resurrected: either it was never synced (foreign
                    // trash is the user's own upstream domain) or it was purged locally
                    // and the trash feed is observing the in-flight deletion. Creating
                    // a local copy here produced zombie items that reconcile then
                    // flagged as phantom remote_deleteds.
                    return Ok(());
                }
                self.create_item_from_remote(ws, rb, &remote)?;
                self.stats_pulled_items += 1;
            }
            Some(item_id) => {
                self.merge_existing_item(ws, &item_id, rb, &remote)?;
                self.stats_pulled_items += 1;
            }
        }
        Ok(())
    }

    /// Remote-new bookmark → local link-only item. Catalog jsonl is the primary copy —
    /// write it first, project silently (no outbox — echo prevention), then attach the
    /// upstream linkage and the initial base snapshot in the same transaction.
    fn create_item_from_remote(
        &mut self,
        ws: &mut LibraryWorkspace,
        rb: &RaindropBookmark,
        remote: &SyncBaseSnapshot,
    ) -> CoreResult<()> {
        let id = self.allocate_item_id(ws)?;
        let now = self.now_iso.clone();
        let host = url_host(&rb.link);
        let rec = crate::model::CatalogRecord {
            schema: 1,
            id: id.clone(),
            title: rb.title.clone(),
            url: rb.link.clone(),
            host,
            format: crate::model::ClipFormat::Html,
            path: String::new(),
            file_stem: id.clone(),
            saved_at: rb.created.clone().unwrap_or_else(|| now.clone()),
            updated_at: rb.last_update.clone().unwrap_or_else(|| now.clone()),
            size_bytes: 0,
            excerpt: rb.excerpt.clone(),
            cover_url: None,
            cover_path: None,
            link_only: true,
            pages: None,
            duration_sec: None,
            dimensions: None,
            children: vec![],
        };
        ws.write_catalog_upsert(&rec)?;
        let base_json =
            serde_json::to_string(remote).map_err(|e| CoreError::InvalidInput(e.to_string()))?;
        let collection_local =
            self.local_collection_for_remote(ws, remote.collection_raindrop_id)?;
        let trashed_at: Option<&str> = if remote.trashed {
            Some(self.now_iso.as_str())
        } else {
            None
        };
        let tags = normalize_tags(&rb.tags);
        let fav = rb.important;
        ws.state_mut().with_transaction(|tx| {
            {
                let mut item_stmt = tx.prepare_cached(crate::state::PROJECT_ITEM_UPSERT_SQL)?;
                let mut child_stmt = tx.prepare_cached(crate::state::PROJECT_CHILD_UPSERT_SQL)?;
                crate::state::project_catalog_record_stmts(&rec, &mut item_stmt, &mut child_stmt)?;
            }
            tx.execute(
                "UPDATE items SET collection_id = ?2, fav = ?3 WHERE id = ?1",
                rusqlite::params![id, collection_local, i32::from(fav)],
            )?;
            for tag in &tags {
                crate::state::bulk_add_tag_tx(tx, std::slice::from_ref(&id), tag)?;
            }
            if let Some(ts) = trashed_at {
                tx.execute(
                    "UPDATE items SET trashed_at = ?2, trashed_by = 'Raindrop 同期' WHERE id = ?1",
                    rusqlite::params![id, ts],
                )?;
            }
            sync_store::set_item_raindrop_linkage_conn(tx, &id, Some(rb.id), Some(&base_json))?;
            Ok(())
        })?;
        // companions: note + highlights become user-visible local content
        if !remote.note.is_empty() {
            self.write_note_companion(ws, &id, &rec.file_stem, "", &rb.title, &remote.note)?;
            ws.set_item_has_note_if_present(&id, true)?;
        }
        if !rb.highlights.is_empty() {
            let location = CompanionLocation {
                file_stem: &rec.file_stem,
                clip_path: "",
                title: &rb.title,
            };
            self.write_markers_from_remote(ws, &id, &location, rb, &now)?;
        }
        ws.sync_item_index(&id)?;
        Ok(())
    }

    /// Allocate a collision-free workspace item id following the established
    /// `wc-<date>-<suffix>` shape.
    fn allocate_item_id(&self, ws: &LibraryWorkspace) -> CoreResult<String> {
        let compact: String = self
            .now_iso
            .chars()
            .filter(|c| c.is_ascii_digit())
            .collect();
        let date = compact.get(..8).unwrap_or("20260101");
        let time = compact.get(8..12).unwrap_or("0000");
        for attempt in 0..1000u32 {
            let candidate = format!("wc-{date}-{time}-rd{attempt:03}");
            if ws.state().get_item_including_trashed(&candidate)?.is_none() {
                return Ok(candidate);
            }
        }
        Err(CoreError::InvalidInput(
            "item id allocation exhausted".into(),
        ))
    }

    fn local_collection_for_remote(
        &self,
        ws: &LibraryWorkspace,
        raindrop_id: i64,
    ) -> CoreResult<String> {
        if raindrop_id == RAINDROP_UNSORTED_ID {
            return Ok(UNSORTED_COLLECTION_ID.to_string());
        }
        Ok(ws
            .state()
            .get_collection_id_by_raindrop_id(raindrop_id)?
            .unwrap_or_else(|| UNSORTED_COLLECTION_ID.to_string()))
    }

    /// The 3-way merge for an item present on both sides. Never overwrites local user
    /// data on divergence — conflicts are quarantined with both witnesses attached.
    fn merge_existing_item(
        &mut self,
        ws: &mut LibraryWorkspace,
        item_id: &str,
        rb: &RaindropBookmark,
        remote: &SyncBaseSnapshot,
    ) -> CoreResult<()> {
        let Some(witness) = self.read_local_witness(ws, item_id)? else {
            return Ok(()); // item vanished mid-cycle — next cycle reconciles
        };
        if witness.url.to_ascii_lowercase().starts_with("file:") {
            return Ok(()); // local-only population is outside sync scope entirely
        }
        // first-contact rule: no baseline means the local copy is authoritative — the
        // remote state becomes the base and local divergences flow out via Push.
        let base = witness.base.clone().unwrap_or_else(|| remote.clone());
        let local = witness.as_snapshot();

        let mut adopts: Vec<(SyncField, FieldMerge)> = Vec::new();
        for (field, b, l, r) in [
            (SyncField::Title, &base.title, &local.title, &remote.title),
            (SyncField::Url, &base.url, &local.url, &remote.url),
        ] {
            adopts.push((field, merge_field(b, l, r)));
        }
        let scalar_merges: Vec<(SyncField, FieldMerge)> = vec![
            (
                SyncField::Collection,
                merge_field(
                    &base.collection_raindrop_id,
                    &local.collection_raindrop_id,
                    &remote.collection_raindrop_id,
                ),
            ),
            (
                SyncField::Tags,
                merge_field(&base.tags, &local.tags, &remote.tags),
            ),
            (
                SyncField::Fav,
                merge_field(&base.fav, &local.fav, &remote.fav),
            ),
            (
                SyncField::Note,
                merge_field(&base.note, &local.note, &remote.note),
            ),
            (
                SyncField::Trashed,
                merge_field(&base.trashed, &local.trashed, &remote.trashed),
            ),
            (
                SyncField::Highlights,
                merge_field(
                    &normalize_highlights(&base.highlights),
                    &normalize_highlights(&local.highlights),
                    &normalize_highlights(&remote.highlights),
                ),
            ),
        ];
        let mut all = adopts.clone();
        all.extend(scalar_merges.iter().copied());

        let mut adopted_base = local.clone();
        let mut any_adopt = false;
        let mut conflict_count = 0u64;

        for (field, decision) in &all {
            match decision {
                FieldMerge::AdoptRemote => {
                    self.apply_remote_field(ws, &witness, rb, remote, *field)?;
                    any_adopt = true;
                }
                FieldMerge::Conflict => {
                    self.quarantine_conflict(ws, &witness, &base, &local, remote, *field)?;
                    conflict_count += 1;
                }
                FieldMerge::Converged | FieldMerge::KeepLocal => {}
            }
        }

        // advance the baseline: adopted fields take the remote value; converged fields
        // are already equal; KeepLocal/Conflict fields keep the LOCAL value in base? —
        // no: base must remain the last SYNCED state. Adopted/converged fields move to
        // the now-common value; unresolved fields keep their previous base value.
        let mut new_base = base.clone();
        for (field, decision) in &all {
            match decision {
                FieldMerge::AdoptRemote | FieldMerge::Converged => match field {
                    SyncField::Title => new_base.title = remote.title.clone(),
                    SyncField::Url => new_base.url = remote.url.clone(),
                    SyncField::Collection => {
                        new_base.collection_raindrop_id = remote.collection_raindrop_id
                    }
                    SyncField::Tags => new_base.tags = remote.tags.clone(),
                    SyncField::Fav => new_base.fav = remote.fav,
                    SyncField::Note => new_base.note = remote.note.clone(),
                    SyncField::Trashed => new_base.trashed = remote.trashed,
                    SyncField::Highlights => new_base.highlights = remote.highlights.clone(),
                },
                FieldMerge::KeepLocal | FieldMerge::Conflict => {
                    // baseline for unresolved fields must NOT advance — otherwise the
                    // divergence would be forgotten and the next cycle would see
                    // phantom convergence.
                }
            }
        }
        let _ = &mut adopted_base;
        let new_base_json =
            serde_json::to_string(&new_base).map_err(|e| CoreError::InvalidInput(e.to_string()))?;
        ws.state_mut().with_transaction(|tx| {
            sync_store::set_item_sync_base_conn(tx, item_id, &new_base_json)
        })?;
        self.stats_conflicts += conflict_count;
        let _ = any_adopt;
        Ok(())
    }

    /// Reads the local witness in canonical form. Note content comes from the companion
    /// file on disk (the user-facing primary), highlights from state.db markers.
    fn read_local_witness(
        &self,
        ws: &LibraryWorkspace,
        item_id: &str,
    ) -> CoreResult<Option<LocalWitness>> {
        let conn = ws.state().connection();
        type Row = (
            String,
            String,
            String,
            i64,
            Option<String>,
            Option<i64>,
            Option<String>,
            String,
            String,
        );
        let row: Option<Row> = conn
            .query_row(
                "SELECT title, url, collection_id, fav, trashed_at, raindrop_id, sync_base_json, COALESCE(file_stem, ''), COALESCE(path, '') FROM items WHERE id = ?1",
                rusqlite::params![item_id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                        r.get(8)?,
                    ))
                },
            )
            .optional()?;
        let Some((
            title,
            url,
            collection_id,
            fav,
            trashed_at,
            raindrop_id,
            base_json,
            file_stem,
            clip_path,
        )) = row
        else {
            return Ok(None);
        };
        let tags = {
            let mut stmt = conn.prepare_cached(
                "SELECT tag_name FROM item_tags WHERE item_id = ?1 ORDER BY tag_name",
            )?;
            let rows = stmt.query_map(rusqlite::params![item_id], |r| r.get::<_, String>(0))?;
            let mut v = Vec::new();
            for t in rows {
                v.push(t?);
            }
            v
        };
        let collection_raindrop_id = if collection_id == UNSORTED_COLLECTION_ID {
            RAINDROP_UNSORTED_ID
        } else {
            conn.query_row(
                "SELECT raindrop_id FROM collections WHERE id = ?1",
                rusqlite::params![collection_id],
                |r| r.get::<_, Option<i64>>(0),
            )
            .optional()?
            .flatten()
            .unwrap_or(RAINDROP_UNSORTED_ID)
        };
        let markers = ws.state().get_markers(item_id)?;
        let remote_ids = ws.state().list_marker_remote_ids(item_id)?;
        let remote_map: HashMap<String, String> = remote_ids
            .into_iter()
            .filter_map(|(mid, rid)| rid.map(|r| (mid, r)))
            .collect();
        let highlights: Vec<BaseHighlight> = markers
            .iter()
            .map(|m| BaseHighlight {
                remote_id: remote_map.get(&m.id).cloned(),
                text: m.quote.clone(),
                color: m.color.as_str().to_string(),
                note: m.note.clone().unwrap_or_default(),
            })
            .collect();
        let note = self
            .read_note_body(ws, item_id, &file_stem, &clip_path)
            .unwrap_or_default();
        let base = base_json
            .as_deref()
            .and_then(|j| serde_json::from_str::<SyncBaseSnapshot>(j).ok());
        let link_only = clip_path.is_empty();
        Ok(Some(LocalWitness {
            item_id: item_id.to_string(),
            title,
            url,
            collection_id,
            collection_raindrop_id,
            tags,
            fav: fav != 0,
            note,
            trashed: trashed_at.is_some(),
            highlights,
            raindrop_id,
            base,
            link_only,
            file_stem: if file_stem.is_empty() {
                item_id.to_string()
            } else {
                file_stem
            },
            clip_path,
        }))
    }

    /// Resolves the canonical note path exactly like the companion scanner: link-only
    /// items live under `notes/<id>/`, normal clips inside the clip directory.
    fn note_rel_path(&self, item_id: &str, file_stem: &str, clip_path: &str) -> String {
        let file = format!("{file_stem}_note.md");
        if clip_path.is_empty() {
            format!("notes/{item_id}/{file}")
        } else {
            format!("{clip_path}{file}")
        }
    }

    fn read_note_body(
        &self,
        ws: &LibraryWorkspace,
        item_id: &str,
        file_stem: &str,
        clip_path: &str,
    ) -> Option<String> {
        let rel = self.note_rel_path(item_id, file_stem, clip_path);
        let abs = ws.safe_join(&rel).ok()?;
        let bytes = std::fs::read(&abs).ok()?;
        let raw = String::from_utf8(bytes).ok()?;
        Some(crate::companion::strip_note_disk_header(&raw))
    }

    fn write_note_companion(
        &self,
        ws: &LibraryWorkspace,
        item_id: &str,
        file_stem: &str,
        clip_path: &str,
        title: &str,
        body: &str,
    ) -> CoreResult<()> {
        let rel = self.note_rel_path(item_id, file_stem, clip_path);
        let abs = ws.safe_join(&rel)?;
        if let Some(parent) = abs.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let disk = crate::companion::format_note_for_disk(title, body);
        crate::companion::write_text_atomic(&abs, &disk)?;
        Ok(())
    }

    /// Replaces local markers with the remote highlight set — only ever invoked on a
    /// clean AdoptRemote decision, so no user divergence is lost. Remote identities are
    /// carried onto the rewritten markers so future deletions address upstream rows.
    fn write_markers_from_remote(
        &self,
        ws: &mut LibraryWorkspace,
        item_id: &str,
        location: &CompanionLocation<'_, '_>,
        rb: &RaindropBookmark,
        now: &str,
    ) -> CoreResult<()> {
        let (file_stem, clip_path, title) =
            (location.file_stem, location.clip_path, location.title);
        let mut markers = Vec::new();
        for (idx, h) in rb.highlights.iter().enumerate() {
            if h.text.is_empty() {
                continue; // upstream tombstone entries never materialize locally
            }
            let color = h
                .color
                .map(|c| marker_color_from_str(c.as_str()))
                .unwrap_or(crate::model::MarkerColor::Blue);
            markers.push((
                crate::model::Marker {
                    id: format!(
                        "rd-hl-{}",
                        h.id.clone().unwrap_or_else(|| format!("{item_id}-{idx}"))
                    ),
                    item_id: item_id.to_string(),
                    child_id: None,
                    order: (idx + 1) as f64,
                    color,
                    quote: h.text.clone(),
                    note: h.note.clone().filter(|n| !n.is_empty()),
                    anchor: String::new(),
                    created: h.created.clone().unwrap_or_else(|| now.to_string()),
                    manual: None,
                },
                h.id.clone(),
            ));
        }
        ws.state_mut().with_transaction(|tx| {
            crate::state::replace_markers_tx(
                tx,
                item_id,
                &markers.iter().map(|(m, _)| m.clone()).collect::<Vec<_>>(),
            )?;
            for (m, remote_id) in &markers {
                if let Some(rid) = remote_id {
                    sync_store::set_marker_remote_id_conn(tx, &m.id, Some(rid))?;
                }
            }
            Ok(())
        })?;
        // companion file is the user-visible primary — regenerate it from state
        self.write_quotation_companion(ws, item_id, file_stem, clip_path, title)?;
        Ok(())
    }

    fn write_quotation_companion(
        &self,
        ws: &mut LibraryWorkspace,
        item_id: &str,
        file_stem: &str,
        clip_path: &str,
        title: &str,
    ) -> CoreResult<()> {
        let markers = ws.state().get_markers(item_id)?;
        let content = crate::companion::serialize_quotation_markdown(title, &markers);
        let file = format!("{file_stem}_quotation.md");
        let rel = if clip_path.is_empty() {
            format!("quotes/{item_id}/{file}")
        } else {
            format!("{clip_path}{file}")
        };
        let abs = ws.safe_join(&rel)?;
        if let Some(parent) = abs.parent() {
            std::fs::create_dir_all(parent)?;
        }
        crate::companion::write_text_atomic(&abs, &content)?;
        Ok(())
    }

    /// Applies one adopted remote field silently (echo-free). Title/url write through
    /// to catalog.jsonl — the content primary — in addition to state.db.
    fn apply_remote_field(
        &mut self,
        ws: &mut LibraryWorkspace,
        witness: &LocalWitness,
        rb: &RaindropBookmark,
        remote: &SyncBaseSnapshot,
        field: SyncField,
    ) -> CoreResult<()> {
        let item_id = &witness.item_id;
        match field {
            SyncField::Title | SyncField::Url => {
                ws.state_mut().with_transaction(|tx| {
                    tx.execute(
                        "UPDATE items SET title = ?2, url = ?3, host = ?4, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?1",
                        rusqlite::params![item_id, remote.title, remote.url, url_host(&remote.url)],
                    )?;
                    Ok(())
                })?;
                if let Some(mut rec) = ws
                    .read_catalog_records()?
                    .into_iter()
                    .find(|r| &r.id == item_id)
                {
                    rec.title = remote.title.clone();
                    rec.url = remote.url.clone();
                    rec.host = url_host(&remote.url);
                    rec.updated_at = self.now_iso.clone();
                    ws.write_catalog_upsert(&rec)?;
                }
                ws.sync_item_index(item_id)?;
            }
            SyncField::Collection => {
                let local_col =
                    self.local_collection_for_remote(ws, remote.collection_raindrop_id)?;
                ws.state_mut().with_transaction(|tx| {
                    tx.execute(
                        "UPDATE items SET collection_id = ?2 WHERE id = ?1",
                        rusqlite::params![item_id, local_col],
                    )?;
                    Ok(())
                })?;
            }
            SyncField::Tags => {
                ws.state_mut().with_transaction(|tx| {
                    tx.execute(
                        "DELETE FROM item_tags WHERE item_id = ?1",
                        rusqlite::params![item_id],
                    )?;
                    for tag in &remote.tags {
                        crate::state::bulk_add_tag_tx(tx, std::slice::from_ref(item_id), tag)?;
                    }
                    Ok(())
                })?;
                ws.sync_item_index(item_id)?;
            }
            SyncField::Fav => {
                ws.state_mut().with_transaction(|tx| {
                    tx.execute(
                        "UPDATE items SET fav = ?2 WHERE id = ?1",
                        rusqlite::params![item_id, i32::from(remote.fav)],
                    )?;
                    Ok(())
                })?;
            }
            SyncField::Note => {
                self.write_note_companion(
                    ws,
                    item_id,
                    &witness.file_stem,
                    &witness.clip_path,
                    &remote.title,
                    &remote.note,
                )?;
                ws.set_item_has_note_if_present(item_id, !remote.note.is_empty())?;
                ws.sync_item_index(item_id)?;
            }
            SyncField::Trashed => {
                ws.state_mut().with_transaction(|tx| {
                    if remote.trashed {
                        tx.execute(
                            "UPDATE items SET trashed_at = COALESCE(trashed_at, ?2), trashed_by = 'Raindrop 同期' WHERE id = ?1",
                            rusqlite::params![item_id, self.now_iso],
                        )?;
                    } else {
                        tx.execute(
                            "UPDATE items SET trashed_at = NULL, trashed_by = NULL WHERE id = ?1",
                            rusqlite::params![item_id],
                        )?;
                    }
                    Ok(())
                })?;
            }
            SyncField::Highlights => {
                let location = CompanionLocation {
                    file_stem: &witness.file_stem,
                    clip_path: &witness.clip_path,
                    title: &remote.title,
                };
                self.write_markers_from_remote(ws, item_id, &location, rb, &self.now_iso.clone())?;
                ws.sync_item_index(item_id)?;
            }
        }
        Ok(())
    }

    /// Quarantines one diverged field. Deterministic conflict ids dedupe repeat cycles.
    fn quarantine_conflict(
        &mut self,
        ws: &mut LibraryWorkspace,
        witness: &LocalWitness,
        base: &SyncBaseSnapshot,
        local: &SyncBaseSnapshot,
        remote: &SyncBaseSnapshot,
        field: SyncField,
    ) -> CoreResult<()> {
        let (local_value, remote_value) = conflict_witnesses(base, local, remote, field);
        let conflict_id = format!("fc:{}:{}", witness.item_id, field.as_str());
        ws.state_mut().upsert_sync_conflict(
            &conflict_id,
            Some(&witness.item_id),
            witness.raindrop_id,
            "field_conflict",
            Some(field.as_str()),
            Some(&local_value),
            Some(&remote_value),
            None,
            None,
            &self.now_iso,
        )?;
        Ok(())
    }

    /// Applies exactly one remote field into local primary storage — the AcceptRemote
    /// half of conflict resolution. This is the same write path as pull adoption, so
    /// catalog/state/companions/index stay coherent; the outbox is never touched.
    pub fn apply_single_remote_field(
        &mut self,
        ws: &mut LibraryWorkspace,
        item_id: &str,
        rb: &RaindropBookmark,
        remote: &SyncBaseSnapshot,
        field: SyncField,
    ) -> CoreResult<()> {
        let Some(witness) = self.read_local_witness(ws, item_id)? else {
            return Err(CoreError::NotFound(format!("item {item_id}")));
        };
        self.apply_remote_field(ws, &witness, rb, remote, field)
    }

    // ——— phase 3: push planning (workspace read) ———

    /// Reads every due outbox entry plus the full local state needed to execute it,
    /// so the IO phase never touches the workspace.
    pub fn plan_push(&mut self, ws: &mut LibraryWorkspace) -> CoreResult<PushPlan> {
        let entries = ws.state().list_due_outbox(&self.now_iso, 500)?;
        let mut plan = PushPlan::default();

        // gather entries per item so one item syncs in a single unified PUT
        let mut item_entries: HashMap<String, Vec<OutboxEntry>> = HashMap::new();
        let mut collection_entries: Vec<OutboxEntry> = Vec::new();
        for entry in entries {
            match entry.entity_type {
                OutboxEntityType::Collection => collection_entries.push(entry),
                OutboxEntityType::Item => item_entries
                    .entry(entry.entity_id.clone())
                    .or_default()
                    .push(entry),
                OutboxEntityType::Marker | OutboxEntityType::Note => {
                    // markers/notes ride their parent item — resolve the item id from
                    // the payload written at enqueue time
                    let payload: serde_json::Value =
                        serde_json::from_str(&entry.payload_json).unwrap_or_default();
                    if let Some(item_id) = payload["itemId"].as_str().map(str::to_string) {
                        item_entries.entry(item_id).or_default().push(entry);
                    }
                }
            }
        }

        // collections first — parents cannot follow children in insertion order
        for entry in collection_entries {
            if entry.op == OutboxOp::Purge {
                // collection deletion sync is intentionally not destructive upstream in
                // this slice — the entry completes as a no-op with the local deletion
                // already effective (remote collection removal is a manual upstream op).
                plan.trivially_succeeded.push(entry.id);
                continue;
            }
            let conn = ws.state().connection();
            let row: Option<(String, Option<i64>, Option<String>)> = conn
                .query_row(
                    "SELECT name, raindrop_id, parent_id FROM collections WHERE id = ?1",
                    rusqlite::params![entry.entity_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            if let Some((name, raindrop_id, parent_id)) = row {
                let parent_raindrop_id = parent_id.and_then(|pid| {
                    conn.query_row(
                        "SELECT raindrop_id FROM collections WHERE id = ?1",
                        rusqlite::params![pid],
                        |r| r.get::<_, Option<i64>>(0),
                    )
                    .optional()
                    .ok()
                    .flatten()
                    .flatten()
                });
                plan.collections.push(PushCollectionPlan {
                    collection_id: entry.entity_id.clone(),
                    raindrop_id,
                    title: name,
                    parent_raindrop_id,
                    entry_id: entry.id,
                });
            } else {
                plan.trivially_succeeded.push(entry.id);
            }
        }

        for (item_id, entries) in item_entries {
            let Some(witness) = self.read_local_witness(ws, &item_id)? else {
                // item purged locally: the row is gone but the upstream copy must still
                // be destroyed — the purge payload captured the raindrop id at enqueue
                // time precisely because the row cannot supply it anymore (ADR-03).
                let mut handled = false;
                for e in &entries {
                    if e.entity_type == OutboxEntityType::Item && e.op == OutboxOp::Purge {
                        let payload: serde_json::Value =
                            serde_json::from_str(&e.payload_json).unwrap_or_default();
                        if let Some(rid) = payload["raindropId"].as_i64() {
                            plan.items.push(PushItemPlan {
                                conflicted_fields: vec![],
                                local_collection_id: crate::state::UNSORTED_COLLECTION_ID
                                    .to_string(),
                                item_id: item_id.clone(),
                                raindrop_id: Some(rid),
                                bookmark: RaindropBookmark::default(),
                                tombstones: vec![],
                                note_suppressed: false,
                                entry_ids: entries.iter().map(|x| x.id).collect(),
                                item_ops: vec![OutboxOp::Purge],
                            });
                            handled = true;
                        }
                    }
                }
                if !handled {
                    // never upstream — entries complete as no-ops
                    plan.trivially_succeeded
                        .extend(entries.iter().map(|e| e.id));
                }
                continue;
            };
            let ops: Vec<OutboxOp> = entries
                .iter()
                .filter(|e| e.entity_type == OutboxEntityType::Item)
                .map(|e| e.op)
                .collect();
            let entry_ids: Vec<i64> = entries.iter().map(|e| e.id).collect();

            // collect deletion tombstones from marker purge payloads
            let mut tombstones = Vec::new();
            for e in &entries {
                if e.entity_type == OutboxEntityType::Marker && e.op == OutboxOp::Purge {
                    let payload: serde_json::Value =
                        serde_json::from_str(&e.payload_json).unwrap_or_default();
                    if let Some(rid) = payload["raindropHighlightId"].as_str() {
                        tombstones.push(rid.to_string());
                    }
                }
            }

            let bookmark = self.build_push_bookmark(ws, &witness)?;
            let note_suppressed = witness.note.chars().count() > RAINDROP_NOTE_MAX_CHARS;
            let conflicted_fields: Vec<String> = ws
                .state()
                .list_sync_conflicts()?
                .into_iter()
                .filter(|c| {
                    c.kind == "field_conflict" && c.item_id.as_deref() == Some(item_id.as_str())
                })
                .filter_map(|c| c.field_name)
                .collect();
            plan.items.push(PushItemPlan {
                conflicted_fields,
                local_collection_id: witness.collection_id.clone(),
                item_id,
                raindrop_id: witness.raindrop_id,
                bookmark,
                tombstones,
                note_suppressed,
                entry_ids,
                item_ops: ops,
            });
        }
        Ok(plan)
    }

    /// Builds the complete desired upstream state for one item — pushes are always
    /// full-state so both merge- and replace-semantics upstreams converge correctly.
    fn build_push_bookmark(
        &self,
        ws: &LibraryWorkspace,
        witness: &LocalWitness,
    ) -> CoreResult<RaindropBookmark> {
        let collection_rid = witness.collection_raindrop_id;
        let note_allowed = witness.note.chars().count() <= RAINDROP_NOTE_MAX_CHARS;
        let highlights: Vec<RaindropHighlight> = witness
            .highlights
            .iter()
            .map(|h| RaindropHighlight {
                id: h.remote_id.clone(),
                text: h.text.clone(),
                color: HighlightColor::parse(&h.color),
                note: if h.note.is_empty() {
                    None
                } else {
                    Some(h.note.clone())
                },
                created: None,
            })
            .collect();
        let _ = ws;
        Ok(RaindropBookmark {
            id: witness.raindrop_id.unwrap_or(0),
            title: witness.title.clone(),
            link: witness.url.clone(),
            excerpt: String::new(),
            note: if note_allowed {
                witness.note.clone()
            } else {
                String::new()
            },
            important: witness.fav,
            tags: normalize_tags(&witness.tags),
            collection: Some(RaindropRef { id: collection_rid }),
            highlights,
            created: None,
            last_update: None,
        })
    }

    // ——— phase 4: push IO (NO workspace access) ———

    pub fn execute_push_io(&mut self, plan: &PushPlan) -> PushIoResult {
        let mut result = PushIoResult::default();

        // collections first — item pushes reference their ids
        let mut collection_ids: HashMap<String, i64> = HashMap::new();
        for col in &plan.collections {
            let outcome = self.push_one_collection(col);
            match outcome {
                Ok(raindrop_id) => {
                    collection_ids.insert(col.collection_id.clone(), raindrop_id);
                    result.succeeded_entries.push(col.entry_id);
                    result
                        .collection_id_map
                        .push((col.collection_id.clone(), raindrop_id));
                }
                Err(err) => {
                    result.failed_entries.push((col.entry_id, err));
                }
            }
        }

        for item in &plan.items {
            // collection dependency resolution: the witness falls back to Unsorted when
            // the target collection has no remote identity — but if that collection is
            // being created in this same cycle, rebind to its freshly-minted id; if it
            // is still unresolved afterwards the item must be DEFERRED (entries stay
            // pending for the next cycle) rather than misfiling the item upstream.
            let mut bookmark = item.bookmark.clone();
            if item.local_collection_id != crate::state::UNSORTED_COLLECTION_ID
                && let Some(rid) = collection_ids.get(&item.local_collection_id)
            {
                bookmark.collection = Some(RaindropRef { id: *rid });
            }
            let target_unresolved = item.local_collection_id
                != crate::state::UNSORTED_COLLECTION_ID
                && bookmark
                    .collection
                    .map(|c| c.id)
                    .unwrap_or(RAINDROP_UNSORTED_ID)
                    == RAINDROP_UNSORTED_ID;
            if target_unresolved {
                result
                    .deferred_entries
                    .extend(item.entry_ids.iter().copied());
                continue;
            }
            let outcome = self.push_one_item(item, &bookmark);
            match outcome {
                Ok(response) => {
                    result
                        .succeeded_entries
                        .extend(item.entry_ids.iter().copied());
                    result
                        .item_responses
                        .push((item.item_id.clone(), response.clone()));
                    result.pushed_items.push(item.item_id.clone());
                }
                Err(err) => {
                    for eid in &item.entry_ids {
                        result.failed_entries.push((*eid, err.clone()));
                    }
                }
            }
        }
        result
    }

    fn push_one_collection(&mut self, col: &PushCollectionPlan) -> Result<i64, RaindropHttpError> {
        match col.raindrop_id {
            Some(rid) => {
                let updated = self.client.update_collection(
                    self.token,
                    rid,
                    &col.title,
                    col.parent_raindrop_id,
                )?;
                Ok(updated.id)
            }
            None => {
                let created = self.client.create_collection(
                    self.token,
                    &col.title,
                    col.parent_raindrop_id,
                )?;
                Ok(created.id)
            }
        }
    }

    /// Unified item push: create-or-update with full desired state, trash/restore/purge
    /// semantics layered on top. A note exceeding the upstream cap is omitted from the
    /// payload (never truncated) — the caller records the conflict separately.
    fn push_one_item(
        &mut self,
        item: &PushItemPlan,
        bookmark: &RaindropBookmark,
    ) -> Result<Option<RaindropBookmark>, RaindropHttpError> {
        let dominant = dominant_op(&item.item_ops);
        match dominant {
            OutboxOp::Purge => {
                let Some(rid) = item.raindrop_id else {
                    return Ok(None); // never pushed — nothing upstream to purge
                };
                // ensure-trash then delete-again = permanent deletion (ADR-03);
                // 404 at any point means upstream already forgot it — idempotent success
                match self.client.delete_raindrop(self.token, rid) {
                    Ok(()) | Err(RaindropHttpError::Client { status: 404, .. }) => {}
                    Err(err) => return Err(err),
                }
                match self.client.purge_raindrop(self.token, rid) {
                    Ok(()) | Err(RaindropHttpError::Client { status: 404, .. }) => Ok(None),
                    Err(err) => Err(err),
                }
            }
            OutboxOp::Trash => {
                let Some(rid) = item.raindrop_id else {
                    return Ok(None); // never upstream — trashing is local-only
                };
                match self.client.delete_raindrop(self.token, rid) {
                    Ok(()) | Err(RaindropHttpError::Client { status: 404, .. }) => Ok(None),
                    Err(err) => Err(err),
                }
            }
            OutboxOp::Upsert | OutboxOp::Restore => {
                // highlights array = full desired set + empty-text tombstones for
                // upstream rows the user deleted locally (spec §3)
                let mut payload = bookmark.clone();
                for tombstone in &item.tombstones {
                    payload.highlights.push(RaindropHighlight {
                        id: Some(tombstone.clone()),
                        text: String::new(),
                        color: None,
                        note: None,
                        created: None,
                    });
                }
                // partial-field payload construction — upstream PUT is field-merge, so
                // removing a key leaves that half of a quarantined divergence untouched:
                //   * unresolved field conflicts strip their field (spec §2 isolation)
                //   * an oversized note strips `note` — NEVER an empty-string overwrite,
                //     which would silently destroy the upstream note body
                let mut value = serde_json::to_value(&payload).map_err(|e| {
                    RaindropHttpError::InvalidPayload {
                        message: format!("payload serialization failed: {e}"),
                    }
                })?;
                if let Some(obj) = value.as_object_mut() {
                    // creates must never carry a server id — the typed shape uses 0 as
                    // the none sentinel and skip-serializing already handles it
                    for field in &item.conflicted_fields {
                        let key = match field.as_str() {
                            "title" => Some("title"),
                            "url" => Some("link"),
                            "tags" => Some("tags"),
                            "fav" => Some("important"),
                            "collection" => Some("collection"),
                            "note" => Some("note"),
                            "highlights" => Some("highlights"),
                            _ => None,
                        };
                        if let Some(key) = key {
                            obj.remove(key);
                        }
                    }
                    if item.note_suppressed {
                        obj.remove("note");
                    }
                    // excerpt is upstream-generated content — pushing our empty local
                    // placeholder would erase real upstream excerpts
                    obj.remove("excerpt");
                }
                match item.raindrop_id {
                    Some(rid) => {
                        let updated = self.client.update_raindrop_value(self.token, rid, &value)?;
                        Ok(Some(updated))
                    }
                    None => {
                        let created = self.client.create_raindrop_value(self.token, &value)?;
                        Ok(Some(created))
                    }
                }
            }
        }
    }

    // ——— phase 5: apply push outcomes (workspace write) ———

    pub fn apply_push_outcomes(
        &mut self,
        ws: &mut LibraryWorkspace,
        plan: &PushPlan,
        io: &PushIoResult,
    ) -> CoreResult<()> {
        let now = self.now_iso.clone();
        // collection id writeback
        for (local_id, raindrop_id) in &io.collection_id_map {
            ws.state_mut().with_transaction(|tx| {
                sync_store::set_collection_raindrop_id_conn(tx, local_id, Some(*raindrop_id))
            })?;
        }
        for entry_id in &io.succeeded_entries {
            ws.state_mut().mark_outbox_succeeded(*entry_id)?;
        }
        for (entry_id, err) in &io.failed_entries {
            match err {
                RaindropHttpError::Retryable {
                    retry_after_secs,
                    message,
                    ..
                } => {
                    ws.state_mut().mark_outbox_retry(
                        *entry_id,
                        message,
                        &now,
                        *retry_after_secs,
                    )?;
                    self.had_partial = true;
                }
                RaindropHttpError::Auth { .. } => {
                    // leave the entry untouched — hammering a dead credential helps no one
                    self.fatal = Some("authentication failed — token requires renewal".into());
                }
                other => {
                    ws.state_mut()
                        .mark_outbox_retry(*entry_id, &other.to_string(), &now, None)?;
                    self.had_partial = true;
                }
            }
        }
        // item outcomes: linkage writeback, highlight id writeback, base advance,
        // note-truncation conflicts
        for (item_id, response) in &io.item_responses {
            let Some(p) = plan.items.iter().find(|p| &p.item_id == item_id) else {
                continue;
            };
            let raindrop_id = response.as_ref().map(|r| r.id).or(p.raindrop_id);
            if let Some(rb) = response {
                ws.state_mut().with_transaction(|tx| {
                    sync_store::set_item_raindrop_linkage_conn(tx, item_id, Some(rb.id), None)?;
                    Ok(())
                })?;
                // server-assigned highlight ids flow back into marker rows by content
                // key — without this writeback every subsequent push re-creates the
                // highlight set upstream (observed duplication bug)
                self.writeback_highlight_ids(ws, item_id, rb)?;
            }
            if let Some(rid) = raindrop_id {
                self.advance_base_after_push(ws, p, rid)?;
                if p.note_suppressed {
                    ws.state_mut().upsert_sync_conflict(
                        &format!("nt:{item_id}"),
                        Some(item_id),
                        Some(rid),
                        "note_truncated",
                        Some("note"),
                        Some("local note exceeds the upstream 10,000-character cap"),
                        None,
                        None,
                        None,
                        &now,
                    )?;
                    self.stats_conflicts += 1;
                    self.had_partial = true;
                }
            }
        }
        // purge success clears the upstream linkage entirely
        for item in &plan.items {
            let dominated_purge = dominant_op(&item.item_ops) == OutboxOp::Purge
                && item
                    .entry_ids
                    .iter()
                    .all(|e| io.succeeded_entries.contains(e));
            if dominated_purge {
                ws.state_mut().with_transaction(|tx| {
                    sync_store::set_item_raindrop_linkage_conn(tx, &item.item_id, None, None)
                })?;
            }
        }
        self.stats_pushed += io.succeeded_entries.len() as u64;
        Ok(())
    }

    /// After a successful push the baseline becomes exactly what upstream now holds —
    /// the state we sent. Trashed reflects the dominant lifecycle op.
    /// Pairs response highlights with local markers by content key and writes the
    /// server ids back. Pairing is order-independent but duplicate-sensitive: identical
    /// quote+color+note rows pair in stable sequence.
    fn writeback_highlight_ids(
        &mut self,
        ws: &mut LibraryWorkspace,
        item_id: &str,
        rb: &RaindropBookmark,
    ) -> CoreResult<()> {
        if rb.highlights.is_empty() {
            return Ok(());
        }
        let markers = ws.state().get_markers(item_id)?;
        // response rows keyed by content; empty-text tombstones are not highlights
        let mut remote_pool: Vec<(String, String)> = rb
            .highlights
            .iter()
            .filter(|h| !h.text.is_empty())
            .filter_map(|h| {
                h.id.as_ref().map(|id| {
                    let key = format!(
                        "{}\u{1f}{}\u{1f}{}",
                        h.text,
                        h.color.map(|c| c.as_str()).unwrap_or(""),
                        h.note.clone().unwrap_or_default()
                    );
                    (key, id.clone())
                })
            })
            .collect();
        ws.state_mut().with_transaction(|tx| {
            for marker in &markers {
                let key = format!(
                    "{}\u{1f}{}\u{1f}{}",
                    marker.quote,
                    marker.color.as_str(),
                    marker.note.clone().unwrap_or_default()
                );
                if let Some(pos) = remote_pool.iter().position(|(k, _)| *k == key) {
                    let (_, remote_id) = remote_pool.remove(pos);
                    sync_store::set_marker_raindrop_highlight_id_conn(
                        tx,
                        &marker.id,
                        Some(&remote_id),
                    )?;
                }
            }
            Ok(())
        })
    }

    fn advance_base_after_push(
        &mut self,
        ws: &mut LibraryWorkspace,
        plan: &PushItemPlan,
        raindrop_id: i64,
    ) -> CoreResult<()> {
        let dominant = dominant_op(&plan.item_ops);
        if dominant == OutboxOp::Purge {
            return Ok(()); // linkage cleared separately — no baseline survives a purge
        }
        let note_in_base = if plan.note_suppressed {
            // the note never went upstream — the base must retain the PREVIOUS base note
            // so the divergence is not forgotten
            read_base_note(ws, &plan.item_id)
        } else {
            normalize_note(&plan.bookmark.note)
        };
        let trashed = dominant == OutboxOp::Trash;
        let snapshot = SyncBaseSnapshot {
            title: plan.bookmark.title.clone(),
            url: plan.bookmark.link.clone(),
            collection_raindrop_id: plan
                .bookmark
                .collection
                .map(|c| c.id)
                .unwrap_or(RAINDROP_UNSORTED_ID),
            tags: normalize_tags(&plan.bookmark.tags),
            fav: plan.bookmark.important,
            note: note_in_base,
            trashed,
            highlights: sorted_highlights(
                &plan
                    .bookmark
                    .highlights
                    .iter()
                    .map(|h| BaseHighlight {
                        remote_id: h.id.clone(),
                        text: h.text.clone(),
                        color: h
                            .color
                            .map(|c| c.as_str().to_string())
                            .unwrap_or_else(|| "blue".to_string()),
                        note: h.note.clone().unwrap_or_default(),
                    })
                    .collect::<Vec<_>>(),
            ),
        };
        let json =
            serde_json::to_string(&snapshot).map_err(|e| CoreError::InvalidInput(e.to_string()))?;
        ws.state_mut()
            .with_transaction(|tx| sync_store::set_item_sync_base_conn(tx, &plan.item_id, &json))?;
        let _ = raindrop_id;
        Ok(())
    }

    // ——— phase 6: reconcile ———

    /// Fetches the COMPLETE alive-id universe. Any page failure aborts the reconcile
    /// wholesale — a partial universe would manufacture phantom `remote_deleted`
    /// conflicts and must never reach the apply phase.
    pub fn reconcile_io(&mut self) -> Result<HashSet<i64>, RaindropHttpError> {
        let mut alive = HashSet::new();
        for collection_id in [0, RAINDROP_TRASH_ID] {
            let mut page = 0u32;
            loop {
                let batch = self.client.list_raindrops(
                    self.token,
                    collection_id,
                    page,
                    50,
                    Some("-lastUpdate"),
                    None,
                )?;
                if batch.is_empty() {
                    break;
                }
                let len = batch.len();
                alive.extend(batch.iter().map(|rb| rb.id));
                page += 1;
                if len < 50 {
                    break;
                }
            }
        }
        Ok(alive)
    }

    pub fn apply_reconcile(
        &mut self,
        ws: &mut LibraryWorkspace,
        alive: &HashSet<i64>,
    ) -> CoreResult<u64> {
        let mut found = 0u64;
        let linkage = ws.state().list_items_with_raindrop_id()?;
        for (item_id, raindrop_id) in linkage {
            if alive.contains(&raindrop_id) {
                continue;
            }
            // never flag items whose deletion is already explainable by a pending
            // local purge — the outbox row is the in-flight truth
            ws.state_mut().upsert_sync_conflict(
                &format!("rd:{item_id}"),
                Some(&item_id),
                Some(raindrop_id),
                "remote_deleted",
                None,
                None,
                None,
                None,
                None,
                &self.now_iso,
            )?;
            found += 1;
        }
        if found > 0 {
            self.stats_conflicts += found;
            self.had_partial = true;
        }
        ws.state_mut().set_last_reconcile_at(&self.now_iso)?;
        Ok(found)
    }

    // ——— phase 7: finalize ———

    pub fn finalize(
        self,
        ws: &mut LibraryWorkspace,
        reconciled: bool,
    ) -> CoreResult<SyncRunOutcome> {
        let status = if self.fatal.is_some() {
            SyncRunStatus::Error
        } else if self.had_partial || self.stats_conflicts > 0 {
            SyncRunStatus::Partial
        } else {
            SyncRunStatus::Ok
        };
        let summary = format!(
            "pull: collections {}・items {} / push: {} 件 / conflicts {} / reconcile {}",
            self.stats_pulled_collections,
            self.stats_pulled_items,
            self.stats_pushed,
            self.stats_conflicts,
            if reconciled { "実施" } else { "スキップ" },
        );
        ws.state_mut()
            .append_sync_history(status.as_str(), &summary, &self.now_iso)?;
        ws.persist_workspace_state_mirror()?;
        Ok(SyncRunOutcome {
            status,
            pulled_collections: self.stats_pulled_collections,
            pulled_items: self.stats_pulled_items,
            pushed_entries: self.stats_pushed,
            new_conflicts: self.stats_conflicts,
            reconciled,
            summary,
        })
    }

    pub fn fatal_message(&self) -> Option<&str> {
        self.fatal.as_deref()
    }
}

// ---------------------------------------------------------------------------
// push plan containers
// ---------------------------------------------------------------------------

#[derive(Default)]
pub struct PushPlan {
    collections: Vec<PushCollectionPlan>,
    items: Vec<PushItemPlan>,
    trivially_succeeded: Vec<i64>,
}

impl PushPlan {
    pub fn is_empty(&self) -> bool {
        self.collections.is_empty() && self.items.is_empty() && self.trivially_succeeded.is_empty()
    }
}

#[derive(Default)]
pub struct PushIoResult {
    succeeded_entries: Vec<i64>,
    failed_entries: Vec<(i64, RaindropHttpError)>,
    /// Entries whose collection dependency is not yet upstream-resolved — they stay in
    /// the outbox untouched (no attempt penalty) and ride the next cycle.
    deferred_entries: Vec<i64>,
    collection_id_map: Vec<(String, i64)>,
    /// `(local item id, response bookmark)` for every successful item push — the
    /// response carries server-assigned highlight ids that must flow back into
    /// `markers.raindrop_highlight_id`, or the next push duplicates every highlight
    /// upstream (merge-by-id contract). `None` for trash/purge/no-op outcomes.
    item_responses: Vec<(String, Option<RaindropBookmark>)>,
    pushed_items: Vec<String>,
}

fn dominant_op(ops: &[OutboxOp]) -> OutboxOp {
    // purge dominates everything; trash dominates restore+upsert; restore dominates upsert
    if ops.contains(&OutboxOp::Purge) {
        OutboxOp::Purge
    } else if ops.contains(&OutboxOp::Trash) {
        OutboxOp::Trash
    } else if ops.contains(&OutboxOp::Restore) {
        OutboxOp::Restore
    } else {
        OutboxOp::Upsert
    }
}

fn read_base_note(ws: &LibraryWorkspace, item_id: &str) -> String {
    ws.state()
        .get_item_sync_linkage(item_id)
        .ok()
        .flatten()
        .and_then(|(_, base)| base)
        .and_then(|j| serde_json::from_str::<SyncBaseSnapshot>(&j).ok())
        .map(|b| b.note)
        .unwrap_or_default()
}

fn conflict_witnesses(
    base: &SyncBaseSnapshot,
    local: &SyncBaseSnapshot,
    remote: &SyncBaseSnapshot,
    field: SyncField,
) -> (String, String) {
    let _ = base;
    match field {
        SyncField::Title => (local.title.clone(), remote.title.clone()),
        SyncField::Url => (local.url.clone(), remote.url.clone()),
        SyncField::Collection => (
            format!("{}", local.collection_raindrop_id),
            format!("{}", remote.collection_raindrop_id),
        ),
        SyncField::Tags => (local.tags.join(", "), remote.tags.join(", ")),
        SyncField::Fav => (format!("{}", local.fav), format!("{}", remote.fav)),
        SyncField::Note => (
            truncate_witness(&local.note),
            truncate_witness(&remote.note),
        ),
        SyncField::Trashed => (format!("{}", local.trashed), format!("{}", remote.trashed)),
        SyncField::Highlights => (
            format!("{} 件のマーカー", local.highlights.len()),
            format!("{} 件のハイライト", remote.highlights.len()),
        ),
    }
}

fn truncate_witness(value: &str) -> String {
    const MAX: usize = 500;
    if value.chars().count() > MAX {
        let truncated: String = value.chars().take(MAX).collect();
        format!("{truncated}…")
    } else {
        value.to_string()
    }
}

fn url_host(url: &str) -> String {
    let without_scheme = url.split("://").nth(1).unwrap_or(url);
    without_scheme
        .split('/')
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .to_string()
}

fn marker_color_from_str(s: &str) -> crate::model::MarkerColor {
    match s {
        "yellow" => crate::model::MarkerColor::Yellow,
        "orange" => crate::model::MarkerColor::Orange,
        "red" => crate::model::MarkerColor::Red,
        "pink" => crate::model::MarkerColor::Pink,
        "purple" => crate::model::MarkerColor::Purple,
        "indigo" => crate::model::MarkerColor::Indigo,
        "cyan" => crate::model::MarkerColor::Cyan,
        "teal" => crate::model::MarkerColor::Teal,
        "green" => crate::model::MarkerColor::Green,
        "brown" => crate::model::MarkerColor::Brown,
        "gray" => crate::model::MarkerColor::Gray,
        _ => crate::model::MarkerColor::Blue,
    }
}

use rusqlite::OptionalExtension;

// ---------------------------------------------------------------------------
// convenience driver — integration tests run phases back-to-back with one workspace
// ---------------------------------------------------------------------------

/// Runs one complete sync cycle. The shell performs the identical sequence but releases
/// the workspace mutex around every `*_io` step — see `run_raindrop_sync` in
/// `src-tauri/src/commands.rs`.
pub fn run_full_cycle(
    ws: &mut LibraryWorkspace,
    client: &RaindropClient,
    token: &SecretToken,
    now_iso: &str,
    options: SyncRunOptions,
) -> CoreResult<SyncRunOutcome> {
    let mut cycle = SyncCycle::new(client, token, now_iso, options);

    // pull
    let cursor = ws.state().get_sync_cursor()?;
    let pulled = match cycle.fetch_remote(cursor.as_deref()) {
        Ok(p) => Some(p),
        Err(RaindropHttpError::Auth { message, .. }) => {
            cycle.fatal = Some(format!("authentication failed: {message}"));
            None
        }
        Err(err) => {
            // retryable or contract-level pull failure: the remote state is UNKNOWN, so
            // pushing blind could overwrite undetected remote divergence — the push and
            // reconcile phases are skipped wholesale and the outbox stays untouched.
            // This is transient partiality, not a fatal error (spec: error = auth/fatal).
            cycle.had_partial = true;
            let _ = err;
            None
        }
    };
    let mut new_cursor = None;
    if let Some(pulled) = &pulled {
        new_cursor = pulled.max_last_update.clone();
        cycle.apply_pull(ws, pulled)?;
    }

    // push — only on a completed pull (or a fatally-auth-failed one, where the entries
    // stay parked either way); see the pull-error branch above for the safety argument
    if pulled.is_some() {
        let plan = cycle.plan_push(ws)?;
        if !plan.trivially_succeeded.is_empty() {
            for entry_id in &plan.trivially_succeeded {
                ws.state_mut().mark_outbox_succeeded(*entry_id)?;
            }
        }
        if !plan.collections.is_empty() || !plan.items.is_empty() {
            let io = cycle.execute_push_io(&plan);
            cycle.apply_push_outcomes(ws, &plan, &io)?;
        }
    }

    // reconcile — only when the pull itself succeeded; a partial universe must never
    // manufacture phantom deletions
    let mut reconciled = false;
    let reconcile_due = cycle.options.full_reconcile
        || ws
            .state()
            .get_last_reconcile_at()?
            .map(|last| {
                sync_store::iso8601_add_secs(&last, RECONCILE_INTERVAL_SECS)
                    .map(|deadline| now_iso >= deadline.as_str())
                    .unwrap_or(true)
            })
            .unwrap_or(true);
    if pulled.is_some() && reconcile_due && cycle.fatal.is_none() {
        match cycle.reconcile_io() {
            Ok(alive) => {
                cycle.apply_reconcile(ws, &alive)?;
                reconciled = true;
            }
            Err(RaindropHttpError::Auth { .. }) => {
                cycle.fatal = Some("authentication failed during reconcile".into());
            }
            Err(_) => {
                // reconcile aborts cleanly — nothing was registered
                cycle.had_partial = true;
            }
        }
    }

    // cursor advance — only when the pull completed wholesale
    if pulled.is_some()
        && let Some(cursor) = new_cursor
    {
        ws.state_mut().set_sync_cursor(&cursor)?;
    }

    cycle.finalize(ws, reconciled)
}

// ---------------------------------------------------------------------------
// phase-separated driver for the desktop shell — the workspace mutex is never held
// across network IO. This is THE orchestration implementation; `run_full_cycle` is
// the same sequence for tests that already hold exclusive workspace access.
// ---------------------------------------------------------------------------

/// Runs a complete cycle against a shared workspace, acquiring the mutex only for the
/// state phases (pull-apply, push-plan, push-apply, reconcile-apply, finalize) and
/// releasing it for every network phase (pull-fetch, push-io, reconcile-io). While the
/// sync performs HTTP round-trips — potentially seconds — the UI can search, browse,
/// and mutate without blocking; those mutations simply join the next cycle's outbox.
pub fn run_full_cycle_locked(
    ws: &std::sync::Arc<std::sync::Mutex<LibraryWorkspace>>,
    client: &RaindropClient,
    token: &SecretToken,
    now_iso: &str,
    options: SyncRunOptions,
) -> CoreResult<SyncRunOutcome> {
    fn lock_ws(
        ws: &std::sync::Arc<std::sync::Mutex<LibraryWorkspace>>,
    ) -> CoreResult<std::sync::MutexGuard<'_, LibraryWorkspace>> {
        ws.lock()
            .map_err(|_| CoreError::InvalidInput("workspace lock poisoned".into()))
    }

    let mut cycle = SyncCycle::new(client, token, now_iso, options);

    // ——— pull ———
    let cursor = lock_ws(ws)?.state().get_sync_cursor()?;
    let pulled = match cycle.fetch_remote(cursor.as_deref()) {
        Ok(p) => Some(p),
        Err(RaindropHttpError::Auth { message, .. }) => {
            cycle.fatal = Some(format!("authentication failed: {message}"));
            None
        }
        Err(_) => {
            cycle.had_partial = true;
            None
        }
    };
    let mut new_cursor = None;
    if let Some(pulled) = &pulled {
        new_cursor = pulled.max_last_update.clone();
        let mut guard = lock_ws(ws)?;
        cycle.apply_pull(&mut guard, pulled)?;
        drop(guard);
    }

    // ——— push ———
    if pulled.is_some() {
        let plan = {
            let mut guard = lock_ws(ws)?;
            cycle.plan_push(&mut guard)?
        };
        if !plan.trivially_succeeded.is_empty() {
            let mut guard = lock_ws(ws)?;
            for entry_id in &plan.trivially_succeeded {
                guard.state_mut().mark_outbox_succeeded(*entry_id)?;
            }
        }
        if !plan.collections.is_empty() || !plan.items.is_empty() {
            let io = cycle.execute_push_io(&plan); // network — no lock held
            let mut guard = lock_ws(ws)?;
            cycle.apply_push_outcomes(&mut guard, &plan, &io)?;
            drop(guard);
        }
    }

    // ——— reconcile ———
    let mut reconciled = false;
    let reconcile_due = {
        let guard = lock_ws(ws)?;
        cycle.options.full_reconcile
            || guard
                .state()
                .get_last_reconcile_at()?
                .map(|last| {
                    crate::sync_store::iso8601_add_secs(&last, RECONCILE_INTERVAL_SECS)
                        .map(|deadline| now_iso >= deadline.as_str())
                        .unwrap_or(true)
                })
                .unwrap_or(true)
    };
    if pulled.is_some() && reconcile_due && cycle.fatal.is_none() {
        match cycle.reconcile_io() {
            // network — no lock held
            Ok(alive) => {
                let mut guard = lock_ws(ws)?;
                cycle.apply_reconcile(&mut guard, &alive)?;
                drop(guard);
                reconciled = true;
            }
            Err(RaindropHttpError::Auth { .. }) => {
                cycle.fatal = Some("authentication failed during reconcile".into());
            }
            Err(_) => {
                cycle.had_partial = true;
            }
        }
    }

    if pulled.is_some()
        && let Some(cursor) = new_cursor
    {
        lock_ws(ws)?.state_mut().set_sync_cursor(&cursor)?;
    }

    let mut guard = lock_ws(ws)?;
    cycle.finalize(&mut guard, reconciled)
}
