//! Slice 1B: SVG display/storage unification & Rust-side sanitization (REQ-INGEST-01/03/04).
use tempfile::tempdir;
use webclip_core::model::{ClipFormat, DuplicatePolicy, IngestClipInput};
use webclip_core::workspace::LibraryWorkspace;

fn svg_input(url: &str, policy: DuplicatePolicy) -> IngestClipInput {
    IngestClipInput {
        title: "vector diagram".into(),
        url: url.into(),
        format: ClipFormat::Image,
        collection: None,
        tags: None,
        body: Some("SVG 画像ファイル: diagram.svg".into()),
        original_html: None,
        excerpt: None,
        size_bytes: None,
        file_name: Some("diagram.svg".into()),
        asset_token: None,
        link_only: Some(false),
        failure_reason: None,
        duplicate_policy: policy,
    }
}

fn stage_bytes(ws: &mut LibraryWorkspace, bytes: &[u8]) -> String {
    let token = ws
        .begin_ingest_asset(bytes.len() as u64)
        .expect("begin staging");
    ws.append_ingest_asset_chunk(&token, bytes)
        .expect("append chunk");
    token
}

const DANGEROUS_SVG: &str = concat!(
    "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 10 10\" onload=\"alert(1)\">",
    "<script>alert('xss')</script>",
    "<foreignObject width=\"10\" height=\"10\"><body xmlns=\"http://www.w3.org/1999/xhtml\"><script>alert(2)</script></body></foreignObject>",
    "<a href=\"javascript:alert(3)\"><rect width=\"10\" height=\"10\" onclick=\"alert(4)\"/></a>",
    "<text x=\"1\" y=\"9\">safe-caption</text>",
    "</svg>"
);

#[test]
fn svg_original_asset_is_sanitized_and_matches_display_html() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");

    let mut input = svg_input("file:///local/diagram.svg", DuplicatePolicy::Detect);
    input.original_html = Some(DANGEROUS_SVG.into());
    input.asset_token = Some(stage_bytes(&mut ws, DANGEROUS_SVG.as_bytes()));
    input.size_bytes = Some(DANGEROUS_SVG.len() as u64);

    let result = ws
        .ingest_clip(&input, "2026-12-15T10:00:00Z")
        .expect("ingest svg");
    assert_eq!(result.status, "created");
    let clip_dir = dir.path().join(&result.item.path);
    let original_svg = std::fs::read(clip_dir.join("original.svg")).expect("read original.svg");
    let original_html = std::fs::read(clip_dir.join("original.html")).expect("read original.html");

    // Display source and stored original are byte-identical sanitized UTF-8 (REQ-INGEST-04).
    assert_eq!(
        original_svg, original_html,
        "display html and stored original must be the same sanitized bytes"
    );
    let text = String::from_utf8(original_svg).expect("sanitized svg is utf-8");
    assert!(!text.contains("<script"), "script element survived: {text}");
    assert!(
        !text.to_lowercase().contains("<foreignobject"),
        "foreignObject survived: {text}"
    );
    assert!(!text.contains("onload"), "onload handler survived: {text}");
    assert!(
        !text.contains("onclick"),
        "onclick handler survived: {text}"
    );
    assert!(
        !text.to_lowercase().contains("javascript:"),
        "javascript: href survived: {text}"
    );
    assert!(
        text.contains("safe-caption"),
        "benign svg content must be preserved: {text}"
    );
}

#[test]
fn non_utf8_svg_is_rejected_without_partial_writes() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");

    let mut broken = DANGEROUS_SVG.as_bytes().to_vec();
    broken.splice(10..10, [0xff, 0xfe, 0x80]);
    let mut input = svg_input("file:///local/broken.svg", DuplicatePolicy::Detect);
    input.original_html = Some(DANGEROUS_SVG.into());
    input.asset_token = Some(stage_bytes(&mut ws, &broken));
    input.size_bytes = Some(broken.len() as u64);

    let err = ws
        .ingest_clip(&input, "2026-12-15T10:00:00Z")
        .expect_err("non utf-8 svg must be rejected");
    assert!(
        err.to_string().to_lowercase().contains("utf"),
        "error should mention utf-8: {err}"
    );
    // No partial writes: the item directory must not contain a half-written payload.
    let clips_dir = dir.path().join("clips");
    if clips_dir.exists() {
        let mut entries = std::fs::read_dir(&clips_dir)
            .expect("read clips dir")
            .flatten();
        assert!(
            entries.next().is_none(),
            "rejected svg left partial payload files behind"
        );
    }
    let catalog = dir.path().join("catalog.jsonl");
    if catalog.exists() {
        let raw = std::fs::read_to_string(&catalog).expect("read catalog");
        assert!(
            !raw.contains("broken.svg"),
            "rejected svg must not create a catalog record: {raw}"
        );
    }
}

#[test]
fn residual_dangerous_svg_that_cannot_be_verified_is_rejected() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");

    // Nested malformed script tag designed to survive a single regex pass.
    let evasive =
        "<svg xmlns=\"http://www.w3.org/2000/svg\"><script><script>alert(1)</script></svg>";
    let mut input = svg_input("file:///local/evasive.svg", DuplicatePolicy::Detect);
    input.original_html = Some(evasive.into());
    input.asset_token = Some(stage_bytes(&mut ws, evasive.as_bytes()));
    input.size_bytes = Some(evasive.len() as u64);

    let outcome = ws.ingest_clip(&input, "2026-12-15T10:00:00Z");
    match outcome {
        Err(_) => {}
        Ok(result) => {
            let clip_dir = dir.path().join(&result.item.path);
            let stored =
                std::fs::read_to_string(clip_dir.join("original.svg")).expect("read stored svg");
            assert!(
                !stored.to_lowercase().contains("<script"),
                "dangerous residual survived sanitization: {stored}"
            );
        }
    }
}

#[test]
fn png_and_pdf_originals_remain_byte_identical() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");

    let png_bytes: Vec<u8> = (0u16..=255).map(|b| b as u8).collect();
    let mut png_input = svg_input("file:///local/pixel.png", DuplicatePolicy::Detect);
    png_input.file_name = Some("pixel.png".into());
    png_input.body = Some("画像ファイル".into());
    png_input.original_html = None;
    png_input.asset_token = Some(stage_bytes(&mut ws, &png_bytes));
    png_input.size_bytes = Some(png_bytes.len() as u64);
    let png_result = ws
        .ingest_clip(&png_input, "2026-12-15T10:00:00Z")
        .expect("ingest png");
    let stored_png = std::fs::read(dir.path().join(&png_result.item.path).join("original.png"))
        .expect("read original.png");
    assert_eq!(stored_png, png_bytes, "png bytes must be identical");

    let mut pdf_bytes: Vec<u8> = b"%PDF-1.7\n".to_vec();
    pdf_bytes.extend((0u16..=255).map(|b| b as u8));
    let mut pdf_input = svg_input("file:///local/paper.pdf", DuplicatePolicy::Detect);
    pdf_input.format = ClipFormat::Pdf;
    pdf_input.file_name = Some("paper.pdf".into());
    pdf_input.original_html = None;
    pdf_input.asset_token = Some(stage_bytes(&mut ws, &pdf_bytes));
    pdf_input.size_bytes = Some(pdf_bytes.len() as u64);
    let pdf_result = ws
        .ingest_clip(&pdf_input, "2026-12-15T10:01:00Z")
        .expect("ingest pdf");
    let stored_pdf = std::fs::read(dir.path().join(&pdf_result.item.path).join("original.pdf"))
        .expect("read original.pdf");
    assert_eq!(stored_pdf, pdf_bytes, "pdf bytes must be identical");
}

#[test]
fn cdata_and_comment_text_is_preserved_verbatim() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");

    // Inert text that merely looks like markup inside CDATA / comments / plain text must
    // survive sanitization byte-for-byte; only real elements and attributes are removed.
    let svg = concat!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\">",
        "<text><![CDATA[<script>example</script>]]></text>",
        "<!-- <script>commented</script> -->",
        "<text x=\"1\" y=\"9\">javascript: scheme explanation</text>",
        "</svg>"
    );
    let mut input = svg_input("file:///local/cdata.svg", DuplicatePolicy::Detect);
    input.original_html = Some(svg.into());
    input.asset_token = Some(stage_bytes(&mut ws, svg.as_bytes()));
    input.size_bytes = Some(svg.len() as u64);

    let result = ws
        .ingest_clip(&input, "2026-12-15T10:02:00Z")
        .expect("svg with inert script-like text must be accepted");
    let stored = std::fs::read_to_string(dir.path().join(&result.item.path).join("original.svg"))
        .expect("read stored svg");
    assert!(
        stored.contains("<![CDATA[<script>example</script>]]>"),
        "CDATA example text must be preserved verbatim: {stored}"
    );
    assert!(
        stored.contains("<!-- <script>commented</script> -->"),
        "comment text must be preserved verbatim: {stored}"
    );
    assert!(
        stored.contains("javascript: scheme explanation"),
        "plain text mentioning javascript: must not reject or strip: {stored}"
    );
}

#[test]
fn real_active_content_is_removed_while_inert_text_stays() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");

    let svg = concat!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" onload=\"alert(1)\">",
        "<text><![CDATA[<script>inert</script>]]></text>",
        "<script>alert('real')</script>",
        "<a href=\"javascript:alert(2)\"><rect width=\"4\" height=\"4\"/></a>",
        "</svg>"
    );
    let mut input = svg_input("file:///local/mixed.svg", DuplicatePolicy::Detect);
    input.original_html = Some(svg.into());
    input.asset_token = Some(stage_bytes(&mut ws, svg.as_bytes()));
    input.size_bytes = Some(svg.len() as u64);

    let result = ws
        .ingest_clip(&input, "2026-12-15T10:03:00Z")
        .expect("mixed svg ingest");
    let stored = std::fs::read_to_string(dir.path().join(&result.item.path).join("original.svg"))
        .expect("read stored svg");
    assert!(
        stored.contains("<![CDATA[<script>inert</script>]]>"),
        "CDATA text must survive: {stored}"
    );
    assert!(
        !stored.contains("alert('real')"),
        "real script must go: {stored}"
    );
    assert!(!stored.contains("onload"), "onload must go: {stored}");
    // The <a> element remains but its javascript: href attribute is stripped.
    assert!(
        !stored.contains("javascript:alert"),
        "javascript href must go: {stored}"
    );
}

#[test]
fn bom_prefixed_html_ingest_keeps_original_bytes() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");

    // File.text() strips a leading UTF-8 BOM for display, but the stored original must
    // stay byte-exact — and the two writes target the same original.html path.
    let bom_html: Vec<u8> = [
        vec![0xef, 0xbb, 0xbf],
        b"<html><body><p>bom document</p></body></html>".to_vec(),
    ]
    .concat();
    let display_html = "<html><body><p>bom document</p></body></html>";
    let mut input = svg_input("file:///local/report.html", DuplicatePolicy::Detect);
    input.format = ClipFormat::Html;
    input.file_name = Some("report.html".into());
    input.original_html = Some(display_html.into());
    input.body = Some("bom document".into());
    input.asset_token = Some(stage_bytes(&mut ws, &bom_html));
    input.size_bytes = Some(bom_html.len() as u64);

    let result = ws
        .ingest_clip(&input, "2026-12-15T10:04:00Z")
        .expect("bom html ingest must succeed");
    assert_eq!(result.status, "created");
    let stored = std::fs::read(dir.path().join(&result.item.path).join("original.html"))
        .expect("read original.html");
    assert_eq!(
        stored, bom_html,
        "original html must keep the exact original bytes"
    );
}

#[test]
fn scanner_handles_unicode_attribute_names_and_namespaced_script() {
    // Valid XML attribute names containing non-ASCII characters must not break the tag
    // scan; the script element is still removed instead of leaking into the original.
    let unicode_attr = "<svg xmlns=\"http://www.w3.org/2000/svg\"><script data-\u{65e5}\u{672c}\u{8a9e}=\"x\">alert(1)</script><text>ok</text></svg>";
    let out = webclip_core::svg::strip_svg_active_content(unicode_attr);
    assert!(
        !out.contains("alert(1)"),
        "script with unicode attr must go: {out}"
    );
    assert!(
        out.contains("<text>ok</text>"),
        "benign content stays: {out}"
    );

    // Namespace-prefixed script in the SVG namespace is still a script element.
    let ns = "<svg xmlns=\"http://www.w3.org/2000/svg\" xmlns:x=\"http://www.w3.org/2000/svg\"><x:script>alert(2)</x:script><text>fine</text></svg>";
    let out = webclip_core::svg::strip_svg_active_content(ns);
    assert!(
        !out.contains("alert(2)"),
        "namespaced script must go: {out}"
    );
    assert!(
        out.contains("<text>fine</text>"),
        "benign content stays: {out}"
    );
}

/// The shared TS/Rust parity fixture pins byte-identical sanitizer output: the frontend
/// pre-sanitizes for display while Rust re-verifies before persist, so any divergence
/// either leaks active content into originals or rejects valid saves (REQ-INGEST-04).
#[test]
fn sanitizer_matches_shared_parity_fixture() {
    #[derive(serde::Deserialize)]
    struct Vector {
        name: String,
        input: String,
        expected: String,
    }
    #[derive(serde::Deserialize)]
    struct Fixture {
        vectors: Vec<Vector>,
    }
    let raw = include_str!("../../../../tests/fixtures/svg-sanitizer-parity.json");
    let fixture: Fixture = serde_json::from_str(raw).expect("parse svg-sanitizer-parity.json");
    assert!(
        fixture.vectors.len() >= 15,
        "fixture coverage must not shrink"
    );
    for vector in &fixture.vectors {
        let out = webclip_core::svg::strip_svg_active_content(&vector.input);
        assert_eq!(
            out, vector.expected,
            "parity vector '{}' diverged\ninput:    {}\nexpected: {}\nactual:   {}",
            vector.name, vector.input, vector.expected, out
        );
    }
}

/// Expired staged tokens must never be persisted: `ingest_clip` sweeps expiry before
/// looking the token up, so an expired transfer fails instead of saving stale bytes.
#[test]
fn ingest_rejects_expired_staged_asset_without_writes() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");

    let payload: Vec<u8> = vec![7u8; 48];
    let token = ws.begin_ingest_asset(payload.len() as u64).expect("begin");
    ws.append_ingest_asset_chunk(&token, &payload)
        .expect("append");

    // Expire every staged asset, then attempt the save: the sweep inside ingest_clip must
    // reject the token instead of persisting it.
    ws.set_ingest_staging_ttl_seconds(0);
    std::thread::sleep(std::time::Duration::from_millis(5));

    let mut input = svg_input("file:///local/expired.pdf", DuplicatePolicy::Detect);
    input.format = ClipFormat::Pdf;
    input.file_name = Some("expired.pdf".into());
    input.asset_token = Some(token);
    input.size_bytes = Some(payload.len() as u64);

    let err = ws
        .ingest_clip(&input, "2026-12-15T10:06:00Z")
        .expect_err("expired staged asset must not be ingested");
    assert!(
        err.to_string().contains("staged ingest asset"),
        "unexpected error: {err}"
    );
    assert!(
        !dir.path().join("clips").exists()
            || std::fs::read_dir(dir.path().join("clips")).map_or(true, |mut d| d.next().is_none()),
        "no clip payload may be written for an expired token"
    );
}
