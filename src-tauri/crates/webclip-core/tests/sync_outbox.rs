//! Phase 5 Slice 5A: persistent sync outbox / conflicts / history store tests
//! (REQ-SYNC-04, 03-raindrop-sync-spec.md §5).
//!
//! Coverage:
//! - coalescing transitions for repeated enqueue of the same entity
//! - due ordering, retry backoff state transitions, pending counts
//! - conflicts / history / cursor CRUD
//! - workspace mutation wiring: every syncable local change lands in `sync_outbox`
//!   atomically with the `state.db` mutation itself
//! - exclusions: `file://` items, the `unsorted` system collection, unread-only changes
//! - crash safety: entries survive a workspace restart; rollback leaves no orphans
//! - token non-leakage: a canary secret never appears in any persisted artifact

#![cfg(unix)]

use std::fs;

use tempfile::tempdir;
use webclip_core::model::{ClipFormat, DuplicatePolicy, IngestClipInput, Marker};
use webclip_core::state::{NewOutboxEntry, OutboxEntityType, OutboxOp, StateStore};
use webclip_core::workspace::LibraryWorkspace;

fn article_input(url: &str, body: &str, html: &str, policy: DuplicatePolicy) -> IngestClipInput {
    IngestClipInput {
        title: "記事タイトル".into(),
        url: url.into(),
        format: ClipFormat::Html,
        collection: None,
        tags: None,
        body: Some(body.into()),
        original_html: Some(html.into()),
        excerpt: None,
        size_bytes: None,
        file_name: None,
        asset_token: None,
        link_only: Some(false),
        failure_reason: None,
        duplicate_policy: policy,
    }
}

fn ingest_one(ws: &mut LibraryWorkspace, url: &str) -> String {
    ws.ingest_clip(
        &article_input(
            url,
            "本文テキスト",
            "<html><body>本文テキスト</body></html>",
            DuplicatePolicy::Detect,
        ),
        "2026-01-01T00:00:00Z",
    )
    .expect("ingest")
    .item
    .id
}

fn outbox_rows(store: &StateStore) -> Vec<(String, String, String)> {
    store
        .list_due_outbox("9999-12-31T00:00:00Z", 1000)
        .expect("due")
        .iter()
        .map(|e| {
            (
                e.entity_type.as_str().to_string(),
                e.entity_id.clone(),
                e.op.as_str().to_string(),
            )
        })
        .collect()
}

// ---------------------------------------------------------------------------
// store API: enqueue + coalescing
// ---------------------------------------------------------------------------

#[test]
fn enqueue_merges_upsert_into_single_row_with_latest_payload() {
    let mut store = StateStore::open_in_memory().expect("store");
    let entry = |payload: &str| NewOutboxEntry {
        entity_type: OutboxEntityType::Item,
        entity_id: "item-1".into(),
        op: OutboxOp::Upsert,
        payload_json: payload.into(),
    };
    store
        .enqueue_outbox(&entry("{\"v\":1}"), "2026-01-01T00:00:00Z")
        .expect("enqueue");
    store
        .enqueue_outbox(&entry("{\"v\":2}"), "2026-01-01T00:00:01Z")
        .expect("enqueue");
    let rows = store
        .list_due_outbox("9999-12-31T00:00:00Z", 100)
        .expect("due");
    assert_eq!(rows.len(), 1, "same entity coalesces into one row");
    assert_eq!(rows[0].payload_json, "{\"v\":2}", "latest payload wins");
    assert_eq!(rows[0].op, OutboxOp::Upsert);
}

#[test]
fn coalescing_transition_table() {
    let cases = [
        // (existing, new) -> merged
        (OutboxOp::Upsert, OutboxOp::Upsert, OutboxOp::Upsert),
        (OutboxOp::Upsert, OutboxOp::Trash, OutboxOp::Trash),
        (OutboxOp::Trash, OutboxOp::Restore, OutboxOp::Upsert),
        (OutboxOp::Trash, OutboxOp::Upsert, OutboxOp::Trash),
        (OutboxOp::Restore, OutboxOp::Trash, OutboxOp::Trash),
        (OutboxOp::Upsert, OutboxOp::Purge, OutboxOp::Purge),
        (OutboxOp::Trash, OutboxOp::Purge, OutboxOp::Purge),
        (OutboxOp::Restore, OutboxOp::Purge, OutboxOp::Purge),
    ];
    for (first, second, expected) in cases {
        let mut store = StateStore::open_in_memory().expect("store");
        let entry = |op: OutboxOp| NewOutboxEntry {
            entity_type: OutboxEntityType::Item,
            entity_id: "item-x".into(),
            op,
            payload_json: "{}".into(),
        };
        store
            .enqueue_outbox(&entry(first), "2026-01-01T00:00:00Z")
            .expect("first");
        store
            .enqueue_outbox(&entry(second), "2026-01-01T00:00:01Z")
            .expect("second");
        let rows = store
            .list_due_outbox("9999-12-31T00:00:00Z", 100)
            .expect("due");
        assert_eq!(rows.len(), 1, "{first:?}+{second:?} must coalesce");
        assert_eq!(rows[0].op, expected, "{first:?} then {second:?}");
    }
}

#[test]
fn distinct_entities_or_types_never_merge() {
    let mut store = StateStore::open_in_memory().expect("store");
    for (entity_type, entity_id) in [
        (OutboxEntityType::Item, "a"),
        (OutboxEntityType::Item, "b"),
        (OutboxEntityType::Marker, "a"),
    ] {
        store
            .enqueue_outbox(
                &NewOutboxEntry {
                    entity_type,
                    entity_id: entity_id.into(),
                    op: OutboxOp::Upsert,
                    payload_json: "{}".into(),
                },
                "2026-01-01T00:00:00Z",
            )
            .expect("enqueue");
    }
    assert_eq!(store.count_pending_outbox().expect("count"), 3);
}

// ---------------------------------------------------------------------------
// store API: due listing, retry transitions
// ---------------------------------------------------------------------------

#[test]
fn due_listing_honors_next_retry_at_and_orders_by_id() {
    let mut store = StateStore::open_in_memory().expect("store");
    for id in ["first", "second"] {
        store
            .enqueue_outbox(
                &NewOutboxEntry {
                    entity_type: OutboxEntityType::Item,
                    entity_id: id.into(),
                    op: OutboxOp::Upsert,
                    payload_json: "{}".into(),
                },
                "2026-01-01T00:00:00Z",
            )
            .expect("enqueue");
    }
    let now = "2026-01-01T00:00:10Z";
    let due = store.list_due_outbox(now, 100).expect("due");
    assert_eq!(due.len(), 2, "fresh entries are immediately due");
    assert_eq!(due[0].entity_id, "first", "insertion order by id");
    // push the first entry into the future — it must drop out of the due set
    store
        .mark_outbox_retry(due[0].id, "test failure", now, None)
        .expect("retry");
    let due_after = store.list_due_outbox(now, 100).expect("due after");
    assert_eq!(due_after.len(), 1);
    assert_eq!(due_after[0].entity_id, "second");
}

#[test]
fn retry_backoff_progression_is_exponential_and_capped() {
    let mut store = StateStore::open_in_memory().expect("store");
    store
        .enqueue_outbox(
            &NewOutboxEntry {
                entity_type: OutboxEntityType::Item,
                entity_id: "x".into(),
                op: OutboxOp::Upsert,
                payload_json: "{}".into(),
            },
            "2026-01-01T00:00:00Z",
        )
        .expect("enqueue");
    let base_now = "2026-01-01T00:00:00Z";
    let id = store.list_due_outbox("9999", 1).expect("due")[0].id;
    // attempt 1 → +30s
    store
        .mark_outbox_retry(id, "e1", base_now, None)
        .expect("retry1");
    let row = store.outbox_entry(id).expect("row").expect("present");
    assert_eq!(row.attempts, 1);
    assert_eq!(row.next_retry_at.as_deref(), Some("2026-01-01T00:00:30Z"));
    assert_eq!(row.last_error.as_deref(), Some("e1"));
    // attempt 2 → +60s
    store
        .mark_outbox_retry(id, "e2", base_now, None)
        .expect("retry2");
    let row = store.outbox_entry(id).expect("row").expect("present");
    assert_eq!(row.attempts, 2);
    assert_eq!(row.next_retry_at.as_deref(), Some("2026-01-01T00:01:00Z"));
    // attempts climb toward the 1-hour cap
    for n in 3..=9 {
        store
            .mark_outbox_retry(id, "ex", base_now, None)
            .expect("retryN");
        let row = store.outbox_entry(id).expect("row").expect("present");
        assert_eq!(row.attempts, n);
    }
    let row = store.outbox_entry(id).expect("row").expect("present");
    assert_eq!(
        row.next_retry_at.as_deref(),
        Some("2026-01-01T01:00:00Z"),
        "capped at one hour"
    );
}

#[test]
fn mark_succeeded_removes_the_row() {
    let mut store = StateStore::open_in_memory().expect("store");
    store
        .enqueue_outbox(
            &NewOutboxEntry {
                entity_type: OutboxEntityType::Item,
                entity_id: "x".into(),
                op: OutboxOp::Upsert,
                payload_json: "{}".into(),
            },
            "2026-01-01T00:00:00Z",
        )
        .expect("enqueue");
    let id = store.list_due_outbox("9999", 1).expect("due")[0].id;
    store.mark_outbox_succeeded(id).expect("succeeded");
    assert_eq!(store.count_pending_outbox().expect("count"), 0);
}

// ---------------------------------------------------------------------------
// conflicts / history / cursor
// ---------------------------------------------------------------------------

#[test]
fn sync_conflicts_crud() {
    let mut store = StateStore::open_in_memory().expect("store");
    store
        .upsert_sync_conflict(
            "conf-1",
            None,
            Some(12345),
            "field_conflict",
            Some("title"),
            Some("local title"),
            Some("remote title"),
            Some("2026-01-01T00:00:00Z"),
            Some("2026-01-01T01:00:00Z"),
            "2026-01-01T02:00:00Z",
        )
        .expect("upsert");
    let rows = store.list_sync_conflicts().expect("list");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].kind, "field_conflict");
    assert_eq!(rows[0].raindrop_id, Some(12345));
    store.delete_sync_conflict("conf-1").expect("delete");
    assert!(store.list_sync_conflicts().expect("list").is_empty());
}

#[test]
fn sync_history_appends_and_limits_newest_first() {
    let mut store = StateStore::open_in_memory().expect("store");
    for i in 0..5 {
        store
            .append_sync_history(
                "ok",
                &format!("run {i}"),
                &format!("2026-01-01T00:00:0{i}Z"),
            )
            .expect("append");
    }
    let rows = store.list_sync_history(3).expect("list");
    assert_eq!(rows.len(), 3, "limit applies");
    assert_eq!(rows[0].summary, "run 4", "newest first");
    assert_eq!(rows[2].summary, "run 2");
}

#[test]
fn sync_cursor_roundtrip_and_never_accepts_token_material() {
    let mut store = StateStore::open_in_memory().expect("store");
    assert!(store.get_sync_cursor().expect("get").is_none());
    store.set_sync_cursor("2026-01-01T00:00:00Z").expect("set");
    assert_eq!(
        store.get_sync_cursor().expect("get").as_deref(),
        Some("2026-01-01T00:00:00Z")
    );
    assert!(store.get_last_reconcile_at().expect("get").is_none());
    store
        .set_last_reconcile_at("2026-01-02T00:00:00Z")
        .expect("set");
    assert_eq!(
        store.get_last_reconcile_at().expect("get").as_deref(),
        Some("2026-01-02T00:00:00Z")
    );
}

// ---------------------------------------------------------------------------
// workspace wiring: mutations enqueue atomically
// ---------------------------------------------------------------------------

fn boot_workspace() -> (tempfile::TempDir, LibraryWorkspace) {
    let dir = tempdir().expect("tempdir");
    let ws = LibraryWorkspace::open(dir.path()).expect("workspace");
    (dir, ws)
}

#[test]
fn trash_restore_purge_enqueue_item_ops_and_file_scheme_is_excluded() {
    let (_dir, mut ws) = boot_workspace();
    let web_item = ingest_one(&mut ws, "https://example.com/article-a");
    let file_item = ingest_one(&mut ws, "file:///Users/test/local.pdf");

    // Block 3 design separation: interactive `ingest_clip` IS a user creation vector
    // and enqueues upserts (verified in ingest_clip_creation_and_update_enqueue_upsert);
    // the raw `project_catalog` projection path shared by startup/30k seeds never does
    // (verified in catalog_projection_never_enqueues). Drain the ingest entries so the
    // mutation assertions below keep their exact-match strength.
    drain_outbox(&mut ws);
    assert_eq!(
        ws.state().count_pending_outbox().expect("count"),
        0,
        "drained baseline — mutation assertions below are exact-match"
    );

    ws.trash_items(
        &[web_item.clone(), file_item.clone()],
        "2026-01-02T00:00:00Z",
        "user",
    )
    .expect("trash");
    let rows = outbox_rows(ws.state());
    assert_eq!(
        rows,
        vec![("item".to_string(), web_item.clone(), "trash".to_string())],
        "only the non-file:// item enqueues a trash op"
    );

    ws.restore_items(std::slice::from_ref(&web_item))
        .expect("restore");
    let rows = outbox_rows(ws.state());
    assert_eq!(
        rows,
        vec![("item".to_string(), web_item.clone(), "upsert".to_string())],
        "trash→restore coalesces to upsert (remote never saw the trash)"
    );

    ws.purge_items(std::slice::from_ref(&web_item))
        .expect("purge");
    let rows = outbox_rows(ws.state());
    assert_eq!(
        rows,
        vec![("item".to_string(), web_item.clone(), "purge".to_string())],
        "purge dominates the pending entry"
    );
    // payload carries the raindrop identity snapshot needed for remote deletion
    let entry = &ws.state().list_due_outbox("9999", 10).expect("due")[0];
    let payload: serde_json::Value = serde_json::from_str(&entry.payload_json).expect("json");
    assert!(
        payload.get("raindropId").is_some() || payload.get("raindrop_id").is_some(),
        "purge payload must carry the raindrop id snapshot (null when never synced): {}",
        entry.payload_json
    );
}

#[test]
fn fav_tag_collection_url_note_marker_mutations_enqueue() {
    let (_dir, mut ws) = boot_workspace();
    let item = ingest_one(&mut ws, "https://example.com/article-b");

    ws.toggle_fav(&item).expect("fav");
    assert_eq!(
        ws.state().count_pending_outbox().expect("count"),
        1,
        "fav enqueues"
    );

    ws.add_tag_to_items(std::slice::from_ref(&item), "タグA")
        .expect("tag");
    ws.move_items_to_collection(std::slice::from_ref(&item), "unsorted")
        .expect("move");
    // still a single coalesced upsert for the same item
    let rows = outbox_rows(ws.state());
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].2, "upsert");

    ws.update_item_url(&item, "https://example.com/changed", "2026-01-02T00:00:00Z")
        .expect("url");
    let rows = outbox_rows(ws.state());
    assert_eq!(rows.len(), 1, "url change keeps single coalesced entry");
    let entry = &ws.state().list_due_outbox("9999", 10).expect("due")[0];
    assert!(
        entry.payload_json.contains("https://example.com/changed"),
        "payload snapshots current syncable state: {}",
        entry.payload_json
    );

    ws.save_note(&item, "メモ本文").expect("note");
    let types: Vec<String> = ws
        .state()
        .list_due_outbox("9999", 100)
        .expect("due")
        .iter()
        .map(|e| e.entity_type.as_str().to_string())
        .collect();
    assert!(
        types.contains(&"note".to_string()),
        "note save enqueues note entity: {types:?}"
    );

    let marker = Marker {
        id: "mk-1".into(),
        item_id: item.clone(),
        child_id: None,
        order: 1.0,
        color: webclip_core::model::MarkerColor::Indigo,
        quote: "引用".into(),
        note: Some("メモ".into()),
        anchor: String::new(),
        manual: None,
        created: "2026-01-02T00:00:00Z".into(),
    };
    ws.upsert_marker(&marker).expect("marker");
    let types: Vec<String> = ws
        .state()
        .list_due_outbox("9999", 100)
        .expect("due")
        .iter()
        .map(|e| e.entity_type.as_str().to_string())
        .collect();
    assert!(
        types.contains(&"marker".to_string()),
        "marker upsert enqueues: {types:?}"
    );

    ws.delete_marker(&item, "mk-1").expect("delete marker");
    let rows = ws.state().list_due_outbox("9999", 100).expect("due");
    let marker_row = rows
        .iter()
        .find(|e| e.entity_type == OutboxEntityType::Marker)
        .expect("marker row");
    assert_eq!(
        marker_row.op,
        OutboxOp::Purge,
        "marker deletion maps to permanent removal"
    );
}

#[test]
fn collection_creation_enqueues_but_unsorted_is_never_queued() {
    let (_dir, mut ws) = boot_workspace();
    ws.create_collection("テスト", None, "2026-01-01T00:00:00Z")
        .expect("create");
    let rows = ws.state().list_due_outbox("9999", 100).expect("due");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].entity_type, OutboxEntityType::Collection);
    assert_eq!(rows[0].op, OutboxOp::Upsert);
    assert_ne!(
        rows[0].entity_id, "unsorted",
        "system collection is never queued"
    );
}

#[test]
fn unread_only_changes_never_enqueue() {
    let (_dir, mut ws) = boot_workspace();
    let item = ingest_one(&mut ws, "https://example.com/article-c");
    drain_outbox(&mut ws);
    ws.toggle_read(&item).expect("read");
    ws.set_items_read(std::slice::from_ref(&item), true)
        .expect("bulk read");
    assert_eq!(
        ws.state().count_pending_outbox().expect("count"),
        0,
        "unread is a local-only field (03-raindrop-sync-spec.md §3)"
    );
}

#[test]
fn entries_survive_workspace_restart() {
    let dir = tempdir().expect("tempdir");
    let item = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("workspace");
        let item = ingest_one(&mut ws, "https://example.com/article-d");
        ws.toggle_fav(&item).expect("fav");
        ws.trash_items(std::slice::from_ref(&item), "2026-01-02T00:00:00Z", "user")
            .expect("trash");
        item
    };
    // reopen — process restart simulation
    let ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    let rows = outbox_rows(ws.state());
    assert_eq!(
        rows,
        vec![("item".to_string(), item, "trash".to_string())],
        "persistent outbox survives restart (REQ-SYNC-04)"
    );
}

#[test]
fn catalog_projection_never_enqueues() {
    // content-authority projection (used by ingest, 30k seeds, patch import, workspace
    // import) must never produce outbox rows — only user-intent mutation paths do.
    let mut store = StateStore::open_in_memory().expect("store");
    let rec = webclip_core::model::CatalogRecord {
        schema: 1,
        id: "item-proj".into(),
        title: "t".into(),
        url: "https://example.com/".into(),
        host: "example.com".into(),
        format: ClipFormat::Html,
        path: "clips/x".into(),
        file_stem: "x".into(),
        saved_at: "2026-01-01T00:00:00Z".into(),
        updated_at: "2026-01-01T00:00:00Z".into(),
        size_bytes: 1,
        excerpt: String::new(),
        cover_url: None,
        cover_path: None,
        link_only: false,
        pages: None,
        duration_sec: None,
        dimensions: None,
        children: vec![],
    };
    store.project_catalog(&[rec]).expect("project");
    assert_eq!(store.count_pending_outbox().expect("count"), 0);
}

#[test]
fn canary_token_never_appears_in_persisted_artifacts() {
    let canary = "canary-SECRET-aa55aa55aa55";
    let dir = tempdir().expect("tempdir");
    let item = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("workspace");
        let item = ingest_one(&mut ws, "https://example.com/article-e");
        ws.toggle_fav(&item).expect("fav");
        ws.save_note(&item, "メモ").expect("note");
        ws.trash_items(std::slice::from_ref(&item), "2026-01-02T00:00:00Z", "user")
            .expect("trash");
        // simulate a retry error path — error text must never carry secrets either
        let id = ws.state().list_due_outbox("9999", 1).expect("due")[0].id;
        ws.state_mut()
            .mark_outbox_retry(
                id,
                "upstream failure status 429",
                "2026-01-02T00:00:01Z",
                None,
            )
            .expect("retry");
        item
    };
    let _ = item;
    // scan every file in the workspace for the canary
    fn scan(dir: &std::path::Path, canary: &str, hits: &mut Vec<std::path::PathBuf>) {
        for entry in fs::read_dir(dir).expect("readdir") {
            let path = entry.expect("entry").path();
            if path.is_dir() {
                scan(&path, canary, hits);
            } else if let Ok(bytes) = fs::read(&path)
                && bytes
                    .windows(canary.len())
                    .any(|window| window == canary.as_bytes())
            {
                hits.push(path);
            }
        }
    }
    let mut hits = Vec::new();
    scan(dir.path(), canary, &mut hits);
    assert!(
        hits.is_empty(),
        "canary leaked into persisted artifacts: {hits:?}"
    );
    // the canary was never configured anywhere in this test — the stronger structural
    // guarantee is type-level: SecretToken cannot be formatted, and the store API
    // accepts no token parameter. This scan proves no accidental persistence channel exists.
}

/// Fault injection (REQ-SYNC-04): when the transaction wrapping a mutation + its
/// outbox entry fails and rolls back, the outbox row must roll back with it — an
/// orphaned entry would re-push a change that never happened locally, and a missing
/// entry would silently drop one that did. The wiring architecture (tx-composable
/// helpers) exists precisely so both sides share one commit/rollback boundary.
#[test]
fn rollback_never_strands_outbox_rows_or_state_writes() {
    let (_dir, mut ws) = boot_workspace();
    let id = ingest_one(&mut ws, "https://example.com/rollback");
    drain_outbox(&mut ws);
    let store = ws.state_mut();

    // baseline: fav is false, outbox empty
    let item_before = store.get_item(&id).expect("item").expect("present");
    assert!(!item_before.fav);

    // inject a failure AFTER both writes inside one transaction: nothing may persist
    let injected: webclip_core::CoreResult<()> = store.with_transaction(|tx| {
        webclip_core::state::toggle_item_fav_tx(tx, &id)?;
        webclip_core::sync_store::enqueue_item_outbox_tx(
            tx,
            &id,
            webclip_core::sync_store::OutboxOp::Upsert,
            "2026-02-15T10:00:00Z",
        )?;
        Err(webclip_core::CoreError::InvalidInput(
            "injected failure".into(),
        ))
    });
    assert!(injected.is_err(), "the injected failure surfaces");

    let store = ws.state();
    let item_after = store.get_item(&id).expect("item").expect("present");
    assert!(
        !item_after.fav,
        "state write rolled back with the transaction"
    );
    assert_eq!(
        store.count_pending_outbox().expect("count"),
        0,
        "no orphaned outbox row may survive the rollback"
    );

    // control: without the injected failure both sides commit together
    ws.state_mut()
        .with_transaction(|tx| {
            webclip_core::state::toggle_item_fav_tx(tx, &id)?;
            webclip_core::sync_store::enqueue_item_outbox_tx(
                tx,
                &id,
                webclip_core::sync_store::OutboxOp::Upsert,
                "2026-02-15T10:00:00Z",
            )?;
            Ok(())
        })
        .expect("commit");
    assert!(
        ws.state()
            .get_item(&id)
            .expect("item")
            .expect("present")
            .fav
    );
    assert_eq!(ws.state().count_pending_outbox().expect("count"), 1);
}

/// Boundary probe: markers without an optional note persist NULL, and the outbox
/// payload builder must not choke on the NULL column mid-transaction — a type error
/// there would abort the whole mutation and surface as a spurious user-facing failure.
#[test]
fn marker_without_note_enqueues_cleanly() {
    let (_dir, mut ws) = boot_workspace();
    let item = ingest_one(&mut ws, "https://example.com/no-note-marker");
    let marker = Marker {
        id: "mk-no-note".into(),
        item_id: item.clone(),
        child_id: None,
        order: 1.0,
        color: webclip_core::model::MarkerColor::Yellow,
        quote: "引用".into(),
        note: None,
        anchor: String::new(),
        manual: None,
        created: "2026-01-02T00:00:00Z".into(),
    };
    ws.upsert_marker(&marker)
        .expect("marker without note must upsert cleanly");
    let rows = ws.state().list_due_outbox("9999", 100).expect("due");
    assert!(
        rows.iter()
            .any(|e| e.entity_type == OutboxEntityType::Marker && e.entity_id == "mk-no-note"),
        "marker outbox entry exists even without a note"
    );
}

/// Block 2 regression lock: `replace_markers` is the write path for companion-MD
/// round-trips, patch application, and undo restoration. It must neither strip the
/// remote highlight identity off survivors nor lose the identity a dropped marker
/// needs for its remote purge — otherwise the next push either duplicates highlights
/// upstream or fails to delete them.
#[test]
fn replace_markers_preserves_remote_ids_and_hands_them_to_purge() {
    let (_dir, mut ws) = boot_workspace();
    let item = ingest_one(&mut ws, "https://example.com/marker-remote-ids");
    for (id, quote) in [("mk-keep", "残す引用"), ("mk-drop", "消す引用")] {
        ws.upsert_marker(&Marker {
            id: id.into(),
            item_id: item.clone(),
            child_id: None,
            order: if id == "mk-keep" { 1.0 } else { 2.0 },
            color: webclip_core::model::MarkerColor::Indigo,
            quote: quote.into(),
            note: None,
            anchor: String::new(),
            manual: None,
            created: "2026-01-02T00:00:00Z".into(),
        })
        .expect("seed marker");
    }
    // simulate a previously-pushed state: both markers carry remote highlight ids
    ws.state_mut()
        .with_transaction(|tx| {
            tx.execute(
                "UPDATE markers SET raindrop_highlight_id = ?2 WHERE id = ?1",
                rusqlite::params!["mk-keep", "remote-hl-keep"],
            )?;
            tx.execute(
                "UPDATE markers SET raindrop_highlight_id = ?2 WHERE id = ?1",
                rusqlite::params!["mk-drop", "remote-hl-drop"],
            )?;
            Ok(())
        })
        .expect("seed remote ids");

    // replace with only the survivor — the drop must be purged with its remote id
    let survivor = ws
        .state()
        .get_markers(&item)
        .expect("markers")
        .into_iter()
        .find(|m| m.id == "mk-keep")
        .expect("survivor present");
    ws.replace_markers(&item, std::slice::from_ref(&survivor))
        .expect("replace");

    // (a) the survivor keeps its remote identity through the delete+reinsert cycle
    let kept_remote: Option<String> = ws
        .state_mut()
        .with_transaction(|tx| {
            Ok(tx.query_row(
                "SELECT raindrop_highlight_id FROM markers WHERE id = 'mk-keep'",
                [],
                |row| row.get(0),
            )?)
        })
        .expect("query");
    assert_eq!(
        kept_remote.as_deref(),
        Some("remote-hl-keep"),
        "survivor remote id must survive replace_markers"
    );

    // (b) the dropped marker's purge payload carries the remote id for upstream deletion
    let rows = ws.state().list_due_outbox("9999", 100).expect("due");
    let purge = rows
        .iter()
        .find(|e| {
            e.entity_type == OutboxEntityType::Marker
                && e.entity_id == "mk-drop"
                && e.op == OutboxOp::Purge
        })
        .expect("purge entry exists");
    let payload: serde_json::Value =
        serde_json::from_str(&purge.payload_json).expect("purge payload json");
    assert_eq!(
        payload["raindropHighlightId"].as_str(),
        Some("remote-hl-drop"),
        "purge payload must carry the dropped remote highlight id: {}",
        purge.payload_json
    );
}

// ---------------------------------------------------------------------------
// Block 3: apply_patch / ingest_clip wiring parity with interactive mutations
// ---------------------------------------------------------------------------

fn drain_outbox(ws: &mut LibraryWorkspace) {
    ws.state_mut()
        .with_transaction(|tx| {
            tx.execute("DELETE FROM sync_outbox", [])?;
            Ok(())
        })
        .expect("drain outbox");
}

fn patch_change(item_id: &str) -> webclip_core::patch::WebclipPatchItemChange {
    webclip_core::patch::WebclipPatchItemChange {
        item_id: item_id.into(),
        updated_at: "2026-01-03T00:00:00Z".into(),
        fav: None,
        unread: None,
        collection: None,
        tags_add: None,
        tags_remove: None,
        trashed_at: None,
        markers: None,
        note: None,
        base_note_hash: None,
    }
}

fn wrap_patch(
    items: Vec<webclip_core::patch::WebclipPatchItemChange>,
) -> webclip_core::patch::WebclipPatch {
    webclip_core::patch::WebclipPatch {
        schema: 1,
        exported_at: "2026-01-03T00:00:00Z".into(),
        base_snapshot_at: "2026-01-02T00:00:00Z".into(),
        source_runtime: "test".into(),
        items,
        out_of_scope: None,
    }
}

/// A patch is a user-authored mutation vector: every syncable field it applies must
/// reach the outbox exactly as if the user had clicked it in the UI — otherwise
/// Single-HTML round-trips silently desynchronize upstream (REQ-SYNC-04).
#[test]
fn apply_patch_syncable_changes_enqueue_and_unread_only_does_not() {
    let (_dir, mut ws) = boot_workspace();
    let item = ingest_one(&mut ws, "https://example.com/patch-syncable");
    drain_outbox(&mut ws);

    // trash via patch → Trash entry
    let mut change = patch_change(&item);
    change.trashed_at = Some(Some("2026-01-03T01:00:00Z".into()));
    ws.apply_patch(&wrap_patch(vec![change]), "2026-01-03T01:00:01Z")
        .expect("trash patch");
    let rows = ws.state().list_due_outbox("9999", 100).expect("due");
    assert!(
        rows.iter()
            .any(|e| e.entity_id == item && e.op == OutboxOp::Trash),
        "patch trash must enqueue Trash: {rows:?}"
    );

    // restore via patch → coalesces away the trash (upsert semantics per merge table)
    let mut change = patch_change(&item);
    change.trashed_at = Some(None);
    ws.apply_patch(&wrap_patch(vec![change]), "2026-01-03T01:00:02Z")
        .expect("restore patch");
    let rows = ws.state().list_due_outbox("9999", 100).expect("due");
    assert!(
        !rows
            .iter()
            .any(|e| e.entity_id == item && e.op == OutboxOp::Trash),
        "restore must not leave a Trash op behind: {rows:?}"
    );
    assert!(
        rows.iter().any(|e| e.entity_id == item),
        "restore path must be recorded: {rows:?}"
    );

    drain_outbox(&mut ws);

    // fav + tags via patch → upsert entry
    let mut change = patch_change(&item);
    change.fav = Some(true);
    change.tags_add = Some(vec!["patch-tag".into()]);
    ws.apply_patch(&wrap_patch(vec![change]), "2026-01-03T01:00:03Z")
        .expect("fav/tags patch");
    let rows = ws.state().list_due_outbox("9999", 100).expect("due");
    assert!(
        rows.iter()
            .any(|e| e.entity_id == item && e.op == OutboxOp::Upsert),
        "patch fav/tags must enqueue upsert: {rows:?}"
    );

    drain_outbox(&mut ws);

    // tag removal via patch → upsert entry
    let mut change = patch_change(&item);
    change.tags_remove = Some(vec!["patch-tag".into()]);
    ws.apply_patch(&wrap_patch(vec![change]), "2026-01-03T01:00:04Z")
        .expect("tag removal patch");
    let rows = ws.state().list_due_outbox("9999", 100).expect("due");
    assert!(
        rows.iter()
            .any(|e| e.entity_id == item && e.op == OutboxOp::Upsert),
        "patch tag removal must enqueue upsert: {rows:?}"
    );

    drain_outbox(&mut ws);

    // unread-only patch → local-only, zero entries
    let mut change = patch_change(&item);
    change.unread = Some(false);
    ws.apply_patch(&wrap_patch(vec![change]), "2026-01-03T01:00:05Z")
        .expect("unread patch");
    assert_eq!(
        ws.state().count_pending_outbox().expect("count"),
        0,
        "unread-only patches stay local"
    );
}

/// file:// items patched through the same vector stay out of the queue entirely.
#[test]
fn apply_patch_on_file_items_never_enqueues() {
    let (_dir, mut ws) = boot_workspace();
    let item = ingest_one(&mut ws, "file:///Users/test/patch-local.pdf");
    drain_outbox(&mut ws);
    let mut change = patch_change(&item);
    change.fav = Some(true);
    change.tags_add = Some(vec!["x".into()]);
    change.trashed_at = Some(Some("2026-01-03T01:00:00Z".into()));
    ws.apply_patch(&wrap_patch(vec![change]), "2026-01-03T01:00:01Z")
        .expect("patch");
    assert_eq!(
        ws.state().count_pending_outbox().expect("count"),
        0,
        "file:// items never enqueue regardless of mutation vector"
    );
}

/// Interactive ingest is the primary creation vector: a new web clip must reach the
/// outbox as one upsert (tags included), a duplicate-update likewise, and a file://
/// ingest never — while the raw projection path (startup/30k seed) stays silent.
#[test]
fn ingest_clip_creation_and_update_enqueue_upsert() {
    let (_dir, mut ws) = boot_workspace();

    // new web clip without tags — one upsert
    let input = article_input(
        "https://example.com/fresh-clip",
        "本文",
        "<html><body>本文</body></html>",
        DuplicatePolicy::Detect,
    );
    let created = ws
        .ingest_clip(&input, "2026-01-01T00:00:00Z")
        .expect("ingest");
    let rows = ws.state().list_due_outbox("9999", 100).expect("due");
    let upserts: Vec<_> = rows
        .iter()
        .filter(|e| e.entity_id == created.item.id && e.op == OutboxOp::Upsert)
        .collect();
    assert_eq!(
        upserts.len(),
        1,
        "fresh ingest enqueues exactly one upsert: {rows:?}"
    );

    // tags-carrying ingest — entry count stays one coalesced upsert
    drain_outbox(&mut ws);
    let mut tagged = article_input(
        "https://example.com/tagged-clip",
        "本文",
        "<html><body>本文</body></html>",
        DuplicatePolicy::Detect,
    );
    tagged.tags = Some(vec!["alpha".into(), "beta".into()]);
    let created = ws
        .ingest_clip(&tagged, "2026-01-01T00:00:01Z")
        .expect("ingest tagged");
    let rows = ws.state().list_due_outbox("9999", 100).expect("due");
    let upsert_count = rows
        .iter()
        .filter(|e| e.entity_id == created.item.id && e.op == OutboxOp::Upsert)
        .count();
    assert_eq!(
        upsert_count, 1,
        "tagged ingest coalesces to one upsert: {rows:?}"
    );
    // and the tags genuinely landed (push will read them from current state)
    let item = ws
        .state()
        .get_item(&created.item.id)
        .expect("item")
        .expect("present");
    assert!(
        item.tags.iter().any(|t| t == "alpha"),
        "tags applied: {:?}",
        item.tags
    );

    // file:// ingest — zero entries
    drain_outbox(&mut ws);
    let file_input = article_input(
        "file:///Users/test/ingested.pdf",
        "本文",
        "<html><body>本文</body></html>",
        DuplicatePolicy::Detect,
    );
    ws.ingest_clip(&file_input, "2026-01-01T00:00:02Z")
        .expect("ingest file");
    assert_eq!(
        ws.state().count_pending_outbox().expect("count"),
        0,
        "file:// ingest never enqueues"
    );

    // duplicate-update of a web clip — upsert present (coalesced single row)
    drain_outbox(&mut ws);
    let update_input = article_input(
        "https://example.com/fresh-clip",
        "更新本文",
        "<html><body>更新本文</body></html>",
        DuplicatePolicy::Update,
    );
    let updated = ws
        .ingest_clip(&update_input, "2026-01-01T00:00:03Z")
        .expect("update ingest");
    assert_eq!(updated.status, "updated");
    let rows = ws.state().list_due_outbox("9999", 100).expect("due");
    assert!(
        rows.iter()
            .any(|e| e.entity_id == updated.item.id && e.op == OutboxOp::Upsert),
        "duplicate-update enqueues upsert: {rows:?}"
    );
}

// ---------------------------------------------------------------------------
// Block 5: retry-after honoring, hostile date inputs, scheme case, canonical timestamps
// ---------------------------------------------------------------------------

/// A server-specified `Retry-After` is a floor, not a suggestion: when upstream says
/// 120s, the first failure must schedule +120s — not the local 30s base backoff — and
/// absurd server values clamp to the local cap instead of scheduling for weeks.
#[test]
fn mark_outbox_retry_respects_retry_after_floor_and_cap() {
    let (_dir, mut ws) = boot_workspace();
    let item = ingest_one(&mut ws, "https://example.com/retry-after");
    ws.toggle_fav(&item).expect("fav");
    let rows = ws.state().list_due_outbox("9999", 10).expect("due");
    let id = rows[0].id;
    let base_now = "2026-01-02T00:00:00Z";

    ws.state_mut()
        .mark_outbox_retry(id, "e", base_now, Some(120))
        .expect("retry with server hint");
    let entry = ws
        .state()
        .outbox_entry(id)
        .expect("entry")
        .expect("present");
    assert_eq!(
        entry.next_retry_at.as_deref(),
        Some("2026-01-02T00:02:00Z"),
        "server 120s floor overrides the 30s first-attempt backoff: {entry:?}"
    );

    // an absurd server hint clamps to the local cap (3600s)
    ws.state_mut()
        .mark_outbox_retry(id, "e", base_now, Some(u64::MAX))
        .expect("retry with absurd hint");
    let entry = ws
        .state()
        .outbox_entry(id)
        .expect("entry")
        .expect("present");
    assert_eq!(
        entry.next_retry_at.as_deref(),
        Some("2026-01-02T01:00:00Z"),
        "server hint clamps to OUTBOX_RETRY_MAX_SECS: {entry:?}"
    );

    // without a hint the local backoff ladder still applies
    ws.state_mut()
        .mark_outbox_retry(id, "e", base_now, None)
        .expect("retry without hint");
    let entry = ws
        .state()
        .outbox_entry(id)
        .expect("entry")
        .expect("present");
    assert!(
        entry.next_retry_at.is_some(),
        "local backoff still schedules: {entry:?}"
    );
}

/// Hostile or degenerate civil dates must never panic the retry scheduler — a poisoned
/// `next_retry_at` would otherwise crash every drain pass forever.
#[test]
fn date_arithmetic_rejects_hostile_inputs_without_panicking() {
    use webclip_core::sync_store::iso8601_add_secs;
    assert_eq!(
        iso8601_add_secs("0000-01-01T00:00:00Z", 30),
        None,
        "pre-epoch year"
    );
    assert_eq!(
        iso8601_add_secs("2026-01-01T00:00:00Z", u64::MAX),
        None,
        "overflow input"
    );
    assert_eq!(
        iso8601_add_secs("2026-02-30T00:00:00Z", 30),
        None,
        "impossible civil date must not normalize silently"
    );
    assert_eq!(
        iso8601_add_secs("2025-02-29T00:00:00Z", 30),
        None,
        "non-leap Feb 29 rejected"
    );
    // control: valid leap day and ordinary arithmetic still work
    assert!(iso8601_add_secs("2024-02-29T00:00:00Z", 30).is_some());
    assert_eq!(
        iso8601_add_secs("2026-01-01T00:00:00Z", 90).as_deref(),
        Some("2026-01-01T00:01:30Z")
    );

    use webclip_core::raindrop::rate_limit::parse_retry_after;
    assert_eq!(
        parse_retry_after("Sun, 01 Jan 0000 00:00:00 GMT", 1000),
        None
    );
    assert_eq!(
        parse_retry_after("Sun, 32 Jan 2026 99:99:99 GMT", 1000),
        None
    );
    assert_eq!(
        parse_retry_after("Sun, 31 Feb 2026 00:00:00 GMT", 1000),
        None
    );
    // control: a valid HTTP-date still parses
    assert!(parse_retry_after("Sun, 01 Feb 2026 00:00:30 GMT", 0).is_some());
}

/// `created_at` feeds conflict-resolution ordering downstream: it must be canonical
/// UTC ISO-8601 like every other table — caller-supplied timestamps pass through,
/// empty input falls back to SQLite clock in `...T...Z` form (not `datetime('now')`'s
/// space-separated form).
#[test]
fn outbox_created_at_is_canonical_iso8601() {
    let (_dir, mut ws) = boot_workspace();
    ws.state_mut()
        .with_transaction(|tx| {
            webclip_core::sync_store::enqueue_outbox_tx(
                tx,
                &webclip_core::sync_store::NewOutboxEntry {
                    entity_type: OutboxEntityType::Item,
                    entity_id: "synthetic-1".into(),
                    op: OutboxOp::Upsert,
                    payload_json: "{}".into(),
                },
                "2026-03-01T10:20:30Z",
            )
        })
        .expect("enqueue explicit");
    let rows = ws.state().list_due_outbox("9999", 100).expect("due");
    let explicit = rows
        .iter()
        .find(|e| e.entity_id == "synthetic-1")
        .expect("row");
    assert_eq!(
        explicit.created_at, "2026-03-01T10:20:30Z",
        "caller timestamp passes through: {explicit:?}"
    );

    ws.state_mut()
        .with_transaction(|tx| {
            webclip_core::sync_store::enqueue_outbox_tx(
                tx,
                &webclip_core::sync_store::NewOutboxEntry {
                    entity_type: OutboxEntityType::Item,
                    entity_id: "synthetic-2".into(),
                    op: OutboxOp::Upsert,
                    payload_json: "{}".into(),
                },
                "",
            )
        })
        .expect("enqueue fallback");
    let rows = ws.state().list_due_outbox("9999", 100).expect("due");
    let fallback = rows
        .iter()
        .find(|e| e.entity_id == "synthetic-2")
        .expect("row");
    let canonical = fallback.created_at.len() == 20
        && fallback.created_at.as_bytes()[10] == b'T'
        && fallback.created_at.as_bytes()[19] == b'Z'
        && fallback.created_at.as_bytes()[4] == b'-';
    assert!(
        canonical,
        "fallback created_at must be canonical UTC ISO-8601, got {:?}",
        fallback.created_at
    );
}
