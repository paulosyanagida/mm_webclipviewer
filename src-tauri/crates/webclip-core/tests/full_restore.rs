//! Slice 2B: full-restore integration tests across both restore paths (REQ-NFR-02).
//!
//! A composite workspace — HTML/Markdown/PDF/image(PNG/SVG)/link-only/bundle items,
//! trash, tags, collections, all 12 marker colors (including inline memos), standalone
//! notes, and inter-item links — is restored into a fresh empty directory **without**
//! `index.db` or `cache/`, then reopened with `LibraryWorkspace::open` so the derived
//! index is rebuilt. Two paths are verified:
//!
//! - Path A (stopped-copy restore): after closing the workspace, `state.db` (consistent
//!   with `catalog.jsonl`/`clips/`/`notes/`/`quotes/` at the same point) is copied as-is.
//! - Path B (VACUUM INTO backup restore): `export_backup`'s `state-*.db` snapshot taken
//!   while the workspace was live is placed as `state.db`.
//!
//! Pass condition: for both paths, everything observable matches the pre-restore
//! snapshot exactly — item metadata, bodies and original binary bytes, trash state,
//! bundle child order, quotations (order/colors/inline memos), standalone notes,
//! inter-item links (outgoing/backlinks), and the exact search-result id sequence,
//! ordering, and match reasons for a battery of queries.
//!
//! All work happens in isolated tempdirs; the real `~/Webclip` is never touched.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use tempfile::tempdir;
use webclip_core::model::{
    ClipFormat, ClipItem, DuplicatePolicy, IngestClipInput, ItemLinksData, ListQuery, Marker,
    MarkerColor, SortOption,
};
use webclip_core::workspace::LibraryWorkspace;

// ---------------------------------------------------------------------------
// input builders
// ---------------------------------------------------------------------------

fn base_input(url: &str, format: ClipFormat, policy: DuplicatePolicy) -> IngestClipInput {
    IngestClipInput {
        title: "タイトル未設定".into(),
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
        duplicate_policy: policy,
    }
}

fn stage(ws: &mut LibraryWorkspace, bytes: &[u8]) -> String {
    let token = ws
        .begin_ingest_asset(bytes.len() as u64)
        .expect("begin staging");
    ws.append_ingest_asset_chunk(&token, bytes)
        .expect("append chunk");
    token
}

fn stage_into_input(ws: &mut LibraryWorkspace, input: &mut IngestClipInput, bytes: &[u8]) {
    let token = stage(ws, bytes);
    input.asset_token = Some(token);
    input.size_bytes = Some(bytes.len() as u64);
}

// ---------------------------------------------------------------------------
// composite workspace construction
// ---------------------------------------------------------------------------

struct CompositeIds {
    html: String,
    markdown: String,
    pdf: String,
    png: String,
    svg: String,
    link_only: String,
    bundle: String,
    trashed: String,
    all_tracked: Vec<String>,
}

const T1: &str = "2026-12-15T08:00:00Z";
const T2: &str = "2026-12-15T08:05:00Z";
const T3: &str = "2026-12-15T08:10:00Z";
const T4: &str = "2026-12-15T08:15:00Z";
const T5: &str = "2026-12-15T08:20:00Z";
const T6: &str = "2026-12-15T08:25:00Z";
const T7: &str = "2026-12-15T08:30:00Z";
const T8: &str = "2026-12-15T08:35:00Z";
const T9: &str = "2026-12-15T08:40:00Z";

fn ingest_created(ws: &mut LibraryWorkspace, input: &IngestClipInput, now: &str) -> ClipItem {
    let created = ws.ingest_clip(input, now).expect("ingest");
    assert_eq!(created.status, "created", "must be a fresh create");
    created.item
}

/// Builds the composite workspace and returns the tracked ids. The workspace stays
/// open so the caller can capture the live snapshot and export the live backup.
fn build_composite(ws: &mut LibraryWorkspace) -> CompositeIds {
    // Collections: parent/child tree.
    let parent = ws
        .create_collection("研究", None, T1)
        .expect("parent collection");
    let child = ws
        .create_collection("研究詳細", Some(&parent.id), T2)
        .expect("child collection");

    // 1. HTML article with distinctive searchable content.
    let mut input = base_input(
        "https://example.test/articles/orchestration",
        ClipFormat::Html,
        DuplicatePolicy::Detect,
    );
    input.title = "分散オーケストレーション実践".into();
    input.body = Some(
        "# 分散システム\n\n分散オーケストレーション orchestration の実践: 管弦楽団の配信制御アーキテクチャを解説する。\n\n## 配信の設計\n\n配信パイプラインは冪等でなければならない。"
            .into(),
    );
    input.original_html = Some(
        "<html><body><h1>分散オーケストレーション</h1><p>orchestration 配信 管弦楽団</p></body></html>"
            .into(),
    );
    let html = ingest_created(ws, &input, T1);

    // 2. Markdown-bodied item.
    let mut input = base_input(
        "https://example.test/notes/markdown-piece",
        ClipFormat::Html,
        DuplicatePolicy::Detect,
    );
    input.title = "マークダウン断片".into();
    input.body = Some("マークダウンで書かれた**太字の断片**と `code` の検証用本文。".into());
    let markdown = ingest_created(ws, &input, T2);

    // 3. PDF via staged binary.
    let pdf_bytes = b"%PDF-1.7\nrestore-pdf-payload-bytes\n%%EOF\n".to_vec();
    let mut input = base_input(
        "https://example.test/papers/restore.pdf",
        ClipFormat::Pdf,
        DuplicatePolicy::Detect,
    );
    input.title = "復元検証ペーパー".into();
    input.body = Some("PDF の抽出本文に含まれる配信の語。".into());
    input.file_name = Some("restore.pdf".into());
    stage_into_input(ws, &mut input, &pdf_bytes);
    let pdf = ingest_created(ws, &input, T3);

    // 4. PNG image via staged binary.
    let png_bytes = b"\x89PNG\r\n\x1a\nrestore-png-bytes".to_vec();
    let mut input = base_input(
        "https://example.test/images/photo.png",
        ClipFormat::Image,
        DuplicatePolicy::Detect,
    );
    input.title = "photo.png".into();
    input.body = Some("PNG 画像の説明本文。".into());
    input.file_name = Some("photo.png".into());
    stage_into_input(ws, &mut input, &png_bytes);
    let png = ingest_created(ws, &input, T4);

    // 5. SVG image via staged binary.
    let svg_bytes =
        b"<svg xmlns=\"http://www.w3.org/2000/svg\"><rect width=\"10\" height=\"10\"/></svg>"
            .to_vec();
    let mut input = base_input(
        "https://example.test/images/diagram.svg",
        ClipFormat::Image,
        DuplicatePolicy::Detect,
    );
    input.title = "diagram.svg".into();
    input.body = Some("SVG 図版の説明本文。".into());
    input.file_name = Some("diagram.svg".into());
    stage_into_input(ws, &mut input, &svg_bytes);
    let svg = ingest_created(ws, &input, T5);

    // 6. Link-only item (companion files live under notes/<id>/).
    let mut input = base_input(
        "https://example.test/link-only-reference",
        ClipFormat::Html,
        DuplicatePolicy::Detect,
    );
    input.title = "リンクのみ参照".into();
    input.link_only = Some(true);
    input.body = None;
    let link_only = ingest_created(ws, &input, T6);

    // 7. Bundle: two child articles, then reorder them.
    let mut input = base_input(
        "https://example.test/bundle/child-a",
        ClipFormat::Html,
        DuplicatePolicy::Detect,
    );
    input.title = "子ページA".into();
    input.body = Some("子ページAの本文。".into());
    let child_a = ingest_created(ws, &input, T7);
    let mut input = base_input(
        "https://example.test/bundle/child-b",
        ClipFormat::Html,
        DuplicatePolicy::Detect,
    );
    input.title = "子ページB".into();
    input.body = Some("子ページBの本文。".into());
    let child_b = ingest_created(ws, &input, T8);
    let bundle = ws
        .create_bundle(
            &[child_a.id.clone(), child_b.id.clone()],
            Some("統合バンドル"),
            T9,
        )
        .expect("create bundle")
        .expect("bundle item");
    let initial_order: Vec<String> = ws
        .get_bundle_children(&bundle.id)
        .expect("children")
        .iter()
        .map(|c| c.id.clone())
        .collect();
    assert_eq!(initial_order.len(), 2);
    let reversed: Vec<String> = initial_order.iter().rev().cloned().collect();
    ws.reorder_bundle_children(&bundle.id, &reversed)
        .expect("reorder children");

    // 8. Trashed item (with tag and marker).
    let mut input = base_input(
        "https://example.test/trashed-piece",
        ClipFormat::Html,
        DuplicatePolicy::Detect,
    );
    input.title = "ゴミ箱行きの断片".into();
    input.body = Some("ゴミ箱にあるアイテムの本文。".into());
    let trashed = ingest_created(ws, &input, T8);

    // Tags.
    ws.add_tag_to_items(std::slice::from_ref(&html.id), "技術")
        .expect("tag html");
    ws.add_tag_to_items(std::slice::from_ref(&html.id), "rust")
        .expect("tag html 2");
    ws.add_tag_to_items(std::slice::from_ref(&markdown.id), "技術")
        .expect("tag md");
    ws.add_tag_to_items(std::slice::from_ref(&trashed.id), "技術")
        .expect("tag trashed");

    // Collection assignment.
    ws.move_items_to_collection(std::slice::from_ref(&html.id), &child.id)
        .expect("move to child collection");
    ws.move_items_to_collection(std::slice::from_ref(&pdf.id), &parent.id)
        .expect("move to parent collection");

    // Markers: all 12 colors on the HTML item, ordered, some with inline memos.
    for (idx, color) in MarkerColor::ALL.iter().enumerate() {
        let order = 10.0 + idx as f64 * 10.0;
        let color_name = format!("{color:?}").to_lowercase();
        ws.upsert_marker(&Marker {
            id: format!("marker-{color_name}"),
            item_id: html.id.clone(),
            child_id: None,
            order,
            color: *color,
            quote: format!("引用の固有一句その{idx}"),
            note: if idx % 3 == 0 {
                Some(format!("引用内メモの固有便箋テキスト{idx}"))
            } else {
                None
            },
            anchor: String::new(),
            created: T1.into(),
            manual: Some(true),
        })
        .expect("upsert marker");
    }
    // A marker on the trashed item too.
    ws.upsert_marker(&Marker {
        id: "marker-trashed".into(),
        item_id: trashed.id.clone(),
        child_id: None,
        order: 10.0,
        color: MarkerColor::Red,
        quote: "ゴミ箱アイテムの引用".into(),
        note: None,
        anchor: String::new(),
        created: T8.into(),
        manual: Some(true),
    })
    .expect("trashed marker");

    // Standalone notes (independent per-item memos).
    ws.save_note(&html.id, "独立メモの固有空間ノート。配信メモもここに。")
        .expect("note html");
    ws.save_note(&link_only.id, "リンクのみ項目の独立ノート。")
        .expect("note link-only");

    // TD-12: link-only items carry quotations too — the canonical projection lives
    // in `quotes/<id>/` and must survive both restore paths byte-for-byte.
    for (idx, (quote, memo)) in [
        ("リンクのみ引用その一", Some("リンクのみ引用内メモ")),
        ("リンクのみ引用その二", None),
        ("リンクのみ引用その三", Some("二件目の引用内メモ")),
    ]
    .iter()
    .enumerate()
    {
        ws.upsert_marker(&Marker {
            id: format!("marker-link-only-{idx}"),
            item_id: link_only.id.clone(),
            child_id: None,
            order: 10.0 + idx as f64 * 10.0,
            color: MarkerColor::Purple,
            quote: (*quote).into(),
            note: memo.map(str::to_string),
            anchor: String::new(),
            created: T6.into(),
            manual: Some(true),
        })
        .expect("link-only marker");
    }

    // Inter-item links: html → pdf, html → link-only, pdf → html.
    ws.add_item_link(&html.id, &pdf.id, T2)
        .expect("link html->pdf");
    ws.add_item_link(&html.id, &link_only.id, T2)
        .expect("link html->linkonly");
    ws.add_item_link(&pdf.id, &html.id, T3)
        .expect("link pdf->html");

    // Adversarial post-creation mutations: each one stresses a different authority
    // boundary that a restore must reproduce exactly.
    // (a) update ingest rewriting the catalog record and the payload files.
    let mut input = base_input(
        "https://example.test/articles/orchestration",
        ClipFormat::Html,
        DuplicatePolicy::Update,
    );
    input.title = "分散オーケストレーション実践".into();
    input.body = Some(
        "# 分散システム\n\n分散オーケストレーション orchestration の実践: 管弦楽団の配信制御アーキテクチャを解説する。\n\n## 配信の設計\n\n配信パイプラインは冪等でなければならない。\n\n## 更新版の追記\n\n更新で追加された orchestration 運用節。"
            .into(),
    );
    input.original_html = Some(
        "<html><body><h1>分散オーケストレーション</h1><p>orchestration 配信 管弦楽団 更新版</p></body></html>"
            .into(),
    );
    let updated = ws.ingest_clip(&input, T9).expect("update ingest");
    assert_eq!(updated.status, "updated");
    assert_eq!(updated.item.id, html.id, "update keeps the same item");
    // (b) flag mutations: favorite toggle and read marking.
    ws.toggle_fav(&png.id).expect("fav png");
    ws.set_items_read(std::slice::from_ref(&markdown.id), false)
        .expect("mark markdown read");
    // (c) marker deletion: the restored state must not resurrect it.
    ws.upsert_marker(&Marker {
        id: "marker-ephemeral".into(),
        item_id: html.id.clone(),
        child_id: None,
        order: 999.0,
        color: MarkerColor::Gray,
        quote: "削除予定の引用".into(),
        note: None,
        anchor: String::new(),
        created: T1.into(),
        manual: Some(true),
    })
    .expect("ephemeral marker");
    ws.delete_marker(&html.id, "marker-ephemeral")
        .expect("delete ephemeral marker");

    // Trash the item last so its pre-trash state is fully populated.
    ws.trash_items(std::slice::from_ref(&trashed.id), T9, "test")
        .expect("trash");

    CompositeIds {
        all_tracked: vec![
            html.id.clone(),
            markdown.id.clone(),
            pdf.id.clone(),
            png.id.clone(),
            svg.id.clone(),
            link_only.id.clone(),
            bundle.id.clone(),
            trashed.id.clone(),
        ],
        html: html.id,
        markdown: markdown.id,
        pdf: pdf.id,
        png: png.id,
        svg: svg.id,
        link_only: link_only.id,
        bundle: bundle.id,
        trashed: trashed.id,
    }
}

// ---------------------------------------------------------------------------
// snapshot capture
// ---------------------------------------------------------------------------

#[derive(Debug, PartialEq)]
struct SearchCapture {
    label: String,
    ids_in_order: Vec<String>,
    match_reasons: Vec<String>,
    match_snippets: Vec<String>,
}

#[derive(Debug)]
struct Snapshot {
    items: BTreeMap<String, ClipItem>,
    markers: BTreeMap<String, Vec<Marker>>,
    notes: BTreeMap<String, String>,
    links: BTreeMap<String, ItemLinksData>,
    bundle_order: Vec<String>,
    bundle_children_json: String,
    collections_json: String,
    known_tags: Vec<String>,
    nav_counts_json: String,
    files: BTreeMap<String, Vec<u8>>,
    searches: Vec<SearchCapture>,
}

const SEARCH_BATTERY: &[(&str, &str, &str)] = &[
    ("free-ascii", "all", "orchestration"),
    ("free-jp-2char", "all", "配信"),
    ("free-jp-3char", "all", "管弦楽"),
    ("type-html", "all", "type:html"),
    ("type-pdf", "all", "type:pdf"),
    ("type-image", "all", "type:image"),
    ("type-bundle", "all", "type:bundle"),
    ("tag-filter", "all", "tag:技術"),
    ("col-filter", "all", "col:研究詳細"),
    ("quote-text", "all", "固有一句"),
    ("quote-inline-memo", "all", "便箋"),
    ("note-text", "all", "空間ノート"),
    ("trash-nav", "trash", "ゴミ箱"),
];

fn collect_files(root: &Path) -> BTreeMap<String, Vec<u8>> {
    let mut files = BTreeMap::new();
    for top in ["clips", "notes", "quotes"] {
        let base = root.join(top);
        if !base.exists() {
            continue;
        }
        let mut stack = vec![base.clone()];
        while let Some(dir) = stack.pop() {
            for entry in fs::read_dir(&dir).expect("read dir") {
                let path = entry.expect("entry").path();
                if path.is_dir() {
                    stack.push(path);
                } else {
                    let rel = path
                        .strip_prefix(root)
                        .expect("under root")
                        .to_string_lossy()
                        .into_owned();
                    files.insert(rel, fs::read(&path).expect("read file"));
                }
            }
        }
    }
    files
}

fn capture_snapshot(ws: &LibraryWorkspace, root: &Path, ids: &CompositeIds) -> Snapshot {
    let mut items = BTreeMap::new();
    let mut markers = BTreeMap::new();
    let mut notes = BTreeMap::new();
    let mut links = BTreeMap::new();
    for id in &ids.all_tracked {
        let item = ws
            .get_item(id)
            .expect("get item")
            .unwrap_or_else(|| panic!("item {id} must exist"));
        markers.insert(id.clone(), ws.get_markers(id).expect("markers"));
        notes.insert(id.clone(), ws.get_note(id).expect("note"));
        links.insert(id.clone(), ws.get_item_links(id).expect("links"));
        items.insert(id.clone(), item);
    }
    let bundle_children = ws
        .get_bundle_children(&ids.bundle)
        .expect("bundle children");
    let searches = SEARCH_BATTERY
        .iter()
        .map(|(label, nav, search)| {
            let entries = ws
                .query_items(
                    &ListQuery {
                        nav: (*nav).into(),
                        search: (*search).into(),
                        sort: SortOption::SavedDesc,
                        ..Default::default()
                    },
                    "2026-12-15",
                )
                .expect("query items");
            SearchCapture {
                label: (*label).into(),
                ids_in_order: entries.iter().map(|e| e.item.id.clone()).collect(),
                match_reasons: entries.iter().map(|e| e.match_reason.clone()).collect(),
                match_snippets: entries.iter().map(|e| e.match_snippet.clone()).collect(),
            }
        })
        .collect();
    let nav_counts = ws.get_nav_counts().expect("nav counts");
    Snapshot {
        items,
        markers,
        notes,
        links,
        bundle_order: bundle_children.iter().map(|c| c.id.clone()).collect(),
        bundle_children_json: serde_json::to_string(&bundle_children)
            .expect("serialize bundle children"),
        collections_json: serde_json::to_string(&ws.list_collections().expect("collections"))
            .expect("serialize collections"),
        known_tags: ws.list_known_tags().expect("tags"),
        nav_counts_json: serde_json::to_string(&nav_counts).expect("serialize nav counts"),
        files: collect_files(root),
        searches,
    }
}

// ---------------------------------------------------------------------------
// restore helpers
// ---------------------------------------------------------------------------

fn copy_dir_recursive(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).expect("create dir");
    for entry in fs::read_dir(src).expect("read src dir") {
        let path = entry.expect("entry").path();
        let target = dst.join(path.file_name().expect("file name"));
        if path.is_dir() {
            copy_dir_recursive(&path, &target);
        } else {
            fs::copy(&path, &target).expect("copy file");
        }
    }
}

/// Copies exactly the restore input set — `catalog.jsonl`, `clips/`, `notes/`,
/// `quotes/`, and the given database file as `state.db` — into the fresh destination.
/// `index.db` and `cache/` are deliberately never carried over.
fn copy_restore_tree(src_root: &Path, dst_root: &Path, state_db_source: &Path) {
    fs::create_dir_all(dst_root).expect("create dst");
    fs::copy(
        src_root.join("catalog.jsonl"),
        dst_root.join("catalog.jsonl"),
    )
    .expect("copy catalog");
    fs::copy(state_db_source, dst_root.join("state.db")).expect("copy state.db");
    for top in ["clips", "notes", "quotes"] {
        let dir = src_root.join(top);
        if dir.exists() {
            copy_dir_recursive(&dir, &dst_root.join(top));
        }
    }
    assert!(
        !dst_root.join("index.db").exists(),
        "index.db must never be carried into a restore"
    );
    assert!(
        !dst_root.join("cache").exists(),
        "cache/ must never be carried into a restore"
    );
}

fn assert_snapshots_equal(label: &str, expected: &Snapshot, actual: &Snapshot) {
    assert_eq!(
        expected.items, actual.items,
        "{label}: item metadata mismatch"
    );
    assert_eq!(
        expected.markers, actual.markers,
        "{label}: markers (order/colors/inline memos) mismatch"
    );
    assert_eq!(expected.notes, actual.notes, "{label}: notes mismatch");
    assert_eq!(
        expected.links, actual.links,
        "{label}: inter-item links (outgoing/backlinks) mismatch"
    );
    assert_eq!(
        expected.bundle_order, actual.bundle_order,
        "{label}: bundle child order mismatch"
    );
    assert_eq!(
        expected.bundle_children_json, actual.bundle_children_json,
        "{label}: full bundle child records mismatch"
    );
    assert_eq!(
        expected.collections_json, actual.collections_json,
        "{label}: collections mismatch"
    );
    assert_eq!(
        expected.known_tags, actual.known_tags,
        "{label}: tags mismatch"
    );
    assert_eq!(
        expected.nav_counts_json, actual.nav_counts_json,
        "{label}: nav counts mismatch"
    );
    assert_eq!(
        expected.files.len(),
        actual.files.len(),
        "{label}: file count mismatch (restored {} vs expected {})",
        actual.files.len(),
        expected.files.len()
    );
    for (rel, bytes) in &expected.files {
        let actual_bytes = actual
            .files
            .get(rel)
            .unwrap_or_else(|| panic!("{label}: missing file after restore: {rel}"));
        assert_eq!(
            bytes,
            actual_bytes,
            "{label}: byte-exact mismatch in {rel} ({} vs {} bytes)",
            bytes.len(),
            actual_bytes.len()
        );
    }
    for (expected_search, actual_search) in expected.searches.iter().zip(actual.searches.iter()) {
        assert_eq!(
            expected_search.ids_in_order, actual_search.ids_in_order,
            "{label}: search '{}' id sequence/order mismatch",
            expected_search.label
        );
        assert_eq!(
            expected_search.match_reasons, actual_search.match_reasons,
            "{label}: search '{}' match reasons mismatch",
            expected_search.label
        );
        assert_eq!(
            expected_search.match_snippets, actual_search.match_snippets,
            "{label}: search '{}' match snippets mismatch",
            expected_search.label
        );
    }
}

/// Sanity-checks that the composite snapshot is genuinely rich — an empty comparison
/// would pass vacuously and prove nothing.
fn assert_snapshot_is_rich(snapshot: &Snapshot, ids: &CompositeIds) {
    assert_eq!(snapshot.items.len(), 8, "composite must track 8 items");
    assert_eq!(
        snapshot.markers[&ids.html].len(),
        12,
        "html item carries all 12 marker colors"
    );
    let colors: std::collections::HashSet<_> = snapshot.markers[&ids.html]
        .iter()
        .map(|m| m.color)
        .collect();
    assert_eq!(colors.len(), 12, "all 12 distinct colors present");
    assert!(
        snapshot.items[&ids.trashed].trashed_at.is_some(),
        "trashed item must carry trash state"
    );
    assert!(
        !snapshot.links[&ids.html].outgoing.is_empty()
            && !snapshot.links[&ids.pdf].outgoing.is_empty(),
        "inter-item links captured"
    );
    assert!(
        snapshot.items[&ids.png].cover_path.is_some()
            && snapshot.items[&ids.svg].cover_path.is_some(),
        "image cover paths captured"
    );
    assert!(
        !snapshot.items[&ids.markdown].unread,
        "markdown item was marked read"
    );
    assert!(snapshot.items[&ids.png].fav, "png item was favorited");
    assert!(
        !snapshot.notes[&ids.link_only].is_empty(),
        "link-only item carries its standalone note under notes/<id>/"
    );
    let total_markers: usize = snapshot.markers.values().map(Vec::len).sum();
    assert_eq!(
        total_markers, 16,
        "12 colors on html + 1 on trashed + 3 on link-only"
    );
    let memos = snapshot
        .markers
        .values()
        .flatten()
        .filter(|m| m.note.is_some())
        .count();
    assert_eq!(
        memos, 6,
        "every third of the 12 html markers plus two link-only memos"
    );
    assert!(
        snapshot.notes.values().filter(|n| !n.is_empty()).count() >= 2,
        "two standalone notes"
    );
    assert!(
        !snapshot.files.is_empty(),
        "clip files must exist in the composite"
    );
    let file_names: Vec<&str> = snapshot.files.keys().map(String::as_str).collect();
    for expected_suffix in [
        "article.md",
        "original.html",
        "original.pdf",
        "original.png",
        "original.svg",
    ] {
        assert!(
            file_names.iter().any(|f| f.ends_with(expected_suffix)),
            "composite must contain a *{expected_suffix} file: {file_names:?}"
        );
    }
    assert!(
        file_names.iter().any(|f| f.contains("_note.md")),
        "note companion files must exist"
    );
    assert!(
        file_names.iter().any(|f| f.contains("_quotation.md")),
        "quotation companion files must exist"
    );
    assert_eq!(
        snapshot.markers[&ids.link_only].len(),
        3,
        "link-only item carries its quotations"
    );
    let link_only_quote_rel = format!(
        "quotes/{}/{}_quotation.md",
        ids.link_only,
        snapshot.items[&ids.link_only]
            .file_stem
            .as_deref()
            .expect("link-only file stem")
    );
    assert!(
        snapshot.files.contains_key(&link_only_quote_rel),
        "link-only quotation must live at the canonical {link_only_quote_rel}: {file_names:?}"
    );
    assert!(
        !file_names
            .iter()
            .any(|f| f.starts_with(&format!("notes/{}/", ids.link_only))
                && f.contains("_quotation.md")),
        "no quotation file may remain under notes/<id>/ for the link-only item"
    );
    let hit_counts: Vec<(&str, usize)> = snapshot
        .searches
        .iter()
        .map(|s| (s.label.as_str(), s.ids_in_order.len()))
        .collect();
    for (label, hits) in &hit_counts {
        assert!(
            *hits > 0,
            "search '{label}' must hit at least one item in the composite (vacuous comparison otherwise): {hit_counts:?}"
        );
    }
    for search in &snapshot.searches {
        if search.label.starts_with("free-")
            || search.label.starts_with("quote-")
            || search.label == "trash-nav"
        {
            assert!(
                search.match_reasons.iter().all(|r| !r.is_empty()),
                "search '{}' must produce non-empty match reasons (vacuous comparison otherwise): {:?}",
                search.label,
                search.match_reasons
            );
        }
    }
}

// ---------------------------------------------------------------------------
// Path A: stopped-copy restore
// ---------------------------------------------------------------------------

#[test]
fn path_a_stopped_copy_restore_matches_exactly() {
    let src = tempdir().expect("src tempdir");
    let ids;
    let expected;
    {
        let mut ws = LibraryWorkspace::open(src.path()).expect("open source");
        ids = build_composite(&mut ws);
        expected = capture_snapshot(&ws, src.path(), &ids);
        assert_snapshot_is_rich(&expected, &ids);
        // Workspace is closed here (drop) — the same on-disk state a clean shutdown
        // leaves. Path A copies the post-close consistent state.db as-is.
    }

    let dst = tempdir().expect("dst tempdir");
    copy_restore_tree(src.path(), dst.path(), &src.path().join("state.db"));

    let ws = LibraryWorkspace::open(dst.path()).expect("open restored");
    let actual = capture_snapshot(&ws, dst.path(), &ids);
    assert_snapshots_equal("path-a", &expected, &actual);
}

// ---------------------------------------------------------------------------
// Path B: VACUUM INTO backup restore
// ---------------------------------------------------------------------------

#[test]
fn path_b_vacuum_into_backup_restore_matches_exactly() {
    let src = tempdir().expect("src tempdir");
    let ids;
    let expected;
    let backup_path: PathBuf;
    {
        let mut ws = LibraryWorkspace::open(src.path()).expect("open source");
        ids = build_composite(&mut ws);
        // Live backup: the VACUUM INTO snapshot is taken while the workspace is open.
        let backup = ws.export_backup(T9).expect("export backup");
        backup_path = PathBuf::from(&backup.destination);
        assert!(
            backup_path.exists(),
            "export_backup must write the snapshot file"
        );
        expected = capture_snapshot(&ws, src.path(), &ids);
        assert_snapshot_is_rich(&expected, &ids);
    }

    let dst = tempdir().expect("dst tempdir");
    copy_restore_tree(src.path(), dst.path(), &backup_path);

    let ws = LibraryWorkspace::open(dst.path()).expect("open restored");
    let actual = capture_snapshot(&ws, dst.path(), &ids);
    assert_snapshots_equal("path-b", &expected, &actual);
}

// ---------------------------------------------------------------------------
// shared query helper for the review regression tests
// ---------------------------------------------------------------------------

fn query_ids(ws: &LibraryWorkspace, nav: &str, search: &str) -> Vec<String> {
    ws.query_items(
        &ListQuery {
            nav: nav.into(),
            search: search.into(),
            sort: SortOption::SavedDesc,
            ..Default::default()
        },
        "2026-12-15",
    )
    .expect("query items")
    .iter()
    .map(|e| e.item.id.clone())
    .collect()
}

fn ingest_html_with_body(
    ws: &mut LibraryWorkspace,
    url: &str,
    title: &str,
    body: &str,
    now: &str,
) -> ClipItem {
    let mut input = base_input(url, ClipFormat::Html, DuplicatePolicy::Detect);
    input.title = title.into();
    input.body = Some(body.into());
    ingest_created(ws, &input, now)
}

// ---------------------------------------------------------------------------
// Regression (Devin review 5055882746): a workspace whose items are *all*
// trashed still needs the index rebuilt on restore — the rebuild gate keyed
// only on active-row presence skipped it, leaving trash-nav search empty.
// ---------------------------------------------------------------------------

#[test]
fn trash_only_workspace_rebuilds_index_on_restore() {
    let src = tempdir().expect("src tempdir");
    let item_id;
    {
        let mut ws = LibraryWorkspace::open(src.path()).expect("open source");
        let item = ingest_html_with_body(
            &mut ws,
            "https://example.test/articles/trashcanary-piece",
            "ゴミ箱カナリア記事",
            "trashcanary を本文に含む記事。",
            T1,
        );
        item_id = item.id.clone();
        ws.trash_items(std::slice::from_ref(&item.id), T2, "test")
            .expect("trash item");
        // Non-vacuous precondition: live trash-nav search finds the item before restore.
        assert_eq!(
            query_ids(&ws, "trash", "trashcanary"),
            vec![item_id.clone()],
            "live trash-nav search must find the trashed item before restore"
        );
    }

    let dst = tempdir().expect("dst tempdir");
    copy_restore_tree(src.path(), dst.path(), &src.path().join("state.db"));

    let ws = LibraryWorkspace::open(dst.path()).expect("open restored");
    assert_eq!(
        query_ids(&ws, "trash", "trashcanary"),
        vec![item_id],
        "trash-only workspace must rebuild index.db on restore so trash-nav search works"
    );
}

// ---------------------------------------------------------------------------
// Regression (Devin review 5055856954): one unreadable `_note.md` must not
// make the whole workspace unopenable. Rebuild degrades that item's note in
// the index (state.db `has_note` untouched) and keeps every other item
// searchable.
// ---------------------------------------------------------------------------

#[cfg(unix)]
#[test]
fn restore_rebuild_tolerates_unreadable_note_file() {
    use std::os::unix::fs::PermissionsExt;

    /// Restores relaxed permissions even when the test panics, so later
    /// assertions or tempdir cleanup never trip over the locked file.
    struct PermGuard {
        path: PathBuf,
    }
    impl Drop for PermGuard {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(0o644));
        }
    }

    let src = tempdir().expect("src tempdir");
    let normal_id;
    let trashed_id;
    {
        let mut ws = LibraryWorkspace::open(src.path()).expect("open source");
        let normal = ingest_html_with_body(
            &mut ws,
            "https://example.test/articles/normalcanary-piece",
            "通常カナリア記事",
            "normalcanary を本文に含む記事。",
            T1,
        );
        normal_id = normal.id.clone();
        let trashed = ingest_html_with_body(
            &mut ws,
            "https://example.test/articles/trashbody-piece",
            "ゴミ箱本文カナリア記事",
            "trashbodycanary を本文に含む記事。",
            T2,
        );
        trashed_id = trashed.id.clone();
        ws.save_note(&trashed.id, "読み取り不能にする秘密メモ内容。")
            .expect("save note");
        ws.trash_items(std::slice::from_ref(&trashed.id), T3, "test")
            .expect("trash item");
    }

    let dst = tempdir().expect("dst tempdir");
    copy_restore_tree(src.path(), dst.path(), &src.path().join("state.db"));

    // Locate the one non-empty companion note file in the restored tree and
    // lock it down. Exactly one exists in this fixture.
    let note_files: Vec<PathBuf> = collect_files(dst.path())
        .iter()
        .filter(|(rel, bytes)| rel.ends_with("_note.md") && !bytes.is_empty())
        .map(|(rel, _)| dst.path().join(rel))
        .collect();
    assert_eq!(
        note_files.len(),
        1,
        "fixture must carry exactly one non-empty note file"
    );
    let note_path = note_files.into_iter().next().expect("note path");
    fs::set_permissions(&note_path, fs::Permissions::from_mode(0o000)).expect("chmod 000");
    let _guard = PermGuard {
        path: note_path.clone(),
    };
    assert!(
        fs::read(&note_path).is_err(),
        "the chmod must actually block reads — otherwise this test is vacuous (e.g. running as root)"
    );

    let ws = LibraryWorkspace::open(dst.path())
        .expect("one unreadable note must not make the workspace unopenable");
    assert!(
        query_ids(&ws, "all", "normalcanary").contains(&normal_id),
        "normal clip stays searchable after degraded rebuild"
    );
    assert!(
        query_ids(&ws, "trash", "trashbodycanary").contains(&trashed_id),
        "trashed clip stays searchable by body after degraded rebuild"
    );
    let entries = ws
        .query_items(
            &ListQuery {
                nav: "trash".into(),
                search: "trashbodycanary".into(),
                sort: SortOption::SavedDesc,
                ..Default::default()
            },
            "2026-12-15",
        )
        .expect("query entries");
    let entry = entries
        .iter()
        .find(|e| e.item.id == trashed_id)
        .expect("trashed entry present");
    assert!(
        entry.has_note,
        "has_note must stay true: the note was unreadable, not absent"
    );
}

// ---------------------------------------------------------------------------
// Regression (Devin review 5055882836): a symlinked `article.md` pointing
// outside the workspace must never have its target indexed or returned as the
// item body — same boundary rule as `get_note` / image cover completion.
// ---------------------------------------------------------------------------

#[cfg(unix)]
#[test]
fn symlinked_article_body_never_leaks_workspace_external_content() {
    const SECRET: &str = "EXTERNALSECRETxyzzyワークスペース外秘密";

    let outside = tempdir().expect("outside tempdir");
    let secret_path = outside.path().join("secret.txt");
    fs::write(&secret_path, SECRET).expect("write secret");

    let src = tempdir().expect("src tempdir");
    let normal_id;
    let trashed_id;
    {
        let mut ws = LibraryWorkspace::open(src.path()).expect("open source");
        let normal = ingest_html_with_body(
            &mut ws,
            "https://example.test/articles/linktarget-normal",
            "シンボリック通常記事",
            "通常記事の正規本文。",
            T1,
        );
        normal_id = normal.id.clone();
        let trashed = ingest_html_with_body(
            &mut ws,
            "https://example.test/articles/linktarget-trashed",
            "シンボリックゴミ箱記事",
            "ゴミ箱記事の正規本文。",
            T2,
        );
        trashed_id = trashed.id.clone();
        ws.trash_items(std::slice::from_ref(&trashed.id), T3, "test")
            .expect("trash item");
    }

    let dst = tempdir().expect("dst tempdir");
    copy_restore_tree(src.path(), dst.path(), &src.path().join("state.db"));

    // Model a crafted restored backup: replace both `article.md` payloads with
    // symlinks reaching outside the workspace (fs::copy dereferences symlinks,
    // so the planting happens after the copy, exactly as a faithful `cp -R`
    // style restore would preserve them).
    for id in [&normal_id, &trashed_id] {
        let mut article = None;
        for entry in collect_files(dst.path()).keys() {
            if entry.contains(id.as_str()) && entry.ends_with("article.md") {
                article = Some(dst.path().join(entry));
            }
        }
        let article = article.unwrap_or_else(|| panic!("article.md for {id} must exist"));
        fs::remove_file(&article).expect("remove copied regular file");
        std::os::unix::fs::symlink(&secret_path, &article).expect("plant symlink");
        assert_eq!(
            fs::read_to_string(&article).expect("symlink must resolve"),
            SECRET,
            "non-vacuous precondition: the planted symlink really exposes the secret"
        );
    }

    let ws = LibraryWorkspace::open(dst.path()).expect("open restored");
    for (id, label) in [(&normal_id, "normal"), (&trashed_id, "trashed")] {
        let item = ws.get_item(id).expect("get item").expect("item exists");
        assert!(
            item.body.is_empty(),
            "{label} item body must be empty for a symlinked article.md, got: {:?}",
            item.body
        );
    }
    assert!(
        !query_ids(&ws, "all", "EXTERNALSECRETxyzzy").contains(&normal_id),
        "workspace-external secret must never be indexed for normal search"
    );
    assert!(
        query_ids(&ws, "all", "EXTERNALSECRETxyzzy").is_empty(),
        "workspace-external secret must never appear in normal-nav search at all"
    );
    assert!(
        query_ids(&ws, "trash", "EXTERNALSECRETxyzzy").is_empty(),
        "workspace-external secret must never appear in trash-nav search at all"
    );
    // Non-vacuous index health: the items themselves remain searchable by title.
    assert!(
        query_ids(&ws, "all", "シンボリック通常記事").contains(&normal_id),
        "normal item stays searchable by title after rebuild"
    );
    assert!(
        query_ids(&ws, "trash", "シンボリックゴミ箱記事").contains(&trashed_id),
        "trashed item stays searchable by title after rebuild"
    );
}
