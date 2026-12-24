//! Slice 1F-1: image original asset registration, legacy completion, content types, and
//! local-file dedup scoping (REQ-DOC-03c / REQ-INGEST-02).
use tempfile::tempdir;
use webclip_core::model::{ClipFormat, DuplicatePolicy, IngestClipInput};
use webclip_core::workspace::LibraryWorkspace;

fn image_input(url: &str, file_name: &str, policy: DuplicatePolicy) -> IngestClipInput {
    IngestClipInput {
        title: file_name.into(),
        url: url.into(),
        format: ClipFormat::Image,
        collection: None,
        tags: None,
        body: Some(format!("画像ファイル: {file_name}")),
        original_html: None,
        excerpt: None,
        size_bytes: None,
        file_name: Some(file_name.into()),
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

fn stage_into_input(ws: &mut LibraryWorkspace, input: &mut IngestClipInput, bytes: &[u8]) {
    let token = stage(ws, bytes);
    input.asset_token = Some(token);
    input.size_bytes = Some(bytes.len() as u64);
}

#[test]
fn image_formats_register_cover_path_and_roundtrip_with_content_type() {
    let cases: &[(&str, &[u8], &str)] = &[
        ("png", b"\x89PNG\r\n\x1a\nimgdata", "image/png"),
        ("jpg", b"\xff\xd8\xff\xe0jpeg", "image/jpeg"),
        ("jpeg", b"\xff\xd8\xff\xe1jpeg", "image/jpeg"),
        ("webp", b"RIFF\x10\x00\x00\x00WEBP", "image/webp"),
        ("gif", b"GIF89a\x01\x00\x01\x00", "image/gif"),
        (
            "svg",
            b"<svg xmlns=\"http://www.w3.org/2000/svg\"><rect width=\"10\" height=\"10\"/></svg>",
            "image/svg+xml",
        ),
    ];
    for (ext, bytes, expected_mime) in cases {
        let dir = tempdir().expect("tempdir");
        let file_name = format!("photo.{ext}");
        let url = format!("file:///local/{file_name}");
        let (item_id, clip_rel_path) = {
            let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
            let mut input = image_input(&url, &file_name, DuplicatePolicy::Detect);
            stage_into_input(&mut ws, &mut input, bytes);
            let created = ws
                .ingest_clip(&input, "2026-12-15T10:00:00Z")
                .expect("ingest image");
            assert_eq!(created.status, "created", "{ext}: must be created");
            assert_eq!(
                created.item.cover_path.as_deref(),
                Some(format!("original.{ext}").as_str()),
                "{ext}: cover_path must reference the persisted original asset"
            );
            (created.item.id.clone(), created.item.path.clone())
        };

        // Original bytes roundtrip exactly through the clip asset reader.
        let stored = std::fs::read(
            dir.path()
                .join(&clip_rel_path)
                .join(format!("original.{ext}")),
        )
        .expect("original asset persisted");
        assert_eq!(
            stored.as_slice(),
            *bytes,
            "{ext}: original bytes must roundtrip"
        );

        // Reboot: a fresh workspace over the same root still resolves the cover path
        // and serves the asset with the correct image content type.
        let ws = LibraryWorkspace::open(dir.path()).expect("reopen workspace");
        let item = ws
            .get_item(&item_id)
            .expect("get_item after reboot")
            .expect("item exists after reboot");
        assert_eq!(
            item.cover_path.as_deref(),
            Some(format!("original.{ext}").as_str()),
            "{ext}: cover_path must survive reboot"
        );
        let (served_bytes, mime) = ws
            .read_clip_asset(&item_id, &format!("original.{ext}"))
            .expect("read_clip_asset")
            .expect("asset exists");
        assert_eq!(mime, *expected_mime, "{ext}: content type");
        assert_eq!(
            served_bytes.as_slice(),
            *bytes,
            "{ext}: served bytes must match"
        );
    }
}

#[test]
fn legacy_image_item_without_cover_path_is_completed_from_existing_original() {
    let dir = tempdir().expect("tempdir");
    let bytes: &[u8] = b"\x89PNG\r\n\x1a\nlegacy";
    let item_id = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        let mut input = image_input(
            "file:///local/legacy.png",
            "legacy.png",
            DuplicatePolicy::Detect,
        );
        stage_into_input(&mut ws, &mut input, bytes);
        let created = ws
            .ingest_clip(&input, "2026-12-15T10:00:00Z")
            .expect("ingest legacy image");
        // Simulate a pre-1F library row: the original file exists on disk but no
        // cover_path was ever registered.
        ws.state_mut()
            .connection()
            .execute(
                "UPDATE items SET cover_path = NULL WHERE id = ?1",
                [created.item.id.as_str()],
            )
            .expect("clear cover_path for legacy simulation");
        created.item.id.clone()
    };

    let ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    let item = ws
        .get_item(&item_id)
        .expect("get_item")
        .expect("legacy item exists");
    assert_eq!(
        item.cover_path.as_deref(),
        Some("original.png"),
        "legacy image item must be completed from the existing original asset"
    );
}

#[test]
fn same_name_different_content_local_images_are_not_duplicates() {
    let dir = tempdir().expect("tempdir");
    let bytes_a: &[u8] = b"\x89PNG\r\n\x1a\nfirst-content";
    let bytes_b: &[u8] = b"\x89PNG\r\n\x1a\nsecond-content-different";
    let (id_a, id_b) = {
        let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
        let mut input_a = image_input(
            "file:///local/photo.png",
            "photo.png",
            DuplicatePolicy::Detect,
        );
        stage_into_input(&mut ws, &mut input_a, bytes_a);
        let first = ws
            .ingest_clip(&input_a, "2026-12-15T10:00:00Z")
            .expect("first photo.png");
        assert_eq!(first.status, "created");

        // Same file NAME, different content: the fake local URL must not act as a
        // duplicate key, so this is a fresh item rather than duplicate_found.
        let mut input_b = image_input(
            "file:///local/photo.png",
            "photo.png",
            DuplicatePolicy::Detect,
        );
        stage_into_input(&mut ws, &mut input_b, bytes_b);
        let second = ws
            .ingest_clip(&input_b, "2026-12-15T10:01:00Z")
            .expect("second photo.png with different content");
        assert_eq!(
            second.status, "created",
            "same-name different-content local files must not be deduplicated"
        );
        assert_ne!(first.item.id, second.item.id);
        (first.item.id.clone(), second.item.id.clone())
    };

    // After a reboot both items open independently with their own original bytes.
    let ws = LibraryWorkspace::open(dir.path()).expect("reopen");
    for (id, expected) in [(id_a, bytes_a), (id_b, bytes_b)] {
        let item = ws.get_item(&id).expect("get_item").expect("item exists");
        assert_eq!(item.cover_path.as_deref(), Some("original.png"));
        let (served, mime) = ws
            .read_clip_asset(&id, "original.png")
            .expect("read asset")
            .expect("asset exists");
        assert_eq!(mime, "image/png");
        assert_eq!(
            served.as_slice(),
            expected,
            "each item must keep its own content"
        );
    }
}

#[test]
fn web_url_duplicate_detection_is_preserved() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open");
    let input = image_input(
        "https://example.com/photo.png",
        "photo.png",
        DuplicatePolicy::Detect,
    );
    let first = ws
        .ingest_clip(&input, "2026-12-15T10:00:00Z")
        .expect("first web image");
    assert_eq!(first.status, "created");
    let second = ws
        .ingest_clip(&input, "2026-12-15T10:01:00Z")
        .expect("second web image");
    assert_eq!(
        second.status, "duplicate_found",
        "real http(s) URLs must keep ADR-07 duplicate detection"
    );
}
