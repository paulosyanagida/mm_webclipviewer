use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};

use crate::catalog::{
    CatalogFileFingerprint, hash_catalog_jsonl, read_catalog_jsonl,
    read_catalog_jsonl_with_fingerprint, sha256_hex, write_catalog_jsonl_atomic,
};
use crate::companion::{
    format_note_for_disk, parse_quotation_markdown, serialize_quotation_markdown,
    strip_note_disk_header, write_bytes_atomic, write_text_atomic,
};
use crate::index::{SearchIndex, normalize_search_text};
use crate::model::{
    AppSettings, BackupResult, BundleChild, CatalogBundleChild, CatalogRecord, ClipFormat,
    ClipItem, CollectionNode, ConflictResolution, ConflictResolutionResult, DuplicatePolicy,
    ExternalNoteChange, IndexDocument, IndexRebuildPhase, IndexRebuildStatus, IngestClipInput,
    IngestClipResult, ItemLinkRef, ItemLinksData, ListEntry, ListPage, ListQuery, Marker,
    MarkerColor, NavCounts, QueryCompleteness,
};
use crate::patch::{
    PatchApplyReport, PatchConflict, WebclipPatch, WebclipPatchOutOfScope, hash_text_deterministic,
};
use crate::query::{
    ParsedSearchQuery, compute_match_reason_and_snippet_lazy, days_to_iso_date,
    parse_iso_date_days, parse_search_query,
};
use crate::rebuild::{IndexRebuildHandle, index_needs_rebuild, rebuild_index_sync};
use crate::state::{StateStore, StructuredListFilter, normalize_canonical_url};
use crate::workspace_state::{
    WORKSPACE_STATE_FILE_NAME, WorkspaceStateRead, fingerprint_of_text, read_workspace_state_file,
    serialize_workspace_state,
};
use crate::{CoreError, CoreResult};

/// Baseline for one item's note content as of workspace-session start (Slice 1C).
/// `Known` carries the deterministic hash of the session-start content — either read from
/// the untouched file at first mutation or approximated by the persisted app-written hash
/// when a mid-session external edit obscured the file first. `Unknown` means no trustworthy
/// baseline exists; exports must stay conflict-safe instead of fabricating one.
#[derive(Debug, Clone, PartialEq, Eq)]
enum NoteBaseline {
    Known(String),
    Unknown,
}

#[derive(Debug, Clone)]
struct PatchBaselineItem {
    fav: bool,
    unread: bool,
    collection: String,
    tags: Vec<String>,
    trashed_at: Option<String>,
    /// `None` = never captured because the item's markers were not mutated through this
    /// session (SQLite marker state cannot change outside workspace methods). Captured
    /// lazily once, right before the first in-session marker mutation.
    markers: Option<Vec<Marker>>,
    /// `None` = never captured because the item's note was not mutated through this
    /// session. Captured lazily once, right before the first in-session note write.
    note: Option<NoteBaseline>,
    /// Whether the item had a note at session start. Copied from the bulk-loaded row at
    /// open (zero extra SQL) so external-change detection never depends on the live DB
    /// flag, which `check_external_note_change` rewrites mid-session.
    has_note: bool,
}

#[derive(Debug, Clone)]
struct WorkspacePatchBaseline {
    exported_at: String,
    items: HashMap<String, PatchBaselineItem>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CompanionAnnotationKind {
    Note,
    Quotation,
}

impl CompanionAnnotationKind {
    fn file_name(self, file_stem: &str) -> String {
        match self {
            Self::Note => format!("{file_stem}_note.md"),
            Self::Quotation => format!("{file_stem}_quotation.md"),
        }
    }

    /// Candidate legacy locations for link-only annotations. Quotation files are read from both
    /// the schema-intended `quotes/<id>/` location and the legacy `notes/<id>/` location so that
    /// already-written user data is never orphaned during promotion.
    fn legacy_rel_paths(self, item_id: &str, file_stem: &str) -> Vec<String> {
        let file_name = self.file_name(file_stem);
        match self {
            Self::Note => vec![format!("notes/{item_id}/{file_name}")],
            Self::Quotation => vec![
                format!("quotes/{item_id}/{file_name}"),
                format!("notes/{item_id}/{file_name}"),
            ],
        }
    }

    fn legacy_dirs(self, item_id: &str) -> Vec<String> {
        match self {
            Self::Note => vec![format!("notes/{item_id}")],
            Self::Quotation => vec![format!("quotes/{item_id}"), format!("notes/{item_id}")],
        }
    }

    fn file_suffix(self) -> &'static str {
        match self {
            Self::Note => "_note.md",
            Self::Quotation => "_quotation.md",
        }
    }

    fn conflict_prefix(self, file_stem: &str) -> String {
        match self {
            Self::Note => format!("{file_stem}_note.conflict-promotion-"),
            Self::Quotation => format!("{file_stem}_quotation.conflict-promotion-"),
        }
    }
}

/// TD-12 preservation/retirement parameters for one quotation file (clippy
/// argument-count grouping, mirroring `LegacyAnnotationRetireRequest`).
struct QuotationRetireRequest<'a, 'b> {
    item_id: &'a str,
    path: &'a Path,
    canonical_dir: &'a Path,
    file_stem: &'a str,
    title: &'a str,
    before_markers: &'b [Marker],
    now_iso: &'a str,
}

#[derive(Debug, Clone)]
struct LegacyAnnotationFile {
    rel_path: String,
    abs_path: PathBuf,
    bytes: Vec<u8>,
}

struct LegacyAnnotationRetireRequest<'a> {
    item_id: &'a str,
    file: &'a LegacyAnnotationFile,
    target_path: &'a Path,
    kind: CompanionAnnotationKind,
    file_stem: &'a str,
    now_iso: &'a str,
    stop_after_rename: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct LinkOnlyPromotionJournal {
    schema: u32,
    item_id: String,
    target_path: String,
    file_stem: String,
    note_target: String,
    quotation_target: String,
    legacy_note_paths: Vec<String>,
    legacy_quotation_paths: Vec<String>,
    status: String,
    created_at: String,
    updated_at: String,
}

/// Writes into a freshly created file at `dest`, removing the partial file when the
/// write fails partway (Slice 2A final review: a failed backup copy must not leak a
/// corrupt backup that a later rollback could restore over the good original).
/// Minimum interval between full `workspace-state.json` rewrites within one Desktop
/// session (Slice 3.2C). Interactive first-writes are immediate; bulk bursts coalesce.
const MIRROR_WRITE_THROTTLE_MS: u128 = 2_000;

fn write_into_new_file(
    dest: &Path,
    write: impl FnOnce(&mut fs::File) -> std::io::Result<()>,
) -> CoreResult<()> {
    // Exclusive creation is atomic: when it fails (already exists, permission,
    // missing parent) either the file is not ours or nothing was created, so the
    // error propagates without any cleanup — removing `dest` here could delete a
    // pre-existing file we never created.
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dest)?;
    // From here on the file at `dest` is ours: when the write fails partway the
    // partial file must not survive — left behind it would waste the disk space the
    // original failure (ENOSPC class) was about, and a later rollback could restore
    // its truncated bytes over the good original.
    let result = write(&mut file);
    if result.is_err() {
        let _ = fs::remove_file(dest);
    }
    result?;
    Ok(())
}

/// Copies `source` into a new exclusive file at `dest` (hard-link fallback for
/// filesystems without hard link support).
fn copy_into_new_file(source: &Path, dest: &Path) -> CoreResult<()> {
    write_into_new_file(dest, |writer| {
        let mut reader = fs::File::open(source)?;
        std::io::copy(&mut reader, writer)?;
        Ok(())
    })
}

/// Unified read-only/projection workspace facade over `<root>/{catalog.jsonl, state.db, index.db, clips/**}`.
/// Designed to sit directly behind thin Tauri IPC commands (`src-tauri/src/commands.rs`).
/// Backs up every original payload an update is about to overwrite (`article.md`,
/// `original.html`, staged binary targets), restoring the previous state if the ingest
/// fails before the catalog commit completes (Slice 2A fault injection: a failed update
/// must never leave stale catalog meta paired with half-published new originals). The
/// backup is a hard link (or a copy where hard links are unsupported) inside the same
/// directory, so the replace-by-rename publish never mutates the saved inode. Targets
/// that did not exist before the update are recorded too — rolling back means removing
/// the newly written file — so first-time payload writes roll back cleanly as well.
#[derive(Default)]
struct OriginalBackupGuard {
    /// `(backup path when the target pre-existed, original target path)` pairs in
    /// workspace-absolute form.
    entries: Vec<(Option<PathBuf>, PathBuf)>,
    committed: bool,
}

impl OriginalBackupGuard {
    /// Records the pre-overwrite state of `target`. Idempotent per target: a second
    /// call must never capture already-mutated bytes.
    fn backup(&mut self, target: &Path) -> CoreResult<()> {
        if self.entries.iter().any(|(_, existing)| existing == target) {
            return Ok(());
        }
        if fs::symlink_metadata(target).is_err() {
            // Fresh target: rollback deletes whatever the failed attempt published.
            self.entries.push((None, target.to_path_buf()));
            return Ok(());
        }
        let parent = target.parent().unwrap_or_else(|| Path::new("."));
        let file_name = target
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| "original".into());
        // Transaction-unique backup name (Slice 2A final review): the pid + sequence
        // pair cannot collide within or across live processes, so the backup never
        // needs to — and therefore never may — delete a pre-existing file that merely
        // shares the prefix. Both the hard link and the copy fallback create the
        // backup exclusively, surfacing an error instead of clobbering on collision.
        let seq = INGEST_ASSET_SEQ.fetch_add(1, Ordering::Relaxed);
        let backup_path = parent.join(format!(
            ".ingest-backup-{file_name}-{}-{seq}",
            std::process::id()
        ));
        match fs::hard_link(target, &backup_path) {
            Ok(()) => {}
            Err(_) => {
                copy_into_new_file(target, &backup_path)?;
            }
        }
        self.entries.push((Some(backup_path), target.to_path_buf()));
        Ok(())
    }

    /// Marks the catalog commit as completed: dropping now removes the backups instead of
    /// restoring them.
    fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for OriginalBackupGuard {
    fn drop(&mut self) {
        for (backup, target) in std::mem::take(&mut self.entries) {
            if self.committed {
                if let Some(backup) = backup {
                    let _ = fs::remove_file(backup);
                }
            } else {
                match backup {
                    // Best-effort restore: the rename atomically replaces the
                    // half-published new payload with the previous original bytes.
                    Some(backup) => {
                        let _ = fs::rename(&backup, &target);
                    }
                    // The target did not exist before the failed attempt: rollback
                    // removes the newly published file entirely.
                    None => {
                        let _ = fs::remove_file(&target);
                    }
                }
            }
        }
    }
}

pub struct LibraryWorkspace {
    root: PathBuf,
    state: StateStore,
    index: SearchIndex,
    patch_baseline: WorkspacePatchBaseline,
    staged_ingest_assets: HashMap<String, StagedIngestAsset>,
    ingest_staging_ttl_seconds: u64,
    content_item_ids_since_baseline: HashSet<String>,
    structure_changes_since_baseline: usize,
    note_file_reads: std::cell::Cell<u64>,
    body_file_reads: std::cell::Cell<u64>,
    session_opened_at: SystemTime,
    index_rebuild: IndexRebuildHandle,
    mirror_dirty: bool,
    last_mirror_write: Option<SystemTime>,
}

/// Directory inside the workspace root where ingest assets are spooled to disk instead of
/// being retained in memory (Slice 1B, REQ-INGEST-03). Tokens are memory-only; the directory
/// is wiped on workspace open because no live token can reference leftovers after a restart.
const INGEST_STAGING_DIR: &str = ".ingest-staging";
/// Maximum number of concurrently staged assets (Slice 1B staging cap).
const INGEST_STAGING_MAX_COUNT: usize = 4;
/// Total staged bytes cap expressed as a multiple of the configured single-import limit.
const INGEST_STAGING_TOTAL_MULTIPLIER: u64 = 2;
/// Default time-to-live for staged assets; expired entries are swept lazily (Slice 1B).
const DEFAULT_INGEST_STAGING_TTL_SECONDS: u64 = 3600;
/// FNV-1a offset basis / prime for streaming staged-asset integrity verification.
const FNV1A_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
const FNV1A_PRIME: u64 = 0x0000_0100_0000_01b3;

/// Metadata for one disk-spooled staged ingest asset. The bytes live only in the spool
/// file, never in process memory (Slice 1B).
#[derive(Debug, Clone)]
struct StagedIngestAsset {
    rel_path: String,
    declared_size: u64,
    received: u64,
    created: SystemTime,
    hash: u64,
}

fn fnv1a_update(mut hash: u64, bytes: &[u8]) -> u64 {
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(FNV1A_PRIME);
    }
    hash
}

static INGEST_ASSET_SEQ: AtomicU64 = AtomicU64::new(0);
static ANNOTATION_ARCHIVE_SEQ: AtomicU64 = AtomicU64::new(0);

fn hex_encode_utf8(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(input.len() * 2);
    for byte in input.as_bytes() {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

/// Converts a filesystem mtime to nanoseconds since the Unix epoch for the exact
/// `(size, mtime_ns)` comparison against the persisted note file-state triple (Slice 1C).
fn mtime_ns(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| i64::try_from(d.as_nanos()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

fn patch_rescue_marker_prefix(item_id: &str, base_id: &str, created: &str) -> String {
    format!(
        "patch-rescue-{}-{}-{}-",
        hex_encode_utf8(item_id),
        hex_encode_utf8(base_id),
        hex_encode_utf8(created)
    )
}

fn patch_rescue_marker_id(item_id: &str, base_id: &str, created: &str, attempt: usize) -> String {
    format!(
        "{}{attempt}",
        patch_rescue_marker_prefix(item_id, base_id, created)
    )
}

fn patch_rescue_marker_attempt(candidate: &str, prefix: &str) -> Option<usize> {
    let suffix = candidate.strip_prefix(prefix)?;
    if suffix.is_empty() || !suffix.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let attempt = suffix.parse::<usize>().ok()?;
    (attempt.to_string() == suffix).then_some(attempt)
}

/// Computes the post-reorder child ordering purely in memory, replicating the exact
/// semantics of `StateStore::reorder_bundle_children` + `get_bundle_children`:
/// children named in `child_ids` receive `(idx + 1) * 10` as their new sort key
/// (later duplicates win), unlisted children keep their prior `sort_order`, and the
/// final ordering is `(sort_order ASC, id ASC)`.
fn plan_reordered_bundle_children(
    before: &[BundleChild],
    child_ids: &[String],
) -> Vec<BundleChild> {
    let positions: HashMap<&str, usize> = child_ids
        .iter()
        .enumerate()
        .map(|(idx, id)| (id.as_str(), idx))
        .collect();
    let mut keyed: Vec<(i64, BundleChild)> = before
        .iter()
        .map(|child| {
            let order = match positions.get(child.id.as_str()) {
                Some(idx) => i64::try_from((idx + 1) * 10).unwrap_or(10),
                None => child.sort_order,
            };
            (order, child.clone())
        })
        .collect();
    keyed.sort_by(|(order_a, child_a), (order_b, child_b)| {
        order_a
            .cmp(order_b)
            .then_with(|| child_a.id.cmp(&child_b.id))
    });
    keyed.into_iter().map(|(_, child)| child).collect()
}

impl Drop for LibraryWorkspace {
    /// End-of-session mirror flush: throttled mid-session writes coalesce, but cross-runtime
    /// alternation requires the FINAL state on disk before a Workspace mode connect can
    /// occur. Best-effort — a failed flush never panics during teardown, and the stale
    /// fingerprint simply makes the next open treat the mirror as externally unchanged.
    fn drop(&mut self) {
        let _ = self.flush_workspace_state_mirror();
    }
}

impl LibraryWorkspace {
    /// Opens an existing or fresh workspace at `root`, runs forward SQLite migrations,
    /// projects `catalog.jsonl` into `state.db` if present, and synchronously rebuilds
    /// `index.db` when missing or interrupted.
    pub fn open(root: &Path) -> CoreResult<Self> {
        Self::open_internal(root, false)
    }

    /// Opens a workspace without blocking startup on `index.db` rebuild (Slice 2D / TD-10).
    /// When `index.db` is missing, empty on a non-empty workspace, or interrupted mid-rebuild,
    /// `index_rebuild_status().phase` is initialized to `IndexRebuildPhase::Queued` so an
    /// `IndexRebuildCoordinator` can immediately launch the non-blocking Two-Phase worker.
    pub fn open_deferred_index_rebuild(root: &Path) -> CoreResult<Self> {
        Self::open_internal(root, true)
    }

    fn open_internal(root: &Path, defer_index_rebuild: bool) -> CoreResult<Self> {
        fs::create_dir_all(root)?;
        let mut state = StateStore::open_file(&root.join("state.db"))?;
        let index = SearchIndex::open_file(&root.join("index.db"))?;

        // Genuine pre-existence signal for the reconciliation gates below: whether `state.db`
        // knew ANY item before this open's import phase. A first-time projection of a fresh
        // database makes every catalog row look externally "added" — reindexing there is
        // rebuild-owned, not diff-owned. This is independent of whether the catalog
        // projection itself runs (fingerprint-gated), unlike the preimage maps.
        let preexisting_items: i64 = state
            .catalog_projection_counts()
            .map(|(count, _)| i64::try_from(count).unwrap_or(0))
            .unwrap_or(0);
        let workspace_preexisted = preexisting_items > 0;

        let catalog_path = root.join("catalog.jsonl");
        let mut catalog_projected = false;
        let mut catalog_preimage = std::collections::HashMap::new();
        if catalog_path.exists() {
            let disk_fp = hash_catalog_jsonl(&catalog_path)?;
            let needs_projection = match state.get_catalog_projection_state()? {
                Some(stored) => {
                    let (item_count, child_count) = state.catalog_projection_counts()?;
                    stored.sha256 != disk_fp.sha256
                        || stored.bytes != disk_fp.bytes
                        || stored.item_count != item_count
                        || stored.child_count != child_count
                }
                None => true,
            };
            if needs_projection {
                catalog_preimage = state.catalog_index_preimage()?;
                let (records, parsed_fp) = read_catalog_jsonl_with_fingerprint(&catalog_path)?;
                // Full-catalog projection with ghost reconciliation (Slice 3.2C): rows the
                // Workspace mode removed via purgeItems/createBundle must not linger.
                state.project_full_catalog_with_fingerprint(&records, &parsed_fp)?;
                catalog_projected = true;
            }
        }

        // Slice 3.2C — `workspace-state.json` mirror synchronization (ADR-16). The mirror is
        // the cross-runtime mutable-state contract: when its on-disk bytes differ from the
        // fingerprint recorded at the last sync, a Workspace mode session wrote state,
        // structure, or companion changes that must flow into `state.db` BEFORE any query.
        let workspace_state_path = root.join(WORKSPACE_STATE_FILE_NAME);
        let mirror_read = read_workspace_state_file(&workspace_state_path, |p| {
            // Symlink defense: the mirror must be a real in-workspace file. At this point
            // `self` does not exist yet, so the check is the free-function equivalent.
            is_regular_file_no_symlink(p) && !path_or_parent_is_symlink_within(root, p)
        })?;
        let mut mirror_changed = false;
        let mut mirror_preimage = std::collections::HashMap::new();
        match mirror_read {
            WorkspaceStateRead::Missing => {
                // Pre-3.2C Desktop folder (or a fresh workspace): never delete anything —
                // export the current state.db truth so the first Workspace mode connect
                // sees Desktop's collections/tags/flags immediately.
                let mirror = state.dump_workspace_state_mirror(&current_iso_timestamp())?;
                let text = serialize_workspace_state(&mirror)?;
                write_text_atomic(&workspace_state_path, &text)?;
                let fp = fingerprint_of_text(&text);
                state.set_workspace_state_sync_state(&fp)?;
            }
            WorkspaceStateRead::Corrupt => {
                // Fail-soft: never crash the open and never overwrite user bytes with a
                // regenerated mirror. `state.db` stays exactly as it was; a warning is all
                // the contract allows.
                eprintln!(
                    "webclip-core: workspace-state.json is corrupt or unsafe — skipping mirror synchronization"
                );
            }
            WorkspaceStateRead::Parsed(file, disk_fp) => {
                let stored = state.get_workspace_state_sync_state()?;
                let differs = match &stored {
                    Some(s) => s.sha256 != disk_fp.sha256 || s.bytes != disk_fp.bytes,
                    None => true,
                };
                if differs {
                    mirror_changed = true;
                    mirror_preimage = state.mirror_index_preimage()?;
                    state.apply_workspace_state_import(&file)?;
                    state.set_workspace_state_sync_state(&disk_fp)?;
                }
            }
        }

        let mut workspace = Self {
            root: root.to_path_buf(),
            state,
            index,
            patch_baseline: WorkspacePatchBaseline {
                exported_at: current_iso_timestamp(),
                items: HashMap::new(),
            },
            staged_ingest_assets: HashMap::new(),
            ingest_staging_ttl_seconds: DEFAULT_INGEST_STAGING_TTL_SECONDS,
            content_item_ids_since_baseline: HashSet::new(),
            structure_changes_since_baseline: 0,
            note_file_reads: std::cell::Cell::new(0),
            body_file_reads: std::cell::Cell::new(0),
            session_opened_at: SystemTime::now(),
            index_rebuild: IndexRebuildHandle::new(IndexRebuildStatus::idle(0, 0)),
            mirror_dirty: false,
            last_mirror_write: None,
        };
        // Evaluate rebuild need BEFORE link-only migration recovery so a single recovered item
        // syncing into an otherwise empty index.db never masks a missing index. Also include
        // trashed rows (Slice 2B / Devin review 5055882746) and persisted mid-rebuild markers.
        let total_items = workspace.state.total_item_count()?;
        let (persisted_state, persisted_degraded) = workspace.index.rebuild_persisted_state()?;
        let doc_count = workspace.index.document_count()?;
        let rebuild_needed =
            index_needs_rebuild(total_items, doc_count, persisted_state.as_deref());
        workspace.clean_ingest_staging_dir()?;
        workspace.recover_link_only_annotation_migrations()?;
        // Slice 3.2C: external Workspace mode writes proved by either fingerprint must
        // flow companions into state.db/index.db before the first query. Unchanged warm
        // opens skip this entirely — not a single companion file is even statted.
        if catalog_projected || mirror_changed {
            // Inline reindexing inside the scan is meaningful only for a pre-existing
            // workspace whose mirror changed; first-time population is rebuild-owned.
            workspace.sync_companions_from_disk(mirror_changed && workspace_preexisted)?;
        }

        // Delta-driven index reconciliation (Slice 3.2C): external rewrites can substitute
        // items without moving the COUNT (purge+add), so the count-based rebuild check is
        // blind to identity changes. Diff the pre/post images instead — reindex exactly the
        // added/content-changed/tag-changed items and drop the removed ones. Cost is
        // proportional to the external delta; the unchanged warm path never reaches here.
        //
        // The diff is meaningful only when the workspace was ALREADY KNOWN (`state.db` held
        // items before this open): a first-time projection of a fresh `state.db` makes every
        // item look "added", and reindexing all of them here would be both a massive
        // open-time cost and logically wrong — the count/integrity-based rebuild machinery
        // owns index consistency for first-time population, exactly as it did pre-3.2C.
        if catalog_projected && workspace_preexisted {
            let post = workspace.state.catalog_index_preimage()?;
            let mut removed: Vec<String> = Vec::new();
            for (id, pre) in &catalog_preimage {
                match post.get(id) {
                    None => removed.push(id.clone()),
                    Some(post_values) if post_values != pre => {
                        let _ = workspace.sync_item_index_reconcile(id);
                    }
                    _ => {}
                }
            }
            for id in post.keys() {
                if !catalog_preimage.contains_key(id) {
                    let _ = workspace.sync_item_index_reconcile(id);
                }
            }
            for id in removed {
                let _ = workspace.delete_item_from_index_reconcile(&id);
            }
        }
        if mirror_changed && workspace_preexisted {
            let post = workspace.state.mirror_index_preimage()?;
            for (id, key) in &post {
                if mirror_preimage.get(id) != Some(key) {
                    let _ = workspace.sync_item_index_reconcile(id);
                }
            }
        }
        if rebuild_needed {
            if defer_index_rebuild {
                workspace.index_rebuild.set_status(IndexRebuildStatus {
                    phase: IndexRebuildPhase::Queued,
                    generation: 0,
                    total_items,
                    meta_indexed: 0,
                    body_indexed: 0,
                    degraded_items: 0,
                    error: None,
                    can_retry: true,
                });
            } else {
                workspace.rebuild_index()?;
            }
        } else {
            workspace
                .index_rebuild
                .set_status(IndexRebuildStatus::idle(total_items, persisted_degraded));
        }
        workspace.patch_baseline = workspace.capture_patch_baseline()?;
        workspace.session_opened_at = SystemTime::now();
        Ok(workspace)
    }

    /// Writes the ADR-16 `workspace-state.json` mirror after a successful mutation (Slice 3.2C,
    /// Rust → TS direction): the file is rewritten atomically through the symlink guard and the
    /// sync fingerprint is updated in the same breath, so a Workspace mode connect always sees
    /// Desktop's latest state — and a mirror byte change flips the TS-side TD-13 fingerprint,
    /// making concurrent Workspace mode writes fail-closed instead of clobbering.
    /// Failure surfaces as an error even though the originating mutation already committed:
    /// the mirror is a derivative and re-converges on the next successful mutation.
    pub(crate) fn persist_workspace_state_mirror(&mut self) -> CoreResult<()> {
        // Bulk-ingest protection (30k, REQ-NFR-01): a full mirror rewrite is O(library size),
        // so mutation bursts within the throttle window coalesce into one write — the final
        // state is always flushed on Drop, keeping cross-runtime alternation exact while
        // interactive single mutations (the first in a burst) still write immediately.
        self.mirror_dirty = true;
        let due = self.last_mirror_write.is_none_or(|t| {
            t.elapsed()
                .map(|e| e.as_millis() >= MIRROR_WRITE_THROTTLE_MS)
                .unwrap_or(true)
        });
        if due {
            self.flush_workspace_state_mirror()?;
        }
        Ok(())
    }

    /// Writes the dirty mirror unconditionally. Called by the throttle, by `Drop`, and by
    /// tests that need byte-exact mid-session verification.
    fn flush_workspace_state_mirror(&mut self) -> CoreResult<()> {
        if !self.mirror_dirty {
            return Ok(());
        }
        let path = self.root.join(WORKSPACE_STATE_FILE_NAME);
        self.ensure_no_symlinked_workspace_path(&path)?;
        // Pre-write conflict check: never clobber a mirror that is not byte-identical to what
        // this session last synchronized. Two destructive cases share one guard —
        //   (a) Workspace mode rewrote the mirror while Desktop held the folder open: writing
        //       now would destroy the external state with stale `state.db` content.
        //   (b) A corrupt mirror was fail-soft preserved at open (no stored fingerprint):
        //       writing now would erase the evidence bytes the user may still recover.
        // Only a genuinely absent file is safe to (re)create. `Drop` flushes through the same
        // path, so shutdown can never trample external or corrupt bytes either.
        match fs::symlink_metadata(&path) {
            Ok(_) => {
                let disk_fp = fs::read(&path).ok().map(|bytes| CatalogFileFingerprint {
                    bytes: bytes.len() as u64,
                    sha256: sha256_hex(&bytes),
                });
                let stored = self.state.get_workspace_state_sync_state()?;
                let in_sync = match (&stored, &disk_fp) {
                    (Some(s), Some(d)) => s.sha256 == d.sha256 && s.bytes == d.bytes,
                    _ => false,
                };
                if !in_sync {
                    return Err(CoreError::InvalidInput(
                        "workspace-state.json changed externally (or is unsynchronized/corrupt) — refusing to overwrite it with stale state; reopen the workspace to resynchronize"
                            .into(),
                    ));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(CoreError::Io(e)),
        }
        let mirror = self
            .state
            .dump_workspace_state_mirror(&current_iso_timestamp())?;
        let text = serialize_workspace_state(&mirror)?;
        write_text_atomic(&path, &text)?;
        let fp = fingerprint_of_text(&text);
        self.state.set_workspace_state_sync_state(&fp)?;
        self.mirror_dirty = false;
        self.last_mirror_write = Some(SystemTime::now());
        Ok(())
    }

    /// Slice 3.2C open-time companion reconciliation. Workspace mode writes `_note.md` /
    /// `_quotation.md` directly without touching `state.db`, so when the catalog or the
    /// state mirror proved externally changed, every item's on-disk companions are the
    /// authoritative content and `state.db`/`index.db` must be brought back in line:
    /// markers are re-parsed and replaced, `has_note`/`note_hash`/file-state triples are
    /// rebuilt, and changed items are re-indexed. Items carrying child-scoped (bundle
    /// page) markers are skipped rather than risk clobbering child annotations.
    /// Runs ONLY behind the fingerprint-changed guard — unchanged warm opens never pay
    /// a single file stat here (O(1) warm start, REQ-NFR-01).
    /// Reconciles note/marker projections with companion files on disk. `reindex_items`
    /// controls whether changed items are re-indexed inline: it must be true only when the
    /// mirror fingerprint proved external writes (the Workspace-mode companion-edit case).
    /// A catalog-projection-only open must NOT reindex — nothing external touched the
    /// companions, the existing index documents already reflect them, and re-reading every
    /// body file would both waste the warm path and clobber consistent pre-built documents
    /// before session-time metadata is reattached.
    fn sync_companions_from_disk(&mut self, reindex_items: bool) -> CoreResult<usize> {
        let rows = self.state.list_companion_sync_rows()?;
        let mut changed_items = 0usize;
        for (id, path, file_stem, link_only, has_note_db, _quote_count_db, stored_note_hash) in rows
        {
            let has_meta = stored_note_hash.is_some();
            let stem = if file_stem.is_empty() {
                id.clone()
            } else {
                file_stem
            };
            let is_link_only = path.is_empty() || link_only;
            let mut item_changed = false;

            // ---- quotation: canonical location first, pre-TD-12 compatibility second ----
            let quote_file = format!("{stem}_quotation.md");
            let canonical_rel = if is_link_only {
                format!("quotes/{id}/{quote_file}")
            } else {
                format!("{}{quote_file}", path)
            };
            // The pre-TD-12 `notes/<id>/` fallback belongs to link-only items ONLY — a
            // normal/promoted clip never touches `notes/<id>/` again (PR #14 contract).
            let legacy_rel = format!("notes/{id}/{quote_file}");
            let candidates: Vec<&String> = if is_link_only {
                vec![&canonical_rel, &legacy_rel]
            } else {
                vec![&canonical_rel]
            };
            let mut disk_quote: Option<String> = None;
            // Read failure is NOT absence: a present-but-unreadable quotation file (symlink,
            // non-regular, I/O error, invalid UTF-8) must never be treated as an empty file —
            // adopting `[]` here would wipe every existing marker out of `state.db`. This is
            // the exact symmetrical guard to the note path's `note_read_failed` below.
            let mut quote_read_failed = false;
            for rel in candidates {
                let abs = self.safe_join(rel)?;
                match fs::symlink_metadata(&abs) {
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(_) => {
                        quote_read_failed = true;
                        break;
                    }
                    Ok(_) => {
                        if !self.is_safe_workspace_regular_file(&abs) {
                            quote_read_failed = true;
                            break;
                        }
                        match fs::read(&abs) {
                            Ok(bytes) => match String::from_utf8(bytes) {
                                Ok(text) => {
                                    disk_quote = Some(text);
                                    break;
                                }
                                Err(_) => {
                                    quote_read_failed = true;
                                    break;
                                }
                            },
                            Err(_) => {
                                quote_read_failed = true;
                                break;
                            }
                        }
                    }
                }
            }

            // Child-scoped (bundle page) markers are out of scope for file-driven sync.
            let state_markers = self.state.get_markers(&id)?;
            let has_child_markers = state_markers.iter().any(|m| m.child_id.is_some());
            if !has_child_markers && !quote_read_failed {
                let mut disk_markers: Vec<Marker> = match &disk_quote {
                    Some(text) => parse_quotation_markdown(&id, text),
                    None => Vec::new(),
                };
                // File-carried ids can collide with markers owned by other items (the rescue
                // machinery has long established this) — adopt through the SAME deterministic
                // uniquify pass so cross-open comparisons stay stable instead of churning.
                self.uniquify_adopted_marker_ids(&id, &mut disk_markers)?;
                let normalize =
                    |markers: &[Marker]| -> Vec<(String, String, String, String, String, String)> {
                        let mut v: Vec<_> = markers
                            .iter()
                            .map(|m| {
                                (
                                    m.id.clone(),
                                    format!("{:?}", m.color),
                                    m.order.to_string(),
                                    m.quote.clone(),
                                    m.note.clone().unwrap_or_default(),
                                    m.anchor.clone(),
                                )
                            })
                            .collect();
                        v.sort();
                        v
                    };
                if normalize(&disk_markers) != normalize(&state_markers) {
                    // The file is the authority — adopt it wholesale, preserving the
                    // parsed ids so cross-references never churn.
                    self.state.replace_markers(&id, &disk_markers)?;
                    item_changed = true;
                }
            }

            // ---- note: existence + non-empty content drives has_note/hash/meta ----
            let note_file = format!("{stem}_note.md");
            let note_rel = if is_link_only {
                format!("notes/{id}/{note_file}")
            } else {
                format!("{path}{note_file}")
            };
            let note_abs = self.safe_join(&note_rel)?;
            let mut note_text = String::new();
            let mut note_size: Option<u64> = None;
            let mut note_mtime_ns: Option<i64> = None;
            let mut note_read_failed = false;
            if self.is_safe_workspace_regular_file(&note_abs) {
                if let Ok(meta) = fs::metadata(&note_abs) {
                    note_size = Some(meta.len());
                    note_mtime_ns = Some(mtime_ns(&meta));
                }
                if let Ok(bytes) = fs::read(&note_abs) {
                    if let Ok(raw) = String::from_utf8(bytes) {
                        note_text = strip_note_disk_header(&raw);
                    }
                } else {
                    note_read_failed = true;
                }
            }
            // Unreadable-but-present note: never report has_note=false on degraded evidence —
            // existence + non-zero size is the only truthful signal available (matches the
            // rebuild path's tolerance for unreadable companions).
            let actual_has_note = if note_read_failed {
                note_size.unwrap_or(0) > 0
            } else {
                !note_text.trim().is_empty()
            };
            if actual_has_note != (has_note_db != 0) {
                self.state.set_item_has_note(&id, actual_has_note)?;
                item_changed = true;
            }
            // Content-only edits must reindex too: replacing one non-empty note with another
            // leaves `has_note` true, so existence transitions alone can never drive the FTS
            // refresh — the stale note text would keep hitting search and the new text never
            // would. Managed notes carry a hash triple, so compare before overwriting it.
            // Unmanaged (externally written) notes have no baseline BY DESIGN — the absent
            // triple is the conflict-safe patch-export signal — so content replacement is
            // undetectable there and the note is conservatively treated as changed. The cost
            // is bounded: this scan only runs after an external catalog/mirror change.
            if has_meta {
                let note_hash = hash_text_deterministic(&note_text);
                if stored_note_hash.as_deref() != Some(note_hash.as_str()) {
                    item_changed = true;
                }
                self.state
                    .set_item_note_meta(&id, &note_hash, note_size, note_mtime_ns)?;
            } else if actual_has_note && has_note_db != 0 {
                item_changed = true;
            }

            if item_changed {
                changed_items += 1;
                if reindex_items {
                    // Fail-soft by design: one unreadable companion file must never make the
                    // workspace unopenable — the index rebuild/repair path stays authoritative
                    // for full-text recovery, exactly like the degraded-rebuild contract.
                    let _ = self.sync_item_index(&id);
                }
            }
        }
        Ok(changed_items)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn state(&self) -> &StateStore {
        &self.state
    }

    pub fn index_rebuild_handle(&self) -> IndexRebuildHandle {
        self.index_rebuild.clone()
    }

    pub fn index_rebuild_status(&self) -> IndexRebuildStatus {
        self.index_rebuild.status()
    }

    pub fn needs_index_rebuild(&self) -> CoreResult<bool> {
        let counts = self.state.get_nav_counts()?;
        let total_items = counts.all.saturating_add(counts.trash);
        let (persisted_state, _) = self.index.rebuild_persisted_state()?;
        let doc_count = self.index.document_count()?;
        Ok(index_needs_rebuild(
            total_items,
            doc_count,
            persisted_state.as_deref(),
        ))
    }

    pub(crate) fn set_item_has_note_if_present(
        &mut self,
        item_id: &str,
        has_note: bool,
    ) -> CoreResult<()> {
        if self.state.get_item_including_trashed(item_id)?.is_some() {
            self.state.set_item_has_note(item_id, has_note)?;
        }
        Ok(())
    }

    /// Reconciles a single item into `index.db` during background rebuild.
    /// Matches the batch rebuild degradation contract: single-file I/O read errors on
    /// `_note.md` or `article.md` degrade only this item (`Ok(true)`) without clobbering
    /// `has_note` or aborting the entire rebuild, while non-I/O errors still propagate.
    pub(crate) fn sync_item_index_reconcile(&mut self, item_id: &str) -> CoreResult<bool> {
        let Some(item) = self.state.get_item_including_trashed(item_id)? else {
            return Ok(false);
        };
        let mut degraded = false;
        let note = match self.read_note_for_item(&item) {
            Ok(note) => note,
            Err(CoreError::Io(err)) => {
                eprintln!(
                    "webclip-core: rebuild reconcile: note unreadable for item {item_id} ({err}); indexing without note"
                );
                degraded = true;
                String::new()
            }
            Err(err) => return Err(err),
        };
        let body = match self.read_item_body(&item) {
            Ok(body) => body,
            Err(CoreError::Io(err)) => {
                eprintln!(
                    "webclip-core: rebuild reconcile: body unreadable for item {item_id} ({err}); indexing without body"
                );
                degraded = true;
                String::new()
            }
            Err(err) => return Err(err),
        };
        let doc = self.build_index_document_for_item(item, note, body)?;
        let _write_guard = self.index_rebuild.lock_index_write();
        self.index.upsert_document(&doc)?;
        Ok(degraded)
    }

    pub(crate) fn delete_item_from_index_reconcile(&mut self, item_id: &str) -> CoreResult<()> {
        let _write_guard = self.index_rebuild.lock_index_write();
        self.index.delete_document(item_id)
    }

    /// Exposes raw mutable state access. `StateStore` marker writes bypass the workspace
    /// mutation hooks, so lazily capture every uncaptured marker baseline first — with
    /// the pre-mutation state on record, direct SQL writes still produce exact patch
    /// diffs. Production runtime paths never call this (tests and diagnostics do), so
    /// the capture loop costs nothing in normal operation.
    pub fn state_mut(&mut self) -> &mut StateStore {
        let pending: Vec<String> = self
            .patch_baseline
            .items
            .iter()
            .filter(|(_, base)| base.markers.is_none())
            .map(|(id, _)| id.clone())
            .collect();
        for item_id in pending {
            if let Ok(markers) = self.state.get_markers(&item_id)
                && let Some(base) = self.patch_baseline.items.get_mut(&item_id)
            {
                base.markers = Some(markers);
            }
        }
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
        self.complete_legacy_image_cover_path(&mut item);
        Ok(Some(item))
    }

    /// Pre-1F image items have no registered `cover_path` even though their
    /// `clips/.../original.<ext>` exists. Completing it lazily at read time lets the
    /// Desktop image stage display them without a migration scan (Slice 1F-1).
    fn complete_legacy_image_cover_path(&self, item: &mut ClipItem) {
        if item.format != ClipFormat::Image || item.cover_path.is_some() || item.path.is_empty() {
            return;
        }
        let Ok(item_dir) = self.safe_join(&item.path) else {
            return;
        };
        for ext in ["png", "jpg", "jpeg", "webp", "gif", "svg"] {
            let candidate = format!("original.{ext}");
            // Symlinked originals must never be adopted: they can point outside the
            // workspace (Devin SEC 5048774127).
            if self.is_safe_workspace_regular_file(&item_dir.join(&candidate)) {
                item.cover_path = Some(candidate);
                return;
            }
        }
    }

    pub fn get_markers(&self, item_id: &str) -> CoreResult<Vec<Marker>> {
        self.state.get_markers(item_id)
    }

    pub fn get_bundle_children(&self, bundle_id: &str) -> CoreResult<Vec<BundleChild>> {
        self.state.get_bundle_children(bundle_id)
    }

    /// Reads `<file_stem>_note.md` for an already-loaded `ClipItem` without re-querying
    /// `state.db` (Slice 2C: keeps paged search snippet hydration free of per-item SQL).
    fn read_note_for_item(&self, item: &ClipItem) -> CoreResult<String> {
        let Some(note_path) = self.resolve_note_path(item)? else {
            return Ok(String::new());
        };
        if !self.is_safe_workspace_regular_file(&note_path) {
            return Ok(String::new());
        }
        self.note_file_reads.set(self.note_file_reads.get() + 1);
        let bytes = fs::read(&note_path)?;
        let Ok(raw) = String::from_utf8(bytes) else {
            return Ok(String::new());
        };
        Ok(strip_note_disk_header(&raw))
    }

    /// Reads `<file_stem>_note.md` (stripping the leading `# <title>_note` H1 header) with path-traversal protection.
    pub fn get_note(&self, item_id: &str) -> CoreResult<String> {
        let Some(item) = self.state.get_item_including_trashed(item_id)? else {
            return Ok(String::new());
        };
        self.read_note_for_item(&item)
    }

    /// Number of `_note.md` file reads performed through `get_note` since the last reset
    /// (Slice 1C diagnostics; zero at workspace open after the lazy-baseline redesign).
    pub fn note_file_read_count(&self) -> u64 {
        self.note_file_reads.get()
    }

    /// Resets the diagnostic `_note.md` read counter.
    pub fn reset_note_file_read_count(&self) {
        self.note_file_reads.set(0);
    }

    /// Number of `article.md` body file reads performed through `read_item_body` since the
    /// last reset (Slice 2C diagnostics: paged queries never touch off-page body files).
    pub fn body_file_read_count(&self) -> u64 {
        self.body_file_reads.get()
    }

    /// Resets the diagnostic `article.md` body read counter.
    pub fn reset_body_file_read_count(&self) {
        self.body_file_reads.set(0);
    }

    /// Rebuilds the fully derivative `index.db` from projected catalog metadata, clip files,
    /// companion Markdown notes, and marker state (REQ-DATA-05/06).
    pub fn rebuild_index(&mut self) -> CoreResult<u64> {
        let (count, _degraded) = rebuild_index_sync(
            &self.root,
            &mut self.state,
            &mut self.index,
            &self.index_rebuild,
        )?;
        Ok(count)
    }

    fn matching_ids(
        &self,
        query: &ListQuery,
        reference_iso_date: &str,
        parsed: &ParsedSearchQuery,
    ) -> CoreResult<(u64, Vec<String>)> {
        let empty_page = || (0, Vec::new());

        // Build structured SQL filter clauses matching `06-search-contract.md` §1.
        let mut filter = StructuredListFilter {
            trashed: query.nav == "trash",
            ..Default::default()
        };

        if query.nav == "unread" {
            filter.unread_only = true;
        } else if query.nav == "fav" {
            filter.fav_only = true;
        } else if query.nav == "noted" {
            filter.noted_only = true;
        } else if let Some(col_id) = query.nav.strip_prefix("col-") {
            filter.nav_collection_id_or_name = Some(col_id.to_string());
        } else if let Some(tag) = query.nav.strip_prefix("tag-") {
            filter.nav_tag = Some(tag.to_string());
        } else if let Some(color_raw) = query.nav.strip_prefix("color-") {
            filter.nav_color = Some(MarkerColor::normalize(color_raw));
        }

        if let Some(formats) = &query.formats
            && !formats.is_empty()
        {
            filter.toolbar_formats = formats.clone();
        }
        if let Some(tags) = &query.tags
            && !tags.is_empty()
        {
            filter.toolbar_tags = tags.clone();
        }
        if let Some(colors) = &query.colors
            && !colors.is_empty()
        {
            filter.toolbar_colors = colors.clone();
        }

        if !parsed.types.is_empty() {
            let valid: Vec<ClipFormat> = parsed
                .types
                .iter()
                .filter_map(|t| ClipFormat::parse(t))
                .collect();
            if valid.is_empty() {
                return Ok(empty_page());
            }
            filter.parsed_types = valid;
        }

        if !parsed.cols.is_empty() {
            let wanted: HashSet<String> = parsed
                .cols
                .iter()
                .map(|c| normalize_search_text(c))
                .collect();
            let matching_ids: Vec<String> = self
                .state
                .list_collection_id_names()?
                .into_iter()
                .filter(|(_, name)| wanted.contains(&normalize_search_text(name)))
                .map(|(id, _)| id)
                .collect();
            if matching_ids.is_empty() {
                return Ok(empty_page());
            }
            filter.parsed_collection_ids = Some(matching_ids);
        }

        if !parsed.tags.is_empty() {
            let all_tags = self.state.list_all_tag_names()?;
            for wanted_tag in &parsed.tags {
                let matching: Vec<String> = all_tags
                    .iter()
                    .filter(|t| normalize_search_text(t) == *wanted_tag)
                    .cloned()
                    .collect();
                if matching.is_empty() {
                    return Ok(empty_page());
                }
                filter.parsed_tag_groups.push(matching);
            }
        }

        if parsed.flags.iter().any(|f| f == "unread") {
            filter.unread_only = true;
        }
        if parsed.flags.iter().any(|f| f == "fav") {
            filter.fav_only = true;
        }
        let want_local = parsed.flags.iter().any(|f| f == "local");
        let want_link = parsed.flags.iter().any(|f| f == "link");
        if want_local && want_link {
            return Ok(empty_page());
        }
        if want_local {
            filter.link_only = Some(false);
        } else if want_link {
            filter.link_only = Some(true);
        }

        if let Some(saved_days) = parsed.saved_days {
            if saved_days < 0 {
                return Ok(empty_page());
            }
            let Some(ref_days) = parse_iso_date_days(reference_iso_date) else {
                return Ok(empty_page());
            };
            let min_iso = days_to_iso_date(ref_days - saved_days);
            let max_iso = days_to_iso_date(ref_days);
            filter.saved_date_range = Some((min_iso, max_iso));
        }

        // When free-text terms exist, intersect exact matching IDs from Two-Tier `SearchIndex`
        // without computing `bm25` scores or sorting all 30k candidates.
        let candidate_ids: Option<HashSet<String>> = if parsed.text.is_empty() {
            None
        } else {
            let mut intersected: Option<HashSet<String>> = None;
            for term in &parsed.text {
                let ids = self.index.search_matching_item_ids(term)?;
                intersected = Some(match intersected {
                    None => ids,
                    Some(mut prev) => {
                        prev.retain(|id| ids.contains(id));
                        prev
                    }
                });
                if intersected.as_ref().is_some_and(HashSet::is_empty) {
                    return Ok(empty_page());
                }
            }
            Some(intersected.unwrap_or_default())
        };

        self.state.query_structured_ids(
            &filter,
            candidate_ids.as_ref(),
            query.sort,
            query.offset.unwrap_or(0),
            query.limit,
        )
    }

    pub fn query_item_ids(&self, query: &ListQuery, date: &str) -> CoreResult<Vec<String>> {
        self.matching_ids(query, date, &parse_search_query(&query.search))
            .map(|(_, ids)| ids)
    }

    /// Positions are absolute and aligned with the input IDs, even for missing items.
    pub fn find_item_positions_in_query(
        &self,
        query: &ListQuery,
        date: &str,
        ids: &[String],
    ) -> CoreResult<Vec<Option<usize>>> {
        let all = ListQuery {
            offset: None,
            limit: None,
            ..query.clone()
        };
        let ordered = self.query_item_ids(&all, date)?;
        let mut positions: HashMap<&str, Option<usize>> =
            ids.iter().map(|id| (id.as_str(), None)).collect();
        for (idx, id) in ordered.iter().enumerate() {
            if let Some(pos) = positions.get_mut(id.as_str()) {
                *pos = Some(idx);
            }
        }
        Ok(ids.iter().map(|id| positions[id.as_str()]).collect())
    }

    pub fn get_items_by_ids(&self, ids: &[String]) -> CoreResult<Vec<ClipItem>> {
        let rows = self.state.load_rows_by_ids_preserving_order(ids)?;
        if rows.len() != ids.len() {
            return Err(CoreError::InvalidInput(
                "Missing or duplicate selection".into(),
            ));
        }
        Ok(rows.into_iter().map(|row| row.item).collect())
    }

    pub fn search_link_candidates(
        &self,
        source_id: &str,
        text: &str,
    ) -> CoreResult<Vec<ItemLinkRef>> {
        self.state.search_link_candidates(source_id, text)
    }

    /// Slice 2C: share count, filtering and sorting with ID-only selection. Never hydrate
    /// body/note files outside the requested page (`06-search-contract.md` §6).
    pub fn query_items_page(
        &self,
        query: &ListQuery,
        reference_iso_date: &str,
    ) -> CoreResult<ListPage> {
        let offset = query.offset.unwrap_or(0);
        let parsed = parse_search_query(&query.search);
        let (total_count, page_ids) = self.matching_ids(query, reference_iso_date, &parsed)?;
        let page_rows = self.state.load_rows_by_ids_preserving_order(&page_ids)?;

        // Hydrate match_reason / match_snippet ONLY for the returned page slice (<= limit).
        let markers_by_item: HashMap<String, Vec<Marker>> =
            if !parsed.text.is_empty() && !page_rows.is_empty() {
                let quote_ids: Vec<String> = page_rows
                    .iter()
                    .filter(|r| r.quote_count > 0)
                    .map(|r| r.item.id.clone())
                    .collect();
                self.state.load_markers_for_items(&quote_ids)?
            } else {
                HashMap::new()
            };

        let first_term = parsed.text.first().map(String::as_str);
        let mut items = Vec::with_capacity(page_rows.len());
        for row in page_rows {
            let (match_reason, match_snippet) = if let Some(term) = first_term {
                let item_mks = markers_by_item
                    .get(&row.item.id)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                compute_match_reason_and_snippet_lazy(
                    &row.item,
                    term,
                    item_mks,
                    || {
                        if !row.has_note {
                            return String::new();
                        }
                        let disk = self.read_note_for_item(&row.item).unwrap_or_default();
                        if !disk.is_empty() {
                            return disk;
                        }
                        self.index
                            .get_indexed_note_and_body(&row.item.id)
                            .ok()
                            .flatten()
                            .map(|(note, _)| note)
                            .unwrap_or_default()
                    },
                    || {
                        let disk = self.read_item_body(&row.item).unwrap_or_default();
                        if !disk.is_empty() {
                            return disk;
                        }
                        self.index
                            .get_indexed_note_and_body(&row.item.id)
                            .ok()
                            .flatten()
                            .map(|(_, body)| body)
                            .unwrap_or_default()
                    },
                )
            } else {
                (String::new(), String::new())
            };

            items.push(ListEntry {
                item: row.item,
                quote_count: row.quote_count,
                has_note: row.has_note,
                match_reason,
                match_snippet,
            });
        }

        let effective_limit = query.limit.unwrap_or(items.len());
        let has_more = (offset as u64).saturating_add(items.len() as u64) < total_count;
        let (completeness, provisional_reason) = if parsed.text.is_empty() {
            (QueryCompleteness::Final, None)
        } else {
            self.index_rebuild.free_text_completeness()
        };
        Ok(ListPage {
            items,
            total_count,
            offset,
            limit: effective_limit,
            has_more,
            completeness,
            provisional_reason,
        })
    }

    /// Convenience wrapper returning only the item slice of `query_items_page`.
    pub fn query_items(
        &self,
        query: &ListQuery,
        reference_iso_date: &str,
    ) -> CoreResult<Vec<ListEntry>> {
        Ok(self.query_items_page(query, reference_iso_date)?.items)
    }

    pub fn toggle_fav(&mut self, item_id: &str) -> CoreResult<Option<ClipItem>> {
        // REQ-SYNC-04: fav is a syncable field — the flag flip and its outbox entry
        // commit atomically. file:// items are excluded inside the enqueue boundary.
        let changed = self.state.with_transaction(|tx| {
            let changed = crate::state::toggle_item_fav_tx(tx, item_id)?;
            if changed {
                crate::sync_store::enqueue_item_outbox_tx(
                    tx,
                    item_id,
                    crate::sync_store::OutboxOp::Upsert,
                    "",
                )?;
            }
            Ok(changed)
        })?;
        let result = if changed {
            self.state.get_item(item_id)?
        } else {
            None
        };
        self.persist_workspace_state_mirror()?;
        Ok(result)
    }

    pub fn toggle_read(&mut self, item_id: &str) -> CoreResult<Option<ClipItem>> {
        let result = self.state.toggle_item_read(item_id)?;
        self.persist_workspace_state_mirror()?;
        Ok(result)
    }

    /// Reorders bundle child pages authority-first (REQ-DATA-01/03, Slice 2E hardening):
    /// the post-reorder ordering is computed in memory, `catalog.jsonl` is atomically
    /// rewritten BEFORE any `state.db` mutation, and only a successful catalog write
    /// is followed by the SQLite commit — so a failed save never pollutes the running
    /// session with an unsaved order.
    pub fn reorder_bundle_children(
        &mut self,
        bundle_id: &str,
        child_ids: &[String],
    ) -> CoreResult<Vec<BundleChild>> {
        let before = self.state.get_bundle_children(bundle_id)?;
        let planned = plan_reordered_bundle_children(&before, child_ids);
        let mut records = self.read_catalog_records()?;
        if let Some(pos) = records.iter().position(|r| r.id == bundle_id) {
            let existing_by_id: HashMap<String, CatalogBundleChild> = records[pos]
                .children
                .iter()
                .map(|child| (child.id.clone(), child.clone()))
                .collect();
            records[pos].children = planned
                .iter()
                .map(|child| {
                    existing_by_id
                        .get(&child.id)
                        .cloned()
                        .unwrap_or_else(|| Self::catalog_child_from_bundle_child(child))
                })
                .collect();
            self.write_catalog_records(&records)?;
        }
        let updated = self.state.reorder_bundle_children(bundle_id, child_ids)?;
        if before != updated {
            self.structure_changes_since_baseline += 1;
        }
        self.persist_workspace_state_mirror()?;
        Ok(updated)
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
            let children = self.state.get_bundle_children(&item.id)?;
            let rec = CatalogRecord {
                schema: 1,
                id: item.id.clone(),
                title: item.title.clone(),
                url: item.url.clone(),
                host: item.host.clone(),
                format: item.format,
                path: item.path.clone(),
                file_stem: item
                    .file_stem
                    .clone()
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| item.id.clone()),
                saved_at: now_iso.to_string(),
                updated_at: now_iso.to_string(),
                size_bytes: children.iter().map(|c| c.size_bytes).sum(),
                excerpt: item.excerpt.clone(),
                cover_url: item.cover_url.clone(),
                cover_path: item.cover_path.clone(),
                link_only: false,
                pages: Some(u32::try_from(children.len()).unwrap_or(0)),
                duration_sec: None,
                dimensions: None,
                children: children
                    .iter()
                    .map(Self::catalog_child_from_bundle_child)
                    .collect(),
            };

            let mut remove_ids: HashSet<String> = item_ids.iter().cloned().collect();
            remove_ids.insert(item.id.clone());
            let mut records = self.read_catalog_records()?;
            records.retain(|r| !remove_ids.contains(&r.id));
            records.push(rec.clone());
            self.write_catalog_records(&records)?;
            self.state.project_catalog(&[rec])?;

            for old_id in item_ids {
                self.index_rebuild.mark_purged(old_id);
                let _write_guard = self.index_rebuild.lock_index_write();
                let _ = self.index.delete_document(old_id);
            }
            self.structure_changes_since_baseline += 1;
            self.sync_item_index(&item.id)?;
        }
        self.persist_workspace_state_mirror()?;
        Ok(created)
    }

    pub fn set_items_read(&mut self, ids: &[String], unread: bool) -> CoreResult<()> {
        self.state.bulk_set_read(ids, unread)?;
        self.persist_workspace_state_mirror()?;
        Ok(())
    }

    pub fn add_tag_to_items(&mut self, ids: &[String], tag: &str) -> CoreResult<()> {
        let cleaned = tag.trim();
        if cleaned.is_empty() {
            return Ok(());
        }
        // all-or-nothing across the id set, outbox entries included (REQ-SYNC-04)
        self.state.with_transaction(|tx| {
            crate::state::bulk_add_tag_tx(tx, ids, cleaned)?;
            for id in ids {
                crate::sync_store::enqueue_item_outbox_tx(
                    tx,
                    id,
                    crate::sync_store::OutboxOp::Upsert,
                    "",
                )?;
            }
            Ok(())
        })?;
        for id in ids {
            self.sync_item_index(id)?;
        }
        self.persist_workspace_state_mirror()?;
        Ok(())
    }

    pub fn remove_tag_from_items(&mut self, ids: &[String], tag: &str) -> CoreResult<()> {
        let cleaned = tag.trim();
        if cleaned.is_empty() {
            return Ok(());
        }
        self.state.with_transaction(|tx| {
            crate::state::bulk_remove_tag_tx(tx, ids, cleaned)?;
            for id in ids {
                crate::sync_store::enqueue_item_outbox_tx(
                    tx,
                    id,
                    crate::sync_store::OutboxOp::Upsert,
                    "",
                )?;
            }
            Ok(())
        })?;
        for id in ids {
            self.sync_item_index(id)?;
        }
        self.persist_workspace_state_mirror()?;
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
        self.state.with_transaction(|tx| {
            crate::state::bulk_move_collection_tx(tx, ids, &col_id)?;
            for id in ids {
                crate::sync_store::enqueue_item_outbox_tx(
                    tx,
                    id,
                    crate::sync_store::OutboxOp::Upsert,
                    "",
                )?;
            }
            Ok(())
        })?;
        self.persist_workspace_state_mirror()?;
        Ok(())
    }

    /// Logical soft delete: marks `trashed_at`/`trashed_by` without moving physical files (REQ-DATA-04).
    pub fn trash_items(
        &mut self,
        ids: &[String],
        trashed_at: &str,
        trashed_by: &str,
    ) -> CoreResult<()> {
        for id in ids {
            // the trash mutation and its outbox entry commit atomically (REQ-SYNC-04)
            self.state.with_transaction(|tx| {
                crate::state::soft_delete_item_tx(tx, id, trashed_at, trashed_by)?;
                crate::sync_store::enqueue_item_outbox_tx(
                    tx,
                    id,
                    crate::sync_store::OutboxOp::Trash,
                    trashed_at,
                )?;
                Ok(())
            })?;
        }
        self.persist_workspace_state_mirror()?;
        Ok(())
    }

    pub fn restore_items(&mut self, ids: &[String]) -> CoreResult<()> {
        for id in ids {
            let before = self.state.get_item_including_trashed(id)?;
            // restore mutation + outbox entry atomically (REQ-SYNC-04)
            self.state.with_transaction(|tx| {
                crate::state::restore_item_tx(tx, id)?;
                crate::sync_store::enqueue_item_outbox_tx(
                    tx,
                    id,
                    crate::sync_store::OutboxOp::Restore,
                    "",
                )?;
                Ok(())
            })?;
            if let Err(sync_error) = self.sync_item_index(id) {
                if let Some(item) = before.filter(|item| item.trashed_at.is_some()) {
                    let trashed_at = item.trashed_at.clone().unwrap_or_default();
                    let trashed_by = item.trashed_by.clone().unwrap_or_default();
                    // rollback: re-trash and converge the outbox back to trash in one tx
                    self.state
                        .with_transaction(|tx| {
                            crate::state::soft_delete_item_tx(tx, id, &trashed_at, &trashed_by)?;
                            crate::sync_store::enqueue_item_outbox_tx(
                                tx,
                                id,
                                crate::sync_store::OutboxOp::Trash,
                                &trashed_at,
                            )?;
                            Ok(())
                        })
                        .map_err(|rollback_error| {
                            CoreError::InvalidInput(format!(
                                "restore index synchronization failed for {id}: {sync_error}; trash-state rollback also failed: {rollback_error}"
                            ))
                        })?;
                }
                return Err(sync_error);
            }
        }
        self.persist_workspace_state_mirror()?;
        Ok(())
    }

    fn parent_chain_is_symlinked(&self, path: &Path) -> bool {
        path.parent()
            .is_some_and(|parent| self.path_or_parent_is_symlink(parent))
    }

    fn normalize_path_components(path: &Path) -> PathBuf {
        path.components()
            .fold(PathBuf::new(), |mut acc, component| {
                acc.push(component.as_os_str());
                acc
            })
    }

    /// Removes a workspace tree without following a symlink at the tree root or in its parents.
    /// A symlinked item directory itself is unlinked, but never resolved and recursively deleted.
    fn remove_workspace_dir_all_no_follow(&self, dir: &Path) -> CoreResult<()> {
        let normalized_dir = Self::normalize_path_components(dir);
        let dir = normalized_dir.as_path();
        if self.parent_chain_is_symlinked(dir) {
            return Ok(());
        }
        let Ok(metadata) = fs::symlink_metadata(dir) else {
            return Ok(());
        };
        if metadata.file_type().is_symlink() {
            fs::remove_file(dir)?;
            return Ok(());
        }
        if !metadata.file_type().is_dir() {
            return Ok(());
        }
        let canon_root = fs::canonicalize(&self.root)?;
        let canon_dir = fs::canonicalize(dir)?;
        if canon_dir.starts_with(&canon_root) && canon_dir != canon_root {
            fs::remove_dir_all(dir)?;
        }
        Ok(())
    }

    fn is_generated_clip_item_id(item_id: &str) -> bool {
        let bytes = item_id.as_bytes();
        bytes.len() == 21
            && bytes.starts_with(b"wc-")
            && bytes[3..11].iter().all(u8::is_ascii_digit)
            && bytes[11] == b'-'
            && bytes[12..16].iter().all(u8::is_ascii_digit)
            && bytes[16] == b'-'
            && bytes[17..21]
                .iter()
                .all(|byte| byte.is_ascii_digit() || byte.is_ascii_lowercase())
    }

    /// Validates the stronger ownership invariant required when the item row is already gone:
    /// an attacker-controlled prefix must not be able to claim a longer clip ID's directory.
    /// Orphan cleanup is therefore limited to the complete generated clip ID embedded in the
    /// workspace path, with the path date matching that ID. Legacy/nonstandard IDs are retained
    /// as recovery evidence instead of being recursively deleted from a journal alone.
    fn orphaned_promotion_journal_target_is_valid(target_rel: &str, item_id: &str) -> bool {
        if !Self::is_generated_clip_item_id(item_id) {
            return false;
        }
        let normalized = target_rel.trim_end_matches('/');
        let parts: Vec<&str> = Path::new(normalized)
            .components()
            .filter_map(|component| component.as_os_str().to_str())
            .collect();
        if parts.len() != 5 || parts[0] != "clips" {
            return false;
        }
        if parts[1] != &item_id[3..7] || parts[2] != &item_id[7..9] || parts[3] != &item_id[9..11] {
            return false;
        }
        parts[4]
            .strip_prefix(item_id)
            .is_some_and(|suffix| suffix.len() > 1 && suffix.starts_with('-'))
    }

    fn promotion_journal_target_has_item_leaf(target_rel: &str, item_id: &str) -> bool {
        let normalized = target_rel.trim_end_matches('/');
        let rel_path = Path::new(normalized);
        if rel_path.is_absolute()
            || rel_path
                .components()
                .any(|component| matches!(component, std::path::Component::ParentDir))
            || !normalized.starts_with("clips/")
        {
            return false;
        }
        let Some(leaf) = normalized.rsplit('/').next() else {
            return false;
        };
        leaf == item_id
            || leaf
                .strip_prefix(item_id)
                .is_some_and(|suffix| suffix.len() > 1 && suffix.starts_with('-'))
    }

    /// Validates a journal target during purge, while the item row handed to this operation is
    /// still trusted evidence. Once a clip path exists, only that exact path may be cleaned from
    /// the journal. For an interrupted pre-projection link-only item there is no trusted path yet,
    /// so require the full item-owned leaf and fail closed when any persisted item ID is
    /// hyphen-adjacent and could make the leaf owner ambiguous. This still supports legacy
    /// unsuffixed IDs because the row itself proves that the item exists.
    fn journal_target_is_valid_for_item(
        &self,
        journal: &LinkOnlyPromotionJournal,
        item: &ClipItem,
    ) -> bool {
        if journal.item_id != item.id {
            return false;
        }
        let target = journal.target_path.trim_end_matches('/');
        if !item.path.is_empty() {
            return target == item.path.trim_end_matches('/');
        }
        Self::promotion_journal_target_has_item_leaf(&journal.target_path, &journal.item_id)
            && !self
                .state
                .has_item_id_prefix_conflict(&journal.item_id)
                .unwrap_or(true)
    }

    /// Permanent purge: deletes SQLite row (CASCADE), `index.db` doc, physical clip dir, and `catalog.jsonl` entry.
    pub fn purge_items(&mut self, ids: &[String]) -> CoreResult<()> {
        let mut purged_ids = HashSet::new();

        for id in ids {
            let Some(item) = self.state.get_item_including_trashed(id)? else {
                continue;
            };
            // REQ-SYNC-04: row deletion and the purge outbox entry (carrying the
            // pre-delete raindrop identity snapshot) commit atomically — a crash can
            // never strand a remotely-alive copy without a deletion record.
            self.state.with_transaction(|tx| {
                let snap: Option<(Option<i64>, String)> = tx
                    .query_row(
                        "SELECT raindrop_id, url FROM items WHERE id = ?1",
                        rusqlite::params![id],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .optional()?;
                crate::state::purge_item_tx(tx, id)?;
                if let Some((raindrop_id, url)) = snap {
                    crate::sync_store::enqueue_item_purge_tx(tx, id, raindrop_id, &url, "")?;
                }
                Ok(())
            })?;
            purged_ids.insert(item.id.clone());
            self.index_rebuild.mark_purged(&item.id);
            {
                let _write_guard = self.index_rebuild.lock_index_write();
                self.index.delete_document(&item.id)?;
            }

            if !item.path.is_empty()
                && let Ok(clip_dir) = self.safe_join(&item.path)
            {
                let _ = self.remove_workspace_dir_all_no_follow(&clip_dir);
            }

            for annotation_root in ["notes", "quotes"] {
                if let Ok(annotation_dir) =
                    self.safe_join(&format!("{annotation_root}/{}", item.id))
                {
                    let _ = self.remove_workspace_dir_all_no_follow(&annotation_dir);
                }
            }

            if let Ok(archive_dir) = self.safe_join(&format!(
                ".webclip-migrations/link-only-promotion/archived/{}/",
                Self::promotion_journal_file_key(&item.id)
            )) {
                let _ = self.remove_workspace_dir_all_no_follow(&archive_dir);
            }

            if let Ok(journal_path) = self.promotion_journal_path(&item.id)
                && self.is_safe_workspace_regular_file(&journal_path)
            {
                let mut target_cleanup_complete = false;
                if let Ok(raw) = fs::read_to_string(&journal_path)
                    && let Ok(journal) = serde_json::from_str::<LinkOnlyPromotionJournal>(&raw)
                    && journal.schema == 1
                    && journal.item_id == item.id
                    && self.journal_target_is_valid_for_item(&journal, &item)
                    && let Ok(target_dir) = self.safe_join(&journal.target_path)
                {
                    let target_dir = Self::normalize_path_components(&target_dir);
                    if !self.parent_chain_is_symlinked(&target_dir) {
                        let _ = self.remove_workspace_dir_all_no_follow(&target_dir);
                        target_cleanup_complete = matches!(
                            fs::symlink_metadata(&target_dir),
                            Err(error) if error.kind() == std::io::ErrorKind::NotFound
                        );
                    }
                }
                // Keep the journal as recovery evidence if the interrupted target could not be
                // removed completely. Deleting it is safe only once there is no leftover target.
                if target_cleanup_complete {
                    let _ = fs::remove_file(journal_path);
                }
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
        self.persist_workspace_state_mirror()?;
        Ok(())
    }

    /// Captures the session-start baseline in bulk (Slice 1C): scalar state comes from two
    /// set-based row loads, and the item ID set doubles as the new-vs-existing discriminator.
    /// Markers and note hashes are deliberately NOT captured here — markers cost one SQL
    /// query per item and notes one file read per item, so they are captured lazily right
    /// before the first in-session mutation of each item instead (REQ-NFR-01).
    fn capture_patch_baseline(&self) -> CoreResult<WorkspacePatchBaseline> {
        let rows = self.state.load_patch_baseline_scalars()?;
        let mut items = HashMap::with_capacity(rows.len());
        for (id, row) in rows {
            items.insert(
                id,
                PatchBaselineItem {
                    fav: row.fav,
                    unread: row.unread,
                    collection: row.collection,
                    tags: row.tags,
                    trashed_at: row.trashed_at,
                    markers: None,
                    note: None,
                    has_note: row.has_note,
                },
            );
        }
        Ok(WorkspacePatchBaseline {
            exported_at: current_iso_timestamp(),
            items,
        })
    }

    /// Captures the item's pre-mutation marker baseline once, right before the first
    /// in-session marker mutation. Later mutations never overwrite the first baseline.
    fn capture_marker_baseline_before_mutation(&mut self, item_id: &str) -> CoreResult<()> {
        let needs_capture = self
            .patch_baseline
            .items
            .get(item_id)
            .is_some_and(|base| base.markers.is_none());
        if !needs_capture {
            return Ok(());
        }
        let markers = self.state.get_markers(item_id)?;
        if let Some(base) = self.patch_baseline.items.get_mut(item_id) {
            base.markers = Some(markers);
        }
        Ok(())
    }

    /// Captures the item's session-start note baseline once, right before the first
    /// in-session note write (Slice 1C). App-managed notes (persisted file-state triple)
    /// use the stored hash directly — it is the exact content the app last wrote, and any
    /// deviation since is external interference that obscures the true baseline, making
    /// the stored hash the best non-fabricated approximation. Unmanaged legacy files are
    /// read only when their mtime proves they are untouched since before this session
    /// (with a coarse-tick safety margin); anything newer is untrustworthy as a baseline
    /// and stays `Unknown` (conflict-safe).
    fn capture_note_baseline_before_mutation(
        &mut self,
        item: &crate::model::ClipItem,
        has_note: bool,
    ) -> CoreResult<()> {
        let needs_capture = self
            .patch_baseline
            .items
            .get(&item.id)
            .is_some_and(|base| base.note.is_none());
        if !needs_capture {
            return Ok(());
        }
        const MTIME_MARGIN: std::time::Duration = std::time::Duration::from_millis(20);
        let stored = self.state.get_item_note_meta(&item.id)?;
        let baseline = if let Some(meta) = stored {
            // Stat the real file instead of trusting the stored hash blindly: an exact
            // triple match means the app-written content is still on disk, so the stored
            // hash IS the session-start baseline with no read needed. A mismatch whose
            // mtime clearly predates this session means an external editor rewrote the
            // note BEFORE startup — that content is the true session-start baseline and
            // is still readable right now, so use it instead of the stale stored hash.
            // Only a mid-session mismatch (or a vanished file) falls back to the stored
            // hash as the best non-fabricated approximation.
            let file = self
                .resolve_note_path(item)?
                .and_then(|path| fs::symlink_metadata(&path).ok())
                .filter(|meta| meta.is_file());
            match file {
                Some(stat) => {
                    let exact = meta.file_size == Some(stat.len())
                        && meta.file_mtime_ns == Some(mtime_ns(&stat));
                    if exact {
                        NoteBaseline::Known(meta.hash)
                    } else {
                        let modified = stat.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                        let predates_session = modified
                            .checked_add(MTIME_MARGIN)
                            .is_some_and(|bound| bound < self.session_opened_at);
                        if predates_session {
                            let content = self.get_note(&item.id)?;
                            NoteBaseline::Known(hash_text_deterministic(&content))
                        } else {
                            NoteBaseline::Known(meta.hash)
                        }
                    }
                }
                None => NoteBaseline::Known(meta.hash),
            }
        } else {
            match self.resolve_note_path(item)? {
                Some(note_path) => {
                    let metadata = fs::symlink_metadata(&note_path).ok();
                    match metadata.filter(|meta| meta.is_file()) {
                        Some(meta) => {
                            let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                            let clearly_before_session = modified
                                .checked_add(MTIME_MARGIN)
                                .is_some_and(|bound| bound < self.session_opened_at);
                            if clearly_before_session {
                                // Untouched since before this session even under coarse
                                // timestamp granularity: the content IS the session-start
                                // baseline. Reading once per mutated item is the intended
                                // lazy cost, and the verified triple is persisted so the
                                // note becomes app-managed from here on.
                                let content = self.get_note(&item.id)?;
                                let hash = hash_text_deterministic(&content);
                                let _ = self.state.set_item_note_meta(
                                    &item.id,
                                    &hash,
                                    Some(meta.len()),
                                    Some(mtime_ns(&meta)),
                                );
                                NoteBaseline::Known(hash)
                            } else {
                                NoteBaseline::Unknown
                            }
                        }
                        None => {
                            if has_note {
                                NoteBaseline::Unknown
                            } else {
                                NoteBaseline::Known(hash_text_deterministic(""))
                            }
                        }
                    }
                }
                None => NoteBaseline::Unknown,
            }
        };
        if let Some(base) = self.patch_baseline.items.get_mut(&item.id) {
            base.note = Some(baseline);
        }
        Ok(())
    }

    /// Exports annotation/state changes made since this Desktop workspace session was opened.
    /// Newly ingested items, URL/content edits, links, and bundle structure are intentionally outside
    /// patch schema v1 and therefore are not fabricated into the patch (REQ-DUAL-03a/03b).
    pub fn export_patch(&self, now_iso: &str) -> CoreResult<WebclipPatch> {
        let mut rows = self.state.load_active_rows(None)?;
        rows.extend(self.state.load_trashed_rows()?);
        let mut changes = Vec::new();
        let mut current_ids = HashSet::new();
        let mut new_items = 0usize;
        let mut content_items = 0usize;

        let stored_note_metas = self.state.load_item_note_metas()?;
        let empty_note_hash = hash_text_deterministic("");
        for row in rows {
            let cur = row.item;
            current_ids.insert(cur.id.clone());
            let Some(base) = self.patch_baseline.items.get(&cur.id) else {
                new_items += 1;
                continue;
            };
            if self.content_item_ids_since_baseline.contains(&cur.id) {
                content_items += 1;
            }

            let fav_changed = cur.fav != base.fav;
            let unread_changed = cur.unread != base.unread;
            let collection_changed = cur.collection != base.collection;
            let trash_changed = cur.trashed_at != base.trashed_at;
            let tags_add: Vec<String> = cur
                .tags
                .iter()
                .filter(|tag| !base.tags.contains(*tag))
                .cloned()
                .collect();
            let tags_remove: Vec<String> = base
                .tags
                .iter()
                .filter(|tag| !cur.tags.contains(*tag))
                .cloned()
                .collect();

            // Markers: SQL state cannot change outside workspace methods, so items whose
            // baseline was never captured are definitionally unchanged — no query needed.
            let mut markers_diff: Option<Vec<Marker>> = None;
            if let Some(base_markers) = &base.markers {
                let markers = self.state.get_markers(&cur.id)?;
                if markers != *base_markers {
                    markers_diff = Some(markers);
                }
            }

            // Notes: items mutated in-session are compared against their lazily captured
            // baseline. Untouched items are only investigated when the note file's mtime
            // proves a write happened during this session (or the file vanished while the
            // database still believes a note exists) — everything else is skipped with no
            // file read and no SQL (Slice 1C).
            let mut note_diff: Option<(String, Option<String>)> = None;
            if let Some(note_base) = &base.note {
                let note = self.get_note(&cur.id)?;
                let note_hash = hash_text_deterministic(&note);
                match note_base {
                    NoteBaseline::Known(base_hash) => {
                        if note_hash != *base_hash {
                            note_diff = Some((note, Some(base_hash.clone())));
                        }
                    }
                    NoteBaseline::Unknown => {
                        // No trustworthy baseline: stay conflict-safe and report the
                        // current content without a fabricated base hash.
                        note_diff = Some((note, None));
                    }
                }
            } else if let Some(note_path) = self.resolve_note_path(&cur)? {
                const MTIME_MARGIN: std::time::Duration = std::time::Duration::from_millis(20);
                let stored = stored_note_metas.get(&cur.id);
                let file_meta = fs::symlink_metadata(&note_path).ok();
                match (stored, file_meta.filter(|meta| meta.is_file())) {
                    // App-managed note: exact file-state comparison — no wall-clock
                    // session boundary involved, so coarse filesystem timestamp
                    // granularity cannot hide external edits (Slice 1C).
                    (Some(meta), Some(stat)) => {
                        let unchanged = meta.file_size == Some(stat.len())
                            && meta.file_mtime_ns == Some(mtime_ns(&stat));
                        if !unchanged {
                            let note = self.get_note(&cur.id)?;
                            if hash_text_deterministic(&note) != meta.hash {
                                note_diff = Some((note, Some(meta.hash.clone())));
                            }
                        }
                    }
                    // App-managed empty note: no file is expected. A present file is a
                    // mismatch by definition and is read for content comparison.
                    (Some(meta), None) => {
                        // v3 rows know from `file_size` whether a file is expected; v2-era
                        // rows only have the hash, so fall back to the startup `has_note`.
                        if (meta.file_size.is_some() || base.has_note)
                            && meta.hash != empty_note_hash
                        {
                            // Externally deleted: converge both sides to the empty state,
                            // anchored by the stored hash.
                            note_diff = Some((String::new(), Some(meta.hash.clone())));
                        }
                    }
                    // Unmanaged file with no recorded note state — legacy or externally
                    // created. Regardless of the database flag, only files written during
                    // this session (within the coarse-tick safety margin) are session
                    // changes; anything clearly older is baseline reality, which also
                    // stops pre-existing unmanaged files from re-emitting on every export.
                    (None, Some(stat)) => {
                        let modified = stat.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                        let clearly_before_session = modified
                            .checked_add(MTIME_MARGIN)
                            .is_some_and(|bound| bound < self.session_opened_at);
                        if !clearly_before_session {
                            let note = self.get_note(&cur.id)?;
                            if !note.trim().is_empty() {
                                note_diff = Some((note, None));
                            }
                        }
                    }
                    // Note vanished from disk while the startup baseline recorded one:
                    // externally deleted during this session — converge both sides,
                    // conflict-safe. The STARTUP flag is authoritative here because
                    // `check_external_note_change` rewrites the live row mid-session.
                    (None, None) => {
                        if base.has_note {
                            note_diff = Some((String::new(), None));
                        }
                    }
                }
            }

            let markers_changed = markers_diff.is_some();
            let note_changed = note_diff.is_some();
            if !fav_changed
                && !unread_changed
                && !collection_changed
                && !trash_changed
                && tags_add.is_empty()
                && tags_remove.is_empty()
                && !markers_changed
                && !note_changed
            {
                continue;
            }

            let (note, base_note_hash) = match note_diff {
                Some((content, base_hash)) => (Some(content), base_hash),
                None => (None, None),
            };
            changes.push(crate::patch::WebclipPatchItemChange {
                item_id: cur.id.clone(),
                updated_at: now_iso.to_string(),
                fav: fav_changed.then_some(cur.fav),
                unread: unread_changed.then_some(cur.unread),
                collection: collection_changed.then(|| cur.collection.clone()),
                tags_add: (!tags_add.is_empty()).then_some(tags_add),
                tags_remove: (!tags_remove.is_empty()).then_some(tags_remove),
                trashed_at: trash_changed.then(|| cur.trashed_at.clone()),
                markers: markers_diff,
                note,
                base_note_hash,
            });
        }

        let removed_items = self
            .patch_baseline
            .items
            .keys()
            .filter(|id| !current_ids.contains(*id))
            .count();
        changes.sort_by(|a, b| a.item_id.cmp(&b.item_id));
        Ok(WebclipPatch {
            schema: 1,
            exported_at: now_iso.to_string(),
            base_snapshot_at: self.patch_baseline.exported_at.clone(),
            source_runtime: "tauri".into(),
            items: changes,
            out_of_scope: Some(WebclipPatchOutOfScope {
                new_items,
                content_items,
                removed_items,
                structure_changes: self.structure_changes_since_baseline,
            }),
        })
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
        let mut reserved_patch_marker_ids: HashSet<String> = patch
            .items
            .iter()
            .filter_map(|change| change.markers.as_ref())
            .flatten()
            .map(|marker| marker.id.clone())
            .collect();
        let mut assigned_patch_marker_ids = HashSet::new();

        for change in &patch.items {
            let Some(current) = self.state.get_item_including_trashed(&change.item_id)? else {
                skipped_items += 1;
                continue;
            };

            // REQ-SYNC-04: a patch is a user-authored mutation vector — every syncable
            // field lands in the outbox inside the same transaction as the state write,
            // exactly as if the user had clicked it in the UI. `unread` stays local-only.
            if let Some(fav) = change.fav
                && fav != current.fav
            {
                self.state.with_transaction(|tx| {
                    if crate::state::toggle_item_fav_tx(tx, &current.id)? {
                        crate::sync_store::enqueue_item_outbox_tx(
                            tx,
                            &current.id,
                            crate::sync_store::OutboxOp::Upsert,
                            now_iso,
                        )?;
                    }
                    Ok(())
                })?;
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
                self.state.with_transaction(|tx| {
                    let mut any = false;
                    for tag in tags_add {
                        let cleaned = tag.trim();
                        if cleaned.is_empty() {
                            continue;
                        }
                        crate::state::bulk_add_tag_tx(
                            tx,
                            std::slice::from_ref(&current.id),
                            cleaned,
                        )?;
                        any = true;
                    }
                    if any {
                        crate::sync_store::enqueue_item_outbox_tx(
                            tx,
                            &current.id,
                            crate::sync_store::OutboxOp::Upsert,
                            now_iso,
                        )?;
                    }
                    Ok(())
                })?;
            }
            if let Some(ref tags_rem) = change.tags_remove {
                self.state.with_transaction(|tx| {
                    let mut any = false;
                    for tag in tags_rem {
                        let cleaned = tag.trim();
                        if cleaned.is_empty() {
                            continue;
                        }
                        crate::state::bulk_remove_tag_tx(
                            tx,
                            std::slice::from_ref(&current.id),
                            cleaned,
                        )?;
                        any = true;
                    }
                    if any {
                        crate::sync_store::enqueue_item_outbox_tx(
                            tx,
                            &current.id,
                            crate::sync_store::OutboxOp::Upsert,
                            now_iso,
                        )?;
                    }
                    Ok(())
                })?;
            }
            if let Some(ref trash_opt) = change.trashed_at {
                match trash_opt {
                    Some(ts) => self.state.with_transaction(|tx| {
                        crate::state::soft_delete_item_tx(tx, &current.id, ts, "patch")?;
                        crate::sync_store::enqueue_item_outbox_tx(
                            tx,
                            &current.id,
                            crate::sync_store::OutboxOp::Trash,
                            now_iso,
                        )?;
                        Ok(())
                    })?,
                    None => self.state.with_transaction(|tx| {
                        crate::state::restore_item_tx(tx, &current.id)?;
                        crate::sync_store::enqueue_item_outbox_tx(
                            tx,
                            &current.id,
                            crate::sync_store::OutboxOp::Restore,
                            now_iso,
                        )?;
                        Ok(())
                    })?,
                }
            }

            if let Some(ref incoming_markers) = change.markers {
                let mut existing = self.state.get_markers(&current.id)?;
                for inc in incoming_markers {
                    let mut normalized = inc.clone();
                    normalized.item_id = current.id.clone();
                    normalized.id = self.collision_free_patch_marker_id(
                        &normalized.id,
                        &current.id,
                        &normalized.created,
                        &existing,
                        &reserved_patch_marker_ids,
                        &assigned_patch_marker_ids,
                    )?;
                    reserved_patch_marker_ids.insert(normalized.id.clone());
                    assigned_patch_marker_ids.insert(normalized.id.clone());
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

        self.persist_workspace_state_mirror()?;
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
        // collection creation + outbox entry atomically (REQ-SYNC-04); the unsorted
        // system collection can never be created through this path (slugged ids) and
        // is additionally excluded inside the enqueue boundary defensively.
        let node = self.state.with_transaction(|tx| {
            let node = crate::state::create_collection_tx(tx, &id, name, parent_id, now_iso)?;
            crate::sync_store::enqueue_collection_outbox_tx(
                tx,
                &id,
                crate::sync_store::OutboxOp::Upsert,
                now_iso,
            )?;
            Ok(node)
        })?;
        self.structure_changes_since_baseline += 1;
        self.persist_workspace_state_mirror()?;
        Ok(node)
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
        let before = self.state.get_item_links(source_id)?;
        let after = self.state.add_item_link(source_id, target_id, now_iso)?;
        if after.outgoing.len() > before.outgoing.len() {
            self.structure_changes_since_baseline += 1;
        }
        self.persist_workspace_state_mirror()?;
        Ok(after)
    }

    pub fn remove_item_link(
        &mut self,
        source_id: &str,
        target_id: &str,
    ) -> CoreResult<ItemLinksData> {
        let before = self.state.get_item_links(source_id)?;
        let after = self.state.remove_item_link(source_id, target_id)?;
        if after.outgoing.len() < before.outgoing.len() {
            self.structure_changes_since_baseline += 1;
        }
        self.persist_workspace_state_mirror()?;
        Ok(after)
    }

    pub fn update_item_url(
        &mut self,
        item_id: &str,
        url: &str,
        now_iso: &str,
    ) -> CoreResult<Option<ClipItem>> {
        let Some(existing) = self.state.get_item_including_trashed(item_id)? else {
            return Ok(None);
        };
        let trimmed = url.trim();
        if trimmed.is_empty() {
            return Err(CoreError::InvalidInput("URL must not be empty".into()));
        }

        let mut records = self.read_catalog_records()?;
        let mut rec = if let Some(pos) = records.iter().position(|r| r.id == item_id) {
            records.remove(pos)
        } else {
            self.catalog_record_from_item(&existing, now_iso)?
        };
        rec.url = trimmed.to_string();
        rec.host = extract_host(trimmed);
        rec.updated_at = now_iso.to_string();
        // REQ-SYNC-04: the content-authority projection (state.db write) and the
        // outbox entry commit inside one SQLite transaction.
        self.upsert_catalog_record_and_project(rec, &[item_id.to_string()])?;

        self.sync_item_index(item_id)?;
        let updated = self.get_item(item_id)?;
        if updated.is_some() && trimmed != existing.url {
            self.content_item_ids_since_baseline.insert(item_id.into());
        }
        Ok(updated)
    }

    fn annotation_file_stem(item: &ClipItem) -> String {
        item.file_stem
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(&item.id)
            .to_string()
    }

    fn join_rel_file(rel_dir: &str, file_name: &str) -> String {
        format!("{}/{}", rel_dir.trim_end_matches('/'), file_name)
    }

    /// Returns true when `path` or any parent below the workspace root is a symlink. The root
    /// itself may legitimately be reached through an OS-level symlink (for example `/tmp`), so the
    /// check intentionally stops at the configured root.
    fn path_or_parent_is_symlink(&self, path: &Path) -> bool {
        path_or_parent_is_symlink_within(&self.root, path)
    }

    fn ensure_no_symlinked_workspace_path(&self, path: &Path) -> CoreResult<()> {
        if self.path_or_parent_is_symlink(path) {
            return Err(CoreError::PathTraversal {
                path: path.display().to_string(),
            });
        }
        Ok(())
    }

    fn is_safe_workspace_regular_file(&self, path: &Path) -> bool {
        !self.path_or_parent_is_symlink(path) && is_regular_file_no_symlink(path)
    }

    /// Validates the overwrite target for symlinked workspace paths *before* the
    /// backup guard performs any filesystem IO on it (Slice 2A final review): every
    /// backup must go through this helper so hard-linking or copying never touches
    /// workspace-external content reached through a symlink.
    fn backup_overwrite_target(
        &self,
        guard: &mut OriginalBackupGuard,
        target: &Path,
    ) -> CoreResult<()> {
        self.ensure_no_symlinked_workspace_path(target)?;
        guard.backup(target)
    }

    fn write_bytes_verified(&self, path: &Path, bytes: &[u8]) -> CoreResult<()> {
        self.ensure_no_symlinked_workspace_path(path)?;
        write_bytes_atomic(path, bytes)?;
        let mut file = fs::File::open(path)?;
        let mut buf = [0_u8; 64 * 1024];
        let mut offset = 0_usize;
        loop {
            let read_len = file.read(&mut buf)?;
            if read_len == 0 {
                break;
            }
            let end = offset + read_len;
            if end > bytes.len() || buf[..read_len] != bytes[offset..end] {
                return Err(CoreError::InvalidInput(format!(
                    "write verification failed for {}",
                    path.display()
                )));
            }
            offset = end;
        }
        if offset != bytes.len() {
            return Err(CoreError::InvalidInput(format!(
                "write verification failed for {}",
                path.display()
            )));
        }
        Ok(())
    }

    fn read_legacy_annotation_files(
        &self,
        item: &ClipItem,
        kind: CompanionAnnotationKind,
    ) -> CoreResult<Vec<LegacyAnnotationFile>> {
        let stem = Self::annotation_file_stem(item);
        let mut files = Vec::new();
        let mut seen = HashSet::new();
        for rel_path in kind.legacy_rel_paths(&item.id, &stem) {
            let abs_path = self.safe_join(&rel_path)?;
            if self.is_safe_workspace_regular_file(&abs_path) && seen.insert(abs_path.clone()) {
                files.push(LegacyAnnotationFile {
                    rel_path,
                    bytes: fs::read(&abs_path)?,
                    abs_path,
                });
            }
        }

        // Legacy workspaces may predate the stable `file_stem` projection or may have been written
        // before a title rename. Rescue every canonical companion suffix in the item's legacy dirs,
        // not only the filename implied by the current stem; differing stems become conflict copies.
        for dir_rel in kind.legacy_dirs(&item.id) {
            let dir = self.safe_join(&dir_rel)?;
            if self.path_or_parent_is_symlink(&dir) || !dir.is_dir() {
                continue;
            }
            let mut entries = Vec::new();
            for entry in fs::read_dir(&dir)? {
                let entry = entry?;
                if !entry.file_type()?.is_file() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.ends_with(kind.file_suffix()) && !name.contains(".conflict") {
                    entries.push((name, entry.path()));
                }
            }
            entries.sort_by(|a, b| a.0.cmp(&b.0));
            for (_, abs_path) in entries {
                if !self.is_safe_workspace_regular_file(&abs_path) || !seen.insert(abs_path.clone())
                {
                    continue;
                }
                let rel_path = abs_path
                    .strip_prefix(&self.root)
                    .unwrap_or(&abs_path)
                    .to_string_lossy()
                    .replace(std::path::MAIN_SEPARATOR, "/");
                files.push(LegacyAnnotationFile {
                    rel_path,
                    bytes: fs::read(&abs_path)?,
                    abs_path,
                });
            }
        }
        Ok(files)
    }

    fn annotation_bytes_are_preserved(
        &self,
        target_path: &Path,
        kind: CompanionAnnotationKind,
        file_stem: &str,
        bytes: &[u8],
    ) -> CoreResult<bool> {
        if self.is_safe_workspace_regular_file(target_path) && fs::read(target_path)? == bytes {
            return Ok(true);
        }
        let Some(dir) = target_path.parent() else {
            return Ok(false);
        };
        if !dir.is_dir() {
            return Ok(false);
        }
        let prefix = kind.conflict_prefix(file_stem);
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            if !entry.file_type()?.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with(&prefix) && fs::read(entry.path())? == bytes {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn annotation_conflict_copy_is_preserved(
        &self,
        target_path: &Path,
        kind: CompanionAnnotationKind,
        file_stem: &str,
        bytes: &[u8],
    ) -> CoreResult<bool> {
        let Some(dir) = target_path.parent() else {
            return Ok(false);
        };
        if !dir.is_dir() {
            return Ok(false);
        }
        let prefix = kind.conflict_prefix(file_stem);
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            if !entry.file_type()?.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with(&prefix) && fs::read(entry.path())? == bytes {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Writes bytes to a conflict copy even when they currently occupy the active target. This is
    /// used before replacing or removing stale preparation artifacts so no version is lost.
    fn preserve_annotation_conflict_copy(
        &self,
        target_path: &Path,
        kind: CompanionAnnotationKind,
        file_stem: &str,
        bytes: &[u8],
        now_iso: &str,
    ) -> CoreResult<()> {
        if self.annotation_conflict_copy_is_preserved(target_path, kind, file_stem, bytes)? {
            return Ok(());
        }
        let Some(dir) = target_path.parent() else {
            return Err(CoreError::InvalidInput(
                "promotion conflict target has no parent directory".into(),
            ));
        };
        fs::create_dir_all(dir)?;
        let stamp = now_iso.replace([':', '.'], "-");
        let prefix = kind.conflict_prefix(file_stem);
        for attempt in 0..100usize {
            let suffix = if attempt == 0 {
                stamp.clone()
            } else {
                format!("{stamp}-{attempt}")
            };
            let conflict_path = dir.join(format!("{prefix}{suffix}.md"));
            if conflict_path.exists() {
                if self.is_safe_workspace_regular_file(&conflict_path)
                    && fs::read(&conflict_path)? == bytes
                {
                    return Ok(());
                }
                continue;
            }
            self.write_bytes_verified(&conflict_path, bytes)?;
            return Ok(());
        }
        Err(CoreError::InvalidInput(format!(
            "could not allocate a promotion conflict filename in {}",
            dir.display()
        )))
    }

    /// Preserves a differing legacy annotation as a conflict copy in the promoted clip directory.
    /// The active annotation is never overwritten; identical bytes are not duplicated.
    fn preserve_annotation_conflict(
        &self,
        target_path: &Path,
        kind: CompanionAnnotationKind,
        file_stem: &str,
        bytes: &[u8],
        now_iso: &str,
    ) -> CoreResult<()> {
        if self.annotation_bytes_are_preserved(target_path, kind, file_stem, bytes)? {
            return Ok(());
        }
        self.preserve_annotation_conflict_copy(target_path, kind, file_stem, bytes, now_iso)
    }

    fn collision_free_patch_marker_id(
        &self,
        base_id: &str,
        item_id: &str,
        created: &str,
        existing_markers: &[Marker],
        reserved_patch_marker_ids: &HashSet<String>,
        assigned_patch_marker_ids: &HashSet<String>,
    ) -> CoreResult<String> {
        let owner_item_id = self.state.get_marker_item_id(base_id)?;
        if !assigned_patch_marker_ids.contains(base_id) && owner_item_id.as_deref() == Some(item_id)
        {
            return Ok(base_id.to_owned());
        }

        let rescue_prefix = patch_rescue_marker_prefix(item_id, base_id, created);
        let mut prior_rescues = existing_markers
            .iter()
            .filter(|marker| marker.created == created)
            .filter_map(|marker| {
                patch_rescue_marker_attempt(&marker.id, &rescue_prefix)
                    .map(|attempt| (attempt, marker.id.as_str()))
            })
            .filter(|(_, id)| {
                !reserved_patch_marker_ids.contains(*id) && !assigned_patch_marker_ids.contains(*id)
            })
            .collect::<Vec<_>>();
        prior_rescues.sort_by_key(|(attempt, _)| *attempt);
        if let Some((_, id)) = prior_rescues.first() {
            return Ok((*id).to_owned());
        }
        if !assigned_patch_marker_ids.contains(base_id) && owner_item_id.is_none() {
            return Ok(base_id.to_owned());
        }

        for attempt in 0usize.. {
            let candidate = patch_rescue_marker_id(item_id, base_id, created, attempt);
            if reserved_patch_marker_ids.contains(&candidate)
                || assigned_patch_marker_ids.contains(&candidate)
            {
                continue;
            }
            if self.state.get_marker_item_id(&candidate)?.is_none() {
                return Ok(candidate);
            }
        }
        unreachable!("unbounded marker ID search never exhausts usize")
    }

    fn collision_free_single_marker_id(&self, base_id: &str) -> CoreResult<String> {
        let grouped = self.state.get_all_markers_grouped()?;
        let reserved: HashSet<String> = grouped
            .into_values()
            .flatten()
            .map(|marker| marker.id)
            .collect();
        for attempt in 1usize.. {
            let candidate = format!("{base_id}-restored-{attempt}");
            if !reserved.contains(&candidate) {
                return Ok(candidate);
            }
        }
        unreachable!("unbounded marker ID search never exhausts usize")
    }

    /// Makes externally authored marker IDs safe for the global `markers.id` primary key without
    /// dropping quotation content. IDs already used by other items, and duplicates inside the same
    /// imported file, receive deterministic `-rescued-N` suffixes. IDs belonging to the item being
    /// replaced do not need to be reserved because `replace_markers` removes that item's old rows
    /// in the same transaction.
    fn uniquify_adopted_marker_ids(&self, item_id: &str, markers: &mut [Marker]) -> CoreResult<()> {
        let grouped = self.state.get_all_markers_grouped()?;
        let mut reserved = HashSet::new();
        for (other_item_id, other_markers) in grouped {
            if other_item_id == item_id {
                continue;
            }
            for marker in other_markers {
                reserved.insert(marker.id);
            }
        }

        let import_original_ids = markers
            .iter()
            .map(|marker| marker.id.clone())
            .collect::<HashSet<_>>();
        let mut seen = HashSet::new();
        for marker in markers.iter_mut() {
            let original = marker.id.clone();
            let first_in_import = seen.insert(original.clone());
            if first_in_import && !reserved.contains(&original) {
                continue;
            }
            for attempt in 1usize.. {
                let candidate = format!("{original}-rescued-{attempt}");
                if !reserved.contains(&candidate)
                    && !seen.contains(&candidate)
                    && !import_original_ids.contains(&candidate)
                {
                    seen.insert(candidate.clone());
                    marker.id = candidate;
                    break;
                }
            }
        }
        Ok(())
    }

    /// Adopts the canonical migrated quotation file into `state.db` so a later marker write never
    /// regenerates the file from stale state and drops rescued content. The quotation Markdown is
    /// the annotation SSOT; differing legacy files have already been preserved as conflict copies.
    /// `child_id` is not representable in the current quotation Markdown format, so carry it forward
    /// for markers whose IDs survive the file round-trip instead of erasing bundle associations.
    fn adopt_migrated_quotation_markers(
        &mut self,
        item_id: &str,
        target_path: &Path,
    ) -> CoreResult<()> {
        if !self.is_safe_workspace_regular_file(target_path) {
            return Ok(());
        }
        let active_bytes = fs::read(target_path)?;
        let existing = self.state.get_markers(item_id)?;
        if let Some(item) = self.state.get_item_including_trashed(item_id)?
            && serialize_quotation_markdown(&item.title, &existing).as_bytes() == active_bytes
        {
            return Ok(());
        }
        let Ok(markdown) = String::from_utf8(active_bytes) else {
            return Ok(());
        };
        let mut parsed = parse_quotation_markdown(item_id, &markdown);
        self.uniquify_adopted_marker_ids(item_id, &mut parsed)?;
        for marker in &mut parsed {
            if let Some(previous) = existing.iter().find(|candidate| candidate.id == marker.id) {
                marker.child_id = previous.child_id.clone();
            }
        }
        if parsed != existing {
            // Runtime promotions happen after the session baseline was captured: the
            // pre-adoption marker state must be baselined or export would silently drop
            // this replacement because the item's baseline was never captured (Slice 1C).
            self.capture_marker_baseline_before_mutation(item_id)?;
            self.state.replace_markers(item_id, &parsed)?;
        }
        Ok(())
    }

    /// Clears quotation marker state when an authoritative legacy quotation disappeared after it
    /// had already been staged. The removed state is first preserved as a conflict copy so
    /// state-only or divergent marker data remains recoverable, while a later marker write cannot
    /// regenerate the file that the user deleted before projection.
    fn clear_deleted_authoritative_quotation_markers(
        &mut self,
        item: &ClipItem,
        target_path: &Path,
        file_stem: &str,
        now_iso: &str,
    ) -> CoreResult<()> {
        let existing = self.state.get_markers(&item.id)?;
        if existing.is_empty() {
            return Ok(());
        }
        let serialized = serialize_quotation_markdown(&item.title, &existing);
        self.preserve_annotation_conflict(
            target_path,
            CompanionAnnotationKind::Quotation,
            file_stem,
            serialized.as_bytes(),
            now_iso,
        )?;
        self.capture_marker_baseline_before_mutation(&item.id)?;
        self.state.replace_markers(&item.id, &[])?;
        Ok(())
    }

    /// Copies link-only annotations into the promoted clip directory without deleting legacy files.
    /// Every write is read back byte-for-byte; differing pre-existing content is preserved as a
    /// conflict copy instead of being overwritten (REQ-DATA-03 / REQ-INGEST-02).
    fn stage_annotation_files_for_promotion(
        &mut self,
        item: &ClipItem,
        target_rel_dir: &str,
        kind: CompanionAnnotationKind,
        now_iso: &str,
    ) -> CoreResult<()> {
        let stem = Self::annotation_file_stem(item);
        let target_rel = Self::join_rel_file(target_rel_dir, &kind.file_name(&stem));
        let target_path = self.safe_join(&target_rel)?;
        let legacy_files = self.read_legacy_annotation_files(item, kind)?;
        self.ensure_no_symlinked_workspace_path(&target_path)?;
        if target_path.exists() && !is_regular_file_no_symlink(&target_path) {
            return Err(CoreError::InvalidInput(format!(
                "annotation target is not a regular file: {}",
                target_path.display()
            )));
        }
        let legacy_authoritative = item.path.is_empty() || item.link_only.unwrap_or(false);
        let mut target_bytes = if self.is_safe_workspace_regular_file(&target_path) {
            Some(fs::read(&target_path)?)
        } else {
            None
        };
        if kind == CompanionAnnotationKind::Note
            && let Some(bytes) = target_bytes.as_ref()
            && std::str::from_utf8(bytes).is_err()
        {
            self.retire_staged_annotation_file(&item.id, &target_path, kind, &stem, now_iso)?;
            target_bytes = None;
        }

        if legacy_files.is_empty() {
            if legacy_authoritative && target_bytes.is_some() {
                self.retire_staged_annotation_file(&item.id, &target_path, kind, &stem, now_iso)?;
                if kind == CompanionAnnotationKind::Quotation {
                    self.clear_deleted_authoritative_quotation_markers(
                        item,
                        &target_path,
                        &stem,
                        now_iso,
                    )?;
                }
            }
            return Ok(());
        }

        let mut unique_files: Vec<&LegacyAnnotationFile> = Vec::new();
        for file in &legacy_files {
            if !unique_files
                .iter()
                .any(|existing| existing.bytes == file.bytes)
            {
                unique_files.push(file);
            }
        }
        let mut valid_files: Vec<&LegacyAnnotationFile> = Vec::new();
        for file in unique_files {
            if kind == CompanionAnnotationKind::Note && std::str::from_utf8(&file.bytes).is_err() {
                self.preserve_annotation_conflict(&target_path, kind, &stem, &file.bytes, now_iso)?;
            } else {
                valid_files.push(file);
            }
        }
        if valid_files.is_empty() {
            if legacy_authoritative && self.is_safe_workspace_regular_file(&target_path) {
                self.retire_staged_annotation_file(&item.id, &target_path, kind, &stem, now_iso)?;
            }
            return Ok(());
        }
        let primary = valid_files[0];
        let authoritative = if legacy_authoritative {
            if let Some(existing_bytes) = target_bytes
                && existing_bytes != primary.bytes
                && !valid_files.iter().any(|file| file.bytes == existing_bytes)
            {
                self.preserve_annotation_conflict_copy(
                    &target_path,
                    kind,
                    &stem,
                    &existing_bytes,
                    now_iso,
                )?;
            }
            if self.is_safe_workspace_regular_file(&target_path) {
                let current = fs::read(&target_path)?;
                if current != primary.bytes {
                    self.write_bytes_verified(&target_path, &primary.bytes)?;
                }
            } else {
                self.write_bytes_verified(&target_path, &primary.bytes)?;
            }
            primary.bytes.clone()
        } else if self.is_safe_workspace_regular_file(&target_path) {
            fs::read(&target_path)?
        } else {
            self.write_bytes_verified(&target_path, &primary.bytes)?;
            primary.bytes.clone()
        };

        for file in valid_files {
            if file.bytes != authoritative {
                self.preserve_annotation_conflict(&target_path, kind, &stem, &file.bytes, now_iso)?;
            }
        }

        for file in self.read_legacy_annotation_files(item, kind)? {
            if !self.annotation_bytes_are_preserved(&target_path, kind, &stem, &file.bytes)? {
                return Err(CoreError::InvalidInput(format!(
                    "legacy annotation bytes were not verified at the promotion destination: {}",
                    file.rel_path
                )));
            }
        }
        if kind == CompanionAnnotationKind::Quotation {
            self.adopt_migrated_quotation_markers(&item.id, &target_path)?;
        }
        Ok(())
    }

    fn annotation_archive_path(
        &self,
        item_id: &str,
        source_path: &Path,
        now_iso: &str,
    ) -> CoreResult<PathBuf> {
        let seq = ANNOTATION_ARCHIVE_SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        let stamp = now_iso.replace([':', '.'], "-");
        let source_file_name = source_path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("annotation.md");
        // Keep room for the archive suffix even when a legacy slug already approaches NAME_MAX.
        let file_name: String = source_file_name.chars().take(32).collect();
        let archive_dir = self.safe_join(&format!(
            ".webclip-migrations/link-only-promotion/archived/{}/",
            Self::promotion_journal_file_key(item_id)
        ))?;
        self.ensure_no_symlinked_workspace_path(&archive_dir)?;
        fs::create_dir_all(&archive_dir)?;
        self.ensure_no_symlinked_workspace_path(&archive_dir)?;
        Ok(archive_dir.join(format!("{file_name}.archived-{stamp}-{nanos:x}-{seq:x}")))
    }

    /// Removes a staged canonical annotation without deleting a replacement written by an
    /// external editor. The bytes observed before retirement are first copied to a visible
    /// conflict file; the current path is then atomically renamed into the safety archive. If the
    /// file was replaced just before the rename, the replacement is preserved from the archive as
    /// a conflict copy as well, while the original snapshot remains in its own conflict copy.
    fn retire_staged_annotation_file(
        &self,
        item_id: &str,
        target_path: &Path,
        kind: CompanionAnnotationKind,
        file_stem: &str,
        now_iso: &str,
    ) -> CoreResult<()> {
        self.retire_staged_annotation_file_with_after_snapshot_hook(
            item_id,
            target_path,
            kind,
            file_stem,
            now_iso,
            None,
        )
    }

    fn retire_staged_annotation_file_with_after_snapshot_hook(
        &self,
        item_id: &str,
        target_path: &Path,
        kind: CompanionAnnotationKind,
        file_stem: &str,
        now_iso: &str,
        after_snapshot_preserved: Option<fn(&Path)>,
    ) -> CoreResult<()> {
        let metadata = match fs::symlink_metadata(target_path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
        };
        if !metadata.file_type().is_file() || self.path_or_parent_is_symlink(target_path) {
            return Err(CoreError::InvalidInput(format!(
                "staged annotation target is not a regular workspace file: {}",
                target_path.display()
            )));
        }

        let source_bytes = fs::read(target_path)?;
        self.preserve_annotation_conflict_copy(
            target_path,
            kind,
            file_stem,
            &source_bytes,
            now_iso,
        )?;
        if !self.annotation_conflict_copy_is_preserved(
            target_path,
            kind,
            file_stem,
            &source_bytes,
        )? {
            return Err(CoreError::InvalidInput(format!(
                "refusing to retire unpreserved staged annotation {}",
                target_path.display()
            )));
        }

        if let Some(hook) = after_snapshot_preserved {
            hook(target_path);
        }

        let archive_path = self.annotation_archive_path(item_id, target_path, now_iso)?;
        match fs::rename(target_path, &archive_path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
        }
        let archived_metadata = fs::symlink_metadata(&archive_path)?;
        if archived_metadata.file_type().is_symlink() {
            return Ok(());
        }
        let archived_bytes = fs::read(&archive_path)?;
        self.preserve_annotation_conflict(target_path, kind, file_stem, &archived_bytes, now_iso)?;
        if !self.annotation_bytes_are_preserved(target_path, kind, file_stem, &archived_bytes)? {
            return Err(CoreError::InvalidInput(format!(
                "refusing to discard unpreserved staged annotation archive {}",
                archive_path.display()
            )));
        }
        Ok(())
    }

    /// Retires one legacy file by atomically renaming it into a workspace-local safety archive
    /// before verification. This avoids deleting a different, newer file that an external editor
    /// may have written after the initial migration snapshot. If the editor recreates the original
    /// path afterwards, that new file is left in place for the next idempotent rescue pass.
    fn retire_legacy_annotation_file(
        &self,
        item_id: &str,
        file: &LegacyAnnotationFile,
        target_path: &Path,
        kind: CompanionAnnotationKind,
        file_stem: &str,
        now_iso: &str,
    ) -> CoreResult<()> {
        self.retire_legacy_annotation_file_with_crash_point(LegacyAnnotationRetireRequest {
            item_id,
            file,
            target_path,
            kind,
            file_stem,
            now_iso,
            stop_after_rename: false,
        })
    }

    fn retire_legacy_annotation_file_with_crash_point(
        &self,
        request: LegacyAnnotationRetireRequest<'_>,
    ) -> CoreResult<()> {
        let LegacyAnnotationRetireRequest {
            item_id,
            file,
            target_path,
            kind,
            file_stem,
            now_iso,
            stop_after_rename,
        } = request;
        if !self.is_safe_workspace_regular_file(&file.abs_path) {
            return Ok(());
        }

        // Preserve the current source bytes before moving the path. If the process stops
        // immediately after the rename, recovery does not depend on scanning the hidden archive.
        let source_bytes = fs::read(&file.abs_path)?;
        if !self.annotation_bytes_are_preserved(target_path, kind, file_stem, &source_bytes)? {
            self.preserve_annotation_conflict(
                target_path,
                kind,
                file_stem,
                &source_bytes,
                now_iso,
            )?;
        }
        if !self.annotation_bytes_are_preserved(target_path, kind, file_stem, &source_bytes)? {
            return Err(CoreError::InvalidInput(format!(
                "refusing to retire unpreserved legacy annotation {}",
                file.rel_path
            )));
        }

        let archive_path = self.annotation_archive_path(item_id, &file.abs_path, now_iso)?;
        match fs::rename(&file.abs_path, &archive_path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
        }
        if stop_after_rename {
            return Ok(());
        }

        let archived_metadata = fs::symlink_metadata(&archive_path)?;
        if archived_metadata.file_type().is_symlink() {
            // A last-moment symlink swap never grants access to its target. Keep the moved symlink
            // itself in the safety archive without following it.
            return Ok(());
        }
        let archived_bytes = fs::read(&archive_path)?;
        if !self.annotation_bytes_are_preserved(target_path, kind, file_stem, &archived_bytes)? {
            self.preserve_annotation_conflict(
                target_path,
                kind,
                file_stem,
                &archived_bytes,
                now_iso,
            )?;
        }
        if !self.annotation_bytes_are_preserved(target_path, kind, file_stem, &archived_bytes)? {
            return Err(CoreError::InvalidInput(format!(
                "refusing to discard unpreserved legacy annotation archive {}",
                file.rel_path
            )));
        }
        // The archive is intentionally retained. Renaming cannot be race-free against an external
        // editor that already holds the file open for in-place writes, so the moved inode remains as
        // the durable safety copy even after its bytes have been verified at the destination.
        Ok(())
    }

    /// Retires legacy annotation files only after their exact bytes are present in either the active
    /// promoted companion file or a verified conflict copy. Files are renamed into a safety archive
    /// rather than deleted in place; partial cleanup is safe because rescue re-runs idempotently.
    fn cleanup_annotation_legacy_files(
        &self,
        item: &ClipItem,
        target_rel_dir: &str,
        kind: CompanionAnnotationKind,
        now_iso: &str,
    ) -> CoreResult<()> {
        let stem = Self::annotation_file_stem(item);
        let target_rel = Self::join_rel_file(target_rel_dir, &kind.file_name(&stem));
        let target_path = self.safe_join(&target_rel)?;
        // A slow external-editor save may recreate a legacy path after it was renamed aside. Make a
        // small bounded number of passes so normal cleanup is complete while a continuously-written
        // file is left safely for the next open/rescue instead of being deleted.
        for _ in 0..4 {
            let files = self.read_legacy_annotation_files(item, kind)?;
            if files.is_empty() {
                break;
            }
            for file in files {
                self.retire_legacy_annotation_file(
                    &item.id,
                    &file,
                    &target_path,
                    kind,
                    &stem,
                    now_iso,
                )?;
            }
        }

        for rel_path in kind.legacy_rel_paths(&item.id, &stem) {
            let abs_path = self.safe_join(&rel_path)?;
            if let Some(parent) = abs_path.parent()
                && !self.path_or_parent_is_symlink(parent)
            {
                let _ = fs::remove_dir(parent);
            }
        }
        Ok(())
    }

    fn promotion_journal_file_key(item_id: &str) -> String {
        let mut out = String::new();
        for byte in item_id.as_bytes() {
            let b = *byte;
            if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.') {
                out.push(b as char);
            } else {
                out.push_str(&format!("%{b:02X}"));
            }
        }
        out
    }

    fn promotion_journal_path(&self, item_id: &str) -> CoreResult<PathBuf> {
        self.safe_join(&format!(
            ".webclip-migrations/link-only-promotion/{}.json",
            Self::promotion_journal_file_key(item_id)
        ))
    }

    fn write_promotion_journal(&self, journal: &LinkOnlyPromotionJournal) -> CoreResult<()> {
        let path = self.promotion_journal_path(&journal.item_id)?;
        let raw = serde_json::to_string_pretty(journal)?;
        self.write_bytes_verified(&path, raw.as_bytes())
    }

    /// Starts an idempotent promotion migration before catalog/state references move. The journal is
    /// intentionally file-based (rather than a schema migration) so interrupted migrations can be
    /// resumed for the same item ID without changing `state.db` in this hotfix slice.
    fn begin_link_only_promotion(
        &mut self,
        item: &ClipItem,
        target_rel_dir: &str,
        now_iso: &str,
    ) -> CoreResult<LinkOnlyPromotionJournal> {
        let stem = Self::annotation_file_stem(item);
        let note_target = Self::join_rel_file(
            target_rel_dir,
            &CompanionAnnotationKind::Note.file_name(&stem),
        );
        let quotation_target = Self::join_rel_file(
            target_rel_dir,
            &CompanionAnnotationKind::Quotation.file_name(&stem),
        );
        let journal = LinkOnlyPromotionJournal {
            schema: 1,
            item_id: item.id.clone(),
            target_path: target_rel_dir.to_string(),
            file_stem: stem.clone(),
            note_target,
            quotation_target,
            legacy_note_paths: CompanionAnnotationKind::Note.legacy_rel_paths(&item.id, &stem),
            legacy_quotation_paths: CompanionAnnotationKind::Quotation
                .legacy_rel_paths(&item.id, &stem),
            status: "started".into(),
            created_at: now_iso.into(),
            updated_at: now_iso.into(),
        };
        self.write_promotion_journal(&journal)?;

        for kind in [
            CompanionAnnotationKind::Note,
            CompanionAnnotationKind::Quotation,
        ] {
            self.stage_annotation_files_for_promotion(item, target_rel_dir, kind, now_iso)?;
        }

        let mut verified = journal;
        verified.status = "files-verified".into();
        verified.updated_at = now_iso.into();
        self.write_promotion_journal(&verified)?;
        Ok(verified)
    }

    /// Re-reads authoritative legacy annotations immediately before catalog/state projection.
    /// This narrows the external-editor race after the first staging pass: deletion removes the
    /// staged active copy, and a newer edit replaces it while preserving displaced bytes as
    /// conflict copies. Filesystem ordering cannot make that race perfectly atomic, but the final
    /// pre-projection observation must not be the stale first snapshot.
    fn refresh_link_only_promotion_staging(
        &mut self,
        item: &ClipItem,
        journal: &LinkOnlyPromotionJournal,
        now_iso: &str,
    ) -> CoreResult<()> {
        for kind in [
            CompanionAnnotationKind::Note,
            CompanionAnnotationKind::Quotation,
        ] {
            self.stage_annotation_files_for_promotion(item, &journal.target_path, kind, now_iso)?;
        }
        Ok(())
    }

    /// Records that the catalog write and `state.db` projection for this promotion have both
    /// succeeded. Cleanup is keyed to this explicit boundary rather than to file copying alone.
    fn record_link_only_promotion_projected(
        &self,
        journal: &LinkOnlyPromotionJournal,
        now_iso: &str,
    ) -> CoreResult<LinkOnlyPromotionJournal> {
        let mut projected = journal.clone();
        projected.status = "catalog-state-projected".into();
        projected.updated_at = now_iso.into();
        self.write_promotion_journal(&projected)?;
        Ok(projected)
    }

    fn synchronize_annotation_projection_after_migration(
        &mut self,
        item_id: &str,
    ) -> CoreResult<()> {
        let note = self.get_note(item_id)?;
        self.state
            .set_item_has_note(item_id, !note.trim().is_empty())?;
        // Notes placed or adopted by a promotion/migration become app-managed at this
        // point: persist the exact file-state triple so post-migration mtimes near the
        // session boundary can never phantom as external edits on coarse-tick
        // filesystems (Slice 1C).
        if let Some(item) = self.state.get_item_including_trashed(item_id)? {
            let hash = hash_text_deterministic(&note);
            let (size, mtime) = match self
                .resolve_note_path(&item)?
                .and_then(|path| fs::symlink_metadata(&path).ok())
                .filter(|meta| meta.is_file())
            {
                Some(meta) => (Some(meta.len()), Some(mtime_ns(&meta))),
                None => (None, None),
            };
            let _ = self.state.set_item_note_meta(item_id, &hash, size, mtime);
        }
        self.sync_item_index(item_id)
    }

    /// Completes promotion cleanup only after catalog/state projection has successfully moved the
    /// item reference to the clip directory. Legacy files remain in place if any earlier step fails.
    /// The completed journal remains until the caller's final index projection succeeds, so a
    /// restart can reconcile tags and annotations applied after the journaled synchronization.
    fn finish_link_only_promotion(
        &mut self,
        journal: &LinkOnlyPromotionJournal,
        now_iso: &str,
    ) -> CoreResult<()> {
        let item = self
            .state
            .get_item_including_trashed(&journal.item_id)?
            .ok_or_else(|| CoreError::NotFound(journal.item_id.clone()))?;
        self.synchronize_annotation_projection_after_migration(&journal.item_id)?;
        for kind in [
            CompanionAnnotationKind::Note,
            CompanionAnnotationKind::Quotation,
        ] {
            self.cleanup_annotation_legacy_files(&item, &journal.target_path, kind, now_iso)?;
        }
        let mut completed = journal.clone();
        completed.status = "completed".into();
        completed.updated_at = now_iso.into();
        self.write_promotion_journal(&completed)
    }

    fn retire_link_only_promotion_journal(
        &self,
        journal: &LinkOnlyPromotionJournal,
    ) -> CoreResult<()> {
        let journal_path = self.promotion_journal_path(&journal.item_id)?;
        if journal_path.exists() {
            fs::remove_file(journal_path)?;
        }
        Ok(())
    }

    /// Best-effort cleanup for a valid promotion journal whose item has already been permanently
    /// purged. The journal is the only remaining pointer to an interrupted preparation directory,
    /// so validate both its filename and item-owned target before retrying removal; never let this
    /// cleanup block workspace open or follow a symlink outside the workspace.
    fn cleanup_orphaned_promotion_journal(
        &self,
        journal: &LinkOnlyPromotionJournal,
        journal_path: &Path,
    ) {
        let expected_file_stem = Self::promotion_journal_file_key(&journal.item_id);
        if journal.item_id.is_empty()
            || journal_path.file_stem().and_then(|stem| stem.to_str())
                != Some(expected_file_stem.as_str())
            || !Self::orphaned_promotion_journal_target_is_valid(
                &journal.target_path,
                &journal.item_id,
            )
            || self
                .state
                .has_item_id_prefix_conflict(&journal.item_id)
                .unwrap_or(true)
        {
            return;
        }
        let Ok(target_dir) = self.safe_join(&journal.target_path) else {
            return;
        };
        let target_dir = Self::normalize_path_components(&target_dir);
        if self.parent_chain_is_symlinked(&target_dir) {
            return;
        }
        let _ = self.remove_workspace_dir_all_no_follow(&target_dir);
        let target_missing = matches!(
            fs::symlink_metadata(&target_dir),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound
        );
        if target_missing {
            let _ = fs::remove_file(journal_path);
        }
    }

    /// Resumes file-journaled interrupted promotions. A journal alone never authorizes deleting
    /// legacy annotations; deletion still requires byte-for-byte preservation at the active target.
    fn resume_link_only_promotion_journals(&mut self) -> CoreResult<()> {
        let journal_dir = self.safe_join(".webclip-migrations/link-only-promotion")?;
        if self.path_or_parent_is_symlink(&journal_dir) || !journal_dir.is_dir() {
            return Ok(());
        }
        for entry in fs::read_dir(&journal_dir)? {
            let entry = entry?;
            if !entry.file_type()?.is_file()
                || entry.path().extension().and_then(|ext| ext.to_str()) != Some("json")
            {
                continue;
            }
            let Ok(raw) = fs::read_to_string(entry.path()) else {
                continue;
            };
            let Ok(journal) = serde_json::from_str::<LinkOnlyPromotionJournal>(&raw) else {
                continue;
            };
            if journal.schema != 1 {
                continue;
            }
            let Some(item) = self.state.get_item_including_trashed(&journal.item_id)? else {
                self.cleanup_orphaned_promotion_journal(&journal, &entry.path());
                continue;
            };
            let target_rel_dir = if item.path.is_empty() {
                if !self.journal_target_is_valid_for_item(&journal, &item) {
                    continue;
                }
                journal.target_path.clone()
            } else {
                item.path.clone()
            };
            let stem = Self::annotation_file_stem(&item);
            let target_is_unsafe = [
                CompanionAnnotationKind::Note,
                CompanionAnnotationKind::Quotation,
            ]
            .into_iter()
            .any(|kind| {
                let target_rel = Self::join_rel_file(&target_rel_dir, &kind.file_name(&stem));
                let Ok(path) = self.safe_join(&target_rel) else {
                    return true;
                };
                let normalized = Self::normalize_path_components(&path);
                if self.path_or_parent_is_symlink(&normalized) {
                    return true;
                }
                match fs::symlink_metadata(&normalized) {
                    Ok(metadata) => !metadata.file_type().is_file(),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
                    Err(_) => true,
                }
            });
            if target_is_unsafe {
                continue;
            }
            for kind in [
                CompanionAnnotationKind::Note,
                CompanionAnnotationKind::Quotation,
            ] {
                self.stage_annotation_files_for_promotion(
                    &item,
                    &target_rel_dir,
                    kind,
                    &journal.updated_at,
                )?;
            }
            let promoted = !item.path.is_empty() && !item.link_only.unwrap_or(false);
            if promoted {
                self.synchronize_annotation_projection_after_migration(&item.id)?;
                for kind in [
                    CompanionAnnotationKind::Note,
                    CompanionAnnotationKind::Quotation,
                ] {
                    self.cleanup_annotation_legacy_files(
                        &item,
                        &target_rel_dir,
                        kind,
                        &journal.updated_at,
                    )?;
                }
                fs::remove_file(entry.path())?;
            }
        }
        Ok(())
    }

    /// Rescues workspaces already damaged by the pre-hotfix promotion path: annotations that exist
    /// only under `notes/<id>/` or `quotes/<id>/` are copied into the now-active clip directory.
    /// Conflicting active content wins the canonical filename, while legacy content is preserved as
    /// a conflict copy instead of being overwritten or silently discarded.
    fn rescue_promoted_annotation_files(&mut self) -> CoreResult<()> {
        let mut ids = HashSet::new();
        for legacy_root in ["notes", "quotes"] {
            let root = self.safe_join(legacy_root)?;
            if self.path_or_parent_is_symlink(&root) || !root.is_dir() {
                continue;
            }
            for entry in fs::read_dir(&root)? {
                let entry = entry?;
                if entry.file_type()?.is_dir()
                    && let Some(name) = entry.file_name().to_str()
                {
                    ids.insert(name.to_string());
                }
            }
        }

        let now_iso = current_iso_timestamp();
        let mut ids: Vec<String> = ids.into_iter().collect();
        ids.sort();
        for item_id in ids {
            let Some(item) = self.state.get_item_including_trashed(&item_id)? else {
                continue;
            };
            if item.path.is_empty() || item.link_only.unwrap_or(false) {
                continue;
            }
            for kind in [
                CompanionAnnotationKind::Note,
                CompanionAnnotationKind::Quotation,
            ] {
                self.stage_annotation_files_for_promotion(&item, &item.path, kind, &now_iso)?;
            }
            self.synchronize_annotation_projection_after_migration(&item.id)?;
            for kind in [
                CompanionAnnotationKind::Note,
                CompanionAnnotationKind::Quotation,
            ] {
                self.cleanup_annotation_legacy_files(&item, &item.path, kind, &now_iso)?;
            }
        }
        Ok(())
    }

    fn recover_link_only_annotation_migrations(&mut self) -> CoreResult<()> {
        self.resume_link_only_promotion_journals()?;
        self.rescue_promoted_annotation_files()
    }

    fn ingest_staging_dir(&self) -> PathBuf {
        self.root.join(INGEST_STAGING_DIR)
    }

    /// Removes every file in the ingest staging spool directory. Tokens are memory-only,
    /// so after a restart no live reference can exist; symlinked entries are unlinked rather
    /// than traversed (Slice 1B crash-residue cleanup).
    fn clean_ingest_staging_dir(&self) -> CoreResult<()> {
        let dir = self.ingest_staging_dir();
        let meta = match fs::symlink_metadata(&dir) {
            Ok(meta) => meta,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(err.into()),
        };
        if meta.file_type().is_symlink() {
            fs::remove_file(&dir)?;
            return Ok(());
        }
        if !meta.is_dir() {
            fs::remove_file(&dir)?;
            return Ok(());
        }
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let entry_meta = entry.metadata()?;
            if entry_meta.is_file() || entry_meta.file_type().is_symlink() {
                fs::remove_file(entry.path())?;
            }
        }
        Ok(())
    }

    /// Sweeps staged assets whose TTL expired, deleting their spool files (Slice 1B).
    pub fn sweep_expired_ingest_assets(&mut self) -> CoreResult<usize> {
        let ttl = self.ingest_staging_ttl_seconds;
        let now = SystemTime::now();
        let expired: Vec<String> = self
            .staged_ingest_assets
            .iter()
            .filter(|(_, meta)| {
                now.duration_since(meta.created)
                    .map(|age| age.as_secs() >= ttl)
                    .unwrap_or(true)
            })
            .map(|(token, _)| token.clone())
            .collect();
        let count = expired.len();
        for token in expired {
            self.discard_ingest_asset(&token)?;
        }
        Ok(count)
    }

    /// Overrides the staging TTL in seconds. Intended for tests and operations tuning.
    pub fn set_ingest_staging_ttl_seconds(&mut self, seconds: u64) {
        self.ingest_staging_ttl_seconds = seconds;
    }

    fn ingest_size_limit_bytes(&self) -> CoreResult<u64> {
        let settings = self.state.get_app_settings()?;
        Ok(u64::from(settings.max_import_size_mb) * 1024 * 1024)
    }

    /// Begins a disk-spooled staging session for one original asset (Slice 1B).
    /// Enforces the single-asset size limit, a count cap, and a total-bytes cap.
    pub fn begin_ingest_asset(&mut self, size_bytes: u64) -> CoreResult<String> {
        let limit = self.ingest_size_limit_bytes()?;
        if size_bytes > limit {
            return Err(CoreError::InvalidInput(format!(
                "staged asset size ({size_bytes} bytes) exceeds the configured import limit"
            )));
        }
        self.sweep_expired_ingest_assets()?;
        if self.staged_ingest_assets.len() >= INGEST_STAGING_MAX_COUNT {
            return Err(CoreError::InvalidInput(format!(
                "too many staged ingest assets (max {INGEST_STAGING_MAX_COUNT})"
            )));
        }
        let total_cap = limit.saturating_mul(INGEST_STAGING_TOTAL_MULTIPLIER);
        let staged_total: u64 = self
            .staged_ingest_assets
            .values()
            .map(|meta| meta.declared_size)
            .sum();
        if staged_total.saturating_add(size_bytes) > total_cap {
            return Err(CoreError::InvalidInput(
                "staged ingest assets exceed the total bytes cap".into(),
            ));
        }

        let dir = self.ingest_staging_dir();
        if self.path_or_parent_is_symlink(&dir) {
            return Err(CoreError::InvalidInput(
                "ingest staging directory must not be a symlink".into(),
            ));
        }
        fs::create_dir_all(&dir)?;
        // Staged originals are user-private data: keep the spool area owner-only so other
        // local users cannot read or swap in-progress payloads (Slice 1B review).
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
        }

        let seq = INGEST_ASSET_SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let entropy = hash_text_deterministic(&format!(
            "{seq}|{nanos}|{}|{size_bytes}",
            std::process::id()
        ));
        let token = format!("ingest-asset-{nanos:x}-{seq:x}-{}", &entropy[..8]);
        let rel_path = format!("{INGEST_STAGING_DIR}/{token}");
        let abs_path = self.safe_join(&rel_path)?;
        {
            let mut opts = fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            opts.open(&abs_path)?;
        }
        self.staged_ingest_assets.insert(
            token.clone(),
            StagedIngestAsset {
                rel_path,
                declared_size: size_bytes,
                received: 0,
                created: SystemTime::now(),
                hash: FNV1A_OFFSET,
            },
        );
        Ok(token)
    }

    /// Appends one chunk to a staged asset spool file. Chunks are streamed to disk and
    /// never accumulated in memory (Slice 1B).
    pub fn append_ingest_asset_chunk(&mut self, token: &str, chunk: &[u8]) -> CoreResult<()> {
        if chunk.is_empty() {
            return Ok(());
        }
        let ttl = self.ingest_staging_ttl_seconds;
        let expired = self.staged_ingest_assets.get(token).map(|meta| {
            SystemTime::now()
                .duration_since(meta.created)
                .map(|age| age.as_secs() >= ttl)
                .unwrap_or(true)
        });
        let Some(expired) = expired else {
            return Err(CoreError::InvalidInput(format!(
                "staged ingest asset not found: {token}"
            )));
        };
        if expired {
            self.discard_ingest_asset(token)?;
            return Err(CoreError::InvalidInput(format!(
                "staged ingest asset expired: {token}"
            )));
        }
        let (rel_path, declared, received, hash) = {
            let meta = self
                .staged_ingest_assets
                .get(token)
                .expect("meta checked above");
            (
                meta.rel_path.clone(),
                meta.declared_size,
                meta.received,
                meta.hash,
            )
        };
        let next_received = received.saturating_add(chunk.len() as u64);
        if next_received > declared {
            return Err(CoreError::InvalidInput(
                "staged ingest asset received more bytes than declared".into(),
            ));
        }
        let abs_path = self.safe_join(&rel_path)?;
        // Defense in depth against a swapped spool file: never append through a symlink
        // (the 0700 staging directory is the primary control for the multi-user threat).
        let meta_on_disk = fs::symlink_metadata(&abs_path)?;
        if meta_on_disk.file_type().is_symlink() {
            return Err(CoreError::InvalidInput(
                "staged ingest asset spool must not be a symlink".into(),
            ));
        }
        use std::io::Write as _;
        let mut file = fs::OpenOptions::new().append(true).open(&abs_path)?;
        file.write_all(chunk)?;
        file.flush()?;
        let meta = self
            .staged_ingest_assets
            .get_mut(token)
            .expect("meta checked above");
        meta.hash = fnv1a_update(hash, chunk);
        meta.received = next_received;
        Ok(())
    }

    /// Discards a staged asset and deletes its spool file. Unknown tokens are a no-op so
    /// that post-consumption cleanup is idempotent (Slice 1B explicit release).
    pub fn discard_ingest_asset(&mut self, token: &str) -> CoreResult<()> {
        if let Some(meta) = self.staged_ingest_assets.remove(token) {
            let abs_path = self.safe_join(&meta.rel_path)?;
            match fs::remove_file(&abs_path) {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => return Err(err.into()),
            }
        }
        Ok(())
    }

    /// Computes the FNV-1a hash and length of a file by streaming 64 KiB chunks.
    fn hash_file_streaming(path: &Path) -> CoreResult<(u64, u64)> {
        use std::io::Read as _;
        let mut file = fs::File::open(path)?;
        let mut buf = [0_u8; 64 * 1024];
        let mut hash = FNV1A_OFFSET;
        let mut len = 0_u64;
        loop {
            let read_len = file.read(&mut buf)?;
            if read_len == 0 {
                break;
            }
            hash = fnv1a_update(hash, &buf[..read_len]);
            len += read_len as u64;
        }
        Ok((hash, len))
    }

    /// Moves a fully staged binary asset into place via rename within the same filesystem
    /// and verifies the persisted content by streaming hash comparison. The operation is
    /// idempotent: when an earlier attempt already moved the bytes into place but the ingest
    /// failed before commit, a retry recognizes the verified target instead of failing on
    /// the missing spool. The staging entry is NOT consumed here — it is released only when
    /// the whole ingest commits, so retries never require re-transfer (Slice 1B review).
    fn persist_staged_binary(&mut self, token: &str, target: &Path) -> CoreResult<()> {
        let meta = self
            .staged_ingest_assets
            .get(token)
            .cloned()
            .ok_or_else(|| {
                CoreError::InvalidInput(format!("staged ingest asset not found: {token}"))
            })?;
        if meta.received != meta.declared_size {
            return Err(CoreError::InvalidInput(format!(
                "staged ingest asset incomplete: {} of {} bytes received",
                meta.received, meta.declared_size
            )));
        }
        let spool_path = self.safe_join(&meta.rel_path)?;
        self.ensure_no_symlinked_workspace_path(target)?;
        let spool_present = match fs::symlink_metadata(&spool_path) {
            Ok(meta_on_disk) => {
                if meta_on_disk.file_type().is_symlink() {
                    return Err(CoreError::InvalidInput(
                        "staged ingest asset spool must not be a symlink".into(),
                    ));
                }
                true
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
            Err(err) => return Err(err.into()),
        };
        let verify_path = |ws_path: &Path| -> CoreResult<bool> {
            match Self::hash_file_streaming(ws_path) {
                Ok((hash, len)) => Ok(hash == meta.hash && len == meta.received),
                Err(crate::CoreError::Io(err)) if err.kind() == std::io::ErrorKind::NotFound => {
                    Ok(false)
                }
                Err(err) => Err(err),
            }
        };
        if !spool_present {
            // The spool is only ever removed after commit, so a missing spool here means the
            // asset was never fully staged or already consumed — never silently proceed.
            return Err(CoreError::InvalidInput(
                "staged ingest asset spool is missing for token (incomplete transfer or already consumed)".into(),
            ));
        }
        // Idempotent retry fast path: an earlier attempt already placed the same payload.
        if verify_path(target)? {
            return Ok(());
        }
        // Durability (REQ-DATA-03): flush the spool contents to stable storage before
        // publishing them so a power loss after a success report cannot lose data.
        fs::File::open(&spool_path)?.sync_all()?;
        // Prepare the payload next to the target, verify and sync it, then atomically
        // replace the target — a legitimate update may carry different bytes for the same
        // original file name, and a partial copy must never sit at the final path
        // (Slice 1B review round 2).
        let parent = target.parent().unwrap_or_else(|| Path::new("."));
        let temp_path = parent.join(format!(".ingest-publish-{token}"));
        if temp_path.exists() {
            // Stale residue of an interrupted earlier attempt with the same token.
            fs::remove_file(&temp_path)?;
        }
        let publish_result = (|| -> CoreResult<()> {
            match fs::hard_link(&spool_path, &temp_path) {
                Ok(()) => {}
                Err(_) => {
                    // Filesystems without hard-link support: verified streaming copy.
                    fs::copy(&spool_path, &temp_path)?;
                }
            }
            if !verify_path(&temp_path)? {
                return Err(CoreError::InvalidInput(format!(
                    "write verification failed for {}",
                    target.display()
                )));
            }
            fs::File::open(&temp_path)?.sync_all()?;
            fs::rename(&temp_path, target)?;
            Ok(())
        })();
        if publish_result.is_err() {
            // Only the private temp file is cleaned up; any previously verified original
            // and the retry-capable spool stay untouched.
            let _ = fs::remove_file(&temp_path);
        }
        publish_result
    }

    /// Releases a staging entry after the ingest that persisted it has fully committed.
    /// Best-effort: failures are reclaimed by TTL and startup sweeps (Slice 1B).
    fn consume_staged_asset_after_commit(&mut self, token: &str) {
        let _ = self.discard_ingest_asset(token);
    }

    /// Reads a staged SVG spool, validates UTF-8, sanitizes active content, and verifies
    /// safety before anything is persisted (REQ-INGEST-04, Slice 1B).
    fn read_staged_sanitized_svg(&self, token: &str) -> CoreResult<Vec<u8>> {
        let meta = self.staged_ingest_assets.get(token).ok_or_else(|| {
            CoreError::InvalidInput(format!("staged ingest asset not found: {token}"))
        })?;
        if meta.received != meta.declared_size {
            return Err(CoreError::InvalidInput(format!(
                "staged ingest asset incomplete: {} of {} bytes received",
                meta.received, meta.declared_size
            )));
        }
        let spool_path = self.safe_join(&meta.rel_path)?;
        let raw = fs::read(&spool_path)?;
        crate::svg::sanitize_svg_bytes(&raw)
    }

    /// Metadata-only duplicate lookup used by the ingest probe so duplicate checks do not
    /// require transferring original bytes (ADR-07, Slice 1B). Only real web URLs dedup:
    /// the synthetic `file:///local/<name>` key of local imports is name-only, so two
    /// different files sharing a name must never collapse into one (Slice 1F-1).
    pub fn check_clip_duplicate(&self, url: &str) -> CoreResult<Option<(String, ClipItem)>> {
        let canonical = normalize_canonical_url(url);
        if canonical.is_empty() || !is_web_canonical_url(&canonical) {
            return Ok(None);
        }
        Ok(self
            .state
            .find_active_by_canonical_url(&canonical)?
            .map(|item| (canonical, item)))
    }

    /// Manual URL / local file ingest with ADR-07 duplicate URL detection & non-destructive update.
    pub fn ingest_clip(
        &mut self,
        input: &IngestClipInput,
        now_iso: &str,
    ) -> CoreResult<IngestClipResult> {
        // Expired staged assets must never be persisted: sweep before the token lookup so
        // a transfer whose TTL has lapsed is rejected rather than saved as-is (Slice 1B
        // human review).
        self.sweep_expired_ingest_assets()?;
        // Slice 1B: staged assets are looked up without consuming; the token is consumed
        // only when the original bytes are actually persisted (never on duplicate detection
        // or failure), so retries do not require re-transfer.
        let staged_token = input.asset_token.clone();
        let has_staged_asset = if let Some(token) = staged_token.as_deref() {
            let Some(meta) = self.staged_ingest_assets.get(token) else {
                return Err(CoreError::InvalidInput(format!(
                    "staged ingest asset not found: {token}"
                )));
            };
            // Completeness is validated up front so a truncated transfer never produces
            // partial payload writes (Slice 1B).
            if meta.received != meta.declared_size {
                return Err(CoreError::InvalidInput(format!(
                    "staged ingest asset incomplete: {} of {} bytes received",
                    meta.received, meta.declared_size
                )));
            }
            true
        } else {
            false
        };
        let staged_declared_size = staged_token
            .as_deref()
            .and_then(|token| self.staged_ingest_assets.get(token))
            .map(|meta| meta.declared_size);
        // SVG payloads are validated and sanitized up front so a rejection never leaves
        // partial payload writes behind (REQ-INGEST-04, Slice 1B).
        let is_svg = crate::svg::is_svg_file_name(input.file_name.as_deref());
        let sanitized_svg_asset: Option<Vec<u8>> = if is_svg && has_staged_asset {
            Some(self.read_staged_sanitized_svg(staged_token.as_deref().expect("token checked"))?)
        } else {
            None
        };
        let sanitized_svg_html: Option<String> = if is_svg {
            match input.original_html.as_deref() {
                Some(html) if !html.is_empty() => Some(crate::svg::sanitize_svg_str(html)?),
                _ => None,
            }
        } else {
            None
        };
        // Set when this ingest actually writes the staged asset into the clip payload; the
        // token is released only after the whole ingest commits (Slice 1B review).
        let mut asset_persisted = false;
        // Rolls back freshly published files when the create fails before the
        // catalog commit: every target is new, so rollback means deletion (Slice 2A).
        let mut create_guard = OriginalBackupGuard::default();
        let canonical = normalize_canonical_url(&input.url);
        let settings = self.state.get_app_settings()?;
        let max_bytes = u64::from(settings.max_import_size_mb) * 1024 * 1024;
        let size_bytes = input.size_bytes.unwrap_or_else(|| {
            input
                .body
                .as_deref()
                .map_or(0, |b| b.len() as u64)
                .max(input.original_html.as_deref().map_or(0, |h| h.len() as u64))
                .max(staged_declared_size.unwrap_or(0))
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
            && is_web_canonical_url(&canonical)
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
                    let has_payload = !body.is_empty()
                        || input
                            .original_html
                            .as_deref()
                            .is_some_and(|html| !html.is_empty())
                        || has_staged_asset;
                    let store_payload = !link_only && has_payload;
                    let mut next_path = existing.path.clone();
                    let mut next_link_only = existing.link_only.unwrap_or(false);
                    let promotes_link_only = store_payload
                        && (existing.path.is_empty() || existing.link_only.unwrap_or(false));
                    let mut promotion_journal = None;
                    // Overwriting the existing original must not lose it when the update
                    // fails before the catalog commit completes (Slice 1B final review).
                    let mut backup_guard = OriginalBackupGuard::default();

                    if store_payload {
                        if next_path.is_empty() {
                            let stem = existing
                                .file_stem
                                .clone()
                                .filter(|s| !s.is_empty())
                                .unwrap_or_else(|| {
                                    let slug = sanitize_slug(&existing.title);
                                    if slug.is_empty() {
                                        existing.id.clone()
                                    } else {
                                        slug
                                    }
                                });
                            let date_part = if existing.saved.len() == 10 {
                                existing.saved.as_str()
                            } else {
                                now_iso.get(..10).unwrap_or("2026-12-15")
                            };
                            next_path = Self::clip_rel_path(date_part, &existing.id, &stem);
                        }
                        if promotes_link_only {
                            promotion_journal = Some(
                                self.begin_link_only_promotion(&existing, &next_path, now_iso)?,
                            );
                        }
                        let item_dir = self.safe_join(&next_path)?;
                        fs::create_dir_all(&item_dir)?;
                        if !body.is_empty() {
                            let article_target = item_dir.join("article.md");
                            self.backup_overwrite_target(&mut backup_guard, &article_target)?;
                            self.write_bytes_verified(&article_target, body.as_bytes())?;
                        }
                        let asset_covers_html_target = staged_token.is_some()
                            && item_dir.join(original_file_name(input))
                                == item_dir.join("original.html");
                        if let Some(ref html) = input.original_html
                            && !html.is_empty()
                            && !asset_covers_html_target
                        {
                            let html_out = sanitized_svg_html.as_deref().unwrap_or(html);
                            let html_target = item_dir.join("original.html");
                            self.backup_overwrite_target(&mut backup_guard, &html_target)?;
                            self.write_bytes_verified(&html_target, html_out.as_bytes())?;
                        }
                        if let Some(token) = staged_token.as_deref() {
                            let asset_target = item_dir.join(original_file_name(input));
                            // Covers both the staged-binary publish and the sanitized SVG
                            // write below: whichever path overwrites the original, the
                            // previous bytes stay recoverable until the catalog commits.
                            self.backup_overwrite_target(&mut backup_guard, &asset_target)?;
                            if let Some(ref sanitized) = sanitized_svg_asset {
                                self.write_bytes_verified(&asset_target, sanitized)?;
                            } else {
                                self.persist_staged_binary(token, &asset_target)?;
                            }
                            asset_persisted = true;
                        }
                        next_link_only = false;
                    }

                    let next_title = if input.title.trim().is_empty() {
                        existing.title.clone()
                    } else {
                        input.title.trim().to_string()
                    };
                    let next_excerpt = input
                        .excerpt
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .map(ToOwned::to_owned)
                        .unwrap_or_else(|| {
                            if body.is_empty() {
                                existing.excerpt.clone()
                            } else {
                                build_excerpt(body)
                            }
                        });

                    let mut records = self.read_catalog_records()?;
                    let mut rec =
                        if let Some(pos) = records.iter().position(|r| r.id == existing.id) {
                            records.remove(pos)
                        } else {
                            self.catalog_record_from_item(&existing, now_iso)?
                        };
                    let next_size_bytes = if input.size_bytes.is_some() || has_payload {
                        size_bytes
                    } else {
                        rec.size_bytes
                    };
                    rec.title = next_title;
                    rec.excerpt = next_excerpt;
                    rec.size_bytes = next_size_bytes;
                    rec.updated_at = now_iso.to_string();
                    rec.path = next_path;
                    rec.link_only = next_link_only;
                    if input.format == ClipFormat::Image && asset_persisted {
                        rec.cover_path = Some(original_file_name(input));
                    }
                    if let Some(ref journal) = promotion_journal {
                        self.refresh_link_only_promotion_staging(&existing, journal, now_iso)?;
                    }
                    self.write_catalog_upsert(&rec)?;
                    // The catalog commit is the point of no return: release the backup
                    // immediately after it and BEFORE the state projection, so a later
                    // projection/index failure can never resurrect pre-update bytes
                    // underneath the committed-new catalog meta (Slice 2A).
                    backup_guard.commit();
                    // REQ-SYNC-04: a duplicate-update is user-authored content mutation —
                    // the upsert signal rides the same transaction as the projection.
                    self.state.project_catalog_with_item_outbox(
                        std::slice::from_ref(&rec),
                        std::slice::from_ref(&existing.id),
                    )?;
                    if let Some(ref journal) = promotion_journal {
                        let projected_journal =
                            self.record_link_only_promotion_projected(journal, now_iso)?;
                        self.finish_link_only_promotion(&projected_journal, now_iso)?;
                    }

                    if let Some(ref tags) = input.tags {
                        self.state.with_transaction(|tx| {
                            let mut any = false;
                            for tag in tags {
                                let cleaned = tag.trim();
                                if cleaned.is_empty() {
                                    continue;
                                }
                                crate::state::bulk_add_tag_tx(
                                    tx,
                                    std::slice::from_ref(&existing.id),
                                    cleaned,
                                )?;
                                any = true;
                            }
                            if any {
                                crate::sync_store::enqueue_item_outbox_tx(
                                    tx,
                                    &existing.id,
                                    crate::sync_store::OutboxOp::Upsert,
                                    now_iso,
                                )?;
                            }
                            Ok(())
                        })?;
                    }
                    self.sync_item_index(&existing.id)?;
                    if let Some(ref journal) = promotion_journal {
                        self.retire_link_only_promotion_journal(journal)?;
                    }
                    let refreshed = self
                        .get_item(&existing.id)?
                        .ok_or_else(|| CoreError::NotFound(existing.id.clone()))?;
                    self.content_item_ids_since_baseline
                        .insert(existing.id.clone());
                    if asset_persisted && let Some(token) = staged_token.as_deref() {
                        self.consume_staged_asset_after_commit(token);
                    }
                    self.persist_workspace_state_mirror()?;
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
        // Same-second same-name local imports hash to the same suffix, so allocation must
        // re-hash until the id collides with neither an existing item row (trashed included)
        // nor an existing clip directory (Devin 5048773202).
        let slug = sanitize_slug(if input.title.trim().is_empty() {
            "clip"
        } else {
            input.title.trim()
        });
        let mut attempt = 0_u32;
        let id = loop {
            let entropy = if attempt == 0 {
                entropy.clone()
            } else {
                hash_text_deterministic(&format!("{entropy}|{attempt}"))
            };
            let suffix = &entropy[..4];
            let candidate = format!("wc-{yyyy}{mm}{dd}-{hhmm}-{suffix}");
            let dir_taken = self
                .safe_join(&format!("clips/{yyyy}/{mm}/{dd}/{candidate}-{slug}"))
                .map(|p| p.exists())
                .unwrap_or(true);
            if !dir_taken && self.state.get_item_including_trashed(&candidate)?.is_none() {
                break candidate;
            }
            attempt += 1;
        };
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
                let article_target = item_dir.join("article.md");
                self.backup_overwrite_target(&mut create_guard, &article_target)?;
                self.write_bytes_verified(&article_target, body.as_bytes())?;
            }
            let asset_covers_html_target = staged_token.is_some()
                && item_dir.join(original_file_name(input)) == item_dir.join("original.html");
            if let Some(ref html) = input.original_html
                && !html.is_empty()
                && !asset_covers_html_target
            {
                let html_out = sanitized_svg_html.as_deref().unwrap_or(html);
                let html_target = item_dir.join("original.html");
                self.backup_overwrite_target(&mut create_guard, &html_target)?;
                self.write_bytes_verified(&html_target, html_out.as_bytes())?;
            }
            if let Some(token) = staged_token.as_deref() {
                let asset_target = item_dir.join(original_file_name(input));
                self.backup_overwrite_target(&mut create_guard, &asset_target)?;
                if let Some(ref sanitized) = sanitized_svg_asset {
                    self.write_bytes_verified(&asset_target, sanitized)?;
                } else {
                    self.persist_staged_binary(token, &asset_target)?;
                }
                asset_persisted = true;
            }
        }

        let title = if input.title.trim().is_empty() {
            input.url.trim().to_string()
        } else {
            input.title.trim().to_string()
        };
        let host = extract_host(&input.url);
        // REQ-DOC-03c (Slice 1F-1): a persisted image original is the displayable cover
        // asset — register its clip-relative file name so the Desktop image stage can
        // resolve it through the `webclip-clip://` protocol.
        let cover_path = if input.format == ClipFormat::Image && asset_persisted {
            Some(original_file_name(input))
        } else {
            None
        };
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
            cover_path,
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
        // Point of no return: a projection/index failure after this line must not
        // delete the freshly committed originals (Slice 2A).
        create_guard.commit();
        // REQ-SYNC-04: interactive ingest is the primary creation vector — the upsert
        // signal commits atomically with the projection itself.
        self.state
            .project_catalog_with_item_outbox(&[rec], std::slice::from_ref(&id))?;

        if let Some(ref col) = input.collection
            && !col.trim().is_empty()
        {
            self.move_items_to_collection(std::slice::from_ref(&id), col)?;
        }
        if let Some(ref tags) = input.tags {
            self.state.with_transaction(|tx| {
                let mut any = false;
                for tag in tags {
                    let cleaned = tag.trim();
                    if cleaned.is_empty() {
                        continue;
                    }
                    crate::state::bulk_add_tag_tx(tx, std::slice::from_ref(&id), cleaned)?;
                    any = true;
                }
                if any {
                    crate::sync_store::enqueue_item_outbox_tx(
                        tx,
                        &id,
                        crate::sync_store::OutboxOp::Upsert,
                        now_iso,
                    )?;
                }
                Ok(())
            })?;
        }

        self.sync_item_index(&id)?;
        let created = self
            .get_item(&id)?
            .ok_or_else(|| CoreError::NotFound("failed to read ingested clip".into()))?;
        if asset_persisted && let Some(token) = staged_token.as_deref() {
            self.consume_staged_asset_after_commit(token);
        }
        self.persist_workspace_state_mirror()?;
        Ok(IngestClipResult {
            status: "created".into(),
            item: created,
            canonical_url: canonical,
            warning,
        })
    }

    /// Checks whether `<file_stem>_note.md` on disk changed externally relative to `last_known_hash` (ADR-09).
    pub fn check_external_note_change(
        &mut self,
        item_id: &str,
        last_known_hash: &str,
    ) -> CoreResult<ExternalNoteChange> {
        let disk_note = self.get_note(item_id)?;
        let disk_hash = hash_text_deterministic(&disk_note);
        let changed = !last_known_hash.is_empty() && disk_hash != last_known_hash;
        if changed {
            // Capture the lazy session-start baseline BEFORE rewriting `has_note`: after
            // the rewrite the database no longer reflects startup state, and a later
            // capture would mistake an externally deleted legacy note for an always-empty
            // one instead of staying conflict-safe (Slice 1C final review).
            if let Some(item) = self.state.get_item_including_trashed(item_id)? {
                let pre_rewrite_has_note = self.state.get_item_has_note(item_id)?;
                self.capture_note_baseline_before_mutation(&item, pre_rewrite_has_note)?;
            }
            self.state
                .set_item_has_note(item_id, !disk_note.trim().is_empty())?;
            self.sync_item_index(item_id)?;
        }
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
        // Refuse symlinked canonical targets unconditionally — whether the file itself
        // or any parent directory is a symlink, and whether or not the target already
        // exists (SEC review: an existing symlink otherwise passed through untouched
        // and was handed back to the caller as a trusted workspace path).
        self.ensure_no_symlinked_workspace_path(&path)?;
        // TD-12: link-only quotations migrate non-destructively from the pre-TD-12
        // compatibility location. When the canonical `quotes/<id>/` file is absent
        // but a workspace-internal, non-symlink legacy `notes/<id>/` file exists, its
        // bytes are atomically copied with read-back verification and the legacy file
        // is retired only after the copy verified — never overwritten if the
        // canonical file already exists, never replaced by an empty template.
        // Retirement renames into the safety archive and re-verifies the moved bytes,
        // so content an external editor wrote during the migration window is
        // preserved as a conflict copy instead of being lost.
        let mut migrated = false;
        if kind == "quotation"
            && !path.exists()
            && (item.path.is_empty() || item.link_only.unwrap_or(false))
        {
            let stem = Self::annotation_file_stem(&item);
            let legacy_path = self.safe_join(&format!(
                "notes/{}/{}",
                item.id,
                CompanionAnnotationKind::Quotation.file_name(&stem)
            ))?;
            migrated = self.migrate_legacy_quotation_to_canonical_with_hook(
                &item,
                &path,
                &legacy_path,
                &current_iso_timestamp(),
                None,
            )?;
        }
        if !migrated && !path.exists() {
            let initial = if kind == "quotation" {
                format!("# {}_quotation\n\n", item.title)
            } else {
                format_note_for_disk(&item.title, "")
            };
            self.ensure_no_symlinked_workspace_path(&path)?;
            write_text_atomic(&path, &initial)?;
            if kind != "quotation" {
                // Persist the exact file-state triple so the recreated file is recognized
                // as app-managed — but ONLY for a genuinely fresh note. When the file is
                // being recreated after an external deletion, the stored non-empty hash
                // (or a legacy `has_note` without a triple) is the conflict-detection
                // anchor and must survive: overwriting it with the empty hash would
                // rebase the original content onto an empty baseline (Slice 1C review).
                let empty_hash = hash_text_deterministic("");
                let existing = self.state.get_item_note_meta(item_id).ok().flatten();
                let anchors_original = existing
                    .as_ref()
                    .is_some_and(|meta| meta.hash != empty_hash)
                    || self.state.get_item_has_note(item_id).unwrap_or(false);
                if !anchors_original {
                    let (size, mtime) = match fs::symlink_metadata(&path).ok() {
                        Some(meta) => (Some(meta.len()), Some(mtime_ns(&meta))),
                        None => (None, None),
                    };
                    let _ = self
                        .state
                        .set_item_note_meta(item_id, &empty_hash, size, mtime);
                }
            }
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
        let has_note = self.state.get_item_has_note(item_id)?;
        // Lazy baseline capture must happen BEFORE the write, while the pre-mutation
        // content is still on disk (Slice 1C).
        self.capture_note_baseline_before_mutation(&item, has_note)?;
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
        // Persist the exact file-state triple so external edits are detectable by stat
        // comparison regardless of filesystem timestamp granularity (Slice 1C). An empty
        // note means no file is expected on disk (`None` size/mtime).
        let written_hash = hash_text_deterministic(&cleaned);
        let (file_size, file_mtime) = if cleaned.is_empty() {
            (None, None)
        } else {
            match self
                .resolve_note_path(&item)?
                .and_then(|path| fs::symlink_metadata(&path).ok())
            {
                Some(meta) => (Some(meta.len()), Some(mtime_ns(&meta))),
                None => (None, None),
            }
        };
        // REQ-SYNC-04: has_note + note-meta + the note outbox entry commit atomically.
        // An emptied note still enqueues — push re-reads the companion file at send
        // time and propagates the deletion upstream.
        let has_note = !cleaned.is_empty();
        self.state.with_transaction(|tx| {
            crate::state::set_item_has_note_tx(tx, item_id, has_note)?;
            crate::state::set_item_note_meta_tx(tx, item_id, &written_hash, file_size, file_mtime)?;
            crate::sync_store::enqueue_note_outbox_tx(tx, item_id, "")?;
            Ok(())
        })?;
        self.sync_item_index(item_id)?;
        self.persist_workspace_state_mirror()?;
        Ok(())
    }

    /// Upserts a 12-color marker into `state.db`, atomically writes `<file_stem>_quotation.md`, and refreshes `index.db`.
    pub fn upsert_marker(&mut self, marker: &Marker) -> CoreResult<Marker> {
        let mut normalized = marker.clone();
        if self
            .state
            .get_marker_item_id(&marker.id)?
            .is_some_and(|owner_item_id| owner_item_id != marker.item_id)
        {
            normalized.id = self.collision_free_single_marker_id(&marker.id)?;
        }
        self.capture_marker_baseline_before_mutation(&normalized.item_id)?;
        let before_markers = self.state.get_markers(&normalized.item_id)?;
        // marker write + outbox entry atomically (REQ-SYNC-04)
        self.state.with_transaction(|tx| {
            crate::state::upsert_marker_tx(tx, &normalized)?;
            crate::sync_store::enqueue_marker_outbox_tx(
                tx,
                &normalized.id,
                crate::sync_store::OutboxOp::Upsert,
                "",
            )?;
            Ok(())
        })?;
        self.persist_quotation_file(&normalized.item_id, &before_markers)?;
        self.sync_item_index(&normalized.item_id)?;
        self.persist_workspace_state_mirror()?;
        Ok(normalized)
    }

    /// Deletes a single marker from `state.db`, atomically rewrites `<file_stem>_quotation.md`, and refreshes `index.db`.
    pub fn delete_marker(&mut self, item_id: &str, marker_id: &str) -> CoreResult<()> {
        self.capture_marker_baseline_before_mutation(item_id)?;
        let before_markers = self.state.get_markers(item_id)?;
        // REQ-SYNC-04: deletion and its purge entry commit atomically. The pre-delete
        // snapshot (remote highlight id + owning item url) is captured inside the same
        // transaction — after the DELETE the row can no longer supply it. Markers have
        // no trash lifecycle: deletion maps to permanent remote removal (`purge`).
        self.state.with_transaction(|tx| {
            let snap: Option<(Option<String>, String)> = tx
                .query_row(
                    "SELECT m.raindrop_highlight_id, i.url FROM markers m JOIN items i ON i.id = m.item_id WHERE m.item_id = ?1 AND m.id = ?2",
                    rusqlite::params![item_id, marker_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            crate::state::delete_marker_tx(tx, item_id, marker_id)?;
            if let Some((raindrop_highlight_id, url)) = snap {
                crate::sync_store::enqueue_marker_purge_tx(
                    tx,
                    marker_id,
                    item_id,
                    &url,
                    raindrop_highlight_id.as_deref(),
                    "",
                )?;
            }
            Ok(())
        })?;
        self.persist_quotation_file(item_id, &before_markers)?;
        self.sync_item_index(item_id)?;
        self.persist_workspace_state_mirror()?;
        Ok(())
    }

    /// Atomically replaces all markers for an item (used by 20-step Undo restoration).
    pub fn replace_markers(
        &mut self,
        item_id: &str,
        markers: &[Marker],
    ) -> CoreResult<Vec<Marker>> {
        let mut normalized = markers.to_vec();
        self.capture_marker_baseline_before_mutation(item_id)?;
        self.uniquify_adopted_marker_ids(item_id, &mut normalized)?;
        let before_markers = self.state.get_markers(item_id)?;
        // REQ-SYNC-04: the atomic replacement carries its outbox entries in the same
        // transaction — upserts for the surviving set, purges for ids present before
        // but absent now (undo-restoration never silently strands remote highlights).
        let before_ids: HashSet<String> = before_markers.iter().map(|m| m.id.clone()).collect();
        // dropped rows cannot supply their own purge payload after deletion — capture
        // the owning item's url up front (the enqueue boundary skips file:// items)
        let item_url = self
            .state
            .get_item_including_trashed(item_id)?
            .map(|item| item.url)
            .unwrap_or_default();
        self.state.with_transaction(|tx| {
            // Capture remote ids of ALL pre-existing markers inside the transaction
            // before replacement: dropped rows cannot supply their purge payload after
            // deletion, and the remote highlight id is what upstream deletion needs.
            let mut pre_remote: std::collections::HashMap<String, String> =
                std::collections::HashMap::new();
            {
                let mut stmt = tx.prepare(
                    "SELECT id, raindrop_highlight_id FROM markers WHERE item_id = ?1 AND raindrop_highlight_id IS NOT NULL AND raindrop_highlight_id != ''",
                )?;
                let rows = stmt.query_map(rusqlite::params![item_id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })?;
                for row in rows {
                    let (id, remote) = row?;
                    pre_remote.insert(id, remote);
                }
            }
            crate::state::replace_markers_tx(tx, item_id, &normalized)?;
            let after_ids: HashSet<String> = normalized.iter().map(|m| m.id.clone()).collect();
            for m in &normalized {
                crate::sync_store::enqueue_marker_outbox_tx(
                    tx,
                    &m.id,
                    crate::sync_store::OutboxOp::Upsert,
                    "",
                )?;
            }
            for dropped in before_ids.difference(&after_ids) {
                crate::sync_store::enqueue_marker_purge_tx(
                    tx,
                    dropped,
                    item_id,
                    &item_url,
                    pre_remote.get(dropped).map(String::as_str),
                    "",
                )?;
            }
            Ok(())
        })?;
        let updated = self.state.get_markers(item_id)?;
        self.persist_quotation_file(item_id, &before_markers)?;
        self.sync_item_index(item_id)?;
        self.persist_workspace_state_mirror()?;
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

    pub(crate) fn read_catalog_records(&self) -> CoreResult<Vec<CatalogRecord>> {
        read_catalog_jsonl(&self.root.join("catalog.jsonl"))
    }

    fn write_catalog_records(&self, records: &[CatalogRecord]) -> CoreResult<()> {
        write_catalog_jsonl_atomic(&self.root.join("catalog.jsonl"), records)
    }

    /// Writes the content authority (`catalog.jsonl`) without projecting (REQ-DATA-01/03).
    pub(crate) fn write_catalog_upsert(&self, rec: &CatalogRecord) -> CoreResult<()> {
        let mut records = self.read_catalog_records()?;
        if let Some(pos) = records.iter().position(|r| r.id == rec.id) {
            records[pos] = rec.clone();
        } else {
            records.push(rec.clone());
        }
        self.write_catalog_records(&records)
    }

    /// Writes the content authority first, then re-projects that same record into `state.db` (REQ-DATA-01/03).
    /// `item_outbox_ids` ride inside the same SQLite transaction so the mutation and
    /// its sync outbox entries commit or roll back together (REQ-SYNC-04).
    fn upsert_catalog_record_and_project(
        &mut self,
        rec: CatalogRecord,
        item_outbox_ids: &[String],
    ) -> CoreResult<()> {
        self.write_catalog_upsert(&rec)?;
        self.state
            .project_catalog_with_item_outbox(&[rec], item_outbox_ids)?;
        Ok(())
    }

    fn catalog_record_from_item(
        &self,
        item: &ClipItem,
        now_iso: &str,
    ) -> CoreResult<CatalogRecord> {
        let children = if item.format == crate::model::ClipFormat::Bundle {
            self.state
                .get_bundle_children(&item.id)?
                .iter()
                .map(Self::catalog_child_from_bundle_child)
                .collect()
        } else {
            Vec::new()
        };
        let size_bytes = children.iter().map(|c| c.size_bytes).sum();
        Ok(CatalogRecord {
            schema: 1,
            id: item.id.clone(),
            title: item.title.clone(),
            url: item.url.clone(),
            host: item.host.clone(),
            format: item.format,
            path: item.path.clone(),
            file_stem: item
                .file_stem
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| item.id.clone()),
            saved_at: Self::item_date_to_iso(&item.saved, now_iso),
            updated_at: Self::item_date_to_iso(&item.updated, now_iso),
            size_bytes,
            excerpt: item.excerpt.clone(),
            cover_url: item.cover_url.clone(),
            cover_path: item.cover_path.clone(),
            link_only: item.link_only.unwrap_or(false),
            pages: item.pages,
            duration_sec: None,
            dimensions: item.dimensions.clone(),
            children,
        })
    }

    fn catalog_child_from_bundle_child(child: &BundleChild) -> CatalogBundleChild {
        CatalogBundleChild {
            id: child.id.clone(),
            title: child.title.clone(),
            url: child.url.clone(),
            host: child.host.clone(),
            file_rel_path: child.file_rel_path.clone(),
            saved_at: Self::item_date_to_iso(&child.saved, "1970-01-01T00:00:00Z"),
            updated_at: Self::item_date_to_iso(&child.updated, "1970-01-01T00:00:00Z"),
            size_bytes: child.size_bytes,
            excerpt: child.excerpt.clone(),
            headings: child.headings.clone(),
        }
    }

    fn item_date_to_iso(date: &str, fallback: &str) -> String {
        if date.len() == 10 {
            format!("{date}T00:00:00Z")
        } else if date.is_empty() {
            fallback.to_string()
        } else {
            date.to_string()
        }
    }

    fn clip_rel_path(date_part: &str, item_id: &str, file_stem: &str) -> String {
        let ymd: Vec<&str> = date_part.split('-').collect();
        let (yyyy, mm, dd) = (
            ymd.first().copied().unwrap_or("2026"),
            ymd.get(1).copied().unwrap_or("12"),
            ymd.get(2).copied().unwrap_or("15"),
        );
        format!("clips/{yyyy}/{mm}/{dd}/{item_id}-{file_stem}/")
    }

    /// TD-12: true when on-disk quotation bytes carry nothing beyond what the app
    /// itself would have generated from the pre-mutation marker state. With no
    /// markers the acceptable forms are the empty serialization, an empty or
    /// whitespace-only file, and the `ensure_companion_file` empty template —
    /// anything else is external, SQLite-unreflected content that must be preserved.
    fn quotation_bytes_match_before_projection(
        title: &str,
        before_markers: &[Marker],
        bytes: &[u8],
    ) -> bool {
        if bytes == serialize_quotation_markdown(title, before_markers).as_bytes() {
            return true;
        }
        if before_markers.is_empty() {
            if bytes.iter().all(|byte| byte.is_ascii_whitespace()) {
                return true;
            }
            if bytes == format!("# {title}_quotation\n\n").as_bytes() {
                return true;
            }
        }
        false
    }

    /// TD-12: preserves bytes the app never generated into
    /// `<stem>_quotation.conflict-<ts>.md` inside the canonical quotation directory.
    /// Identical bytes already resting in any conflict copy are not duplicated.
    fn preserve_unreflected_quotation_copy(
        &self,
        canonical_dir: &Path,
        file_stem: &str,
        bytes: &[u8],
        now_iso: &str,
    ) -> CoreResult<()> {
        let prefix = format!("{file_stem}_quotation.conflict-");
        if canonical_dir.is_dir() {
            for entry in fs::read_dir(canonical_dir)? {
                let entry = entry?;
                if !entry.file_type()?.is_file() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.starts_with(&prefix)
                    && self.is_safe_workspace_regular_file(&entry.path())
                    && fs::read(entry.path())? == bytes
                {
                    return Ok(());
                }
            }
        }
        fs::create_dir_all(canonical_dir)?;
        let stamp = now_iso.replace([':', '.'], "-");
        for attempt in 0..100usize {
            let suffix = if attempt == 0 {
                stamp.clone()
            } else {
                format!("{stamp}-{attempt}")
            };
            let conflict_path = canonical_dir.join(format!("{prefix}{suffix}.md"));
            if conflict_path.exists() {
                if self.is_safe_workspace_regular_file(&conflict_path)
                    && fs::read(&conflict_path)? == bytes
                {
                    return Ok(());
                }
                continue;
            }
            self.write_bytes_verified(&conflict_path, bytes)?;
            return Ok(());
        }
        Err(CoreError::InvalidInput(format!(
            "could not allocate a quotation conflict filename in {}",
            canonical_dir.display()
        )))
    }

    /// TD-12: atomically renames a quotation file into the safety archive (the same
    /// `.webclip-migrations` location `purge_items` already removes) and returns the
    /// actual post-move bytes. Renaming instead of deleting-in-place closes the
    /// TOCTOU window against an external editor saving in between: whatever bytes
    /// were truly moved are what the caller verifies. A file recreated at the source
    /// path after the rename is never touched.
    fn archive_quotation_file_with_hook(
        &self,
        item_id: &str,
        path: &Path,
        now_iso: &str,
        pre_rename_hook: Option<fn(&Path)>,
    ) -> CoreResult<Option<Vec<u8>>> {
        if !self.is_safe_workspace_regular_file(path) {
            return Ok(None);
        }
        if let Some(hook) = pre_rename_hook {
            hook(path);
        }
        let archive_path = self.annotation_archive_path(item_id, path, now_iso)?;
        match fs::rename(path, &archive_path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        }
        let archived_metadata = fs::symlink_metadata(&archive_path)?;
        if archived_metadata.file_type().is_symlink() {
            // A last-moment symlink swap never grants access to its target; the moved
            // symlink itself stays in the safety archive without being followed.
            return Ok(None);
        }
        Ok(Some(fs::read(&archive_path)?))
    }

    /// TD-12: preserves any SQLite-unreflected bytes of the quotation file at `path`
    /// as a conflict copy and then retires the file into the safety archive. The
    /// post-move bytes are verified as well, so content written by an external
    /// editor during the retirement window is preserved too (deduplicated when
    /// identical to what was already preserved).
    fn preserve_then_archive_quotation(
        &self,
        request: QuotationRetireRequest<'_, '_>,
    ) -> CoreResult<()> {
        let QuotationRetireRequest {
            item_id,
            path,
            canonical_dir,
            file_stem,
            title,
            before_markers,
            now_iso,
        } = request;
        if !self.is_safe_workspace_regular_file(path) {
            return Ok(());
        }
        let existing = fs::read(path)?;
        if !Self::quotation_bytes_match_before_projection(title, before_markers, &existing) {
            self.preserve_unreflected_quotation_copy(canonical_dir, file_stem, &existing, now_iso)?;
        }
        if let Some(archived) =
            self.archive_quotation_file_with_hook(item_id, path, now_iso, None)?
            && !Self::quotation_bytes_match_before_projection(title, before_markers, &archived)
        {
            self.preserve_unreflected_quotation_copy(canonical_dir, file_stem, &archived, now_iso)?;
        }
        Ok(())
    }

    /// TD-12: migrates a legacy-only quotation byte-for-byte into the canonical
    /// location and retires the legacy file through the safety archive. Bytes an
    /// external editor wrote during the retirement window diverge from the migrated
    /// copy and are preserved as a conflict copy in the canonical directory; a file
    /// recreated at the legacy path afterwards is never touched.
    fn migrate_legacy_quotation_to_canonical_with_hook(
        &self,
        item: &ClipItem,
        canonical_path: &Path,
        legacy_path: &Path,
        now_iso: &str,
        pre_retire_hook: Option<fn(&Path)>,
    ) -> CoreResult<bool> {
        // Never overwrite an existing canonical file, and never read an unsafe legacy path.
        if canonical_path.exists()
            || legacy_path == canonical_path
            || !self.is_safe_workspace_regular_file(legacy_path)
        {
            return Ok(false);
        }
        let stem = Self::annotation_file_stem(item);
        let legacy_bytes = fs::read(legacy_path)?;
        self.write_bytes_verified(canonical_path, &legacy_bytes)?;
        if let Some(archived) =
            self.archive_quotation_file_with_hook(&item.id, legacy_path, now_iso, pre_retire_hook)?
            && archived != legacy_bytes
        {
            let Some(canonical_dir) = canonical_path.parent() else {
                return Err(CoreError::InvalidInput(
                    "canonical quotation path has no parent directory".into(),
                ));
            };
            self.preserve_unreflected_quotation_copy(canonical_dir, &stem, &archived, now_iso)?;
        }
        Ok(true)
    }

    fn persist_quotation_file(&self, item_id: &str, before_markers: &[Marker]) -> CoreResult<()> {
        let Some(item) = self.state.get_item_including_trashed(item_id)? else {
            return Ok(());
        };
        let Some(q_path) = self.resolve_quotation_path(&item)? else {
            return Ok(());
        };
        // TD-12: the same-stem pre-TD-12 compatibility location. Only this exact
        // `_quotation.md` file is ever retired/removed — `_note.md` companions and
        // unrelated files in the same directory are never touched. The cleanup applies
        // to link-only items only: once an item is promoted, anything re-created in
        // `notes/<id>/` belongs to the 1A rescue/conflict-preservation machinery.
        let stem = Self::annotation_file_stem(&item);
        let legacy_path = self.safe_join(&format!(
            "notes/{}/{}",
            item.id,
            CompanionAnnotationKind::Quotation.file_name(&stem)
        ))?;
        let is_link_only = item.path.is_empty() || item.link_only.unwrap_or(false);
        let Some(canonical_dir) = q_path.parent() else {
            return Err(CoreError::InvalidInput(
                "canonical quotation path has no parent directory".into(),
            ));
        };
        let canonical_dir = canonical_dir.to_path_buf();
        let now_iso = current_iso_timestamp();
        let markers = self.state.get_markers(item_id)?;
        if markers.is_empty() {
            // Unsafe (symlinked) paths are skipped rather than followed: removing
            // through a symlinked parent could destroy workspace-external files.
            // Bytes the app never generated (external edits never reflected into
            // SQLite) are preserved as conflict copies before retirement.
            self.preserve_then_archive_quotation(QuotationRetireRequest {
                item_id: &item.id,
                path: &q_path,
                canonical_dir: &canonical_dir,
                file_stem: &stem,
                title: &item.title,
                before_markers,
                now_iso: &now_iso,
            })?;
            if is_link_only && legacy_path != q_path {
                self.preserve_then_archive_quotation(QuotationRetireRequest {
                    item_id: &item.id,
                    path: &legacy_path,
                    canonical_dir: &canonical_dir,
                    file_stem: &stem,
                    title: &item.title,
                    before_markers,
                    now_iso: &now_iso,
                })?;
            }
        } else {
            // Preserve SQLite-unreflected bytes before overwriting: the canonical
            // file normally holds exactly the pre-mutation projection, so clean
            // flows never produce conflict copies.
            if self.is_safe_workspace_regular_file(&q_path) {
                let existing = fs::read(&q_path)?;
                if !Self::quotation_bytes_match_before_projection(
                    &item.title,
                    before_markers,
                    &existing,
                ) {
                    self.preserve_unreflected_quotation_copy(
                        &canonical_dir,
                        &stem,
                        &existing,
                        &now_iso,
                    )?;
                }
            }
            let md = serialize_quotation_markdown(&item.title, &markers);
            self.ensure_no_symlinked_workspace_path(&q_path)?;
            write_text_atomic(&q_path, &md)?;
            // Retire the legacy compatibility file only after the canonical write
            // succeeded. A write failure must never delete the last on-disk copy —
            // and retirement prevents stale legacy bytes from surfacing as false
            // conflicts during a later link-only promotion (TD-12).
            if is_link_only && legacy_path != q_path {
                self.preserve_then_archive_quotation(QuotationRetireRequest {
                    item_id: &item.id,
                    path: &legacy_path,
                    canonical_dir: &canonical_dir,
                    file_stem: &stem,
                    title: &item.title,
                    before_markers,
                    now_iso: &now_iso,
                })?;
            }
        }
        Ok(())
    }

    fn build_index_document(&self, item_id: &str) -> CoreResult<Option<IndexDocument>> {
        let note = self.get_note(item_id)?;
        self.build_index_document_with_note(item_id, note)
    }

    fn build_index_document_with_note(
        &self,
        item_id: &str,
        note: String,
    ) -> CoreResult<Option<IndexDocument>> {
        // The index mirrors every non-purged item, trashed ones included (Slice 2B):
        // trashing never removes the document on the incremental path, so building
        // documents for trashed items keeps rebuild output identical to the live
        // index — and trash-nav free-text search working. Only permanent deletion
        // drops documents. Normal search never leaks them because candidate rows are
        // filtered by `trashed_at` in state regardless of index hits.
        let Some(item) = self.state.get_item_including_trashed(item_id)? else {
            return Ok(None);
        };
        let body = self.read_item_body(&item).unwrap_or_default();
        Ok(Some(self.build_index_document_for_item(item, note, body)?))
    }

    fn build_index_document_for_item(
        &self,
        item: ClipItem,
        note: String,
        body: String,
    ) -> CoreResult<IndexDocument> {
        let markers = self.state.get_markers(&item.id)?;
        let quotes = markers
            .iter()
            .map(|m| match m.note.as_deref() {
                Some(n) if !n.trim().is_empty() => format!("{} {}", m.quote, n.trim()),
                _ => m.quote.clone(),
            })
            .collect::<Vec<_>>()
            .join("\n");
        let indexed_url = if item.host.is_empty()
            || normalize_search_text(&item.url).contains(&normalize_search_text(&item.host))
        {
            item.url
        } else {
            format!("{} {}", item.host, item.url)
        };
        Ok(IndexDocument {
            item_id: item.id,
            title: item.title,
            url: indexed_url,
            quotes,
            note,
            body,
            tags: item.tags.join(" "),
            excerpt: item.excerpt,
            content_hash: format!("v2a-{}-{}", item.updated, markers.len()),
        })
    }

    pub(crate) fn sync_item_index(&mut self, item_id: &str) -> CoreResult<()> {
        let Some(doc) = self.build_index_document(item_id)? else {
            return Ok(());
        };
        self.index_rebuild.mark_dirty(item_id);
        let _write_guard = self.index_rebuild.lock_index_write();
        self.index.upsert_document(&doc)
    }

    fn read_item_body(&self, item: &ClipItem) -> CoreResult<String> {
        if item.path.is_empty() {
            return Ok(String::new());
        }
        let candidate = self.safe_join(&item.path)?.join("article.md");
        // Same boundary rule as `get_note` / legacy image cover completion (Devin
        // review 5055882836): a symlinked `article.md` — or one under a symlinked
        // parent — must never have its workspace-external target read into memory,
        // returned as the item body, or indexed into search.
        if self.is_safe_workspace_regular_file(&candidate) {
            self.body_file_reads.set(self.body_file_reads.get() + 1);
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
            // TD-12: link-only quotations are canonically placed in `quotes/<id>/`.
            // `notes/<id>/<stem>_quotation.md` is the pre-TD-12 compatibility location,
            // still read/rescued by the promotion migration and non-destructively
            // migrated by `ensure_companion_file` / `persist_quotation_file`.
            let dir = self.safe_join(&format!("quotes/{}", item.id))?;
            return Ok(Some(dir.join(file_name)));
        }
        let dir = self.safe_join(&item.path)?;
        Ok(Some(dir.join(file_name)))
    }

    /// Rejects any `..` or absolute path escape outside the workspace root (REQ-INGEST-04).
    pub(crate) fn safe_join(&self, rel: &str) -> CoreResult<PathBuf> {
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

/// Workspace-rooted symlink walk shared by the `LibraryWorkspace` method and the
/// pre-construction open path (Slice 3.2C mirror read happens before `self` exists).
fn path_or_parent_is_symlink_within(root: &Path, path: &Path) -> bool {
    let mut current = Some(path);
    while let Some(candidate) = current {
        if candidate == root || !candidate.starts_with(root) {
            break;
        }
        if fs::symlink_metadata(candidate)
            .map(|metadata| metadata.file_type().is_symlink())
            .unwrap_or(false)
        {
            return true;
        }
        current = candidate.parent();
    }
    false
}

fn is_regular_file_no_symlink(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|metadata| metadata.file_type().is_file())
        .unwrap_or(false)
}

fn current_iso_timestamp() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + i64::from(m <= 2);
    let rem = secs.rem_euclid(86_400);
    let h = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;
    format!("{year:04}-{m:02}-{d:02}T{h:02}:{min:02}:{sec:02}Z")
}

/// ADR-07 duplicate detection applies to real web URLs only. The synthetic
/// `file:///local/<name>` key of local imports encodes nothing but the file name, so
/// treating it as a duplicate key would merge unrelated same-name files (Slice 1F-1).
fn is_web_canonical_url(canonical: &str) -> bool {
    canonical.starts_with("https://") || canonical.starts_with("http://")
}

fn original_file_name(input: &IngestClipInput) -> String {
    let ext_from_name = input.file_name.as_deref().and_then(|name| {
        let (_, ext) = name.rsplit_once('.')?;
        let cleaned: String = ext
            .chars()
            .filter(|ch| ch.is_ascii_alphanumeric())
            .take(12)
            .collect::<String>()
            .to_ascii_lowercase();
        if cleaned.is_empty() {
            None
        } else {
            Some(cleaned)
        }
    });
    let fallback = match input.format {
        ClipFormat::Html => "html",
        ClipFormat::Pdf => "pdf",
        ClipFormat::Image => "png",
        ClipFormat::Video => "mp4",
        ClipFormat::Epub => "epub",
        ClipFormat::Bundle => "bin",
    };
    format!(
        "original.{}",
        ext_from_name.unwrap_or_else(|| fallback.into())
    )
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

/// Host extraction matching the TypeScript `extractHostFromUrl` byte-for-byte on the
/// shared vectors. `#` terminates the authority exactly like `/` and `?` — otherwise a
/// fragment directly after the host (`https://example.com#sec`) would leak into it.
fn extract_host(raw_url: &str) -> String {
    let trimmed = raw_url.trim();
    let Some((_, rest)) = trimmed.split_once("://") else {
        return String::new();
    };
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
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

    // Slice 2A final review: the copy fallback of the ingest backup guard must create
    // the backup exclusively and remove any partial file when the write fails partway,
    // so a mid-copy I/O error (ENOSPC class) never leaves a corrupt backup behind that
    // a later rollback could restore over the good original.
    #[test]
    fn write_into_new_file_removes_partial_file_when_write_fails() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dest = dir.path().join("backup.bin");
        let result = write_into_new_file(&dest, |file| {
            use std::io::Write;
            file.write_all(b"partial-bytes")?;
            Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "simulated ENOSPC mid-write failure",
            ))
        });
        assert!(result.is_err(), "the write failure must surface");
        assert!(
            !dest.exists(),
            "the partial backup file must be removed so no corrupt backup remains"
        );
    }

    #[test]
    fn write_into_new_file_persists_bytes_on_success() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dest = dir.path().join("backup.bin");
        write_into_new_file(&dest, |file| {
            use std::io::Write;
            file.write_all(b"exact-backup-bytes")
        })
        .expect("write succeeds");
        assert_eq!(
            std::fs::read(&dest).expect("read back"),
            b"exact-backup-bytes".to_vec()
        );
    }

    #[test]
    fn write_into_new_file_never_clobbers_an_existing_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dest = dir.path().join("backup.bin");
        std::fs::write(&dest, b"pre-existing").expect("seed existing");
        let result = write_into_new_file(&dest, |file| {
            use std::io::Write;
            file.write_all(b"overwrite-attempt")
        });
        assert!(result.is_err(), "exclusive creation must refuse clobbering");
        assert_eq!(
            std::fs::read(&dest).expect("read back"),
            b"pre-existing".to_vec(),
            "the pre-existing file must remain byte-exact"
        );
    }

    // ADR-07 / Slice 1F-2: host extraction must match the TypeScript `extractHostFromUrl`
    // byte-for-byte on the shared vectors, including a `#` directly after the host.
    #[test]
    fn extract_host_matches_shared_parity_fixture() {
        #[derive(serde::Deserialize)]
        struct Vector {
            input: String,
            output: String,
        }
        #[derive(serde::Deserialize)]
        struct Fixture {
            host: Vec<Vector>,
        }
        let raw = include_str!("../../../../tests/fixtures/url-normalization-vectors.json");
        let fixture: Fixture =
            serde_json::from_str(raw).expect("parse url-normalization-vectors.json");
        assert!(
            fixture.host.len() >= 5,
            "host fixture coverage must not shrink"
        );
        for vector in &fixture.host {
            let actual = extract_host(&vector.input);
            assert_eq!(
                actual, vector.output,
                "host vector {:?} diverged",
                vector.input
            );
        }
    }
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

    fn make_catalog_record(
        id: &str,
        title: &str,
        url: &str,
        format: ClipFormat,
        path: &str,
        file_stem: &str,
        link_only: bool,
    ) -> CatalogRecord {
        CatalogRecord {
            schema: 1,
            id: id.into(),
            title: title.into(),
            url: url.into(),
            host: extract_host(url),
            format,
            path: path.into(),
            file_stem: file_stem.into(),
            saved_at: "2026-12-15T10:00:00Z".into(),
            updated_at: "2026-12-15T10:00:00Z".into(),
            size_bytes: 128,
            excerpt: format!("{title} excerpt"),
            cover_url: None,
            cover_path: None,
            link_only,
            pages: None,
            duration_sec: None,
            dimensions: None,
            children: Vec::new(),
        }
    }

    fn ingest_html_input(
        title: &str,
        url: &str,
        body: Option<&str>,
        link_only: bool,
        policy: DuplicatePolicy,
    ) -> IngestClipInput {
        IngestClipInput {
            title: title.into(),
            url: url.into(),
            format: ClipFormat::Html,
            collection: None,
            tags: None,
            body: body.map(ToOwned::to_owned),
            original_html: body.map(|b| format!("<article><p>{b}</p></article>")),
            excerpt: None,
            size_bytes: None,
            file_name: None,
            asset_token: None,
            link_only: Some(link_only),
            failure_reason: None,
            duplicate_policy: policy,
        }
    }

    fn upsert_test_marker(
        ws: &mut LibraryWorkspace,
        item_id: &str,
        marker_id: &str,
        order: f64,
        quote: &str,
        note: Option<&str>,
    ) {
        ws.upsert_marker(&Marker {
            id: marker_id.into(),
            item_id: item_id.into(),
            child_id: None,
            order,
            color: MarkerColor::Blue,
            quote: quote.into(),
            note: note.map(ToOwned::to_owned),
            anchor: quote.into(),
            created: "2026-12-15T09:30:00Z".into(),
            manual: None,
        })
        .expect("upsert test marker");
    }

    /// Moves a quotation file seeded by the current (post-TD-12) build from the
    /// canonical `quotes/<id>/` location into the pre-TD-12 compatibility location
    /// `notes/<id>/`, simulating an unmigrated legacy workspace. Tests written before
    /// TD-12 verified promotion rescue from `notes/<id>/`; relocating keeps that
    /// coverage strict instead of letting the seed silently follow the new layout.
    /// TD-12 deterministic race reproduction (PR #14 review): when an external editor
    /// rewrites the legacy quotation between the migration read and the retirement
    /// rename, the rewritten bytes must survive byte-for-byte as a conflict copy in
    /// the canonical directory instead of being lost with the retired file.
    #[test]
    fn migration_race_preserves_externally_rewritten_legacy_bytes_as_conflict() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "TD12 Migration Race",
                    "https://example.test/td12-migration-race",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item = created.item.clone();
        let item_id = item.id.clone();
        let stem = item
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| item_id.clone());

        let original_bytes = b"# TD12 Migration Race_quotation\n\n> original legacy quote\n";
        let legacy_dir = dir.path().join(format!("notes/{item_id}"));
        fs::create_dir_all(&legacy_dir).expect("mkdir legacy dir");
        let legacy_path = legacy_dir.join(format!("{stem}_quotation.md"));
        fs::write(&legacy_path, original_bytes).expect("write legacy quotation");
        let canonical_path = dir
            .path()
            .join(format!("quotes/{item_id}/{stem}_quotation.md"));

        let migrated = ws
            .migrate_legacy_quotation_to_canonical_with_hook(
                &item,
                &canonical_path,
                &legacy_path,
                "2026-12-15T10:01:00Z",
                Some(|path: &Path| {
                    fs::write(path, b"RACE-WRITTEN external editor bytes").expect("race write");
                }),
            )
            .expect("migration with race hook");
        assert!(migrated, "migration must run");

        // The canonical file holds the originally migrated bytes.
        assert_eq!(
            fs::read(&canonical_path).expect("canonical bytes"),
            original_bytes,
            "canonical migration must be byte-for-byte"
        );
        // The legacy path itself is gone (retired into the archive).
        assert!(
            !legacy_path.exists(),
            "legacy file must be retired from its original path"
        );
        // The race-written bytes survive byte-for-byte as a conflict copy in the
        // canonical directory.
        let quotes_dir = dir.path().join(format!("quotes/{item_id}"));
        let conflicts: Vec<_> = fs::read_dir(&quotes_dir)
            .expect("read quotes dir")
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".conflict-"))
            .collect();
        assert_eq!(
            conflicts.len(),
            1,
            "exactly one conflict copy must preserve the race-written bytes: {conflicts:?}"
        );
        assert_eq!(
            fs::read(quotes_dir.join(&conflicts[0])).expect("conflict bytes"),
            b"RACE-WRITTEN external editor bytes",
            "race-written content must survive byte-for-byte"
        );
        // A file recreated at the legacy path afterwards is never touched.
        fs::write(&legacy_path, b"recreated after migration").expect("recreate legacy");
        let migrated_again = ws
            .migrate_legacy_quotation_to_canonical_with_hook(
                &item,
                &canonical_path,
                &legacy_path,
                "2026-12-15T10:02:00Z",
                None,
            )
            .expect("second migration call");
        assert!(
            !migrated_again,
            "an existing canonical file must never trigger re-migration"
        );
    }

    fn relocate_quotation_to_legacy_notes(root: &Path, item_id: &str, stem: &str) {
        let canonical = root.join(format!("quotes/{item_id}/{stem}_quotation.md"));
        let legacy_dir = root.join(format!("notes/{item_id}"));
        fs::create_dir_all(&legacy_dir).expect("mkdir legacy notes dir");
        fs::rename(&canonical, legacy_dir.join(format!("{stem}_quotation.md")))
            .expect("relocate quotation to pre-TD-12 legacy location");
    }

    fn search_result_ids(ws: &LibraryWorkspace, term: &str) -> Vec<String> {
        ws.query_items(
            &ListQuery {
                nav: "all".into(),
                search: term.into(),
                sort: SortOption::SavedDesc,
                ..Default::default()
            },
            "2026-12-15",
        )
        .expect("search workspace")
        .iter()
        .map(|entry| entry.item.id.clone())
        .collect()
    }

    fn read_matching_files(dir: &Path, needle: &str) -> Vec<(String, String)> {
        let mut files = fs::read_dir(dir)
            .expect("read clip dir")
            .filter_map(|entry| {
                let entry = entry.ok()?;
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.contains(needle) {
                    fs::read_to_string(entry.path())
                        .ok()
                        .map(|content| (name, content))
                } else {
                    None
                }
            })
            .collect::<Vec<_>>();
        files.sort_by(|a, b| a.0.cmp(&b.0));
        files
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
        use crate::patch::{WebclipPatch, WebclipPatchItemChange};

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
            out_of_scope: None,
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
    fn reorder_bundle_children_preserves_catalog_child_timestamps() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let first = ws
            .ingest_clip(
                &ingest_html_input(
                    "Timed Child A",
                    "https://example.test/timed-child-a",
                    Some("child a body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:00:34Z",
            )
            .expect("ingest first")
            .item;
        let second = ws
            .ingest_clip(
                &ingest_html_input(
                    "Timed Child B",
                    "https://example.test/timed-child-b",
                    Some("child b body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:01:35Z",
            )
            .expect("ingest second")
            .item;
        let bundle = ws
            .create_bundle(
                &[first.id.clone(), second.id.clone()],
                Some("Timed Bundle"),
                "2026-12-15T10:03:00Z",
            )
            .expect("create bundle")
            .expect("bundle");

        let catalog_path = dir.path().join("catalog.jsonl");
        let mut records = read_catalog_jsonl(&catalog_path).expect("read catalog");
        let bundle_pos = records
            .iter()
            .position(|record| record.id == bundle.id)
            .expect("bundle catalog record");
        let exact_times = [
            ("2026-12-15T09:58:12Z", "2026-12-15T10:11:22Z"),
            ("2026-12-15T09:59:34Z", "2026-12-15T10:12:23Z"),
        ];
        for (child, (saved_at, updated_at)) in records[bundle_pos]
            .children
            .iter_mut()
            .zip(exact_times.iter())
        {
            child.saved_at = (*saved_at).into();
            child.updated_at = (*updated_at).into();
        }
        let original_children = records[bundle_pos].children.clone();
        write_catalog_jsonl_atomic(&catalog_path, &records).expect("write exact-time catalog");

        let children = ws.get_bundle_children(&bundle.id).expect("children");
        let reversed_ids = vec![children[1].id.clone(), children[0].id.clone()];
        ws.reorder_bundle_children(&bundle.id, &reversed_ids)
            .expect("reorder children");

        let after = read_catalog_jsonl(&catalog_path).expect("read catalog after reorder");
        let reordered = after
            .iter()
            .find(|record| record.id == bundle.id)
            .expect("bundle catalog record");
        assert_eq!(reordered.children[0].id, reversed_ids[0]);
        assert_eq!(reordered.children[1].id, reversed_ids[1]);
        for child in &reordered.children {
            let original = original_children
                .iter()
                .find(|candidate| candidate.id == child.id)
                .expect("matching original child");
            assert_eq!(
                child.saved_at, original.saved_at,
                "saved_at must not be truncated"
            );
            assert_eq!(
                child.updated_at, original.updated_at,
                "updated_at must not be truncated"
            );
        }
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
                    asset_token: None,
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
                    asset_token: None,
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
                    asset_token: None,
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
                    asset_token: None,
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
                reading_font_custom: String::new(),
                external_editor_command: "mm_editor".into(),
                watch_debounce_ms: 300,
                max_import_size_mb: 100,
                ..AppSettings::default()
            })
            .expect("save settings");
        assert_eq!(ws.get_app_settings().expect("get settings"), saved_settings);

        let backup = ws
            .export_backup("2026-12-15T10:08:00Z")
            .expect("export backup");
        assert!(Path::new(&backup.destination).exists());
        assert!(backup.size_bytes > 0);
    }

    #[test]
    fn keeps_catalog_state_and_restart_projection_consistent_for_url_edit_and_bundles() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");

        let first = ws
            .ingest_clip(
                &ingest_html_input(
                    "First Article",
                    "https://example.test/first",
                    Some("first body"),
                    false,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("ingest first");
        let second = ws
            .ingest_clip(
                &ingest_html_input(
                    "Second Article",
                    "https://example.test/second",
                    Some("second body"),
                    false,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:01:00Z",
            )
            .expect("ingest second");

        ws.update_item_url(
            &first.item.id,
            "https://docs.example.test/first-updated",
            "2026-12-15T10:02:00Z",
        )
        .expect("update url");
        let catalog_after_url =
            read_catalog_jsonl(&dir.path().join("catalog.jsonl")).expect("catalog");
        let first_rec = catalog_after_url
            .iter()
            .find(|r| r.id == first.item.id)
            .expect("first catalog record");
        assert_eq!(first_rec.url, "https://docs.example.test/first-updated");
        assert_eq!(first_rec.host, "docs.example.test");

        let ids = vec![first.item.id.clone(), second.item.id.clone()];
        let bundle = ws
            .create_bundle(&ids, Some("Merged Bundle"), "2026-12-15T10:03:00Z")
            .expect("create bundle")
            .expect("bundle");
        let catalog_after_bundle =
            read_catalog_jsonl(&dir.path().join("catalog.jsonl")).expect("catalog");
        assert!(!catalog_after_bundle.iter().any(|r| r.id == first.item.id));
        assert!(!catalog_after_bundle.iter().any(|r| r.id == second.item.id));
        let bundle_rec = catalog_after_bundle
            .iter()
            .find(|r| r.id == bundle.id)
            .expect("bundle catalog record");
        assert_eq!(bundle_rec.children.len(), 2);

        let children = ws.get_bundle_children(&bundle.id).expect("children");
        let reversed = vec![children[1].id.clone(), children[0].id.clone()];
        ws.reorder_bundle_children(&bundle.id, &reversed)
            .expect("reorder children");
        let catalog_after_reorder =
            read_catalog_jsonl(&dir.path().join("catalog.jsonl")).expect("catalog");
        let reordered_rec = catalog_after_reorder
            .iter()
            .find(|r| r.id == bundle.id)
            .expect("bundle catalog record");
        assert_eq!(reordered_rec.children[0].id, reversed[0]);
        assert_eq!(reordered_rec.children[1].id, reversed[1]);

        drop(ws);
        let reopened = LibraryWorkspace::open(dir.path()).expect("reopen workspace");
        let restored_bundle = reopened
            .get_item(&bundle.id)
            .expect("get bundle")
            .expect("bundle survives restart");
        assert_eq!(restored_bundle.title, "Merged Bundle");
        assert!(
            reopened
                .get_item(&first.item.id)
                .expect("source lookup")
                .is_none()
        );
        assert!(
            reopened
                .get_item(&second.item.id)
                .expect("source lookup")
                .is_none()
        );
        let restored_children = reopened
            .get_bundle_children(&bundle.id)
            .expect("children after restart");
        assert_eq!(restored_children[0].id, reversed[0]);
        let first_child = restored_children
            .iter()
            .find(|c| c.id == format!("{}-p1", bundle.id))
            .expect("first source child");
        assert_eq!(first_child.url, "https://docs.example.test/first-updated");
    }

    #[test]
    fn link_only_promotion_migrates_note_and_quotation_companions_for_all_presence_cases() {
        for case in ["note_only", "quote_only", "both", "neither"] {
            let dir = tempdir().expect("tempdir");
            let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
            let url = format!("https://example.test/{case}");
            let created = ws
                .ingest_clip(
                    &ingest_html_input(
                        &format!("Link Only {case}"),
                        &url,
                        None,
                        true,
                        DuplicatePolicy::Detect,
                    ),
                    "2026-12-15T10:00:00Z",
                )
                .expect("create link-only");
            let item_id = created.item.id.clone();
            let stem = created
                .item
                .file_stem
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| item_id.clone());
            let note_token = format!("NOTE_TOKEN_{case}");
            let quote_token = format!("QUOTE_TOKEN_{case}");
            let quote_note_token = format!("QUOTE_NOTE_TOKEN_{case}");
            let has_note = matches!(case, "note_only" | "both");
            let has_quote = matches!(case, "quote_only" | "both");
            if has_note {
                ws.save_note(&item_id, &format!("保持したいメモ {note_token}"))
                    .expect("seed note");
            }
            if has_quote {
                upsert_test_marker(
                    &mut ws,
                    &item_id,
                    &format!("{item_id}-mk1"),
                    20.0,
                    &format!("引用本文 {quote_token}"),
                    Some(&format!("引用メモ {quote_note_token}")),
                );
                upsert_test_marker(
                    &mut ws,
                    &item_id,
                    &format!("{item_id}-mk0"),
                    10.0,
                    &format!("先頭引用 {case}"),
                    None,
                );
            }
            if has_quote {
                // TD-12: the seed wrote the canonical `quotes/<id>/` layout; move it
                // to the pre-TD-12 compatibility location so this test keeps
                // verifying legacy rescue exactly as written.
                relocate_quotation_to_legacy_notes(dir.path(), &item_id, &stem);
            }
            let legacy_note_bytes = has_note.then(|| {
                fs::read(dir.path().join(format!("notes/{item_id}/{stem}_note.md")))
                    .expect("read legacy note bytes")
            });
            let legacy_quotation_bytes = has_quote.then(|| {
                fs::read(
                    dir.path()
                        .join(format!("notes/{item_id}/{stem}_quotation.md")),
                )
                .expect("read legacy quotation bytes")
            });

            let mut update_input = ingest_html_input(
                &format!("Link Only {case}"),
                &url,
                Some(&format!("復元本文 {case}")),
                false,
                DuplicatePolicy::Update,
            );
            update_input.link_only = Some(false);
            let updated = ws
                .ingest_clip(&update_input, "2026-12-15T10:01:00Z")
                .expect("promote link-only item");
            assert_eq!(updated.status, "updated");
            assert!(!updated.item.path.is_empty());
            let clip_dir = dir.path().join(&updated.item.path);
            let note_path = clip_dir.join(format!("{stem}_note.md"));
            let quotation_path = clip_dir.join(format!("{stem}_quotation.md"));

            assert_eq!(
                note_path.exists(),
                has_note,
                "note file presence after promotion: {case}"
            );
            if has_note {
                let raw_bytes = fs::read(&note_path).expect("read migrated note bytes");
                assert_eq!(
                    Some(&raw_bytes),
                    legacy_note_bytes.as_ref(),
                    "note bytes must be copied exactly: {case}"
                );
                let raw = String::from_utf8(raw_bytes).expect("note utf8");
                assert_eq!(
                    strip_note_disk_header(&raw),
                    format!("保持したいメモ {note_token}")
                );
            }
            assert_eq!(
                quotation_path.exists(),
                has_quote,
                "quotation file presence after promotion: {case}"
            );
            if has_quote {
                let raw_bytes = fs::read(&quotation_path).expect("read migrated quotation bytes");
                assert_eq!(
                    Some(&raw_bytes),
                    legacy_quotation_bytes.as_ref(),
                    "quotation bytes must be copied exactly: {case}"
                );
                let raw = String::from_utf8(raw_bytes).expect("quotation utf8");
                assert!(raw.contains(&format!("引用本文 {quote_token}")));
                assert!(raw.contains(&format!("引用メモ {quote_note_token}")));
                assert!(raw.contains(&format!("先頭引用 {case}")));
                let first_order_pos = raw.find("order=10").expect("order 10 in quotation");
                let second_order_pos = raw.find("order=20").expect("order 20 in quotation");
                assert!(
                    first_order_pos < second_order_pos,
                    "quotation order must survive promotion: {case}"
                );
            }

            assert!(
                !dir.path()
                    .join(format!("notes/{item_id}/{stem}_note.md"))
                    .exists(),
                "verified legacy note must not remain as a duplicate: {case}"
            );
            assert!(
                !dir.path()
                    .join(format!("notes/{item_id}/{stem}_quotation.md"))
                    .exists(),
                "verified legacy quotation must not remain as a duplicate: {case}"
            );
            assert!(
                read_matching_files(&clip_dir, "conflict-promotion").is_empty(),
                "clean migration must not create conflict duplicates: {case}"
            );

            drop(ws);
            let reopened = LibraryWorkspace::open(dir.path()).expect("reopen workspace");
            let detail = reopened
                .get_item(&item_id)
                .expect("detail after restart")
                .expect("item after restart");
            assert_eq!(detail.body, format!("復元本文 {case}"));
            if has_note {
                assert_eq!(
                    reopened.get_note(&item_id).expect("note after restart"),
                    format!("保持したいメモ {note_token}")
                );
                assert_eq!(
                    search_result_ids(&reopened, &note_token),
                    vec![item_id.clone()]
                );
            }
            if has_quote {
                let markers = reopened
                    .get_markers(&item_id)
                    .expect("markers after restart");
                assert_eq!(markers.len(), 2);
                assert_eq!(markers[0].order, 10.0);
                assert_eq!(markers[1].order, 20.0);
                assert_eq!(
                    search_result_ids(&reopened, &quote_token),
                    vec![item_id.clone()]
                );
                assert_eq!(
                    search_result_ids(&reopened, &quote_note_token),
                    vec![item_id.clone()]
                );
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn rescue_does_not_follow_symlinked_legacy_annotation_dirs() {
        let dir = tempdir().expect("tempdir");
        let outside = tempdir().expect("outside tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Symlink Rescue Guard",
                    "https://example.test/symlink-rescue-guard",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item_id = created.item.id.clone();
        let stem = created
            .item
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| item_id.clone());

        let outside_notes = outside.path().join("notes").join(&item_id);
        fs::create_dir_all(&outside_notes).expect("mkdir outside notes");
        let outside_note = outside_notes.join(format!("{stem}_note.md"));
        fs::write(
            &outside_note,
            "# Symlink Rescue Guard_note\n\n外部ファイル\n",
        )
        .expect("write outside note");
        let inside_notes = dir.path().join("notes");
        if inside_notes.exists() {
            fs::remove_dir_all(&inside_notes).expect("remove test-created inside notes");
        }
        std::os::unix::fs::symlink(outside.path().join("notes"), &inside_notes)
            .expect("symlink notes outside workspace");

        let clip_rel = format!("clips/2026/12/15/{item_id}-{stem}/");
        let clip_dir = dir.path().join(&clip_rel);
        fs::create_dir_all(&clip_dir).expect("mkdir promoted clip dir");
        fs::write(clip_dir.join("article.md"), "昇格済み本文").expect("write article");
        let mut catalog = read_catalog_jsonl(&dir.path().join("catalog.jsonl")).expect("catalog");
        let rec = catalog
            .iter_mut()
            .find(|record| record.id == item_id)
            .expect("catalog record");
        rec.path = clip_rel.clone();
        rec.link_only = false;
        write_catalog_jsonl_atomic(&dir.path().join("catalog.jsonl"), &catalog)
            .expect("rewrite catalog as already promoted");

        drop(ws);
        let reopened = LibraryWorkspace::open(dir.path()).expect("reopen symlink-guard workspace");
        assert_eq!(
            fs::read_to_string(&outside_note).expect("outside note must remain"),
            "# Symlink Rescue Guard_note\n\n外部ファイル\n"
        );
        assert!(
            !clip_dir.join(format!("{stem}_note.md")).exists(),
            "symlinked legacy data must not be copied into the workspace"
        );
        assert_eq!(
            reopened.get_note(&item_id).expect("empty note"),
            "",
            "symlinked legacy data must not become the active note"
        );
    }

    #[cfg(unix)]
    #[test]
    fn rescue_does_not_remove_empty_dirs_through_symlinked_legacy_roots() {
        let dir = tempdir().expect("tempdir");
        let outside = tempdir().expect("outside tempdir");
        let item_id = "wc-symlink-empty-dir";
        let stem = "symlink-empty-dir";
        let outside_item_dir = outside.path().join("notes").join(item_id);
        fs::create_dir_all(&outside_item_dir).expect("mkdir empty outside item dir");
        std::os::unix::fs::symlink(outside.path().join("notes"), dir.path().join("notes"))
            .expect("symlink notes outside workspace");
        fs::create_dir_all(dir.path().join("quotes").join(item_id))
            .expect("create real quotes id dir so rescue examines the item");

        let clip_rel = format!("clips/2026/12/15/{item_id}-{stem}/");
        let clip_dir = dir.path().join(&clip_rel);
        fs::create_dir_all(&clip_dir).expect("mkdir clip");
        fs::write(clip_dir.join("article.md"), "symlink cleanup body").expect("write article");
        let rec = make_catalog_record(
            item_id,
            "Symlink Empty Dir",
            "https://example.test/symlink-empty-dir",
            ClipFormat::Html,
            &clip_rel,
            stem,
            false,
        );
        write_catalog_jsonl_atomic(&dir.path().join("catalog.jsonl"), &[rec])
            .expect("write catalog");

        let _opened = LibraryWorkspace::open(dir.path()).expect("open workspace");
        assert!(
            outside_item_dir.exists(),
            "cleanup must not remove an outside empty directory through a symlinked legacy root"
        );
    }

    #[test]
    fn open_rescues_already_promoted_item_when_annotations_only_exist_in_legacy_dirs() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Already Promoted",
                    "https://example.test/already-promoted",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item_id = created.item.id.clone();
        let stem = created
            .item
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| item_id.clone());
        ws.save_note(&item_id, "旧フォルダーだけにある重要メモ")
            .expect("seed note");
        upsert_test_marker(
            &mut ws,
            &item_id,
            "legacy-mk",
            30.0,
            "旧フォルダーだけにある引用",
            Some("旧引用メモ"),
        );

        // TD-12: the seed already writes the schema-intended `quotes/<id>/` layout,
        // so the quotation is in place without the simulating rename earlier
        // versions needed. The open-time rescue verification below is unchanged.
        assert!(
            dir.path()
                .join(format!("quotes/{item_id}/{stem}_quotation.md"))
                .exists(),
            "seeded quotation must exist at the canonical quotes/<id>/ location"
        );

        let clip_rel = format!("clips/2026/12/15/{item_id}-{stem}/");
        let clip_dir = dir.path().join(&clip_rel);
        fs::create_dir_all(&clip_dir).expect("mkdir promoted clip dir");
        fs::write(clip_dir.join("article.md"), "昇格済み本文").expect("write article");
        let mut catalog = read_catalog_jsonl(&dir.path().join("catalog.jsonl")).expect("catalog");
        let rec = catalog
            .iter_mut()
            .find(|record| record.id == item_id)
            .expect("catalog record");
        rec.path = clip_rel.clone();
        rec.link_only = false;
        write_catalog_jsonl_atomic(&dir.path().join("catalog.jsonl"), &catalog)
            .expect("rewrite catalog as already promoted");

        drop(ws);
        let reopened = LibraryWorkspace::open(dir.path()).expect("reopen rescued workspace");
        assert_eq!(
            reopened.get_note(&item_id).expect("rescued note"),
            "旧フォルダーだけにある重要メモ"
        );
        let migrated_quote = fs::read_to_string(clip_dir.join(format!("{stem}_quotation.md")))
            .expect("rescued quotation file");
        assert!(migrated_quote.contains("旧フォルダーだけにある引用"));
        assert_eq!(
            search_result_ids(&reopened, "旧フォルダーだけにある重要メモ"),
            vec![item_id.clone()]
        );
        assert_eq!(
            search_result_ids(&reopened, "旧フォルダーだけにある引用"),
            vec![item_id.clone()]
        );
    }

    #[test]
    fn rescue_preserves_conflicting_new_and_legacy_annotations_without_overwrite() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Conflicted Promotion",
                    "https://example.test/conflicted-promotion",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item_id = created.item.id.clone();
        let stem = created
            .item
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| item_id.clone());
        ws.save_note(&item_id, "旧い重要メモ")
            .expect("seed legacy note");
        upsert_test_marker(
            &mut ws,
            &item_id,
            "conflict-mk",
            40.0,
            "旧い重要引用",
            Some("旧い引用メモ"),
        );

        let clip_rel = format!("clips/2026/12/15/{item_id}-{stem}/");
        let clip_dir = dir.path().join(&clip_rel);
        fs::create_dir_all(&clip_dir).expect("mkdir promoted clip dir");
        fs::write(clip_dir.join("article.md"), "昇格済み本文").expect("write article");
        fs::write(
            clip_dir.join(format!("{stem}_note.md")),
            "# Conflicted Promotion_note\n\n新しい側のメモ\n",
        )
        .expect("write newer note");
        fs::write(
            clip_dir.join(format!("{stem}_quotation.md")),
            "# Conflicted Promotion_quotation\n\n> 新しい側の引用\n<!-- wc:id=new-mk color=yellow order=10 -->\n",
        )
        .expect("write newer quotation");
        let mut catalog = read_catalog_jsonl(&dir.path().join("catalog.jsonl")).expect("catalog");
        let rec = catalog
            .iter_mut()
            .find(|record| record.id == item_id)
            .expect("catalog record");
        rec.path = clip_rel.clone();
        rec.link_only = false;
        write_catalog_jsonl_atomic(&dir.path().join("catalog.jsonl"), &catalog)
            .expect("rewrite catalog as already promoted");

        drop(ws);
        let reopened = LibraryWorkspace::open(dir.path()).expect("reopen conflicted workspace");
        assert_eq!(
            reopened
                .get_note(&item_id)
                .expect("active note remains newer"),
            "新しい側のメモ"
        );
        let note_conflicts = read_matching_files(&clip_dir, "_note.conflict-promotion-");
        assert_eq!(
            note_conflicts.len(),
            1,
            "legacy note should be preserved once"
        );
        assert!(note_conflicts[0].1.contains("旧い重要メモ"));
        let quotation_conflicts = read_matching_files(&clip_dir, "_quotation.conflict-promotion-");
        assert_eq!(
            quotation_conflicts.len(),
            1,
            "legacy quotation should be preserved once"
        );
        assert!(quotation_conflicts[0].1.contains("旧い重要引用"));
        let active_quotation = fs::read_to_string(clip_dir.join(format!("{stem}_quotation.md")))
            .expect("active quotation remains newer");
        assert!(active_quotation.contains("新しい側の引用"));
    }

    #[test]
    fn quotation_adoption_preserves_bundle_child_association_for_surviving_marker_ids() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let first = ws
            .ingest_clip(
                &ingest_html_input(
                    "Child Source First",
                    "https://example.test/child-source-first",
                    Some("first child body"),
                    false,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("ingest first source");
        let second = ws
            .ingest_clip(
                &ingest_html_input(
                    "Child Source Second",
                    "https://example.test/child-source-second",
                    Some("second child body"),
                    false,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:01:00Z",
            )
            .expect("ingest second source");
        let bundle = ws
            .create_bundle(
                &[first.item.id.clone(), second.item.id.clone()],
                Some("Child Marker Bundle"),
                "2026-12-15T10:02:00Z",
            )
            .expect("create bundle")
            .expect("bundle exists");
        let child_id = ws
            .get_bundle_children(&bundle.id)
            .expect("bundle children")
            .first()
            .expect("first child")
            .id
            .clone();
        ws.upsert_marker(&Marker {
            id: "child-surviving-marker".into(),
            item_id: bundle.id.clone(),
            child_id: Some(child_id.clone()),
            order: 10.0,
            color: MarkerColor::Blue,
            quote: "子ページ側の引用".into(),
            note: None,
            anchor: String::new(),
            created: "2026-12-15T10:03:00Z".into(),
            manual: Some(true),
        })
        .expect("seed child marker");

        let updated = ws
            .ingest_clip(
                &ingest_html_input(
                    "Child Marker Bundle",
                    &first.item.url,
                    Some("promoted bundle body"),
                    false,
                    DuplicatePolicy::Update,
                ),
                "2026-12-15T10:05:00Z",
            )
            .expect("promote bundle");
        assert_eq!(updated.status, "updated");
        let markers = ws.get_markers(&bundle.id).expect("markers after promotion");
        assert_eq!(markers.len(), 1);
        assert_eq!(markers[0].child_id.as_deref(), Some(child_id.as_str()));
    }

    #[test]
    fn external_legacy_note_save_during_cleanup_is_preserved_as_conflict() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "External Cleanup Race",
                    "https://example.test/external-cleanup-race",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item_id = created.item.id.clone();
        let stem = created
            .item
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| item_id.clone());
        ws.save_note(&item_id, "移行前のメモ").expect("seed note");
        let target_rel = LibraryWorkspace::clip_rel_path("2026-12-15", &item_id, &stem);
        ws.begin_link_only_promotion(&created.item, &target_rel, "2026-12-15T10:00:30Z")
            .expect("stage promotion");
        let legacy_path = dir.path().join(format!("notes/{item_id}/{stem}_note.md"));
        fs::write(
            &legacy_path,
            format_note_for_disk("External Cleanup Race", "外部保存された新しいメモ"),
        )
        .expect("simulate external save after staging");

        ws.cleanup_annotation_legacy_files(
            &created.item,
            &target_rel,
            CompanionAnnotationKind::Note,
            "2026-12-15T10:01:00Z",
        )
        .expect("cleanup after external save");
        let clip_dir = dir.path().join(&target_rel);
        let conflicts = read_matching_files(&clip_dir, "_note.conflict-promotion-");
        assert_eq!(conflicts.len(), 1);
        assert!(conflicts[0].1.contains("外部保存された新しいメモ"));
        assert!(
            fs::read_to_string(clip_dir.join(format!("{stem}_note.md")))
                .expect("active note")
                .contains("移行前のメモ"),
            "the already staged active note is not overwritten implicitly; the newer external save is conflict-preserved"
        );
    }

    #[test]
    fn source_bytes_are_conflict_preserved_before_retire_rename_crash_point() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Archive Crash Point",
                    "https://example.test/archive-crash-point",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item_id = created.item.id.clone();
        let stem = created
            .item
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| item_id.clone());
        ws.save_note(&item_id, "移行前のメモ").expect("seed note");
        let target_rel = LibraryWorkspace::clip_rel_path("2026-12-15", &item_id, &stem);
        ws.begin_link_only_promotion(&created.item, &target_rel, "2026-12-15T10:00:30Z")
            .expect("stage promotion");
        let legacy_path = dir.path().join(format!("notes/{item_id}/{stem}_note.md"));
        fs::write(
            &legacy_path,
            format_note_for_disk("Archive Crash Point", "クラッシュ直前の外部保存"),
        )
        .expect("simulate external save before cleanup");
        let file = ws
            .read_legacy_annotation_files(&created.item, CompanionAnnotationKind::Note)
            .expect("read legacy note")
            .into_iter()
            .next()
            .expect("legacy note file");
        let target_path = dir.path().join(&target_rel).join(format!("{stem}_note.md"));

        ws.retire_legacy_annotation_file_with_crash_point(LegacyAnnotationRetireRequest {
            item_id: &item_id,
            file: &file,
            target_path: &target_path,
            kind: CompanionAnnotationKind::Note,
            file_stem: &stem,
            now_iso: "2026-12-15T10:01:00Z",
            stop_after_rename: true,
        })
        .expect("stop immediately after archive rename");

        assert!(!legacy_path.exists());
        let clip_dir = dir.path().join(&target_rel);
        let conflicts = read_matching_files(&clip_dir, "_note.conflict-promotion-");
        assert_eq!(conflicts.len(), 1);
        assert!(conflicts[0].1.contains("クラッシュ直前の外部保存"));
    }

    #[test]
    fn retired_legacy_annotations_stay_in_safety_archive_until_purge() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Archive Retained",
                    "https://example.test/archive-retained",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("ingest link-only");
        let item_id = created.item.id.clone();
        let stem = created
            .item
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| item_id.clone());
        ws.save_note(&item_id, "退避が必要なメモ")
            .expect("write note");
        let legacy_note_bytes =
            fs::read(dir.path().join(format!("notes/{item_id}/{stem}_note.md")))
                .expect("read legacy note bytes");

        let updated = ws
            .ingest_clip(
                &ingest_html_input(
                    "Archive Retained",
                    "https://example.test/archive-retained",
                    Some("archive retained body"),
                    false,
                    DuplicatePolicy::Update,
                ),
                "2026-12-15T10:10:00Z",
            )
            .expect("promote link-only");
        assert_eq!(updated.status, "updated");
        assert!(
            !dir.path()
                .join(format!("notes/{item_id}/{stem}_note.md"))
                .exists()
        );

        let archive_dir = dir
            .path()
            .join(".webclip-migrations/link-only-promotion/archived")
            .join(item_id.clone());
        let archived = fs::read_dir(&archive_dir)
            .expect("archive dir")
            .collect::<Result<Vec<_>, _>>()
            .expect("read archive entries");
        assert_eq!(archived.len(), 1, "one retired note should be retained");
        assert_eq!(
            fs::read(archived[0].path()).expect("read archived note"),
            legacy_note_bytes
        );

        ws.purge_items(&[item_id]).expect("purge item");
        assert!(
            !archive_dir.exists(),
            "permanent purge must remove the safety archive for the purged item"
        );
    }

    #[test]
    fn journaled_interrupted_promotion_resumes_on_retry_without_duplicate_conflicts() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Journaled Promotion",
                    "https://example.test/journaled-promotion",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item_id = created.item.id.clone();
        let stem = created
            .item
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| item_id.clone());
        ws.save_note(&item_id, "ジャーナル再開メモ")
            .expect("seed note");
        upsert_test_marker(
            &mut ws,
            &item_id,
            "journal-mk",
            60.0,
            "ジャーナル再開引用",
            Some("ジャーナル引用メモ"),
        );
        // TD-12: keep verifying pre-TD-12 legacy rescue — see the helper.
        relocate_quotation_to_legacy_notes(dir.path(), &item_id, &stem);
        let before = ws
            .state()
            .get_item_including_trashed(&item_id)
            .expect("read item")
            .expect("item exists");
        let target_rel = LibraryWorkspace::clip_rel_path("2026-12-15", &item_id, &stem);
        let journal = ws
            .begin_link_only_promotion(&before, &target_rel, "2026-12-15T10:00:30Z")
            .expect("begin journaled promotion");
        let journal_path = ws.promotion_journal_path(&item_id).expect("journal path");
        assert_eq!(journal.status, "files-verified");
        assert!(journal_path.exists());
        assert!(
            dir.path()
                .join(format!("notes/{item_id}/{stem}_note.md"))
                .exists()
        );
        assert!(
            dir.path()
                .join(format!("notes/{item_id}/{stem}_quotation.md"))
                .exists()
        );

        drop(ws);
        let mut reopened =
            LibraryWorkspace::open(dir.path()).expect("reopen interrupted workspace");
        assert!(
            journal_path.exists(),
            "unpromoted item must keep its recovery journal"
        );
        assert!(
            dir.path()
                .join(format!("notes/{item_id}/{stem}_note.md"))
                .exists(),
            "legacy note must not be deleted before catalog/state promotion"
        );

        let mut update_input = ingest_html_input(
            "Journaled Promotion",
            "https://example.test/journaled-promotion",
            Some("ジャーナル中断後に再開した本文"),
            false,
            DuplicatePolicy::Update,
        );
        update_input.link_only = Some(false);
        let updated = reopened
            .ingest_clip(&update_input, "2026-12-15T10:01:00Z")
            .expect("retry journaled promotion");
        assert_eq!(updated.status, "updated");
        assert!(!journal_path.exists());
        let clip_dir = dir.path().join(&updated.item.path);
        assert_eq!(
            strip_note_disk_header(
                &fs::read_to_string(clip_dir.join(format!("{stem}_note.md"))).expect("note")
            ),
            "ジャーナル再開メモ"
        );
        let quotation =
            fs::read_to_string(clip_dir.join(format!("{stem}_quotation.md"))).expect("quotation");
        assert!(quotation.contains("ジャーナル再開引用"));
        assert!(read_matching_files(&clip_dir, "conflict-promotion").is_empty());
    }

    #[test]
    fn open_completes_journaled_promotion_interrupted_after_catalog_state_projection() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Projected Interrupted Promotion",
                    "https://example.test/projected-interrupted-promotion",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item_id = created.item.id.clone();
        let stem = created
            .item
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| item_id.clone());
        ws.save_note(&item_id, "投影後中断メモ").expect("seed note");
        upsert_test_marker(
            &mut ws,
            &item_id,
            "projected-mk",
            70.0,
            "投影後中断引用",
            Some("投影後引用メモ"),
        );

        let target_rel = LibraryWorkspace::clip_rel_path("2026-12-15", &item_id, &stem);
        let journal = ws
            .begin_link_only_promotion(&created.item, &target_rel, "2026-12-15T10:00:30Z")
            .expect("begin journaled promotion");
        let projected = ws
            .record_link_only_promotion_projected(&journal, "2026-12-15T10:00:31Z")
            .expect("record projection boundary");
        assert_eq!(projected.status, "catalog-state-projected");
        let journal_path = ws.promotion_journal_path(&item_id).expect("journal path");
        let clip_dir = dir.path().join(&target_rel);
        fs::write(clip_dir.join("article.md"), "投影済み本文").expect("write article");
        let mut catalog = read_catalog_jsonl(&dir.path().join("catalog.jsonl")).expect("catalog");
        let rec = catalog
            .iter_mut()
            .find(|record| record.id == item_id)
            .expect("catalog record");
        rec.path = target_rel.clone();
        rec.link_only = false;
        write_catalog_jsonl_atomic(&dir.path().join("catalog.jsonl"), &catalog)
            .expect("rewrite catalog as projected");

        drop(ws);
        let reopened = LibraryWorkspace::open(dir.path()).expect("reopen projected interruption");
        assert!(
            !journal_path.exists(),
            "completed projected migration must remove its journal"
        );
        assert!(
            !dir.path()
                .join(format!("notes/{item_id}/{stem}_note.md"))
                .exists(),
            "verified legacy note must be cleaned after projected migration"
        );
        assert!(
            !dir.path()
                .join(format!("notes/{item_id}/{stem}_quotation.md"))
                .exists(),
            "verified legacy quotation must be cleaned after projected migration"
        );
        assert_eq!(
            reopened.get_note(&item_id).expect("note after recovery"),
            "投影後中断メモ"
        );
        let quotation =
            fs::read_to_string(clip_dir.join(format!("{stem}_quotation.md"))).expect("quotation");
        assert!(quotation.contains("投影後中断引用"));
        assert!(read_matching_files(&clip_dir, "conflict-promotion").is_empty());
        assert_eq!(
            search_result_ids(&reopened, "投影後引用メモ"),
            vec![item_id.clone()]
        );
    }

    #[test]
    fn rescue_scans_legacy_annotation_stems_instead_of_only_current_file_stem() {
        let dir = tempdir().expect("tempdir");
        let item_id = "wc-legacy-stem";
        let current_stem = "current-stem";
        let old_stem = "old-title-slug";
        let clip_rel = format!("clips/2026/12/15/{item_id}-{current_stem}/");
        let clip_dir = dir.path().join(&clip_rel);
        fs::create_dir_all(&clip_dir).expect("mkdir clip");
        fs::write(clip_dir.join("article.md"), "旧 slug 救済本文").expect("write article");
        let notes_dir = dir.path().join(format!("notes/{item_id}"));
        fs::create_dir_all(&notes_dir).expect("mkdir legacy notes");
        fs::write(
            notes_dir.join(format!("{old_stem}_note.md")),
            "# Old Title_note\n\n旧 slug にだけあるメモ\n",
        )
        .expect("write old-stem note");
        fs::write(
            notes_dir.join(format!("{old_stem}_quotation.md")),
            "# Old Title_quotation\n\n> 旧 slug にだけある引用\n<!-- wc:id=old-stem-mk color=blue order=10 -->\n",
        )
        .expect("write old-stem quotation");
        let rec = make_catalog_record(
            item_id,
            "Renamed Legacy Item",
            "https://example.test/legacy-stem",
            ClipFormat::Html,
            &clip_rel,
            current_stem,
            false,
        );
        write_catalog_jsonl_atomic(&dir.path().join("catalog.jsonl"), &[rec])
            .expect("write catalog");

        let reopened = LibraryWorkspace::open(dir.path()).expect("open workspace");
        assert_eq!(
            reopened.get_note(item_id).expect("rescued old-stem note"),
            "旧 slug にだけあるメモ"
        );
        let migrated_quote =
            fs::read_to_string(clip_dir.join(format!("{current_stem}_quotation.md")))
                .expect("rescued old-stem quotation");
        assert!(migrated_quote.contains("旧 slug にだけある引用"));
    }

    #[test]
    fn retried_promotion_after_partially_prepared_target_is_idempotent() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Interrupted Promotion",
                    "https://example.test/interrupted-promotion",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item_id = created.item.id.clone();
        let stem = created
            .item
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| item_id.clone());
        ws.save_note(&item_id, "中断前のメモ").expect("seed note");
        upsert_test_marker(
            &mut ws,
            &item_id,
            "retry-mk",
            50.0,
            "中断前の引用",
            Some("中断前の引用メモ"),
        );

        let target_rel = LibraryWorkspace::clip_rel_path("2026-12-15", &item_id, &stem);
        let target_dir = dir.path().join(&target_rel);
        fs::create_dir_all(&target_dir).expect("mkdir partial target");
        fs::copy(
            dir.path().join(format!("notes/{item_id}/{stem}_note.md")),
            target_dir.join(format!("{stem}_note.md")),
        )
        .expect("simulate partially copied note");

        let mut update_input = ingest_html_input(
            "Interrupted Promotion",
            "https://example.test/interrupted-promotion",
            Some("中断後に再開した本文"),
            false,
            DuplicatePolicy::Update,
        );
        update_input.link_only = Some(false);
        let updated = ws
            .ingest_clip(&update_input, "2026-12-15T10:01:00Z")
            .expect("retry promotion");
        assert_eq!(updated.status, "updated");
        assert_eq!(updated.item.path, target_rel);
        assert_eq!(
            strip_note_disk_header(
                &fs::read_to_string(target_dir.join(format!("{stem}_note.md"))).expect("read note")
            ),
            "中断前のメモ"
        );
        let quotation = fs::read_to_string(target_dir.join(format!("{stem}_quotation.md")))
            .expect("quotation migrated on retry");
        assert!(quotation.contains("中断前の引用"));
        assert!(read_matching_files(&target_dir, "conflict-promotion").is_empty());

        drop(ws);
        let reopened = LibraryWorkspace::open(dir.path()).expect("reopen retried workspace");
        assert_eq!(
            search_result_ids(&reopened, "中断前の引用メモ"),
            vec![item_id.clone()]
        );
    }

    #[test]
    fn missing_index_rebuild_includes_unrelated_items_after_annotation_rescue() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let rescued = ws
            .ingest_clip(
                &ingest_html_input(
                    "Rescue Index Ordering",
                    "https://example.test/rescue-index-ordering",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create rescued link-only");
        let rescued_id = rescued.item.id.clone();
        let stem = rescued
            .item
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| rescued_id.clone());
        ws.save_note(&rescued_id, "索引再構築の救済メモ")
            .expect("seed rescued note");
        let other = ws
            .ingest_clip(
                &ingest_html_input(
                    "Unrelated Indexed Body",
                    "https://example.test/unrelated-indexed-body",
                    Some("UNRELATED_BODY_TOKEN が含まれる本文"),
                    false,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:01:00Z",
            )
            .expect("create unrelated full clip");
        let other_id = other.item.id.clone();

        let clip_rel = format!("clips/2026/12/15/{rescued_id}-{stem}/");
        let clip_dir = dir.path().join(&clip_rel);
        fs::create_dir_all(&clip_dir).expect("mkdir rescued clip");
        fs::write(clip_dir.join("article.md"), "救済対象本文").expect("write article");
        let mut catalog = read_catalog_jsonl(&dir.path().join("catalog.jsonl")).expect("catalog");
        let rec = catalog
            .iter_mut()
            .find(|record| record.id == rescued_id)
            .expect("rescued catalog record");
        rec.path = clip_rel;
        rec.link_only = false;
        write_catalog_jsonl_atomic(&dir.path().join("catalog.jsonl"), &catalog)
            .expect("rewrite catalog as already promoted");

        drop(ws);
        for suffix in ["", "-wal", "-shm"] {
            let path = dir.path().join(format!("index.db{suffix}"));
            if path.exists() {
                fs::remove_file(path).expect("remove derivative index file");
            }
        }
        let reopened = LibraryWorkspace::open(dir.path()).expect("reopen with missing index");
        assert_eq!(
            search_result_ids(&reopened, "UNRELATED_BODY_TOKEN"),
            vec![other_id],
            "rescue must not suppress the full missing-index rebuild"
        );
        assert_eq!(
            search_result_ids(&reopened, "索引再構築の救済メモ"),
            vec![rescued_id]
        );
    }

    #[test]
    fn rescued_file_only_quotation_is_adopted_before_later_marker_writes() {
        let dir = tempdir().expect("tempdir");
        let item_id = "wc-file-only-quote";
        let stem = "file-only-quote";
        let clip_rel = format!("clips/2026/12/15/{item_id}-{stem}/");
        let clip_dir = dir.path().join(&clip_rel);
        fs::create_dir_all(&clip_dir).expect("mkdir clip");
        fs::write(clip_dir.join("article.md"), "file-only quote body").expect("write article");
        let notes_dir = dir.path().join(format!("notes/{item_id}"));
        fs::create_dir_all(&notes_dir).expect("mkdir legacy notes");
        fs::write(
            notes_dir.join(format!("{stem}_quotation.md")),
            "# File Only_quotation\n\n> ファイルだけにあった引用\n<!-- wc:id=file-only-mk color=teal order=10 anchor=%C2%A71 created=2026-12-15 -->\n\nファイルだけの引用メモ\n",
        )
        .expect("write file-only quotation");
        let rec = make_catalog_record(
            item_id,
            "File Only Quote",
            "https://example.test/file-only-quote",
            ClipFormat::Html,
            &clip_rel,
            stem,
            false,
        );
        write_catalog_jsonl_atomic(&dir.path().join("catalog.jsonl"), &[rec])
            .expect("write catalog");

        let mut reopened = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let markers = reopened.get_markers(item_id).expect("rescued markers");
        assert_eq!(
            markers.len(),
            1,
            "file-only rescued quotation must be represented in state before cleanup"
        );
        assert_eq!(markers[0].quote, "ファイルだけにあった引用");
        assert_eq!(markers[0].note.as_deref(), Some("ファイルだけの引用メモ"));

        upsert_test_marker(
            &mut reopened,
            item_id,
            "later-mk",
            20.0,
            "後から追加した引用",
            None,
        );
        let rewritten = fs::read_to_string(clip_dir.join(format!("{stem}_quotation.md")))
            .expect("read rewritten quotation");
        assert!(rewritten.contains("ファイルだけにあった引用"));
        assert!(rewritten.contains("後から追加した引用"));
    }

    #[test]
    fn retried_promotion_uses_current_legacy_note_instead_of_stale_prepared_copy() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Stale Prepared Note",
                    "https://example.test/stale-prepared-note",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item_id = created.item.id.clone();
        let stem = created
            .item
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| item_id.clone());
        ws.save_note(&item_id, "中断前の下書き").expect("seed note");
        let target_rel = LibraryWorkspace::clip_rel_path("2026-12-15", &item_id, &stem);
        ws.begin_link_only_promotion(&created.item, &target_rel, "2026-12-15T10:00:30Z")
            .expect("begin interrupted promotion");
        ws.save_note(&item_id, "中断後に編集した現在メモ")
            .expect("edit legacy note after interruption");

        let mut update_input = ingest_html_input(
            "Stale Prepared Note",
            "https://example.test/stale-prepared-note",
            Some("再試行本文"),
            false,
            DuplicatePolicy::Update,
        );
        update_input.link_only = Some(false);
        let updated = ws
            .ingest_clip(&update_input, "2026-12-15T10:01:00Z")
            .expect("retry promotion");
        let note_path = dir
            .path()
            .join(&updated.item.path)
            .join(format!("{stem}_note.md"));
        assert_eq!(
            strip_note_disk_header(&fs::read_to_string(note_path).expect("active note")),
            "中断後に編集した現在メモ",
            "the still-link-only legacy note must remain authoritative on retry"
        );
    }

    #[test]
    fn retried_promotion_does_not_resurrect_note_deleted_after_interruption() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Deleted Prepared Note",
                    "https://example.test/deleted-prepared-note",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item_id = created.item.id.clone();
        let stem = created
            .item
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| item_id.clone());
        ws.save_note(&item_id, "中断前にだけあったメモ")
            .expect("seed note");
        let target_rel = LibraryWorkspace::clip_rel_path("2026-12-15", &item_id, &stem);
        ws.begin_link_only_promotion(&created.item, &target_rel, "2026-12-15T10:00:30Z")
            .expect("begin interrupted promotion");
        ws.save_note(&item_id, "")
            .expect("delete legacy note after interruption");

        let mut update_input = ingest_html_input(
            "Deleted Prepared Note",
            "https://example.test/deleted-prepared-note",
            Some("再試行本文"),
            false,
            DuplicatePolicy::Update,
        );
        update_input.link_only = Some(false);
        let updated = ws
            .ingest_clip(&update_input, "2026-12-15T10:01:00Z")
            .expect("retry promotion");
        let note_path = dir
            .path()
            .join(&updated.item.path)
            .join(format!("{stem}_note.md"));
        assert!(
            !note_path.exists(),
            "a note deleted while the item was still link-only must not be resurrected"
        );
        assert_eq!(ws.get_note(&item_id).expect("active note"), "");
    }

    #[test]
    fn upsert_marker_reuses_no_id_owned_by_another_item_when_restoring_undo() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let first = ws
            .ingest_clip(
                &ingest_html_input(
                    "Undo Owner First",
                    "https://example.test/undo-owner-first",
                    Some("first body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("ingest first")
            .item;
        let second = ws
            .ingest_clip(
                &ingest_html_input(
                    "Undo Owner Second",
                    "https://example.test/undo-owner-second",
                    Some("second body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("ingest second")
            .item;
        upsert_test_marker(
            &mut ws,
            &first.id,
            "shared-marker",
            10.0,
            "deleted original quote",
            None,
        );
        ws.delete_marker(&first.id, "shared-marker")
            .expect("delete original marker");
        upsert_test_marker(
            &mut ws,
            &second.id,
            "shared-marker",
            10.0,
            "rescued other-item quote",
            None,
        );
        upsert_test_marker(
            &mut ws,
            &first.id,
            "shared-marker-restored-1",
            20.0,
            "existing restored slot",
            None,
        );

        let restored = ws
            .upsert_marker(&Marker {
                id: "shared-marker".into(),
                item_id: first.id.clone(),
                child_id: None,
                order: 10.0,
                color: MarkerColor::Blue,
                quote: "deleted original quote".into(),
                note: None,
                anchor: "deleted original quote".into(),
                created: "2026-12-15T09:30:00Z".into(),
                manual: None,
            })
            .expect("undo restore should not overwrite the other item");

        assert_eq!(restored.id, "shared-marker-restored-2");
        let second_markers = ws.get_markers(&second.id).expect("second markers");
        assert_eq!(second_markers.len(), 1);
        assert_eq!(second_markers[0].id, "shared-marker");
        assert_eq!(second_markers[0].quote, "rescued other-item quote");
        let first_markers = ws.get_markers(&first.id).expect("first markers");
        assert_eq!(first_markers.len(), 2);
        assert!(
            first_markers
                .iter()
                .any(|marker| marker.id == "shared-marker-restored-1"
                    && marker.quote == "existing restored slot")
        );
        assert!(
            first_markers
                .iter()
                .any(|marker| marker.id == restored.id && marker.quote == "deleted original quote")
        );
    }

    #[test]
    fn replace_markers_reassigns_ids_owned_by_other_items_instead_of_failing() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let first = ws
            .ingest_clip(
                &ingest_html_input(
                    "Replace Owner First",
                    "https://example.test/replace-owner-first",
                    Some("first body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("ingest first")
            .item;
        let second = ws
            .ingest_clip(
                &ingest_html_input(
                    "Replace Owner Second",
                    "https://example.test/replace-owner-second",
                    Some("second body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("ingest second")
            .item;
        upsert_test_marker(
            &mut ws,
            &first.id,
            "patch-shared-marker",
            10.0,
            "first owner quote",
            None,
        );

        let replaced = ws
            .replace_markers(
                &second.id,
                &[Marker {
                    id: "patch-shared-marker".into(),
                    item_id: second.id.clone(),
                    child_id: None,
                    order: 20.0,
                    color: MarkerColor::Teal,
                    quote: "incoming patch quote".into(),
                    note: None,
                    anchor: "incoming patch quote".into(),
                    created: "2026-12-15T09:40:00Z".into(),
                    manual: Some(true),
                }],
            )
            .expect("replace should preserve incoming content without hijacking the ID");

        assert_eq!(replaced.len(), 1);
        assert_ne!(replaced[0].id, "patch-shared-marker");
        assert_eq!(replaced[0].quote, "incoming patch quote");
        let first_markers = ws.get_markers(&first.id).expect("first markers");
        assert_eq!(first_markers.len(), 1);
        assert_eq!(first_markers[0].id, "patch-shared-marker");
        assert_eq!(first_markers[0].quote, "first owner quote");
    }

    #[test]
    fn apply_patch_marker_id_collision_is_idempotent_without_owner_overwrite() {
        use crate::patch::{WebclipPatch, WebclipPatchItemChange};

        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let first = ws
            .ingest_clip(
                &ingest_html_input(
                    "Patch Idempotent Owner First",
                    "https://example.test/patch-idempotent-owner-first",
                    Some("first body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("ingest first")
            .item;
        let second = ws
            .ingest_clip(
                &ingest_html_input(
                    "Patch Idempotent Owner Second",
                    "https://example.test/patch-idempotent-owner-second",
                    Some("second body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("ingest second")
            .item;
        upsert_test_marker(
            &mut ws,
            &first.id,
            "patch-collision-marker",
            10.0,
            "first owner quote",
            None,
        );
        let third = ws
            .ingest_clip(
                &ingest_html_input(
                    "Patch Idempotent Owner Third",
                    "https://example.test/patch-idempotent-owner-third",
                    Some("third body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("ingest third")
            .item;
        let pre_existing_collision_id = patch_rescue_marker_id(
            &second.id,
            "patch-collision-marker",
            "2026-12-15T09:40:00Z",
            0,
        );
        upsert_test_marker(
            &mut ws,
            &third.id,
            &pre_existing_collision_id,
            15.0,
            "pre-existing local quote",
            None,
        );
        let incoming = Marker {
            id: "patch-collision-marker".into(),
            item_id: second.id.clone(),
            child_id: None,
            order: 20.0,
            color: MarkerColor::Teal,
            quote: "incoming patch quote".into(),
            note: Some("incoming patch note".into()),
            anchor: "incoming patch quote".into(),
            created: "2026-12-15T09:40:00Z".into(),
            manual: Some(true),
        };
        let patch = WebclipPatch {
            schema: 1,
            exported_at: "2026-12-15T10:00:00Z".into(),
            base_snapshot_at: "2026-12-15T09:00:00Z".into(),
            source_runtime: "singlehtml-memory".into(),
            out_of_scope: None,
            items: vec![WebclipPatchItemChange {
                item_id: second.id.clone(),
                updated_at: "2026-12-15T10:00:00Z".into(),
                fav: None,
                unread: None,
                collection: None,
                tags_add: None,
                tags_remove: None,
                trashed_at: None,
                markers: Some(vec![incoming]),
                note: None,
                base_note_hash: None,
            }],
        };

        ws.apply_patch(&patch, "2026-12-15T10:05:00Z")
            .expect("first patch apply");
        let first_generated_id = ws
            .get_markers(&second.id)
            .expect("second markers after first apply")
            .into_iter()
            .find(|marker| marker.quote == "incoming patch quote")
            .expect("first rescued incoming marker")
            .id;
        let mut locally_edited = ws
            .get_markers(&second.id)
            .expect("second markers before local edit")
            .into_iter()
            .find(|marker| marker.id == first_generated_id)
            .expect("locally editable rescued marker");
        locally_edited.quote = "locally edited rescued quote".into();
        locally_edited.anchor = "locally edited rescued quote".into();
        ws.upsert_marker(&locally_edited)
            .expect("edit rescued marker locally");
        ws.apply_patch(&patch, "2026-12-15T10:06:00Z")
            .expect("second patch apply");

        let first_markers = ws.get_markers(&first.id).expect("first markers");
        assert_eq!(first_markers.len(), 1);
        assert_eq!(first_markers[0].id, "patch-collision-marker");
        assert_eq!(first_markers[0].quote, "first owner quote");
        let third_markers = ws.get_markers(&third.id).expect("third markers");
        assert_eq!(third_markers.len(), 1);
        assert_eq!(third_markers[0].id, pre_existing_collision_id);
        assert_eq!(third_markers[0].quote, "pre-existing local quote");
        let second_markers = ws.get_markers(&second.id).expect("second markers");
        assert_eq!(second_markers.len(), 1);
        let incoming_markers: Vec<_> = second_markers
            .iter()
            .filter(|marker| marker.quote == "incoming patch quote")
            .collect();
        assert_eq!(incoming_markers.len(), 1);
        assert_eq!(incoming_markers[0].id, first_generated_id);
        assert_eq!(
            incoming_markers[0].note.as_deref(),
            Some("incoming patch note")
        );
    }

    #[test]
    fn patch_rescue_marker_id_uses_reversible_utf8_hex_provenance() {
        assert_eq!(
            patch_rescue_marker_id("item-1", "base/二者", "2026-12-15T09:40:00Z", 0),
            "patch-rescue-6974656d2d31-626173652fe4ba8ce88085-323032362d31322d31355430393a34303a30305a-0"
        );
    }

    #[test]
    fn apply_patch_rescue_id_does_not_overwrite_unrelated_marker_in_target_item() {
        use crate::patch::{WebclipPatch, WebclipPatchItemChange};

        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let first = ws
            .ingest_clip(
                &ingest_html_input(
                    "Patch Target Collision First",
                    "https://example.test/patch-target-collision-first",
                    Some("first body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("ingest first")
            .item;
        let target = ws
            .ingest_clip(
                &ingest_html_input(
                    "Patch Target Collision Target",
                    "https://example.test/patch-target-collision-target",
                    Some("target body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("ingest target")
            .item;
        upsert_test_marker(
            &mut ws,
            &first.id,
            "patch-target-marker",
            10.0,
            "first owner quote",
            None,
        );
        let unrelated_id =
            patch_rescue_marker_id(&target.id, "patch-target-marker", "2026-12-15T09:40:00Z", 0);
        upsert_test_marker(
            &mut ws,
            &target.id,
            &unrelated_id,
            15.0,
            "unrelated target quote",
            Some("unrelated target note"),
        );
        let incoming = Marker {
            id: "patch-target-marker".into(),
            item_id: target.id.clone(),
            child_id: None,
            order: 20.0,
            color: MarkerColor::Teal,
            quote: "incoming patch quote".into(),
            note: Some("incoming patch note".into()),
            anchor: "incoming patch quote".into(),
            created: "2026-12-15T09:40:00Z".into(),
            manual: Some(true),
        };
        let patch = WebclipPatch {
            schema: 1,
            exported_at: "2026-12-15T10:00:00Z".into(),
            base_snapshot_at: "2026-12-15T09:00:00Z".into(),
            source_runtime: "singlehtml-memory".into(),
            out_of_scope: None,
            items: vec![WebclipPatchItemChange {
                item_id: target.id.clone(),
                updated_at: "2026-12-15T10:00:00Z".into(),
                fav: None,
                unread: None,
                collection: None,
                tags_add: None,
                tags_remove: None,
                trashed_at: None,
                markers: Some(vec![incoming]),
                note: None,
                base_note_hash: None,
            }],
        };

        ws.apply_patch(&patch, "2026-12-15T10:05:00Z")
            .expect("first patch apply");
        let markers = ws.get_markers(&target.id).expect("target markers");
        assert_eq!(markers.len(), 2);
        let unrelated = markers
            .iter()
            .find(|marker| marker.id == unrelated_id)
            .expect("unrelated marker must keep its ID");
        assert_eq!(unrelated.quote, "unrelated target quote");
        assert_eq!(unrelated.note.as_deref(), Some("unrelated target note"));
        let incoming_marker = markers
            .iter()
            .find(|marker| marker.quote == "incoming patch quote")
            .expect("incoming rescued marker");
        assert_ne!(incoming_marker.id, unrelated_id);

        ws.apply_patch(&patch, "2026-12-15T10:06:00Z")
            .expect("idempotent reapply");
        let markers = ws
            .get_markers(&target.id)
            .expect("target markers after reapply");
        assert_eq!(markers.len(), 2);
        assert_eq!(
            markers
                .iter()
                .filter(|marker| marker.quote == "incoming patch quote")
                .count(),
            1
        );
    }

    #[test]
    fn apply_patch_reuses_prior_rescued_marker_after_original_owner_is_deleted() {
        use crate::patch::{WebclipPatch, WebclipPatchItemChange};

        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let first = ws
            .ingest_clip(
                &ingest_html_input(
                    "Patch Reapply Owner",
                    "https://example.test/patch-reapply-owner",
                    Some("owner body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("ingest owner")
            .item;
        let target = ws
            .ingest_clip(
                &ingest_html_input(
                    "Patch Reapply Target",
                    "https://example.test/patch-reapply-target",
                    Some("target body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("ingest target")
            .item;
        upsert_test_marker(
            &mut ws,
            &first.id,
            "patch-reapply-marker",
            10.0,
            "original owner quote",
            None,
        );
        let incoming = Marker {
            id: "patch-reapply-marker".into(),
            item_id: target.id.clone(),
            child_id: None,
            order: 20.0,
            color: MarkerColor::Teal,
            quote: "reapplied rescued quote".into(),
            note: Some("reapplied rescued note".into()),
            anchor: "reapplied rescued quote".into(),
            created: "2026-12-15T09:40:00Z".into(),
            manual: Some(true),
        };
        let patch = WebclipPatch {
            schema: 1,
            exported_at: "2026-12-15T10:00:00Z".into(),
            base_snapshot_at: "2026-12-15T09:00:00Z".into(),
            source_runtime: "singlehtml-memory".into(),
            out_of_scope: None,
            items: vec![WebclipPatchItemChange {
                item_id: target.id.clone(),
                updated_at: "2026-12-15T10:00:00Z".into(),
                fav: None,
                unread: None,
                collection: None,
                tags_add: None,
                tags_remove: None,
                trashed_at: None,
                markers: Some(vec![incoming]),
                note: None,
                base_note_hash: None,
            }],
        };

        ws.apply_patch(&patch, "2026-12-15T10:05:00Z")
            .expect("first patch apply");
        let first_applied = ws.get_markers(&target.id).expect("first applied markers");
        assert_eq!(first_applied.len(), 1);
        let rescued_id = first_applied[0].id.clone();
        assert_ne!(rescued_id, "patch-reapply-marker");
        assert_eq!(first_applied[0].quote, "reapplied rescued quote");
        assert_eq!(
            first_applied[0].note.as_deref(),
            Some("reapplied rescued note")
        );

        ws.delete_marker(&first.id, "patch-reapply-marker")
            .expect("delete original owner marker");
        ws.apply_patch(&patch, "2026-12-15T10:06:00Z")
            .expect("reapply after original owner deletion");

        let reapplied = ws.get_markers(&target.id).expect("reapplied markers");
        assert_eq!(reapplied.len(), 1);
        assert_eq!(reapplied[0].id, rescued_id);
        assert_eq!(
            reapplied
                .iter()
                .filter(|marker| marker.quote == "reapplied rescued quote")
                .count(),
            1
        );
        assert_eq!(
            reapplied
                .iter()
                .filter(|marker| marker.note.as_deref() == Some("reapplied rescued note"))
                .count(),
            1
        );
        assert!(ws.get_markers(&first.id).expect("owner markers").is_empty());
    }

    #[test]
    fn apply_patch_reserves_marker_ids_used_later_in_same_patch() {
        use crate::patch::{WebclipPatch, WebclipPatchItemChange};

        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let first = ws
            .ingest_clip(
                &ingest_html_input(
                    "Patch Reserve First",
                    "https://example.test/patch-reserve-first",
                    Some("first body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("ingest first")
            .item;
        let second = ws
            .ingest_clip(
                &ingest_html_input(
                    "Patch Reserve Second",
                    "https://example.test/patch-reserve-second",
                    Some("second body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("ingest second")
            .item;
        upsert_test_marker(
            &mut ws,
            &first.id,
            "patch-shared-marker",
            10.0,
            "first owner quote",
            None,
        );
        let reserved_later_id =
            patch_rescue_marker_id(&second.id, "patch-shared-marker", "2026-12-15T09:40:00Z", 0);
        let colliding = Marker {
            id: "patch-shared-marker".into(),
            item_id: second.id.clone(),
            child_id: None,
            order: 20.0,
            color: MarkerColor::Teal,
            quote: "collision incoming quote".into(),
            note: None,
            anchor: "collision incoming quote".into(),
            created: "2026-12-15T09:40:00Z".into(),
            manual: Some(true),
        };
        let legitimate_later = Marker {
            id: reserved_later_id.clone(),
            item_id: second.id.clone(),
            child_id: None,
            order: 30.0,
            color: MarkerColor::Purple,
            quote: "legitimate later quote".into(),
            note: None,
            anchor: "legitimate later quote".into(),
            created: "2026-12-15T09:45:00Z".into(),
            manual: Some(true),
        };
        let patch = WebclipPatch {
            schema: 1,
            exported_at: "2026-12-15T10:00:00Z".into(),
            base_snapshot_at: "2026-12-15T09:00:00Z".into(),
            source_runtime: "singlehtml-memory".into(),
            out_of_scope: None,
            items: vec![WebclipPatchItemChange {
                item_id: second.id.clone(),
                updated_at: "2026-12-15T10:00:00Z".into(),
                fav: None,
                unread: None,
                collection: None,
                tags_add: None,
                tags_remove: None,
                trashed_at: None,
                markers: Some(vec![colliding, legitimate_later]),
                note: None,
                base_note_hash: None,
            }],
        };

        ws.apply_patch(&patch, "2026-12-15T10:05:00Z")
            .expect("first patch apply");
        let assert_both_quotes = |ws: &LibraryWorkspace| {
            let second_markers = ws.get_markers(&second.id).expect("second markers");
            assert_eq!(second_markers.len(), 2);
            assert!(
                second_markers
                    .iter()
                    .any(|marker| marker.quote == "collision incoming quote")
            );
            assert!(
                second_markers
                    .iter()
                    .any(|marker| marker.id == reserved_later_id
                        && marker.quote == "legitimate later quote")
            );
        };
        assert_both_quotes(&ws);
        ws.apply_patch(&patch, "2026-12-15T10:06:00Z")
            .expect("second patch apply");
        assert_both_quotes(&ws);
        let first_markers = ws.get_markers(&first.id).expect("first markers");
        assert_eq!(first_markers.len(), 1);
        assert_eq!(first_markers[0].quote, "first owner quote");
    }

    #[test]
    fn apply_patch_preserves_duplicate_incoming_marker_ids_without_overwrite() {
        use crate::patch::{WebclipPatch, WebclipPatchItemChange};

        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let second = ws
            .ingest_clip(
                &ingest_html_input(
                    "Patch Duplicate Target",
                    "https://example.test/patch-duplicate-target",
                    Some("target body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("ingest target")
            .item;
        let duplicate_marker = |order: f64, quote: &str| Marker {
            id: "patch-duplicate-marker".into(),
            item_id: second.id.clone(),
            child_id: None,
            order,
            color: MarkerColor::Teal,
            quote: quote.into(),
            note: None,
            anchor: quote.into(),
            created: "2026-12-15T09:40:00Z".into(),
            manual: Some(true),
        };
        let patch = WebclipPatch {
            schema: 1,
            exported_at: "2026-12-15T10:00:00Z".into(),
            base_snapshot_at: "2026-12-15T09:00:00Z".into(),
            source_runtime: "singlehtml-memory".into(),
            out_of_scope: None,
            items: vec![WebclipPatchItemChange {
                item_id: second.id.clone(),
                updated_at: "2026-12-15T10:00:00Z".into(),
                fav: None,
                unread: None,
                collection: None,
                tags_add: None,
                tags_remove: None,
                trashed_at: None,
                markers: Some(vec![
                    duplicate_marker(20.0, "first duplicate incoming quote"),
                    duplicate_marker(30.0, "second duplicate incoming quote"),
                ]),
                note: None,
                base_note_hash: None,
            }],
        };

        ws.apply_patch(&patch, "2026-12-15T10:05:00Z")
            .expect("first patch apply");
        let assert_both_duplicates = |ws: &LibraryWorkspace| {
            let markers = ws.get_markers(&second.id).expect("second markers");
            let incoming: Vec<_> = markers
                .iter()
                .filter(|marker| marker.quote.contains("duplicate incoming quote"))
                .collect();
            assert_eq!(incoming.len(), 2);
            assert_ne!(incoming[0].id, incoming[1].id);
            assert!(
                incoming
                    .iter()
                    .any(|marker| marker.quote == "first duplicate incoming quote")
            );
            assert!(
                incoming
                    .iter()
                    .any(|marker| marker.quote == "second duplicate incoming quote")
            );
        };
        assert_both_duplicates(&ws);
        ws.apply_patch(&patch, "2026-12-15T10:06:00Z")
            .expect("second patch apply");
        assert_both_duplicates(&ws);
    }

    #[test]
    fn invalid_utf8_legacy_note_is_conflict_preserved_without_blocking_workspace_open() {
        let dir = tempdir().expect("tempdir");
        let (invalid_item, valid_item) = {
            let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
            let invalid = ws
                .ingest_clip(
                    &ingest_html_input(
                        "Invalid Utf8 Note",
                        "https://example.test/invalid-utf8-note",
                        Some("invalid item body"),
                        false,
                        DuplicatePolicy::CreateNew,
                    ),
                    "2026-12-15T10:00:00Z",
                )
                .expect("ingest invalid-note item")
                .item;
            let valid = ws
                .ingest_clip(
                    &ingest_html_input(
                        "Valid Neighbor Note",
                        "https://example.test/valid-neighbor-note",
                        Some("valid item body"),
                        false,
                        DuplicatePolicy::CreateNew,
                    ),
                    "2026-12-15T10:00:00Z",
                )
                .expect("ingest valid-note item")
                .item;
            (invalid, valid)
        };
        let invalid_stem = invalid_item.file_stem.clone().expect("invalid stem");
        let valid_stem = valid_item.file_stem.clone().expect("valid stem");
        let invalid_bytes = vec![0xff, 0xfe, b'n', b'o', b't', b'e', 0x80];
        let invalid_legacy_dir = dir.path().join("notes").join(&invalid_item.id);
        fs::create_dir_all(&invalid_legacy_dir).expect("mkdir invalid legacy notes");
        let invalid_legacy_path = invalid_legacy_dir.join(format!("{invalid_stem}_note.md"));
        fs::write(&invalid_legacy_path, &invalid_bytes).expect("write invalid utf8 note");
        let valid_legacy_dir = dir.path().join("notes").join(&valid_item.id);
        fs::create_dir_all(&valid_legacy_dir).expect("mkdir valid legacy notes");
        fs::write(
            valid_legacy_dir.join(format!("{valid_stem}_note.md")),
            "valid rescued neighbor note",
        )
        .expect("write valid utf8 note");

        let ws = LibraryWorkspace::open(dir.path())
            .expect("invalid utf8 note must not block workspace open");
        assert_eq!(
            ws.get_note(&valid_item.id).expect("valid rescued note"),
            "valid rescued neighbor note"
        );
        assert_eq!(
            ws.get_note(&invalid_item.id)
                .expect("invalid note is not active text"),
            ""
        );
        let clip_dir = dir.path().join(&invalid_item.path);
        let preserved = fs::read_dir(&clip_dir)
            .expect("read invalid clip dir")
            .filter_map(|entry| {
                let entry = entry.ok()?;
                let name = entry.file_name().to_string_lossy().into_owned();
                name.contains("conflict-promotion")
                    .then(|| fs::read(entry.path()).ok())
                    .flatten()
            })
            .collect::<Vec<_>>();
        assert!(
            preserved
                .iter()
                .any(|bytes| bytes.as_slice() == invalid_bytes.as_slice()),
            "invalid legacy bytes must be preserved byte-for-byte as a conflict copy"
        );
        assert!(
            !invalid_legacy_path.exists(),
            "verified malformed legacy bytes may leave the legacy scan path after preservation"
        );
    }

    #[test]
    fn invalid_legacy_note_does_not_resurrect_stale_staged_copy_on_retry() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Invalid Retry Note",
                    "https://example.test/invalid-retry-note",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item = created.item;
        let item_id = item.id.clone();
        let stem = item
            .file_stem
            .clone()
            .filter(|stem| !stem.is_empty())
            .unwrap_or_else(|| item_id.clone());
        ws.save_note(&item_id, "中断前の古いメモ")
            .expect("seed note");
        let target_rel = LibraryWorkspace::clip_rel_path("2026-12-15", &item_id, &stem);
        ws.begin_link_only_promotion(&item, &target_rel, "2026-12-15T10:00:30Z")
            .expect("stage interrupted promotion");
        let clip_dir = dir.path().join(&target_rel);
        let target_note = clip_dir.join(format!("{stem}_note.md"));
        assert!(
            fs::read_to_string(&target_note)
                .expect("staged note before interruption")
                .contains("中断前の古いメモ")
        );

        let invalid_bytes = vec![0xff, b'i', b'n', b'v', b'a', b'l', b'i', b'd', 0x80];
        let legacy_path = dir.path().join(format!("notes/{item_id}/{stem}_note.md"));
        fs::write(&legacy_path, &invalid_bytes).expect("overwrite legacy note with invalid utf8");

        let updated = ws
            .ingest_clip(
                &ingest_html_input(
                    "Invalid Retry Note",
                    "https://example.test/invalid-retry-note",
                    Some("retry body"),
                    false,
                    DuplicatePolicy::Update,
                ),
                "2026-12-15T10:01:00Z",
            )
            .expect("retry interrupted promotion");
        assert_eq!(updated.status, "updated");
        assert_eq!(
            ws.get_note(&item_id).expect("read active note"),
            "",
            "an invalid authoritative legacy note must not revive the stale staged copy"
        );
        assert!(
            !target_note.exists(),
            "the stale staged note must leave the canonical active path"
        );
        let conflict_bytes = fs::read_dir(&clip_dir)
            .expect("read conflict dir")
            .filter_map(|entry| {
                let entry = entry.ok()?;
                entry
                    .file_name()
                    .to_string_lossy()
                    .contains("_note.conflict-promotion-")
                    .then(|| fs::read(entry.path()).ok())
                    .flatten()
            })
            .collect::<Vec<_>>();
        assert!(
            conflict_bytes
                .iter()
                .any(|bytes| bytes.as_slice() == invalid_bytes.as_slice()),
            "invalid authoritative bytes remain byte-for-byte recoverable"
        );
    }

    #[test]
    fn external_target_replacement_before_staged_retire_rename_is_conflict_preserved() {
        let dir = tempdir().expect("tempdir");
        let ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let item_id = "wc-staged-race";
        let stem = "staged-race";
        let clip_dir = dir
            .path()
            .join("clips/2026/12/15/wc-staged-race-staged-race");
        fs::create_dir_all(&clip_dir).expect("create clip dir");
        let target_path = clip_dir.join(format!("{stem}_note.md"));
        let invalid_bytes = vec![0xff, b'o', b'l', b'd', 0x80];
        fs::write(&target_path, &invalid_bytes).expect("write invalid staged note");

        fn replace_with_latest_save(path: &Path) {
            let replacement = path.with_file_name("external-replacement.tmp");
            fs::write(&replacement, "外部エディターの最新保存").expect("write replacement");
            fs::rename(&replacement, path).expect("atomically replace staged note");
        }

        ws.retire_staged_annotation_file_with_after_snapshot_hook(
            item_id,
            &target_path,
            CompanionAnnotationKind::Note,
            stem,
            "2026-12-15T10:01:00Z",
            Some(replace_with_latest_save),
        )
        .expect("retire staged note");

        assert!(!target_path.exists());
        let conflict_bytes = fs::read_dir(&clip_dir)
            .expect("read clip dir")
            .filter_map(|entry| {
                let entry = entry.ok()?;
                entry
                    .file_name()
                    .to_string_lossy()
                    .contains("_note.conflict-promotion-")
                    .then(|| fs::read(entry.path()).ok())
                    .flatten()
            })
            .collect::<Vec<_>>();
        assert!(
            conflict_bytes
                .iter()
                .any(|bytes| bytes.as_slice() == invalid_bytes.as_slice()),
            "the invalid snapshot observed before retirement remains preserved byte-for-byte"
        );
        assert!(
            conflict_bytes
                .iter()
                .any(|bytes| bytes == "外部エディターの最新保存".as_bytes()),
            "the replacement current at the atomic rename is also preserved"
        );
    }

    #[test]
    fn duplicate_rescued_quotation_ids_do_not_block_workspace_open() {
        let dir = tempdir().expect("tempdir");
        let (item_id, stem) = {
            let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
            let created = ws
                .ingest_clip(
                    &ingest_html_input(
                        "Duplicate Quotation IDs",
                        "https://example.test/duplicate-quotation-ids",
                        Some("full content"),
                        false,
                        DuplicatePolicy::Detect,
                    ),
                    "2026-12-15T10:00:00Z",
                )
                .expect("create full clip");
            let item_id = created.item.id.clone();
            let stem = created
                .item
                .file_stem
                .clone()
                .filter(|stem| !stem.is_empty())
                .unwrap_or_else(|| item_id.clone());
            (item_id, stem)
        };
        let legacy_dir = dir.path().join(format!("quotes/{item_id}"));
        fs::create_dir_all(&legacy_dir).expect("mkdir legacy quotes");
        fs::write(
            legacy_dir.join(format!("{stem}_quotation.md")),
            "# Duplicate Quotation IDs_quotation\n\n> first duplicate quote\n<!-- wc:id=mk-dup color=yellow order=10 -->\n\n---\n\n> second duplicate quote\n<!-- wc:id=mk-dup color=teal order=20 -->\n",
        )
        .expect("write duplicate-id quotation");

        let ws = LibraryWorkspace::open(dir.path())
            .expect("duplicate rescued quotation IDs must not block workspace open");
        let markers = ws.get_markers(&item_id).expect("adopted markers");
        assert_eq!(markers.len(), 2, "both quotation blocks are preserved");
        assert_ne!(
            markers[0].id, markers[1].id,
            "duplicate imported IDs are made unique before writing state.db"
        );
        assert!(
            markers
                .iter()
                .any(|marker| marker.quote == "first duplicate quote")
        );
        assert!(
            markers
                .iter()
                .any(|marker| marker.quote == "second duplicate quote")
        );
    }

    #[test]
    fn invalid_utf8_active_note_does_not_block_workspace_open() {
        let dir = tempdir().expect("tempdir");
        let (item_id, note_path) = {
            let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
            let item = ws
                .ingest_clip(
                    &ingest_html_input(
                        "Invalid Active Note",
                        "https://example.test/invalid-active-note",
                        Some("active note item body"),
                        false,
                        DuplicatePolicy::CreateNew,
                    ),
                    "2026-12-15T10:00:00Z",
                )
                .expect("ingest item")
                .item;
            let stem = item.file_stem.clone().expect("file stem");
            let note_path = dir.path().join(&item.path).join(format!("{stem}_note.md"));
            write_text_atomic(
                &note_path,
                "# Invalid Active Note_note\n\nvalid before corruption\n",
            )
            .expect("write initial note");
            (item.id, note_path)
        };
        fs::write(&note_path, [0xff, 0xfe, b'b', b'a', b'd', 0x80])
            .expect("corrupt active note bytes");

        let reopened = LibraryWorkspace::open(dir.path())
            .expect("one invalid utf8 active note must not block workspace open");
        assert_eq!(
            reopened
                .get_note(&item_id)
                .expect("read invalid note safely"),
            "",
            "invalid utf8 note bytes are treated as unavailable rather than blocking startup"
        );
        assert!(
            !fs::read(&note_path)
                .expect("invalid note bytes remain on disk")
                .is_empty(),
            "the invalid file is not deleted or rewritten implicitly"
        );
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_active_note_is_not_read_from_outside_workspace() {
        let dir = tempdir().expect("tempdir");
        let outside = tempdir().expect("outside tempdir");
        let (item_id, note_path) = {
            let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
            let item = ws
                .ingest_clip(
                    &ingest_html_input(
                        "Symlinked Active Note",
                        "https://example.test/symlinked-active-note",
                        Some("symlink note item body"),
                        false,
                        DuplicatePolicy::CreateNew,
                    ),
                    "2026-12-15T10:00:00Z",
                )
                .expect("ingest item")
                .item;
            let stem = item.file_stem.clone().expect("file stem");
            (
                item.id,
                dir.path().join(&item.path).join(format!("{stem}_note.md")),
            )
        };
        let outside_note = outside.path().join("outside-note.md");
        fs::write(&outside_note, "outside workspace secret").expect("write outside note");
        if note_path.exists() {
            fs::remove_file(&note_path).expect("remove seed note");
        }
        std::os::unix::fs::symlink(&outside_note, &note_path).expect("symlink active note outside");

        let reopened = LibraryWorkspace::open(dir.path())
            .expect("symlinked note must not block workspace open");
        assert_eq!(
            reopened
                .get_note(&item_id)
                .expect("read symlinked note safely"),
            "",
            "a symlinked active note must not expose workspace-external content"
        );
        assert_eq!(
            fs::read_to_string(&outside_note).expect("outside note remains"),
            "outside workspace secret"
        );
    }

    #[test]
    fn imported_rescue_suffixes_reserve_original_ids_used_later_in_same_file() {
        let dir = tempdir().expect("tempdir");
        let ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let item_id = "wc-imported-id-reservation";
        let mut markers = ["x", "x", "x-rescued-1"]
            .into_iter()
            .enumerate()
            .map(|(index, id)| Marker {
                id: id.into(),
                item_id: item_id.into(),
                child_id: None,
                order: index as f64,
                color: MarkerColor::Blue,
                quote: format!("quote {id} #{index}"),
                note: None,
                anchor: format!("quote {id}"),
                created: "2026-12-15T10:00:00Z".into(),
                manual: Some(true),
            })
            .collect::<Vec<_>>();

        ws.uniquify_adopted_marker_ids(item_id, &mut markers)
            .expect("uniquify imported ids");

        assert_eq!(markers[0].id, "x");
        assert_eq!(
            markers[2].id, "x-rescued-1",
            "an originally unique later ID must keep its patch-matching identity"
        );
        assert_ne!(
            markers[1].id, "x-rescued-1",
            "the duplicate must not consume that original later ID"
        );
        assert_eq!(
            markers
                .iter()
                .map(|marker| marker.id.as_str())
                .collect::<HashSet<_>>()
                .len(),
            3,
            "all imported quotation rows must remain distinct"
        );
    }

    #[test]
    fn generated_rescued_quotation_ids_are_unique_across_items() {
        let dir = tempdir().expect("tempdir");
        let mut fixtures = Vec::new();
        {
            let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
            for (title, url, quote) in [
                (
                    "Generated ID Rescue A",
                    "https://example.test/generated-id-rescue-a",
                    "first generated quote",
                ),
                (
                    "Generated ID Rescue B",
                    "https://example.test/generated-id-rescue-b",
                    "second generated quote",
                ),
            ] {
                let created = ws
                    .ingest_clip(
                        &ingest_html_input(
                            title,
                            url,
                            Some("full content"),
                            false,
                            DuplicatePolicy::Detect,
                        ),
                        "2026-12-15T10:00:00Z",
                    )
                    .expect("create full clip");
                let stem = created
                    .item
                    .file_stem
                    .clone()
                    .filter(|stem| !stem.is_empty())
                    .unwrap_or_else(|| created.item.id.clone());
                fixtures.push((created.item.id.clone(), stem, quote));
            }
        }
        for (item_id, stem, quote) in &fixtures {
            let legacy_dir = dir.path().join(format!("quotes/{item_id}"));
            fs::create_dir_all(&legacy_dir).expect("mkdir legacy quotes");
            fs::write(
                legacy_dir.join(format!("{stem}_quotation.md")),
                format!("# Generated_quotation\n\n> {quote}\n"),
            )
            .expect("write id-less quotation");
        }

        let ws = LibraryWorkspace::open(dir.path())
            .expect("generated duplicate IDs must not block workspace open");
        let mut seen_ids = HashSet::new();
        for (item_id, _, quote) in &fixtures {
            let markers = ws.get_markers(item_id).expect("markers");
            assert_eq!(markers.len(), 1);
            assert_eq!(markers[0].quote, *quote);
            assert!(
                seen_ids.insert(markers[0].id.clone()),
                "generated marker IDs must be unique across items"
            );
        }
    }

    #[test]
    fn authoritative_legacy_delete_before_projection_removes_staged_target_copy() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Legacy Delete Race",
                    "https://example.test/legacy-delete-race",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item = created.item.clone();
        let item_id = item.id.clone();
        let stem = item
            .file_stem
            .clone()
            .filter(|stem| !stem.is_empty())
            .unwrap_or_else(|| item_id.clone());
        ws.save_note(&item_id, "note deleted before projection")
            .expect("write legacy note");
        let target_rel = LibraryWorkspace::clip_rel_path("2026-12-15", &item_id, &stem);
        let journal = ws
            .begin_link_only_promotion(&item, &target_rel, "2026-12-15T10:01:00Z")
            .expect("stage promotion");
        let target_note = dir
            .path()
            .join(&journal.target_path)
            .join(format!("{stem}_note.md"));
        assert!(target_note.exists(), "initial staging copied the note");

        fs::remove_file(dir.path().join(format!("notes/{item_id}/{stem}_note.md")))
            .expect("delete authoritative legacy note");
        ws.refresh_link_only_promotion_staging(&item, &journal, "2026-12-15T10:01:30Z")
            .expect("refresh authoritative staging");

        assert!(
            !target_note.exists(),
            "a legacy note deleted before projection must not be resurrected as the active note"
        );
    }

    #[test]
    fn authoritative_quotation_delete_before_projection_clears_adopted_marker_state() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Legacy Quotation Delete Race",
                    "https://example.test/legacy-quotation-delete-race",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item = created.item.clone();
        let item_id = item.id.clone();
        let stem = item
            .file_stem
            .clone()
            .filter(|stem| !stem.is_empty())
            .unwrap_or_else(|| item_id.clone());
        ws.upsert_marker(&Marker {
            id: "mk-delete-race".into(),
            item_id: item_id.clone(),
            child_id: None,
            order: 10.0,
            color: MarkerColor::Yellow,
            quote: "quotation deleted before projection".into(),
            note: None,
            anchor: String::new(),
            created: "2026-12-15T10:00:30Z".into(),
            manual: None,
        })
        .expect("write legacy quotation");
        // TD-12: keep verifying pre-TD-12 legacy rescue — the authoritative file of
        // an unmigrated workspace lives at the compatibility location.
        relocate_quotation_to_legacy_notes(dir.path(), &item_id, &stem);
        let target_rel = LibraryWorkspace::clip_rel_path("2026-12-15", &item_id, &stem);
        let journal = ws
            .begin_link_only_promotion(&item, &target_rel, "2026-12-15T10:01:00Z")
            .expect("stage promotion");
        let target_quotation = dir
            .path()
            .join(&journal.target_path)
            .join(format!("{stem}_quotation.md"));
        assert!(
            target_quotation.exists(),
            "initial staging copied the quotation"
        );
        assert_eq!(ws.get_markers(&item_id).expect("markers").len(), 1);

        fs::remove_file(
            dir.path()
                .join(format!("notes/{item_id}/{stem}_quotation.md")),
        )
        .expect("delete authoritative legacy quotation");
        ws.refresh_link_only_promotion_staging(&item, &journal, "2026-12-15T10:01:30Z")
            .expect("refresh authoritative staging");

        assert!(
            !target_quotation.exists(),
            "a legacy quotation deleted before projection must not remain active"
        );
        assert!(
            ws.get_markers(&item_id).expect("markers").is_empty(),
            "adopted marker state must not regenerate a quotation deleted before projection"
        );
    }

    #[test]
    fn resume_rejects_journaled_target_that_does_not_belong_to_item() {
        let dir = tempdir().expect("tempdir");
        let (item_id, stem) = {
            let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
            let created = ws
                .ingest_clip(
                    &ingest_html_input(
                        "Mismatched Journal Target",
                        "https://example.test/mismatched-journal-target",
                        None,
                        true,
                        DuplicatePolicy::Detect,
                    ),
                    "2026-12-15T10:00:00Z",
                )
                .expect("create link-only");
            let item_id = created.item.id.clone();
            let stem = created
                .item
                .file_stem
                .clone()
                .filter(|stem| !stem.is_empty())
                .unwrap_or_else(|| item_id.clone());
            ws.save_note(&item_id, "legacy note must stay local")
                .expect("write legacy note");
            (item_id, stem)
        };
        let wrong_target = "clips/2026/12/15/wc-other-item-shared/";
        let journal = LinkOnlyPromotionJournal {
            schema: 1,
            item_id: item_id.clone(),
            target_path: wrong_target.into(),
            file_stem: stem.clone(),
            note_target: format!("{wrong_target}{stem}_note.md"),
            quotation_target: format!("{wrong_target}{stem}_quotation.md"),
            legacy_note_paths: vec![format!("notes/{item_id}/{stem}_note.md")],
            legacy_quotation_paths: vec![],
            status: "started".into(),
            created_at: "2026-12-15T10:02:00Z".into(),
            updated_at: "2026-12-15T10:02:00Z".into(),
        };
        let journal_path = dir
            .path()
            .join(".webclip-migrations/link-only-promotion")
            .join(format!("{item_id}.json"));
        fs::create_dir_all(journal_path.parent().expect("journal parent"))
            .expect("mkdir journal parent");
        fs::write(
            &journal_path,
            serde_json::to_string_pretty(&journal).expect("serialize journal"),
        )
        .expect("write journal");

        let _ws = LibraryWorkspace::open(dir.path()).expect("reopen workspace");
        assert!(
            !dir.path().join(wrong_target).exists(),
            "a mismatched journal must not write annotations into another item directory"
        );
        assert!(journal_path.exists(), "invalid journal remains as evidence");
        assert!(
            dir.path()
                .join(format!("notes/{item_id}/{stem}_note.md"))
                .exists(),
            "legacy note remains in place for recovery"
        );
    }

    #[test]
    fn malformed_promotion_journal_does_not_block_workspace_open() {
        let dir = tempdir().expect("tempdir");
        let item_id = {
            let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
            let created = ws
                .ingest_clip(
                    &ingest_html_input(
                        "Malformed Journal Open",
                        "https://example.test/malformed-journal-open",
                        None,
                        true,
                        DuplicatePolicy::Detect,
                    ),
                    "2026-12-15T10:00:00Z",
                )
                .expect("create link-only");
            created.item.id.clone()
        };
        let journal_path = dir
            .path()
            .join(".webclip-migrations/link-only-promotion")
            .join(format!("{item_id}.json"));
        fs::create_dir_all(journal_path.parent().expect("journal parent"))
            .expect("mkdir journal parent");
        fs::write(&journal_path, [0xff, 0xfe, 0x00]).expect("write non-utf8 journal");

        let ws = LibraryWorkspace::open(dir.path()).expect("malformed journal must not block open");
        assert!(
            ws.state()
                .get_item_including_trashed(&item_id)
                .expect("load item")
                .is_some()
        );
        assert!(
            journal_path.exists(),
            "the unrecoverable journal is left as recovery evidence"
        );
    }

    #[test]
    fn purge_keeps_malformed_promotion_journal_as_recovery_evidence() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Malformed Journal Purge",
                    "https://example.test/malformed-journal-purge",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item_id = created.item.id.clone();
        let journal_path = ws.promotion_journal_path(&item_id).expect("journal path");
        fs::create_dir_all(journal_path.parent().expect("journal parent"))
            .expect("mkdir journal parent");
        fs::write(&journal_path, "not a promotion journal").expect("write malformed journal");

        ws.purge_items(&[item_id]).expect("purge item");
        assert!(
            journal_path.exists(),
            "an unreadable or unvalidated journal must remain as the only recovery pointer"
        );
    }

    #[cfg(unix)]
    #[test]
    fn purge_keeps_journal_when_interrupted_target_cannot_be_removed() {
        let dir = tempdir().expect("tempdir");
        let outside = tempdir().expect("outside clips");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Unremovable Purge Target",
                    "https://example.test/unremovable-purge-target",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item_id = created.item.id.clone();
        let stem = created
            .item
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| item_id.clone());
        let target_rel = format!("clips/2026/12/15/{item_id}-{stem}/");
        let outside_target = outside.path().join(target_rel.trim_end_matches('/'));
        fs::create_dir_all(&outside_target).expect("mkdir outside target");
        fs::write(outside_target.join("article.md"), "leftover").expect("write leftover");
        std::os::unix::fs::symlink(outside.path().join("clips"), dir.path().join("clips"))
            .expect("symlink clips outside workspace");
        let journal = LinkOnlyPromotionJournal {
            schema: 1,
            item_id: item_id.clone(),
            target_path: target_rel.clone(),
            file_stem: stem,
            note_target: format!("{target_rel}note.md"),
            quotation_target: format!("{target_rel}quotation.md"),
            legacy_note_paths: Vec::new(),
            legacy_quotation_paths: Vec::new(),
            status: "files-verified".into(),
            created_at: "2026-12-15T10:01:00Z".into(),
            updated_at: "2026-12-15T10:01:00Z".into(),
        };
        ws.write_promotion_journal(&journal).expect("write journal");
        let journal_path = ws.promotion_journal_path(&item_id).expect("journal path");

        ws.purge_items(&[item_id]).expect("purge item");
        assert!(
            journal_path.exists(),
            "journal must remain as recovery evidence when the target was not removed"
        );
        assert!(outside_target.join("article.md").exists());
    }

    #[cfg(unix)]
    #[test]
    fn open_retries_retained_purge_journal_target_after_item_row_is_gone() {
        let dir = tempdir().expect("tempdir");
        let outside = tempdir().expect("outside clips");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Retained Purge Journal",
                    "https://example.test/retained-purge-journal",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item_id = created.item.id.clone();
        let stem = created
            .item
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| item_id.clone());
        let target_rel = format!("clips/2026/12/15/{item_id}-{stem}/");
        let outside_target = outside.path().join(target_rel.trim_end_matches('/'));
        fs::create_dir_all(&outside_target).expect("mkdir outside target");
        fs::write(outside_target.join("article.md"), "leftover").expect("write leftover");
        std::os::unix::fs::symlink(outside.path().join("clips"), dir.path().join("clips"))
            .expect("symlink clips outside workspace");
        let journal = LinkOnlyPromotionJournal {
            schema: 1,
            item_id: item_id.clone(),
            target_path: target_rel.clone(),
            file_stem: stem,
            note_target: format!("{target_rel}note.md"),
            quotation_target: format!("{target_rel}quotation.md"),
            legacy_note_paths: Vec::new(),
            legacy_quotation_paths: Vec::new(),
            status: "files-verified".into(),
            created_at: "2026-12-15T10:01:00Z".into(),
            updated_at: "2026-12-15T10:01:00Z".into(),
        };
        ws.write_promotion_journal(&journal).expect("write journal");
        let journal_path = ws.promotion_journal_path(&item_id).expect("journal path");
        ws.purge_items(std::slice::from_ref(&item_id))
            .expect("purge item while target is unreachable");
        assert!(journal_path.exists());
        assert!(outside_target.join("article.md").exists());
        drop(ws);

        fs::remove_file(dir.path().join("clips")).expect("remove clips symlink");
        fs::rename(outside.path().join("clips"), dir.path().join("clips"))
            .expect("move interrupted target back into the workspace");
        let workspace_target = dir.path().join(target_rel.trim_end_matches('/'));
        assert!(workspace_target.join("article.md").exists());

        let _ws = LibraryWorkspace::open(dir.path()).expect("reopen workspace");
        assert!(
            !workspace_target.exists(),
            "a valid retained purge journal must retry target cleanup after the item row is gone"
        );
        assert!(
            !journal_path.exists(),
            "the journal can be discarded once its validated leftover target is gone"
        );
    }

    #[cfg(unix)]
    #[test]
    fn open_retains_orphan_purge_journal_while_target_parent_is_broken_symlink() {
        let dir = tempdir().expect("tempdir");
        let outside = tempdir().expect("outside clips");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Broken Symlink Journal",
                    "https://example.test/broken-symlink-journal",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item_id = created.item.id.clone();
        let stem = created
            .item
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| item_id.clone());
        let target_rel = format!("clips/2026/12/15/{item_id}-{stem}/");
        let outside_target = outside.path().join(target_rel.trim_end_matches('/'));
        fs::create_dir_all(&outside_target).expect("mkdir outside target");
        fs::write(outside_target.join("article.md"), "leftover").expect("write leftover");
        std::os::unix::fs::symlink(outside.path().join("clips"), dir.path().join("clips"))
            .expect("symlink clips outside workspace");
        let journal = LinkOnlyPromotionJournal {
            schema: 1,
            item_id: item_id.clone(),
            target_path: target_rel.clone(),
            file_stem: stem.clone(),
            note_target: format!("{target_rel}{stem}_note.md"),
            quotation_target: format!("{target_rel}{stem}_quotation.md"),
            legacy_note_paths: Vec::new(),
            legacy_quotation_paths: Vec::new(),
            status: "files-verified".into(),
            created_at: "2026-12-15T10:01:00Z".into(),
            updated_at: "2026-12-15T10:01:00Z".into(),
        };
        ws.write_promotion_journal(&journal).expect("write journal");
        let journal_path = ws.promotion_journal_path(&item_id).expect("journal path");
        ws.purge_items(std::slice::from_ref(&item_id))
            .expect("purge item while target is unreachable");
        assert!(journal_path.exists());
        drop(ws);

        fs::rename(
            outside.path().join("clips"),
            outside.path().join("clips-offline"),
        )
        .expect("make the clips symlink dangle without deleting recoverable content");
        let _ws = LibraryWorkspace::open(dir.path()).expect("reopen with dangling clips symlink");
        assert!(
            journal_path.exists(),
            "a dangling target parent must retain the journal instead of treating the target as proven absent"
        );
    }

    #[cfg(unix)]
    #[test]
    fn orphan_purge_journal_unlinks_symlinked_target_without_touching_target_contents() {
        let dir = tempdir().expect("tempdir");
        let outside = tempdir().expect("outside victim");
        fs::write(outside.path().join("victim.txt"), "victim").expect("write victim");
        let item_id = "wc-20261215-1000-abcd";
        let target_rel = format!("clips/2026/12/15/{item_id}-orphaned/");
        let target_dir = dir.path().join(target_rel.trim_end_matches('/'));
        fs::create_dir_all(target_dir.parent().expect("target parent")).expect("mkdir parent");
        std::os::unix::fs::symlink(outside.path(), &target_dir).expect("symlink target");
        let ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let journal = LinkOnlyPromotionJournal {
            schema: 1,
            item_id: item_id.into(),
            target_path: target_rel.clone(),
            file_stem: "orphaned".into(),
            note_target: format!("{target_rel}orphaned_note.md"),
            quotation_target: format!("{target_rel}orphaned_quotation.md"),
            legacy_note_paths: Vec::new(),
            legacy_quotation_paths: Vec::new(),
            status: "files-verified".into(),
            created_at: "2026-12-15T10:01:00Z".into(),
            updated_at: "2026-12-15T10:01:00Z".into(),
        };
        ws.write_promotion_journal(&journal).expect("write journal");
        let journal_path = ws.promotion_journal_path(item_id).expect("journal path");
        drop(ws);

        let _ws = LibraryWorkspace::open(dir.path()).expect("reopen workspace");
        assert!(
            matches!(
                fs::symlink_metadata(&target_dir),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound
            ),
            "the workspace symlink itself should be unlinked"
        );
        assert!(
            outside.path().join("victim.txt").exists(),
            "unlinking the workspace symlink must not delete the symlink target outside the workspace"
        );
        assert!(
            !journal_path.exists(),
            "the journal can be removed once the symlinked workspace target is gone"
        );
    }

    #[test]
    fn orphan_purge_journal_cannot_target_clip_owned_by_longer_item_id() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let victim = ws
            .ingest_clip(
                &ingest_html_input(
                    "Victim Clip",
                    "https://example.test/victim-clip",
                    Some("victim payload"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create victim clip")
            .item;
        assert!(!victim.path.is_empty());
        let malicious_item_id = victim
            .id
            .get(..16)
            .expect("generated victim ID should have a hyphenated prefix")
            .to_string();
        assert_ne!(malicious_item_id, victim.id);
        assert!(
            ws.state
                .get_item_including_trashed(&malicious_item_id)
                .expect("check malicious prefix")
                .is_none()
        );
        let stem = victim
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| victim.id.clone());
        let journal = LinkOnlyPromotionJournal {
            schema: 1,
            item_id: malicious_item_id.clone(),
            target_path: victim.path.clone(),
            file_stem: stem,
            note_target: format!("{}victim_note.md", victim.path),
            quotation_target: format!("{}victim_quotation.md", victim.path),
            legacy_note_paths: Vec::new(),
            legacy_quotation_paths: Vec::new(),
            status: "files-verified".into(),
            created_at: "2026-12-15T10:01:00Z".into(),
            updated_at: "2026-12-15T10:01:00Z".into(),
        };
        ws.write_promotion_journal(&journal)
            .expect("write attacker-controlled journal");
        let journal_path = ws
            .promotion_journal_path(&malicious_item_id)
            .expect("journal path");
        let victim_dir = dir.path().join(victim.path.trim_end_matches('/'));
        assert!(victim_dir.join("article.md").exists());
        drop(ws);

        let _ws = LibraryWorkspace::open(dir.path()).expect("reopen workspace");
        assert!(
            victim_dir.join("article.md").exists(),
            "an orphan journal whose item ID is only a prefix of another clip leaf must not delete that clip"
        );
        assert!(
            journal_path.exists(),
            "the unvalidated journal must remain as recovery evidence rather than being consumed"
        );
    }

    #[test]
    fn orphan_purge_journal_cannot_target_legacy_item_whose_id_prefixes_generated_owner() {
        let dir = tempdir().expect("tempdir");
        let victim_id = "wc-20261215";
        let generated_owner_id = "wc-20261215-1000-abcd";
        let victim_rel = format!("clips/2026/12/15/{generated_owner_id}-legacy-victim/");
        let victim_dir = dir.path().join(victim_rel.trim_end_matches('/'));
        fs::create_dir_all(&victim_dir).expect("mkdir victim");
        fs::write(victim_dir.join("article.md"), "legacy victim").expect("write victim");
        write_catalog_jsonl_atomic(
            &dir.path().join("catalog.jsonl"),
            &[CatalogRecord {
                schema: 1,
                id: victim_id.into(),
                title: "Legacy victim".into(),
                url: "https://example.test/legacy-victim".into(),
                host: "example.test".into(),
                format: ClipFormat::Html,
                path: victim_rel.clone(),
                file_stem: "legacy-victim".into(),
                saved_at: "2026-12-15T10:00:00Z".into(),
                updated_at: "2026-12-15T10:00:00Z".into(),
                size_bytes: 13,
                excerpt: String::new(),
                cover_url: None,
                cover_path: None,
                link_only: false,
                pages: None,
                duration_sec: None,
                dimensions: None,
                children: Vec::new(),
            }],
        )
        .expect("write victim catalog");
        let ws = LibraryWorkspace::open(dir.path()).expect("open victim workspace");
        assert!(
            ws.state
                .get_item_including_trashed(victim_id)
                .expect("load victim")
                .is_some()
        );
        assert!(
            ws.state
                .get_item_including_trashed(generated_owner_id)
                .expect("check generated owner")
                .is_none()
        );
        let journal = LinkOnlyPromotionJournal {
            schema: 1,
            item_id: generated_owner_id.into(),
            target_path: victim_rel.clone(),
            file_stem: "legacy-victim".into(),
            note_target: format!("{victim_rel}legacy-victim_note.md"),
            quotation_target: format!("{victim_rel}legacy-victim_quotation.md"),
            legacy_note_paths: Vec::new(),
            legacy_quotation_paths: Vec::new(),
            status: "files-verified".into(),
            created_at: "2026-12-15T10:01:00Z".into(),
            updated_at: "2026-12-15T10:01:00Z".into(),
        };
        ws.write_promotion_journal(&journal)
            .expect("write attacker-controlled journal");
        drop(ws);

        let _ws = LibraryWorkspace::open(dir.path()).expect("reopen workspace");
        assert!(
            victim_dir.join("article.md").exists(),
            "a structurally valid generated-ID journal must not delete a legacy item whose existing ID is a prefix of that generated ID"
        );
        let journal_path = _ws
            .promotion_journal_path(generated_owner_id)
            .expect("journal path");
        assert!(
            journal_path.exists(),
            "the ambiguous journal must remain as recovery evidence"
        );
    }

    #[test]
    fn purge_journal_cannot_target_clip_owned_by_longer_item_id() {
        let dir = tempdir().expect("tempdir");
        let victim_id = "wc-20261215-1000-abcd";
        let purge_id = "wc-20261215-1000";
        let victim_rel = format!("clips/2026/12/15/{victim_id}-victim/");
        let victim_dir = dir.path().join(victim_rel.trim_end_matches('/'));
        fs::create_dir_all(&victim_dir).expect("mkdir victim");
        fs::write(victim_dir.join("article.md"), "victim").expect("write victim");
        let record = |id: &str, path: String, link_only: bool| CatalogRecord {
            schema: 1,
            id: id.into(),
            title: format!("Record {id}"),
            url: format!("https://example.test/{id}"),
            host: "example.test".into(),
            format: ClipFormat::Html,
            path,
            file_stem: "victim".into(),
            saved_at: "2026-12-15T10:00:00Z".into(),
            updated_at: "2026-12-15T10:00:00Z".into(),
            size_bytes: 6,
            excerpt: String::new(),
            cover_url: None,
            cover_path: None,
            link_only,
            pages: None,
            duration_sec: None,
            dimensions: None,
            children: Vec::new(),
        };
        write_catalog_jsonl_atomic(
            &dir.path().join("catalog.jsonl"),
            &[
                record(victim_id, victim_rel.clone(), false),
                record(purge_id, String::new(), true),
            ],
        )
        .expect("write catalog");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let journal = LinkOnlyPromotionJournal {
            schema: 1,
            item_id: purge_id.into(),
            target_path: victim_rel.clone(),
            file_stem: "victim".into(),
            note_target: format!("{victim_rel}victim_note.md"),
            quotation_target: format!("{victim_rel}victim_quotation.md"),
            legacy_note_paths: Vec::new(),
            legacy_quotation_paths: Vec::new(),
            status: "files-verified".into(),
            created_at: "2026-12-15T10:01:00Z".into(),
            updated_at: "2026-12-15T10:01:00Z".into(),
        };
        ws.write_promotion_journal(&journal)
            .expect("write attacker-controlled journal");
        let journal_path = ws.promotion_journal_path(purge_id).expect("journal path");

        ws.purge_items(&[purge_id.into()])
            .expect("purge prefix item");
        assert!(
            victim_dir.join("article.md").exists(),
            "purge-time journal cleanup must not use a prefix match to delete a longer item ID's clip"
        );
        assert!(
            journal_path.exists(),
            "the ambiguous journal must remain as recovery evidence"
        );
    }

    #[test]
    fn resume_journal_cannot_stage_into_clip_owned_by_longer_item_id() {
        let dir = tempdir().expect("tempdir");
        let victim_id = "wc-20261215-1000-abcd";
        let link_only_id = "wc-20261215-1000";
        let victim_rel = format!("clips/2026/12/15/{victim_id}-victim/");
        let victim_dir = dir.path().join(victim_rel.trim_end_matches('/'));
        fs::create_dir_all(&victim_dir).expect("mkdir victim");
        fs::write(victim_dir.join("article.md"), "victim").expect("write victim");
        let legacy_note_dir = dir.path().join("notes").join(link_only_id);
        fs::create_dir_all(&legacy_note_dir).expect("mkdir legacy note");
        fs::write(legacy_note_dir.join("prefix_note.md"), "prefix note").expect("write note");
        let record = |id: &str, path: String, stem: &str, link_only: bool| CatalogRecord {
            schema: 1,
            id: id.into(),
            title: format!("Record {id}"),
            url: format!("https://example.test/{id}"),
            host: "example.test".into(),
            format: ClipFormat::Html,
            path,
            file_stem: stem.into(),
            saved_at: "2026-12-15T10:00:00Z".into(),
            updated_at: "2026-12-15T10:00:00Z".into(),
            size_bytes: 6,
            excerpt: String::new(),
            cover_url: None,
            cover_path: None,
            link_only,
            pages: None,
            duration_sec: None,
            dimensions: None,
            children: Vec::new(),
        };
        write_catalog_jsonl_atomic(
            &dir.path().join("catalog.jsonl"),
            &[
                record(victim_id, victim_rel.clone(), "victim", false),
                record(link_only_id, String::new(), "prefix", true),
            ],
        )
        .expect("write catalog");
        let ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let journal = LinkOnlyPromotionJournal {
            schema: 1,
            item_id: link_only_id.into(),
            target_path: victim_rel.clone(),
            file_stem: "prefix".into(),
            note_target: format!("{victim_rel}prefix_note.md"),
            quotation_target: format!("{victim_rel}prefix_quotation.md"),
            legacy_note_paths: vec![format!("notes/{link_only_id}/prefix_note.md")],
            legacy_quotation_paths: Vec::new(),
            status: "files-verified".into(),
            created_at: "2026-12-15T10:01:00Z".into(),
            updated_at: "2026-12-15T10:01:00Z".into(),
        };
        ws.write_promotion_journal(&journal)
            .expect("write attacker-controlled journal");
        let journal_path = ws
            .promotion_journal_path(link_only_id)
            .expect("journal path");
        drop(ws);

        let _ws = LibraryWorkspace::open(dir.path()).expect("reopen workspace");
        assert!(
            !victim_dir.join("prefix_note.md").exists(),
            "resume must not stage annotations into a longer item ID's clip through a prefix-only ownership match"
        );
        assert!(
            victim_dir.join("article.md").exists(),
            "the victim clip payload must remain intact"
        );
        assert!(
            journal_path.exists(),
            "the ambiguous journal must remain as recovery evidence"
        );
    }

    #[test]
    fn purge_journal_cleanup_supports_legacy_unsuffixed_item_id_when_unambiguous() {
        let dir = tempdir().expect("tempdir");
        let legacy_id = "wc-20261215-1000";
        let target_rel = format!("clips/2026/12/15/{legacy_id}-legacy/");
        let target_dir = dir.path().join(target_rel.trim_end_matches('/'));
        fs::create_dir_all(&target_dir).expect("mkdir target");
        fs::write(target_dir.join("article.md"), "legacy leftover").expect("write leftover");
        write_catalog_jsonl_atomic(
            &dir.path().join("catalog.jsonl"),
            &[CatalogRecord {
                schema: 1,
                id: legacy_id.into(),
                title: "Legacy link-only".into(),
                url: "https://example.test/legacy-link-only".into(),
                host: "example.test".into(),
                format: ClipFormat::Html,
                path: String::new(),
                file_stem: "legacy".into(),
                saved_at: "2026-12-15T10:00:00Z".into(),
                updated_at: "2026-12-15T10:00:00Z".into(),
                size_bytes: 0,
                excerpt: String::new(),
                cover_url: None,
                cover_path: None,
                link_only: true,
                pages: None,
                duration_sec: None,
                dimensions: None,
                children: Vec::new(),
            }],
        )
        .expect("write catalog");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let journal = LinkOnlyPromotionJournal {
            schema: 1,
            item_id: legacy_id.into(),
            target_path: target_rel.clone(),
            file_stem: "legacy".into(),
            note_target: format!("{target_rel}legacy_note.md"),
            quotation_target: format!("{target_rel}legacy_quotation.md"),
            legacy_note_paths: Vec::new(),
            legacy_quotation_paths: Vec::new(),
            status: "files-verified".into(),
            created_at: "2026-12-15T10:01:00Z".into(),
            updated_at: "2026-12-15T10:01:00Z".into(),
        };
        ws.write_promotion_journal(&journal).expect("write journal");
        let journal_path = ws.promotion_journal_path(legacy_id).expect("journal path");

        ws.purge_items(&[legacy_id.into()])
            .expect("purge legacy item");
        assert!(
            !target_dir.exists(),
            "an unambiguous legacy item ID remains a valid owner for purge-time journal cleanup"
        );
        assert!(
            !journal_path.exists(),
            "the journal can be removed once the validated legacy target is gone"
        );
    }

    #[test]
    fn generated_clip_item_id_validation_accepts_spec_base32_suffix() {
        assert!(LibraryWorkspace::is_generated_clip_item_id(
            "wc-20261031-0142-a9k2"
        ));
        assert!(!LibraryWorkspace::is_generated_clip_item_id(
            "wc-20261031-0142"
        ));
        assert!(!LibraryWorkspace::is_generated_clip_item_id(
            "wc-20261031-0142-A9K2"
        ));
    }

    #[cfg(unix)]
    #[test]
    fn open_keeps_symlinked_promotion_journal_as_evidence_without_blocking_workspace() {
        let dir = tempdir().expect("tempdir");
        let outside = tempdir().expect("outside clips");
        let legacy_id = "wc-20261215-1000";
        write_catalog_jsonl_atomic(
            &dir.path().join("catalog.jsonl"),
            &[CatalogRecord {
                schema: 1,
                id: legacy_id.into(),
                title: "Legacy symlink promotion".into(),
                url: "https://example.test/legacy-symlink-promotion".into(),
                host: "example.test".into(),
                format: ClipFormat::Html,
                path: String::new(),
                file_stem: "legacy".into(),
                saved_at: "2026-12-15T10:00:00Z".into(),
                updated_at: "2026-12-15T10:00:00Z".into(),
                size_bytes: 0,
                excerpt: String::new(),
                cover_url: None,
                cover_path: None,
                link_only: true,
                pages: None,
                duration_sec: None,
                dimensions: None,
                children: Vec::new(),
            }],
        )
        .expect("write catalog");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        ws.save_note(legacy_id, "legacy note before promotion")
            .expect("seed legacy note");
        std::os::unix::fs::symlink(outside.path().join("clips"), dir.path().join("clips"))
            .expect("symlink clips outside workspace");

        let mut update = ingest_html_input(
            "Legacy symlink promotion",
            "https://example.test/legacy-symlink-promotion",
            Some("promoted body"),
            false,
            DuplicatePolicy::Update,
        );
        update.link_only = Some(false);
        let error = ws
            .ingest_clip(&update, "2026-12-15T10:02:00Z")
            .expect_err("promotion must refuse to write through the symlinked clips parent");
        assert!(
            error.to_string().contains("symlink")
                || error.to_string().contains("traversal")
                || error.to_string().contains("unsafe"),
            "unexpected promotion error: {error}"
        );
        let journal_path = ws.promotion_journal_path(legacy_id).expect("journal path");
        assert!(
            journal_path.exists(),
            "the failed promotion must leave its recovery journal"
        );
        drop(ws);

        let reopened = LibraryWorkspace::open(dir.path()).expect(
            "a journal whose target is blocked by a symlinked parent must not brick workspace open",
        );
        assert!(
            journal_path.exists(),
            "the unrecoverable journal should remain as recovery evidence"
        );
        assert_eq!(
            reopened.get_note(legacy_id).expect("read legacy note"),
            "legacy note before promotion"
        );
    }

    #[cfg(unix)]
    #[test]
    fn open_keeps_journal_with_symlinked_annotation_target_without_blocking_workspace() {
        let dir = tempdir().expect("tempdir");
        let outside = tempdir().expect("outside note");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Symlinked Note Target",
                    "https://example.test/symlinked-note-target",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item_id = created.item.id.clone();
        let stem = created
            .item
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| item_id.clone());
        ws.save_note(&item_id, "note before blocked promotion")
            .expect("seed note");
        let target_rel = LibraryWorkspace::clip_rel_path("2026-12-15", &item_id, &stem);
        let target_dir = dir.path().join(&target_rel);
        fs::create_dir_all(&target_dir).expect("mkdir target");
        let outside_note = outside.path().join("note.md");
        fs::write(&outside_note, "outside").expect("write outside note");
        std::os::unix::fs::symlink(&outside_note, target_dir.join(format!("{stem}_note.md")))
            .expect("preplace symlinked note target");

        let mut update = ingest_html_input(
            "Symlinked Note Target",
            "https://example.test/symlinked-note-target",
            Some("promoted body"),
            false,
            DuplicatePolicy::Update,
        );
        update.link_only = Some(false);
        ws.ingest_clip(&update, "2026-12-15T10:02:00Z")
            .expect_err("promotion must refuse the preplaced symlinked annotation target");
        let journal_path = ws.promotion_journal_path(&item_id).expect("journal path");
        assert!(journal_path.exists());
        drop(ws);

        let reopened = LibraryWorkspace::open(dir.path()).expect(
            "a journal blocked by a symlinked annotation target must not brick workspace open",
        );
        assert!(journal_path.exists());
        assert_eq!(
            reopened.get_note(&item_id).expect("read link-only note"),
            "note before blocked promotion"
        );
        assert_eq!(
            fs::read_to_string(&outside_note).expect("outside note remains"),
            "outside"
        );
    }

    #[cfg(unix)]
    #[test]
    fn purge_keeps_journal_while_interrupted_target_parent_is_dangling_symlink() {
        let dir = tempdir().expect("tempdir");
        let outside = tempdir().expect("outside clips");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Dangling Purge Journal",
                    "https://example.test/dangling-purge-journal",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item_id = created.item.id.clone();
        let stem = created
            .item
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| item_id.clone());
        let target_rel = format!("clips/2026/12/15/{item_id}-{stem}/");
        let outside_target = outside.path().join(target_rel.trim_end_matches('/'));
        fs::create_dir_all(&outside_target).expect("mkdir outside target");
        fs::write(outside_target.join("article.md"), "leftover").expect("write leftover");
        std::os::unix::fs::symlink(outside.path().join("clips"), dir.path().join("clips"))
            .expect("symlink clips outside workspace");
        fs::rename(
            outside.path().join("clips"),
            outside.path().join("clips-offline"),
        )
        .expect("make the clips symlink dangle before purge");
        let journal = LinkOnlyPromotionJournal {
            schema: 1,
            item_id: item_id.clone(),
            target_path: target_rel.clone(),
            file_stem: stem.clone(),
            note_target: format!("{target_rel}{stem}_note.md"),
            quotation_target: format!("{target_rel}{stem}_quotation.md"),
            legacy_note_paths: Vec::new(),
            legacy_quotation_paths: Vec::new(),
            status: "files-verified".into(),
            created_at: "2026-12-15T10:01:00Z".into(),
            updated_at: "2026-12-15T10:01:00Z".into(),
        };
        ws.write_promotion_journal(&journal).expect("write journal");
        let journal_path = ws.promotion_journal_path(&item_id).expect("journal path");

        ws.purge_items(std::slice::from_ref(&item_id))
            .expect("purge item while target parent is dangling");
        assert!(
            journal_path.exists(),
            "a dangling parent symlink is not proof that the interrupted target is gone"
        );
    }

    #[cfg(unix)]
    #[test]
    fn purge_does_not_read_or_remove_journal_through_symlinked_parent() {
        let dir = tempdir().expect("tempdir");
        let outside = tempdir().expect("outside journal dir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Symlinked Purge Journal",
                    "https://example.test/symlinked-purge-journal",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item_id = created.item.id.clone();
        let stem = created
            .item
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| item_id.clone());
        let target_rel = format!("clips/2026/12/15/{item_id}-{stem}/");
        let journal = LinkOnlyPromotionJournal {
            schema: 1,
            item_id: item_id.clone(),
            target_path: target_rel.clone(),
            file_stem: stem.clone(),
            note_target: format!("{target_rel}{stem}_note.md"),
            quotation_target: format!("{target_rel}{stem}_quotation.md"),
            legacy_note_paths: Vec::new(),
            legacy_quotation_paths: Vec::new(),
            status: "files-verified".into(),
            created_at: "2026-12-15T10:01:00Z".into(),
            updated_at: "2026-12-15T10:01:00Z".into(),
        };

        let migrations_root = dir.path().join(".webclip-migrations");
        fs::create_dir_all(&migrations_root).expect("mkdir migrations root");
        let symlinked_journal_dir = migrations_root.join("link-only-promotion");
        if symlinked_journal_dir.exists() {
            fs::remove_dir_all(&symlinked_journal_dir).expect("clear normal journal dir");
        }
        std::os::unix::fs::symlink(outside.path(), &symlinked_journal_dir)
            .expect("symlink journal dir outside workspace");
        let outside_journal_path = outside.path().join(format!("{item_id}.json"));
        fs::write(
            &outside_journal_path,
            serde_json::to_string_pretty(&journal).expect("serialize journal"),
        )
        .expect("write outside journal");

        ws.purge_items(std::slice::from_ref(&item_id))
            .expect("purge item with symlinked journal parent");
        assert!(
            outside_journal_path.exists(),
            "purge must not read or delete a journal through a symlinked workspace parent"
        );
    }

    #[test]
    fn final_index_sync_failure_retains_promotion_journal_for_tag_repair() {
        // Deterministic failure injection (Slice 1F): lock-based choreography made this test
        // flaky because the workspace state connection has no busy timeout, so any state lock
        // held by the test killed the promotion ingest instantly instead of pausing it. The two
        // index syncs are indistinguishable to a lock but differ in content: only the final sync
        // writes the post-promotion tags. BEFORE triggers keyed on that content fail exactly the
        // final sync, every time, with no timing assumptions; dropping them afterwards models the
        // transient contention clearing before recovery.
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Tagged Promotion",
                    "https://example.test/tagged-promotion",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item_id = created.item.id.clone();
        ws.save_note(&item_id, "promotion note")
            .expect("seed note for promotion");
        let journal_path = ws.promotion_journal_path(&item_id).expect("journal path");

        ws.index()
            .connection()
            .execute_batch(
                "
                CREATE TRIGGER force_final_sync_failure_insert
                BEFORE INSERT ON doc_meta
                WHEN NEW.tags LIKE '%promotiontag%'
                BEGIN
                    SELECT RAISE(ABORT, 'forced final sync failure');
                END;
                CREATE TRIGGER force_final_sync_failure_update
                BEFORE UPDATE ON doc_meta
                WHEN NEW.tags LIKE '%promotiontag%'
                BEGIN
                    SELECT RAISE(ABORT, 'forced final sync failure');
                END;
                ",
            )
            .expect("install final-sync failure injection triggers");

        let mut update = ingest_html_input(
            "Tagged Promotion",
            "https://example.test/tagged-promotion",
            Some("promoted body"),
            false,
            DuplicatePolicy::Update,
        );
        update.tags = Some(vec!["promotiontag".into()]);
        let error = ws
            .ingest_clip(&update, "2026-12-15T10:02:00Z")
            .expect_err(
                "the forced final index write failure must surface instead of being hidden by this test",
            );
        assert!(
            error.to_string().contains("forced final sync failure"),
            "the failure must come from the injected final sync boundary, not an unrelated regression: {error}"
        );
        assert!(
            journal_path.exists(),
            "the promotion journal must remain as recovery evidence while the final index sync is incomplete"
        );
        let item = ws
            .get_item(&item_id)
            .expect("load promoted item")
            .expect("promoted item exists");
        assert!(
            item.tags.iter().any(|tag| tag == "promotiontag"),
            "tag rows should have been applied before the forced failure: {:?}",
            item.tags
        );
        let indexed_tags_before_repair: String = ws
            .index()
            .connection()
            .query_row(
                "SELECT tags FROM doc_meta WHERE item_id = ?1",
                [item_id.as_str()],
                |row| row.get(0),
            )
            .expect("load indexed tags before repair");
        assert!(
            !indexed_tags_before_repair.contains("promotiontag"),
            "test setup must reproduce the stale pre-tag index projection; got {indexed_tags_before_repair:?}"
        );

        ws.index()
            .connection()
            .execute_batch(
                "
                DROP TRIGGER force_final_sync_failure_insert;
                DROP TRIGGER force_final_sync_failure_update;
                ",
            )
            .expect("clear the transient injection before recovery");
        ws.resume_link_only_promotion_journals()
            .expect("resume retained promotion journal");
        assert!(
            !journal_path.exists(),
            "successful journal recovery should retire the completed journal"
        );
        let indexed_tags: String = ws
            .index()
            .connection()
            .query_row(
                "SELECT tags FROM doc_meta WHERE item_id = ?1",
                [item_id.as_str()],
                |row| row.get(0),
            )
            .expect("load indexed tags after repair");
        assert!(
            indexed_tags.contains("promotiontag"),
            "journal recovery must reconcile the final projection with promotion tags; got {indexed_tags:?}"
        );
    }

    #[test]
    fn purge_removes_interrupted_promotion_target_before_deleting_journal() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Purge Interrupted Promotion",
                    "https://example.test/purge-interrupted-promotion",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        let item_id = created.item.id.clone();
        let stem = created
            .item
            .file_stem
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| item_id.clone());
        ws.save_note(&item_id, "完全削除対象のメモ")
            .expect("seed note");
        let target_rel = LibraryWorkspace::clip_rel_path("2026-12-15", &item_id, &stem);
        ws.begin_link_only_promotion(&created.item, &target_rel, "2026-12-15T10:00:30Z")
            .expect("begin interrupted promotion");
        let target_dir = dir.path().join(&target_rel);
        assert!(target_dir.exists());

        ws.purge_items(std::slice::from_ref(&item_id))
            .expect("purge interrupted item");
        assert!(
            !target_dir.exists(),
            "purge must remove the journaled preparation directory before discarding recovery state"
        );
        assert!(
            !ws.promotion_journal_path(&item_id)
                .expect("journal path")
                .exists()
        );
    }

    #[cfg(unix)]
    #[test]
    fn purge_does_not_delete_target_of_symlinked_quotes_dir() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let first = ws
            .ingest_clip(
                &ingest_html_input(
                    "Symlinked Quote Purge",
                    "https://example.test/symlinked-quote-purge",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create first");
        let second = ws
            .ingest_clip(
                &ingest_html_input(
                    "Victim Quote Keeper",
                    "https://example.test/victim-quote-keeper",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:01:00Z",
            )
            .expect("create second");
        let victim_dir = dir.path().join("quotes").join(&second.item.id);
        fs::create_dir_all(&victim_dir).expect("mkdir victim quotes");
        let victim_file = victim_dir.join("victim_quotation.md");
        fs::write(&victim_file, "victim quotation").expect("write victim quotation");
        let symlinked = dir.path().join("quotes").join(&first.item.id);
        std::os::unix::fs::symlink(&victim_dir, &symlinked).expect("symlink quotes dir");

        ws.purge_items(std::slice::from_ref(&first.item.id))
            .expect("purge first item");
        assert_eq!(
            fs::read_to_string(&victim_file).expect("victim file must remain"),
            "victim quotation"
        );
    }

    #[cfg(unix)]
    #[test]
    fn purge_does_not_delete_target_of_symlinked_clip_dir_with_trailing_separator() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let first = ws
            .ingest_clip(
                &ingest_html_input(
                    "Symlinked Clip Purge",
                    "https://example.test/symlinked-clip-purge",
                    Some("first clip body"),
                    false,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create first full clip");
        let victim = ws
            .ingest_clip(
                &ingest_html_input(
                    "Victim Clip Keeper",
                    "https://example.test/victim-clip-keeper",
                    Some("victim clip body"),
                    false,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:01:00Z",
            )
            .expect("create victim full clip");
        assert!(
            first.item.path.ends_with('/'),
            "catalog clip paths intentionally keep a trailing separator"
        );
        let first_dir = dir.path().join(first.item.path.trim_end_matches('/'));
        let victim_dir = dir.path().join(victim.item.path.trim_end_matches('/'));
        let victim_file = victim_dir.join("article.md");
        assert!(victim_file.exists());
        fs::remove_dir_all(&first_dir).expect("remove real first clip dir");
        std::os::unix::fs::symlink(&victim_dir, &first_dir).expect("symlink clip dir to victim");

        ws.purge_items(std::slice::from_ref(&first.item.id))
            .expect("purge first item");
        assert_eq!(
            fs::read_to_string(&victim_file).expect("victim article must remain"),
            "victim clip body"
        );
    }

    #[test]
    fn duplicate_update_promotes_link_only_item_to_real_clip_and_survives_restart() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");

        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "Link Only Article",
                    "https://example.test/link-only",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("create link-only");
        assert_eq!(created.item.path, "");

        let updated = ws
            .ingest_clip(
                &ingest_html_input(
                    "Link Only Article",
                    "https://example.test/link-only",
                    Some("recovered full body"),
                    false,
                    DuplicatePolicy::Update,
                ),
                "2026-12-15T10:01:00Z",
            )
            .expect("update link-only");
        assert_eq!(updated.status, "updated");
        assert!(!updated.item.path.is_empty());
        assert_ne!(updated.item.link_only, Some(true));

        let clip_dir = dir.path().join(&updated.item.path);
        assert_eq!(
            fs::read_to_string(clip_dir.join("article.md")).expect("article body"),
            "recovered full body"
        );
        assert!(clip_dir.join("original.html").exists());
        let catalog = read_catalog_jsonl(&dir.path().join("catalog.jsonl")).expect("catalog");
        let rec = catalog
            .iter()
            .find(|r| r.id == updated.item.id)
            .expect("catalog record");
        assert_eq!(rec.path, updated.item.path);
        assert!(!rec.link_only);

        let item_id = updated.item.id.clone();
        drop(ws);
        let reopened = LibraryWorkspace::open(dir.path()).expect("reopen workspace");
        let restored = reopened
            .get_item(&item_id)
            .expect("get item")
            .expect("item survives restart");
        assert_eq!(restored.body, "recovered full body");
        assert_ne!(restored.link_only, Some(true));
    }

    #[test]
    fn export_patch_reports_out_of_scope_new_content_removed_and_structure_counts() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let seeded = ws
            .ingest_clip(
                &ingest_html_input(
                    "Baseline Article",
                    "https://example.test/baseline",
                    Some("baseline body"),
                    false,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T09:00:00Z",
            )
            .expect("seed baseline item");
        let baseline_id = seeded.item.id.clone();
        let purged_seed = ws
            .ingest_clip(
                &ingest_html_input(
                    "Purged Baseline Article",
                    "https://example.test/purged-baseline",
                    Some("purged body"),
                    false,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T09:01:00Z",
            )
            .expect("seed item to purge");
        let purged_id = purged_seed.item.id.clone();
        drop(ws);

        let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen workspace");
        ws.update_item_url(
            &baseline_id,
            "https://example.test/baseline-edited",
            "2026-12-15T10:00:00Z",
        )
        .expect("url edit is outside patch scope");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "New Out Of Scope",
                    "https://example.test/new-out-of-scope",
                    Some("new body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:01:00Z",
            )
            .expect("new item is outside patch scope");
        ws.add_item_link(&baseline_id, &created.item.id, "2026-12-15T10:02:00Z")
            .expect("structure operation");
        ws.purge_items(std::slice::from_ref(&purged_id))
            .expect("purge baseline item");
        ws.save_note(&created.item.id, "note on new item")
            .expect("note on new item is still not portable without the item");

        let patch = ws
            .export_patch("2026-12-15T10:03:00Z")
            .expect("export patch");
        assert!(patch.items.is_empty());
        let out_of_scope = patch.out_of_scope.expect("out-of-scope metadata");
        assert_eq!(out_of_scope.new_items, 1);
        assert_eq!(out_of_scope.content_items, 1);
        assert_eq!(out_of_scope.removed_items, 1);
        assert_eq!(out_of_scope.structure_changes, 1);
    }

    #[test]
    fn binary_duplicate_update_persists_original_file_and_survives_restart() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");

        let mut link_only_input = ingest_html_input(
            "Paper PDF",
            "https://example.test/paper-binary.pdf",
            None,
            true,
            DuplicatePolicy::Detect,
        );
        link_only_input.format = ClipFormat::Pdf;
        link_only_input.file_name = Some("paper.pdf".into());
        let created = ws
            .ingest_clip(&link_only_input, "2026-12-15T10:00:00Z")
            .expect("create link-only pdf");
        assert_eq!(created.item.path, "");

        let pdf_bytes = b"%PDF-1.7\nbinary-original\n".to_vec();
        let asset_token = {
            let token = ws
                .begin_ingest_asset(pdf_bytes.clone().len() as u64)
                .expect("begin staging");
            ws.append_ingest_asset_chunk(&token, &pdf_bytes.clone())
                .expect("append staging chunk");
            token
        };
        let mut update_input = ingest_html_input(
            "Paper PDF",
            "https://example.test/paper-binary.pdf",
            Some("PDF の抽出本文"),
            false,
            DuplicatePolicy::Update,
        );
        update_input.format = ClipFormat::Pdf;
        update_input.file_name = Some("paper.pdf".into());
        update_input.size_bytes = Some(pdf_bytes.len() as u64);
        update_input.asset_token = Some(asset_token);

        let updated = ws
            .ingest_clip(&update_input, "2026-12-15T10:01:00Z")
            .expect("update with original binary");
        assert_eq!(updated.status, "updated");
        assert!(!updated.item.path.is_empty());
        assert_ne!(updated.item.link_only, Some(true));
        let clip_dir = dir.path().join(&updated.item.path);
        assert_eq!(
            fs::read(clip_dir.join("original.pdf")).expect("original pdf"),
            pdf_bytes
        );

        let item_id = updated.item.id.clone();
        let item_path = updated.item.path.clone();
        drop(ws);
        let mut reopened = LibraryWorkspace::open(dir.path()).expect("reopen workspace");
        let restored = reopened
            .get_item(&item_id)
            .expect("get item")
            .expect("item survives restart");
        assert_eq!(restored.path, item_path);
        assert_ne!(restored.link_only, Some(true));
        assert_eq!(
            fs::read(dir.path().join(&restored.path).join("original.pdf")).expect("pdf survives"),
            pdf_bytes
        );

        let png_bytes = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        let mut create_input = ingest_html_input(
            "Diagram Image",
            "file:///local/diagram.png",
            Some("画像の説明"),
            false,
            DuplicatePolicy::CreateNew,
        );
        create_input.format = ClipFormat::Image;
        create_input.file_name = Some("diagram.png".into());
        create_input.asset_token = Some({
            let token = reopened
                .begin_ingest_asset(png_bytes.clone().len() as u64)
                .expect("begin staging");
            reopened
                .append_ingest_asset_chunk(&token, &png_bytes.clone())
                .expect("append staging chunk");
            token
        });
        let created_binary = reopened
            .ingest_clip(&create_input, "2026-12-15T10:02:00Z")
            .expect("create with original binary");
        assert_eq!(
            fs::read(
                dir.path()
                    .join(&created_binary.item.path)
                    .join("original.png")
            )
            .expect("created original png"),
            png_bytes
        );
    }

    #[test]
    fn external_note_adoption_updates_has_note_counts_and_search_index() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "External Note Target",
                    "https://example.test/external-note",
                    Some("body"),
                    false,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("ingest");

        let note_path = ws
            .ensure_companion_file(&created.item.id, "note")
            .expect("companion path");
        write_text_atomic(
            &note_path,
            &format_note_for_disk(&created.item.title, "外部メモ固有語 external-note-keyword"),
        )
        .expect("external write");

        let base_hash = hash_text_deterministic("");
        let change = ws
            .check_external_note_change(&created.item.id, &base_hash)
            .expect("check external note");
        assert!(change.changed);
        assert_eq!(ws.get_nav_counts().expect("counts").noted, 1);

        let hits = ws
            .query_items(
                &ListQuery {
                    nav: "all".into(),
                    search: "external-note-keyword".into(),
                    sort: SortOption::SavedDesc,
                    ..Default::default()
                },
                "2026-12-15",
            )
            .expect("search external note");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].item.id, created.item.id);
        assert_eq!(hits[0].match_reason, "メモ");

        fs::remove_file(&note_path).expect("delete external note");
        let removal = ws
            .check_external_note_change(&created.item.id, &change.disk_hash)
            .expect("check external removal");
        assert!(removal.changed);
        assert_eq!(ws.get_nav_counts().expect("counts").noted, 0);
        let after_removal = ws
            .query_items(
                &ListQuery {
                    nav: "all".into(),
                    search: "external-note-keyword".into(),
                    sort: SortOption::SavedDesc,
                    ..Default::default()
                },
                "2026-12-15",
            )
            .expect("search after removal");
        assert!(after_removal.is_empty());
    }

    #[test]
    fn missing_index_is_rebuilt_from_catalog_clip_files_and_companion_notes_on_open() {
        let dir = tempdir().expect("tempdir");
        let rel = "clips/2026/12/15/wc-rebuild-demo-rebuild-index/";
        let clip_dir = dir.path().join(rel);
        fs::create_dir_all(&clip_dir).expect("mkdir clip");
        fs::write(
            clip_dir.join("article.md"),
            "restore body contains reconstruction-token",
        )
        .expect("write article");
        fs::write(
            clip_dir.join("demo_note.md"),
            "# Rebuild Demo_note\n\nrestored note unique-note-token\n",
        )
        .expect("write note");
        let rec = make_catalog_record(
            "wc-rebuild-demo",
            "Rebuild Async Demo",
            "https://example.test/rebuild",
            ClipFormat::Html,
            rel,
            "demo",
            false,
        );
        write_catalog_jsonl_atomic(&dir.path().join("catalog.jsonl"), &[rec]).expect("catalog");

        let ws = LibraryWorkspace::open(dir.path()).expect("open restored workspace");
        let body_hits = ws
            .query_items(
                &ListQuery {
                    nav: "all".into(),
                    search: "reconstruction-token".into(),
                    sort: SortOption::SavedDesc,
                    ..Default::default()
                },
                "2026-12-15",
            )
            .expect("search body");
        assert_eq!(body_hits.len(), 1);
        assert_eq!(body_hits[0].item.id, "wc-rebuild-demo");

        let note_hits = ws
            .query_items(
                &ListQuery {
                    nav: "all".into(),
                    search: "unique-note-token".into(),
                    sort: SortOption::SavedDesc,
                    ..Default::default()
                },
                "2026-12-15",
            )
            .expect("search note");
        assert_eq!(note_hits.len(), 1);
        assert_eq!(ws.get_nav_counts().expect("counts").noted, 1);
    }

    #[test]
    fn paged_tag_operator_includes_mixed_spellings() {
        let dir = tempdir().expect("tempdir");
        let records = ["wc-a", "wc-b"].map(|id| {
            make_catalog_record(
                id,
                id,
                "https://example.test",
                ClipFormat::Html,
                "",
                id,
                true,
            )
        });
        write_catalog_jsonl_atomic(&dir.path().join("catalog.jsonl"), &records).expect("catalog");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        ws.add_tag_to_items(&["wc-a".into()], "Rust").expect("tag");
        ws.add_tag_to_items(&["wc-b".into()], "rust").expect("tag");
        let query = ListQuery {
            nav: "all".into(),
            search: "tag:rust".into(),
            limit: Some(1),
            ..Default::default()
        };
        let page = ws
            .query_items_page(&query, "2026-12-15")
            .expect("REQ-LIST-01b");
        assert_eq!(page.total_count, 2);
        assert!(page.has_more);
    }

    #[test]
    fn free_text_operator_search_is_not_truncated_before_structured_filters() {
        let dir = tempdir().expect("tempdir");
        let mut records = Vec::new();
        let pdf_id = "wc-cap-000000";
        records.push(make_catalog_record(
            pdf_id,
            "commonterm pdf target",
            "https://example.test/commonterm-pdf",
            ClipFormat::Pdf,
            "",
            "commonterm-pdf",
            true,
        ));
        for idx in 1..=5_000usize {
            let id = format!("wc-cap-{idx:06}");
            records.push(make_catalog_record(
                &id,
                &format!("commonterm html {idx}"),
                &format!("https://example.test/commonterm-{idx}"),
                ClipFormat::Html,
                "",
                &id,
                true,
            ));
        }
        write_catalog_jsonl_atomic(&dir.path().join("catalog.jsonl"), &records).expect("catalog");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let docs: Vec<IndexDocument> = records
            .iter()
            .map(|r| IndexDocument {
                item_id: r.id.clone(),
                title: r.title.clone(),
                url: format!("{} {}", r.host, r.url),
                quotes: String::new(),
                note: String::new(),
                body: String::new(),
                tags: String::new(),
                excerpt: r.excerpt.clone(),
                content_hash: "cap-test".into(),
            })
            .collect();
        ws.index_mut().bulk_upsert(&docs).expect("bulk index");

        let hits = ws
            .query_items(
                &ListQuery {
                    nav: "all".into(),
                    search: "type:pdf commonterm".into(),
                    sort: SortOption::SavedDesc,
                    ..Default::default()
                },
                "2026-12-15",
            )
            .expect("query pdf commonterm");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].item.id, pdf_id);
    }

    #[test]
    fn export_patch_contains_real_workspace_annotation_diff_and_skips_new_items() {
        let dir = tempdir().expect("tempdir");
        let rec = make_catalog_record(
            "wc-patch-base",
            "Patch Base",
            "https://example.test/patch-base",
            ClipFormat::Html,
            "",
            "patch-base",
            true,
        );
        write_catalog_jsonl_atomic(&dir.path().join("catalog.jsonl"), &[rec]).expect("catalog");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");

        ws.toggle_fav("wc-patch-base").expect("toggle fav");
        ws.add_tag_to_items(&["wc-patch-base".to_string()], "desktop-tag")
            .expect("add tag");
        ws.save_note("wc-patch-base", "Desktop で書いたメモ")
            .expect("save note");
        ws.ingest_clip(
            &ingest_html_input(
                "New After Baseline",
                "https://example.test/new-after-baseline",
                Some("new item body"),
                false,
                DuplicatePolicy::Detect,
            ),
            "2026-12-15T11:00:00Z",
        )
        .expect("ingest new item");

        let patch = ws
            .export_patch("2026-12-15T12:00:00Z")
            .expect("export patch");
        assert_eq!(patch.schema, 1);
        assert_eq!(patch.source_runtime, "tauri");
        assert!(!patch.base_snapshot_at.is_empty());
        assert_eq!(patch.items.len(), 1);
        let change = &patch.items[0];
        assert_eq!(change.item_id, "wc-patch-base");
        assert_eq!(change.fav, Some(true));
        assert_eq!(
            change.tags_add.as_ref().expect("tags add"),
            &vec!["desktop-tag".to_string()]
        );
        assert_eq!(change.note.as_deref(), Some("Desktop で書いたメモ"));
        assert_eq!(
            change.base_note_hash.as_deref(),
            Some(hash_text_deterministic("").as_str())
        );
    }

    #[test]
    fn warm_open_skips_unchanged_catalog_projection_and_reprojects_on_same_size_edit() {
        let dir = tempdir().expect("tempdir");
        let rec = make_catalog_record(
            "wc-warm-open-1",
            "Title Alpha",
            "https://example.test/warm-open-1",
            ClipFormat::Html,
            "",
            "warm-open-1",
            true,
        );
        let catalog_path = dir.path().join("catalog.jsonl");
        write_catalog_jsonl_atomic(&catalog_path, std::slice::from_ref(&rec))
            .expect("write catalog");

        let ws1 = LibraryWorkspace::open(dir.path()).expect("initial open");
        let fp1 = ws1
            .state()
            .get_catalog_projection_state()
            .expect("get projection state")
            .expect("projection state stored");
        assert_eq!(fp1.item_count, 1);
        assert_eq!(fp1.child_count, 0);
        drop(ws1);

        // Warm reopen with identical catalog.jsonl skips re-projection (0 SQLite row writes)
        let ws2 = LibraryWorkspace::open(dir.path()).expect("warm reopen");
        assert_eq!(ws2.state().connection().total_changes(), 0);
        assert_eq!(
            ws2.get_item("wc-warm-open-1")
                .expect("get")
                .expect("some")
                .title,
            "Title Alpha"
        );
        assert_eq!(
            ws2.state()
                .get_catalog_projection_state()
                .expect("fp2")
                .expect("some"),
            fp1
        );
        drop(ws2);

        // Same-byte-length, same-millisecond 1-byte edit to catalog.jsonl MUST re-project!
        let mut edited = rec;
        edited.title = "Title Blpha".into();
        assert_eq!(edited.title.len(), "Title Alpha".len());
        write_catalog_jsonl_atomic(&catalog_path, &[edited]).expect("write edited catalog");

        let ws3 = LibraryWorkspace::open(dir.path()).expect("reopen after same-size edit");
        assert_eq!(
            ws3.get_item("wc-warm-open-1")
                .expect("get edited")
                .expect("some")
                .title,
            "Title Blpha"
        );
        let fp3 = ws3
            .state()
            .get_catalog_projection_state()
            .expect("fp3")
            .expect("some");
        assert_eq!(fp3.bytes, fp1.bytes);
        assert_ne!(fp3.sha256, fp1.sha256);
    }

    #[test]
    fn reorder_bundle_children_keeps_prior_order_when_catalog_write_fails() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let first = ws
            .ingest_clip(
                &ingest_html_input(
                    "Rollback Child A",
                    "https://example.test/rollback-child-a",
                    Some("child a body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:00:34Z",
            )
            .expect("ingest first")
            .item;
        let second = ws
            .ingest_clip(
                &ingest_html_input(
                    "Rollback Child B",
                    "https://example.test/rollback-child-b",
                    Some("child b body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:01:35Z",
            )
            .expect("ingest second")
            .item;
        let bundle = ws
            .create_bundle(
                &[first.id.clone(), second.id.clone()],
                Some("Rollback Bundle"),
                "2026-12-15T10:03:00Z",
            )
            .expect("create bundle")
            .expect("bundle");
        let children = ws.get_bundle_children(&bundle.id).expect("children");
        assert_eq!(children.len(), 2);
        let forward: Vec<String> = children.iter().map(|c| c.id.clone()).collect();
        let reversed: Vec<String> = forward.iter().rev().cloned().collect();

        // Poison the atomic catalog write: a directory at the temp path makes
        // File::create fail while catalog.jsonl itself stays readable.
        let tmp_path = dir.path().join("catalog.jsonl.tmp");
        fs::create_dir(&tmp_path).expect("create poisoning directory");

        let result = ws.reorder_bundle_children(&bundle.id, &reversed);
        assert!(
            result.is_err(),
            "reorder must surface the catalog write failure"
        );

        // Same session: state.db must NOT be polluted with the unsaved order.
        let session_order: Vec<String> = ws
            .get_bundle_children(&bundle.id)
            .expect("children after failure")
            .iter()
            .map(|c| c.id.clone())
            .collect();
        assert_eq!(
            session_order, forward,
            "failed catalog write must roll back the in-session order"
        );

        // After unpoinsoning and reopening, the authority order still holds.
        fs::remove_dir(&tmp_path).expect("remove poisoning directory");
        drop(ws);
        let ws2 = LibraryWorkspace::open(dir.path()).expect("reopen");
        let reopened_order: Vec<String> = ws2
            .get_bundle_children(&bundle.id)
            .expect("children after reopen")
            .iter()
            .map(|c| c.id.clone())
            .collect();
        assert_eq!(reopened_order, forward);
    }

    #[test]
    fn sqlite_only_reorder_is_restored_from_catalog_on_reopen() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let first = ws
            .ingest_clip(
                &ingest_html_input(
                    "Heal Child A",
                    "https://example.test/heal-child-a",
                    Some("child a body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:00:34Z",
            )
            .expect("ingest first")
            .item;
        let second = ws
            .ingest_clip(
                &ingest_html_input(
                    "Heal Child B",
                    "https://example.test/heal-child-b",
                    Some("child b body"),
                    false,
                    DuplicatePolicy::CreateNew,
                ),
                "2026-12-15T10:01:35Z",
            )
            .expect("ingest second")
            .item;
        let bundle = ws
            .create_bundle(
                &[first.id.clone(), second.id.clone()],
                Some("Heal Bundle"),
                "2026-12-15T10:03:00Z",
            )
            .expect("create bundle")
            .expect("bundle");
        let forward: Vec<String> = ws
            .get_bundle_children(&bundle.id)
            .expect("children")
            .iter()
            .map(|c| c.id.clone())
            .collect();
        let reversed: Vec<String> = forward.iter().rev().cloned().collect();
        drop(ws);

        // Reopen once so the catalog projection fingerprint is persisted —
        // the divergence hole only exists when a valid fingerprint lets warm
        // opens skip re-projection.
        let ws_warm = LibraryWorkspace::open(dir.path()).expect("warm reopen");
        assert!(
            ws_warm
                .state()
                .get_catalog_projection_state()
                .expect("read projection state")
                .is_some(),
            "precondition: fingerprint persisted after warm open"
        );
        drop(ws_warm);

        // Simulate a crash-window divergence: SQLite committed the reorder but
        // catalog.jsonl never received it (still holds the original order).
        {
            let mut raw =
                StateStore::open_file(&dir.path().join("state.db")).expect("raw state open");
            raw.reorder_bundle_children(&bundle.id, &reversed)
                .expect("state-only reorder");
            let diverged: Vec<String> = raw
                .get_bundle_children(&bundle.id)
                .expect("diverged children")
                .iter()
                .map(|c| c.id.clone())
                .collect();
            assert_eq!(diverged, reversed, "precondition: SQLite is diverged");
            assert!(
                raw.get_catalog_projection_state()
                    .expect("read projection state")
                    .is_none(),
                "state-only catalog mutation must invalidate the projection fingerprint"
            );
        }

        // Reopening must re-project from catalog.jsonl and heal the order.
        let ws2 = LibraryWorkspace::open(dir.path()).expect("reopen");
        let healed: Vec<String> = ws2
            .get_bundle_children(&bundle.id)
            .expect("healed children")
            .iter()
            .map(|c| c.id.clone())
            .collect();
        assert_eq!(
            healed, forward,
            "catalog authority order must be restored on reopen"
        );
    }

    // PR #22 final review (Codex P2 5107291279 / independent #1): `sync_companions_from_disk`
    // must probe the pre-TD-12 `notes/<id>/` fallback ONLY for link-only items — a normal or
    // promoted clip never treats `notes/<id>/` as a live source (PR #14 contract). This is
    // verified at scan level, in isolation from the open-time rescue sweep
    // (`rescue_promoted_annotation_files`), which is intentional Phase 3.1 recovery machinery
    // and stays unchanged: the scan is invoked directly on an already-open workspace, so no
    // open-time rescue pass interferes.
    fn seed_legacy_quotation(dir: &tempfile::TempDir, item_id: &str, stem: &str, title: &str) {
        let legacy_dir = dir.path().join(format!("notes/{item_id}"));
        std::fs::create_dir_all(&legacy_dir).expect("legacy dir");
        let markers = vec![Marker {
            id: "m-stale".into(),
            item_id: item_id.into(),
            child_id: None,
            order: 1.0,
            color: MarkerColor::Red,
            quote: "採用されてはいけない旧引用".into(),
            note: None,
            anchor: "採用されてはいけない旧引用".into(),
            created: "2026-12-15T09:30:00Z".into(),
            manual: None,
        }];
        std::fs::write(
            legacy_dir.join(format!("{stem}_quotation.md")),
            serialize_quotation_markdown(title, &markers),
        )
        .expect("write stale legacy quotation");
    }

    #[test]
    fn companion_scan_ignores_legacy_notes_quotation_for_normal_clips() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "通常記事",
                    "https://example.test/normal-clip-scan",
                    Some("本文。"),
                    false,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("ingest normal clip");
        let item = created.item.clone();
        let stem = item.file_stem.clone().unwrap_or_else(|| item.id.clone());
        seed_legacy_quotation(&dir, &item.id, &stem, &item.title);

        ws.sync_companions_from_disk(false).expect("direct scan");
        let markers = ws.get_markers(&item.id).expect("markers");
        assert!(
            markers.is_empty(),
            "sync_companions_from_disk must never adopt legacy notes/<id>/ quotation markers \
             for a normal/promoted clip, got: {markers:?}"
        );
    }

    #[test]
    fn companion_scan_reads_legacy_notes_quotation_for_link_only_clips() {
        let dir = tempdir().expect("tempdir");
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
        let created = ws
            .ingest_clip(
                &ingest_html_input(
                    "リンクのみ記事",
                    "https://example.test/link-only-scan",
                    None,
                    true,
                    DuplicatePolicy::Detect,
                ),
                "2026-12-15T10:00:00Z",
            )
            .expect("ingest link-only clip");
        let item = created.item.clone();
        assert!(
            item.path.is_empty() || item.link_only.unwrap_or(false),
            "precondition: item must be link-only"
        );
        let stem = item.file_stem.clone().unwrap_or_else(|| item.id.clone());
        seed_legacy_quotation(&dir, &item.id, &stem, &item.title);

        ws.sync_companions_from_disk(false).expect("direct scan");
        let markers = ws.get_markers(&item.id).expect("markers");
        assert!(
            markers
                .iter()
                .any(|m| m.quote == "採用されてはいけない旧引用"),
            "sync_companions_from_disk must still adopt the legacy notes/<id>/ quotation \
             for link-only items (pre-TD-12 compatibility), got: {markers:?}"
        );
    }
}
