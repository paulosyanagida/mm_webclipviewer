//! Slice 3.2C cross-runtime interop driver — a test-only CLI over `LibraryWorkspace`
//! used by the Node/Vitest round-trip suite (`tests/cross-runtime-interop.test.ts`).
//! Never linked into the Tauri app; it exists so real-file interop verification can
//! exercise the exact production open/mutation paths from JavaScript-driven tests.
//!
//! Usage:
//!   interop_driver dump <workspace-dir>    — print a full JSON projection to stdout
//!   interop_driver mutate <workspace-dir>  — run the fixed Rust-side mutation script
//!
//! All work happens inside the given directory only.

use std::collections::BTreeMap;
use std::fs;
use std::process::ExitCode;

use webclip_core::model::{
    ClipFormat, DuplicatePolicy, IngestClipInput, ListQuery, Marker, MarkerColor, SortOption,
};
use webclip_core::workspace::LibraryWorkspace;

const T: &str = "2026-12-15T12:00:00.000Z";
const REF_DATE: &str = "2026-12-15";

fn sha256_hex(bytes: &[u8]) -> String {
    // Minimal FIPS 180-4 for file-byte verification (no external deps in this example).
    webclip_core::catalog::sha256_hex(bytes)
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 3 {
        eprintln!("usage: interop_driver <dump|mutate> <workspace-dir>");
        return ExitCode::from(2);
    }
    let dir = std::path::Path::new(&args[2]);
    let result = match args[1].as_str() {
        "dump" => dump(dir),
        "mutate" => mutate(dir),
        other => Err(format!("unknown mode {other}")),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("interop driver failed: {err}");
            ExitCode::FAILURE
        }
    }
}

fn dump(dir: &std::path::Path) -> Result<(), String> {
    let ws = LibraryWorkspace::open(dir).map_err(|e| format!("open: {e}"))?;

    let entries = ws
        .query_items(
            &ListQuery {
                nav: "all".into(),
                search: String::new(),
                sort: SortOption::SavedDesc,
                limit: Some(1000),
                offset: Some(0),
                ..Default::default()
            },
            REF_DATE,
        )
        .map_err(|e| format!("query all: {e}"))?;
    let trashed = ws
        .query_items(
            &ListQuery {
                nav: "trash".into(),
                search: String::new(),
                sort: SortOption::SavedDesc,
                limit: Some(1000),
                offset: Some(0),
                ..Default::default()
            },
            REF_DATE,
        )
        .map_err(|e| format!("query trash: {e}"))?;

    let mut items = Vec::new();
    for entry in entries.iter().chain(trashed.iter()) {
        let item = &entry.item;
        let markers = ws
            .get_markers(&item.id)
            .map_err(|e| format!("markers {}: {e}", item.id))?;
        let note = ws
            .get_note(&item.id)
            .map_err(|e| format!("note {}: {e}", item.id))?;
        let links = ws
            .get_item_links(&item.id)
            .map_err(|e| format!("links {}: {e}", item.id))?;
        let children = ws.get_bundle_children(&item.id).unwrap_or_default();

        // Original payload byte verification: hash every file inside the item directory.
        let mut file_hashes = BTreeMap::new();
        if !item.path.is_empty() {
            let item_dir = dir.join(&item.path);
            if item_dir.is_dir() {
                collect_hashes(&item_dir, &item_dir, &mut file_hashes);
            }
        }

        items.push(serde_json::json!({
            "id": item.id,
            "title": item.title,
            "url": item.url,
            "host": item.host,
            "format": format!("{:?}", item.format).to_lowercase(),
            "collection": item.collection,
            "tags": item.tags,
            "unread": item.unread,
            "fav": item.fav,
            "path": item.path,
            "fileStem": item.file_stem,
            "sizeBytes": item.size,
            "trashed": item.trashed_at.is_some(),
            "hasNote": entry.has_note,
            "quoteCount": entry.quote_count,
            "note": note,
            "markers": markers.iter().map(|m| serde_json::json!({
                "id": m.id,
                "color": m.color.as_str(),
                "order": m.order,
                "quote": m.quote,
                "note": m.note,
            })).collect::<Vec<_>>(),
            "linksOut": links.outgoing.iter().map(|l| l.id.clone()).collect::<Vec<_>>(),
            "linksIn": links.backlinks.iter().map(|l| l.id.clone()).collect::<Vec<_>>(),
            "bundleChildren": children.iter().map(|c| serde_json::json!({
                "id": c.id,
                "title": c.title,
                "url": c.url,
            })).collect::<Vec<_>>(),
            "fileHashes": file_hashes,
        }));
    }
    items.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));

    // Fixed-query battery: proves externally written content is searchable.
    let battery_queries = ["往復カナリア", "クロスランタイム", "復路カナリア"];
    let mut search_hits = BTreeMap::new();
    for q in battery_queries {
        let ids: Vec<String> = ws
            .query_items(
                &ListQuery {
                    nav: "all".into(),
                    search: q.into(),
                    sort: SortOption::SavedDesc,
                    limit: Some(200),
                    offset: Some(0),
                    ..Default::default()
                },
                REF_DATE,
            )
            .map_err(|e| format!("search {q}: {e}"))?
            .iter()
            .map(|e| e.item.id.clone())
            .collect();
        search_hits.insert(q.to_string(), ids);
    }

    fn flatten_collections(
        nodes: &[webclip_core::model::CollectionNode],
        out: &mut Vec<serde_json::Value>,
    ) {
        for node in nodes {
            out.push(serde_json::json!({
                "id": node.id,
                "name": node.name,
                "isSystem": node.is_system,
            }));
            flatten_collections(&node.children, out);
        }
    }
    let tree = ws
        .list_collections()
        .map_err(|e| format!("collections: {e}"))?;
    let mut collections = Vec::new();
    flatten_collections(&tree, &mut collections);

    let out = serde_json::json!({
        "items": items,
        "collections": collections,
        "searchHits": search_hits,
    });
    println!(
        "{}",
        serde_json::to_string(&out).map_err(|e| format!("serialize: {e}"))?
    );
    Ok(())
}

fn collect_hashes(
    base: &std::path::Path,
    dir: &std::path::Path,
    out: &mut BTreeMap<String, String>,
) {
    if let Ok(read) = fs::read_dir(dir) {
        for entry in read.flatten() {
            let path = entry.path();
            if path.is_dir() {
                collect_hashes(base, &path, out);
            } else if let Ok(bytes) = fs::read(&path) {
                let rel = path
                    .strip_prefix(base)
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_else(|_| path.to_string_lossy().to_string());
                out.insert(rel, sha256_hex(&bytes));
            }
        }
    }
}

/// Fixed Rust-side mutation script for the return leg (Rust → TS). Operates on whatever
/// the TS-driven forward leg already created: discovers items by their titles.
fn mutate(dir: &std::path::Path) -> Result<(), String> {
    let mut ws = LibraryWorkspace::open(dir).map_err(|e| format!("open: {e}"))?;

    let all = ws
        .query_items(
            &ListQuery {
                nav: "all".into(),
                search: String::new(),
                sort: SortOption::SavedDesc,
                limit: Some(1000),
                offset: Some(0),
                ..Default::default()
            },
            REF_DATE,
        )
        .map_err(|e| format!("query: {e}"))?;
    let by_title = |title: &str| -> Option<String> {
        all.iter()
            .find(|e| e.item.title == title)
            .map(|e| e.item.id.clone())
    };

    // 1. New ingest — an HTML clip whose body carries the return-leg canary.
    let mut inp = IngestClipInput {
        title: "復路追加記事".into(),
        url: "https://example.test/return-leg-added".into(),
        format: ClipFormat::Html,
        collection: None,
        tags: Some(vec!["復路タグ".into()]),
        body: Some("復路カナリアを含む Rust 側追加本文。".into()),
        original_html: Some("<html><body>復路 HTML 原本</body></html>".into()),
        excerpt: None,
        size_bytes: None,
        file_name: None,
        asset_token: None,
        link_only: Some(false),
        failure_reason: None,
        duplicate_policy: DuplicatePolicy::CreateNew,
    };
    inp.excerpt = Some("復路追加の抜粋".into());
    let added = ws
        .ingest_clip(&inp, T)
        .map_err(|e| format!("ingest: {e}"))?
        .item
        .id;

    // 2. Tag + collection move + fav on the forward-leg HTML item.
    let html_id = by_title("往復HTML記事").ok_or("forward html item missing")?;
    ws.add_tag_to_items(std::slice::from_ref(&html_id), "rust-added-tag")
        .map_err(|e| format!("tag: {e}"))?;
    let col = ws
        .create_collection("Rust作成コレクション", None, T)
        .map_err(|e| format!("collection: {e}"))?;
    ws.move_items_to_collection(std::slice::from_ref(&html_id), &col.id)
        .map_err(|e| format!("move: {e}"))?;
    ws.toggle_fav(&html_id).map_err(|e| format!("fav: {e}"))?;

    // 3. Marker with inline memo on the HTML item.
    ws.upsert_marker(&Marker {
        id: "m-rust-return-1".into(),
        item_id: html_id.clone(),
        child_id: None,
        order: 50.0,
        color: MarkerColor::Teal,
        quote: "復路マーカー引用".into(),
        note: Some("復路の引用内メモ".into()),
        anchor: String::new(),
        created: T.into(),
        manual: None,
    })
    .map_err(|e| format!("marker: {e}"))?;

    // 4. Note edit on the image item.
    if let Some(png_id) = by_title("往復PNG画像") {
        ws.save_note(&png_id, "復路で書き換えた画像メモ。")
            .map_err(|e| format!("note: {e}"))?;
    }

    // 5. Link the new item to the HTML item.
    ws.add_item_link(&added, &html_id, T)
        .map_err(|e| format!("link: {e}"))?;

    // 6. Reverse the first multi-child bundle's child order.
    for entry in &all {
        let children = ws.get_bundle_children(&entry.item.id).unwrap_or_default();
        if children.len() >= 2 {
            let reversed: Vec<String> = children.iter().rev().map(|c| c.id.clone()).collect();
            ws.reorder_bundle_children(&entry.item.id, &reversed)
                .map_err(|e| format!("reorder: {e}"))?;
            break;
        }
    }

    println!("mutate-complete");
    Ok(())
}
