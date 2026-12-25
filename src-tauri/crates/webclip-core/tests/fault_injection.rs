//! Slice 2A: deterministic fault-injection integration tests across the four write
//! boundaries — original staging/placement, `catalog.jsonl` atomic write, `state.db`
//! transaction, and `index.db` sync (REQ-DATA-03 / REQ-NFR-02, TD-08).
//!
//! Fault types injected (all deterministic, no sleeps/timing):
//! - read-only workspace directories/files (write refusal)
//! - mid-write I/O errors (read-only flip between operations; ENOSPC-equivalent class)
//! - database locks held by a second connection (`BEGIN IMMEDIATE`)
//! - partial/corrupt artifacts (truncated spool, interrupted temp-write residue)
//! - crash simulation: dropping the workspace after a faulted step and restarting
//!   with `LibraryWorkspace::open`, which is the same on-disk state a process kill
//!   would leave, because every write step is atomic and synchronous.
//!
//! Required invariants (acceptance checklist): after any fault the system recovers
//! either the consistent old or the consistent committed-new version; uncommitted
//! operations never return success; index-only failures are distinguishable from
//! authority failures; retry after fault resolution loses or duplicates nothing.

#![cfg(unix)]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use tempfile::tempdir;
use webclip_core::model::{ClipFormat, DuplicatePolicy, IngestClipInput, ListQuery, SortOption};
use webclip_core::workspace::LibraryWorkspace;

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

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

fn pdf_input(url: &str, policy: DuplicatePolicy) -> IngestClipInput {
    IngestClipInput {
        title: "paper".into(),
        url: url.into(),
        format: ClipFormat::Pdf,
        collection: None,
        tags: None,
        body: Some("PDF の抽出本文".into()),
        original_html: None,
        excerpt: None,
        size_bytes: None,
        file_name: Some("paper.pdf".into()),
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

/// Makes paths read-only on creation and restores their original permissions on
/// drop, so even a panicking test never leaves the tempdir unremovable.
struct ReadonlyGuard {
    entries: Vec<(PathBuf, u32)>,
}

impl ReadonlyGuard {
    fn new() -> Self {
        Self {
            entries: Vec::new(),
        }
    }

    fn make_readonly(&mut self, path: &Path) {
        let meta = fs::metadata(path).expect("readonly target exists");
        let mode = meta.permissions().mode();
        self.entries.push((path.to_path_buf(), mode));
        let mut perms = meta.permissions();
        perms.set_mode(if meta.is_dir() { 0o555 } else { 0o444 });
        fs::set_permissions(path, perms).expect("chmod readonly");
    }
}

impl Drop for ReadonlyGuard {
    fn drop(&mut self) {
        for (path, mode) in self.entries.iter().rev() {
            if let Ok(meta) = fs::metadata(path) {
                let mut perms = meta.permissions();
                perms.set_mode(*mode);
                let _ = fs::set_permissions(path, perms);
            }
        }
    }
}

/// Holds a write lock (`BEGIN IMMEDIATE`) on the given SQLite database for as long
/// as the returned connection is alive. The workspace connections have no busy
/// timeout configured, so their writes fail immediately and deterministically.
fn hold_write_lock(db_path: &Path) -> rusqlite::Connection {
    let conn = rusqlite::Connection::open(db_path).expect("open lock connection");
    conn.execute_batch("BEGIN IMMEDIATE;")
        .expect("acquire write lock");
    conn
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
    .expect("query items")
    .iter()
    .map(|entry| entry.item.id.clone())
    .collect()
}

fn read_catalog_lines(root: &Path) -> String {
    fs::read_to_string(root.join("catalog.jsonl")).unwrap_or_default()
}

fn clip_dir(root: &Path, rel_path: &str) -> PathBuf {
    root.join(rel_path)
}

// ---------------------------------------------------------------------------
// ① original staging/placement + read-only fault
// ---------------------------------------------------------------------------

#[test]
fn create_with_readonly_workspace_root_fails_without_residue_and_retry_is_exact() {
    let dir = tempdir().expect("tempdir");
    let mut readonly = ReadonlyGuard::new();
    let pdf_bytes = b"%PDF-1.7\npayload-bytes\n".to_vec();
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        let mut input = pdf_input("https://example.test/ro.pdf", DuplicatePolicy::Detect);
        let token = stage(&mut ws, &pdf_bytes);
        readonly.make_readonly(dir.path());
        input.asset_token = Some(token);
        input.size_bytes = Some(pdf_bytes.len() as u64);
        let result = ws.ingest_clip(&input, "2026-12-15T09:00:00Z");
        assert!(
            result.is_err(),
            "uncommitted ingest must never report success"
        );
        assert!(
            !dir.path().join("catalog.jsonl").exists()
                || read_catalog_lines(dir.path()).trim().is_empty(),
            "no catalog entry may exist for the refused create"
        );
        assert!(
            !dir.path().join("clips").exists()
                || fs::read_dir(dir.path().join("clips"))
                    .map(|mut r| r.next().is_none())
                    .unwrap_or(true),
            "no clip directory residue may exist"
        );
    }
    drop(readonly);

    // Fault resolved: retrying the same ingest must succeed exactly once.
    let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    let mut input = pdf_input("https://example.test/ro.pdf", DuplicatePolicy::Detect);
    let token = stage(&mut ws, &pdf_bytes);
    input.asset_token = Some(token);
    input.size_bytes = Some(pdf_bytes.len() as u64);
    let created = ws
        .ingest_clip(&input, "2026-12-15T09:01:00Z")
        .expect("retry succeeds");
    assert_eq!(created.status, "created");
    let item_id = created.item.id.clone();
    let stored = fs::read(clip_dir(dir.path(), &created.item.path).join("original.pdf"))
        .expect("original persisted");
    assert_eq!(
        stored, pdf_bytes,
        "original bytes must be exact after retry"
    );

    drop(ws);
    let ws = LibraryWorkspace::open(dir.path()).expect("restart");
    assert!(
        ws.get_item(&item_id).expect("get").is_some(),
        "item survives restart"
    );
    assert_eq!(
        search_ids(&ws, "paper"),
        vec![item_id.clone()],
        "exactly one indexed copy"
    );
}

// ---------------------------------------------------------------------------
// ③ state.db lock on create: catalog committed, projection fails, restart heals
// ---------------------------------------------------------------------------

#[test]
fn create_state_lock_fails_projection_and_restart_heals_consistent_new_version() {
    let dir = tempdir().expect("tempdir");
    let pdf_bytes = b"%PDF-1.7\nstate-lock\n".to_vec();
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        let _lock = hold_write_lock(&dir.path().join("state.db"));

        let mut input = pdf_input(
            "https://example.test/locked-state.pdf",
            DuplicatePolicy::Detect,
        );
        let token = stage(&mut ws, &pdf_bytes);
        input.asset_token = Some(token);
        input.size_bytes = Some(pdf_bytes.len() as u64);
        let result = ws.ingest_clip(&input, "2026-12-15T09:00:00Z");
        assert!(
            result.is_err(),
            "projection failure must surface as an error, not success"
        );

        // The authority ordering (catalog before state) means the catalog record and the
        // original bytes are already durable and mutually consistent at this boundary.
        let catalog = read_catalog_lines(dir.path());
        assert!(
            catalog.contains("locked-state.pdf"),
            "catalog commit precedes the state projection"
        );
    }

    // Crash/restart boundary: open re-projects catalog.jsonl into state.db wholesale.
    let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    let items = search_ids(&ws, "paper");
    assert_eq!(
        items.len(),
        1,
        "exactly one item after re-projection, no duplication"
    );
    let item = ws.get_item(&items[0]).expect("get").expect("present");
    let stored = fs::read(clip_dir(dir.path(), &item.path).join("original.pdf")).expect("original");
    assert_eq!(
        stored, pdf_bytes,
        "original bytes exact after healing restart"
    );

    // Index catches up without any duplication after an explicit re-sync.
    ws.rebuild_index().expect("rebuild index");
    assert_eq!(search_ids(&ws, "paper"), vec![item.id.clone()]);
}

// ---------------------------------------------------------------------------
// ④ index.db lock: authority intact, failure distinguishable, rebuild consistent
// ---------------------------------------------------------------------------

#[test]
fn create_index_lock_failure_is_distinguishable_and_rebuild_restores_exactly_once() {
    let dir = tempdir().expect("tempdir");
    let pdf_bytes = b"%PDF-1.7\nindex-lock\n".to_vec();
    let item_path;
    let item_id;
    {
        // Seed an unrelated indexed item first: the startup rebuild only fires when the
        // index is completely empty, so this forces a genuine partial-gap scenario.
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        seed_article(
            &mut ws,
            "https://example.test/already-indexed",
            "既存の本文",
            "<html>x</html>",
        );
    }
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        let _lock = hold_write_lock(&dir.path().join("index.db"));

        let mut input = pdf_input(
            "https://example.test/locked-index.pdf",
            DuplicatePolicy::Detect,
        );
        let token = stage(&mut ws, &pdf_bytes);
        input.asset_token = Some(token);
        input.size_bytes = Some(pdf_bytes.len() as u64);
        let result = ws.ingest_clip(&input, "2026-12-15T09:00:00Z");
        assert!(result.is_err(), "index failure must surface as an error");

        // Index-only failure: every authority (catalog, state, original bytes) is
        // already committed and mutually consistent — distinguishable from an
        // authority failure, where the catalog record would be missing or stale.
        let catalog = read_catalog_lines(dir.path());
        assert!(
            catalog.contains("locked-index.pdf"),
            "authority catalog intact"
        );
        let line = catalog
            .lines()
            .find(|l| l.contains("locked-index.pdf"))
            .expect("record line");
        let record: serde_json::Value = serde_json::from_str(line).expect("parse catalog record");
        item_path = record["path"].as_str().expect("path").to_string();
        item_id = record["id"].as_str().expect("id").to_string();
        let stored =
            fs::read(clip_dir(dir.path(), &item_path).join("original.pdf")).expect("original");
        assert_eq!(stored, pdf_bytes, "authority original bytes intact");
    }

    let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    assert!(
        ws.get_item(&item_id).expect("get").is_some(),
        "state projection has the item — authority failure ruled out"
    );
    assert!(
        search_ids(&ws, "paper").is_empty(),
        "the faulted item is missing from search — a visible partial gap"
    );
    assert_eq!(
        search_ids(&ws, "既存").len(),
        1,
        "the previously indexed item is unaffected by the partial gap"
    );
    ws.rebuild_index().expect("rebuild heals derived index");
    assert_eq!(
        search_ids(&ws, "paper"),
        vec![item_id.clone()],
        "exactly one searchable copy after rebuild — no loss, no duplication"
    );
    assert_eq!(
        search_ids(&ws, "既存").len(),
        1,
        "seeded item still indexed exactly once"
    );
}

// ---------------------------------------------------------------------------
// ① partial write: truncated spool rejected, no partial original, retry exact
// ---------------------------------------------------------------------------

#[test]
fn truncated_spool_is_rejected_no_partial_original_and_retry_exact() {
    let dir = tempdir().expect("tempdir");
    let pdf_bytes = b"%PDF-1.7\nfull-payload-that-gets-truncated\n".to_vec();
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open");

    let token = stage(&mut ws, &pdf_bytes);
    // Mid-write corruption: the spool is truncated after the chunks land.
    let spool = dir.path().join(".ingest-staging").join(&token);
    let truncated = &pdf_bytes[..pdf_bytes.len() / 2];
    fs::write(&spool, truncated).expect("truncate spool");

    let mut input = pdf_input(
        "https://example.test/truncated.pdf",
        DuplicatePolicy::Detect,
    );
    input.asset_token = Some(token);
    input.size_bytes = Some(pdf_bytes.len() as u64);
    let result = ws.ingest_clip(&input, "2026-12-15T09:00:00Z");
    assert!(
        result.is_err(),
        "corrupt spool must never be persisted as a valid original"
    );
    assert!(
        !read_catalog_lines(dir.path()).contains("truncated.pdf"),
        "no catalog entry for the rejected ingest"
    );
    let clips = dir.path().join("clips");
    if clips.exists() {
        let partial_exists = fs::read_dir(&clips)
            .expect("read clips")
            .flatten()
            .any(|e| e.path().join("original.pdf").exists());
        assert!(!partial_exists, "no partial original may be published");
    }

    // Retry with a freshly staged intact asset: exact consistency, nothing lost.
    let mut retry = pdf_input(
        "https://example.test/truncated.pdf",
        DuplicatePolicy::Detect,
    );
    let token2 = stage(&mut ws, &pdf_bytes);
    retry.asset_token = Some(token2);
    retry.size_bytes = Some(pdf_bytes.len() as u64);
    let created = ws
        .ingest_clip(&retry, "2026-12-15T09:01:00Z")
        .expect("retry succeeds");
    assert_eq!(created.status, "created");
    let stored =
        fs::read(clip_dir(dir.path(), &created.item.path).join("original.pdf")).expect("original");
    assert_eq!(stored, pdf_bytes, "retry persists byte-exact original");
}

// ---------------------------------------------------------------------------
// ② catalog write failure on UPDATE: must not leave new originals with stale meta
// ---------------------------------------------------------------------------

/// Seeds an article item whose original.html / article.md are `v1` and returns its id/path.
fn seed_article(ws: &mut LibraryWorkspace, url: &str, body: &str, html: &str) -> (String, String) {
    let created = ws
        .ingest_clip(
            &article_input(url, body, html, DuplicatePolicy::Detect),
            "2026-12-15T08:00:00Z",
        )
        .expect("seed ingest");
    assert_eq!(created.status, "created");
    (created.item.id.clone(), created.item.path.clone())
}

fn catalog_record_for(root: &Path, id: &str) -> Option<serde_json::Value> {
    read_catalog_lines(root)
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .find(|rec| rec["id"].as_str() == Some(id))
}

#[test]
fn update_catalog_write_failure_leaves_no_stale_meta_new_original_mix() {
    let dir = tempdir().expect("tempdir");
    let mut readonly = ReadonlyGuard::new();
    let url = "https://example.test/catfail";
    let (id, rel) = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        seed_article(&mut ws, url, "本文 v1", "<html>v1</html>")
    };
    let item_dir = clip_dir(dir.path(), &rel);
    let html_v1 = fs::read(item_dir.join("original.html")).expect("v1 html");

    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
        // Fault injection: the catalog atomic write stages its temp file in the
        // workspace root, so a read-only root fails boundary ② deterministically —
        // after the new original files have already been written.
        readonly.make_readonly(dir.path());
        let update = article_input(
            url,
            "本文 v2 updated",
            "<html>v2-updated</html>",
            DuplicatePolicy::Update,
        );
        let result = ws.ingest_clip(&update, "2026-12-15T09:00:00Z");
        assert!(
            result.is_err(),
            "failed catalog commit must surface as an error"
        );
    }
    drop(readonly);

    // Invariant: recovery must be able to reach either the consistent old version or
    // the consistent committed-new version. A mix — stale catalog meta describing v1
    // while original.html/article.md already carry v2 — is forbidden.
    let rec = catalog_record_for(dir.path(), &id).expect("record exists");
    let meta_is_v1 = !rec["updated_at"].as_str().unwrap_or("").contains("09:00");
    let html_now = fs::read(item_dir.join("original.html")).expect("html present");
    let article_now = fs::read_to_string(item_dir.join("article.md")).expect("article present");
    let files_are_v1 =
        html_now == html_v1 && article_now.contains("本文 v1") && !article_now.contains("v2");
    let files_are_v2 = article_now.contains("本文 v2");
    assert!(
        (meta_is_v1 && files_are_v1) || (!meta_is_v1 && files_are_v2),
        "stale meta + new original mismatch: meta_is_v1={meta_is_v1} files_are_v1={files_are_v1} files_are_v2={files_are_v2}"
    );

    // Retry after the fault clears: the update commits exactly once, byte-exact.
    let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen for retry");
    let update = article_input(
        url,
        "本文 v2 updated",
        "<html>v2-updated</html>",
        DuplicatePolicy::Update,
    );
    let retried = ws
        .ingest_clip(&update, "2026-12-15T09:01:00Z")
        .expect("retry succeeds");
    assert_eq!(retried.status, "updated");
    assert_eq!(retried.item.id, id, "same item, no duplicate");
    let html_final = fs::read(item_dir.join("original.html")).expect("final html");
    assert_eq!(
        html_final,
        b"<html>v2-updated</html>".to_vec(),
        "new original byte-exact"
    );
    assert_eq!(
        search_ids(&ws, "updated"),
        vec![id.clone()],
        "exactly one indexed copy"
    );
}

// ---------------------------------------------------------------------------
// ③ state.db lock on UPDATE: catalog committed new, projection failed — restart
// must heal to the consistent NEW version (old bytes must not be resurrected)
// ---------------------------------------------------------------------------

#[test]
fn update_state_lock_after_catalog_commit_heals_to_new_version_without_mismatch() {
    let dir = tempdir().expect("tempdir");
    let url = "https://example.test/statelock-update";
    let (id, rel) = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        seed_article(&mut ws, url, "本文 v1", "<html>v1</html>")
    };
    let item_dir = clip_dir(dir.path(), &rel);

    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
        let _lock = hold_write_lock(&dir.path().join("state.db"));
        let update = article_input(url, "本文 v2", "<html>v2</html>", DuplicatePolicy::Update);
        let result = ws.ingest_clip(&update, "2026-12-15T09:00:00Z");
        assert!(result.is_err(), "projection failure must surface");
    }

    // The catalog commit is the point of no return: after restart the re-projection
    // exposes the committed new meta, and the on-disk originals must match it.
    let ws = LibraryWorkspace::open(dir.path()).expect("healing restart");
    let rec = catalog_record_for(dir.path(), &id).expect("record");
    let meta_is_v2 = rec["updated_at"].as_str().unwrap_or("").contains("09:00");
    let html_now = fs::read(item_dir.join("original.html")).expect("html");
    let article_now = fs::read_to_string(item_dir.join("article.md")).expect("article");
    if meta_is_v2 {
        assert_eq!(
            html_now,
            b"<html>v2</html>".to_vec(),
            "committed-new meta with resurrected old original is a forbidden mismatch"
        );
        assert!(
            article_now.contains("本文 v2"),
            "article must match committed meta"
        );
    }
    let item = ws.get_item(&id).expect("get").expect("present");
    assert_eq!(item.id, id, "same item survives, no duplication");
}

// ---------------------------------------------------------------------------
// ① mid-write I/O error during staging (ENOSPC-equivalent class): the second
// chunk write is refused after the first one landed
// ---------------------------------------------------------------------------

#[test]
fn mid_staging_write_failure_surfaces_error_and_clean_restage_succeeds() {
    let dir = tempdir().expect("tempdir");
    let mut readonly = ReadonlyGuard::new();
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open");

    let part1 = b"%PDF-1.7\nfirst-half\n".to_vec();
    let part2 = b"second-half\n".to_vec();
    let total = part1.len() + part2.len();
    let token = ws.begin_ingest_asset(total as u64).expect("begin");
    ws.append_ingest_asset_chunk(&token, &part1)
        .expect("first chunk lands");

    // The write of the second chunk fails mid-stream (read-only spool file).
    readonly.make_readonly(&dir.path().join(".ingest-staging").join(&token));
    let mid_err = ws.append_ingest_asset_chunk(&token, &part2);
    assert!(
        mid_err.is_err(),
        "mid-write I/O error must surface, never silently succeed"
    );
    drop(readonly);

    // After the fault clears, a clean restage + ingest is byte-exact and singular.
    ws.discard_ingest_asset(&token).ok();
    let mut bytes = part1.clone();
    bytes.extend_from_slice(&part2);
    let token2 = stage(&mut ws, &bytes);
    let mut input = pdf_input("https://example.test/midwrite.pdf", DuplicatePolicy::Detect);
    input.asset_token = Some(token2);
    input.size_bytes = Some(bytes.len() as u64);
    let created = ws
        .ingest_clip(&input, "2026-12-15T09:00:00Z")
        .expect("restaged ingest");
    assert_eq!(created.status, "created");
    let stored =
        fs::read(clip_dir(dir.path(), &created.item.path).join("original.pdf")).expect("original");
    assert_eq!(stored, bytes, "byte-exact after restage");
}

// ---------------------------------------------------------------------------
// crash residue at rest: interrupted atomic-write temp files and stale backup
// files neither corrupt nor resurrect anything
// ---------------------------------------------------------------------------

#[test]
fn crash_residue_temp_and_backup_files_do_not_corrupt_restart_or_writes() {
    let dir = tempdir().expect("tempdir");
    let url = "https://example.test/residue";
    let (id, rel) = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        seed_article(&mut ws, url, "本文 v1", "<html>v1</html>")
    };
    let item_dir = clip_dir(dir.path(), &rel);

    // Simulate process-kill residue: a half-written atomic temp file next to the
    // companion note, a stale ingest backup, and a truncated staging spool left by a
    // crashed transfer.
    fs::write(
        item_dir.join(".tmp-note-partial"),
        "half-written note bytes",
    )
    .expect("temp residue");
    fs::write(item_dir.join(".ingest-backup-deadbeef"), b"stale backup").expect("backup residue");
    fs::create_dir_all(dir.path().join(".ingest-staging")).expect("staging dir");
    fs::write(
        dir.path().join(".ingest-staging").join("crashed-token"),
        b"partial",
    )
    .expect("spool residue");

    let mut ws = LibraryWorkspace::open(dir.path()).expect("restart with residue");
    let item = ws.get_item(&id).expect("get").expect("item intact");
    assert_eq!(item.id, id);
    let html = fs::read(item_dir.join("original.html")).expect("html intact");
    assert_eq!(
        html,
        b"<html>v1</html>".to_vec(),
        "residue never resurrects or overwrites bytes"
    );
    assert!(
        !dir.path()
            .join(".ingest-staging")
            .join("crashed-token")
            .exists(),
        "startup sweeps crashed staging residue"
    );

    // Normal writes proceed unaffected by the residue.
    let update = article_input(url, "本文 v2", "<html>v2</html>", DuplicatePolicy::Update);
    let updated = ws
        .ingest_clip(&update, "2026-12-15T09:00:00Z")
        .expect("update works");
    assert_eq!(updated.status, "updated");
}

// ---------------------------------------------------------------------------
// partial write residue: corrupt catalog temp residue does not affect the next
// atomic catalog write, and the catalog itself stays parseable
// ---------------------------------------------------------------------------

#[test]
fn interrupted_catalog_temp_residue_does_not_break_next_commit() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
    seed_article(
        &mut ws,
        "https://example.test/temp-residue",
        "本文",
        "<html>v</html>",
    );

    // Process died mid-catalog-write: partial temp sibling left behind.
    for candidate in ["catalog.jsonl.tmp", "catalog.jsonl.tmp-partial"] {
        fs::write(dir.path().join(candidate), "{\"schema\":1,\"id\":\"trunc").expect("residue");
    }

    let before = read_catalog_lines(dir.path());
    let created = ws
        .ingest_clip(
            &article_input(
                "https://example.test/after-residue",
                "次",
                "<html>n</html>",
                DuplicatePolicy::Detect,
            ),
            "2026-12-15T09:00:00Z",
        )
        .expect("next ingest unaffected");
    assert_eq!(created.status, "created");
    let after = read_catalog_lines(dir.path());
    assert!(after.contains("temp-residue"), "prior records intact");
    assert!(after.contains("after-residue"), "new record committed");
    assert!(after.len() > before.len());
    for line in after.lines() {
        serde_json::from_str::<serde_json::Value>(line).expect("catalog lines stay parseable");
    }
}

// ---------------------------------------------------------------------------
// read-only fault on UPDATE entry: nothing may be mutated at all
// ---------------------------------------------------------------------------

#[test]
fn update_with_readonly_item_dir_fails_before_mutation_and_retry_exact() {
    let dir = tempdir().expect("tempdir");
    let mut readonly = ReadonlyGuard::new();
    let url = "https://example.test/ro-update";
    let (id, rel) = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        seed_article(&mut ws, url, "本文 v1", "<html>v1</html>")
    };
    let item_dir = clip_dir(dir.path(), &rel);
    let html_v1 = fs::read(item_dir.join("original.html")).expect("v1");

    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
        readonly.make_readonly(&item_dir);
        let update = article_input(url, "本文 v2", "<html>v2</html>", DuplicatePolicy::Update);
        let result = ws.ingest_clip(&update, "2026-12-15T09:00:00Z");
        assert!(result.is_err(), "refused update must error");
    }
    drop(readonly);

    // Exact old version: bytes and meta untouched.
    assert_eq!(
        fs::read(item_dir.join("original.html")).expect("html"),
        html_v1
    );
    assert!(
        fs::read_to_string(item_dir.join("article.md"))
            .expect("article")
            .contains("本文 v1")
    );
    let rec = catalog_record_for(dir.path(), &id).expect("record");
    assert!(
        !rec["updated_at"].as_str().unwrap_or("").contains("09:00"),
        "meta untouched"
    );

    let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen for retry");
    let update = article_input(url, "本文 v2", "<html>v2</html>", DuplicatePolicy::Update);
    let retried = ws
        .ingest_clip(&update, "2026-12-15T09:01:00Z")
        .expect("retry");
    assert_eq!(retried.status, "updated");
    assert_eq!(retried.item.id, id);
}

// ---------------------------------------------------------------------------
// ③ state.db lock on BINARY UPDATE: catalog commits new meta, projection fails —
// the pre-overwrite backup must NOT resurrect old bytes underneath committed-new
// meta (forbidden mismatch in the opposite direction)
// ---------------------------------------------------------------------------

#[test]
fn update_binary_state_lock_never_pairs_committed_new_meta_with_resurrected_old_bytes() {
    let dir = tempdir().expect("tempdir");
    let url = "https://example.test/bin-state-lock.pdf";
    let v1 = b"%PDF-1.7\nversion-one\n".to_vec();
    let v2 = b"%PDF-1.7\nversion-two-longer-payload\n".to_vec();

    let (id, rel) = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        let mut input = pdf_input(url, DuplicatePolicy::Detect);
        let token = stage(&mut ws, &v1);
        input.asset_token = Some(token);
        input.size_bytes = Some(v1.len() as u64);
        let created = ws
            .ingest_clip(&input, "2026-12-15T08:00:00Z")
            .expect("seed");
        (created.item.id.clone(), created.item.path.clone())
    };
    let original = clip_dir(dir.path(), &rel).join("original.pdf");

    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
        let _lock = hold_write_lock(&dir.path().join("state.db"));
        let mut update = pdf_input(url, DuplicatePolicy::Update);
        let token = stage(&mut ws, &v2);
        update.asset_token = Some(token);
        update.size_bytes = Some(v2.len() as u64);
        let result = ws.ingest_clip(&update, "2026-12-15T09:00:00Z");
        assert!(result.is_err(), "projection failure must surface");
    }

    let rec = catalog_record_for(dir.path(), &id).expect("record");
    let meta_is_v2 = rec["updated_at"].as_str().unwrap_or("").contains("09:00");
    let bytes_now = fs::read(&original).expect("original present");
    let consistent = (meta_is_v2 && bytes_now == v2) || (!meta_is_v2 && bytes_now == v1);
    assert!(
        consistent,
        "meta/original mismatch: meta_is_v2={meta_is_v2} bytes_match_v1={} bytes_match_v2={}",
        bytes_now == v1,
        bytes_now == v2
    );

    // Recovery after fault resolution: re-running the update converges to exactly
    // the committed new version, byte-exact, with no duplication.
    let mut ws = LibraryWorkspace::open(dir.path()).expect("healing restart");
    let mut retry = pdf_input(url, DuplicatePolicy::Update);
    let token = stage(&mut ws, &v2);
    retry.asset_token = Some(token);
    retry.size_bytes = Some(v2.len() as u64);
    let retried = ws
        .ingest_clip(&retry, "2026-12-15T09:01:00Z")
        .expect("retry");
    assert_eq!(retried.item.id, id, "same item — no duplicate");
    assert_eq!(fs::read(&original).expect("final"), v2, "final bytes exact");
}

// ---------------------------------------------------------------------------
// companion note writes: state.db lock during save_note — the note file is the
// authority for content; error surfaces; retry converges without loss
// ---------------------------------------------------------------------------

#[test]
fn save_note_state_lock_surfaces_error_keeps_file_and_retry_converges() {
    let dir = tempdir().expect("tempdir");
    let url = "https://example.test/note-lock";
    let (id, rel) = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        seed_article(&mut ws, url, "本文", "<html>v</html>")
    };
    let item_dir = clip_dir(dir.path(), &rel);

    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
        let _lock = hold_write_lock(&dir.path().join("state.db"));
        let result = ws.save_note(&id, "障害中のメモ内容");
        assert!(
            result.is_err(),
            "state failure must surface as an error, not success"
        );
    }

    // The companion file is the note authority: content on disk is never lost.
    let note_files: Vec<_> = fs::read_dir(&item_dir)
        .expect("read item dir")
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with("_note.md"))
        .collect();
    assert_eq!(
        note_files.len(),
        1,
        "exactly one note file, no partial duplicates"
    );
    let on_disk = fs::read_to_string(note_files[0].path()).expect("note file");
    assert!(
        on_disk.contains("障害中のメモ内容"),
        "note content survived the faulted write"
    );

    // Retry after the fault clears: fully consistent, exactly once.
    let mut ws = LibraryWorkspace::open(dir.path()).expect("restart");
    ws.save_note(&id, "障害中のメモ内容")
        .expect("retry succeeds");
    let note = ws.get_note(&id).expect("read note");
    assert!(
        note.contains("障害中のメモ内容"),
        "note readable after retry"
    );
    assert_eq!(
        search_ids(&ws, "メモ内容"),
        vec![id.clone()],
        "note indexed exactly once"
    );
}

// ---------------------------------------------------------------------------
// companion note writes: read-only item dir — the pre-existing note is untouched
// ---------------------------------------------------------------------------

#[test]
fn save_note_readonly_dir_preserves_prior_note_byte_exact() {
    let dir = tempdir().expect("tempdir");
    let mut readonly = ReadonlyGuard::new();
    let url = "https://example.test/note-ro";
    let (id, rel) = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        let (id, rel) = seed_article(&mut ws, url, "本文", "<html>v</html>");
        ws.save_note(&id, "既存メモ").expect("seed note");
        (id, rel)
    };
    let item_dir = clip_dir(dir.path(), &rel);
    let note_path = fs::read_dir(&item_dir)
        .expect("read dir")
        .flatten()
        .map(|e| e.path())
        .find(|p| {
            p.file_name()
                .unwrap()
                .to_string_lossy()
                .ends_with("_note.md")
        })
        .expect("note file");
    let before = fs::read(&note_path).expect("before bytes");

    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
        readonly.make_readonly(&item_dir);
        let result = ws.save_note(&id, "書き込めないはずの新メモ");
        assert!(result.is_err(), "refused write must error");
    }
    drop(readonly);

    assert_eq!(
        fs::read(&note_path).expect("after"),
        before,
        "prior note byte-exact, no partial write"
    );
    let mut ws = LibraryWorkspace::open(dir.path()).expect("restart");
    ws.save_note(&id, "書き込めないはずの新メモ")
        .expect("retry succeeds");
    assert!(ws.get_note(&id).expect("note").contains("新メモ"));
}

// ---------------------------------------------------------------------------
// quotation markers: read-only item dir — state write succeeds but the companion
// file publish fails; error surfaces and the retry converges with no duplication
// ---------------------------------------------------------------------------

#[test]
fn upsert_marker_readonly_dir_errors_and_retry_converges_without_duplication() {
    let dir = tempdir().expect("tempdir");
    let mut readonly = ReadonlyGuard::new();
    let url = "https://example.test/marker-ro";
    let (id, rel) = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        seed_article(&mut ws, url, "引用対象の本文", "<html>v</html>")
    };
    let item_dir = clip_dir(dir.path(), &rel);

    let marker = webclip_core::model::Marker {
        id: "m1".into(),
        item_id: id.clone(),
        child_id: None,
        order: 1.0,
        color: webclip_core::model::MarkerColor::Yellow,
        quote: "引用対象の本文".into(),
        note: Some("引用メモ".into()),
        anchor: String::new(),
        created: "2026-12-15T09:00:00Z".into(),
        manual: None,
    };

    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
        readonly.make_readonly(&item_dir);
        let result = ws.upsert_marker(&marker);
        assert!(result.is_err(), "companion publish failure must surface");
    }
    drop(readonly);

    // Retry after fault resolution: quotation file regenerates from state exactly once.
    let mut ws = LibraryWorkspace::open(dir.path()).expect("restart");
    ws.upsert_marker(&marker).expect("retry succeeds");
    let markers = ws.get_markers(&id).expect("markers");
    assert_eq!(markers.len(), 1, "no duplicated markers after retry");
    assert_eq!(markers[0].quote, "引用対象の本文");
    let quotation_files: Vec<_> = fs::read_dir(&item_dir)
        .expect("read dir")
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with("_quotation.md"))
        .collect();
    assert_eq!(quotation_files.len(), 1, "exactly one quotation file");
    let content = fs::read_to_string(quotation_files[0].path()).expect("quotation content");
    assert!(
        content.contains("引用対象の本文"),
        "quote persisted to companion file"
    );
    assert!(content.contains("引用メモ"), "quote note persisted");
}

// ---------------------------------------------------------------------------
// ② catalog write failure on CREATE: freshly published files are rolled back —
// the consistent pre-create state is "nothing", not orphaned half-published files
// ---------------------------------------------------------------------------

#[test]
fn create_catalog_write_failure_rolls_back_fresh_files_and_retry_is_exact() {
    let dir = tempdir().expect("tempdir");
    let pdf_bytes = b"%PDF-1.7\ncreate-rollback\n".to_vec();
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        // Deterministic boundary-② failure: the catalog path as a directory breaks the
        // read-modify-write after the original files have been published.
        fs::create_dir(dir.path().join("catalog.jsonl")).expect("catalog as dir");

        let mut input = pdf_input(
            "https://example.test/create-rollback.pdf",
            DuplicatePolicy::Detect,
        );
        let token = stage(&mut ws, &pdf_bytes);
        input.asset_token = Some(token);
        input.size_bytes = Some(pdf_bytes.len() as u64);
        let result = ws.ingest_clip(&input, "2026-12-15T09:00:00Z");
        assert!(result.is_err(), "catalog failure must abort the create");

        // No half-published original may be left behind for a never-committed create.
        // (`clips/<date>/<id>-<slug>/` is two levels deep — walk recursively.)
        fn collect_files(base: &Path, out: &mut Vec<PathBuf>) {
            if let Ok(entries) = fs::read_dir(base) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.is_dir() {
                        collect_files(&path, out);
                    } else {
                        out.push(path);
                    }
                }
            }
        }
        let mut leftover_files = Vec::new();
        collect_files(&dir.path().join("clips"), &mut leftover_files);
        leftover_files.retain(|p| {
            let name = p.file_name().unwrap().to_string_lossy().into_owned();
            !name.starts_with(".ingest-backup-")
        });
        assert!(
            leftover_files.is_empty(),
            "no orphaned originals: {leftover_files:?}"
        );

        fs::remove_dir(dir.path().join("catalog.jsonl")).expect("restore catalog path");
    }

    // Retry after fault resolution: exact single copy, byte-exact.
    let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    let mut input = pdf_input(
        "https://example.test/create-rollback.pdf",
        DuplicatePolicy::Detect,
    );
    let token = stage(&mut ws, &pdf_bytes);
    input.asset_token = Some(token);
    input.size_bytes = Some(pdf_bytes.len() as u64);
    let created = ws
        .ingest_clip(&input, "2026-12-15T09:01:00Z")
        .expect("retry succeeds");
    assert_eq!(created.status, "created");
    let stored =
        fs::read(clip_dir(dir.path(), &created.item.path).join("original.pdf")).expect("original");
    assert_eq!(stored, pdf_bytes);
    assert_eq!(
        search_ids(&ws, "paper"),
        vec![created.item.id.clone()],
        "exactly one copy"
    );
}

// ---------------------------------------------------------------------------
// Backup guard hardening regressions (PR #9 bot review, Slice 2A final round)
// ---------------------------------------------------------------------------

/// Regression: an update must never delete unrelated pre-existing files that merely
/// share the backup-file naming prefix. Before the fix, `backup()` unconditionally
/// removed any existing `.ingest-backup-{file_name}` before linking, destroying
/// residue that did not belong to the current transaction.
#[test]
fn stale_backup_residue_is_never_deleted_by_update_transactions() {
    let dir = tempdir().expect("tempdir");
    let url = "https://example.test/sentinel-backup";
    let (_id, rel) = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        seed_article(&mut ws, url, "本文 v1", "<html>v1</html>")
    };
    let item_dir = clip_dir(dir.path(), &rel);
    let sentinel = item_dir.join(".ingest-backup-article.md");
    fs::write(&sentinel, b"sentinel-unrelated-bytes").expect("plant sentinel");

    // Successful update transaction.
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
        let update = article_input(url, "本文 v2", "<html>v2</html>", DuplicatePolicy::Update);
        ws.ingest_clip(&update, "2026-12-15T09:00:00Z")
            .expect("update succeeds");
    }
    assert_eq!(
        fs::read(&sentinel).unwrap_or_default(),
        b"sentinel-unrelated-bytes".to_vec(),
        "unrelated backup residue must survive a committed transaction byte-exact"
    );

    // Failed update transaction (read-only root faults the catalog commit after the
    // payload writes): the rollback must not touch the unrelated file either.
    let mut readonly = ReadonlyGuard::new();
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
        readonly.make_readonly(dir.path());
        let update = article_input(url, "本文 v3", "<html>v3</html>", DuplicatePolicy::Update);
        assert!(
            ws.ingest_clip(&update, "2026-12-15T09:30:00Z").is_err(),
            "faulted update must surface an error"
        );
    }
    assert_eq!(
        fs::read(&sentinel).unwrap_or_default(),
        b"sentinel-unrelated-bytes".to_vec(),
        "unrelated backup residue must survive a rolled-back transaction byte-exact"
    );
}

/// Regression: ingest must validate symlinked workspace paths *before* the backup
/// guard performs any filesystem IO on them. Before the fix, `backup()` ran first:
/// the hard link captured the symlink *itself*, and because backup and target then
/// shared one inode the rollback rename was a no-op — leaving a permanent backup
/// residue inside the workspace through which the workspace-external victim stayed
/// reachable, even though the update reported an error. On filesystems without hard
/// links the copy fallback would additionally duplicate the victim bytes into the
/// workspace.
#[test]
fn update_through_symlinked_payload_errors_without_touching_external_file() {
    let dir = tempdir().expect("tempdir");
    // Victim lives outside the workspace root entirely.
    let external = tempdir().expect("external dir");
    let victim = external.path().join("victim.txt");
    fs::write(&victim, b"victim-external-bytes").expect("victim");

    let url = "https://example.test/symlinked";
    let (_id, rel) = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        seed_article(&mut ws, url, "本文 v1", "<html>v1</html>")
    };
    let item_dir = clip_dir(dir.path(), &rel);
    let article_target = item_dir.join("article.md");
    fs::remove_file(&article_target).expect("remove real article");
    std::os::unix::fs::symlink(&victim, &article_target).expect("plant symlink");

    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("reopen");
        let update = article_input(url, "本文 v2", "<html>v2</html>", DuplicatePolicy::Update);
        assert!(
            ws.ingest_clip(&update, "2026-12-15T09:00:00Z").is_err(),
            "symlinked payload target must be rejected, never updated"
        );
    }

    assert_eq!(
        fs::read(&victim).expect("victim readable"),
        b"victim-external-bytes".to_vec(),
        "workspace-external file must remain byte-exact"
    );
    let symlink_meta = fs::symlink_metadata(&article_target).expect("article path present");
    assert!(
        symlink_meta.file_type().is_symlink(),
        "the symlink itself must survive the rejected update; it must not be replaced \
         by a copy or hard link of the external victim bytes"
    );
    let backup_residue: Vec<_> = fs::read_dir(&item_dir)
        .expect("list item dir")
        .filter_map(|entry| entry.ok())
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with(".ingest-backup-")
        })
        .collect();
    assert!(
        backup_residue.is_empty(),
        "no backup artifact may be created through a symlinked path: {backup_residue:?}"
    );
    let external_names: Vec<String> = fs::read_dir(external.path())
        .expect("list external")
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(
        external_names,
        vec!["victim.txt".to_string()],
        "no backup or residue may appear in the external directory"
    );
}
