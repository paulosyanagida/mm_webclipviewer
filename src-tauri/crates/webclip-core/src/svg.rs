//! SVG active-content sanitization for ingest (REQ-INGEST-04, Slice 1B).
//!
//! Mirrors `src/core/ingest/ingestLogic.ts::sanitizeSvgContent` so that the display
//! payload and the stored original converge on the same sanitized UTF-8 bytes, then
//! adds a post-sanitization verification pass: if dangerous structure survives the
//! pattern-based removal (safety cannot be verified), the asset is rejected instead
//! of being written.

use regex::Regex;

use crate::CoreError;
use crate::CoreResult;

fn script_element_re() -> Regex {
    Regex::new(r"(?i)<script\b[\s\S]*?</script>").expect("script regex")
}

fn foreign_object_re() -> Regex {
    Regex::new(r"(?i)<foreignObject\b[\s\S]*?</foreignObject>").expect("foreignObject regex")
}

fn event_handler_attr_re() -> Regex {
    Regex::new(r#"(?i)\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)"#).expect("on* attr regex")
}

fn javascript_href_re() -> Regex {
    Regex::new(
        r#"(?i)(?:xlink:)?href\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*'|[^\s>]*javascript:[^\s>]*)"#,
    )
    .expect("javascript href regex")
}

fn residual_script_re() -> Regex {
    Regex::new(r"(?i)<\s*script\b").expect("residual script regex")
}

fn residual_foreign_object_re() -> Regex {
    Regex::new(r"(?i)<\s*foreignobject\b").expect("residual foreignObject regex")
}

fn residual_javascript_re() -> Regex {
    Regex::new(r"(?i)javascript:").expect("residual javascript regex")
}

/// Sanitizes SVG markup text by removing active content (`<script>`, `<foreignObject>`,
/// inline `on*` handlers, `javascript:` hrefs). Pure string transform; use
/// `sanitize_svg_bytes` / `sanitize_svg_str` for the validated entry points.
pub fn strip_svg_active_content(input: &str) -> String {
    let without_scripts = script_element_re().replace_all(input, "");
    let without_foreign = foreign_object_re().replace_all(&without_scripts, "");
    let without_handlers = event_handler_attr_re().replace_all(&without_foreign, "");
    javascript_href_re()
        .replace_all(&without_handlers, "")
        .into_owned()
}

/// Returns an error when post-sanitization markup still contains dangerous structure
/// that pattern-based removal cannot verifiably eliminate (REQ-INGEST-04).
fn verify_svg_sanitized(sanitized: &str) -> CoreResult<()> {
    if residual_script_re().is_match(sanitized) {
        return Err(CoreError::InvalidInput(
            "SVG safety cannot be verified: residual <script> structure".into(),
        ));
    }
    if residual_foreign_object_re().is_match(sanitized) {
        return Err(CoreError::InvalidInput(
            "SVG safety cannot be verified: residual <foreignObject> structure".into(),
        ));
    }
    if residual_javascript_re().is_match(sanitized) {
        return Err(CoreError::InvalidInput(
            "SVG safety cannot be verified: residual javascript: reference".into(),
        ));
    }
    Ok(())
}

/// Sanitizes SVG markup and verifies that no dangerous structure remains.
/// Returns the sanitized UTF-8 string identical in shape to the TypeScript sanitizer output.
pub fn sanitize_svg_str(input: &str) -> CoreResult<String> {
    let sanitized = strip_svg_active_content(input);
    verify_svg_sanitized(&sanitized)?;
    Ok(sanitized)
}

/// Validates UTF-8, sanitizes active SVG content, and verifies safety.
/// Non-UTF-8 input and unverifiable content are rejected before any persistence (REQ-INGEST-04).
pub fn sanitize_svg_bytes(bytes: &[u8]) -> CoreResult<Vec<u8>> {
    let text = std::str::from_utf8(bytes).map_err(|_| {
        CoreError::InvalidInput("SVG original is not valid UTF-8; refusing to store".into())
    })?;
    Ok(sanitize_svg_str(text)?.into_bytes())
}

/// True when the ingest input refers to an SVG original by file extension.
pub fn is_svg_file_name(file_name: Option<&str>) -> bool {
    file_name
        .map(|name| name.trim().to_ascii_lowercase().ends_with(".svg"))
        .unwrap_or(false)
}
