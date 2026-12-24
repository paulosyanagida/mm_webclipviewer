//! Slice 1B: disk-spooled staging lifecycle, consumption semantics, limits, TTL,
//! and crash-residue cleanup (REQ-INGEST-03).
use tempfile::tempdir;
use webclip_core::model::{ClipFormat, DuplicatePolicy, IngestClipInput};
use webclip_core::workspace::LibraryWorkspace;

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
    let token = ws.begin_ingest_asset(bytes.len() as u64).expect("begin");
    ws.append_ingest_asset_chunk(&token, bytes).expect("append");
    token
}

fn spool_count(root: &std::path::Path) -> usize {
    let dir = root.join(".ingest-staging");
    if !dir.is_dir() {
        return 0;
    }
    std::fs::read_dir(&dir)
        .expect("read staging dir")
        .flatten()
        .count()
}

#[test]
fn duplicate_detect_does_not_consume_staged_asset() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
    let first = ws
        .ingest_clip(
            &pdf_input("https://example.test/paper.pdf", DuplicatePolicy::Detect),
            "2026-12-15T09:00:00Z",
        )
        .expect("seed existing item");
    assert_eq!(first.status, "created");

    let pdf_bytes = b"%PDF-1.7\nbinary\n".to_vec();
    let token = stage(&mut ws, &pdf_bytes);
    let mut probe = pdf_input("https://example.test/paper.pdf", DuplicatePolicy::Detect);
    probe.asset_token = Some(token.clone());
    probe.size_bytes = Some(pdf_bytes.len() as u64);
    let dup = ws
        .ingest_clip(&probe, "2026-12-15T10:00:00Z")
        .expect("duplicate probe succeeds");
    assert_eq!(dup.status, "duplicate_found");

    // Token must survive: retry as create_new with the same token, no re-transfer.
    let mut create = pdf_input("https://example.test/paper.pdf", DuplicatePolicy::CreateNew);
    create.asset_token = Some(token);
    create.size_bytes = Some(pdf_bytes.len() as u64);
    let created = ws
        .ingest_clip(&create, "2026-12-15T10:01:00Z")
        .expect("save-confirmed ingest reuses staged token");
    assert_eq!(created.status, "created");
    let stored = std::fs::read(dir.path().join(&created.item.path).join("original.pdf"))
        .expect("original written");
    assert_eq!(stored, pdf_bytes);
    assert_eq!(spool_count(dir.path()), 0, "spool consumed after save");
}

#[test]
fn link_only_save_does_not_consume_staged_asset() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
    let pdf_bytes = b"%PDF-1.7\nbinary\n".to_vec();
    let token = stage(&mut ws, &pdf_bytes);

    let mut link_only = pdf_input(
        "https://example.test/paper-linkonly.pdf",
        DuplicatePolicy::Detect,
    );
    link_only.asset_token = Some(token.clone());
    link_only.link_only = Some(true);
    link_only.size_bytes = Some(pdf_bytes.len() as u64);
    let created = ws
        .ingest_clip(&link_only, "2026-12-15T10:00:00Z")
        .expect("link-only save");
    assert_eq!(created.item.path, "");
    assert_eq!(
        spool_count(dir.path()),
        1,
        "spool retained when payload not written"
    );

    let mut full = pdf_input(
        "https://example.test/paper-linkonly.pdf",
        DuplicatePolicy::Update,
    );
    full.asset_token = Some(token);
    full.size_bytes = Some(pdf_bytes.len() as u64);
    let updated = ws
        .ingest_clip(&full, "2026-12-15T10:01:00Z")
        .expect("payload save consumes token");
    assert_eq!(updated.status, "updated");
    assert_eq!(spool_count(dir.path()), 0);
}

#[test]
fn single_size_cap_rejects_begin() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
    // Default limit is 100 MiB; lower it to 1 MiB for the test.
    let mut settings = ws.state().get_app_settings().expect("settings");
    settings.max_import_size_mb = 1;
    ws.state_mut()
        .save_app_settings(&settings)
        .expect("save settings");
    let err = ws
        .begin_ingest_asset(1024 * 1024 + 1)
        .expect_err("over-limit single asset rejected");
    assert!(err.to_string().contains("import limit"), "{err}");
}

#[test]
fn count_cap_rejects_fifth_asset() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
    let mut tokens = Vec::new();
    for _ in 0..4 {
        tokens.push(ws.begin_ingest_asset(1).expect("within count cap"));
    }
    let err = ws.begin_ingest_asset(1).expect_err("fifth asset rejected");
    assert!(err.to_string().contains("too many"), "{err}");
    for token in tokens {
        ws.discard_ingest_asset(&token).expect("discard");
    }
    ws.begin_ingest_asset(1).expect("cap frees after discard");
}

#[test]
fn total_bytes_cap_rejects_overflow() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
    let mut settings = ws.state().get_app_settings().expect("settings");
    settings.max_import_size_mb = 1;
    ws.state_mut()
        .save_app_settings(&settings)
        .expect("save settings");
    // Total cap = 2 x 1 MiB. Stage two 1 MiB assets, third must fail.
    ws.begin_ingest_asset(1024 * 1024)
        .expect("first within total");
    ws.begin_ingest_asset(1024 * 1024)
        .expect("second within total");
    let err = ws.begin_ingest_asset(1).expect_err("total cap exceeded");
    assert!(err.to_string().contains("total bytes cap"), "{err}");
}

#[test]
fn expired_asset_is_swept_and_rejects_append() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
    ws.set_ingest_staging_ttl_seconds(0);
    let token = ws.begin_ingest_asset(4).expect("begin");
    std::thread::sleep(std::time::Duration::from_millis(5));
    let err = ws
        .append_ingest_asset_chunk(&token, b"ab")
        .expect_err("expired token rejects append");
    assert!(err.to_string().contains("expired"), "{err}");
    assert_eq!(spool_count(dir.path()), 0, "expired spool swept");
}

#[test]
fn crash_residue_is_cleaned_on_open() {
    let dir = tempdir().expect("tempdir");
    {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        let _token = stage(&mut ws, b"%PDF-residue");
        assert_eq!(spool_count(dir.path()), 1);
    }
    // Simulate crash: workspace dropped without ingest/discard.
    let mut reopened = LibraryWorkspace::open(dir.path()).expect("reopen");
    assert_eq!(spool_count(dir.path()), 0, "residue cleaned on open");
    // Staging still works afterwards.
    let token = stage(&mut reopened, b"%PDF-fresh");
    let mut input = pdf_input("file:///local/fresh.pdf", DuplicatePolicy::Detect);
    input.asset_token = Some(token);
    input.size_bytes = Some(10);
    let created = reopened
        .ingest_clip(&input, "2026-12-15T10:00:00Z")
        .expect("ingest after cleanup");
    assert_eq!(created.status, "created");
}

#[test]
fn append_beyond_declared_size_is_rejected() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
    let token = ws.begin_ingest_asset(4).expect("begin");
    ws.append_ingest_asset_chunk(&token, b"abc")
        .expect("first chunk");
    let err = ws
        .append_ingest_asset_chunk(&token, b"de")
        .expect_err("overflowing chunk rejected");
    assert!(
        err.to_string().contains("more bytes than declared"),
        "{err}"
    );
}

#[test]
fn unknown_token_append_errors_and_discard_is_noop() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
    let err = ws
        .append_ingest_asset_chunk("ingest-asset-unknown", b"ab")
        .expect_err("unknown token rejected");
    assert!(err.to_string().contains("not found"), "{err}");
    ws.discard_ingest_asset("ingest-asset-unknown")
        .expect("discard of unknown token is idempotent");
}

#[test]
fn incomplete_staged_asset_cannot_be_persisted() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
    let token = ws.begin_ingest_asset(100).expect("begin");
    ws.append_ingest_asset_chunk(&token, b"partial")
        .expect("partial chunk");
    let mut input = pdf_input("file:///local/paper.pdf", DuplicatePolicy::Detect);
    input.asset_token = Some(token);
    input.size_bytes = Some(100);
    let err = ws
        .ingest_clip(&input, "2026-12-15T10:00:00Z")
        .expect_err("incomplete asset cannot persist");
    assert!(err.to_string().contains("incomplete"), "{err}");
    assert_eq!(
        spool_count(dir.path()),
        1,
        "incomplete spool retained for more appends"
    );
}

/// Slice 1B review: the token must survive ingest failures that happen after the asset
/// bytes reached their target, so a retry can commit without re-transfer (consume-on-commit).
#[test]
fn retry_after_late_failure_commits_without_retransfer() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
    let payload: Vec<u8> = (0u16..=255).map(|b| b as u8).collect();
    let token = ws
        .begin_ingest_asset(payload.len() as u64)
        .expect("begin staging");
    ws.append_ingest_asset_chunk(&token, &payload)
        .expect("append chunk");

    // Force a post-move failure: catalog.jsonl as a directory makes the catalog append fail
    // after the original bytes have already been moved into the clip directory.
    let catalog_path = dir.path().join("catalog.jsonl");
    std::fs::create_dir(&catalog_path).expect("make catalog a directory");

    let input = IngestClipInput {
        title: "retry me".into(),
        url: "file:///local/retry.pdf".into(),
        format: ClipFormat::Pdf,
        collection: None,
        tags: None,
        body: Some("retry body".into()),
        original_html: None,
        excerpt: None,
        size_bytes: Some(payload.len() as u64),
        file_name: Some("retry.pdf".into()),
        asset_token: Some(token.clone()),
        link_only: Some(false),
        failure_reason: None,
        duplicate_policy: DuplicatePolicy::Detect,
    };
    ws.ingest_clip(&input, "2026-12-15T10:00:00Z")
        .expect_err("catalog write must fail while catalog.jsonl is a directory");

    // Repair the environment and retry with the SAME token: no re-transfer is needed.
    std::fs::remove_dir(&catalog_path).expect("remove catalog directory");
    let retry = ws
        .ingest_clip(&input, "2026-12-15T10:01:00Z")
        .expect("retry with the same token must succeed");
    assert_eq!(retry.status, "created");
    let stored = std::fs::read(dir.path().join(&retry.item.path).join("original.pdf"))
        .expect("read original.pdf");
    assert_eq!(stored, payload, "retried payload must be byte-identical");
}

#[cfg(unix)]
#[test]
fn staging_dir_and_spool_use_owner_only_permissions() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
    let token = ws.begin_ingest_asset(4).expect("begin staging");
    ws.append_ingest_asset_chunk(&token, b"test")
        .expect("append chunk");
    let staging = dir.path().join(".ingest-staging");
    let dir_mode = std::fs::metadata(&staging)
        .expect("staging dir meta")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(
        dir_mode, 0o700,
        "staging dir must be owner-only, got {dir_mode:o}"
    );
    let spool = staging.join(&token);
    let file_mode = std::fs::metadata(&spool)
        .expect("spool meta")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(
        file_mode, 0o600,
        "spool file must be owner-only, got {file_mode:o}"
    );
}

/// Slice 1B review round 2: updating an existing clip with a different-bytes same-name
/// original must atomically replace the old payload, not fail on the hard-link collision.
#[test]
fn update_replaces_existing_original_with_new_bytes() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");

    let v1: Vec<u8> = vec![1u8; 64];
    let token1 = ws.begin_ingest_asset(v1.len() as u64).expect("begin v1");
    ws.append_ingest_asset_chunk(&token1, &v1)
        .expect("append v1");
    let input_v1 = IngestClipInput {
        title: "report".into(),
        url: "https://example.test/report.pdf".into(),
        format: ClipFormat::Pdf,
        collection: None,
        tags: None,
        body: Some("v1 body".into()),
        original_html: None,
        excerpt: None,
        size_bytes: Some(v1.len() as u64),
        file_name: Some("report.pdf".into()),
        asset_token: Some(token1),
        link_only: Some(false),
        failure_reason: None,
        duplicate_policy: DuplicatePolicy::Detect,
    };
    let created = ws
        .ingest_clip(&input_v1, "2026-12-15T10:00:00Z")
        .expect("create v1");
    assert_eq!(created.status, "created");

    let v2: Vec<u8> = vec![2u8; 96];
    let token2 = ws.begin_ingest_asset(v2.len() as u64).expect("begin v2");
    ws.append_ingest_asset_chunk(&token2, &v2)
        .expect("append v2");
    let input_v2 = IngestClipInput {
        asset_token: Some(token2),
        body: Some("v2 body".into()),
        size_bytes: Some(v2.len() as u64),
        duplicate_policy: DuplicatePolicy::Update,
        ..input_v1.clone()
    };
    let updated = ws
        .ingest_clip(&input_v2, "2026-12-15T10:05:00Z")
        .expect("update with different bytes must succeed");
    assert_eq!(updated.status, "updated");
    let stored = std::fs::read(dir.path().join(&updated.item.path).join("original.pdf"))
        .expect("read original.pdf");
    assert_eq!(
        stored, v2,
        "original must be atomically replaced with v2 bytes"
    );
}

/// Final review round: when an update overwrites the existing original but the catalog
/// commit then fails, the previous original bytes and metadata must survive intact —
/// the update must not lose the only copy of the old payload.
#[test]
fn failed_update_restores_previous_original_and_metadata() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");

    let v1: Vec<u8> = vec![1u8; 64];
    let token1 = ws.begin_ingest_asset(v1.len() as u64).expect("begin v1");
    ws.append_ingest_asset_chunk(&token1, &v1)
        .expect("append v1");
    let input_v1 = IngestClipInput {
        title: "report".into(),
        url: "https://example.test/report-fail.pdf".into(),
        format: ClipFormat::Pdf,
        collection: None,
        tags: None,
        body: Some("v1 body".into()),
        original_html: None,
        excerpt: None,
        size_bytes: Some(v1.len() as u64),
        file_name: Some("report.pdf".into()),
        asset_token: Some(token1),
        link_only: Some(false),
        failure_reason: None,
        duplicate_policy: DuplicatePolicy::Detect,
    };
    let created = ws
        .ingest_clip(&input_v1, "2026-12-15T10:00:00Z")
        .expect("create v1");
    assert_eq!(created.status, "created");
    let original_path = dir.path().join(&created.item.path).join("original.pdf");

    // Force the catalog step to fail after the payload writes: replacing catalog.jsonl
    // with a directory makes the read-modify-write of the catalog error out inside the
    // commit window.
    let catalog_path = dir.path().join("catalog.jsonl");
    std::fs::remove_file(&catalog_path).expect("remove catalog file");
    std::fs::create_dir(&catalog_path).expect("make catalog a directory");

    let v2: Vec<u8> = vec![2u8; 96];
    let token2 = ws.begin_ingest_asset(v2.len() as u64).expect("begin v2");
    ws.append_ingest_asset_chunk(&token2, &v2)
        .expect("append v2");
    let input_v2 = IngestClipInput {
        asset_token: Some(token2),
        body: Some("v2 body".into()),
        size_bytes: Some(v2.len() as u64),
        duplicate_policy: DuplicatePolicy::Update,
        ..input_v1.clone()
    };
    ws.ingest_clip(&input_v2, "2026-12-15T10:05:00Z")
        .expect_err("catalog failure must abort the update");

    // The previous original bytes are restored rather than lost to the failed overwrite.
    let stored = std::fs::read(&original_path).expect("original.pdf must still exist");
    assert_eq!(
        stored, v1,
        "failed update must restore the previous original bytes"
    );
    assert!(
        !std::fs::read_dir(dir.path().join(&created.item.path))
            .expect("read clip dir")
            .any(|e| e
                .expect("entry")
                .file_name()
                .to_string_lossy()
                .starts_with(".ingest-backup-")),
        "backup file must not remain after restore"
    );

    // Metadata also still reflects the pre-update clip: the catalog step never committed.
    std::fs::remove_dir(&catalog_path).expect("restore catalog path");
    let item = ws
        .get_item(&created.item.id)
        .expect("get item")
        .expect("item must still exist");
    assert_eq!(item.size, created.item.size, "size metadata unchanged");
}

/// Successful updates clean up their backup file once the catalog commit completes.
#[test]
fn successful_update_leaves_no_backup_residue() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");

    let v1: Vec<u8> = vec![1u8; 32];
    let token1 = ws.begin_ingest_asset(v1.len() as u64).expect("begin v1");
    ws.append_ingest_asset_chunk(&token1, &v1)
        .expect("append v1");
    let input_v1 = IngestClipInput {
        title: "report".into(),
        url: "https://example.test/report2.pdf".into(),
        format: ClipFormat::Pdf,
        collection: None,
        tags: None,
        body: Some("v1 body".into()),
        original_html: None,
        excerpt: None,
        size_bytes: Some(v1.len() as u64),
        file_name: Some("report2.pdf".into()),
        asset_token: Some(token1),
        link_only: Some(false),
        failure_reason: None,
        duplicate_policy: DuplicatePolicy::Detect,
    };
    let created = ws
        .ingest_clip(&input_v1, "2026-12-15T10:00:00Z")
        .expect("create v1");

    let v2: Vec<u8> = vec![2u8; 48];
    let token2 = ws.begin_ingest_asset(v2.len() as u64).expect("begin v2");
    ws.append_ingest_asset_chunk(&token2, &v2)
        .expect("append v2");
    let input_v2 = IngestClipInput {
        asset_token: Some(token2),
        size_bytes: Some(v2.len() as u64),
        duplicate_policy: DuplicatePolicy::Update,
        ..input_v1.clone()
    };
    ws.ingest_clip(&input_v2, "2026-12-15T10:05:00Z")
        .expect("update succeeds");
    assert!(
        !std::fs::read_dir(dir.path().join(&created.item.path))
            .expect("read clip dir")
            .any(|e| e
                .expect("entry")
                .file_name()
                .to_string_lossy()
                .starts_with(".ingest-backup-")),
        "no backup residue after committed update"
    );
}
