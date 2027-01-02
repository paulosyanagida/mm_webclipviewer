mod commands;
mod keychain_store;

use commands::WorkspaceState;
use tauri::Manager;
use tauri::http::{Response, StatusCode, header};

/// Strict CSP header enforced on every `webclip-clip://` response (07-security-and-benchmarks.md §1.1).
const CLIP_PROTOCOL_CSP: &str = "default-src 'none'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; media-src 'self' blob:; script-src 'none'; object-src 'none'; connect-src 'none'; frame-ancestors 'self' tauri://localhost http://localhost:1420";

fn build_error_response(status: StatusCode, msg: &'static str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::CONTENT_SECURITY_POLICY, CLIP_PROTOCOL_CSP)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::REFERRER_POLICY, "no-referrer")
        .body(msg.as_bytes().to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let state = WorkspaceState::open_default()
        .expect("failed to initialize Webclip Viewer local workspace");

    tauri::Builder::default()
        .manage(state)
        .register_uri_scheme_protocol("webclip-clip", |ctx, request| {
            let path = request.uri().path().trim_start_matches('/');
            let Some((item_id, rel_path)) = path.split_once('/') else {
                return build_error_response(StatusCode::BAD_REQUEST, "invalid clip asset URI");
            };
            let app = ctx.app_handle();
            let state = app.state::<WorkspaceState>();
            let Ok(ws) = state.workspace.lock() else {
                return build_error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "workspace lock poisoned",
                );
            };

            match ws.read_clip_asset(item_id, rel_path) {
                Ok(Some((bytes, content_type))) => Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, content_type)
                    .header(header::CONTENT_SECURITY_POLICY, CLIP_PROTOCOL_CSP)
                    .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
                    .header(header::REFERRER_POLICY, "no-referrer")
                    .body(bytes)
                    .unwrap_or_else(|_| {
                        build_error_response(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "response build failed",
                        )
                    }),
                Ok(None) => build_error_response(StatusCode::NOT_FOUND, "clip asset not found"),
                Err(_) => build_error_response(StatusCode::FORBIDDEN, "forbidden clip asset path"),
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::ping,
            commands::get_raindrop_sync_status,
            commands::set_raindrop_token,
            commands::clear_raindrop_token,
            commands::test_raindrop_connection,
            commands::run_raindrop_sync,
            commands::list_sync_conflicts,
            commands::resolve_sync_conflict,
            commands::list_collections,
            commands::list_known_tags,
            commands::get_nav_counts,
            commands::query_items_page,
            commands::query_item_ids,
            commands::stream_item_ids,
            commands::find_item_positions_in_query,
            commands::get_items_by_ids,
            commands::search_link_candidates,
            commands::get_item,
            commands::get_original_html,
            commands::read_clip_binary,
            commands::get_markers,
            commands::get_note,
            commands::get_bundle_children,
            commands::reorder_bundle_children,
            commands::create_bundle,
            commands::toggle_fav,
            commands::toggle_read,
            commands::set_items_read,
            commands::add_tag_to_items,
            commands::remove_tag_from_items,
            commands::move_items_to_collection,
            commands::trash_items,
            commands::restore_items,
            commands::purge_items,
            commands::save_note,
            commands::upsert_marker,
            commands::delete_marker,
            commands::replace_markers,
            commands::export_patch,
            commands::apply_patch,
            commands::create_collection,
            commands::get_item_links,
            commands::add_item_link,
            commands::remove_item_link,
            commands::update_item_url,
            commands::begin_ingest_asset,
            commands::append_ingest_asset_chunk,
            commands::discard_ingest_asset,
            commands::check_clip_duplicate,
            commands::ingest_clip,
            commands::check_external_note_change,
            commands::resolve_note_conflict,
            commands::get_app_settings,
            commands::list_system_fonts,
            commands::save_app_settings,
            commands::export_backup,
            commands::clear_cache,
            commands::get_index_rebuild_status,
            commands::start_index_rebuild,
            commands::open_in_external_editor,
            commands::reveal_in_file_manager,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Webclip Viewer Tauri application");
}
