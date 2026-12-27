use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};

use crate::CoreResult;
use crate::companion::strip_note_disk_header;
use crate::index::{
    PreparedBodyDoc, PreparedMetaDoc, REBUILD_STATE_FAILED, REBUILD_STATE_PHASE_A,
    REBUILD_STATE_PHASE_B, REBUILD_STATE_READY, SearchIndex, prepare_body_doc, prepare_meta_doc,
};
use crate::model::{IndexRebuildPhase, IndexRebuildStatus, ProvisionalReason, QueryCompleteness};
use crate::state::{RebuildItemSource, StateStore};
use crate::workspace::LibraryWorkspace;

pub const DEFAULT_META_BATCH_SIZE: usize = 500;
pub const DEFAULT_BODY_BATCH_ITEMS: usize = 64;
pub const DEFAULT_BODY_BATCH_BYTES: usize = 256 * 1024;

pub type RebuildBatchHook =
    Arc<dyn Fn(&IndexRebuildStatus) -> CoreResult<()> + Send + Sync + 'static>;

#[derive(Clone)]
pub struct RebuildOptions {
    pub meta_batch_size: usize,
    pub body_batch_items: usize,
    pub body_batch_bytes: usize,
    pub batch_hook: Option<RebuildBatchHook>,
}

impl Default for RebuildOptions {
    fn default() -> Self {
        Self {
            meta_batch_size: DEFAULT_META_BATCH_SIZE,
            body_batch_items: DEFAULT_BODY_BATCH_ITEMS,
            body_batch_bytes: DEFAULT_BODY_BATCH_BYTES,
            batch_hook: None,
        }
    }
}

struct RebuildSharedState {
    status: IndexRebuildStatus,
    dirty_item_ids: HashSet<String>,
    purged_item_ids: HashSet<String>,
    cancel_requested: bool,
}

/// Lock-ordered shared handle bridging `LibraryWorkspace` and `IndexRebuildCoordinator`.
///
/// Strict global lock acquisition order (deadlock-free):
/// 1. `LibraryWorkspace` (`Arc<Mutex<LibraryWorkspace>>`)
/// 2. `index_write_lock` (serializes brief index.db write transactions)
/// 3. `shared` (leaf mutex — never acquires another lock while held)
#[derive(Clone)]
pub struct IndexRebuildHandle {
    shared: Arc<(Mutex<RebuildSharedState>, Condvar)>,
    index_write_lock: Arc<Mutex<()>>,
}

impl IndexRebuildHandle {
    pub fn new(initial: IndexRebuildStatus) -> Self {
        Self {
            shared: Arc::new((
                Mutex::new(RebuildSharedState {
                    status: initial,
                    dirty_item_ids: HashSet::new(),
                    purged_item_ids: HashSet::new(),
                    cancel_requested: false,
                }),
                Condvar::new(),
            )),
            index_write_lock: Arc::new(Mutex::new(())),
        }
    }

    pub fn status(&self) -> IndexRebuildStatus {
        let (lock, _) = &*self.shared;
        lock.lock()
            .map(|g| g.status.clone())
            .unwrap_or_else(|e| e.into_inner().status.clone())
    }

    pub fn free_text_completeness(&self) -> (QueryCompleteness, Option<ProvisionalReason>) {
        self.status().free_text_completeness()
    }

    pub fn lock_index_write(&self) -> MutexGuard<'_, ()> {
        self.index_write_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    pub fn set_status(&self, status: IndexRebuildStatus) {
        let (lock, cvar) = &*self.shared;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        guard.status = status;
        cvar.notify_all();
    }

    pub fn mark_dirty(&self, item_id: &str) {
        let (lock, _) = &*self.shared;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        if guard.status.is_active() {
            guard.purged_item_ids.remove(item_id);
            guard.dirty_item_ids.insert(item_id.to_string());
        }
    }

    pub fn mark_purged(&self, item_id: &str) {
        let (lock, _) = &*self.shared;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        if guard.status.is_active() {
            guard.dirty_item_ids.remove(item_id);
            guard.purged_item_ids.insert(item_id.to_string());
        }
    }

    fn is_cancel_requested(&self) -> bool {
        let (lock, _) = &*self.shared;
        lock.lock()
            .unwrap_or_else(|e| e.into_inner())
            .cancel_requested
    }

    fn is_skipped(&self, item_id: &str) -> bool {
        let (lock, _) = &*self.shared;
        let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        guard.dirty_item_ids.contains(item_id) || guard.purged_item_ids.contains(item_id)
    }

    fn snapshot_dirty_and_purged(&self) -> (Vec<String>, Vec<String>) {
        let (lock, _) = &*self.shared;
        let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let dirty: Vec<String> = guard.dirty_item_ids.iter().cloned().collect();
        let purged: Vec<String> = guard.purged_item_ids.iter().cloned().collect();
        (dirty, purged)
    }

    fn update_status<F>(&self, f: F) -> IndexRebuildStatus
    where
        F: FnOnce(&mut RebuildSharedState),
    {
        let (lock, cvar) = &*self.shared;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        f(&mut guard);
        let cloned = guard.status.clone();
        cvar.notify_all();
        cloned
    }

    fn wait_until_settled(&self) -> IndexRebuildStatus {
        let (lock, cvar) = &*self.shared;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        while guard.status.is_active() {
            guard = cvar.wait(guard).unwrap_or_else(|e| e.into_inner());
        }
        guard.status.clone()
    }
}

/// Manages a single non-blocking Two-Phase `index.db` rebuild worker for a `LibraryWorkspace`.
///
/// Interactive reads (`query_items_page`, `get_item`, `get_nav_counts`, etc.) never wait on the
/// background worker: all filesystem reads, NFKC normalization, and bigram extraction happen
/// off-lock, while SQLite WAL commits hold only `index_write_lock` in small bounded batches.
pub struct IndexRebuildCoordinator {
    workspace: Arc<Mutex<LibraryWorkspace>>,
    root: PathBuf,
    handle: IndexRebuildHandle,
    options: RebuildOptions,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl IndexRebuildCoordinator {
    pub fn new(workspace: Arc<Mutex<LibraryWorkspace>>) -> Self {
        Self::with_options(workspace, RebuildOptions::default())
    }

    pub fn with_options(workspace: Arc<Mutex<LibraryWorkspace>>, options: RebuildOptions) -> Self {
        let (root, handle) = {
            let ws = workspace.lock().unwrap_or_else(|e| e.into_inner());
            (ws.root().to_path_buf(), ws.index_rebuild_handle())
        };
        Self {
            workspace,
            root,
            handle,
            options,
            worker: Mutex::new(None),
        }
    }

    pub fn status(&self) -> IndexRebuildStatus {
        self.handle.status()
    }

    /// Starts a Two-Phase background rebuild if the workspace opened with a missing, interrupted,
    /// or failed `index.db`. Returns immediately without blocking startup.
    pub fn start_if_needed(&self) -> IndexRebuildStatus {
        let current = self.handle.status();
        if matches!(
            current.phase,
            IndexRebuildPhase::Queued | IndexRebuildPhase::Failed
        ) {
            return self.start();
        }
        current
    }

    /// Starts or retries a Two-Phase background rebuild. Idempotent when already active.
    pub fn start(&self) -> IndexRebuildStatus {
        let mut worker_slot = self.worker.lock().unwrap_or_else(|e| e.into_inner());
        let current = self.handle.status();
        if current.is_active() && current.generation > 0 && !self.handle.is_cancel_requested() {
            return current;
        }
        if let Some(finished) = worker_slot.take() {
            let _ = finished.join();
        }

        let (total_hint, initial) = {
            let (lock, cvar) = &*self.handle.shared;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            if guard.status.is_active() && guard.status.generation > 0 && !guard.cancel_requested {
                return guard.status.clone();
            }
            let total_hint = guard.status.total_items;
            let next_gen = guard.status.generation.saturating_add(1);
            guard.dirty_item_ids.clear();
            guard.purged_item_ids.clear();
            guard.cancel_requested = false;
            guard.status = IndexRebuildStatus {
                phase: IndexRebuildPhase::Queued,
                generation: next_gen,
                total_items: total_hint,
                meta_indexed: 0,
                body_indexed: 0,
                degraded_items: 0,
                error: None,
                can_retry: true,
            };
            let cloned = guard.status.clone();
            cvar.notify_all();
            (total_hint, cloned)
        };
        let _ = total_hint;

        let workspace = Arc::clone(&self.workspace);
        let root = self.root.clone();
        let handle = self.handle.clone();
        let options = self.options.clone();
        let generation = initial.generation;

        let spawned = thread::Builder::new()
            .name(format!("webclip-index-rebuild-{generation}"))
            .spawn(move || {
                run_background_rebuild(workspace, root, handle, options, generation);
            });

        match spawned {
            Ok(join_handle) => {
                *worker_slot = Some(join_handle);
                initial
            }
            Err(err) => self.handle.update_status(|state| {
                state.status.phase = IndexRebuildPhase::Failed;
                state.status.error =
                    Some(format!("索引再構築スレッドを起動できませんでした: {err}"));
                state.status.can_retry = true;
            }),
        }
    }

    /// Blocks until the active rebuild reaches a settled state (`Ready`, `Failed`, or `Idle`).
    pub fn wait_until_settled(&self) -> IndexRebuildStatus {
        self.handle.wait_until_settled()
    }

    /// Signals cancellation at the next batch boundary and joins the worker thread cleanly.
    pub fn cancel_and_join(&self) {
        self.handle.update_status(|state| {
            state.cancel_requested = true;
        });
        let handle = {
            let mut slot = self.worker.lock().unwrap_or_else(|e| e.into_inner());
            slot.take()
        };
        if let Some(join_handle) = handle {
            let _ = join_handle.join();
        }
    }
}

impl Drop for IndexRebuildCoordinator {
    fn drop(&mut self) {
        self.cancel_and_join();
    }
}

/// Checks whether `index.db` needs a rebuild on startup (missing, empty on non-empty workspace,
/// interrupted mid-Phase A/B, or previously failed).
pub fn index_needs_rebuild(
    total_items: u64,
    doc_count: u64,
    persisted_state: Option<&str>,
) -> bool {
    if matches!(
        persisted_state,
        Some(REBUILD_STATE_PHASE_A | REBUILD_STATE_PHASE_B | REBUILD_STATE_FAILED)
    ) {
        return true;
    }
    total_items > 0 && doc_count == 0
}

/// Runs the fast bulk Two-Phase rebuild synchronously (used by `LibraryWorkspace::rebuild_index`
/// and synchronous `LibraryWorkspace::open` callers). Returns `(indexed_count, degraded_items)`.
pub(crate) fn rebuild_index_sync(
    root: &Path,
    state: &mut StateStore,
    index: &mut SearchIndex,
    handle: &IndexRebuildHandle,
) -> CoreResult<(u64, u64)> {
    let sources = state.load_rebuild_sources()?;
    let total = u64::try_from(sources.len()).unwrap_or(0);
    let mut degraded_item_ids: HashSet<String> = HashSet::new();

    {
        let _write_guard = handle.lock_index_write();
        index.begin_rebuild_clear()?;
    }

    let mut has_note_drifts: Vec<(String, bool)> = Vec::new();

    // Phase A: bulk metadata + 2-gram index
    for chunk in sources.chunks(DEFAULT_META_BATCH_SIZE) {
        let mut prepared = Vec::with_capacity(chunk.len());
        for src in chunk {
            let note = match read_note_safe(root, src) {
                Ok(Some(note_text)) => {
                    let actual_has_note = !note_text.trim().is_empty();
                    if actual_has_note != src.has_note {
                        has_note_drifts.push((src.id.clone(), actual_has_note));
                    }
                    note_text
                }
                Ok(None) => {
                    if src.has_note {
                        has_note_drifts.push((src.id.clone(), false));
                    }
                    String::new()
                }
                Err(err) => {
                    eprintln!(
                        "webclip-core: rebuild_index: note unreadable for item {} ({err}); indexing without note",
                        src.id
                    );
                    degraded_item_ids.insert(src.id.clone());
                    String::new()
                }
            };
            prepared.push(build_prepared_meta(src, &note));
        }
        let _write_guard = handle.lock_index_write();
        index.bulk_upsert_prepared_meta(&prepared)?;
    }

    for (item_id, actual_has_note) in has_note_drifts {
        state.set_item_has_note(&item_id, actual_has_note)?;
    }

    {
        let degraded_items = u64::try_from(degraded_item_ids.len()).unwrap_or(0);
        let _write_guard = handle.lock_index_write();
        index.set_rebuild_persisted_state(REBUILD_STATE_PHASE_B, degraded_items)?;
    }

    // Phase B: streaming body index (bounded memory)
    let mut body_batch: Vec<PreparedBodyDoc> = Vec::with_capacity(DEFAULT_BODY_BATCH_ITEMS);
    let mut body_batch_bytes: usize = 0;
    for src in &sources {
        let body = match read_body_safe(root, src) {
            Ok(Some(body_text)) => body_text,
            Ok(None) => String::new(),
            Err(err) => {
                eprintln!(
                    "webclip-core: rebuild_index: body unreadable for item {} ({err}); indexing without body",
                    src.id
                );
                degraded_item_ids.insert(src.id.clone());
                String::new()
            }
        };
        let doc = prepare_body_doc(src.id.clone(), &body);
        body_batch_bytes = body_batch_bytes.saturating_add(doc.body.len());
        body_batch.push(doc);
        if body_batch.len() >= DEFAULT_BODY_BATCH_ITEMS
            || body_batch_bytes >= DEFAULT_BODY_BATCH_BYTES
        {
            let _write_guard = handle.lock_index_write();
            index.bulk_upsert_prepared_body(&body_batch)?;
            body_batch.clear();
            body_batch_bytes = 0;
        }
    }
    if !body_batch.is_empty() {
        let _write_guard = handle.lock_index_write();
        index.bulk_upsert_prepared_body(&body_batch)?;
    }

    let degraded_items = u64::try_from(degraded_item_ids.len()).unwrap_or(0);
    {
        let _write_guard = handle.lock_index_write();
        index.set_rebuild_persisted_state(REBUILD_STATE_READY, degraded_items)?;
    }

    handle.update_status(|shared| {
        shared.status.phase = IndexRebuildPhase::Ready;
        shared.status.total_items = total;
        shared.status.meta_indexed = total;
        shared.status.body_indexed = total;
        shared.status.degraded_items = degraded_items;
        shared.status.error = None;
        shared.status.can_retry = true;
    });

    Ok((total, degraded_items))
}

fn run_background_rebuild(
    workspace: Arc<Mutex<LibraryWorkspace>>,
    root: PathBuf,
    handle: IndexRebuildHandle,
    options: RebuildOptions,
    generation: u64,
) {
    let mut index_conn: Option<SearchIndex> = None;
    let result = execute_background_rebuild(
        &workspace,
        &root,
        &handle,
        &options,
        generation,
        &mut index_conn,
    );

    match result {
        Ok(BackgroundOutcome::Completed) => {}
        Ok(BackgroundOutcome::Cancelled) => {
            // Preserve persisted in_progress_phase_* state so the next launch detects and resumes.
            handle.update_status(|state| {
                if state.status.generation == generation && state.status.is_active() {
                    state.status.phase = IndexRebuildPhase::Queued;
                }
            });
        }
        Err(err) => {
            let degraded = handle.status().degraded_items;
            if let Some(idx) = index_conn.as_mut() {
                let _write_guard = handle.lock_index_write();
                let _ = idx.set_rebuild_persisted_state(REBUILD_STATE_FAILED, degraded);
            }
            handle.update_status(|state| {
                if state.status.generation == generation {
                    state.status.phase = IndexRebuildPhase::Failed;
                    state.status.error = Some(err.to_string());
                    state.status.can_retry = true;
                }
            });
        }
    }
}

enum BackgroundOutcome {
    Completed,
    Cancelled,
}

fn execute_background_rebuild(
    workspace: &Arc<Mutex<LibraryWorkspace>>,
    root: &Path,
    handle: &IndexRebuildHandle,
    options: &RebuildOptions,
    generation: u64,
    index_conn: &mut Option<SearchIndex>,
) -> CoreResult<BackgroundOutcome> {
    if handle.is_cancel_requested() {
        return Ok(BackgroundOutcome::Cancelled);
    }

    let state_ro = StateStore::open_file_readonly(&root.join("state.db"))?;
    let sources = state_ro.load_rebuild_sources()?;
    drop(state_ro);

    let total = u64::try_from(sources.len()).unwrap_or(0);
    let pre_clear_status = handle.update_status(|state| {
        if state.status.generation == generation {
            state.status.total_items = total;
        }
    });
    if let Some(hook) = options.batch_hook.as_ref() {
        hook(&pre_clear_status)?;
    }
    if handle.is_cancel_requested() {
        return Ok(BackgroundOutcome::Cancelled);
    }

    let mut idx = SearchIndex::open_file(&root.join("index.db"))?;
    {
        let _write_guard = handle.lock_index_write();
        idx.begin_rebuild_clear()?;
    }
    *index_conn = Some(idx);

    let phase_a_start = handle.update_status(|state| {
        if state.status.generation == generation {
            state.status.phase = IndexRebuildPhase::PhaseAMeta;
            state.status.total_items = total;
            state.status.meta_indexed = 0;
            state.status.body_indexed = 0;
            state.status.degraded_items = 0;
            state.status.error = None;
        }
    });
    if let Some(hook) = options.batch_hook.as_ref() {
        hook(&phase_a_start)?;
    }

    let mut degraded_item_ids: HashSet<String> = HashSet::new();

    if !sources.is_empty() {
        let meta_batch_size = options.meta_batch_size.max(1);
        let body_batch_items = options.body_batch_items.max(1);
        let body_batch_bytes_cap = options.body_batch_bytes.max(1024);

        let mut meta_indexed: u64 = 0;
        let mut has_note_drifts: Vec<(String, bool)> = Vec::new();

        // Phase A: Metadata + 2-gram index in short lock-free-IO / brief-commit batches
        for chunk in sources.chunks(meta_batch_size) {
            if handle.is_cancel_requested() {
                return Ok(BackgroundOutcome::Cancelled);
            }

            let mut prepared = Vec::with_capacity(chunk.len());
            for src in chunk {
                let note = match read_note_safe(root, src) {
                    Ok(Some(note_text)) => {
                        let actual_has_note = !note_text.trim().is_empty();
                        if actual_has_note != src.has_note {
                            has_note_drifts.push((src.id.clone(), actual_has_note));
                        }
                        note_text
                    }
                    Ok(None) => {
                        if src.has_note {
                            has_note_drifts.push((src.id.clone(), false));
                        }
                        String::new()
                    }
                    Err(err) => {
                        eprintln!(
                            "webclip-core: background rebuild: note unreadable for item {} ({err}); indexing without note",
                            src.id
                        );
                        degraded_item_ids.insert(src.id.clone());
                        String::new()
                    }
                };
                prepared.push(build_prepared_meta(src, &note));
            }

            {
                let _write_guard = handle.lock_index_write();
                let filtered: Vec<PreparedMetaDoc> = prepared
                    .into_iter()
                    .filter(|doc| !handle.is_skipped(&doc.item_id))
                    .collect();
                if let Some(idx) = index_conn.as_mut() {
                    idx.bulk_upsert_prepared_meta(&filtered)?;
                }
            }

            let degraded_items = u64::try_from(degraded_item_ids.len()).unwrap_or(0);
            meta_indexed = meta_indexed.saturating_add(u64::try_from(chunk.len()).unwrap_or(0));
            let status = handle.update_status(|state| {
                if state.status.generation == generation {
                    state.status.meta_indexed = meta_indexed.min(total);
                    state.status.degraded_items = degraded_items;
                }
            });
            if let Some(hook) = options.batch_hook.as_ref() {
                hook(&status)?;
            }
            thread::yield_now();
        }

        if handle.is_cancel_requested() {
            return Ok(BackgroundOutcome::Cancelled);
        }

        // Apply any detected external `_note.md` has_note drifts and ensure items mutated before
        // `begin_rebuild_clear()` are already searchable before entering Phase B.
        let (dirty_after_a, _) = handle.snapshot_dirty_and_purged();
        if !has_note_drifts.is_empty() || !dirty_after_a.is_empty() {
            let mut ws = workspace.lock().unwrap_or_else(|e| e.into_inner());
            for (item_id, actual_has_note) in has_note_drifts {
                if !handle.is_skipped(&item_id) {
                    ws.set_item_has_note_if_present(&item_id, actual_has_note)?;
                }
            }
            for item_id in dirty_after_a {
                if ws.sync_item_index_reconcile(&item_id)? {
                    degraded_item_ids.insert(item_id);
                } else {
                    degraded_item_ids.remove(&item_id);
                }
            }
        }

        let degraded_after_a = u64::try_from(degraded_item_ids.len()).unwrap_or(0);
        {
            let _write_guard = handle.lock_index_write();
            if let Some(idx) = index_conn.as_mut() {
                idx.set_rebuild_persisted_state(REBUILD_STATE_PHASE_B, degraded_after_a)?;
            }
        }

        let phase_b_start = handle.update_status(|state| {
            if state.status.generation == generation {
                state.status.phase = IndexRebuildPhase::PhaseBBody;
                state.status.meta_indexed = total;
                state.status.degraded_items = degraded_after_a;
            }
        });
        if let Some(hook) = options.batch_hook.as_ref() {
            hook(&phase_b_start)?;
        }

        // Phase B: Full-body streaming in bounded item-count and byte-budget batches
        let mut body_indexed: u64 = 0;
        let mut batch: Vec<PreparedBodyDoc> = Vec::with_capacity(body_batch_items);
        let mut batch_bytes: usize = 0;
        let mut batch_processed: u64 = 0;

        for src in &sources {
            if handle.is_cancel_requested() {
                return Ok(BackgroundOutcome::Cancelled);
            }

            let body = match read_body_safe(root, src) {
                Ok(Some(body_text)) => body_text,
                Ok(None) => String::new(),
                Err(err) => {
                    eprintln!(
                        "webclip-core: background rebuild: body unreadable for item {} ({err}); indexing without body",
                        src.id
                    );
                    degraded_item_ids.insert(src.id.clone());
                    String::new()
                }
            };
            let doc = prepare_body_doc(src.id.clone(), &body);
            batch_bytes = batch_bytes.saturating_add(doc.body.len());
            batch.push(doc);
            batch_processed = batch_processed.saturating_add(1);

            if batch.len() >= body_batch_items || batch_bytes >= body_batch_bytes_cap {
                let degraded_items = u64::try_from(degraded_item_ids.len()).unwrap_or(0);
                commit_body_batch(
                    index_conn,
                    handle,
                    &mut batch,
                    &mut batch_bytes,
                    &mut batch_processed,
                    &mut body_indexed,
                    total,
                    degraded_items,
                    generation,
                    options,
                )?;
                thread::yield_now();
            }
        }

        if batch_processed > 0 {
            if handle.is_cancel_requested() {
                return Ok(BackgroundOutcome::Cancelled);
            }
            let degraded_items = u64::try_from(degraded_item_ids.len()).unwrap_or(0);
            commit_body_batch(
                index_conn,
                handle,
                &mut batch,
                &mut batch_bytes,
                &mut batch_processed,
                &mut body_indexed,
                total,
                degraded_items,
                generation,
                options,
            )?;
        }
    }

    if handle.is_cancel_requested() {
        return Ok(BackgroundOutcome::Cancelled);
    }

    // Final atomic reconciliation under strict lock order `workspace (1) -> index_write_lock (2) -> shared (3)`
    // so zero concurrent edits, ingests, or purges can race with the Ready transition —
    // including when the initial snapshot was empty (PR #12 Codex P2 5066845489).
    {
        let mut ws = workspace.lock().unwrap_or_else(|e| e.into_inner());
        let (dirty_ids, purged_ids) = handle.snapshot_dirty_and_purged();
        for purged_id in &purged_ids {
            ws.delete_item_from_index_reconcile(purged_id)?;
            degraded_item_ids.remove(purged_id);
        }
        for dirty_id in &dirty_ids {
            if ws.sync_item_index_reconcile(dirty_id)? {
                degraded_item_ids.insert(dirty_id.clone());
            } else {
                degraded_item_ids.remove(dirty_id);
            }
        }
        let degraded_items = u64::try_from(degraded_item_ids.len()).unwrap_or(0);
        {
            let _write_guard = handle.lock_index_write();
            if let Some(idx) = index_conn.as_mut() {
                idx.set_rebuild_persisted_state(REBUILD_STATE_READY, degraded_items)?;
            }
        }
        handle.update_status(|state| {
            if state.status.generation == generation {
                state.status.phase = IndexRebuildPhase::Ready;
                state.status.total_items = total;
                state.status.meta_indexed = total;
                state.status.body_indexed = total;
                state.status.degraded_items = degraded_items;
                state.status.error = None;
                state.status.can_retry = true;
                state.dirty_item_ids.clear();
                state.purged_item_ids.clear();
            }
        });
    }

    Ok(BackgroundOutcome::Completed)
}

#[allow(clippy::too_many_arguments)]
fn commit_body_batch(
    index_conn: &mut Option<SearchIndex>,
    handle: &IndexRebuildHandle,
    batch: &mut Vec<PreparedBodyDoc>,
    batch_bytes: &mut usize,
    batch_processed: &mut u64,
    body_indexed: &mut u64,
    total: u64,
    degraded_items: u64,
    generation: u64,
    options: &RebuildOptions,
) -> CoreResult<()> {
    {
        let _write_guard = handle.lock_index_write();
        let filtered: Vec<PreparedBodyDoc> = batch
            .drain(..)
            .filter(|doc| !handle.is_skipped(&doc.item_id))
            .collect();
        if let Some(idx) = index_conn.as_mut() {
            idx.bulk_upsert_prepared_body(&filtered)?;
        }
    }
    *batch_bytes = 0;
    *body_indexed = body_indexed.saturating_add(*batch_processed);
    *batch_processed = 0;

    let status = handle.update_status(|state| {
        if state.status.generation == generation {
            state.status.body_indexed = (*body_indexed).min(total);
            state.status.degraded_items = degraded_items;
        }
    });
    if let Some(hook) = options.batch_hook.as_ref() {
        hook(&status)?;
    }
    Ok(())
}

fn build_prepared_meta(src: &RebuildItemSource, note: &str) -> PreparedMetaDoc {
    prepare_meta_doc(
        src.id.clone(),
        &src.title,
        &src.indexed_url,
        &src.quotes_joined,
        note,
        &src.tags_joined,
        &src.excerpt,
        format!("v2a-{}-{}", src.updated_day, src.marker_count),
    )
}

fn safe_join_root(root: &Path, rel: &str) -> Option<PathBuf> {
    let rel_path = Path::new(rel);
    if rel_path.is_absolute()
        || rel_path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return None;
    }
    Some(root.join(rel_path))
}

fn has_symlink_ancestor(root: &Path, path: &Path) -> bool {
    let mut current = path.parent();
    while let Some(candidate) = current {
        if candidate == root || !candidate.starts_with(root) {
            break;
        }
        if fs::symlink_metadata(candidate)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
        {
            return true;
        }
        current = candidate.parent();
    }
    false
}

fn resolve_note_path_for_source(root: &Path, src: &RebuildItemSource) -> Option<PathBuf> {
    let stem = src
        .file_stem
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or(&src.id);
    let file_name = format!("{stem}_note.md");
    if src.path.is_empty() || src.link_only {
        return safe_join_root(root, &format!("notes/{}", src.id)).map(|d| d.join(file_name));
    }
    safe_join_root(root, &src.path).map(|d| d.join(file_name))
}

fn read_note_safe(root: &Path, src: &RebuildItemSource) -> Result<Option<String>, std::io::Error> {
    let Some(note_path) = resolve_note_path_for_source(root, src) else {
        return Ok(None);
    };
    let meta = match fs::symlink_metadata(&note_path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err),
    };
    if !meta.file_type().is_file() || has_symlink_ancestor(root, &note_path) {
        return Ok(None);
    }
    let bytes = fs::read(&note_path)?;
    let Ok(raw) = String::from_utf8(bytes) else {
        return Ok(Some(String::new()));
    };
    Ok(Some(strip_note_disk_header(&raw)))
}

fn read_body_safe(root: &Path, src: &RebuildItemSource) -> Result<Option<String>, std::io::Error> {
    if src.path.is_empty() {
        return Ok(None);
    }
    let Some(dir) = safe_join_root(root, &src.path) else {
        return Ok(None);
    };
    let candidate = dir.join("article.md");
    let meta = match fs::symlink_metadata(&candidate) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err),
    };
    if !meta.file_type().is_file() || has_symlink_ancestor(root, &candidate) {
        return Ok(None);
    }
    Ok(Some(fs::read_to_string(&candidate)?))
}
