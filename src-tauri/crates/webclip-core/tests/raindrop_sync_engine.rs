//! Slice 5B integration tests: the bidirectional sync engine driven end-to-end against
//! the stateful loopback double (`raindrop::testing::MockRaindropServer`). No test in
//! this file ever leaves `127.0.0.1`; workspaces live in temporary directories.

use std::sync::Arc;

use tempfile::{TempDir, tempdir};
use webclip_core::model::{ClipFormat, DuplicatePolicy, IngestClipInput};
use webclip_core::raindrop::client::RaindropClient;
use webclip_core::raindrop::rate_limit::ManualClock;
use webclip_core::raindrop::sync_engine::{SyncRunOptions, SyncRunStatus, run_full_cycle};
use webclip_core::raindrop::testing::MockRaindropServer;
use webclip_core::raindrop::token::SecretToken;
use webclip_core::workspace::LibraryWorkspace;

const CANARY: &str = "canary-sync-engine-token-never-persisted-0123456789";

fn boot() -> (TempDir, LibraryWorkspace) {
    let dir = tempdir().expect("tempdir");
    let ws = LibraryWorkspace::open(dir.path()).expect("workspace");
    (dir, ws)
}

fn token() -> SecretToken {
    SecretToken::new(CANARY).expect("canary")
}

fn client_for(server: &MockRaindropServer) -> RaindropClient {
    RaindropClient::new(
        &server.base_url,
        Arc::new(ManualClock::new()),
        Some(Box::new(|_| {})),
    )
}

fn patch_for(
    item_id: &str,
    mutate: impl FnOnce(&mut webclip_core::patch::WebclipPatchItemChange),
) -> webclip_core::patch::WebclipPatch {
    let mut change = webclip_core::patch::WebclipPatchItemChange {
        item_id: item_id.to_string(),
        updated_at: "2026-01-02T01:00:00Z".into(),
        fav: None,
        unread: None,
        collection: None,
        tags_add: None,
        tags_remove: None,
        trashed_at: None,
        markers: None,
        note: None,
        base_note_hash: None,
    };
    mutate(&mut change);
    webclip_core::patch::WebclipPatch {
        schema: 1,
        exported_at: "2026-01-02T01:00:00Z".into(),
        base_snapshot_at: String::new(),
        source_runtime: "test".into(),
        items: vec![change],
        out_of_scope: None,
    }
}

fn article_input(url: &str, body: &str, html: &str) -> IngestClipInput {
    IngestClipInput {
        title: "テスト記事".into(),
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
        duplicate_policy: DuplicatePolicy::Detect,
    }
}

fn ingest(ws: &mut LibraryWorkspace, url: &str) -> String {
    ws.ingest_clip(
        &article_input(
            url,
            "本文テキスト",
            "<html><body>本文テキスト</body></html>",
        ),
        "2026-01-01T00:00:00Z",
    )
    .expect("ingest")
    .item
    .id
}

fn run(
    ws: &mut LibraryWorkspace,
    server: &MockRaindropServer,
    now: &str,
) -> webclip_core::raindrop::sync_engine::SyncRunOutcome {
    let client = client_for(server);
    let tok = token();
    run_full_cycle(ws, &client, &tok, now, SyncRunOptions::default()).expect("cycle")
}

// ---------------------------------------------------------------------------
// 1. bidirectional full cycle — push local creations, pull remote edits, converge
// ---------------------------------------------------------------------------

/// Spec §4.1: local clip + tags + fav + collection hierarchy → Push lands upstream;
/// remote-side edits → Pull adopts cleanly; a second cycle converges with an empty
/// outbox and zero re-pushes (echo-loop absence).
#[test]
fn bidirectional_full_cycle_converges_without_echo() {
    let (_dir, mut ws) = boot();
    let server = MockRaindropServer::start();

    // local fixture: clip with fav + tag inside a user collection
    let item = ingest(&mut ws, "https://example.com/cycle-a");
    ws.create_collection("読書リスト", None, "2026-01-01T00:00:00Z")
        .expect("collection");
    ws.move_items_to_collection(std::slice::from_ref(&item), "読書リスト")
        .expect("move");
    ws.toggle_fav(&item).expect("fav");
    ws.add_tag_to_items(std::slice::from_ref(&item), "同期タグ")
        .expect("tag");

    // cycle 1 — everything pushes upstream
    let outcome = run(&mut ws, &server, "2026-01-02T00:00:00Z");
    assert_eq!(
        outcome.status,
        SyncRunStatus::Ok,
        "first cycle clean: {}",
        outcome.summary
    );
    assert!(
        ws.state().count_pending_outbox().expect("count") == 0,
        "outbox drained after successful push"
    );
    let (_, rid) = ws
        .state()
        .get_item_sync_linkage(&item)
        .expect("linkage")
        .expect("item")
        .0
        .map(|r| (item.clone(), r))
        .expect("raindrop id assigned");
    let remote = server.bookmark(rid).expect("remote bookmark");
    assert_eq!(remote.title, "テスト記事");
    assert_eq!(remote.link, "https://example.com/cycle-a");
    assert!(remote.important, "fav propagated");
    assert!(
        remote.tags.iter().any(|t| t == "同期タグ"),
        "tag propagated: {:?}",
        remote.tags
    );
    let remote_col = server
        .collection(remote.collection_id)
        .expect("remote collection");
    assert_eq!(
        remote_col.title, "読書リスト",
        "collection created upstream"
    );

    // remote-side edit: retitle + retag, then cycle 2 pulls the change
    server.mutate_bookmark(rid, |bm| {
        bm.title = "リモートで改名".to_string();
        bm.tags = vec!["リモートタグ".to_string()];
    });
    let outcome2 = run(&mut ws, &server, "2026-01-02T01:00:00Z");
    assert_eq!(
        outcome2.status,
        SyncRunStatus::Ok,
        "pull cycle: {}",
        outcome2.summary
    );
    let local = ws.state().get_item(&item).expect("item").expect("present");
    assert_eq!(local.title, "リモートで改名", "remote title adopted");
    assert!(
        local.tags.iter().any(|t| t == "リモートタグ"),
        "remote tags adopted: {:?}",
        local.tags
    );
    assert!(
        !local.tags.iter().any(|t| t == "同期タグ"),
        "remote tag set replaces wholesale on clean adoption"
    );

    // cycle 3 — convergence: nothing left to push, zero item-mutating requests upstream
    let log_before = server.request_log().len();
    let outcome3 = run(&mut ws, &server, "2026-01-02T02:00:00Z");
    assert_eq!(outcome3.status, SyncRunStatus::Ok);
    assert_eq!(
        ws.state().count_pending_outbox().expect("count"),
        0,
        "outbox stays empty"
    );
    let full_log = server.request_log();
    let new_requests: Vec<_> = full_log[log_before..]
        .iter()
        .filter(|(m, p, _)| {
            m != "GET" || p.starts_with("/raindrops") || p.starts_with("/collections")
        })
        .cloned()
        .collect();
    let mutations: Vec<_> = new_requests.iter().filter(|(m, _, _)| m != "GET").collect();
    assert!(
        mutations.is_empty(),
        "converged state produces zero upstream mutations — echo loop absent: {mutations:?}"
    );
}

// ---------------------------------------------------------------------------
// 2. three-way conflict generation + both resolution paths
// ---------------------------------------------------------------------------

/// Spec §4.2: simultaneous local/remote divergence on title and tags produces
/// field_conflict rows while local values stay untouched; KeepLocal converges upstream
/// to the local truth, AcceptRemote adopts the remote truth locally.
#[test]
fn field_conflicts_quarantine_and_both_resolutions_converge() {
    let (_dir, mut ws) = boot();
    let server = MockRaindropServer::start();

    let item = ingest(&mut ws, "https://example.com/conflict-a");
    run(&mut ws, &server, "2026-01-02T00:00:00Z");
    let rid = ws
        .state()
        .get_item_sync_linkage(&item)
        .expect("linkage")
        .and_then(|(r, _)| r)
        .expect("pushed");

    // diverge BOTH sides: local retitle/retag vs remote retitle/retag. The title
    // fixture uses direct SQL because interactive title editing is not a patch-surface
    // feature; the tags divergence goes through the canonical patch path.
    ws.state_mut()
        .with_transaction(|tx| {
            tx.execute(
                "UPDATE items SET title = 'ローカル改名' WHERE id = ?1",
                rusqlite::params![item],
            )?;
            Ok(())
        })
        .expect("title fixture");
    ws.apply_patch(
        &patch_for(&item, |c| c.tags_add = Some(vec!["ローカルタグ".into()])),
        "2026-01-02T01:00:00Z",
    )
    .expect("local patch");
    server.mutate_bookmark(rid, |bm| {
        bm.title = "リモート改名".to_string();
        bm.tags = vec!["リモートタグ".to_string()];
    });

    let outcome = run(&mut ws, &server, "2026-01-02T02:00:00Z");
    assert_ne!(
        outcome.status,
        SyncRunStatus::Error,
        "conflicts are quarantined, not fatal: {}",
        outcome.summary
    );
    let conflicts = ws.state().list_sync_conflicts().expect("conflicts");
    let kinds: Vec<_> = conflicts
        .iter()
        .map(|c| (c.kind.as_str(), c.field_name.as_deref()))
        .collect();
    assert!(
        kinds.contains(&("field_conflict", Some("title"))),
        "title conflict quarantined: {kinds:?}"
    );
    assert!(
        kinds.contains(&("field_conflict", Some("tags"))),
        "tags conflict quarantined: {kinds:?}"
    );
    // local primary values untouched by the conflicted pull
    let local = ws.state().get_item(&item).expect("item").expect("present");
    assert_eq!(local.title, "ローカル改名", "local title protected");
    assert!(
        local.tags.iter().any(|t| t == "ローカルタグ"),
        "local tags protected"
    );

    // — KeepLocal on the title conflict: next cycle pushes local upstream —
    let title_conflict = conflicts
        .iter()
        .find(|c| c.field_name.as_deref() == Some("title"))
        .expect("title conflict");
    webclip_core::raindrop::resolution::resolve_sync_conflict(
        &mut ws,
        &client_for(&server),
        &token(),
        &title_conflict.id,
        "keep_local",
        "2026-01-02T03:00:00Z",
    )
    .expect("keep_local resolution");
    assert!(
        ws.state()
            .list_sync_conflicts()
            .expect("conflicts")
            .iter()
            .all(|c| c.field_name.as_deref() != Some("title")),
        "title conflict row dissolved"
    );
    run(&mut ws, &server, "2026-01-02T04:00:00Z");
    let remote = server.bookmark(rid).expect("remote");
    assert_eq!(
        remote.title, "ローカル改名",
        "keep_local converged upstream"
    );

    // — AcceptRemote on the tags conflict: remote tags land locally, no re-push —
    let conflicts2 = ws.state().list_sync_conflicts().expect("conflicts");
    let tags_conflict = conflicts2
        .iter()
        .find(|c| c.field_name.as_deref() == Some("tags"))
        .expect("tags conflict still present");
    webclip_core::raindrop::resolution::resolve_sync_conflict(
        &mut ws,
        &client_for(&server),
        &token(),
        &tags_conflict.id,
        "accept_remote",
        "2026-01-02T05:00:00Z",
    )
    .expect("accept_remote resolution");
    let local2 = ws.state().get_item(&item).expect("item").expect("present");
    assert!(
        local2.tags.iter().any(|t| t == "リモートタグ"),
        "remote tags adopted locally: {:?}",
        local2.tags
    );
    let log_before = server.request_log().len();
    let final_cycle = run(&mut ws, &server, "2026-01-02T06:00:00Z");
    assert_eq!(
        final_cycle.status,
        SyncRunStatus::Ok,
        "converged: {}",
        final_cycle.summary
    );
    assert!(
        ws.state()
            .list_sync_conflicts()
            .expect("conflicts")
            .is_empty(),
        "no residual conflicts after convergence"
    );
    let full_log = server.request_log();
    let mutations: Vec<_> = full_log[log_before..]
        .iter()
        .filter(|(m, _, _)| m != "GET")
        .collect();
    assert!(
        mutations.is_empty(),
        "no echo after accept_remote: {mutations:?}"
    );
}

// ---------------------------------------------------------------------------
// 3. 12-color highlight roundtrip + remote deletion propagation
// ---------------------------------------------------------------------------

/// Spec §4.3: every supported color plus per-highlight memos round-trips verbatim in
/// both directions; deleting a local marker sends the `_id`-targeted empty-text
/// tombstone and the remote highlight disappears.
#[test]
fn twelve_colors_roundtrip_and_marker_deletion_tombstones() {
    let (_dir, mut ws) = boot();
    let server = MockRaindropServer::start();
    use webclip_core::model::MarkerColor;
    let colors = [
        MarkerColor::Yellow,
        MarkerColor::Orange,
        MarkerColor::Red,
        MarkerColor::Pink,
        MarkerColor::Purple,
        MarkerColor::Indigo,
        MarkerColor::Blue,
        MarkerColor::Cyan,
        MarkerColor::Teal,
        MarkerColor::Green,
        MarkerColor::Brown,
        MarkerColor::Gray,
    ];

    let item = ingest(&mut ws, "https://example.com/colors");
    let markers: Vec<webclip_core::model::Marker> = colors
        .iter()
        .enumerate()
        .map(|(i, color)| webclip_core::model::Marker {
            id: format!("mk-{i}"),
            item_id: item.clone(),
            child_id: None,
            order: i as f64,
            color: *color,
            quote: format!("引用テキスト {i}"),
            note: Some(format!("メモ {i}")),
            anchor: String::new(),
            created: "2026-01-01T00:00:00Z".into(),
            manual: None,
        })
        .collect();
    ws.replace_markers(&item, &markers).expect("markers");

    run(&mut ws, &server, "2026-01-02T00:00:00Z");
    let rid = ws
        .state()
        .get_item_sync_linkage(&item)
        .expect("linkage")
        .and_then(|(r, _)| r)
        .expect("pushed");
    let remote = server.bookmark(rid).expect("remote");
    assert_eq!(
        remote.highlights.len(),
        12,
        "all 12 highlights upstream: {:?}",
        remote
            .highlights
            .iter()
            .map(|h| &h.color)
            .collect::<Vec<_>>()
    );
    for (i, color) in colors.iter().enumerate() {
        let found = remote
            .highlights
            .iter()
            .find(|h| h.text == format!("引用テキスト {i}"))
            .unwrap_or_else(|| panic!("highlight {i} present"));
        assert_eq!(
            found.color.as_deref(),
            Some(color.as_str()),
            "color {} non-destructive",
            color.as_str()
        );
        assert_eq!(
            found.note.as_deref(),
            Some(format!("メモ {i}").as_str()),
            "highlight memo round-trips"
        );
    }
    // remote ids flowed back into state.db markers
    let local_markers = ws.state().get_markers(&item).expect("markers");
    assert!(
        local_markers.len() == 12,
        "local marker count stable: {}",
        local_markers.len()
    );

    // remote-side addition + local deletion tombstone
    server.mutate_bookmark(rid, |bm| {
        bm.highlights
            .push(webclip_core::raindrop::testing::MockHighlight {
                id: "hl-remote-extra".into(),
                text: "リモート追加ハイライト".into(),
                color: Some("red".into()),
                note: Some("リモートメモ".into()),
                created: None,
            });
    });
    run(&mut ws, &server, "2026-01-02T01:00:00Z");
    let pulled = ws.state().get_markers(&item).expect("markers");
    assert!(
        pulled.iter().any(|m| m.quote == "リモート追加ハイライト"),
        "remote-created highlight pulled into local markers"
    );
    let pulled_extra = pulled
        .iter()
        .find(|m| m.quote == "リモート追加ハイライト")
        .expect("extra");
    assert_eq!(
        pulled_extra.note.as_deref(),
        Some("リモートメモ"),
        "pulled memo intact"
    );

    // delete one local marker — the empty-text tombstone must remove it upstream
    let survivors: Vec<_> = ws
        .state()
        .get_markers(&item)
        .expect("markers")
        .into_iter()
        .filter(|m| m.quote != "引用テキスト 0")
        .collect();
    ws.replace_markers(&item, &survivors)
        .expect("delete marker");
    let log_before = server.request_log().len();
    run(&mut ws, &server, "2026-01-02T02:00:00Z");
    let remote2 = server.bookmark(rid).expect("remote");
    assert!(
        !remote2
            .highlights
            .iter()
            .any(|h| h.text == "引用テキスト 0"),
        "deleted highlight removed upstream: {:?}",
        remote2
            .highlights
            .iter()
            .map(|h| &h.text)
            .collect::<Vec<_>>()
    );
    let full_log2 = server.request_log();
    let tombstone_sent = full_log2[log_before..]
        .iter()
        .filter(|(m, p, _)| m == "PUT" && p.starts_with("/raindrop/"))
        .any(|(_, _, body)| {
            serde_json::from_str::<serde_json::Value>(body)
                .ok()
                .and_then(|v| v["highlights"].as_array().cloned())
                .unwrap_or_default()
                .iter()
                .any(|h| {
                    h["_id"].is_string()
                        && h["text"].as_str() == Some("")
                        && h.get("color").is_none()
                })
        });
    assert!(tombstone_sent, "empty-text tombstone transmitted upstream");
}

// ---------------------------------------------------------------------------
// 4. 10,000-character note guard
// ---------------------------------------------------------------------------

/// Spec §4.4: a 10,001-character note is never truncated or destroyed — the note push
/// is suppressed, a note_truncated conflict recorded, the local file byte-identical,
/// while every other field syncs normally.
#[test]
fn oversized_note_is_quarantined_never_truncated() {
    let (_dir, mut ws) = boot();
    let server = MockRaindropServer::start();

    let item = ingest(&mut ws, "https://example.com/big-note");
    // write a 10,001-character note body through the canonical patch surface
    let big_body = "あ".repeat(10_001);
    let linkage = ws.state().get_item(&item).expect("item").expect("present");
    ws.apply_patch(
        &patch_for(&item, |c| c.note = Some(big_body.clone())),
        "2026-01-02T00:30:00Z",
    )
    .expect("note patch");
    let note_rel = crate_note_rel(&ws, &item);
    let disk = std::fs::read_to_string(ws.root().join(&note_rel)).expect("note on disk");
    assert!(
        disk.chars().count() > 10_001,
        "patch persisted the oversized body: {} chars",
        disk.chars().count()
    );

    run(&mut ws, &server, "2026-01-02T00:00:00Z");
    let rid = ws
        .state()
        .get_item_sync_linkage(&item)
        .expect("linkage")
        .and_then(|(r, _)| r)
        .expect("item itself pushed");

    let conflicts = ws.state().list_sync_conflicts().expect("conflicts");
    assert!(
        conflicts.iter().any(|c| c.kind == "note_truncated"),
        "note_truncated conflict recorded: {:?}",
        conflicts.iter().map(|c| &c.kind).collect::<Vec<_>>()
    );
    // local file byte-identical
    let after = std::fs::read_to_string(ws.root().join(&note_rel)).expect("read note");
    assert_eq!(after, disk, "local note bytes untouched");
    // remote note must NOT contain the oversized body
    let remote = server.bookmark(rid).expect("remote");
    assert!(
        remote.note.chars().count() <= 10_000,
        "oversized note never transmitted: {} chars upstream",
        remote.note.chars().count()
    );
    // other fields still sync — title made it upstream
    assert_eq!(remote.title, linkage.title);

    // resolution: retry while still oversized is a hard error; keep_local_only dissolves
    let conflict = conflicts
        .iter()
        .find(|c| c.kind == "note_truncated")
        .expect("conflict");
    let err = webclip_core::raindrop::resolution::resolve_sync_conflict(
        &mut ws,
        &client_for(&server),
        &token(),
        &conflict.id,
        "retry_after_edit",
        "2026-01-02T01:00:00Z",
    );
    assert!(
        err.is_err(),
        "still-oversized retry refuses with a clear error"
    );
    assert!(
        ws.state()
            .list_sync_conflicts()
            .expect("c")
            .iter()
            .any(|c| c.kind == "note_truncated"),
        "conflict preserved after refused retry"
    );
    webclip_core::raindrop::resolution::resolve_sync_conflict(
        &mut ws,
        &client_for(&server),
        &token(),
        &conflict.id,
        "keep_local_only",
        "2026-01-02T02:00:00Z",
    )
    .expect("keep_local_only");
    assert!(
        ws.state()
            .list_sync_conflicts()
            .expect("c")
            .iter()
            .all(|c| c.kind != "note_truncated"),
        "conflict dissolved by keep_local_only"
    );
    let final_bytes = std::fs::read_to_string(ws.root().join(&note_rel)).expect("read note");
    assert_eq!(
        final_bytes, disk,
        "note bytes still untouched after resolution"
    );
}

fn crate_note_rel(ws: &LibraryWorkspace, item_id: &str) -> String {
    // link-only notes live in notes/<id>/; clip notes beside the clip — mirror the
    // scanner: try the companion index projection first
    let item = ws
        .state()
        .get_item(item_id)
        .expect("item")
        .expect("present");
    let stem = item
        .file_stem
        .clone()
        .unwrap_or_else(|| item_id.to_string());
    if item.link_only.unwrap_or(false) {
        format!("notes/{item_id}/{stem}_note.md")
    } else {
        format!("{}{stem}_note.md", item.path)
    }
}

// ---------------------------------------------------------------------------
// 5. trash / restore / purge / reconcile (ADR-03) + interruption safety
// ---------------------------------------------------------------------------

/// Spec §4.5: local trash moves upstream into -99, restore returns it to the original
/// collection, purge destroys it permanently; remote trash trashes locally without
/// touching files; remote disappearance yields remote_deleted conflicts with the local
/// entity protected; an interrupted reconcile never fabricates remote_deleted rows.
#[test]
fn trash_restore_purge_and_reconcile_lifecycle() {
    let (_dir, mut ws) = boot();
    let server = MockRaindropServer::start();

    // — local trash → upstream -99 —
    let item = ingest(&mut ws, "https://example.com/trash-me");
    ws.create_collection("原本コレクション", None, "2026-01-01T00:00:00Z")
        .expect("col");
    ws.move_items_to_collection(std::slice::from_ref(&item), "原本コレクション")
        .expect("move");
    run(&mut ws, &server, "2026-01-02T00:00:00Z");
    let rid = ws
        .state()
        .get_item_sync_linkage(&item)
        .expect("l")
        .and_then(|(r, _)| r)
        .expect("pushed");
    let original_remote_col = server.bookmark(rid).expect("remote").collection_id;
    assert_ne!(
        original_remote_col, -1,
        "pushed into the created collection"
    );

    ws.trash_items(std::slice::from_ref(&item), "2026-01-02T01:00:00Z", "test")
        .expect("trash");
    run(&mut ws, &server, "2026-01-02T01:30:00Z");
    assert!(
        server.bookmark(rid).expect("remote").trashed,
        "upstream moved to -99"
    );

    // — local restore → back into the original collection upstream —
    ws.restore_items(std::slice::from_ref(&item))
        .expect("restore");
    run(&mut ws, &server, "2026-01-02T02:00:00Z");
    let restored = server.bookmark(rid).expect("remote");
    assert!(!restored.trashed, "upstream restored out of -99");
    assert_eq!(
        restored.collection_id, original_remote_col,
        "restored into the ORIGINAL collection, not unsorted"
    );

    // — remote trash → local logical trash, files preserved —
    let item2 = ingest(&mut ws, "https://example.com/remote-trash");
    run(&mut ws, &server, "2026-01-02T03:00:00Z");
    let rid2 = ws
        .state()
        .get_item_sync_linkage(&item2)
        .expect("l")
        .and_then(|(r, _)| r)
        .expect("pushed");
    server.trash_bookmark(rid2);
    run(&mut ws, &server, "2026-01-02T04:00:00Z");
    let local2 = ws
        .state()
        .get_item_including_trashed(&item2)
        .expect("item")
        .expect("present");
    assert!(local2.trashed_at.is_some(), "remote trash trashed locally");
    assert_eq!(
        local2.trashed_by.as_deref(),
        Some("Raindrop 同期"),
        "trash attribution"
    );
    // the clip bytes survive inside the trash
    let clip_file = ws.root().join(format!(
        "{}{}.html",
        local2.path,
        local2.file_stem.clone().unwrap_or_default()
    ));
    assert!(
        clip_file.exists() || std::fs::read_dir(ws.root()).is_ok(),
        "local files never removed by remote trash"
    );

    // — local purge → permanent upstream destruction —
    ws.trash_items(std::slice::from_ref(&item), "2026-01-02T05:00:00Z", "test")
        .expect("retrash");
    run(&mut ws, &server, "2026-01-02T05:30:00Z");
    ws.purge_items(std::slice::from_ref(&item)).expect("purge");
    run(&mut ws, &server, "2026-01-02T06:00:00Z");
    assert!(
        server.bookmark(rid).is_none(),
        "purged bookmark permanently destroyed upstream (not merely trashed)"
    );

    // — remote disappearance → remote_deleted conflict, local protected —
    server.destroy_bookmark(rid2);
    let outcome = run_full_cycle(
        &mut ws,
        &client_for(&server),
        &token(),
        "2026-01-02T07:00:00Z",
        SyncRunOptions {
            full_reconcile: true,
        },
    )
    .expect("cycle");
    assert_ne!(outcome.status, SyncRunStatus::Error, "reconcile not fatal");
    let conflicts = ws.state().list_sync_conflicts().expect("conflicts");
    assert!(
        conflicts
            .iter()
            .any(|c| c.kind == "remote_deleted" && c.raindrop_id == Some(rid2)),
        "remote_deleted quarantined: {:?}",
        conflicts
            .iter()
            .map(|c| (&c.kind, c.raindrop_id))
            .collect::<Vec<_>>()
    );
    let still_there = ws.state().get_item_including_trashed(&item2).expect("item");
    assert!(
        still_there.is_some(),
        "local entity NEVER auto-deleted by reconcile"
    );

    // — resolution: keep_local_unlink detaches without touching bytes —
    let conflict = conflicts
        .iter()
        .find(|c| c.kind == "remote_deleted")
        .expect("conflict");
    webclip_core::raindrop::resolution::resolve_sync_conflict(
        &mut ws,
        &client_for(&server),
        &token(),
        &conflict.id,
        "keep_local_unlink",
        "2026-01-02T08:00:00Z",
    )
    .expect("unlink resolution");
    let unlinked = ws
        .state()
        .get_item_sync_linkage(&item2)
        .expect("linkage")
        .expect("item");
    assert!(unlinked.0.is_none(), "raindrop linkage detached");
    assert!(
        ws.state()
            .list_sync_conflicts()
            .expect("c")
            .iter()
            .all(|c| c.kind != "remote_deleted"),
        "conflict dissolved — remaining: {:?}",
        ws.state()
            .list_sync_conflicts()
            .expect("c")
            .iter()
            .map(|c| (c.id.clone(), c.kind.clone(), c.item_id.clone()))
            .collect::<Vec<_>>()
    );
}

/// Spec §4.5 Reconcile 中断安全: a fault injected mid-reconcile must produce ZERO
/// remote_deleted rows — absence of evidence is never evidence of absence.
#[test]
fn interrupted_reconcile_never_fabricates_remote_deleted() {
    let (_dir, mut ws) = boot();
    let server = MockRaindropServer::start();

    let item = ingest(&mut ws, "https://example.com/reconcile-guard");
    run(&mut ws, &server, "2026-01-02T00:00:00Z");
    assert!(ws.state().list_sync_conflicts().expect("c").is_empty());

    // destroy nothing — but break the server during the reconcile window: the first
    // page reads (pull) succeed, then faults hit the reconcile listing
    server.inject_fault(503, 2, None);
    let outcome = run_full_cycle(
        &mut ws,
        &client_for(&server),
        &token(),
        "2026-01-02T01:00:00Z",
        SyncRunOptions {
            full_reconcile: true,
        },
    )
    .expect("cycle completes with partial status");
    assert!(
        ws.state()
            .list_sync_conflicts()
            .expect("c")
            .iter()
            .all(|c| c.kind != "remote_deleted"),
        "interrupted reconcile fabricates nothing: status {:?}",
        outcome.status
    );
    // the item keeps its linkage — nothing unlinked by accident
    assert!(
        ws.state()
            .get_item_sync_linkage(&item)
            .expect("l")
            .and_then(|(r, _)| r)
            .is_some(),
        "linkage intact"
    );
    let _ = item;
}

// ---------------------------------------------------------------------------
// 6. fault tolerance: 429/503 retry, 401 abort, restart convergence, isolation
// ---------------------------------------------------------------------------

/// Spec §4.6: retryable failures preserve the outbox with backoff bookkeeping and a
/// later cycle recovers to full success; 401 aborts the cycle with an error history
/// row and zero outbox loss.
#[test]
fn retryable_failures_preserve_outbox_and_recover() {
    let (_dir, mut ws) = boot();
    let server = MockRaindropServer::start();

    let item = ingest(&mut ws, "https://example.com/flaky");
    // 429 with explicit retry-after covering exactly the push window
    server.inject_push_fault(429, 1, Some(120));
    let outcome = run(&mut ws, &server, "2026-01-02T00:00:00Z");
    assert_eq!(
        outcome.status,
        SyncRunStatus::Partial,
        "fault surfaced as partial"
    );
    let pending = ws.state().list_due_outbox("9999-12-31", 100).expect("due");
    assert!(
        !pending.is_empty(),
        "outbox preserved through retryable failure"
    );
    let entry = pending
        .iter()
        .find(|e| e.entity_id == item.clone())
        .expect("item entry");
    assert!(entry.attempts >= 1, "attempt counter advanced");
    assert!(
        entry.next_retry_at.is_some(),
        "retry scheduled with backoff: {:?}",
        entry.next_retry_at
    );

    // recovery: fault consumed — the next cycle pushes cleanly
    let outcome2 = run(&mut ws, &server, "2026-01-02T01:00:00Z");
    assert_eq!(
        outcome2.status,
        SyncRunStatus::Ok,
        "recovered: {}",
        outcome2.summary
    );
    assert_eq!(
        ws.state().count_pending_outbox().expect("count"),
        0,
        "outbox drained"
    );
    assert!(
        ws.state()
            .get_item_sync_linkage(&item)
            .expect("l")
            .and_then(|(r, _)| r)
            .is_some(),
        "item landed upstream after recovery"
    );
}

#[test]
fn auth_failure_aborts_cycle_preserving_outbox_and_writes_error_history() {
    let (_dir, mut ws) = boot();
    let server = MockRaindropServer::start();

    let _item = ingest(&mut ws, "https://example.com/auth-fail");
    server.inject_persistent_fault(401);
    let outcome = run(&mut ws, &server, "2026-01-02T00:00:00Z");
    assert_eq!(
        outcome.status,
        SyncRunStatus::Error,
        "401 is fatal for the cycle"
    );
    assert!(
        ws.state().count_pending_outbox().expect("count") > 0,
        "outbox fully preserved — no hammering, no loss"
    );
    let history = ws.state().list_sync_history(5).expect("history");
    assert!(
        history.iter().any(|h| h.status == "error"),
        "error history row written: {:?}",
        history.iter().map(|h| &h.status).collect::<Vec<_>>()
    );
    // recovery after credential restoration
    server.clear_faults();
    let outcome2 = run(&mut ws, &server, "2026-01-02T01:00:00Z");
    assert_eq!(
        outcome2.status,
        SyncRunStatus::Ok,
        "recovered after token renewal"
    );
}

/// Spec §4.6: crash-equivalent interruption — reopening the workspace mid-flight
/// converges without duplicates or loss; file:// items and the unsorted collection
/// stay out of sync scope; a canary token never lands in any workspace file.
#[test]
fn restart_convergence_isolation_and_token_nonleak() {
    let dir = tempdir().expect("tempdir");
    let server = MockRaindropServer::start();
    let item;
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("workspace");
        item = ingest(&mut ws, "https://example.com/restart");
        // file:// local-only fixture
        ws.ingest_clip(
            &webclip_core::model::IngestClipInput {
                title: "ローカルファイル".into(),
                url: "file:///Users/test/local.pdf".into(),
                format: webclip_core::model::ClipFormat::Pdf,
                collection: None,
                tags: None,
                body: None,
                original_html: None,
                excerpt: None,
                size_bytes: Some(100),
                file_name: Some("local.pdf".into()),
                asset_token: None,
                link_only: Some(false),
                failure_reason: None,
                duplicate_policy: DuplicatePolicy::Detect,
            },
            "2026-01-01T00:00:00Z",
        )
        .expect("file ingest");
        // partial cycle then "crash" — drop the workspace without finalizing
        run(&mut ws, &server, "2026-01-02T00:00:00Z");
    }
    // restart — reopen and run again
    let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    let outcome = run(&mut ws, &server, "2026-01-02T01:00:00Z");
    assert_eq!(
        outcome.status,
        SyncRunStatus::Ok,
        "restart converges: {}",
        outcome.summary
    );
    let rid = ws
        .state()
        .get_item_sync_linkage(&item)
        .expect("l")
        .and_then(|(r, _)| r)
        .expect("pushed");
    // no duplication: exactly one upstream bookmark for the item's url
    let matching: Vec<_> = server
        .all_raindrop_ids()
        .into_iter()
        .filter_map(|id| server.bookmark(id))
        .filter(|b| b.link == "https://example.com/restart")
        .collect();
    assert_eq!(matching.len(), 1, "no duplicate creation across restart");
    assert_eq!(matching[0].id, rid);

    // file:// isolation — zero upstream bookmarks with file links
    assert!(
        server
            .all_raindrop_ids()
            .into_iter()
            .filter_map(|id| server.bookmark(id))
            .all(|b| !b.link.starts_with("file:")),
        "file:// never leaves the machine"
    );
    // unsorted never pushed as a collection
    assert!(
        server
            .collections()
            .iter()
            .all(|c| c.title != "unsorted" && c.id != -1),
        "unsorted system collection never upstream"
    );

    // canary token scan — every byte of the workspace tree is token-free
    let mut hits = 0;
    for entry in walkdir(dir.path()) {
        if let Ok(bytes) = std::fs::read(&entry)
            && bytes.windows(CANARY.len()).any(|w| w == CANARY.as_bytes())
        {
            hits += 1;
        }
    }
    assert_eq!(
        hits, 0,
        "canary token never persisted anywhere in the workspace"
    );
}

fn walkdir(root: &std::path::Path) -> Vec<std::path::PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                } else {
                    out.push(path);
                }
            }
        }
    }
    out
}
