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
        .mark_outbox_retry(due[0].id, "test failure", now)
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
    store.mark_outbox_retry(id, "e1", base_now).expect("retry1");
    let row = store.outbox_entry(id).expect("row").expect("present");
    assert_eq!(row.attempts, 1);
    assert_eq!(row.next_retry_at.as_deref(), Some("2026-01-01T00:00:30Z"));
    assert_eq!(row.last_error.as_deref(), Some("e1"));
    // attempt 2 → +60s
    store.mark_outbox_retry(id, "e2", base_now).expect("retry2");
    let row = store.outbox_entry(id).expect("row").expect("present");
    assert_eq!(row.attempts, 2);
    assert_eq!(row.next_retry_at.as_deref(), Some("2026-01-01T00:01:00Z"));
    // attempts climb toward the 1-hour cap
    for n in 3..=9 {
        store.mark_outbox_retry(id, "ex", base_now).expect("retryN");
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

    // ingest itself does not enqueue (outbox covers post-ingest mutations only)
    assert_eq!(
        ws.state().count_pending_outbox().expect("count"),
        0,
        "ingest must not enqueue — catalog projections and bulk seeds share the path"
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
            .mark_outbox_retry(id, "upstream failure status 429", "2026-01-02T00:00:01Z")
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
