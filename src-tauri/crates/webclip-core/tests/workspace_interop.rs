//! Slice 3.2C: cross-runtime workspace interop integration tests (REQ-DUAL-03c/ADR-16).
//!
//! The `workspace-state.json` (schema v1) mirror is the shared mutable-state contract
//! between Desktop (`LibraryWorkspace`) and the Single-HTML Workspace mode
//! (`FsWorkspaceBackend`). These tests prove, on real files in isolated tempdirs:
//!
//! - Rust mutations write the mirror through (schema v1 exact wire shape), and the
//!   fingerprint in `state.db` makes warm opens skip all mirror work (O(1) protection).
//! - Externally applied Workspace-mode edits (catalog additions/purges/bundles, mirror
//!   state, companion Markdown) are imported on `LibraryWorkspace::open` losslessly.
//! - Companion-only edits are detected through the mirror `updated_at` fingerprint.
//! - Corrupt/symlinked mirrors fail soft; pre-3.2C folders without a mirror regenerate
//!   it from `state.db` without losing anything.
//!
//! The real `~/Webclip` is never touched.

use std::fs;
use std::path::Path;

use tempfile::tempdir;
use webclip_core::companion::{format_note_for_disk, serialize_quotation_markdown};
use webclip_core::model::{
    ClipFormat, DuplicatePolicy, IngestClipInput, ListQuery, Marker, MarkerColor, SortOption,
};
use webclip_core::workspace::LibraryWorkspace;

const T1: &str = "2026-12-15T08:00:00.000Z";
const T2: &str = "2026-12-15T08:05:00.000Z";
const T3: &str = "2026-12-15T08:10:00.000Z";
const REF_DATE: &str = "2026-12-15";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

fn input(url: &str, title: &str, format: ClipFormat) -> IngestClipInput {
    IngestClipInput {
        title: title.into(),
        url: url.into(),
        format,
        collection: None,
        tags: None,
        body: None,
        original_html: None,
        excerpt: None,
        size_bytes: None,
        file_name: None,
        asset_token: None,
        link_only: Some(false),
        failure_reason: None,
        duplicate_policy: DuplicatePolicy::CreateNew,
    }
}

fn ingest_html(ws: &mut LibraryWorkspace, url: &str, title: &str, body: &str, now: &str) -> String {
    let mut inp = input(url, title, ClipFormat::Html);
    inp.body = Some(body.into());
    ws.ingest_clip(&inp, now).expect("ingest html").item.id
}

fn query_ids(ws: &LibraryWorkspace, nav: &str, search: &str) -> Vec<String> {
    ws.query_items(
        &ListQuery {
            nav: nav.into(),
            search: search.into(),
            sort: SortOption::SavedDesc,
            limit: Some(200),
            offset: Some(0),
            ..Default::default()
        },
        REF_DATE,
    )
    .expect("query")
    .iter()
    .map(|entry| entry.item.id.clone())
    .collect()
}

fn read_mirror(root: &Path) -> serde_json::Value {
    let text = fs::read_to_string(root.join("workspace-state.json")).expect("mirror exists");
    serde_json::from_str(&text).expect("mirror parses")
}

fn write_mirror(root: &Path, value: &serde_json::Value) {
    let text = serde_json::to_string_pretty(value).expect("serialize") + "\n";
    fs::write(root.join("workspace-state.json"), text).expect("write mirror");
}

fn marker(
    item_id: &str,
    id: &str,
    color: MarkerColor,
    order: f64,
    quote: &str,
    note: Option<&str>,
) -> Marker {
    Marker {
        id: id.into(),
        item_id: item_id.into(),
        child_id: None,
        order,
        color,
        quote: quote.into(),
        note: note.map(str::to_string),
        anchor: String::new(),
        created: T1.into(),
        manual: None,
    }
}

// ---------------------------------------------------------------------------
// 1. mutation write-through — schema v1 exact wire shape
// ---------------------------------------------------------------------------

#[test]
fn rust_mutations_write_through_schema_v1_mirror() {
    let dir = tempdir().expect("tempdir");
    let (alpha_id, beta_id, col_id);
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        alpha_id = ingest_html(
            &mut ws,
            "https://example.test/alpha",
            "アルファ記事",
            "アルファ本文のテキスト。",
            T1,
        );
        beta_id = ingest_html(
            &mut ws,
            "https://example.test/beta",
            "ベータ記事",
            "ベータ本文のテキスト。",
            T2,
        );
        let col = ws.create_collection("調査", None, T3).expect("collection");
        col_id = col.id.clone();
        ws.move_items_to_collection(std::slice::from_ref(&alpha_id), &col_id)
            .expect("move");
        ws.add_tag_to_items(std::slice::from_ref(&alpha_id), "interop")
            .expect("tag");
        ws.toggle_fav(&alpha_id).expect("fav");
        ws.toggle_read(&beta_id).expect("read");
        ws.add_item_link(&alpha_id, &beta_id, T3).expect("link");
        ws.trash_items(std::slice::from_ref(&beta_id), T3, "test")
            .expect("trash");
        // Drop flushes the throttled final mirror.
    }

    let raw = fs::read_to_string(dir.path().join("workspace-state.json")).expect("mirror file");
    assert!(
        raw.ends_with("}\n"),
        "mirror is pretty-printed JSON plus trailing newline"
    );
    assert!(
        raw.contains("\n  \""),
        "mirror uses 2-space pretty printing like the TS writer"
    );

    // Key ORDER must be asserted on the raw text — `serde_json::Value` objects are
    // BTreeMap-backed and always re-sort keys alphabetically.
    let pos = |needle: &str| {
        raw.find(needle)
            .unwrap_or_else(|| panic!("{needle} present"))
    };
    let ordered: Vec<usize> = [
        "\"schema\"",
        "\"updated_at\"",
        "\"collections\"",
        "\"items\"",
        "\"item_links\"",
    ]
    .iter()
    .map(|k| pos(k))
    .collect();
    assert!(
        ordered.windows(2).all(|w| w[0] < w[1]),
        "top-level key order matches the TS writer exactly: {ordered:?}"
    );

    let v: serde_json::Value = serde_json::from_str(&raw).expect("parse");
    assert_eq!(v["schema"], 1);
    assert!(v["updated_at"].is_string());

    let collections = v["collections"].as_array().expect("collections array");
    let col_row = collections
        .iter()
        .find(|row| row["id"] == col_id)
        .expect("collection row");
    assert_eq!(col_row["name"], "調査");
    assert!(
        col_row.get("raindrop_id").is_none(),
        "raindrop_id never leaks into the mirror"
    );
    assert!(
        collections.iter().any(|row| row["id"] == "unsorted"),
        "system unsorted row present"
    );

    let items = v["items"].as_object().expect("items map");
    let alpha = items.get(&alpha_id).expect("alpha row");
    assert_eq!(alpha["collection_id"], col_id);
    assert_eq!(alpha["tags"], serde_json::json!(["interop"]));
    assert_eq!(alpha["fav"], true);
    assert_eq!(
        alpha["trashed_at"],
        serde_json::Value::Null,
        "explicit null when not trashed"
    );
    let beta = items.get(&beta_id).expect("beta row");
    assert_eq!(beta["unread"], false);
    assert_eq!(beta["trashed_at"], T3);

    let links = v["item_links"].as_array().expect("links array");
    assert_eq!(links.len(), 1);
    assert_eq!(links[0]["source_id"], alpha_id);
    assert_eq!(links[0]["target_id"], beta_id);
    assert_eq!(links[0]["created_at"], T3);
}

// ---------------------------------------------------------------------------
// 2. warm-open O(1): unchanged fingerprints skip ALL mirror/companion work
// ---------------------------------------------------------------------------

#[test]
fn warm_open_with_matching_fingerprints_skips_companion_sync() {
    let dir = tempdir().expect("tempdir");
    let id;
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        id = ingest_html(
            &mut ws,
            "https://example.test/warm",
            "ウォーム記事",
            "ウォーム本文。",
            T1,
        );
        ws.upsert_marker(&marker(
            &id,
            "m-warm-1",
            MarkerColor::Yellow,
            1.0,
            "ウォーム引用文",
            None,
        ))
        .expect("marker");
    }

    // Negative probe: rewrite the companion on disk WITHOUT touching the mirror —
    // a rogue non-conforming edit. Fingerprints still match, so the open must not
    // resync (the 30k warm-path protection: companions are only scanned when the
    // shared files prove something changed).
    let item = {
        let ws = LibraryWorkspace::open(dir.path()).expect("reopen");
        ws.get_item(&id).expect("get").expect("exists")
    };
    drop(item);
    let stem_path = {
        let ws = LibraryWorkspace::open(dir.path()).expect("reopen2");
        let item = ws.get_item(&id).expect("get").expect("exists");
        let stem = item.file_stem.clone().unwrap_or_else(|| id.clone());
        dir.path().join(format!("{}{stem}_quotation.md", item.path))
    };
    assert!(stem_path.exists(), "quotation file exists on disk");
    let disk_before = fs::read_to_string(&stem_path).expect("read quote");
    assert!(disk_before.contains("ウォーム引用文"));

    // Externally overwrite with an EMPTY quotation file — no mirror touch.
    fs::write(&stem_path, "# ウォーム記事_quotation\n").expect("external overwrite");

    {
        let ws = LibraryWorkspace::open(dir.path()).expect("warm reopen");
        let markers = ws.get_markers(&id).expect("markers");
        assert_eq!(
            markers.len(),
            1,
            "warm open with unchanged shared-file fingerprints must skip the companion scan \
             (O(1) protection — conforming writers always bump the mirror updated_at)"
        );
    }
}

// ---------------------------------------------------------------------------
// 3. companion-only edits: mirror updated_at bump drives the resync
// ---------------------------------------------------------------------------

#[test]
fn companion_only_change_syncs_when_mirror_touched() {
    let dir = tempdir().expect("tempdir");
    let id;
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        id = ingest_html(
            &mut ws,
            "https://example.test/companion",
            "コンパニオン記事",
            "コンパニオン本文。",
            T1,
        );
    }

    let (path_rel, stem) = {
        let ws = LibraryWorkspace::open(dir.path()).expect("reopen");
        let item = ws.get_item(&id).expect("get").expect("exists");
        (
            item.path.clone(),
            item.file_stem.clone().unwrap_or_else(|| id.clone()),
        )
    };

    // Simulate Workspace mode: edit note + quotation companions, then bump the mirror
    // `updated_at` exactly like the Slice 3.2C TS touch does.
    let note_disk = format_note_for_disk("コンパニオン記事", "外部で書かれたメモ本文。");
    fs::write(
        dir.path().join(format!("{path_rel}{stem}_note.md")),
        &note_disk,
    )
    .expect("write note");

    let external_markers = vec![
        marker(
            &id,
            "m-ext-1",
            MarkerColor::Pink,
            1.0,
            "外部引用ピンク",
            Some("引用内メモ"),
        ),
        marker(
            &id,
            "m-ext-2",
            MarkerColor::Blue,
            2.0,
            "外部引用ブルー",
            None,
        ),
    ];
    let quote_disk = serialize_quotation_markdown("コンパニオン記事", &external_markers);
    fs::write(
        dir.path().join(format!("{path_rel}{stem}_quotation.md")),
        &quote_disk,
    )
    .expect("write quote");

    let mut mirror = read_mirror(dir.path());
    mirror["updated_at"] = serde_json::Value::String("2026-12-15T09:00:00.000Z".into());
    write_mirror(dir.path(), &mirror);

    {
        let ws = LibraryWorkspace::open(dir.path()).expect("sync open");
        let markers = ws.get_markers(&id).expect("markers");
        assert_eq!(markers.len(), 2, "disk quotation markers adopted");
        assert!(markers.iter().any(|m| m.quote == "外部引用ピンク"
            && m.color == MarkerColor::Pink
            && m.note.as_deref() == Some("引用内メモ")));
        assert!(
            markers
                .iter()
                .any(|m| m.quote == "外部引用ブルー" && m.color == MarkerColor::Blue)
        );

        let entry = ws
            .query_items(
                &ListQuery {
                    nav: "all".into(),
                    search: String::new(),
                    sort: SortOption::SavedDesc,
                    limit: Some(50),
                    offset: Some(0),
                    ..Default::default()
                },
                REF_DATE,
            )
            .expect("query")
            .into_iter()
            .find(|e| e.item.id == id)
            .expect("entry");
        assert!(
            entry.has_note,
            "has_note reflects the externally written note"
        );
        assert!(
            entry.quote_count >= 2,
            "quote_count reflects adopted markers"
        );

        // FTS: the externally written note must be searchable immediately.
        assert!(
            query_ids(&ws, "all", "外部で書かれたメモ本文").contains(&id),
            "externally written note hits FTS search"
        );
    }
}

// ---------------------------------------------------------------------------
// 4. corrupt mirror fails soft — user bytes never overwritten
// ---------------------------------------------------------------------------

#[test]
fn corrupt_mirror_fails_soft_and_preserves_bytes() {
    let dir = tempdir().expect("tempdir");
    let id;
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        id = ingest_html(
            &mut ws,
            "https://example.test/corrupt",
            "破損記事",
            "破損本文。",
            T1,
        );
        ws.add_tag_to_items(std::slice::from_ref(&id), "kept")
            .expect("tag");
    }

    let garbage = "{ this is not valid json !!!".to_string();
    fs::write(dir.path().join("workspace-state.json"), &garbage).expect("corrupt");

    {
        let ws = LibraryWorkspace::open(dir.path()).expect("open must not crash on corrupt mirror");
        let item = ws.get_item(&id).expect("get").expect("exists");
        assert!(
            item.tags.contains(&"kept".to_string()),
            "state.db state intact"
        );
    }

    let after = fs::read_to_string(dir.path().join("workspace-state.json")).expect("still there");
    assert_eq!(
        after, garbage,
        "corrupt user bytes are never silently overwritten"
    );
}

// ---------------------------------------------------------------------------
// 5. symlinked mirror is never followed
// ---------------------------------------------------------------------------

#[cfg(unix)]
#[test]
fn symlinked_mirror_is_never_followed_or_written() {
    let dir = tempdir().expect("tempdir");
    let outside = tempdir().expect("outside");
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        ingest_html(
            &mut ws,
            "https://example.test/sym",
            "シム記事",
            "シム本文。",
            T1,
        );
    }
    let secret = outside.path().join("secret-state.json");
    fs::write(
        &secret,
        "{\"schema\":1,\"updated_at\":\"x\",\"collections\":[],\"items\":{},\"item_links\":[]}\n",
    )
    .expect("secret");
    let mirror_path = dir.path().join("workspace-state.json");
    fs::remove_file(&mirror_path).expect("remove real mirror");
    std::os::unix::fs::symlink(&secret, &mirror_path).expect("symlink");

    {
        let ws = LibraryWorkspace::open(dir.path()).expect("open must tolerate symlinked mirror");
        // Force a mutation write-through attempt — it must not write through the symlink.
        let mut ws = ws;
        let items = ws
            .query_items(
                &ListQuery {
                    nav: "all".into(),
                    search: String::new(),
                    sort: SortOption::SavedDesc,
                    limit: Some(50),
                    offset: Some(0),
                    ..Default::default()
                },
                REF_DATE,
            )
            .expect("query");
        let id = items[0].item.id.clone();
        let _ = ws.toggle_fav(&id);
    }

    let after = fs::read_to_string(&secret).expect("secret readable");
    assert!(
        after.contains("\"updated_at\":\"x\""),
        "workspace-external file behind the symlink is never overwritten"
    );
}

// ---------------------------------------------------------------------------
// 6. legacy folder without a mirror: state.db preserved + mirror generated
// ---------------------------------------------------------------------------

#[test]
fn legacy_folder_without_mirror_exports_state_without_loss() {
    let dir = tempdir().expect("tempdir");
    let (id, col_id);
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        id = ingest_html(
            &mut ws,
            "https://example.test/legacy",
            "レガシー記事",
            "レガシー本文。",
            T1,
        );
        let col = ws
            .create_collection("既存コレクション", None, T2)
            .expect("collection");
        col_id = col.id.clone();
        ws.move_items_to_collection(std::slice::from_ref(&id), &col_id)
            .expect("move");
        ws.add_tag_to_items(std::slice::from_ref(&id), "legacy-tag")
            .expect("tag");
        ws.toggle_fav(&id).expect("fav");
    }

    // Simulate a pre-3.2C Desktop folder: no mirror file at all.
    fs::remove_file(dir.path().join("workspace-state.json")).expect("remove mirror");
    assert!(!dir.path().join("workspace-state.json").exists());

    {
        let ws = LibraryWorkspace::open(dir.path()).expect("legacy open");
        let item = ws.get_item(&id).expect("get").expect("exists");
        assert!(
            item.tags.contains(&"legacy-tag".to_string()),
            "tags survive"
        );
        assert!(item.fav, "fav survives");
        let collections = ws.list_collections().expect("collections");
        assert!(
            collections.iter().any(|c| c.name == "既存コレクション"),
            "collection survives — state.db is never wiped when the mirror is absent"
        );
    }

    assert!(
        dir.path().join("workspace-state.json").exists(),
        "mirror is auto-generated from state.db on first open"
    );
    let v = read_mirror(dir.path());
    let items = v["items"].as_object().expect("items");
    let row = items.get(&id).expect("row");
    assert_eq!(row["collection_id"], col_id);
    assert_eq!(row["tags"], serde_json::json!(["legacy-tag"]));
    assert_eq!(row["fav"], true);
}

// ---------------------------------------------------------------------------
// 7. the full external Workspace-mode edit cycle (TS → Rust direction)
// ---------------------------------------------------------------------------

#[test]
fn external_workspace_mode_edits_import_losslessly() {
    let dir = tempdir().expect("tempdir");
    let (keep_id, purge_id, linkonly_id);
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        keep_id = ingest_html(
            &mut ws,
            "https://example.test/keep",
            "保持記事",
            "保持本文キーワード。",
            T1,
        );
        purge_id = ingest_html(
            &mut ws,
            "https://example.test/purge-me",
            "消去予定記事",
            "消去本文。",
            T2,
        );
        let mut lo = input(
            "https://example.test/link-only",
            "リンクのみ記事",
            ClipFormat::Html,
        );
        lo.link_only = Some(true);
        lo.body = None;
        linkonly_id = ws.ingest_clip(&lo, T3).expect("ingest link-only").item.id;
    }

    // --- Simulate a Workspace-mode session editing the shared files directly ---
    // 1. catalog.jsonl: remove the purged item, add a brand-new external item row.
    let catalog_path = dir.path().join("catalog.jsonl");
    let raw_catalog = fs::read_to_string(&catalog_path).expect("catalog");
    let mut lines: Vec<serde_json::Value> = raw_catalog
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).expect("catalog line"))
        .collect();
    let before_len = lines.len();
    lines.retain(|rec| rec["id"] != purge_id);
    assert_eq!(lines.len(), before_len - 1, "purge removed exactly one row");

    let new_id = "wc-20261215-0900-extadd";
    let clip_dir = format!("clips/2026-12-15/{new_id}-external-added/");
    fs::create_dir_all(dir.path().join(&clip_dir)).expect("clip dir");
    fs::write(
        dir.path().join(format!("{clip_dir}original.html")),
        "<html><body>外部追加の HTML</body></html>",
    )
    .expect("original.html");
    fs::write(
        dir.path().join(format!("{clip_dir}article.md")),
        "外部追加記事の本文テキスト。検索カナリア外部カナリア。",
    )
    .expect("article.md");
    lines.push(serde_json::json!({
        "schema": 1,
        "id": new_id,
        "title": "外部追加記事",
        "url": "https://example.test/external-added",
        "host": "example.test",
        "format": "html",
        "path": clip_dir,
        "file_stem": "external-added",
        "saved_at": "2026-12-15T09:00:00.000Z",
        "updated_at": "2026-12-15T09:00:00.000Z",
        "size_bytes": 128,
        "excerpt": "外部追加の抜粋",
        "cover_url": null,
        "cover_path": null,
        "link_only": false,
        "pages": null,
        "duration_sec": null,
        "dimensions": null,
        "children": []
    }));
    let mut out = String::new();
    for rec in &lines {
        out.push_str(&serde_json::to_string(rec).expect("line"));
        out.push('\n');
    }
    fs::write(&catalog_path, out).expect("rewrite catalog");

    // 2. workspace-state.json: hierarchy incl. same-name collections, tags, flags,
    //    trash, links — the full mutable-state surface.
    write_mirror(
        dir.path(),
        &serde_json::json!({
            "schema": 1,
            "updated_at": "2026-12-15T09:30:00.000Z",
            "collections": [
                { "id": "unsorted", "name": "未分類", "parent_id": null, "sort_order": 0, "is_system": true },
                { "id": "col-root", "name": "研究", "parent_id": null, "sort_order": 1, "is_system": false },
                { "id": "col-a", "name": "調査", "parent_id": "col-root", "sort_order": 0, "is_system": false },
                { "id": "col-b", "name": "調査", "parent_id": null, "sort_order": 2, "is_system": false }
            ],
            "items": {
                keep_id.clone(): { "collection_id": "col-a", "tags": ["外部タグ"], "unread": false, "fav": true, "trashed_at": null },
                linkonly_id.clone(): { "collection_id": "col-b", "tags": [], "unread": true, "fav": false, "trashed_at": "2026-12-15T09:15:00.000Z" },
                new_id: { "collection_id": "col-b", "tags": ["新規", "外部"], "unread": true, "fav": false, "trashed_at": null }
            },
            "item_links": [
                { "source_id": keep_id.clone(), "target_id": new_id, "created_at": "2026-12-15T09:20:00.000Z" }
            ]
        }),
    );

    // 3. companions: note + quotation (12-color incl. inline memo) on the kept item,
    //    and a link-only quotation under quotes/<id>/.
    let (keep_path, keep_stem, lo_stem) = {
        let ws = LibraryWorkspace::open(dir.path()).expect("probe open");
        // NOTE: this probe open already imports — the assertions below run on a SECOND
        // open to additionally prove idempotence of repeated imports.
        let item = ws.get_item(&keep_id).expect("get").expect("exists");
        let lo = ws
            .get_item(&linkonly_id)
            .expect("get")
            .expect("link-only exists");
        (
            item.path.clone(),
            item.file_stem.clone().unwrap_or_else(|| keep_id.clone()),
            lo.file_stem.clone().unwrap_or_else(|| linkonly_id.clone()),
        )
    };

    fs::write(
        dir.path().join(format!("{keep_path}{keep_stem}_note.md")),
        format_note_for_disk("保持記事", "外部メモの本文。"),
    )
    .expect("note");
    let ext_markers = vec![
        marker(
            &keep_id,
            "m-ext-a",
            MarkerColor::Green,
            1.0,
            "緑の外部引用",
            Some("緑メモ"),
        ),
        marker(
            &keep_id,
            "m-ext-b",
            MarkerColor::Purple,
            2.0,
            "紫の外部引用",
            None,
        ),
    ];
    fs::write(
        dir.path()
            .join(format!("{keep_path}{keep_stem}_quotation.md")),
        serialize_quotation_markdown("保持記事", &ext_markers),
    )
    .expect("quotation");

    let quotes_dir = dir.path().join(format!("quotes/{linkonly_id}"));
    fs::create_dir_all(&quotes_dir).expect("quotes dir");
    let lo_markers = vec![marker(
        &linkonly_id,
        "m-lo-1",
        MarkerColor::Orange,
        1.0,
        "リンクオンリー引用",
        None,
    )];
    fs::write(
        quotes_dir.join(format!("{lo_stem}_quotation.md")),
        serialize_quotation_markdown("リンクのみ記事", &lo_markers),
    )
    .expect("link-only quotation");
    // The companion writes happened after the probe open, so touch the mirror again —
    // exactly what the TS backend does.
    let mut mirror = read_mirror(dir.path());
    mirror["updated_at"] = serde_json::Value::String("2026-12-15T09:45:00.000Z".into());
    write_mirror(dir.path(), &mirror);

    // --- reopen and verify the complete projection ---
    {
        let ws = LibraryWorkspace::open(dir.path()).expect("verify open");

        // purge ghost is gone from both catalog and state.db
        assert!(
            ws.get_item(&purge_id).expect("get").is_none(),
            "purged item leaves no ghost"
        );
        assert!(!query_ids(&ws, "all", "消去本文").contains(&purge_id));

        // the externally added item is fully searchable and intact
        let added = ws
            .get_item(new_id)
            .expect("get")
            .expect("externally added item exists");
        assert_eq!(added.title, "外部追加記事");
        assert!(
            query_ids(&ws, "all", "外部カナリア")
                .iter()
                .any(|i| i == new_id),
            "FTS hits externally added body"
        );
        assert_eq!(
            fs::read(dir.path().join(format!("{clip_dir}original.html"))).expect("original bytes"),
            "<html><body>外部追加の HTML</body></html>".as_bytes(),
            "original bytes preserved"
        );

        // mirror state imported: collection/tags/flags/trash
        let kept = ws.get_item(&keep_id).expect("get").expect("kept exists");
        assert!(kept.tags.contains(&"外部タグ".to_string()));
        assert!(kept.fav);
        assert!(!kept.unread);
        // list_collections returns the ROOT level of the tree — col-a nests under col-root.
        fn find_node<'a>(
            nodes: &'a [webclip_core::model::CollectionNode],
            id: &str,
        ) -> Option<&'a webclip_core::model::CollectionNode> {
            for node in nodes {
                if node.id == id {
                    return Some(node);
                }
                if let Some(found) = find_node(&node.children, id) {
                    return Some(found);
                }
            }
            None
        }
        let collections = ws.list_collections().expect("collections");
        let col_a = find_node(&collections, "col-a").expect("col-a nested under col-root");
        assert_eq!(col_a.name, "調査");
        assert!(
            find_node(&collections, "col-b").is_some_and(|c| c.name == "調査"),
            "same-name sibling collections both imported"
        );

        let added_entry = ws
            .query_items(
                &ListQuery {
                    nav: "all".into(),
                    search: String::new(),
                    sort: SortOption::SavedDesc,
                    limit: Some(200),
                    offset: Some(0),
                    ..Default::default()
                },
                REF_DATE,
            )
            .expect("query")
            .into_iter()
            .find(|e| e.item.id == new_id)
            .expect("added entry");
        assert!(added_entry.item.tags.contains(&"新規".to_string()));
        assert!(added_entry.item.tags.contains(&"外部".to_string()));

        // trash state imported for the link-only item
        assert!(
            query_ids(&ws, "trash", "").contains(&linkonly_id),
            "link-only item is trashed per mirror"
        );

        // links imported with created_at preserved
        let links = ws.get_item_links(&keep_id).expect("links");
        assert!(
            links.outgoing.iter().any(|l| l.id == new_id),
            "external link imported"
        );

        // companions adopted
        let markers = ws.get_markers(&keep_id).expect("markers");
        assert!(
            markers
                .iter()
                .any(|m| m.quote == "緑の外部引用" && m.note.as_deref() == Some("緑メモ"))
        );
        assert!(
            markers
                .iter()
                .any(|m| m.quote == "紫の外部引用" && m.color == MarkerColor::Purple)
        );
        let lo_markers_db = ws.get_markers(&linkonly_id).expect("link-only markers");
        assert!(
            lo_markers_db
                .iter()
                .any(|m| m.quote == "リンクオンリー引用"),
            "link-only quotes/<id>/ quotation adopted"
        );
    }
}

/// Slice 3.2C review fix: replacing one non-empty note with DIFFERENT non-empty content must
/// reindex the item — `has_note` stays true across the edit, so existence transitions alone
/// cannot drive the FTS refresh (codex P2: stale hits for old text, misses for new text).
#[test]
fn companion_note_content_replacement_reindexes_fts() {
    let dir = tempdir().expect("tempdir");
    let id;
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        id = ingest_html(
            &mut ws,
            "https://example.test/note-replace",
            "ノート差替え記事",
            "ノート差替え本文。",
            T1,
        );
        ws.save_note(&id, "初回メモ内容アルファ")
            .expect("save note");
    }

    let (path_rel, stem) = {
        let ws = LibraryWorkspace::open(dir.path()).expect("reopen");
        let item = ws.get_item(&id).expect("get").expect("exists");
        (
            item.path.clone(),
            item.file_stem.clone().unwrap_or_else(|| id.clone()),
        )
    };

    // Workspace-mode style edit: REPLACE the existing non-empty note with different
    // non-empty content, then bump the mirror exactly like the TS companion touch does.
    let note_disk = format_note_for_disk("ノート差替え記事", "置換後メモ内容オメガ");
    fs::write(
        dir.path().join(format!("{path_rel}{stem}_note.md")),
        &note_disk,
    )
    .expect("external note rewrite");
    let mut mirror = read_mirror(dir.path());
    mirror["updated_at"] = serde_json::Value::String("2026-12-15T09:30:00.000Z".into());
    write_mirror(dir.path(), &mirror);

    {
        let ws = LibraryWorkspace::open(dir.path()).expect("sync open");
        assert!(
            query_ids(&ws, "all", "置換後メモ内容オメガ").contains(&id),
            "replaced note text must hit FTS immediately after Desktop open"
        );
        assert!(
            !query_ids(&ws, "all", "初回メモ内容アルファ").contains(&id),
            "pre-replacement note text must not linger in FTS"
        );
    }
}

/// Slice 3.2C final review fix 1: the mirror write path must never clobber a mirror that was
/// externally rewritten mid-session, nor the corrupt bytes a fail-soft open preserved.
/// Without a pre-write fingerprint check, any Desktop mutation (or the Drop flush) would
/// destroy Workspace-mode state — or the evidence of corruption — with stale `state.db` data.
#[test]
fn mirror_write_never_clobbers_external_or_corrupt_mirror() {
    // ---- Part A: externally rewritten mirror survives mutation + drop ----
    let dir = tempdir().expect("tempdir");
    let id;
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        id = ingest_html(
            &mut ws,
            "https://example.test/extmirror",
            "外部ミラー記事",
            "外部ミラー本文。",
            T1,
        );
    }
    let external_bytes: &[u8] =
        b"{\"schema\":1,\"updated_at\":\"2099-01-01T00:00:00.000Z\",\"collections\":[],\"items\":{},\"item_links\":[]}\n";
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
        // Workspace mode rewrites the mirror WHILE Desktop holds the folder open.
        fs::write(dir.path().join("workspace-state.json"), external_bytes)
            .expect("external rewrite");
        let _ = ws.toggle_fav(&id);
        drop(ws);
        let after = fs::read(dir.path().join("workspace-state.json")).expect("read back");
        assert_eq!(
            after, external_bytes,
            "externally rewritten mirror bytes must survive Desktop mutation + drop"
        );
    }

    // ---- Part B: fail-soft-preserved corrupt mirror survives mutation + drop ----
    let dir2 = tempdir().expect("tempdir");
    let id2;
    {
        let mut ws = LibraryWorkspace::open(dir2.path()).expect("open");
        id2 = ingest_html(
            &mut ws,
            "https://example.test/corruptmirror",
            "破損ミラー記事",
            "破損ミラー本文。",
            T1,
        );
    }
    let corrupt_bytes: &[u8] = b"{ this is not valid json at all \x00\x01";
    {
        let ws = LibraryWorkspace::open(dir2.path()).expect("reopen clean");
        fs::write(dir2.path().join("workspace-state.json"), corrupt_bytes).expect("corrupt write");
        // Reopen: fail-soft preserves the corrupt bytes and leaves the sync state unsynced.
        drop(ws);
        let mut ws2 = LibraryWorkspace::open(dir2.path()).expect("fail-soft open");
        let _ = ws2.toggle_fav(&id2);
        drop(ws2);
        let after = fs::read(dir2.path().join("workspace-state.json")).expect("read back");
        assert_eq!(
            after, corrupt_bytes,
            "corrupt mirror bytes must survive fail-soft open + mutation + drop"
        );
    }
}

/// Slice 3.2C final review fix 2a: a present-but-unreadable `_quotation.md` (invalid UTF-8
/// here — symlink/permission variants share the same guard) must NEVER be treated as absent.
/// Before the fix the scan conflated read failure with nonexistence and `replace_markers(&[])`
/// wiped every marker out of `state.db` — silent annotation loss on the next open.
#[test]
fn unreadable_quotation_preserves_existing_markers() {
    let dir = tempdir().expect("tempdir");
    let id;
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        id = ingest_html(
            &mut ws,
            "https://example.test/unreadable-quote",
            "引用保護記事",
            "引用保護本文。",
            T1,
        );
        ws.upsert_marker(&marker(
            &id,
            "m-keep-1",
            MarkerColor::Yellow,
            10.0,
            "消えてはいけない引用",
            Some("消えてはいけない引用内メモ"),
        ))
        .expect("marker");
    }

    let (path_rel, stem) = {
        let ws = LibraryWorkspace::open(dir.path()).expect("reopen");
        let item = ws.get_item(&id).expect("get").expect("exists");
        (
            item.path.clone(),
            item.file_stem.clone().unwrap_or_else(|| id.clone()),
        )
    };

    // Corrupt the quotation file with invalid UTF-8, then bump the mirror so the rescan runs.
    fs::write(
        dir.path().join(format!("{path_rel}{stem}_quotation.md")),
        [0xffu8, 0xfe, 0xfd, 0x00, 0x01],
    )
    .expect("corrupt quotation");
    let mut mirror = read_mirror(dir.path());
    mirror["updated_at"] = serde_json::Value::String("2026-12-15T10:00:00.000Z".into());
    write_mirror(dir.path(), &mirror);

    {
        let ws = LibraryWorkspace::open(dir.path()).expect("sync open");
        let markers = ws.get_markers(&id).expect("markers");
        assert_eq!(
            markers.len(),
            1,
            "existing markers must survive an unreadable quotation file"
        );
        assert_eq!(markers[0].quote, "消えてはいけない引用");
    }
}
