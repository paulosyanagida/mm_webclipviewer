//! Slice 1C: lazy patch-baseline correctness (REQ-DUAL-03a/03b).
//!
//! Verifies that `export_patch` emits exact diffs — and only real diffs — when the
//! baseline is captured lazily at first mutation instead of eagerly at workspace open:
//! unchanged items must not be misreported as new, edit-then-revert collapses to no diff,
//! and external note edits are detected through stored baseline hashes with conflict-safe
//! fallback when no stored hash exists.
use tempfile::tempdir;
use webclip_core::model::{ClipFormat, DuplicatePolicy, IngestClipInput, Marker, MarkerColor};
use webclip_core::patch::hash_text_deterministic;
use webclip_core::workspace::LibraryWorkspace;

fn html_input(title: &str, url: &str) -> IngestClipInput {
    IngestClipInput {
        title: title.into(),
        url: url.into(),
        format: ClipFormat::Html,
        collection: None,
        tags: None,
        body: Some(format!("{title} body")),
        original_html: Some(format!("<article><p>{title} body</p></article>")),
        excerpt: None,
        size_bytes: None,
        file_name: None,
        asset_token: None,
        link_only: Some(false),
        failure_reason: None,
        duplicate_policy: DuplicatePolicy::CreateNew,
    }
}

fn seed_item(ws: &mut LibraryWorkspace, title: &str, url: &str) -> String {
    ws.ingest_clip(&html_input(title, url), "2026-12-15T09:00:00Z")
        .expect("seed item")
        .item
        .id
}

fn seed_marker(ws: &mut LibraryWorkspace, item_id: &str, marker_id: &str, quote: &str) {
    ws.upsert_marker(&Marker {
        id: marker_id.into(),
        item_id: item_id.into(),
        child_id: None,
        order: 1.0,
        color: MarkerColor::Blue,
        quote: quote.into(),
        note: None,
        anchor: quote.into(),
        created: "2026-12-15T09:30:00Z".into(),
        manual: None,
    })
    .expect("seed marker");
}

fn note_disk_path(
    root: &std::path::Path,
    ws: &LibraryWorkspace,
    item_id: &str,
) -> std::path::PathBuf {
    let item = ws
        .get_item(item_id)
        .expect("get item")
        .expect("item exists");
    let stem = item
        .file_stem
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or(&item.id);
    if item.path.is_empty() || item.link_only.unwrap_or(false) {
        root.join("notes")
            .join(&item.id)
            .join(format!("{stem}_note.md"))
    } else {
        root.join(&item.path).join(format!("{stem}_note.md"))
    }
}

/// Writes a note file the way an external editor would, bypassing the workspace API.
fn external_write_note(root: &std::path::Path, ws: &LibraryWorkspace, item_id: &str, body: &str) {
    let item = ws
        .get_item(item_id)
        .expect("get item")
        .expect("item exists");
    let path = note_disk_path(root, ws, item_id);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).expect("create note dir");
    }
    let disk = if body.is_empty() {
        format!("# {}_note\n", item.title)
    } else {
        format!("# {}_note\n\n{body}\n", item.title)
    };
    std::fs::write(&path, disk).expect("external note write");
}

#[test]
fn unchanged_library_exports_empty_diff() {
    let dir = tempdir().expect("tempdir");
    let first_id = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        let first = seed_item(&mut ws, "Alpha", "https://example.test/alpha");
        let second = seed_item(&mut ws, "Beta", "https://example.test/beta");
        ws.save_note(&first, "alpha note").expect("note");
        seed_marker(&mut ws, &second, "m-beta", "beta quote");
        first
    };

    let ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    assert!(
        patch.items.is_empty(),
        "unchanged items must not appear as diffs: {:?}",
        patch.items
    );
    let scope = patch.out_of_scope.expect("out of scope");
    assert_eq!(
        scope.new_items, 0,
        "existing item {first_id} misdetected as new"
    );
    assert_eq!(scope.removed_items, 0);
    assert_eq!(scope.content_items, 0);
}

#[test]
fn ingested_item_counts_as_out_of_scope_new_not_change() {
    let dir = tempdir().expect("tempdir");
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        seed_item(&mut ws, "Baseline", "https://example.test/baseline");
    }

    let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    seed_item(&mut ws, "Newcomer", "https://example.test/newcomer");
    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    assert!(patch.items.is_empty());
    assert_eq!(patch.out_of_scope.expect("scope").new_items, 1);
}

#[test]
fn scalar_tag_marker_note_edits_produce_exact_diff() {
    let dir = tempdir().expect("tempdir");
    let item_id = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        let id = seed_item(&mut ws, "Gamma", "https://example.test/gamma");
        ws.save_note(&id, "original note").expect("seed note");
        id
    };

    let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    ws.toggle_fav(&item_id).expect("fav");
    ws.add_tag_to_items(std::slice::from_ref(&item_id), "lazy-tag")
        .expect("tag");
    ws.save_note(&item_id, "edited note").expect("edit note");
    seed_marker(&mut ws, &item_id, "m-gamma", "gamma quote");

    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    assert_eq!(patch.items.len(), 1);
    let change = &patch.items[0];
    assert_eq!(change.item_id, item_id);
    assert_eq!(change.fav, Some(true));
    assert_eq!(
        change.tags_add.as_ref().expect("tags add"),
        &vec!["lazy-tag".to_string()]
    );
    assert_eq!(change.note.as_deref(), Some("edited note"));
    assert_eq!(
        change.base_note_hash.as_deref(),
        Some(hash_text_deterministic("original note").as_str()),
        "base hash must be the session-start note content"
    );
    let markers = change.markers.as_ref().expect("markers diff");
    assert_eq!(markers.len(), 1);
    assert_eq!(markers[0].quote, "gamma quote");
}

#[test]
fn edit_then_revert_produces_no_diff() {
    let dir = tempdir().expect("tempdir");
    let item_id = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        let id = seed_item(&mut ws, "Delta", "https://example.test/delta");
        ws.save_note(&id, "original note").expect("seed note");
        id
    };

    let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    ws.toggle_fav(&item_id).expect("fav on");
    ws.toggle_fav(&item_id).expect("fav off again");
    ws.save_note(&item_id, "temporary edit").expect("edit");
    ws.save_note(&item_id, "original note")
        .expect("revert note");
    seed_marker(&mut ws, &item_id, "m-temp", "temp quote");
    ws.delete_marker(&item_id, "m-temp").expect("remove marker");

    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    assert!(
        patch.items.is_empty(),
        "edit-then-revert must collapse to no diff: {:?}",
        patch.items
    );
}

#[test]
fn trash_and_restore_diffs_are_exact() {
    let dir = tempdir().expect("tempdir");
    let (trashed_id, restored_id) = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        let trashed = seed_item(&mut ws, "TrashMe", "https://example.test/trash-me");
        let restored = seed_item(&mut ws, "RestoreMe", "https://example.test/restore-me");
        (trashed, restored)
    };

    let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    ws.trash_items(
        std::slice::from_ref(&trashed_id),
        "2026-12-15T10:00:00Z",
        "user",
    )
    .expect("trash");
    ws.trash_items(
        std::slice::from_ref(&restored_id),
        "2026-12-15T10:01:00Z",
        "user",
    )
    .expect("trash");
    ws.restore_items(std::slice::from_ref(&restored_id))
        .expect("restore");

    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    assert_eq!(patch.items.len(), 1, "only the still-trashed item diffs");
    let change = &patch.items[0];
    assert_eq!(change.item_id, trashed_id);
    assert_eq!(
        change.trashed_at,
        Some(Some("2026-12-15T10:00:00Z".to_string()))
    );
}

#[test]
fn purged_baseline_item_counts_as_removed() {
    let dir = tempdir().expect("tempdir");
    let purge_id = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        seed_item(&mut ws, "Keep", "https://example.test/keep");
        seed_item(&mut ws, "Purge", "https://example.test/purge")
    };

    let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    ws.purge_items(std::slice::from_ref(&purge_id))
        .expect("purge");
    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    assert!(patch.items.is_empty());
    assert_eq!(patch.out_of_scope.expect("scope").removed_items, 1);
}

#[test]
fn external_note_edit_with_stored_baseline_hash_exports_diff_with_that_base() {
    let dir = tempdir().expect("tempdir");
    let item_id = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        let id = seed_item(&mut ws, "Epsilon", "https://example.test/epsilon");
        // Written through the app: the workspace persists the baseline hash (Slice 1C).
        ws.save_note(&id, "stored baseline note")
            .expect("seed note");
        id
    };

    let ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    external_write_note(dir.path(), &ws, &item_id, "externally edited note");

    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    assert_eq!(
        patch.items.len(),
        1,
        "external edit must be detected: {:?}",
        patch.items
    );
    let change = &patch.items[0];
    assert_eq!(change.note.as_deref(), Some("externally edited note"));
    assert_eq!(
        change.base_note_hash.as_deref(),
        Some(hash_text_deterministic("stored baseline note").as_str()),
        "the stored baseline hash must be used for externally edited notes"
    );
}

#[test]
fn external_note_edit_without_stored_hash_exports_conflict_safe_diff() {
    let dir = tempdir().expect("tempdir");
    let item_id = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        let id = seed_item(&mut ws, "Zeta", "https://example.test/zeta");
        // Legacy note: written on disk directly, never through the app, so no baseline
        // hash is stored anywhere.
        external_write_note(dir.path(), &ws, &id, "legacy note content");
        id
    };

    let ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    external_write_note(dir.path(), &ws, &item_id, "externally overwritten");

    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    assert_eq!(
        patch.items.len(),
        1,
        "external edit must surface: {:?}",
        patch.items
    );
    let change = &patch.items[0];
    assert_eq!(change.note.as_deref(), Some("externally overwritten"));
    assert_eq!(
        change.base_note_hash, None,
        "unknown baseline must stay unknown (conflict-safe) instead of fabricating \
         the post-change hash as the baseline"
    );
}

#[test]
fn externally_created_note_without_stored_hash_also_surfaces_conflict_safe() {
    let dir = tempdir().expect("tempdir");
    let item_id = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        seed_item(&mut ws, "Eta", "https://example.test/eta")
    };

    let ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    // The note file did not exist at all at session start; an external editor creates it.
    external_write_note(dir.path(), &ws, &item_id, "externally created note");

    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    assert_eq!(
        patch.items.len(),
        1,
        "external creation must surface: {:?}",
        patch.items
    );
    let change = &patch.items[0];
    assert_eq!(change.note.as_deref(), Some("externally created note"));
    assert_eq!(change.base_note_hash, None);
}

#[test]
fn ensure_companion_file_does_not_create_phantom_note_diff() {
    let dir = tempdir().expect("tempdir");
    let item_id = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        seed_item(&mut ws, "Theta", "https://example.test/theta")
    };

    let ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    ws.ensure_companion_file(&item_id, "note")
        .expect("ensure companion");

    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    assert!(
        patch.items.is_empty(),
        "ensuring an empty companion file must not produce a phantom diff: {:?}",
        patch.items
    );
}

#[test]
fn in_app_note_edit_after_mid_session_external_edit_uses_stored_baseline() {
    let dir = tempdir().expect("tempdir");
    let item_id = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        let id = seed_item(&mut ws, "Iota", "https://example.test/iota");
        ws.save_note(&id, "v1 note").expect("seed note");
        id
    };

    let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    // External editor rewrites the file mid-session before the first in-app edit.
    external_write_note(dir.path(), &ws, &item_id, "external mid-session edit");
    ws.save_note(&item_id, "in-app final note")
        .expect("in-app edit");

    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    assert_eq!(patch.items.len(), 1);
    let change = &patch.items[0];
    assert_eq!(change.note.as_deref(), Some("in-app final note"));
    assert_eq!(
        change.base_note_hash.as_deref(),
        Some(hash_text_deterministic("v1 note").as_str()),
        "the stored baseline hash approximates the session-start content when an external \
         edit obscures the file before the first in-app mutation"
    );
}

#[test]
fn ensure_then_first_save_uses_empty_baseline_hash_not_unknown() {
    let dir = tempdir().expect("tempdir");
    let item_id = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        seed_item(&mut ws, "Kappa", "https://example.test/kappa")
    };

    let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    // Typical UI flow: the editor ensures the companion file first, then saves content.
    ws.ensure_companion_file(&item_id, "note").expect("ensure");
    ws.save_note(&item_id, "first real note").expect("save");

    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    assert_eq!(patch.items.len(), 1);
    let change = &patch.items[0];
    assert_eq!(change.note.as_deref(), Some("first real note"));
    assert_eq!(
        change.base_note_hash.as_deref(),
        Some(hash_text_deterministic("").as_str()),
        "app-ensured empty companions must yield the empty baseline hash, not Unknown"
    );
}

#[test]
fn v1_database_upgrades_to_v2_and_preserves_items() {
    let dir = tempdir().expect("tempdir");
    let item_id = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        let id = seed_item(&mut ws, "Mu", "https://example.test/mu");
        ws.save_note(&id, "upgrade probe").expect("note");
        id
    };

    // Simulate a pre-Slice-1C database: drop the v2 column and roll back user_version.
    {
        let ws = LibraryWorkspace::open(dir.path()).expect("reopen");
        ws.state()
            .connection()
            .execute_batch("ALTER TABLE items DROP COLUMN note_hash;\nALTER TABLE items DROP COLUMN note_file_size;\nALTER TABLE items DROP COLUMN note_file_mtime_ns;\nPRAGMA user_version = 1;")
            .expect("simulate v1 database");
    }

    // Reopening must re-apply the v2 migration without losing rows, and the workspace
    // must stay fully functional for the lazy-baseline machinery.
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open after simulated v1");
    assert_eq!(ws.state().schema_version().expect("version"), 3);
    ws.save_note(&item_id, "post-upgrade note")
        .expect("save after upgrade");
    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    assert_eq!(patch.items.len(), 1);
    assert_eq!(patch.items[0].note.as_deref(), Some("post-upgrade note"));
}

/// Strips the persisted file-state triple so the item looks exactly like a pre-feature
/// (v1) library note: `has_note` is set in the DB but the app never recorded a hash.
fn strip_note_meta_to_legacy(ws: &LibraryWorkspace, item_id: &str) {
    ws.state()
        .connection()
        .execute(
            "UPDATE items SET note_hash = NULL, note_file_size = NULL, note_file_mtime_ns = NULL WHERE id = ?1",
            rusqlite::params![item_id],
        )
        .expect("strip note meta");
}

#[test]
fn unchanged_legacy_note_without_stored_triple_produces_no_diff() {
    let dir = tempdir().expect("tempdir");
    let item_id = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        let id = seed_item(&mut ws, "Zeta", "https://example.test/zeta");
        ws.save_note(&id, "legacy note written before the feature")
            .expect("save legacy note");
        strip_note_meta_to_legacy(&ws, &id);
        id
    };
    // Backdate-style separation: the legacy file predates the next session by far more
    // than the coarse-tick safety margin, so it is definitionally unchanged.
    std::thread::sleep(std::time::Duration::from_millis(60));

    let ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    assert!(
        patch.items.iter().all(|change| change.item_id != item_id),
        "unchanged legacy note must not phantom as a diff: {:?}",
        patch.items
    );
    assert_eq!(
        ws.note_file_read_count(),
        0,
        "unchanged legacy note must be skipped by mtime margin, not read"
    );
}

#[test]
fn externally_modified_legacy_note_without_stored_triple_is_conflict_safe() {
    let dir = tempdir().expect("tempdir");
    let item_id = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        let id = seed_item(&mut ws, "Theta", "https://example.test/theta");
        ws.save_note(&id, "legacy note original content")
            .expect("save legacy note");
        strip_note_meta_to_legacy(&ws, &id);
        id
    };

    let ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    external_write_note(dir.path(), &ws, &item_id, "legacy note edited externally");

    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    let change = patch
        .items
        .iter()
        .find(|change| change.item_id == item_id)
        .expect("legacy external edit must surface even on coarse-tick filesystems");
    assert_eq!(
        change.note.as_deref(),
        Some("legacy note edited externally")
    );
    assert_eq!(
        change.base_note_hash, None,
        "no stored hash exists for legacy notes: conflict-safe base"
    );
}

#[test]
fn pre_session_external_edit_of_managed_note_becomes_session_baseline() {
    // Item 1: an external edit that happened BEFORE the session started is the true
    // session-start baseline — the in-app edit must diff against the disk content, not
    // the stale stored hash.
    let dir = tempdir().expect("tempdir");
    let item_id = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        let id = seed_item(&mut ws, "Iota", "https://example.test/iota");
        ws.save_note(&id, "app written original")
            .expect("save note");
        id
    };
    // External editor rewrites the note between sessions (pre-session from the next
    // session's perspective).
    {
        let ws = LibraryWorkspace::open(dir.path()).expect("probe open for path");
        external_write_note(
            dir.path(),
            &ws,
            &item_id,
            "externally rewritten before session",
        );
    }
    std::thread::sleep(std::time::Duration::from_millis(60));

    let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    ws.save_note(&item_id, "in-app edit after pre-session external rewrite")
        .expect("in-app save");
    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    let change = patch
        .items
        .iter()
        .find(|change| change.item_id == item_id)
        .expect("in-app edit must produce a diff");
    assert_eq!(
        change.base_note_hash.as_deref(),
        Some(hash_text_deterministic("externally rewritten before session").as_str()),
        "pre-session external content is the true session-start baseline"
    );
}

#[test]
fn external_deletion_survives_check_external_note_change_rewrite() {
    // Item 2: after the UI-side re-read rewrites `has_note` to false, the externally
    // deleted legacy note must still surface as a deletion diff.
    let dir = tempdir().expect("tempdir");
    let item_id = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        let id = seed_item(&mut ws, "Kappa", "https://example.test/kappa");
        ws.save_note(&id, "legacy note content").expect("save note");
        strip_note_meta_to_legacy(&ws, &id);
        id
    };
    std::thread::sleep(std::time::Duration::from_millis(60));

    let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    // External editor deletes the file; the UI-side re-read observes it.
    let note_path = note_disk_path(dir.path(), &ws, &item_id);
    std::fs::remove_file(&note_path).expect("external delete");
    let last_hash = hash_text_deterministic("legacy note content");
    let change = ws
        .check_external_note_change(&item_id, &last_hash)
        .expect("external re-read");
    assert!(change.changed, "deletion must be observed as a change");

    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    let diff = patch
        .items
        .iter()
        .find(|change| change.item_id == item_id)
        .expect("external deletion must survive the has_note rewrite");
    assert_eq!(diff.note.as_deref(), Some(""));
    assert_eq!(
        diff.base_note_hash, None,
        "legacy note has no stored hash: conflict-safe deletion"
    );
}

#[test]
fn v2_origin_managed_note_external_deletion_is_detected() {
    // Item 5: v2-era rows carry a note hash but NULL size/mtime. Externally deleting the
    // file must still converge both sides, using the startup has_note as the anchor.
    let dir = tempdir().expect("tempdir");
    let (item_id, original_hash) = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        let id = seed_item(&mut ws, "Lambda", "https://example.test/lambda");
        ws.save_note(&id, "v2 era note content").expect("save note");
        let hash = hash_text_deterministic("v2 era note content");
        // Simulate a v2-upgraded row: hash present, size/mtime unknown.
        ws.state()
            .connection()
            .execute(
                "UPDATE items SET note_file_size = NULL, note_file_mtime_ns = NULL WHERE id = ?1",
                rusqlite::params![id],
            )
            .expect("simulate v2 row");
        (id, hash)
    };

    let ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    let note_path = note_disk_path(dir.path(), &ws, &item_id);
    std::fs::remove_file(&note_path).expect("external delete");

    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    let diff = patch
        .items
        .iter()
        .find(|change| change.item_id == item_id)
        .expect("v2-origin external deletion must be detected");
    assert_eq!(diff.note.as_deref(), Some(""));
    assert_eq!(diff.base_note_hash.as_deref(), Some(original_hash.as_str()));
}

#[test]
fn ensure_companion_recreation_preserves_original_baseline_hash() {
    // Item 6: recreating an empty companion after an external deletion must not rebase
    // the original content onto an empty baseline hash.
    let dir = tempdir().expect("tempdir");
    let (item_id, original_hash) = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        let id = seed_item(&mut ws, "Mu", "https://example.test/mu");
        ws.save_note(&id, "original note before deletion")
            .expect("save note");
        (id, hash_text_deterministic("original note before deletion"))
    };

    let ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    let note_path = note_disk_path(dir.path(), &ws, &item_id);
    std::fs::remove_file(&note_path).expect("external delete");
    ws.ensure_companion_file(&item_id, "note")
        .expect("recreate empty companion");

    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    let diff = patch
        .items
        .iter()
        .find(|change| change.item_id == item_id)
        .expect("deletion+recreation must still diff against the original baseline");
    assert_eq!(
        diff.base_note_hash.as_deref(),
        Some(original_hash.as_str()),
        "the original stored hash is the conflict anchor, not the empty hash"
    );
}

#[test]
fn state_mut_marker_writes_still_produce_exact_diffs() {
    // Item 8: direct SQL marker writes through `state_mut` bypass workspace hooks, so
    // state_mut itself must baseline markers before exposing raw access.
    let dir = tempdir().expect("tempdir");
    let item_id = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        seed_item(&mut ws, "Nu", "https://example.test/nu")
    };

    let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    ws.state_mut()
        .connection()
        .execute(
            "INSERT INTO markers (id, item_id, child_id, sort_order, color, quote, note, anchor_kind, anchor_json, manual, created_at, updated_at)
             VALUES ('m-direct', ?1, NULL, 10.0, 'blue', 'direct sql quote', '', 'manual', '{}', 1, '2026-12-15T10:00:00Z', '2026-12-15T10:00:00Z')",
            rusqlite::params![item_id],
        )
        .expect("direct marker insert");

    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    let diff = patch
        .items
        .iter()
        .find(|change| change.item_id == item_id)
        .expect("direct SQL marker write must surface as a diff");
    let markers = diff.markers.as_ref().expect("markers diff present");
    assert_eq!(markers.len(), 1);
    assert_eq!(markers[0].quote, "direct sql quote");
}

#[test]
fn pre_session_unmanaged_note_file_is_not_reemitted() {
    // Item 9: a note file that has been sitting unmanaged since before the session (the
    // database never recorded it) is baseline reality, not a session change.
    let dir = tempdir().expect("tempdir");
    let item_id = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        seed_item(&mut ws, "Xi", "https://example.test/xi")
    };
    // External editor created the note BEFORE this session starts.
    {
        let ws = LibraryWorkspace::open(dir.path()).expect("probe open for path");
        external_write_note(dir.path(), &ws, &item_id, "pre-session unmanaged note");
    }
    std::thread::sleep(std::time::Duration::from_millis(60));

    let ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    assert!(
        patch.items.iter().all(|change| change.item_id != item_id),
        "pre-session unmanaged file must not be emitted: {:?}",
        patch.items
    );
}

fn ingest_link_only(ws: &mut LibraryWorkspace, title: &str, url: &str, link_only: bool) -> String {
    let mut input = html_input(title, url);
    input.link_only = Some(link_only);
    input.duplicate_policy = if link_only {
        input.body = None;
        input.original_html = None;
        DuplicatePolicy::Detect
    } else {
        DuplicatePolicy::Update
    };
    ws.ingest_clip(&input, "2026-12-15T09:00:00Z")
        .expect("ingest")
        .item
        .id
}

fn find_files_with_suffix(root: &std::path::Path, suffix: &str) -> Vec<std::path::PathBuf> {
    let mut out = Vec::new();
    fn walk(dir: &std::path::Path, suffix: &str, out: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(&path, suffix, out);
            } else if path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.ends_with(suffix))
            {
                out.push(path);
            }
        }
    }
    walk(root, suffix, &mut out);
    out
}

#[test]
fn promotion_move_of_unchanged_note_produces_no_note_diff() {
    // Item 4 verification: a note merely MOVED by promotion is byte-identical content —
    // the exact file-state triple persisted at the projection sync must keep it diff-free.
    let dir = tempdir().expect("tempdir");
    let item_id = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        let id = ingest_link_only(&mut ws, "Omicron", "https://example.test/omicron", true);
        ws.save_note(&id, "note that will be moved by promotion")
            .expect("save note");
        id
    };

    let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    // Mid-session promotion: re-ingesting the same URL as a full clip promotes the
    // link-only item and moves its annotations into the clip directory.
    let promoted = ingest_link_only(&mut ws, "Omicron", "https://example.test/omicron", false);
    assert_eq!(promoted, item_id, "re-ingest promotes the same item");

    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    if let Some(change) = patch.items.iter().find(|change| change.item_id == item_id) {
        assert!(
            change.note.is_none(),
            "moved-but-unchanged note must not phantom as a diff: {:?}",
            change.note
        );
    }
    let note = ws.get_note(&item_id).expect("note still readable");
    assert_eq!(note, "note that will be moved by promotion");
}

#[test]
fn promotion_adoption_of_divergent_quotation_produces_marker_diff() {
    // Item 3: runtime promotion replaces marker SQL state through the adoption path —
    // the pre-adoption baseline must be captured or export would silently drop it.
    let dir = tempdir().expect("tempdir");
    let item_id = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open seed session");
        let id = ingest_link_only(&mut ws, "Pi", "https://example.test/pi", true);
        ws.upsert_marker(&Marker {
            id: "q1".into(),
            item_id: id.clone(),
            child_id: None,
            order: 10.0,
            color: MarkerColor::Blue,
            quote: "quote-alpha-original".into(),
            note: None,
            anchor: String::new(),
            created: "2026-12-15T09:00:00Z".into(),
            manual: Some(true),
        })
        .expect("seed marker");
        id
    };

    let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    // Mid-session external divergence: rewrite the legacy quotation file's quote text.
    let quotation_files = find_files_with_suffix(dir.path(), "_quotation.md");
    assert_eq!(quotation_files.len(), 1, "one legacy quotation file");
    let legacy = &quotation_files[0];
    let content = std::fs::read_to_string(legacy).expect("read quotation file");
    assert!(content.contains("quote-alpha-original"));
    std::fs::write(
        legacy,
        content.replace("quote-alpha-original", "quote-bravo-external"),
    )
    .expect("diverge quotation file");

    // Promote mid-session: adoption must replace SQL marker state with the file content.
    let promoted = ingest_link_only(&mut ws, "Pi", "https://example.test/pi", false);
    assert_eq!(promoted, item_id);
    assert!(
        ws.get_markers(&item_id)
            .expect("markers")
            .iter()
            .any(|marker| marker.quote.contains("quote-bravo-external")),
        "adoption must import the divergent quotation"
    );

    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    let change = patch
        .items
        .iter()
        .find(|change| change.item_id == item_id)
        .expect("promotion-time marker replacement must surface as a diff");
    let markers = change.markers.as_ref().expect("markers diff present");
    assert!(
        markers
            .iter()
            .any(|marker| marker.quote.contains("quote-bravo-external")),
        "diff must carry the adopted marker state: {:?}",
        markers
    );
}
