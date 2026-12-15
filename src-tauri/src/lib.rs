mod commands;

use commands::WorkspaceState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let state = WorkspaceState::open_default()
        .expect("failed to initialize Webclip Viewer local workspace");

    tauri::Builder::default()
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            commands::ping,
            commands::list_collections,
            commands::list_known_tags,
            commands::get_nav_counts,
            commands::query_items,
            commands::get_item,
            commands::get_markers,
            commands::get_note,
            commands::get_bundle_children,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Webclip Viewer Tauri application");
}
