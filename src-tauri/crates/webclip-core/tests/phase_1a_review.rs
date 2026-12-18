// Phase 1A: REQ-INGEST-02 / REQ-INSP-03a / REQ-DATA-04 / REQ-DATA-06.
use std::fs;
use tempfile::tempdir;
use webclip_core::companion::serialize_quotation_markdown;
use webclip_core::model::*;
use webclip_core::workspace::LibraryWorkspace;

const NOW: &str = "2026-12-15T10:00:00Z";

fn ingest_with_url(ws: &mut LibraryWorkspace, title: &str, url: &str, link_only: bool) -> ClipItem {
    ws.ingest_clip(
        &IngestClipInput {
            title: title.into(),
            url: url.into(),
            format: ClipFormat::Html,
            collection: None,
            tags: None,
            body: (!link_only).then(|| "Body".to_owned()),
            original_html: None,
            excerpt: None,
            size_bytes: None,
            file_name: None,
            asset_token: None,
            link_only: Some(link_only),
            failure_reason: None,
            duplicate_policy: if link_only {
                DuplicatePolicy::Detect
            } else {
                DuplicatePolicy::Update
            },
        },
        NOW,
    )
    .unwrap()
    .item
}

fn ingest(ws: &mut LibraryWorkspace, link_only: bool) -> ClipItem {
    ingest_with_url(ws, "Review", "https://example.test/review", link_only)
}

fn search_ids(ws: &LibraryWorkspace, term: &str) -> Vec<String> {
    ws.query_items(
        &ListQuery {
            nav: "all".into(),
            search: term.into(),
            sort: SortOption::SavedDesc,
            ..Default::default()
        },
        "2026-12-15",
    )
    .unwrap()
    .into_iter()
    .map(|entry| entry.item.id)
    .collect()
}

fn write_legacy_note(root: &std::path::Path, item: &ClipItem, body: &str) {
    let legacy = root.join("notes").join(&item.id);
    fs::create_dir_all(&legacy).unwrap();
    fs::write(
        legacy.join(format!("{}_note.md", item.file_stem.as_deref().unwrap())),
        body,
    )
    .unwrap();
}

#[test]
fn promotion_preserves_thematic_break_in_inline_note() {
    let dir = tempdir().unwrap();
    let mut ws = LibraryWorkspace::open(dir.path()).unwrap();
    let item = ingest(&mut ws, true);
    ws.upsert_marker(&Marker {
        id: "quote1".into(),
        item_id: item.id.clone(),
        child_id: None,
        order: 10.0,
        color: MarkerColor::Blue,
        quote: "手動引用".into(),
        note: Some("前半\n\n---\n\n後半".into()),
        anchor: String::new(),
        created: NOW.into(),
        manual: Some(true),
    })
    .unwrap();
    let before = ws.get_markers(&item.id).unwrap();
    assert_eq!(before.len(), 1);
    assert_eq!(ingest(&mut ws, false).id, item.id);
    drop(ws);
    let ws = LibraryWorkspace::open(dir.path()).unwrap();
    assert_eq!(ws.get_markers(&item.id).unwrap(), before);
}

#[test]
fn file_only_rescue_preserves_thematic_break_and_real_next_quote_after_later_edit() {
    let dir = tempdir().unwrap();
    let mut ws = LibraryWorkspace::open(dir.path()).unwrap();
    let item = ingest(&mut ws, false);
    let stem = item.file_stem.clone().unwrap();
    drop(ws);

    let source_markers = vec![
        Marker {
            id: "quote-note-break".into(),
            item_id: item.id.clone(),
            child_id: None,
            order: 10.0,
            color: MarkerColor::Blue,
            quote: "水平線を含む引用".into(),
            note: Some("前半\n\n---\n\n後半".into()),
            anchor: "§1".into(),
            created: NOW.into(),
            manual: Some(true),
        },
        Marker {
            id: "real-next-quote".into(),
            item_id: item.id.clone(),
            child_id: None,
            order: 20.0,
            color: MarkerColor::Teal,
            quote: "本物の次の引用".into(),
            note: Some("次の引用メモ".into()),
            anchor: "§2".into(),
            created: NOW.into(),
            manual: Some(true),
        },
    ];
    let legacy = dir.path().join("notes").join(&item.id);
    fs::create_dir_all(&legacy).unwrap();
    fs::write(
        legacy.join(format!("{stem}_quotation.md")),
        serialize_quotation_markdown("Review", &source_markers),
    )
    .unwrap();

    let ws = LibraryWorkspace::open(dir.path()).unwrap();
    assert_eq!(ws.get_markers(&item.id).unwrap(), source_markers);
    drop(ws);

    let mut ws = LibraryWorkspace::open(dir.path()).unwrap();
    let reloaded = ws.get_markers(&item.id).unwrap();
    let mut edited_next = reloaded[1].clone();
    edited_next.note = Some("次の引用メモを編集".into());
    ws.upsert_marker(&edited_next).unwrap();
    drop(ws);

    let ws = LibraryWorkspace::open(dir.path()).unwrap();
    let mut expected = source_markers;
    expected[1] = edited_next;
    assert_eq!(ws.get_markers(&item.id).unwrap(), expected);
}

#[test]
fn file_only_rescue_preserves_fenced_code_example_and_real_next_quote_after_later_edit() {
    let dir = tempdir().unwrap();
    let mut ws = LibraryWorkspace::open(dir.path()).unwrap();
    let item = ingest(&mut ws, false);
    let stem = item.file_stem.clone().unwrap();
    drop(ws);

    let markdown = [
        "# Review_quotation",
        "",
        "> 元の引用",
        "<!-- wc:id=first color=blue order=10 anchor=§1 created=2026-12-15T10:00:00Z manual=1 -->",
        "",
        "コード例:",
        "",
        "```md",
        "---",
        "   > 例",
        "---",
        "```",
        "",
        "---",
        "",
        "> 本物の次の引用",
        "<!-- wc:id=next color=teal order=20 anchor=§2 created=2026-12-15T10:00:00Z manual=1 -->",
        "",
    ]
    .join("\n");
    let legacy = dir.path().join("notes").join(&item.id);
    fs::create_dir_all(&legacy).unwrap();
    fs::write(legacy.join(format!("{stem}_quotation.md")), markdown).unwrap();

    let ws = LibraryWorkspace::open(dir.path()).unwrap();
    let markers = ws.get_markers(&item.id).unwrap();
    assert_eq!(markers.len(), 2);
    assert_eq!(
        markers[0].note.as_deref(),
        Some("コード例:\n\n```md\n---\n   > 例\n---\n```")
    );
    assert_eq!(markers[1].id, "next");
    drop(ws);

    let mut ws = LibraryWorkspace::open(dir.path()).unwrap();
    let mut edited_next = ws.get_markers(&item.id).unwrap()[1].clone();
    edited_next.note = Some("次の引用メモを編集".into());
    ws.upsert_marker(&edited_next).unwrap();
    drop(ws);

    let ws = LibraryWorkspace::open(dir.path()).unwrap();
    let markers = ws.get_markers(&item.id).unwrap();
    assert_eq!(markers.len(), 2);
    assert_eq!(
        markers[0].note.as_deref(),
        Some("コード例:\n\n```md\n---\n   > 例\n---\n```")
    );
    assert_eq!(markers[1].note.as_deref(), Some("次の引用メモを編集"));
}

#[test]
fn restored_clip_can_be_found_by_note_rescued_while_trashed() {
    let dir = tempdir().unwrap();
    let mut ws = LibraryWorkspace::open(dir.path()).unwrap();
    let item = ingest(&mut ws, false);
    ws.trash_items(std::slice::from_ref(&item.id), NOW, "viewer")
        .unwrap();
    drop(ws);
    // Prior-version promotion left its note in the legacy folder.
    let legacy = dir.path().join("notes").join(&item.id);
    fs::create_dir_all(&legacy).unwrap();
    let token = "rescuechecktoken";
    fs::write(
        legacy.join(format!("{}_note.md", item.file_stem.unwrap())),
        token,
    )
    .unwrap();
    let mut ws = LibraryWorkspace::open(dir.path()).unwrap();
    ws.restore_items(std::slice::from_ref(&item.id)).unwrap();
    drop(ws);
    let ws = LibraryWorkspace::open(dir.path()).unwrap();
    assert_eq!(ws.get_note(&item.id).unwrap(), token);
    let results = ws
        .query_items(
            &ListQuery {
                nav: "all".into(),
                search: token.into(),
                sort: SortOption::SavedDesc,
                ..Default::default()
            },
            "2026-12-15",
        )
        .unwrap();
    assert_eq!(
        results
            .into_iter()
            .map(|entry| entry.item.id)
            .collect::<Vec<_>>(),
        vec![item.id]
    );
}

#[test]
fn restore_multiple_clips_updates_index_immediately_and_after_restart() {
    let dir = tempdir().unwrap();
    let mut ws = LibraryWorkspace::open(dir.path()).unwrap();
    let first = ingest_with_url(
        &mut ws,
        "Restore First",
        "https://example.test/restore-first",
        false,
    );
    let second = ingest_with_url(
        &mut ws,
        "Restore Second",
        "https://example.test/restore-second",
        false,
    );
    let untouched = ingest_with_url(
        &mut ws,
        "Restore Untouched",
        "https://example.test/restore-untouched",
        false,
    );
    ws.trash_items(&[first.id.clone(), second.id.clone()], NOW, "viewer")
        .unwrap();
    drop(ws);

    write_legacy_note(dir.path(), &first, "restoretokenalpha");
    write_legacy_note(dir.path(), &second, "restoretokenbeta");

    let mut ws = LibraryWorkspace::open(dir.path()).unwrap();
    ws.restore_items(&[first.id.clone(), second.id.clone()])
        .unwrap();
    assert_eq!(search_ids(&ws, "restoretokenalpha"), vec![first.id.clone()]);
    assert_eq!(search_ids(&ws, "restoretokenbeta"), vec![second.id.clone()]);
    assert!(!search_ids(&ws, "restoretokenalpha").contains(&untouched.id));
    drop(ws);

    let ws = LibraryWorkspace::open(dir.path()).unwrap();
    assert_eq!(ws.get_note(&first.id).unwrap(), "restoretokenalpha");
    assert_eq!(ws.get_note(&second.id).unwrap(), "restoretokenbeta");
    assert_eq!(search_ids(&ws, "restoretokenalpha"), vec![first.id]);
    assert_eq!(search_ids(&ws, "restoretokenbeta"), vec![second.id]);
}

#[test]
fn restore_index_sync_failure_is_returned_and_retry_is_idempotent() {
    let dir = tempdir().unwrap();
    let mut ws = LibraryWorkspace::open(dir.path()).unwrap();
    let item = ingest(&mut ws, false);
    let token = "restoreindextoken";
    ws.save_note(&item.id, token).unwrap();
    ws.index_mut().delete_document(&item.id).unwrap();
    ws.trash_items(std::slice::from_ref(&item.id), NOW, "viewer")
        .unwrap();

    ws.index()
        .connection()
        .execute_batch("BEGIN EXCLUSIVE")
        .unwrap();
    let error = ws
        .restore_items(std::slice::from_ref(&item.id))
        .unwrap_err();
    assert!(
        error.to_string().contains("transaction") || error.to_string().contains("locked"),
        "unexpected error: {error}"
    );
    let still_trashed = ws.get_item(&item.id).unwrap().unwrap();
    assert_eq!(still_trashed.trashed_at.as_deref(), Some(NOW));
    assert_eq!(still_trashed.trashed_by.as_deref(), Some("viewer"));
    ws.index().connection().execute_batch("ROLLBACK").unwrap();

    ws.restore_items(std::slice::from_ref(&item.id)).unwrap();
    assert_eq!(search_ids(&ws, token), vec![item.id.clone()]);
    ws.restore_items(std::slice::from_ref(&item.id)).unwrap();
    assert_eq!(search_ids(&ws, token), vec![item.id]);
}

#[test]
fn restore_unknown_or_already_active_item_does_not_create_search_hit() {
    let dir = tempdir().unwrap();
    let mut ws = LibraryWorkspace::open(dir.path()).unwrap();
    let item = ingest(&mut ws, false);
    ws.restore_items(&["wc-missing".into(), item.id.clone()])
        .unwrap();
    assert!(search_ids(&ws, "restoreindextoken").is_empty());
    assert_eq!(search_ids(&ws, "Review"), vec![item.id]);
}

#[test]
fn file_only_rescue_preserves_indented_code_line_and_indented_external_quote() {
    let dir = tempdir().unwrap();
    let mut ws = LibraryWorkspace::open(dir.path()).unwrap();
    let item = ingest(&mut ws, false);
    let stem = item.file_stem.clone().unwrap();
    drop(ws);

    let markdown = [
        "# Review_quotation",
        "",
        "> 最初の引用",
        "<!-- wc:id=first color=blue order=10 anchor=§1 created=2026-12-15T10:00:00Z manual=1 -->",
        "",
        "設定例:",
        "",
        "    ---",
        "",
        "> 仕様書からの補足",
        "",
        "---",
        "",
        "   > 字下げ外部引用",
        "   > 続き",
        "<!-- wc:id=indented color=teal order=20 anchor=§2 created=2026-12-15T10:00:00Z manual=1 -->",
        "",
    ]
    .join("\n");
    let legacy = dir.path().join("notes").join(&item.id);
    fs::create_dir_all(&legacy).unwrap();
    fs::write(legacy.join(format!("{stem}_quotation.md")), markdown).unwrap();

    let ws = LibraryWorkspace::open(dir.path()).unwrap();
    let markers = ws.get_markers(&item.id).unwrap();
    assert_eq!(markers.len(), 2);
    assert_eq!(markers[0].id, "first");
    assert_eq!(
        markers[0].note.as_deref(),
        Some("設定例:\n\n    ---\n\n> 仕様書からの補足")
    );
    assert_eq!(markers[1].id, "indented");
    assert_eq!(markers[1].quote, "字下げ外部引用\n続き");
    assert_eq!(markers[1].color, MarkerColor::Teal);
    assert_eq!(markers[1].order, 20.0);
}
