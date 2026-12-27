//! Slice 2D (`TD-10`): Non-blocking Two-Phase `index.db` rebuild, provisional-to-final
//! transitions, concurrent UI query responsiveness, crash-safe restart resumption,
//! failure/retry recovery, and 30,000-item isolated workspace verification.
//!
//! Strictly operates inside `tempfile::tempdir()` and never touches `~/Webclip` (REQ-NFR-03).

use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Barrier, Mutex};
use std::time::{Duration, Instant};

use rusqlite::Connection;
use tempfile::tempdir;
use webclip_core::catalog::write_catalog_jsonl_atomic;
use webclip_core::model::{
    CatalogRecord, ClipFormat, DuplicatePolicy, IndexRebuildPhase, IndexRebuildStatus,
    IngestClipInput, ListQuery, ProvisionalReason, QueryCompleteness, SortOption,
};
use webclip_core::rebuild::{IndexRebuildCoordinator, RebuildOptions};
use webclip_core::workspace::LibraryWorkspace;

const TOTAL_30K: usize = 30_000;
const TODAY: &str = "2026-12-27";
const T1: &str = "2026-12-27T01:00:00Z";
const T2: &str = "2026-12-27T02:00:00Z";
const T3: &str = "2026-12-27T03:00:00Z";

fn delete_index_files(root: &Path) {
    for name in ["index.db", "index.db-wal", "index.db-shm"] {
        let _ = fs::remove_file(root.join(name));
    }
}

fn ingest_article(
    ws: &mut LibraryWorkspace,
    url: &str,
    title: &str,
    body: &str,
    now: &str,
) -> String {
    ws.ingest_clip(
        &IngestClipInput {
            title: title.into(),
            url: url.into(),
            format: ClipFormat::Html,
            collection: None,
            tags: Some(vec!["slice2d".into()]),
            body: Some(body.into()),
            original_html: None,
            excerpt: Some(format!("{title} excerpt")),
            size_bytes: None,
            file_name: None,
            asset_token: None,
            link_only: None,
            failure_reason: None,
            duplicate_policy: DuplicatePolicy::CreateNew,
        },
        now,
    )
    .expect("ingest article")
    .item
    .id
}

fn free_text_query(nav: &str, search: &str) -> ListQuery {
    ListQuery {
        nav: nav.into(),
        search: search.into(),
        sort: SortOption::SavedDesc,
        limit: Some(50),
        offset: Some(0),
        ..Default::default()
    }
}

#[test]
fn staged_rebuild_transitions_provisional_reasons_and_reconciles_concurrent_mutations() {
    let dir = tempdir().expect("tempdir");
    let id_alpha;
    let id_beta;
    let id_purge_me;
    let id_trashed;
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("seed open");
        id_alpha = ingest_article(
            &mut ws,
            "https://rebuild.test/alpha",
            "アルファ記事 形態素検索",
            "alpha_body_only_canary_2d 本文",
            T1,
        );
        id_beta = ingest_article(
            &mut ws,
            "https://rebuild.test/beta",
            "ベータ記事 設計記録",
            "beta_body_only_canary_2d 本文",
            T1,
        );
        id_purge_me = ingest_article(
            &mut ws,
            "https://rebuild.test/purge",
            "削除対象記事 purge_canary_2d",
            "purge_body_canary_2d 本文",
            T1,
        );
        id_trashed = ingest_article(
            &mut ws,
            "https://rebuild.test/trashed",
            "ゴミ箱記事 trash_title_2d",
            "trash_body_canary_2d 本文",
            T1,
        );
        ws.trash_items(std::slice::from_ref(&id_trashed), T2, "test")
            .expect("trash item");
    }

    delete_index_files(dir.path());

    let ws = LibraryWorkspace::open_deferred_index_rebuild(dir.path()).expect("deferred open");
    assert!(ws.needs_index_rebuild().expect("needs rebuild"));
    assert_eq!(ws.index_rebuild_status().phase, IndexRebuildPhase::Queued);

    let ws_arc = Arc::new(Mutex::new(ws));

    // Deterministic two-stage barriers (zero sleeps):
    // 1. Pause right as Phase A starts (meta_indexed == 0)
    // 2. Pause right as Phase B starts (all meta indexed, 0 bodies indexed)
    let phase_a_enter = Arc::new(Barrier::new(2));
    let phase_a_release = Arc::new(Barrier::new(2));
    let phase_b_enter = Arc::new(Barrier::new(2));
    let phase_b_release = Arc::new(Barrier::new(2));
    let hit_a = Arc::new(AtomicBool::new(false));
    let hit_b = Arc::new(AtomicBool::new(false));

    let hook = {
        let phase_a_enter = Arc::clone(&phase_a_enter);
        let phase_a_release = Arc::clone(&phase_a_release);
        let phase_b_enter = Arc::clone(&phase_b_enter);
        let phase_b_release = Arc::clone(&phase_b_release);
        let hit_a = Arc::clone(&hit_a);
        let hit_b = Arc::clone(&hit_b);
        Arc::new(move |status: &IndexRebuildStatus| {
            if status.phase == IndexRebuildPhase::PhaseAMeta
                && status.meta_indexed == 0
                && !hit_a.swap(true, Ordering::SeqCst)
            {
                phase_a_enter.wait();
                phase_a_release.wait();
            } else if status.phase == IndexRebuildPhase::PhaseBBody
                && status.body_indexed == 0
                && !hit_b.swap(true, Ordering::SeqCst)
            {
                phase_b_enter.wait();
                phase_b_release.wait();
            }
            Ok(())
        })
    };

    let coordinator = IndexRebuildCoordinator::with_options(
        Arc::clone(&ws_arc),
        RebuildOptions {
            meta_batch_size: 2,
            body_batch_items: 1,
            body_batch_bytes: 1024,
            batch_hook: Some(hook),
        },
    );

    let started = coordinator.start_if_needed();
    assert_eq!(started.phase, IndexRebuildPhase::Queued);

    // Wait until worker is inside Phase A
    phase_a_enter.wait();
    let id_created_live;
    {
        let status = coordinator.status();
        assert_eq!(status.phase, IndexRebuildPhase::PhaseAMeta);
        assert_eq!(status.total_items, 4);

        let mut ws = ws_arc.lock().expect("lock workspace during Phase A");
        // Structured list query (no free-text) is ALWAYS Final and non-blocked.
        let list_page = ws
            .query_items_page(&free_text_query("all", ""), TODAY)
            .expect("structured list during Phase A");
        assert_eq!(list_page.completeness, QueryCompleteness::Final);
        assert!(list_page.provisional_reason.is_none());
        assert_eq!(list_page.total_count, 3);

        // Free-text query during Phase A is Provisional(IndexRebuilding).
        let search_page = ws
            .query_items_page(&free_text_query("all", "beta_body_only_canary_2d"), TODAY)
            .expect("free-text during Phase A");
        assert_eq!(search_page.completeness, QueryCompleteness::Provisional);
        assert_eq!(
            search_page.provisional_reason,
            Some(ProvisionalReason::IndexRebuilding)
        );

        // Concurrent mutations while rebuild is running: edit note, ingest new item, purge item.
        ws.save_note(&id_alpha, "live_concurrent_note_token_2d")
            .expect("concurrent save_note");
        id_created_live = ingest_article(
            &mut ws,
            "https://rebuild.test/live-new",
            "同時取り込み記事 live_created_title_2d",
            "live_created_body_2d",
            T3,
        );
        ws.purge_items(std::slice::from_ref(&id_purge_me))
            .expect("concurrent purge_items");
    }
    phase_a_release.wait();

    // Wait until Phase A completes and worker enters Phase B (0 bodies indexed yet).
    phase_b_enter.wait();
    {
        let status = coordinator.status();
        assert_eq!(status.phase, IndexRebuildPhase::PhaseBBody);
        assert_eq!(status.meta_indexed, 4);
        assert_eq!(status.body_indexed, 0);

        let ws = ws_arc.lock().expect("lock workspace during Phase B");
        // Metadata search (title + 2-char bigram) is ALREADY live during Phase B!
        let title_page = ws
            .query_items_page(&free_text_query("all", "設計記録"), TODAY)
            .expect("meta search during Phase B");
        assert_eq!(title_page.completeness, QueryCompleteness::Provisional);
        assert_eq!(
            title_page.provisional_reason,
            Some(ProvisionalReason::BodyIndexPending)
        );
        assert_eq!(title_page.total_count, 1);
        assert_eq!(title_page.items[0].item.id, id_beta);

        let bigram_page = ws
            .query_items_page(&free_text_query("all", "設計"), TODAY)
            .expect("2-char bigram search during Phase B");
        assert_eq!(bigram_page.completeness, QueryCompleteness::Provisional);
        assert_eq!(
            bigram_page.provisional_reason,
            Some(ProvisionalReason::BodyIndexPending)
        );
        assert!(bigram_page.items.iter().any(|e| e.item.id == id_beta));

        // Body-only token on untouched item is still pending in Phase B.
        let body_pending = ws
            .query_items_page(&free_text_query("all", "beta_body_only_canary_2d"), TODAY)
            .expect("body-only search during Phase B");
        assert_eq!(body_pending.completeness, QueryCompleteness::Provisional);
        assert_eq!(
            body_pending.provisional_reason,
            Some(ProvisionalReason::BodyIndexPending)
        );
        assert_eq!(body_pending.total_count, 0);
    }
    phase_b_release.wait();

    // Wait for full completion -> Ready / Final
    let settled = coordinator.wait_until_settled();
    assert_eq!(settled.phase, IndexRebuildPhase::Ready);
    assert_eq!(settled.meta_indexed, 4);
    assert_eq!(settled.body_indexed, 4);
    assert_eq!(settled.degraded_items, 0);
    assert!(settled.error.is_none());

    let ws = ws_arc.lock().expect("lock workspace after Ready");
    // 1. Body-only hit now returns Final
    let body_final = ws
        .query_items_page(&free_text_query("all", "beta_body_only_canary_2d"), TODAY)
        .expect("final body search");
    assert_eq!(body_final.completeness, QueryCompleteness::Final);
    assert!(body_final.provisional_reason.is_none());
    assert_eq!(body_final.total_count, 1);
    assert_eq!(body_final.items[0].item.id, id_beta);

    // 2. Concurrent note edit survived rebuild reconciliation
    let note_final = ws
        .query_items_page(
            &free_text_query("all", "live_concurrent_note_token_2d"),
            TODAY,
        )
        .expect("final note search");
    assert_eq!(note_final.completeness, QueryCompleteness::Final);
    assert_eq!(note_final.total_count, 1);
    assert_eq!(note_final.items[0].item.id, id_alpha);

    // 3. Concurrent ingest survived rebuild reconciliation
    let created_final = ws
        .query_items_page(&free_text_query("all", "live_created_body_2d"), TODAY)
        .expect("final live created search");
    assert_eq!(created_final.completeness, QueryCompleteness::Final);
    assert_eq!(created_final.total_count, 1);
    assert_eq!(created_final.items[0].item.id, id_created_live);

    // 4. Concurrently purged item NEVER resurrected in index.db
    let purged_final = ws
        .query_items_page(&free_text_query("all", "purge_canary_2d"), TODAY)
        .expect("purged search");
    assert_eq!(purged_final.completeness, QueryCompleteness::Final);
    assert_eq!(purged_final.total_count, 0);

    // 5. Trashed item body is indexed and searchable in trash nav (Slice 2B invariant)
    let trash_final = ws
        .query_items_page(&free_text_query("trash", "trash_body_canary_2d"), TODAY)
        .expect("trash search");
    assert_eq!(trash_final.completeness, QueryCompleteness::Final);
    assert_eq!(trash_final.total_count, 1);
    assert_eq!(trash_final.items[0].item.id, id_trashed);
}

#[test]
fn interrupted_rebuild_is_detected_and_resumed_on_reopen() {
    let dir = tempdir().expect("tempdir");
    let target_id;
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("seed open");
        target_id = ingest_article(
            &mut ws,
            "https://resume.test/doc",
            "中断再開タイトル",
            "interrupted_resume_body_token_2d",
            T1,
        );
    }
    delete_index_files(dir.path());

    // Simulate interruption right at Phase B entry (doc_meta populated, doc_body empty).
    {
        let ws = LibraryWorkspace::open_deferred_index_rebuild(dir.path()).expect("open 1");
        let ws_arc = Arc::new(Mutex::new(ws));
        let entered_b = Arc::new(Barrier::new(2));
        let release_b = Arc::new(Barrier::new(2));
        let hit_b = Arc::new(AtomicBool::new(false));
        let hook = {
            let entered_b = Arc::clone(&entered_b);
            let release_b = Arc::clone(&release_b);
            let hit_b = Arc::clone(&hit_b);
            Arc::new(move |status: &IndexRebuildStatus| {
                if status.phase == IndexRebuildPhase::PhaseBBody
                    && status.body_indexed == 0
                    && !hit_b.swap(true, Ordering::SeqCst)
                {
                    entered_b.wait();
                    release_b.wait();
                }
                Ok(())
            })
        };
        let coord = IndexRebuildCoordinator::with_options(
            Arc::clone(&ws_arc),
            RebuildOptions {
                meta_batch_size: 1,
                body_batch_items: 1,
                body_batch_bytes: 1024,
                batch_hook: Some(hook),
            },
        );
        coord.start_if_needed();
        entered_b.wait();
        // Request cancellation while paused at Phase B boundary, then release and join.
        let handle = ws_arc.lock().expect("ws").index_rebuild_handle();
        let cancel_thread = std::thread::spawn(move || {
            coord.cancel_and_join();
        });
        // Brief handoff: release barrier so worker sees cancel_requested at Phase B loop top.
        // Signal cancel_requested via coordinator drop/cancel first after barrier releases:
        release_b.wait();
        cancel_thread.join().expect("join cancel");
        let _ = handle;
    }

    // Force persisted state to `in_progress_phase_b` with populated doc_meta and empty doc_body
    // to assert the exact crash boundary even if the tiny 1-doc body batch raced ahead of cancel.
    {
        let mut idx = webclip_core::index::SearchIndex::open_file(&dir.path().join("index.db"))
            .expect("open index");
        idx.connection()
            .execute("DELETE FROM doc_body", [])
            .expect("clear doc_body");
        idx.set_rebuild_persisted_state(webclip_core::index::REBUILD_STATE_PHASE_B, 0)
            .expect("persist phase_b");
        assert_eq!(idx.document_count().expect("doc_meta count"), 1);
        assert_eq!(idx.body_document_count().expect("doc_body count"), 0);
    }

    // Reopen must detect incomplete rebuild despite doc_meta count == 1!
    let ws = LibraryWorkspace::open_deferred_index_rebuild(dir.path()).expect("reopen");
    assert!(
        ws.needs_index_rebuild().expect("needs rebuild"),
        "incomplete Phase B marker must trigger rebuild even when doc_meta is non-empty"
    );
    assert_eq!(ws.index_rebuild_status().phase, IndexRebuildPhase::Queued);

    let ws_arc = Arc::new(Mutex::new(ws));
    let coord = IndexRebuildCoordinator::new(Arc::clone(&ws_arc));
    coord.start_if_needed();
    let settled = coord.wait_until_settled();
    assert_eq!(settled.phase, IndexRebuildPhase::Ready);

    let ws = ws_arc.lock().expect("ws");
    let page = ws
        .query_items_page(
            &free_text_query("all", "interrupted_resume_body_token_2d"),
            TODAY,
        )
        .expect("search after resume");
    assert_eq!(page.completeness, QueryCompleteness::Final);
    assert_eq!(page.total_count, 1);
    assert_eq!(page.items[0].item.id, target_id);
}

#[test]
fn rebuild_failure_surfaces_degraded_and_retry_recovers_to_final() {
    let dir = tempdir().expect("tempdir");
    let target_id;
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("seed open");
        target_id = ingest_article(
            &mut ws,
            "https://retry.test/doc",
            "再試行テスト記事",
            "retry_recovery_body_token_2d",
            T1,
        );
    }
    delete_index_files(dir.path());

    let ws = LibraryWorkspace::open_deferred_index_rebuild(dir.path()).expect("deferred open");
    let ws_arc = Arc::new(Mutex::new(ws));
    let coord = IndexRebuildCoordinator::new(Arc::clone(&ws_arc));

    // Deterministic cross-platform fault injection: hold an exclusive write transaction on
    // index.db so the background worker's begin_rebuild_clear hits SQLITE_BUSY immediately.
    let locker = Connection::open(dir.path().join("index.db")).expect("open locker conn");
    locker
        .execute_batch("BEGIN IMMEDIATE;")
        .expect("acquire write lock");

    coord.start_if_needed();
    let failed = coord.wait_until_settled();
    assert_eq!(failed.phase, IndexRebuildPhase::Failed);
    assert!(failed.can_retry);
    assert!(
        failed.error.as_deref().is_some_and(|e| !e.is_empty()),
        "failed status must carry an error explanation"
    );

    // While Failed: non-free-text list stays Final, free-text search reports Provisional(IndexDegraded).
    {
        let ws = ws_arc.lock().expect("ws while failed");
        let list_page = ws
            .query_items_page(&free_text_query("all", ""), TODAY)
            .expect("list while failed");
        assert_eq!(list_page.completeness, QueryCompleteness::Final);
        assert_eq!(list_page.total_count, 1);

        let degraded_page = ws
            .query_items_page(
                &free_text_query("all", "retry_recovery_body_token_2d"),
                TODAY,
            )
            .expect("search while failed");
        assert_eq!(degraded_page.completeness, QueryCompleteness::Provisional);
        assert_eq!(
            degraded_page.provisional_reason,
            Some(ProvisionalReason::IndexDegraded)
        );
    }

    // Release fault and retry via coordinator.start()
    locker.execute_batch("ROLLBACK;").expect("release lock");
    drop(locker);

    let restarted = coord.start();
    assert!(restarted.generation > failed.generation);
    let recovered = coord.wait_until_settled();
    assert_eq!(recovered.phase, IndexRebuildPhase::Ready);
    assert!(recovered.error.is_none());
    assert_eq!(recovered.meta_indexed, 1);
    assert_eq!(recovered.body_indexed, 1);

    let ws = ws_arc.lock().expect("ws after retry");
    let final_page = ws
        .query_items_page(
            &free_text_query("all", "retry_recovery_body_token_2d"),
            TODAY,
        )
        .expect("search after retry");
    assert_eq!(final_page.completeness, QueryCompleteness::Final);
    assert!(final_page.provisional_reason.is_none());
    assert_eq!(final_page.total_count, 1);
    assert_eq!(final_page.items[0].item.id, target_id);
}

#[cfg(unix)]
#[test]
fn unreadable_note_degrades_single_item_and_retry_after_fix_reaches_final() {
    use std::os::unix::fs::PermissionsExt;

    struct PermGuard(std::path::PathBuf);
    impl Drop for PermGuard {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o644));
        }
    }

    let dir = tempdir().expect("tempdir");
    let id_ok;
    let id_bad;
    let note_path;
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("seed open");
        id_ok = ingest_article(
            &mut ws,
            "https://degrade.test/ok",
            "正常記事",
            "healthy_body_canary_2d",
            T1,
        );
        id_bad = ingest_article(
            &mut ws,
            "https://degrade.test/bad",
            "部分縮退記事",
            "degraded_item_body_2d",
            T2,
        );
        ws.save_note(&id_bad, "locked_secret_note_canary_2d")
            .expect("save note");
        let item = ws.get_item(&id_bad).expect("get_item").expect("exists");
        let stem = item.file_stem.as_deref().unwrap_or(&item.id);
        note_path = dir.path().join(&item.path).join(format!("{stem}_note.md"));
    }

    fs::set_permissions(&note_path, fs::Permissions::from_mode(0o000)).expect("chmod 000");
    let guard = PermGuard(note_path.clone());
    assert!(
        fs::read(&note_path).is_err(),
        "chmod 000 must block reads (non-root vacuity guard)"
    );

    delete_index_files(dir.path());
    let ws = LibraryWorkspace::open_deferred_index_rebuild(dir.path()).expect("open deferred");
    let ws_arc = Arc::new(Mutex::new(ws));
    let coord = IndexRebuildCoordinator::new(Arc::clone(&ws_arc));
    coord.start_if_needed();
    let settled = coord.wait_until_settled();
    assert_eq!(settled.phase, IndexRebuildPhase::Ready);
    assert_eq!(settled.degraded_items, 1);

    {
        let ws = ws_arc.lock().expect("ws degraded");
        // Other item is searchable, yet free-text marks IndexDegraded because 1 note failed to read.
        let ok_page = ws
            .query_items_page(&free_text_query("all", "healthy_body_canary_2d"), TODAY)
            .expect("healthy search");
        assert_eq!(ok_page.total_count, 1);
        assert_eq!(ok_page.items[0].item.id, id_ok);
        assert_eq!(ok_page.completeness, QueryCompleteness::Provisional);
        assert_eq!(
            ok_page.provisional_reason,
            Some(ProvisionalReason::IndexDegraded)
        );
        // has_note in state.db was NOT clobbered to false!
        assert_eq!(ws.get_nav_counts().expect("counts").noted, 1);
    }

    // Restore permissions and retry rebuild -> degraded_items becomes 0 and search reaches Final!
    drop(guard);
    coord.start();
    let recovered = coord.wait_until_settled();
    assert_eq!(recovered.phase, IndexRebuildPhase::Ready);
    assert_eq!(recovered.degraded_items, 0);

    let ws = ws_arc.lock().expect("ws recovered");
    let note_page = ws
        .query_items_page(
            &free_text_query("all", "locked_secret_note_canary_2d"),
            TODAY,
        )
        .expect("recovered note search");
    assert_eq!(note_page.completeness, QueryCompleteness::Final);
    assert!(note_page.provisional_reason.is_none());
    assert_eq!(note_page.total_count, 1);
    assert_eq!(note_page.items[0].item.id, id_bad);
}

#[test]
fn empty_snapshot_rebuild_reconciles_concurrent_ingest_before_ready() {
    let dir = tempdir().expect("tempdir empty race");
    // Open an empty workspace with deferred index rebuild.
    let ws = LibraryWorkspace::open_deferred_index_rebuild(dir.path()).expect("open empty");
    let ws_arc = Arc::new(Mutex::new(ws));

    // Pause deterministically AFTER load_rebuild_sources() returns [] and BEFORE
    // begin_rebuild_clear() wipes index.db (exact race window from PR #12 Codex P2 5066845489).
    let pre_clear_enter = Arc::new(Barrier::new(2));
    let pre_clear_release = Arc::new(Barrier::new(2));
    let hit_pre_clear = Arc::new(AtomicBool::new(false));
    let hook = {
        let pre_clear_enter = Arc::clone(&pre_clear_enter);
        let pre_clear_release = Arc::clone(&pre_clear_release);
        let hit_pre_clear = Arc::clone(&hit_pre_clear);
        Arc::new(move |status: &IndexRebuildStatus| {
            if status.phase == IndexRebuildPhase::Queued
                && !hit_pre_clear.swap(true, Ordering::SeqCst)
            {
                pre_clear_enter.wait();
                pre_clear_release.wait();
            }
            Ok(())
        })
    };

    let coord = IndexRebuildCoordinator::with_options(
        Arc::clone(&ws_arc),
        RebuildOptions {
            batch_hook: Some(hook),
            ..RebuildOptions::default()
        },
    );

    let started = coord.start();
    assert_eq!(started.phase, IndexRebuildPhase::Queued);

    // Worker has loaded an empty snapshot and is paused right before begin_rebuild_clear().
    pre_clear_enter.wait();
    let live_id = {
        let mut ws = ws_arc.lock().expect("lock ws for concurrent ingest");
        ingest_article(
            &mut ws,
            "https://empty-race.test/first",
            "空再構築レース記事 empty_race_title_2d",
            "empty_race_body_canary_2d 本文",
            T1,
        )
    };
    pre_clear_release.wait();

    // Worker now runs begin_rebuild_clear() (wiping the live write) and completes.
    let settled = coord.wait_until_settled();
    assert_eq!(settled.phase, IndexRebuildPhase::Ready);
    assert_eq!(settled.degraded_items, 0);
    assert!(settled.error.is_none());

    // Final free-text search MUST find the concurrently ingested clip (both title and body).
    let ws = ws_arc.lock().expect("lock ws after empty rebuild");
    let title_page = ws
        .query_items_page(&free_text_query("all", "empty_race_title_2d"), TODAY)
        .expect("title search after empty rebuild");
    assert_eq!(title_page.completeness, QueryCompleteness::Final);
    assert!(title_page.provisional_reason.is_none());
    assert_eq!(
        title_page.total_count, 1,
        "concurrently ingested item must be reconciled before empty rebuild marks Ready"
    );
    assert_eq!(title_page.items[0].item.id, live_id);

    let body_page = ws
        .query_items_page(&free_text_query("all", "empty_race_body_canary_2d"), TODAY)
        .expect("body search after empty rebuild");
    assert_eq!(body_page.completeness, QueryCompleteness::Final);
    assert_eq!(body_page.total_count, 1);
    assert_eq!(body_page.items[0].item.id, live_id);
}

#[cfg(unix)]
#[test]
fn reconcile_degrades_single_dirty_item_on_unreadable_note_without_failing_rebuild() {
    use std::os::unix::fs::PermissionsExt;

    struct PermGuard(std::path::PathBuf);
    impl Drop for PermGuard {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o644));
        }
    }

    let dir = tempdir().expect("tempdir reconcile degrade");
    let id_ok;
    let id_dirty;
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("seed open");
        id_ok = ingest_article(
            &mut ws,
            "https://reconcile-degrade.test/ok",
            "正常記事 reconcile_ok_2d",
            "reconcile_ok_body_2d",
            T1,
        );
        id_dirty = ingest_article(
            &mut ws,
            "https://reconcile-degrade.test/dirty",
            "更新対象記事 reconcile_dirty_title_2d",
            "reconcile_dirty_body_2d",
            T2,
        );
    }
    delete_index_files(dir.path());

    let ws = LibraryWorkspace::open_deferred_index_rebuild(dir.path()).expect("deferred open");
    let ws_arc = Arc::new(Mutex::new(ws));

    let phase_a_enter = Arc::new(Barrier::new(2));
    let phase_a_release = Arc::new(Barrier::new(2));
    let hit_a = Arc::new(AtomicBool::new(false));
    let hook = {
        let phase_a_enter = Arc::clone(&phase_a_enter);
        let phase_a_release = Arc::clone(&phase_a_release);
        let hit_a = Arc::clone(&hit_a);
        Arc::new(move |status: &IndexRebuildStatus| {
            if status.phase == IndexRebuildPhase::PhaseAMeta
                && status.meta_indexed == 0
                && !hit_a.swap(true, Ordering::SeqCst)
            {
                phase_a_enter.wait();
                phase_a_release.wait();
            }
            Ok(())
        })
    };

    let coord = IndexRebuildCoordinator::with_options(
        Arc::clone(&ws_arc),
        RebuildOptions {
            meta_batch_size: 1,
            body_batch_items: 1,
            body_batch_bytes: 1024,
            batch_hook: Some(hook),
        },
    );
    coord.start_if_needed();

    phase_a_enter.wait();
    let note_path = {
        let mut ws = ws_arc.lock().expect("lock ws during phase a");
        ws.save_note(&id_dirty, "reconcile_unreadable_note_canary_2d")
            .expect("concurrent save_note");
        let item = ws.get_item(&id_dirty).expect("get_item").expect("exists");
        let stem = item.file_stem.as_deref().unwrap_or(&item.id);
        dir.path().join(&item.path).join(format!("{stem}_note.md"))
    };
    fs::set_permissions(&note_path, fs::Permissions::from_mode(0o000)).expect("chmod 000");
    let guard = PermGuard(note_path.clone());
    assert!(
        fs::read(&note_path).is_err(),
        "chmod 000 must block reads (non-root vacuity guard)"
    );
    phase_a_release.wait();

    // Must complete with Ready + single-item degradation (NOT abort entire rebuild as Failed).
    let settled = coord.wait_until_settled();
    assert_eq!(settled.phase, IndexRebuildPhase::Ready);
    assert_eq!(settled.degraded_items, 1);
    assert!(settled.error.is_none());

    {
        let ws = ws_arc.lock().expect("lock ws after degraded reconcile");
        let ok_page = ws
            .query_items_page(&free_text_query("all", "reconcile_ok_body_2d"), TODAY)
            .expect("healthy item searchable");
        assert_eq!(ok_page.total_count, 1);
        assert_eq!(ok_page.items[0].item.id, id_ok);
        assert_eq!(ok_page.completeness, QueryCompleteness::Provisional);
        assert_eq!(
            ok_page.provisional_reason,
            Some(ProvisionalReason::IndexDegraded)
        );
        // Dirty item's title/body were still reconciled and has_note was preserved.
        let dirty_body_page = ws
            .query_items_page(&free_text_query("all", "reconcile_dirty_body_2d"), TODAY)
            .expect("dirty item body searchable");
        assert_eq!(dirty_body_page.total_count, 1);
        assert_eq!(dirty_body_page.items[0].item.id, id_dirty);
        assert_eq!(ws.get_nav_counts().expect("counts").noted, 1);
    }

    // Restore permissions and retry -> degraded_items drops to 0 and note search reaches Final.
    drop(guard);
    coord.start();
    let recovered = coord.wait_until_settled();
    assert_eq!(recovered.phase, IndexRebuildPhase::Ready);
    assert_eq!(recovered.degraded_items, 0);

    let ws = ws_arc.lock().expect("lock ws after recovery");
    let note_page = ws
        .query_items_page(
            &free_text_query("all", "reconcile_unreadable_note_canary_2d"),
            TODAY,
        )
        .expect("recovered note search");
    assert_eq!(note_page.completeness, QueryCompleteness::Final);
    assert_eq!(note_page.total_count, 1);
    assert_eq!(note_page.items[0].item.id, id_dirty);
}

#[test]
fn thirty_thousand_items_non_blocking_staged_rebuild_and_concurrent_queries() {
    let dir = tempdir().expect("tempdir 30k");

    // 1. Seed isolated 30,000-item catalog + representative physical article/note files.
    let mut records = Vec::with_capacity(TOTAL_30K);
    for i in 0..TOTAL_30K {
        let day = 1 + (i % 28);
        let month = 1 + ((i / 28) % 12);
        let id = format!("wc-2026{month:02}{day:02}-{i:05}");
        let format = match i % 20 {
            0..=11 => ClipFormat::Html,
            12..=14 => ClipFormat::Pdf,
            15..=16 => ClipFormat::Image,
            17 => ClipFormat::Video,
            18 => ClipFormat::Epub,
            _ => ClipFormat::Bundle,
        };
        let path = format!("clips/2026/{month:02}/{day:02}/{id}/");
        records.push(CatalogRecord {
            schema: 1,
            id: id.clone(),
            title: if i == 29_999 {
                "30k 最終カナリア記事 形態素検証".into()
            } else {
                format!("Clip Document #{i:05} SQLite WAL 設計")
            },
            url: format!("https://bench-{}.example.dev/docs/{i}", i % 100),
            host: format!("bench-{}.example.dev", i % 100),
            format,
            path,
            file_stem: id,
            saved_at: format!("2026-{month:02}-{day:02}T12:00:00Z"),
            updated_at: format!("2026-{month:02}-{day:02}T12:00:00Z"),
            size_bytes: 4096,
            excerpt: format!("Summary excerpt for item #{i:05}"),
            cover_url: None,
            cover_path: None,
            link_only: false,
            pages: None,
            duration_sec: None,
            dimensions: None,
            children: Vec::new(),
        });
    }
    write_catalog_jsonl_atomic(&dir.path().join("catalog.jsonl"), &records)
        .expect("write 30k catalog");

    // Write physical body files for 200 distributed items (including #00000 and #29999) so Phase B
    // performs real disk I/O + FTS5 trigram body indexing while staying fast enough for CI debug runs.
    let body_sample_text = "ローカルファースト知識ベースの本文テスト段落。SQLite FTS5 trigram で日本語全文検索を検証する。\n".repeat(40);
    for idx in (0..TOTAL_30K).step_by(150).chain(std::iter::once(29_999)) {
        let rec = &records[idx];
        let clip_dir = dir.path().join(&rec.path);
        fs::create_dir_all(&clip_dir).expect("create clip dir");
        let content = if idx == 29_999 {
            format!("canary_30k_tail_body_token_2d\n{body_sample_text}")
        } else {
            format!("body_sample_idx_{idx:05}\n{body_sample_text}")
        };
        fs::write(clip_dir.join("article.md"), content).expect("write article.md");
    }

    // Project catalog into state.db once (normal steady-state workspace), then delete index.db!
    {
        let ws =
            LibraryWorkspace::open_deferred_index_rebuild(dir.path()).expect("initial project");
        assert_eq!(ws.get_nav_counts().expect("counts").all, TOTAL_30K as u64);
    }
    delete_index_files(dir.path());

    // 2. Startup with missing index.db MUST NOT block waiting for 30k rebuild!
    let t_open = Instant::now();
    let ws = LibraryWorkspace::open_deferred_index_rebuild(dir.path()).expect("deferred 30k open");
    let open_ms = t_open.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(ws.index_rebuild_status().phase, IndexRebuildPhase::Queued);
    assert_eq!(ws.index_rebuild_status().total_items, TOTAL_30K as u64);

    let ws_arc = Arc::new(Mutex::new(ws));
    let coord = IndexRebuildCoordinator::new(Arc::clone(&ws_arc));

    let t_rebuild = Instant::now();
    coord.start_if_needed();

    // 3. Concurrently run foreground list/search queries while the 30k rebuild runs in background!
    let mut phase_a_elapsed_ms: Option<f64> = None;
    let mut observed_active_progress = false;
    let mut concurrent_list_latencies_ms: Vec<f64> = Vec::new();
    let mut observed_provisional_search = false;
    let mut last_meta_indexed: u64 = 0;
    let mut last_body_indexed: u64 = 0;

    loop {
        let st = coord.status();
        assert!(
            st.meta_indexed >= last_meta_indexed,
            "meta_indexed regressed: {} < {}",
            st.meta_indexed,
            last_meta_indexed
        );
        assert!(
            st.body_indexed >= last_body_indexed,
            "body_indexed regressed: {} < {}",
            st.body_indexed,
            last_body_indexed
        );
        last_meta_indexed = st.meta_indexed;
        last_body_indexed = st.body_indexed;

        if st.is_active() {
            observed_active_progress = true;
            if st.phase == IndexRebuildPhase::PhaseBBody && phase_a_elapsed_ms.is_none() {
                phase_a_elapsed_ms = Some(t_rebuild.elapsed().as_secs_f64() * 1000.0);
            }

            // Simulate interactive UI list browsing during rebuild (must stay responsive & Final).
            let t_q = Instant::now();
            let page = {
                let ws = ws_arc.lock().expect("lock ws for concurrent list query");
                ws.query_items_page(&free_text_query("all", ""), TODAY)
                    .expect("concurrent paged list")
            };
            let q_ms = t_q.elapsed().as_secs_f64() * 1000.0;
            concurrent_list_latencies_ms.push(q_ms);
            assert_eq!(page.completeness, QueryCompleteness::Final);
            assert_eq!(page.total_count, TOTAL_30K as u64);
            assert_eq!(page.items.len(), 50);

            // Also probe free-text search during active rebuild -> must return Provisional (never block/crash).
            let search = {
                let ws = ws_arc.lock().expect("lock ws for concurrent search");
                ws.query_items_page(&free_text_query("all", "形態素検証"), TODAY)
                    .expect("concurrent search")
            };
            if search.completeness == QueryCompleteness::Provisional {
                observed_provisional_search = true;
            }
            std::thread::sleep(Duration::from_millis(5));
        } else {
            break;
        }
    }

    let total_rebuild_ms = t_rebuild.elapsed().as_secs_f64() * 1000.0;
    let settled = coord.wait_until_settled();
    assert_eq!(settled.phase, IndexRebuildPhase::Ready);
    assert_eq!(settled.total_items, TOTAL_30K as u64);
    assert_eq!(settled.meta_indexed, TOTAL_30K as u64);
    assert_eq!(settled.body_indexed, TOTAL_30K as u64);
    assert_eq!(settled.degraded_items, 0);
    assert!(settled.error.is_none());

    assert!(
        observed_active_progress,
        "30k rebuild should execute asynchronously so foreground observes active state"
    );
    assert!(
        concurrent_list_latencies_ms.len() >= 5,
        "expected >= 5 interactive list queries to complete during 30k rebuild, got {}",
        concurrent_list_latencies_ms.len()
    );
    assert!(
        observed_provisional_search,
        "free-text search during active 30k rebuild must report provisional completeness"
    );

    concurrent_list_latencies_ms.sort_by(|a, b| a.total_cmp(b));
    let p50 = concurrent_list_latencies_ms[concurrent_list_latencies_ms.len() / 2];
    let p95 = concurrent_list_latencies_ms[(concurrent_list_latencies_ms.len() * 95) / 100];
    let max = *concurrent_list_latencies_ms.last().unwrap_or(&0.0);

    eprintln!(
        "[Slice 2D 30k] open={open_ms:.1}ms phaseA={:.1}ms total={total_rebuild_ms:.1}ms concurrent_queries={} list_p50={p50:.2}ms list_p95={p95:.2}ms list_max={max:.2}ms",
        phase_a_elapsed_ms.unwrap_or(total_rebuild_ms),
        concurrent_list_latencies_ms.len()
    );

    // 4. Final search verification on #29999 (title, 2-char bigram, and body-only canary)
    let ws = ws_arc.lock().expect("ws final 30k");
    let body_hit = ws
        .query_items_page(
            &free_text_query("all", "canary_30k_tail_body_token_2d"),
            TODAY,
        )
        .expect("30k tail body search");
    assert_eq!(body_hit.completeness, QueryCompleteness::Final);
    assert!(body_hit.provisional_reason.is_none());
    assert_eq!(body_hit.total_count, 1);
    assert_eq!(body_hit.items[0].item.id, records[29_999].id);

    let title_hit = ws
        .query_items_page(&free_text_query("all", "形態素検証"), TODAY)
        .expect("30k tail title search");
    assert_eq!(title_hit.completeness, QueryCompleteness::Final);
    assert_eq!(title_hit.total_count, 1);
    assert_eq!(title_hit.items[0].item.id, records[29_999].id);
}
