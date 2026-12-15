use std::path::PathBuf;
use std::sync::Mutex;

use tauri::State;
use webclip_core::model::{
    BundleChild, ClipItem, CollectionNode, ListEntry, ListQuery, Marker, NavCounts,
};
use webclip_core::patch::{PatchApplyReport, WebclipPatch};
use webclip_core::workspace::LibraryWorkspace;

/// Managed Tauri state wrapping `LibraryWorkspace` (pure Rust domain core).
/// Zero business logic lives here — every command delegates directly to `webclip_core`.
pub struct WorkspaceState {
    pub workspace: Mutex<LibraryWorkspace>,
}

impl WorkspaceState {
    pub fn open_default() -> Result<Self, String> {
        let root = resolve_workspace_root();
        let ws = LibraryWorkspace::open(&root).map_err(|e| e.to_string())?;
        Ok(Self {
            workspace: Mutex::new(ws),
        })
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
pub fn query_items(
    state: State<'_, WorkspaceState>,
    query: ListQuery,
) -> Result<Vec<ListEntry>, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.query_items(&query, &today_iso_date())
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
pub fn apply_patch(
    state: State<'_, WorkspaceState>,
    patch: WebclipPatch,
) -> Result<PatchApplyReport, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.apply_patch(&patch, &now_iso_timestamp())
        .map_err(|e| e.to_string())
}
