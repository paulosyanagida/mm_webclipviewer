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
            &pdf_input("file:///local/paper.pdf", DuplicatePolicy::Detect),
            "2026-12-15T09:00:00Z",
        )
        .expect("seed existing item");
    assert_eq!(first.status, "created");

    let pdf_bytes = b"%PDF-1.7\nbinary\n".to_vec();
    let token = stage(&mut ws, &pdf_bytes);
    let mut probe = pdf_input("file:///local/paper.pdf", DuplicatePolicy::Detect);
    probe.asset_token = Some(token.clone());
    probe.size_bytes = Some(pdf_bytes.len() as u64);
    let dup = ws
        .ingest_clip(&probe, "2026-12-15T10:00:00Z")
        .expect("duplicate probe succeeds");
    assert_eq!(dup.status, "duplicate_found");

    // Token must survive: retry as create_new with the same token, no re-transfer.
    let mut create = pdf_input("file:///local/paper.pdf", DuplicatePolicy::CreateNew);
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

    let mut link_only = pdf_input("file:///local/paper.pdf", DuplicatePolicy::Detect);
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

    let mut full = pdf_input("file:///local/paper.pdf", DuplicatePolicy::Update);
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
