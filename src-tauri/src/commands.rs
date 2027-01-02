use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use tauri::State;
use tauri::ipc::{InvokeBody, Request};
use webclip_core::model::{
    AppSettings, BackupResult, BundleChild, ClipItem, CollectionNode, ConflictResolution,
    ConflictResolutionResult, ExternalNoteChange, IndexRebuildStatus, IngestClipInput,
    IngestClipResult, ItemLinkRef, ItemLinksData, ListPage, ListQuery, Marker, NavCounts,
};
use webclip_core::patch::{PatchApplyReport, WebclipPatch};
use webclip_core::raindrop::client::RaindropClient;
use webclip_core::raindrop::rate_limit::{RaindropHttpError, SystemClock};
use webclip_core::raindrop::token::{SecretToken, TokenStore};
use webclip_core::rebuild::IndexRebuildCoordinator;
use webclip_core::workspace::LibraryWorkspace;

use crate::keychain_store::KeychainTokenStore;

const DEFAULT_IPC_PAGE_LIMIT: usize = 50;
const MAX_IPC_PAGE_LIMIT: usize = 200;

/// Managed Tauri state wrapping `LibraryWorkspace` and its non-blocking `IndexRebuildCoordinator`.
/// Zero business logic lives here — every command delegates directly to `webclip_core`.
pub struct WorkspaceState {
    pub workspace: Arc<Mutex<LibraryWorkspace>>,
    pub rebuilder: IndexRebuildCoordinator,
    pub token_store: Arc<dyn TokenStore>,
    /// Single-flight guard for sync cycles — exactly one `run_raindrop_sync` may be
    /// in flight at a time; concurrent invocations are rejected, never queued (a
    /// queued second cycle would operate on stale assumptions and hammer upstream).
    pub sync_running: Arc<std::sync::atomic::AtomicBool>,
}

impl WorkspaceState {
    pub fn open_default() -> Result<Self, String> {
        Self::open_at(&resolve_workspace_root())
    }

    pub fn open_at(root: &Path) -> Result<Self, String> {
        let ws = LibraryWorkspace::open_deferred_index_rebuild(root).map_err(|e| e.to_string())?;
        let state = Self::from_workspace(ws);
        state.rebuilder.start_if_needed();
        Ok(state)
    }

    pub fn from_workspace(ws: LibraryWorkspace) -> Self {
        // Production custody: the OS keychain. When the platform store cannot even be
        // constructed (egress-restricted or headless Linux without any secret service),
        // degrade to a store that fails every operation with an explanatory error —
        // the rest of the app stays fully usable, and nothing ever falls back to
        // process memory, which would silently drop a user's token on restart.
        let token_store: Arc<dyn TokenStore> = match KeychainTokenStore::new() {
            Ok(store) => Arc::new(store),
            Err(_) => Arc::new(UnavailableTokenStore),
        };
        Self::from_workspace_with_token_store(ws, token_store)
    }

    /// Test/CI constructor with explicit token custody injection (deterministic
    /// in-memory store). Production paths must use [`WorkspaceState::from_workspace`].
    pub fn from_workspace_with_token_store(
        ws: LibraryWorkspace,
        token_store: Arc<dyn TokenStore>,
    ) -> Self {
        let workspace = Arc::new(Mutex::new(ws));
        let rebuilder = IndexRebuildCoordinator::new(Arc::clone(&workspace));
        Self {
            workspace,
            rebuilder,
            token_store,
            sync_running: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        }
    }
}

fn resolve_workspace_root() -> PathBuf {
    if let Ok(explicit) = std::env::var("WEBCLIP_ROOT")
        && !explicit.trim().is_empty()
    {
        return PathBuf::from(explicit);
    }
    if let Ok(home) = std::env::var("HOME")
        && !home.trim().is_empty()
    {
        return PathBuf::from(home).join("Webclip");
    }
    std::env::temp_dir().join("mm_webclipviewer_workspace")
}

fn today_iso_date() -> String {
    // UTC date string (`YYYY-MM-DD`) computed from Unix epoch without external date crate
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86_400);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + i64::from(m <= 2);
    format!("{year:04}-{m:02}-{d:02}")
}

fn now_iso_timestamp() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let date = today_iso_date();
    let rem = secs % 86_400;
    let h = rem / 3600;
    let m = (rem % 3600) / 60;
    let s = rem % 60;
    format!("{date}T{h:02}:{m:02}:{s:02}Z")
}

/// Degraded custody used when the OS keychain cannot be constructed at all: every
/// operation fails with a static, content-free error. Never stores anything — a
/// memory fallback would masquerade as persistence and silently drop tokens.
struct UnavailableTokenStore;

impl TokenStore for UnavailableTokenStore {
    fn get_token(&self) -> webclip_core::CoreResult<Option<SecretToken>> {
        Err(webclip_core::CoreError::SecretStore {
            message: "OS keychain unavailable on this system".into(),
        })
    }

    fn set_token(&self, _token: &SecretToken) -> webclip_core::CoreResult<()> {
        Err(webclip_core::CoreError::SecretStore {
            message: "OS keychain unavailable on this system".into(),
        })
    }

    fn delete_token(&self) -> webclip_core::CoreResult<()> {
        Err(webclip_core::CoreError::SecretStore {
            message: "OS keychain unavailable on this system".into(),
        })
    }

    fn has_token(&self) -> webclip_core::CoreResult<bool> {
        // An unavailable store provably holds nothing — report unconfigured rather
        // than erroring the entire status panel.
        Ok(false)
    }
}

// ——— Raindrop sync foundation IPC (REQ-SYNC-04, ADR-04) ———
//
// Hard invariant of this surface: no command ever returns token material. The only
// outward signals are `configured` booleans, typed error kinds, and upstream-derived
// messages already scrubbed of secrets by the core client.

/// Machine-consumable classification of a connection failure. The UI maps these to
/// localized guidance; `error_message` is diagnostic detail, never credential material.
#[derive(serde::Serialize, Clone, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RaindropConnectionTestResult {
    pub ok: bool,
    pub user_display_name: Option<String>,
    pub error_kind: Option<String>,
    pub error_message: Option<String>,
}

#[derive(serde::Serialize, Clone, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RaindropSyncHistoryEntry {
    pub status: String,
    pub summary: String,
    pub created_at: String,
}

#[derive(serde::Serialize, Clone, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RaindropSyncStatus {
    pub configured: bool,
    pub pending_outbox: u64,
    pub unresolved_conflicts: u64,
    pub sync_cursor: Option<String>,
    pub last_reconcile_at: Option<String>,
    pub history: Vec<RaindropSyncHistoryEntry>,
}

#[derive(serde::Serialize, Clone, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SetRaindropTokenOutcome {
    pub configured: bool,
    pub connection: Option<RaindropConnectionTestResult>,
}

/// Builds the REST client. The base URL is environment-overridable exclusively so
/// tests can target loopback mock servers — production builds never set the variable.
fn raindrop_client() -> RaindropClient {
    let base = std::env::var("WEBCLIP_RAINDROP_BASE_URL")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| webclip_core::raindrop::client::DEFAULT_BASE_URL.to_string());
    RaindropClient::new(&base, Arc::new(SystemClock::new()), None)
}

fn classify_connection_error(err: &RaindropHttpError) -> (&'static str, String) {
    let kind = match err {
        RaindropHttpError::Auth { .. } => "auth",
        RaindropHttpError::Retryable { .. } => "retryable",
        RaindropHttpError::Client { .. } => "client",
        RaindropHttpError::InvalidPayload { .. } => "invalid_payload",
    };
    (kind, err.to_string())
}

/// Runs the `GET /user` connectivity probe. Token material flows in-memory only;
/// the result carries the display name or a scrubbed, classified error.
fn probe_raindrop_connection(token: &SecretToken) -> RaindropConnectionTestResult {
    match raindrop_client().get_user(token) {
        Ok(user) => RaindropConnectionTestResult {
            ok: true,
            user_display_name: Some(if user.full_name.is_empty() {
                user.email
            } else {
                user.full_name
            }),
            error_kind: None,
            error_message: None,
        },
        Err(err) => {
            let (kind, message) = classify_connection_error(&err);
            RaindropConnectionTestResult {
                ok: false,
                user_display_name: None,
                error_kind: Some(kind.to_string()),
                error_message: Some(message),
            }
        }
    }
}

fn compute_raindrop_sync_status_parts(
    token_store: &Arc<dyn TokenStore>,
    workspace: &Arc<Mutex<LibraryWorkspace>>,
) -> Result<RaindropSyncStatus, String> {
    let configured = token_store.has_token().map_err(|e| e.to_string())?;
    let ws = workspace
        .lock()
        .map_err(|_| "workspace lock poisoned".to_string())?;
    let store = ws.state();
    let history = store
        .list_sync_history(20)
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|row| RaindropSyncHistoryEntry {
            status: row.status,
            summary: row.summary,
            created_at: row.ran_at,
        })
        .collect();
    Ok(RaindropSyncStatus {
        configured,
        pending_outbox: store.count_pending_outbox().map_err(|e| e.to_string())?,
        unresolved_conflicts: store
            .list_sync_conflicts()
            .map_err(|e| e.to_string())?
            .len() as u64,
        sync_cursor: store.get_sync_cursor().map_err(|e| e.to_string())?,
        last_reconcile_at: store.get_last_reconcile_at().map_err(|e| e.to_string())?,
        history,
    })
}

// REQ-SYNC-04 / Slice 5A final-fix Block 4: every Raindrop IPC entry point is async and
// runs its blocking work (ureq HTTP, OS keychain I/O, SQLite reads) inside
// `spawn_blocking` — the UI thread never waits on network, keychain, or disk. HTTP
// probing never holds the workspace lock: the probe path does not touch the workspace
// at all, and the status snapshot locks it only for the brief SQLite read.
#[tauri::command]
pub async fn get_raindrop_sync_status(
    state: State<'_, WorkspaceState>,
) -> Result<RaindropSyncStatus, String> {
    let token_store = Arc::clone(&state.token_store);
    let workspace = Arc::clone(&state.workspace);
    tauri::async_runtime::spawn_blocking(move || {
        compute_raindrop_sync_status_parts(&token_store, &workspace)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_raindrop_token(
    state: State<'_, WorkspaceState>,
    token: String,
    verify: Option<bool>,
) -> Result<SetRaindropTokenOutcome, String> {
    let secret = SecretToken::new(&token).map_err(|e| e.to_string())?;
    let token_store = Arc::clone(&state.token_store);
    tauri::async_runtime::spawn_blocking(move || -> Result<SetRaindropTokenOutcome, String> {
        token_store.set_token(&secret).map_err(|e| e.to_string())?;
        let connection = if verify.unwrap_or(false) {
            Some(probe_raindrop_connection(&secret))
        } else {
            None
        };
        Ok(SetRaindropTokenOutcome {
            configured: true,
            connection,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn clear_raindrop_token(
    state: State<'_, WorkspaceState>,
) -> Result<RaindropSyncStatus, String> {
    let token_store = Arc::clone(&state.token_store);
    let workspace = Arc::clone(&state.workspace);
    tauri::async_runtime::spawn_blocking(move || -> Result<RaindropSyncStatus, String> {
        token_store.delete_token().map_err(|e| e.to_string())?;
        compute_raindrop_sync_status_parts(&token_store, &workspace)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn test_raindrop_connection(
    state: State<'_, WorkspaceState>,
) -> Result<RaindropConnectionTestResult, String> {
    let token_store = Arc::clone(&state.token_store);
    tauri::async_runtime::spawn_blocking(move || -> Result<RaindropConnectionTestResult, String> {
        let token = token_store.get_token().map_err(|e| e.to_string())?;
        Ok(match token {
            Some(secret) => probe_raindrop_connection(&secret),
            None => RaindropConnectionTestResult {
                ok: false,
                user_display_name: None,
                error_kind: Some("not_configured".to_string()),
                error_message: None,
            },
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Slice 5B — sync execution, conflict listing, conflict resolution
// ---------------------------------------------------------------------------

#[derive(serde::Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RaindropSyncRunResult {
    pub status: String,
    pub pulled_collections: u64,
    pub pulled_items: u64,
    pub pushed_entries: u64,
    pub new_conflicts: u64,
    pub reconciled: bool,
    pub summary: String,
    pub status_snapshot: RaindropSyncStatus,
}

#[derive(serde::Serialize, Clone, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RaindropSyncConflict {
    pub id: String,
    pub item_id: Option<String>,
    pub raindrop_id: Option<i64>,
    pub kind: String,
    pub field_name: Option<String>,
    pub local_value: Option<String>,
    pub remote_value: Option<String>,
    pub local_updated_at: Option<String>,
    pub remote_updated_at: Option<String>,
    pub created_at: String,
}

/// REQ-SYNC-04 / Slice 5B §3: executes one full bidirectional cycle. The single-flight
/// guard rejects concurrent execution; the workspace mutex is never held across HTTP
/// (the core driver locks per state phase only). The token flows from custody into the
/// client in-memory — never into any response, log, or database row.
#[tauri::command]
pub async fn run_raindrop_sync(
    state: State<'_, WorkspaceState>,
    full_reconcile: Option<bool>,
) -> Result<RaindropSyncRunResult, String> {
    use std::sync::atomic::Ordering;
    if state
        .sync_running
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("already_running: a sync cycle is already in progress".to_string());
    }
    let token_store = Arc::clone(&state.token_store);
    let workspace = Arc::clone(&state.workspace);
    let sync_running = Arc::clone(&state.sync_running);
    let outcome =
        tauri::async_runtime::spawn_blocking(move || -> Result<RaindropSyncRunResult, String> {
            let token = token_store
                .get_token()
                .map_err(|e| e.to_string())?
                .ok_or_else(|| "not_configured: no Raindrop token in custody".to_string())?;
            let client = raindrop_client();
            let now = now_iso_timestamp();
            let options = webclip_core::raindrop::sync_engine::SyncRunOptions {
                full_reconcile: full_reconcile.unwrap_or(false),
            };
            let outcome = webclip_core::raindrop::sync_engine::run_full_cycle_locked(
                &workspace, &client, &token, &now, options,
            )
            .map_err(|e| e.to_string())?;
            let status_snapshot = compute_raindrop_sync_status_parts(&token_store, &workspace)?;
            Ok(RaindropSyncRunResult {
                status: outcome.status.as_str().to_string(),
                pulled_collections: outcome.pulled_collections,
                pulled_items: outcome.pulled_items,
                pushed_entries: outcome.pushed_entries,
                new_conflicts: outcome.new_conflicts,
                reconciled: outcome.reconciled,
                summary: outcome.summary,
                status_snapshot,
            })
        })
        .await;
    sync_running.store(false, Ordering::SeqCst);
    outcome.map_err(|e| e.to_string())?
}

/// Lists every unresolved sync conflict — camelCase wire shape per the IPC contract.
/// Conflict rows are display witnesses only; token material can never appear here
/// because nothing upstream of this query ever persists it.
#[tauri::command]
pub async fn list_sync_conflicts(
    state: State<'_, WorkspaceState>,
) -> Result<Vec<RaindropSyncConflict>, String> {
    let workspace = Arc::clone(&state.workspace);
    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<RaindropSyncConflict>, String> {
        let ws = workspace
            .lock()
            .map_err(|_| "workspace lock poisoned".to_string())?;
        let rows = ws
            .state()
            .list_sync_conflicts()
            .map_err(|e| e.to_string())?;
        Ok(rows
            .into_iter()
            .map(|row| RaindropSyncConflict {
                id: row.id,
                item_id: row.item_id,
                raindrop_id: row.raindrop_id,
                kind: row.kind,
                field_name: row.field_name,
                local_value: row.local_value,
                remote_value: row.remote_value,
                local_updated_at: row.local_updated_at,
                remote_updated_at: row.remote_updated_at,
                created_at: row.created_at,
            })
            .collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Resolves one conflict per the Slice 5B §2 algebra and returns the refreshed status
/// snapshot. Field-level resolutions re-fetch the freshest remote truth inside the
/// resolution call — never trusting the display-grade witnesses stored in the row.
#[tauri::command]
pub async fn resolve_sync_conflict(
    state: State<'_, WorkspaceState>,
    conflict_id: String,
    resolution: String,
) -> Result<RaindropSyncStatus, String> {
    if conflict_id.trim().is_empty() || resolution.trim().is_empty() {
        return Err("conflict_id and resolution must be non-empty".to_string());
    }
    let token_store = Arc::clone(&state.token_store);
    let workspace = Arc::clone(&state.workspace);
    tauri::async_runtime::spawn_blocking(move || -> Result<RaindropSyncStatus, String> {
        let token = token_store
            .get_token()
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "not_configured: no Raindrop token in custody".to_string())?;
        let client = raindrop_client();
        let now = now_iso_timestamp();
        {
            let mut ws = workspace
                .lock()
                .map_err(|_| "workspace lock poisoned".to_string())?;
            webclip_core::raindrop::resolution::resolve_sync_conflict(
                &mut ws,
                &client,
                &token,
                &conflict_id,
                &resolution,
                &now,
            )
            .map_err(|e| e.to_string())?;
        }
        compute_raindrop_sync_status_parts(&token_store, &workspace)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn ping() -> &'static str {
    "pong"
}

#[tauri::command]
pub fn list_collections(state: State<'_, WorkspaceState>) -> Result<Vec<CollectionNode>, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.list_collections().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_known_tags(state: State<'_, WorkspaceState>) -> Result<Vec<String>, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.list_known_tags().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_nav_counts(state: State<'_, WorkspaceState>) -> Result<NavCounts, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.get_nav_counts().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn query_items_page(
    state: State<'_, WorkspaceState>,
    mut query: ListQuery,
) -> Result<ListPage, String> {
    // Hard IPC page cap: full-list transfers across the Tauri bridge are structurally disallowed (TD-07).
    let bounded_limit = query
        .limit
        .unwrap_or(DEFAULT_IPC_PAGE_LIMIT)
        .min(MAX_IPC_PAGE_LIMIT);
    query.limit = Some(bounded_limit);
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.query_items_page(&query, &today_iso_date())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn query_item_ids(
    state: State<'_, WorkspaceState>,
    mut query: ListQuery,
) -> Result<Vec<String>, String> {
    query.limit = Some(
        query
            .limit
            .unwrap_or(DEFAULT_IPC_PAGE_LIMIT)
            .min(MAX_IPC_PAGE_LIMIT),
    );
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.query_item_ids(&query, &today_iso_date())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn stream_item_ids(
    state: State<'_, WorkspaceState>,
    mut query: ListQuery,
    channel: tauri::ipc::Channel<Vec<String>>,
) -> Result<(), String> {
    query.limit.get_or_insert(DEFAULT_IPC_PAGE_LIMIT);
    let ids = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.query_item_ids(&query, &today_iso_date())
            .map_err(|e| e.to_string())?
    };
    send_id_batches(&ids, &channel)
}

fn send_id_batches(
    ids: &[String],
    channel: &tauri::ipc::Channel<Vec<String>>,
) -> Result<(), String> {
    for batch in ids.chunks(MAX_IPC_PAGE_LIMIT) {
        channel.send(batch.to_vec()).map_err(|e| e.to_string())?;
    }
    // Ordered end marker: the invoke response may arrive before the last batch.
    channel.send(Vec::new()).map_err(|e| e.to_string())
}

fn validate_batch(ids: &[String]) -> Result<(), String> {
    if ids.len() > MAX_IPC_PAGE_LIMIT {
        return Err("Selection batch exceeds IPC limit".into());
    }
    Ok(())
}

#[tauri::command]
pub fn find_item_positions_in_query(
    state: State<'_, WorkspaceState>,
    query: ListQuery,
    ids: Vec<String>,
) -> Result<Vec<Option<usize>>, String> {
    validate_batch(&ids)?;
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.find_item_positions_in_query(&query, &today_iso_date(), &ids)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_items_by_ids(
    state: State<'_, WorkspaceState>,
    ids: Vec<String>,
) -> Result<Vec<ClipItem>, String> {
    validate_batch(&ids)?;
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.get_items_by_ids(&ids).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn search_link_candidates(
    state: State<'_, WorkspaceState>,
    source_id: String,
    text: String,
) -> Result<Vec<ItemLinkRef>, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.search_link_candidates(&source_id, &text)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_item(state: State<'_, WorkspaceState>, id: String) -> Result<Option<ClipItem>, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.get_item(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_original_html(
    state: State<'_, WorkspaceState>,
    item_id: String,
) -> Result<Option<String>, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.get_original_html(&item_id).map_err(|e| e.to_string())
}

/// Serves original binary payloads (`original.pdf` / `original.epub`) for the advanced
/// document viewers (REQ-DOC-03d, Phase 4 Slice 4A) as a raw `tauri::ipc::Response`,
/// avoiding the ~4x JSON array inflation and any CSP `connect-src` concerns. All path
/// safety is inherited from `LibraryWorkspace::read_clip_asset` (canonicalize prefix
/// validation against `../` and symlink escapes). Missing assets resolve to a
/// `clip asset not found` error string so the frontend can distinguish them from
/// hard failures and fall back to the extracted-text placeholder.
#[tauri::command]
pub fn read_clip_binary(
    state: State<'_, WorkspaceState>,
    item_id: String,
    rel_path: String,
) -> Result<tauri::ipc::Response, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    match ws.read_clip_asset(&item_id, &rel_path) {
        Ok(Some((bytes, _mime))) => Ok(tauri::ipc::Response::new(bytes)),
        Ok(None) => Err(format!("clip asset not found: {rel_path}")),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn get_markers(
    state: State<'_, WorkspaceState>,
    item_id: String,
) -> Result<Vec<Marker>, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.get_markers(&item_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_note(state: State<'_, WorkspaceState>, item_id: String) -> Result<String, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.get_note(&item_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_bundle_children(
    state: State<'_, WorkspaceState>,
    bundle_id: String,
) -> Result<Vec<BundleChild>, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.get_bundle_children(&bundle_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn reorder_bundle_children(
    state: State<'_, WorkspaceState>,
    bundle_id: String,
    child_ids: Vec<String>,
) -> Result<Vec<BundleChild>, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.reorder_bundle_children(&bundle_id, &child_ids)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn create_bundle(
    state: State<'_, WorkspaceState>,
    item_ids: Vec<String>,
    title: Option<String>,
) -> Result<Option<ClipItem>, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.create_bundle(&item_ids, title.as_deref(), &now_iso_timestamp())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn toggle_fav(
    state: State<'_, WorkspaceState>,
    id: String,
) -> Result<Option<ClipItem>, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.toggle_fav(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn toggle_read(
    state: State<'_, WorkspaceState>,
    id: String,
) -> Result<Option<ClipItem>, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.toggle_read(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_items_read(
    state: State<'_, WorkspaceState>,
    ids: Vec<String>,
    unread: bool,
) -> Result<(), String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.set_items_read(&ids, unread).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn add_tag_to_items(
    state: State<'_, WorkspaceState>,
    ids: Vec<String>,
    tag: String,
) -> Result<(), String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.add_tag_to_items(&ids, &tag).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn remove_tag_from_items(
    state: State<'_, WorkspaceState>,
    ids: Vec<String>,
    tag: String,
) -> Result<(), String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.remove_tag_from_items(&ids, &tag)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn move_items_to_collection(
    state: State<'_, WorkspaceState>,
    ids: Vec<String>,
    collection_name_or_id: String,
) -> Result<(), String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.move_items_to_collection(&ids, &collection_name_or_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn trash_items(state: State<'_, WorkspaceState>, ids: Vec<String>) -> Result<(), String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.trash_items(&ids, &now_iso_timestamp(), "local")
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn restore_items(state: State<'_, WorkspaceState>, ids: Vec<String>) -> Result<(), String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.restore_items(&ids).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn purge_items(state: State<'_, WorkspaceState>, ids: Vec<String>) -> Result<(), String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.purge_items(&ids).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_note(
    state: State<'_, WorkspaceState>,
    item_id: String,
    markdown: String,
) -> Result<(), String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.save_note(&item_id, &markdown).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn upsert_marker(state: State<'_, WorkspaceState>, marker: Marker) -> Result<Marker, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.upsert_marker(&marker).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_marker(
    state: State<'_, WorkspaceState>,
    item_id: String,
    marker_id: String,
) -> Result<(), String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.delete_marker(&item_id, &marker_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn replace_markers(
    state: State<'_, WorkspaceState>,
    item_id: String,
    markers: Vec<Marker>,
) -> Result<Vec<Marker>, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.replace_markers(&item_id, &markers)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn export_patch(state: State<'_, WorkspaceState>) -> Result<WebclipPatch, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.export_patch(&now_iso_timestamp())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn apply_patch(
    state: State<'_, WorkspaceState>,
    patch: WebclipPatch,
) -> Result<PatchApplyReport, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.apply_patch(&patch, &now_iso_timestamp())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn create_collection(
    state: State<'_, WorkspaceState>,
    name: String,
    parent_id: Option<String>,
) -> Result<CollectionNode, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.create_collection(&name, parent_id.as_deref(), &now_iso_timestamp())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_item_links(
    state: State<'_, WorkspaceState>,
    item_id: String,
) -> Result<ItemLinksData, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.get_item_links(&item_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn add_item_link(
    state: State<'_, WorkspaceState>,
    source_id: String,
    target_id: String,
) -> Result<ItemLinksData, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.add_item_link(&source_id, &target_id, &now_iso_timestamp())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn remove_item_link(
    state: State<'_, WorkspaceState>,
    source_id: String,
    target_id: String,
) -> Result<ItemLinksData, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.remove_item_link(&source_id, &target_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn update_item_url(
    state: State<'_, WorkspaceState>,
    item_id: String,
    url: String,
) -> Result<Option<ClipItem>, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.update_item_url(&item_id, &url, &now_iso_timestamp())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn begin_ingest_asset(
    state: State<'_, WorkspaceState>,
    size_bytes: u64,
) -> Result<String, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.begin_ingest_asset(size_bytes).map_err(|e| e.to_string())
}

/// Appends one chunk to a disk-spooled ingest asset (Slice 1B).
/// Raw frame format: `[1 byte token_len][token utf-8][chunk bytes]` — raw IPC bodies
/// cannot carry sideband metadata, so the token travels inside the frame.
#[tauri::command]
pub fn append_ingest_asset_chunk(
    state: State<'_, WorkspaceState>,
    request: Request<'_>,
) -> Result<(), String> {
    let InvokeBody::Raw(frame) = request.body() else {
        return Err("expected raw binary ingest asset chunk frame".into());
    };
    let Some(&token_len) = frame.first() else {
        return Err("empty ingest asset chunk frame".into());
    };
    let token_len = token_len as usize;
    if token_len == 0 || frame.len() < 1 + token_len {
        return Err("malformed ingest asset chunk frame".into());
    }
    let token = std::str::from_utf8(&frame[1..1 + token_len])
        .map_err(|_| "invalid utf-8 ingest asset token".to_string())?;
    let chunk = &frame[1 + token_len..];
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.append_ingest_asset_chunk(token, chunk)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn discard_ingest_asset(state: State<'_, WorkspaceState>, token: String) -> Result<(), String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.discard_ingest_asset(&token).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn check_clip_duplicate(
    state: State<'_, WorkspaceState>,
    url: String,
) -> Result<Option<ClipItem>, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    Ok(ws
        .check_clip_duplicate(&url)
        .map_err(|e| e.to_string())?
        .map(|(_, item)| item))
}

#[tauri::command]
pub fn ingest_clip(
    state: State<'_, WorkspaceState>,
    input: IngestClipInput,
) -> Result<IngestClipResult, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.ingest_clip(&input, &now_iso_timestamp())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn check_external_note_change(
    state: State<'_, WorkspaceState>,
    item_id: String,
    last_known_hash: String,
) -> Result<ExternalNoteChange, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.check_external_note_change(&item_id, &last_known_hash)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn resolve_note_conflict(
    state: State<'_, WorkspaceState>,
    item_id: String,
    viewer_note: String,
    resolution: ConflictResolution,
) -> Result<ConflictResolutionResult, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.resolve_note_conflict(&item_id, &viewer_note, resolution, &now_iso_timestamp())
        .map_err(|e| e.to_string())
}

/// UI-4: scans the OS font database and returns family names deduplicated, sorted
/// case-insensitively, with macOS dot-prefixed internal system fonts filtered out.
/// Pure-Rust (`fontdb`) so it builds and runs identically on Ubuntu and macOS CI.
pub fn collect_system_font_families() -> Vec<String> {
    let mut db = fontdb::Database::new();
    db.load_system_fonts();
    let mut families: Vec<String> = db
        .faces()
        .filter_map(|face| face.families.first().map(|(name, _)| name.clone()))
        .filter(|name| !name.is_empty() && !name.starts_with('.'))
        .collect();
    families.sort_by_key(|a| a.to_lowercase());
    families.dedup_by(|a, b| a.to_lowercase() == b.to_lowercase());
    families
}

/// UI-4: `list_system_fonts` IPC — the scan can touch hundreds of font files, so it
/// runs off the UI thread via `spawn_blocking`.
#[tauri::command]
pub async fn list_system_fonts() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(collect_system_font_families)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_app_settings(state: State<'_, WorkspaceState>) -> Result<AppSettings, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.get_app_settings().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_app_settings(
    state: State<'_, WorkspaceState>,
    settings: AppSettings,
) -> Result<AppSettings, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.save_app_settings(&settings).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn export_backup(state: State<'_, WorkspaceState>) -> Result<BackupResult, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.export_backup(&now_iso_timestamp())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn clear_cache(state: State<'_, WorkspaceState>) -> Result<(), String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.clear_cache().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_index_rebuild_status(
    state: State<'_, WorkspaceState>,
) -> Result<IndexRebuildStatus, String> {
    Ok(state.rebuilder.status())
}

#[tauri::command]
pub fn start_index_rebuild(state: State<'_, WorkspaceState>) -> Result<IndexRebuildStatus, String> {
    Ok(state.rebuilder.start())
}

#[tauri::command]
pub fn open_in_external_editor(
    state: State<'_, WorkspaceState>,
    item_id: String,
    kind: String,
) -> Result<String, String> {
    let (file_path, editor_cmd) = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        let path = ws
            .ensure_companion_file(&item_id, &kind)
            .map_err(|e| e.to_string())?;
        let settings = ws.get_app_settings().map_err(|e| e.to_string())?;
        (path, settings.external_editor_command)
    };
    let path_str = file_path.to_string_lossy().into_owned();
    let trimmed_cmd = editor_cmd.trim();
    if !trimmed_cmd.is_empty() {
        let mut parts = trimmed_cmd.split_whitespace();
        if let Some(bin) = parts.next() {
            let args: Vec<&str> = parts.collect();
            Command::new(bin)
                .args(args)
                .arg(&file_path)
                .spawn()
                .map_err(|e| format!("外部エディター起動に失敗しました ({bin}): {e}"))?;
            return Ok(path_str);
        }
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(&file_path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        Command::new("xdg-open")
            .arg(&file_path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    {
        Command::new("cmd")
            .args(["/C", "start", "", &path_str])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(path_str)
}

#[tauri::command]
pub fn reveal_in_file_manager(
    state: State<'_, WorkspaceState>,
    item_id: String,
) -> Result<String, String> {
    let dir_path = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.resolve_reveal_path(&item_id)
            .map_err(|e| e.to_string())?
    };
    let path_str = dir_path.to_string_lossy().into_owned();
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .args(["-R", &path_str])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        Command::new("xdg-open")
            .arg(&dir_path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    {
        Command::new("explorer")
            .arg(&dir_path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(path_str)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    use tauri::ipc::{CallbackFn, InvokeBody};
    use tauri::test::get_ipc_response;
    use tauri::webview::InvokeRequest;
    use webclip_core::catalog::write_catalog_jsonl_atomic;
    use webclip_core::model::{
        CatalogRecord, ClipFormat, DuplicatePolicy, IndexRebuildPhase, IndexRebuildStatus,
        IngestClipInput, IngestClipResult, ListPage, ListQuery, QueryCompleteness, SortOption,
    };

    use webclip_core::raindrop::token::InMemoryTokenStore;

    use super::{
        LibraryWorkspace, WorkspaceState, append_ingest_asset_chunk, begin_ingest_asset,
        clear_raindrop_token, collect_system_font_families, discard_ingest_asset,
        find_item_positions_in_query, get_index_rebuild_status, get_items_by_ids,
        get_raindrop_sync_status, ingest_clip, query_item_ids, query_items_page, read_clip_binary,
        search_link_candidates, set_raindrop_token, start_index_rebuild, test_raindrop_connection,
    };

    fn ipc_request(cmd: &str, body: InvokeBody) -> InvokeRequest {
        InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "tauri://localhost".parse().expect("tauri url"),
            body,
            headers: Default::default(),
            invoke_key: tauri::test::INVOKE_KEY.to_string(),
        }
    }

    /// Creates a fresh, exclusively-created temp directory for one test.
    ///
    /// Parallel tests share one process, so `pid + nanos` alone can collide
    /// under coarse timer granularity (observed on macOS CI runners). A
    /// process-wide monotonically increasing sequence makes every candidate
    /// unique, and the exclusive `fs::create_dir` retry loop guards against
    /// cross-process leftovers of a crashed run.
    fn unique_temp_root() -> std::path::PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(0);
        for _ in 0..100 {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system time")
                .as_nanos();
            let seq = SEQ.fetch_add(1, Ordering::Relaxed);
            let candidate = std::env::temp_dir().join(format!(
                "mm-webclipviewer-ipc-test-{}-{nanos}-{seq}",
                std::process::id()
            ));
            match fs::create_dir(&candidate) {
                Ok(()) => return candidate,
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(err) => panic!("create temp root: {err}"),
            }
        }
        panic!("create temp root: exhausted unique-name retries");
    }

    #[test]
    fn raw_binary_stage_asset_ipc_round_trips_into_original_file() {
        let root = unique_temp_root();
        let workspace = LibraryWorkspace::open(&root).expect("open workspace");
        let state = WorkspaceState::from_workspace(workspace);
        let app = tauri::test::mock_builder()
            .manage(state)
            .invoke_handler(tauri::generate_handler![
                begin_ingest_asset,
                append_ingest_asset_chunk,
                discard_ingest_asset,
                ingest_clip
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("build mock app");
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("build mock webview");

        let pdf_bytes = b"%PDF-1.7\nraw-ipc-binary\n".to_vec();
        let token: String = get_ipc_response(
            &webview,
            ipc_request(
                "begin_ingest_asset",
                InvokeBody::Json(serde_json::json!({ "sizeBytes": pdf_bytes.len() })),
            ),
        )
        .expect("begin staged asset")
        .deserialize()
        .expect("token response");
        assert!(!token.is_empty());

        // Chunked raw frame: [1 byte token_len][token utf-8][chunk bytes]
        let token_bytes = token.as_bytes();
        let mut frame = Vec::with_capacity(1 + token_bytes.len() + pdf_bytes.len());
        frame.push(token_bytes.len() as u8);
        frame.extend_from_slice(token_bytes);
        frame.extend_from_slice(&pdf_bytes);
        get_ipc_response(
            &webview,
            ipc_request("append_ingest_asset_chunk", InvokeBody::Raw(frame)),
        )
        .expect("append raw chunk");

        let input = IngestClipInput {
            title: "Raw IPC PDF".into(),
            url: "file:///local/raw-ipc.pdf".into(),
            format: ClipFormat::Pdf,
            collection: None,
            tags: None,
            body: Some("PDF の抽出本文".into()),
            original_html: None,
            excerpt: Some("PDF".into()),
            size_bytes: Some(pdf_bytes.len() as u64),
            file_name: Some("raw-ipc.pdf".into()),
            asset_token: Some(token),
            link_only: None,
            failure_reason: None,
            duplicate_policy: DuplicatePolicy::CreateNew,
        };
        let result: IngestClipResult = get_ipc_response(
            &webview,
            ipc_request(
                "ingest_clip",
                InvokeBody::Json(serde_json::json!({ "input": input })),
            ),
        )
        .expect("ingest with staged token")
        .deserialize()
        .expect("ingest response");

        assert_eq!(result.status, "created");
        assert_eq!(
            fs::read(root.join(&result.item.path).join("original.pdf")).expect("original pdf"),
            pdf_bytes
        );
        drop(webview);
        drop(app);
        let _ = fs::remove_dir_all(&root);
    }

    /// REQ-DOC-03d (Slice 4A): `read_clip_binary` must round-trip original PDF bytes
    /// exactly as a raw IPC payload, and must reject `../` traversal and symlink escapes
    /// with the same canonicalize-prefix validation as the asset protocol.
    #[test]
    fn read_clip_binary_round_trips_pdf_and_rejects_traversal_and_symlink() {
        let root = unique_temp_root();
        let workspace = LibraryWorkspace::open(&root).expect("open workspace");
        let state = WorkspaceState::from_workspace(workspace);
        let app = tauri::test::mock_builder()
            .manage(state)
            .invoke_handler(tauri::generate_handler![
                begin_ingest_asset,
                append_ingest_asset_chunk,
                discard_ingest_asset,
                ingest_clip,
                read_clip_binary
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("build mock app");
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("build mock webview");

        // Ingest a real PDF payload through the staged-asset pipeline.
        let pdf_bytes: Vec<u8> = (0..4096u32).map(|i| (i % 251) as u8).collect();
        let token: String = get_ipc_response(
            &webview,
            ipc_request(
                "begin_ingest_asset",
                InvokeBody::Json(serde_json::json!({ "sizeBytes": pdf_bytes.len() })),
            ),
        )
        .expect("begin staged asset")
        .deserialize()
        .expect("token response");
        let token_bytes = token.as_bytes();
        let mut frame = Vec::with_capacity(1 + token_bytes.len() + pdf_bytes.len());
        frame.push(token_bytes.len() as u8);
        frame.extend_from_slice(token_bytes);
        frame.extend_from_slice(&pdf_bytes);
        get_ipc_response(
            &webview,
            ipc_request("append_ingest_asset_chunk", InvokeBody::Raw(frame)),
        )
        .expect("append raw chunk");
        let input = IngestClipInput {
            title: "Binary readback PDF".into(),
            url: "file:///local/readback.pdf".into(),
            format: ClipFormat::Pdf,
            collection: None,
            tags: None,
            body: Some("PDF の抽出本文".into()),
            original_html: None,
            excerpt: Some("PDF".into()),
            size_bytes: Some(pdf_bytes.len() as u64),
            file_name: Some("readback.pdf".into()),
            asset_token: Some(token),
            link_only: None,
            failure_reason: None,
            duplicate_policy: DuplicatePolicy::CreateNew,
        };
        let result: IngestClipResult = get_ipc_response(
            &webview,
            ipc_request(
                "ingest_clip",
                InvokeBody::Json(serde_json::json!({ "input": input })),
            ),
        )
        .expect("ingest with staged token")
        .deserialize()
        .expect("ingest response");
        assert_eq!(result.status, "created");
        let item_id = result.item.id.clone();

        // 1. Exact byte round-trip through the raw IPC response.
        let response = get_ipc_response(
            &webview,
            ipc_request(
                "read_clip_binary",
                InvokeBody::Json(
                    serde_json::json!({ "itemId": item_id, "relPath": "original.pdf" }),
                ),
            ),
        )
        .expect("read_clip_binary ok response");
        match response {
            tauri::ipc::InvokeResponseBody::Raw(bytes) => assert_eq!(bytes, pdf_bytes),
            other => panic!("expected raw binary response, got {other:?}"),
        }

        // 1b. EPUB originals round-trip byte-exactly through the same pipeline
        // (REQ-DOC-03d, Slice 4B) — a second item ingested as ClipFormat::Epub stores
        // its payload as `original.epub` and reads back identically.
        let epub_bytes: Vec<u8> = (0..2048u32).map(|i| (i % 149) as u8).collect();
        let epub_token: String = get_ipc_response(
            &webview,
            ipc_request(
                "begin_ingest_asset",
                InvokeBody::Json(serde_json::json!({ "sizeBytes": epub_bytes.len() })),
            ),
        )
        .expect("begin epub staged asset")
        .deserialize()
        .expect("epub token response");
        let epub_token_bytes = epub_token.as_bytes();
        let mut epub_frame = Vec::with_capacity(1 + epub_token_bytes.len() + epub_bytes.len());
        epub_frame.push(epub_token_bytes.len() as u8);
        epub_frame.extend_from_slice(epub_token_bytes);
        epub_frame.extend_from_slice(&epub_bytes);
        get_ipc_response(
            &webview,
            ipc_request("append_ingest_asset_chunk", InvokeBody::Raw(epub_frame)),
        )
        .expect("append epub raw chunk");
        let epub_input = IngestClipInput {
            title: "Binary readback EPUB".into(),
            url: "file:///local/readback.epub".into(),
            format: ClipFormat::Epub,
            collection: None,
            tags: None,
            body: Some("EPUB の抽出本文".into()),
            original_html: None,
            excerpt: Some("EPUB".into()),
            size_bytes: Some(epub_bytes.len() as u64),
            file_name: Some("readback.epub".into()),
            asset_token: Some(epub_token),
            link_only: None,
            failure_reason: None,
            duplicate_policy: DuplicatePolicy::CreateNew,
        };
        let epub_result: IngestClipResult = get_ipc_response(
            &webview,
            ipc_request(
                "ingest_clip",
                InvokeBody::Json(serde_json::json!({ "input": epub_input })),
            ),
        )
        .expect("ingest epub with staged token")
        .deserialize()
        .expect("epub ingest response");
        assert_eq!(epub_result.status, "created");
        let epub_response = get_ipc_response(
            &webview,
            ipc_request(
                "read_clip_binary",
                InvokeBody::Json(
                    serde_json::json!({ "itemId": epub_result.item.id, "relPath": "original.epub" }),
                ),
            ),
        )
        .expect("read_clip_binary epub ok response");
        match epub_response {
            tauri::ipc::InvokeResponseBody::Raw(bytes) => assert_eq!(bytes, epub_bytes),
            other => panic!("expected raw binary response for epub, got {other:?}"),
        }

        // 2. Missing asset surfaces the distinguishable not-found error.
        let missing = get_ipc_response(
            &webview,
            ipc_request(
                "read_clip_binary",
                InvokeBody::Json(
                    serde_json::json!({ "itemId": item_id, "relPath": "original.epub" }),
                ),
            ),
        );
        let err = missing.expect_err("missing asset must error");
        assert!(
            err.as_str()
                .is_some_and(|s| s.contains("clip asset not found")),
            "unexpected missing-asset error: {err}"
        );

        // 3. Parent traversal is rejected.
        let traversal = get_ipc_response(
            &webview,
            ipc_request(
                "read_clip_binary",
                InvokeBody::Json(
                    serde_json::json!({ "itemId": item_id, "relPath": "../catalog.jsonl" }),
                ),
            ),
        );
        assert!(
            traversal.is_err(),
            "parent traversal must never resolve to asset bytes"
        );

        // 4. Symlink escape is rejected even when the link itself sits inside the clip dir.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let outside = root.join("outside-secret.bin");
            fs::write(&outside, b"secret-bytes").expect("write outside secret");
            let clip_dir = root.join(&result.item.path);
            symlink(&outside, clip_dir.join("linked.bin")).expect("create symlink");
            let symlinked = get_ipc_response(
                &webview,
                ipc_request(
                    "read_clip_binary",
                    InvokeBody::Json(
                        serde_json::json!({ "itemId": item_id, "relPath": "linked.bin" }),
                    ),
                ),
            );
            let served = matches!(
                symlinked,
                Ok(tauri::ipc::InvokeResponseBody::Raw(ref bytes)) if bytes == b"secret-bytes"
            );
            assert!(!served, "symlink escape must never serve outside bytes");
        }

        drop(webview);
        drop(app);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn query_items_page_enforces_default_50_and_hard_200_ipc_cap() {
        let root = unique_temp_root();
        let records: Vec<CatalogRecord> = (0..220)
            .map(|i| {
                let day = 1 + (i % 28);
                let id = format!("wc-202610{day:02}-{i:04}");
                CatalogRecord {
                    schema: 1,
                    id: id.clone(),
                    title: format!("IPC Page Item #{i:04}"),
                    url: format!("https://ipc.example.dev/{i}"),
                    host: "ipc.example.dev".into(),
                    format: ClipFormat::Html,
                    path: format!("clips/{id}/"),
                    file_stem: id,
                    saved_at: format!("2026-10-{day:02}T10:00:00Z"),
                    updated_at: format!("2026-10-{day:02}T10:00:00Z"),
                    size_bytes: 1024,
                    excerpt: format!("excerpt {i}"),
                    cover_url: None,
                    cover_path: None,
                    link_only: false,
                    pages: None,
                    duration_sec: None,
                    dimensions: None,
                    children: Vec::new(),
                }
            })
            .collect();
        write_catalog_jsonl_atomic(&root.join("catalog.jsonl"), &records).expect("write catalog");

        let workspace = LibraryWorkspace::open(&root).expect("open workspace");
        let state = WorkspaceState::from_workspace(workspace);
        let app = tauri::test::mock_builder()
            .manage(state)
            .invoke_handler(tauri::generate_handler![
                query_items_page,
                query_item_ids,
                find_item_positions_in_query,
                get_items_by_ids,
                search_link_candidates
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("build mock app");
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("build mock webview");

        // 1. Omitted limit defaults to 50
        let default_query = ListQuery {
            nav: "all".into(),
            search: String::new(),
            sort: SortOption::SavedDesc,
            limit: None,
            offset: None,
            ..Default::default()
        };
        let default_page: ListPage = get_ipc_response(
            &webview,
            ipc_request(
                "query_items_page",
                InvokeBody::Json(serde_json::json!({ "query": default_query })),
            ),
        )
        .expect("default paged query")
        .deserialize()
        .expect("deserialize default page");
        assert_eq!(default_page.total_count, 220);
        assert_eq!(default_page.offset, 0);
        assert_eq!(default_page.limit, 50);
        assert_eq!(default_page.items.len(), 50);
        assert!(default_page.has_more);
        assert_eq!(default_page.completeness, QueryCompleteness::Final);
        assert!(default_page.provisional_reason.is_none());

        // 2. Oversized limit is hard-capped at 200
        let oversized_query = ListQuery {
            nav: "all".into(),
            search: String::new(),
            sort: SortOption::SavedDesc,
            limit: Some(10_000),
            offset: Some(0),
            ..Default::default()
        };
        let capped_page: ListPage = get_ipc_response(
            &webview,
            ipc_request(
                "query_items_page",
                InvokeBody::Json(serde_json::json!({ "query": oversized_query })),
            ),
        )
        .expect("capped paged query")
        .deserialize()
        .expect("deserialize capped page");
        assert_eq!(capped_page.total_count, 220);
        assert_eq!(capped_page.limit, 200);
        assert_eq!(capped_page.items.len(), 200);
        let invoke =
            |cmd, args| get_ipc_response(&webview, ipc_request(cmd, InvokeBody::Json(args)));
        let ids: Vec<String> = invoke(
            "query_item_ids",
            serde_json::json!({"query":oversized_query}),
        )
        .expect("ids")
        .deserialize()
        .expect("strings");
        assert_eq!(
            ids,
            capped_page
                .items
                .iter()
                .map(|entry| entry.item.id.clone())
                .collect::<Vec<_>>()
        );
        let positions: Vec<Option<usize>> = invoke(
            "find_item_positions_in_query",
            serde_json::json!({"query":default_query,"ids":[ids[125],"absent"]}),
        )
        .expect("positions")
        .deserialize()
        .expect("indexes");
        assert_eq!(positions, [Some(125), None]);
        let items: Vec<webclip_core::model::ClipItem> = invoke(
            "get_items_by_ids",
            serde_json::json!({"ids":[ids[125],ids[2]]}),
        )
        .expect("items")
        .deserialize()
        .expect("metadata");
        assert_eq!(items[0].id, ids[125]);
        assert!(items.iter().all(|it| it.body.is_empty()));
        assert!(invoke("get_items_by_ids", serde_json::json!({"ids":vec!["x";201]})).is_err());
        let links: Vec<webclip_core::model::ItemLinkRef> = invoke(
            "search_link_candidates",
            serde_json::json!({"sourceId":ids[0],"text":items[0].title}),
        )
        .expect("links")
        .deserialize()
        .expect("link refs");
        assert_eq!(links[0].id, ids[125]);
        let batches = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = batches.clone();
        let channel = tauri::ipc::Channel::new(move |message| {
            sink.lock()
                .expect("sink")
                .push(message.deserialize::<Vec<String>>().expect("ids"));
            Ok(())
        });
        let ordered: Vec<_> = (0..601).map(|i| format!("item-{i}")).collect();
        super::send_id_batches(&ordered, &channel).expect("send");
        let batches = batches.lock().expect("batches");
        assert_eq!(
            batches.iter().map(Vec::len).collect::<Vec<_>>(),
            [200, 200, 200, 1, 0]
        );
        assert_eq!(batches.concat(), ordered);
        assert!(capped_page.has_more);

        // 3. Tail page sets has_more = false
        let tail_query = ListQuery {
            nav: "all".into(),
            search: String::new(),
            sort: SortOption::SavedDesc,
            limit: Some(50),
            offset: Some(200),
            ..Default::default()
        };
        let tail_page: ListPage = get_ipc_response(
            &webview,
            ipc_request(
                "query_items_page",
                InvokeBody::Json(serde_json::json!({ "query": tail_query })),
            ),
        )
        .expect("tail paged query")
        .deserialize()
        .expect("deserialize tail page");
        assert_eq!(tail_page.total_count, 220);
        assert_eq!(tail_page.offset, 200);
        assert_eq!(tail_page.items.len(), 20);
        assert!(!tail_page.has_more);

        drop(webview);
        drop(app);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn deferred_missing_index_rebuilds_via_ipc_and_reaches_final_search() {
        let root = unique_temp_root();
        {
            let mut ws = LibraryWorkspace::open(&root).expect("seed workspace");
            ws.ingest_clip(
                &IngestClipInput {
                    title: "Deferred Rebuild Alpha".into(),
                    url: "https://rebuild.example.dev/alpha".into(),
                    format: ClipFormat::Html,
                    collection: None,
                    tags: None,
                    body: Some("unique_deferred_body_canary_token_2d".into()),
                    original_html: None,
                    excerpt: Some("alpha excerpt".into()),
                    size_bytes: None,
                    file_name: None,
                    asset_token: None,
                    link_only: None,
                    failure_reason: None,
                    duplicate_policy: DuplicatePolicy::CreateNew,
                },
                "2026-12-27T00:00:00Z",
            )
            .expect("seed ingest");
        }
        // Delete derived index.db (plus WAL/SHM if any) before opening via WorkspaceState::open_at
        for suffix in ["index.db", "index.db-wal", "index.db-shm"] {
            let _ = fs::remove_file(root.join(suffix));
        }

        let state = WorkspaceState::open_at(&root).expect("open deferred workspace");
        let app = tauri::test::mock_builder()
            .manage(state)
            .invoke_handler(tauri::generate_handler![
                query_items_page,
                get_index_rebuild_status,
                start_index_rebuild
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("build mock app");
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("build mock webview");

        // Wait for background worker to settle via managed state handle (no sleeps)
        let settled = {
            use tauri::Manager;
            app.state::<WorkspaceState>().rebuilder.wait_until_settled()
        };
        assert_eq!(settled.phase, IndexRebuildPhase::Ready);
        assert_eq!(settled.total_items, 1);
        assert_eq!(settled.meta_indexed, 1);
        assert_eq!(settled.body_indexed, 1);

        let status: IndexRebuildStatus = get_ipc_response(
            &webview,
            ipc_request(
                "get_index_rebuild_status",
                InvokeBody::Json(serde_json::json!({})),
            ),
        )
        .expect("get_index_rebuild_status IPC")
        .deserialize()
        .expect("deserialize rebuild status");
        assert_eq!(status.phase, IndexRebuildPhase::Ready);
        assert_eq!(status.body_indexed, 1);

        // Manual re-trigger via IPC also succeeds and bumps generation
        let restarted: IndexRebuildStatus = get_ipc_response(
            &webview,
            ipc_request(
                "start_index_rebuild",
                InvokeBody::Json(serde_json::json!({})),
            ),
        )
        .expect("start_index_rebuild IPC")
        .deserialize()
        .expect("deserialize restarted status");
        assert!(restarted.generation > status.generation);

        let settled2 = {
            use tauri::Manager;
            app.state::<WorkspaceState>().rebuilder.wait_until_settled()
        };
        assert_eq!(settled2.phase, IndexRebuildPhase::Ready);

        let search_query = ListQuery {
            nav: "all".into(),
            search: "unique_deferred_body_canary_token_2d".into(),
            sort: SortOption::SavedDesc,
            limit: Some(50),
            offset: Some(0),
            ..Default::default()
        };
        let page: ListPage = get_ipc_response(
            &webview,
            ipc_request(
                "query_items_page",
                InvokeBody::Json(serde_json::json!({ "query": search_query })),
            ),
        )
        .expect("search after rebuild")
        .deserialize()
        .expect("deserialize search page");
        assert_eq!(page.completeness, QueryCompleteness::Final);
        assert!(page.provisional_reason.is_none());
        assert_eq!(page.total_count, 1);
        assert_eq!(page.items[0].item.title, "Deferred Rebuild Alpha");

        drop(webview);
        drop(app);
        let _ = fs::remove_dir_all(&root);
    }
    #[test]
    fn list_system_fonts_returns_deduped_sorted_noiseless_families() {
        let families = collect_system_font_families();

        // Non-empty on the Ubuntu / macOS CI runners (both ship system fonts).
        assert!(
            !families.is_empty(),
            "system font scan must find at least one family on CI runners"
        );

        // Sorted case-insensitively, no duplicates, no empty or dot-prefixed noise.
        let lowered: Vec<String> = families.iter().map(|f| f.to_lowercase()).collect();
        let mut sorted = lowered.clone();
        sorted.sort();
        assert_eq!(
            lowered, sorted,
            "families must be sorted case-insensitively"
        );
        let mut dedup = lowered.clone();
        dedup.dedup();
        assert_eq!(lowered, dedup, "families must not contain duplicates");
        for name in &families {
            assert!(!name.is_empty(), "family names must not be empty");
            assert!(
                !name.starts_with('.'),
                "dot-prefixed system fonts are filtered: {name}"
            );
        }
    }

    // ——— Raindrop sync foundation IPC (REQ-SYNC-04, ADR-04) ———

    const RAINDROP_TEST_TOKEN: &str = "ipc-canary-token-5a4b3c2d1e0f";

    /// Loopback HTTP responder for connection-probe tests. Mirrors the core mock in
    /// miniature: the correct bearer gets a typed `/user` payload, everything else a
    /// 401 whose body deliberately echoes the credential — the echo must never survive
    /// into the structured error the IPC layer returns.
    fn start_raindrop_loopback() -> (u16, std::thread::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("local addr").port();
        let handle = std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { continue };
                std::thread::spawn(move || {
                    use std::io::{BufRead, BufReader, Read, Write};
                    let mut reader = BufReader::new(stream.try_clone().expect("clone"));
                    let mut writer = stream;
                    let mut request_line = String::new();
                    if reader.read_line(&mut request_line).is_err() {
                        return;
                    }
                    let mut content_length = 0usize;
                    let mut authorization = String::new();
                    loop {
                        let mut line = String::new();
                        if reader.read_line(&mut line).is_err() {
                            return;
                        }
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            break;
                        }
                        if let Some((key, value)) = trimmed.split_once(':') {
                            let key = key.trim().to_ascii_lowercase();
                            if key == "content-length" {
                                content_length = value.trim().parse().unwrap_or(0);
                            } else if key == "authorization" {
                                authorization = value.trim().to_string();
                            }
                        }
                    }
                    let mut discard = vec![0u8; content_length];
                    if content_length > 0 {
                        let _ = reader.read_exact(&mut discard);
                    }
                    let authed = authorization == format!("Bearer {RAINDROP_TEST_TOKEN}");
                    let (status, reason, body) = if authed {
                        (
                            200,
                            "OK",
                            r#"{"result":true,"user":{"_id":42,"email":"sync@example.com","fullName":"Sync Tester"}}"#.to_string(),
                        )
                    } else {
                        (
                            401,
                            "Unauthorized",
                            // hostile echo: reflects the presented credential back —
                            // scrubbing must strip it before the error crosses IPC
                            format!(
                                r#"{{"result":false,"errorMessage":"rejected credential {authorization}"}}"#
                            ),
                        )
                    };
                    let head = format!(
                        "HTTP/1.1 {status} {reason}\r\ncontent-length: {}\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = writer.write_all(head.as_bytes());
                    let _ = writer.write_all(body.as_bytes());
                    let _ = writer.flush();
                });
            }
        });
        (port, handle)
    }

    fn raindrop_state(root: &std::path::Path) -> WorkspaceState {
        let workspace = LibraryWorkspace::open(root).expect("open workspace");
        WorkspaceState::from_workspace_with_token_store(
            workspace,
            std::sync::Arc::new(InMemoryTokenStore::new()),
        )
    }

    /// Process-wide serialization for every test that overrides the client base URL —
    /// the override is a process-global environment variable and parallel test threads
    /// would otherwise cross-wire their loopback servers.
    fn base_url_env_lock() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// REQ-SYNC-04 / ADR-04: the token custody round-trip over IPC — set, observe
    /// configured state, clear — with the hard invariant that no response payload
    /// ever carries a single byte of token material.
    #[test]
    fn raindrop_token_custody_ipc_round_trip_never_leaks() {
        let root = unique_temp_root();
        let state = raindrop_state(&root);
        let app = tauri::test::mock_builder()
            .manage(state)
            .invoke_handler(tauri::generate_handler![
                get_raindrop_sync_status,
                set_raindrop_token,
                clear_raindrop_token,
                test_raindrop_connection
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("build mock app");
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("build mock webview");

        // initially unconfigured
        let status: RaindropSyncStatusWire = get_ipc_response(
            &webview,
            ipc_request(
                "get_raindrop_sync_status",
                InvokeBody::Json(serde_json::json!({})),
            ),
        )
        .expect("status response")
        .deserialize()
        .expect("status decode");
        assert!(!status.configured, "fresh store is unconfigured");
        assert_eq!(status.pending_outbox, 0);

        // empty/whitespace tokens are rejected before touching the store
        let rejected = get_ipc_response(
            &webview,
            ipc_request(
                "set_raindrop_token",
                InvokeBody::Json(serde_json::json!({ "token": "   ", "verify": false })),
            ),
        );
        assert!(rejected.is_err(), "whitespace-only token must be rejected");

        // a real token configures the store
        let outcome: SetRaindropTokenOutcomeWire = get_ipc_response(
            &webview,
            ipc_request(
                "set_raindrop_token",
                InvokeBody::Json(
                    serde_json::json!({ "token": RAINDROP_TEST_TOKEN, "verify": false }),
                ),
            ),
        )
        .expect("set response")
        .deserialize()
        .expect("set decode");
        assert!(outcome.configured);
        assert!(outcome.connection.is_none(), "verify=false skips the probe");

        let status: RaindropSyncStatusWire = get_ipc_response(
            &webview,
            ipc_request(
                "get_raindrop_sync_status",
                InvokeBody::Json(serde_json::json!({})),
            ),
        )
        .expect("status response")
        .deserialize()
        .expect("status decode");
        assert!(status.configured, "token now configured");
        let serialized = serde_json::to_string(&status).expect("serialize status");
        assert!(
            !serialized.contains(RAINDROP_TEST_TOKEN),
            "status payload must never carry token bytes: {serialized}"
        );

        // clearing returns to unconfigured — the store genuinely forgets
        let cleared: RaindropSyncStatusWire = get_ipc_response(
            &webview,
            ipc_request(
                "clear_raindrop_token",
                InvokeBody::Json(serde_json::json!({})),
            ),
        )
        .expect("clear response")
        .deserialize()
        .expect("clear decode");
        assert!(!cleared.configured, "cleared store is unconfigured");

        let probe: serde_json::Value = get_ipc_response(
            &webview,
            ipc_request(
                "test_raindrop_connection",
                InvokeBody::Json(serde_json::json!({})),
            ),
        )
        .expect("probe response")
        .deserialize()
        .expect("probe decode");
        assert_eq!(probe["ok"], false);
        assert_eq!(probe["errorKind"], "not_configured");

        drop(webview);
        drop(app);
        let _ = fs::remove_dir_all(&root);
    }

    /// The connectivity probe against a loopback mock Raindrop: success surfaces the
    /// display name, wrong credentials classify as `auth`, and hostile 401 bodies that
    /// echo the credential are scrubbed before crossing the IPC boundary.
    #[test]
    fn raindrop_connection_probe_over_loopback_scrubs_echoed_credentials() {
        // serialized against every other base-URL-overriding test in this binary
        let _env_guard = base_url_env_lock();
        let (port, _server) = start_raindrop_loopback();
        unsafe {
            std::env::set_var(
                "WEBCLIP_RAINDROP_BASE_URL",
                format!("http://127.0.0.1:{port}"),
            );
        }

        let root = unique_temp_root();
        let state = raindrop_state(&root);
        let app = tauri::test::mock_builder()
            .manage(state)
            .invoke_handler(tauri::generate_handler![
                set_raindrop_token,
                test_raindrop_connection
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("build mock app");
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("build mock webview");

        // negative: wrong credential — server 401s with a hostile echo of it
        let wrong_token = "wrong-token-must-never-appear-0000";
        let outcome: serde_json::Value = get_ipc_response(
            &webview,
            ipc_request(
                "set_raindrop_token",
                InvokeBody::Json(serde_json::json!({ "token": wrong_token, "verify": true })),
            ),
        )
        .expect("set response")
        .deserialize()
        .expect("set decode");
        assert_eq!(outcome["configured"], true, "storage succeeds even offline");
        let connection = &outcome["connection"];
        assert_eq!(connection["ok"], false);
        assert_eq!(connection["errorKind"], "auth", "401 classifies as auth");
        let rendered = serde_json::to_string(&outcome).expect("render outcome");
        assert!(
            !rendered.contains(wrong_token),
            "hostile echo scrubbed before IPC: {rendered}"
        );
        assert!(
            rendered.contains("[REDACTED]"),
            "the redaction marker proves the echo was neutralized, not absent: {rendered}"
        );

        // positive: correct token reaches the typed user payload
        let probe: serde_json::Value = get_ipc_response(
            &webview,
            ipc_request(
                "set_raindrop_token",
                InvokeBody::Json(
                    serde_json::json!({ "token": RAINDROP_TEST_TOKEN, "verify": true }),
                ),
            ),
        )
        .expect("set response")
        .deserialize()
        .expect("set decode");
        assert_eq!(probe["connection"]["ok"], true);
        assert_eq!(probe["connection"]["userDisplayName"], "Sync Tester");

        drop(webview);
        drop(app);
        let _ = fs::remove_dir_all(&root);
    }

    /// Serde-wire mirror of the status payload: field names must match the TS boundary
    /// exactly (camelCase across IPC), or the renderer contract breaks silently.
    /// Slice 5B §4.7: real IPC round-trips of the three sync commands against the
    /// stateful loopback double — push converges upstream, conflicts surface over the
    /// wire in camelCase, resolution reaches upstream truth, the single-flight guard
    /// rejects overlap, and no response ever carries token material.
    #[test]
    fn raindrop_sync_ipc_round_trip_with_stateful_loopback() {
        use tauri::Manager as _;
        let _env_guard = base_url_env_lock();
        let server = webclip_core::raindrop::testing::MockRaindropServer::start();
        unsafe {
            std::env::set_var("WEBCLIP_RAINDROP_BASE_URL", &server.base_url);
        }

        let root = unique_temp_root();
        let state = raindrop_state(&root);
        // seed the token into custody and create a syncable item + divergence fixture
        let token_material = "ipc-sync-canary-token-never-leaked-0123456789abcdef";
        state
            .token_store
            .set_token(
                &webclip_core::raindrop::token::SecretToken::new(token_material).expect("token"),
            )
            .expect("set token");
        let item_id = {
            let mut ws = state.workspace.lock().expect("workspace");
            ws.ingest_clip(
                &IngestClipInput {
                    title: "IPC同期テスト".into(),
                    url: "https://example.com/ipc-sync".into(),
                    format: ClipFormat::Html,
                    collection: None,
                    tags: None,
                    body: Some("本文".into()),
                    original_html: Some("<html><body>本文</body></html>".into()),
                    excerpt: None,
                    size_bytes: None,
                    file_name: None,
                    asset_token: None,
                    link_only: Some(false),
                    failure_reason: None,
                    duplicate_policy: DuplicatePolicy::Detect,
                },
                "2026-01-01T00:00:00Z",
            )
            .expect("ingest")
            .item
            .id
        };

        let workspace_arc = std::sync::Arc::clone(&state.workspace);
        let app = tauri::test::mock_builder()
            .manage(state)
            .invoke_handler(tauri::generate_handler![
                crate::commands::run_raindrop_sync,
                crate::commands::list_sync_conflicts,
                crate::commands::resolve_sync_conflict,
                crate::commands::get_raindrop_sync_status
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("build mock app");
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("build mock webview");

        // — run_raindrop_sync over real IPC: the item lands upstream —
        let outcome: serde_json::Value = get_ipc_response(
            &webview,
            ipc_request(
                "run_raindrop_sync",
                InvokeBody::Json(serde_json::json!({ "fullReconcile": false })),
            ),
        )
        .expect("sync ipc response")
        .deserialize()
        .expect("sync decode");
        assert_eq!(outcome["status"], "ok", "cycle converges: {outcome}");
        assert!(
            outcome["pushedEntries"].as_u64().unwrap_or(0) >= 1,
            "entries pushed"
        );
        assert!(
            outcome["statusSnapshot"]["configured"]
                .as_bool()
                .unwrap_or(false),
            "snapshot nested in camelCase"
        );
        let wire = serde_json::to_string(&outcome).expect("serialize");
        assert!(
            !wire.contains(token_material),
            "token never crosses the IPC boundary"
        );
        assert_eq!(server.raindrop_count(), 1, "exactly one bookmark upstream");

        // — single-flight guard: force the flag and observe the rejection —
        {
            let state_ref = app.state::<WorkspaceState>();
            state_ref
                .sync_running
                .store(true, std::sync::atomic::Ordering::SeqCst);
        }
        let rejected = get_ipc_response(
            &webview,
            ipc_request("run_raindrop_sync", InvokeBody::Json(serde_json::json!({}))),
        );
        assert!(rejected.is_err(), "concurrent execution rejected");
        let err_text = format!("{rejected:?}");
        assert!(
            err_text.contains("already_running"),
            "guard error classified: {err_text}"
        );
        {
            let state_ref = app.state::<WorkspaceState>();
            state_ref
                .sync_running
                .store(false, std::sync::atomic::Ordering::SeqCst);
        }

        // — divergence → conflict appears over list_sync_conflicts in camelCase —
        let rid = server.all_raindrop_ids()[0];
        server.mutate_bookmark(rid, |bm| bm.tags = vec!["リモートタグ".into()]);
        {
            let mut ws = workspace_arc.lock().expect("workspace");
            ws.add_tag_to_items(std::slice::from_ref(&item_id), "ローカルタグ")
                .expect("local divergence");
        }
        let outcome2: serde_json::Value = get_ipc_response(
            &webview,
            ipc_request("run_raindrop_sync", InvokeBody::Json(serde_json::json!({}))),
        )
        .expect("sync ipc")
        .deserialize()
        .expect("decode");
        assert_ne!(
            outcome2["status"], "error",
            "conflict quarantined not fatal"
        );
        let conflicts: serde_json::Value = get_ipc_response(
            &webview,
            ipc_request(
                "list_sync_conflicts",
                InvokeBody::Json(serde_json::json!({})),
            ),
        )
        .expect("conflicts ipc")
        .deserialize()
        .expect("conflicts decode");
        let arr = conflicts.as_array().expect("array");
        assert!(!arr.is_empty(), "conflict surfaces over IPC");
        let first = &arr[0];
        assert!(first.get("itemId").is_some(), "camelCase itemId key");
        assert!(
            first.get("raindropId").is_some(),
            "camelCase raindropId key"
        );
        assert!(first.get("fieldName").is_some(), "camelCase fieldName key");
        assert!(first.get("createdAt").is_some(), "camelCase createdAt key");
        let wire2 = serde_json::to_string(&conflicts).expect("serialize");
        assert!(
            !wire2.contains(token_material),
            "conflict payload token-free"
        );
        let conflict_id = first["id"].as_str().expect("id").to_string();

        // — resolve_sync_conflict over IPC: keep_local converges upstream —
        let status_after: serde_json::Value = get_ipc_response(
            &webview,
            ipc_request(
                "resolve_sync_conflict",
                InvokeBody::Json(
                    serde_json::json!({ "conflictId": conflict_id, "resolution": "keep_local" }),
                ),
            ),
        )
        .expect("resolve ipc")
        .deserialize()
        .expect("resolve decode");
        assert!(
            status_after.get("configured").is_some(),
            "status snapshot returned"
        );
        let wire3 = serde_json::to_string(&status_after).expect("serialize");
        assert!(
            !wire3.contains(token_material),
            "resolution response token-free"
        );
        let conflicts_after: serde_json::Value = get_ipc_response(
            &webview,
            ipc_request(
                "list_sync_conflicts",
                InvokeBody::Json(serde_json::json!({})),
            ),
        )
        .expect("conflicts ipc")
        .deserialize()
        .expect("decode");
        assert!(
            conflicts_after.as_array().expect("array").is_empty(),
            "conflict dissolved through IPC resolution"
        );

        // malformed input rejection — empty ids never reach the core
        let bad = get_ipc_response(
            &webview,
            ipc_request(
                "resolve_sync_conflict",
                InvokeBody::Json(serde_json::json!({ "conflictId": "  ", "resolution": "" })),
            ),
        );
        assert!(bad.is_err(), "empty identifiers rejected at the boundary");

        // canary scan — token appears nowhere in the workspace tree
        let mut hits = 0;
        fn scan(dir: &std::path::Path, needle: &str, hits: &mut u32) {
            for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    scan(&path, needle, hits);
                } else if let Ok(bytes) = std::fs::read(&path)
                    && bytes.windows(needle.len()).any(|w| w == needle.as_bytes())
                {
                    *hits += 1;
                }
            }
        }
        scan(&root, token_material, &mut hits);
        assert_eq!(hits, 0, "token persisted nowhere in the workspace");
    }

    #[derive(serde::Serialize, serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct RaindropSyncStatusWire {
        configured: bool,
        pending_outbox: u64,
        #[allow(dead_code)]
        unresolved_conflicts: u64,
    }

    #[derive(serde::Serialize, serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct SetRaindropTokenOutcomeWire {
        configured: bool,
        connection: Option<serde_json::Value>,
    }
}
