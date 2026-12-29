//! TD-12: link-only quotation files belong to the canonical `quotes/<id>/` layout
//! (02-data-schema.md). Pre-TD-12 workspaces wrote them to the compatibility
//! location `notes/<id>/`; those files must migrate non-destructively and retire
//! without orphaning or destroying user data, while `_note.md` companions stay put.

use std::fs;
use std::path::Path;

use tempfile::tempdir;
use webclip_core::companion::serialize_quotation_markdown;
use webclip_core::model::*;
use webclip_core::workspace::LibraryWorkspace;

const NOW: &str = "2026-12-15T10:00:00Z";
const URL: &str = "https://example.test/td12";

fn ingest_link_only(ws: &mut LibraryWorkspace) -> ClipItem {
    ws.ingest_clip(
        &IngestClipInput {
            title: "TD12対象".into(),
            url: URL.into(),
            format: ClipFormat::Html,
            collection: None,
            tags: None,
            body: None,
            original_html: None,
            excerpt: None,
            size_bytes: None,
            file_name: None,
            asset_token: None,
            link_only: Some(true),
            failure_reason: None,
            duplicate_policy: DuplicatePolicy::Detect,
        },
        NOW,
    )
    .unwrap()
    .item
}

/// Re-ingesting the same URL with real content promotes the link-only item
/// into a full clip (the Phase 1A promotion path).
fn promote_to_full_clip(ws: &mut LibraryWorkspace) -> ClipItem {
    ws.ingest_clip(
        &IngestClipInput {
            title: "TD12対象".into(),
            url: URL.into(),
            format: ClipFormat::Html,
            collection: None,
            tags: None,
            body: Some("昇格後の本文".into()),
            original_html: None,
            excerpt: None,
            size_bytes: None,
            file_name: None,
            asset_token: None,
            link_only: Some(false),
            failure_reason: None,
            duplicate_policy: DuplicatePolicy::Update,
        },
        NOW,
    )
    .unwrap()
    .item
}

fn marker(id: &str, item_id: &str, order: f64, quote: &str, note: Option<&str>) -> Marker {
    Marker {
        id: id.into(),
        item_id: item_id.into(),
        child_id: None,
        order,
        color: MarkerColor::Blue,
        quote: quote.into(),
        note: note.map(str::to_string),
        anchor: String::new(),
        created: NOW.into(),
        manual: Some(true),
    }
}

fn stem_of(item: &ClipItem) -> String {
    item.file_stem.as_deref().unwrap().to_string()
}

fn canonical_quotation(root: &Path, item: &ClipItem) -> std::path::PathBuf {
    root.join("quotes")
        .join(&item.id)
        .join(format!("{}_quotation.md", stem_of(item)))
}

fn legacy_quotation(root: &Path, item: &ClipItem) -> std::path::PathBuf {
    root.join("notes")
        .join(&item.id)
        .join(format!("{}_quotation.md", stem_of(item)))
}

fn note_file(root: &Path, item: &ClipItem) -> std::path::PathBuf {
    root.join("notes")
        .join(&item.id)
        .join(format!("{}_note.md", stem_of(item)))
}

/// Removes every quotation projection so the test can place a deterministic
/// pre-TD-12 legacy file regardless of where the current build writes.
fn reset_quotation_files(root: &Path, item: &ClipItem) {
    for path in [
        canonical_quotation(root, item),
        legacy_quotation(root, item),
    ] {
        if fs::symlink_metadata(&path).is_ok() {
            fs::remove_file(&path).unwrap();
        }
    }
}

fn write_legacy(root: &Path, item: &ClipItem, bytes: &[u8]) {
    let dir = root.join("notes").join(&item.id);
    fs::create_dir_all(&dir).unwrap();
    fs::write(legacy_quotation(root, item), bytes).unwrap();
}

// 1. Link-only marker writes land in `quotes/<id>/`; `notes/<id>/` never gains a
//    `_quotation.md`, while standalone notes keep their `notes/<id>/` placement.
#[test]
fn link_only_markers_write_canonical_quotes_layout() {
    let dir = tempdir().unwrap();
    let mut ws = LibraryWorkspace::open(dir.path()).unwrap();
    let item = ingest_link_only(&mut ws);
    let m1 = marker("m1", &item.id, 10.0, "引用その一", Some("引用内メモ"));
    ws.upsert_marker(&m1).unwrap();

    let canonical = canonical_quotation(dir.path(), &item);
    assert!(
        canonical.is_file(),
        "link-only quotation must be written to quotes/<id>/"
    );
    assert_eq!(
        fs::read_to_string(&canonical).unwrap(),
        serialize_quotation_markdown("TD12対象", std::slice::from_ref(&m1))
    );
    let notes_dir = dir.path().join("notes").join(&item.id);
    let stray = notes_dir
        .read_dir()
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .any(|e| e.file_name().to_string_lossy().ends_with("_quotation.md"))
        })
        .unwrap_or(false);
    assert!(!stray, "notes/<id>/ must not gain a _quotation.md");

    // replace_markers (undo restoration path) writes the same canonical location.
    let m2 = marker("m2", &item.id, 20.0, "引用その二", None);
    ws.replace_markers(&item.id, &[m1.clone(), m2.clone()])
        .unwrap();
    assert_eq!(
        fs::read_to_string(&canonical).unwrap(),
        serialize_quotation_markdown("TD12対象", &[m1.clone(), m2.clone()])
    );

    // Standalone notes keep their notes/<id>/ placement alongside the canonical quote.
    ws.save_note(&item.id, "独立メモ本文").unwrap();
    assert!(note_file(dir.path(), &item).is_file());
    assert!(canonical.is_file());
}

// 2. `ensure_companion_file` migrates a legacy-only quotation byte-for-byte into
//    `quotes/<id>/`, retires the legacy file, and leaves `_note.md` untouched.
#[test]
fn ensure_companion_file_migrates_legacy_quotation_byte_for_byte() {
    let dir = tempdir().unwrap();
    let mut ws = LibraryWorkspace::open(dir.path()).unwrap();
    let item = ingest_link_only(&mut ws);

    let source_markers = vec![
        marker(
            "legacy-q1",
            &item.id,
            10.0,
            "移行される引用",
            Some("引用内メモ保持"),
        ),
        marker("legacy-q2", &item.id, 20.0, "次の引用", None),
    ];
    let legacy_bytes = serialize_quotation_markdown("TD12対象", &source_markers);
    write_legacy(dir.path(), &item, legacy_bytes.as_bytes());
    let note_bytes = "# TD12対象_note\n\nノート本文\n";
    fs::write(note_file(dir.path(), &item), note_bytes).unwrap();

    let resolved = ws.ensure_companion_file(&item.id, "quotation").unwrap();
    let canonical = canonical_quotation(dir.path(), &item);
    assert_eq!(
        resolved, canonical,
        "quotation companion must resolve to quotes/<id>/"
    );
    assert_eq!(
        fs::read(&canonical).unwrap(),
        legacy_bytes.as_bytes(),
        "migration must be byte-for-byte"
    );
    assert!(
        !legacy_quotation(dir.path(), &item).exists(),
        "legacy compatibility file must be retired"
    );
    assert_eq!(
        fs::read_to_string(note_file(dir.path(), &item)).unwrap(),
        note_bytes,
        "_note.md must remain untouched"
    );
    // An empty template must not have replaced the migrated content.
    assert_ne!(
        fs::read_to_string(&canonical).unwrap(),
        format!("# {}_quotation\n\n", "TD12対象")
    );
}

// 3. A marker write with a legacy file present consolidates into `quotes/<id>/`,
//    retires the legacy file, and a later promotion produces no false
//    `.conflict-promotion-` copy while fully preserving quotation content.
#[test]
fn upsert_consolidates_legacy_and_promotion_stays_conflict_free() {
    let dir = tempdir().unwrap();
    let mut ws = LibraryWorkspace::open(dir.path()).unwrap();
    let item = ingest_link_only(&mut ws);
    let m1 = marker("m1", &item.id, 10.0, "統合前の引用", Some("メモ"));
    ws.upsert_marker(&m1).unwrap();

    // Simulate the pre-TD-12 workspace deterministically: state has m1, and the
    // only on-disk projection lives at the compatibility location.
    reset_quotation_files(dir.path(), &item);
    write_legacy(
        dir.path(),
        &item,
        serialize_quotation_markdown("TD12対象", std::slice::from_ref(&m1)).as_bytes(),
    );

    let m2 = marker("m2", &item.id, 20.0, "統合後の引用", None);
    ws.upsert_marker(&m2).unwrap();

    let canonical = canonical_quotation(dir.path(), &item);
    assert!(
        canonical.is_file(),
        "consolidated quotation must live in quotes/<id>/"
    );
    assert_eq!(
        fs::read_to_string(&canonical).unwrap(),
        serialize_quotation_markdown("TD12対象", &[m1.clone(), m2.clone()])
    );
    assert!(
        !legacy_quotation(dir.path(), &item).exists(),
        "legacy compatibility file must be retired after the canonical write"
    );

    // Promote link-only -> full clip and run the open-time rescue.
    assert_eq!(promote_to_full_clip(&mut ws).id, item.id);
    drop(ws);
    let ws = LibraryWorkspace::open(dir.path()).unwrap();
    assert_eq!(
        ws.get_markers(&item.id).unwrap(),
        vec![m1.clone(), m2.clone()],
        "promotion must preserve quotation content exactly"
    );

    let mut conflict_files = Vec::new();
    for entry in walkdir_entries(dir.path()) {
        if entry.contains(".conflict-promotion-") {
            conflict_files.push(entry);
        }
    }
    assert!(
        conflict_files.is_empty(),
        "no false conflict copies may appear: {conflict_files:?}"
    );
}

fn walkdir_entries(root: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in fs::read_dir(&dir).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            if entry.file_type().unwrap().is_dir() {
                stack.push(path);
            } else {
                out.push(path.to_string_lossy().into_owned());
            }
        }
    }
    out
}

// 4. Deleting the final marker removes both the canonical file and legacy
//    residue, while `_note.md` remains untouched.
#[test]
fn delete_last_marker_removes_canonical_and_legacy_residue() {
    let dir = tempdir().unwrap();
    let mut ws = LibraryWorkspace::open(dir.path()).unwrap();
    let item = ingest_link_only(&mut ws);
    let m1 = marker("m1", &item.id, 10.0, "消える引用", None);
    ws.upsert_marker(&m1).unwrap();

    // Migration-crash window: both the canonical file and the legacy file exist.
    let canonical = canonical_quotation(dir.path(), &item);
    fs::create_dir_all(canonical.parent().unwrap()).unwrap();
    fs::write(&canonical, "canonical bytes").unwrap();
    write_legacy(dir.path(), &item, b"legacy bytes");
    let note_bytes = "# TD12対象_note\n\n残るノート\n";
    fs::write(note_file(dir.path(), &item), note_bytes).unwrap();

    ws.delete_marker(&item.id, "m1").unwrap();

    assert!(
        !canonical.exists(),
        "canonical quotation must be removed with the last marker"
    );
    assert!(
        !legacy_quotation(dir.path(), &item).exists(),
        "legacy residue must be removed with the last marker"
    );
    assert_eq!(
        fs::read_to_string(note_file(dir.path(), &item)).unwrap(),
        note_bytes,
        "_note.md must remain untouched"
    );
}

// 5. Symlink escapes: migration/write/delete must never follow workspace-external
//    symlinks — no external destruction, no leakage of outside content.
#[cfg(unix)]
#[test]
fn symlinked_annotation_paths_are_refused_without_external_damage() {
    use std::os::unix::fs::symlink;

    // (a) Legacy dir escapes the workspace: the secret must neither leak into the
    //     canonical file nor be modified or deleted.
    let dir = tempdir().unwrap();
    let mut ws = LibraryWorkspace::open(dir.path()).unwrap();
    let item = ingest_link_only(&mut ws);
    let external = tempdir().unwrap();
    let secret = external
        .path()
        .join(format!("{}_quotation.md", stem_of(&item)));
    fs::write(&secret, b"EXTERNAL-SECRET-BYTES").unwrap();
    fs::create_dir_all(dir.path().join("notes")).unwrap();
    symlink(external.path(), dir.path().join("notes").join(&item.id)).unwrap();

    let _ = ws.ensure_companion_file(&item.id, "quotation");
    assert_eq!(
        fs::read(&secret).unwrap(),
        b"EXTERNAL-SECRET-BYTES",
        "external file must be unmodified"
    );
    let canonical = canonical_quotation(dir.path(), &item);
    if canonical.exists() {
        assert!(
            !fs::read_to_string(&canonical)
                .unwrap()
                .contains("EXTERNAL-SECRET-BYTES"),
            "external content must never leak into the workspace"
        );
    }

    // (b) Canonical dir escapes the workspace: writes must be refused and no file
    //     may appear outside.
    let dir2 = tempdir().unwrap();
    let mut ws2 = LibraryWorkspace::open(dir2.path()).unwrap();
    let item2 = ingest_link_only(&mut ws2);
    let external2 = tempdir().unwrap();
    fs::create_dir_all(dir2.path().join("quotes")).unwrap();
    symlink(external2.path(), dir2.path().join("quotes").join(&item2.id)).unwrap();

    let result = ws2.ensure_companion_file(&item2.id, "quotation");
    assert!(
        result.is_err(),
        "write through a symlinked canonical dir must be refused"
    );
    assert!(
        fs::read_dir(external2.path()).unwrap().next().is_none(),
        "nothing may be written outside the workspace"
    );

    let m1 = marker("m1", &item2.id, 10.0, "引用", None);
    let upsert_result = ws2.upsert_marker(&m1);
    assert!(
        upsert_result.is_err(),
        "marker persistence through a symlinked canonical dir must be refused"
    );
    assert!(
        fs::read_dir(external2.path()).unwrap().next().is_none(),
        "nothing may be written outside the workspace"
    );
}

// 6. Fault injection: when the canonical write into `quotes/<id>/` fails, the
//    existing legacy file must survive byte-identical (never deleted on failure).
#[test]
fn canonical_write_failure_preserves_legacy_quotation() {
    let dir = tempdir().unwrap();
    let mut ws = LibraryWorkspace::open(dir.path()).unwrap();
    let item = ingest_link_only(&mut ws);
    let m1 = marker("m1", &item.id, 10.0, "守られる引用", Some("メモ"));
    ws.upsert_marker(&m1).unwrap();

    reset_quotation_files(dir.path(), &item);
    let legacy_bytes = serialize_quotation_markdown("TD12対象", std::slice::from_ref(&m1));
    write_legacy(dir.path(), &item, legacy_bytes.as_bytes());

    // Make the canonical write fail: `quotes/<id>` exists as a regular file, so
    // the atomic writer cannot create its parent directory. The first upsert may
    // already have created the directory, so clear it before placing the blocker.
    let canonical_dir = dir.path().join("quotes").join(&item.id);
    if canonical_dir.is_dir() {
        fs::remove_dir_all(&canonical_dir).unwrap();
    }
    fs::create_dir_all(dir.path().join("quotes")).unwrap();
    fs::write(&canonical_dir, b"blocker").unwrap();

    let m2 = marker("m2", &item.id, 20.0, "追加分", None);
    let result = ws.upsert_marker(&m2);
    assert!(
        result.is_err(),
        "the canonical write failure must surface as an error"
    );
    assert_eq!(
        fs::read(legacy_quotation(dir.path(), &item)).unwrap(),
        legacy_bytes.as_bytes(),
        "legacy quotation must survive a failed canonical write byte-identical"
    );
}

// Purge: permanently deleting a link-only item removes both `quotes/<id>/` and
// `notes/<id>/` without residue.
#[test]
fn purge_link_only_item_removes_quotes_and_notes_dirs() {
    let dir = tempdir().unwrap();
    let mut ws = LibraryWorkspace::open(dir.path()).unwrap();
    let item = ingest_link_only(&mut ws);
    let m1 = marker("m1", &item.id, 10.0, "パージ対象の引用", None);
    ws.upsert_marker(&m1).unwrap();
    ws.save_note(&item.id, "パージ対象のノート").unwrap();
    assert!(canonical_quotation(dir.path(), &item).is_file());
    assert!(note_file(dir.path(), &item).is_file());

    ws.trash_items(std::slice::from_ref(&item.id), NOW, "viewer")
        .unwrap();
    ws.purge_items(std::slice::from_ref(&item.id)).unwrap();

    assert!(
        !dir.path().join("quotes").join(&item.id).exists(),
        "quotes/<id>/ must be removed without residue"
    );
    assert!(
        !dir.path().join("notes").join(&item.id).exists(),
        "notes/<id>/ must be removed without residue"
    );
}
