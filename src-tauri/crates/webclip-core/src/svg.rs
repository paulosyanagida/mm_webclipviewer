//! SVG active-content sanitization for ingest (REQ-INGEST-04, Slice 1B).
//!
//! Mirrors `src/core/ingest/ingestLogic.ts::sanitizeSvgContent` exactly so that the display
//! payload and the stored original converge on the same sanitized UTF-8 bytes. The scanner
//! is XML-context aware: CDATA sections, comments, and processing instructions are inert
//! text and preserved verbatim, while real `<script>` / `<foreignObject>` elements, `on*`
//! attributes, and `javascript:` hrefs are removed. A post-sanitization verification pass
//! rejects documents whose safety cannot be verified.

use crate::CoreError;
use crate::CoreResult;

const ASCII_WS: [char; 4] = [' ', '\t', '\n', '\r'];

fn is_ascii_ws(c: char) -> bool {
    ASCII_WS.contains(&c)
}

fn is_name_char(c: char) -> bool {
    // XML Names may contain non-ASCII letters; every structural character the scanner
    // cares about is ASCII, so treating all non-ASCII bytes as name characters keeps the
    // tag scan aligned with what an XML parser accepts (Slice 1B review round 2).
    c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == ':' || c == '.' || !c.is_ascii()
}

/// One scanned attribute inside a start tag.
struct Attr {
    /// Byte offset of the whitespace run preceding the attribute name (removal span start).
    span_start: usize,
    /// Byte offset one past the attribute value (removal span end).
    span_end: usize,
    name: String,
    value: Option<String>,
}

/// Scanned start-tag information.
struct StartTag {
    name_lower: String,
    self_closing: bool,
    /// Byte offset one past the tag's closing `>`.
    end: usize,
    attrs: Vec<Attr>,
}

/// Parses a start tag beginning at `start` (the `<`). Returns `None` when the input is
/// malformed in a way that prevents locating the tag end — the caller then treats the
/// remainder as plain text (safe direction: active content inside malformed markup is
/// still matched by later scanning positions).
fn scan_start_tag(input: &str, start: usize) -> Option<StartTag> {
    let bytes = input.as_bytes();
    let mut i = start + 1;
    let name_start = i;
    while i < bytes.len() && is_name_char(bytes[i] as char) {
        i += 1;
    }
    let name = &input[name_start..i];
    if name.is_empty() {
        return None;
    }
    let mut attrs = Vec::new();
    loop {
        let ws_start = i;
        while i < bytes.len() && is_ascii_ws(bytes[i] as char) {
            i += 1;
        }
        if i >= bytes.len() {
            return None;
        }
        if bytes[i] == b'>' {
            return Some(StartTag {
                name_lower: name.to_ascii_lowercase(),
                self_closing: false,
                end: i + 1,
                attrs,
            });
        }
        if bytes[i] == b'/' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'>' {
                return Some(StartTag {
                    name_lower: name.to_ascii_lowercase(),
                    self_closing: true,
                    end: i + 2,
                    attrs,
                });
            }
            i += 1;
            continue;
        }
        // Attribute name
        let attr_name_start = i;
        while i < bytes.len() && is_name_char(bytes[i] as char) {
            i += 1;
        }
        let attr_name = &input[attr_name_start..i];
        if attr_name.is_empty() {
            // Malformed input: give up on this tag, but never skip past a `>` blindly.
            return None;
        }
        let mut value: Option<String> = None;
        // Optional = value
        let mut j = i;
        while j < bytes.len() && is_ascii_ws(bytes[j] as char) {
            j += 1;
        }
        if j < bytes.len() && bytes[j] == b'=' {
            j += 1;
            while j < bytes.len() && is_ascii_ws(bytes[j] as char) {
                j += 1;
            }
            if j < bytes.len() && (bytes[j] == b'"' || bytes[j] == b'\'') {
                let quote = bytes[j];
                let val_start = j + 1;
                let mut k = val_start;
                while k < bytes.len() && bytes[k] != quote {
                    k += 1;
                }
                if k >= bytes.len() {
                    return None; // unterminated quote
                }
                value = Some(input[val_start..k].to_string());
                i = k + 1;
            } else {
                // Unquoted value: up to whitespace or `>`
                let val_start = j;
                let mut k = j;
                while k < bytes.len() && !is_ascii_ws(bytes[k] as char) && bytes[k] != b'>' {
                    k += 1;
                }
                value = Some(input[val_start..k].to_string());
                i = k;
            }
        } else {
            i = attr_name_start + attr_name.len();
        }
        attrs.push(Attr {
            span_start: ws_start,
            span_end: i,
            name: attr_name.to_ascii_lowercase(),
            value,
        });
    }
}

fn is_event_handler_attr(name_lower: &str) -> bool {
    let bytes = name_lower.as_bytes();
    bytes.len() > 2
        && bytes[0] == b'o'
        && bytes[1] == b'n'
        && bytes[2..].iter().all(|b| b.is_ascii_alphabetic())
}

fn is_javascript_href(name_lower: &str, value: &str) -> bool {
    // Any namespace prefix can be bound to the XLink namespace, so every `*:href` form is
    // checked, not just the conventional `xlink` prefix (Slice 1B final review round).
    if name_lower != "href" && !name_lower.ends_with(":href") {
        return false;
    }
    // The XML parser decodes character references in attribute values before the scheme is
    // resolved, so the check must decode them too — output bytes stay verbatim regardless.
    let decoded = decode_xml_entities_for_check(value);
    decoded
        .trim_start_matches(|c: char| (c as u32) <= 0x20)
        .to_ascii_lowercase()
        .starts_with("javascript:")
}

/// Decodes XML numeric character references (`&#..;` / `&#x..;`) and the five predefined
/// entities for scheme checking only. Invalid or out-of-range code points are left as
/// their literal source text — never panicking — and unknown entities stay verbatim,
/// matching what an XML parser would resolve (Slice 1B final review round).
fn decode_xml_entities_for_check(value: &str) -> String {
    if !value.contains('&') {
        return value.to_string();
    }
    let bytes = value.as_bytes();
    let mut out = String::with_capacity(value.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] != b'&' {
            let ch_len = value[i..].chars().next().map_or(1, |c| c.len_utf8());
            out.push_str(&value[i..i + ch_len]);
            i += ch_len;
            continue;
        }
        // Entity bodies are short ASCII-only forms; scan the candidate while it is made of
        // alphanumerics or '#', then require the terminating ';'.
        let mut j = i + 1;
        while j < bytes.len()
            && j - i <= 12
            && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'#')
        {
            j += 1;
        }
        if j < bytes.len() && bytes[j] == b';' && j > i + 1 {
            let body = &value[i + 1..j];
            let decoded = match body {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                _ => {
                    if let Some(hex) = body.strip_prefix("#x").or_else(|| body.strip_prefix("#X")) {
                        if !hex.is_empty() && hex.chars().all(|c| c.is_ascii_hexdigit()) {
                            u32::from_str_radix(hex, 16).ok().and_then(char::from_u32)
                        } else {
                            None
                        }
                    } else if let Some(dec) = body.strip_prefix('#') {
                        if !dec.is_empty() && dec.chars().all(|c| c.is_ascii_digit()) {
                            dec.parse::<u32>().ok().and_then(char::from_u32)
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                }
            };
            if let Some(c) = decoded {
                out.push(c);
                i = j + 1;
                continue;
            }
        }
        out.push('&');
        i += 1;
    }
    out
}

/// Finds the end of a `<![CDATA[`, `<!--`, `<?`, or `<!` region starting at `start`,
/// returning the byte offset one past the region terminator (or input end when unterminated).
fn scan_inert_region(input: &str, start: usize, terminator: &str) -> usize {
    let rest = &input[start..];
    match rest.find(terminator) {
        Some(pos) => start + pos + terminator.len(),
        None => input.len(),
    }
}

/// Finds the close tag `</name` for a script/foreignObject element being dropped, scanning
/// with XML-context awareness so CDATA/comment text inside the element does not end the
/// removal early. Returns the byte offset one past the close tag's `>`, or `None` when the
/// close tag is missing (caller drops through end of input).
fn find_close_tag_end(input: &str, mut i: usize, name_lower: &str) -> Option<usize> {
    let bytes = input.as_bytes();
    // Nested same-named opens must not end the dropped region at the inner close tag:
    // depth counts unmatched same-named starts (Slice 1B final review round).
    let mut depth = 0usize;
    while i < bytes.len() {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        let rest = &input[i..];
        if rest.starts_with("<![CDATA[") {
            i = scan_inert_region(input, i + "<![CDATA[".len(), "]]>");
            continue;
        }
        if rest.starts_with("<!--") {
            i = scan_inert_region(input, i + 4, "-->");
            continue;
        }
        if rest.starts_with("<?") {
            i = scan_inert_region(input, i + 2, "?>");
            continue;
        }
        if rest.len() >= 2 && bytes[i + 1] == b'/' {
            // Candidate close tag: compare the name case-insensitively.
            let mut j = i + 2;
            let name_start = j;
            while j < bytes.len() && is_name_char(bytes[j] as char) {
                j += 1;
            }
            let close_name = input[name_start..j].to_ascii_lowercase();
            // Scan through the close tag end (quote-aware not needed: close tags carry no
            // attributes in XML; tolerate malformed whitespace).
            let mut k = j;
            while k < bytes.len() && bytes[k] != b'>' {
                k += 1;
            }
            let end = if k < bytes.len() { k + 1 } else { bytes.len() };
            if close_name == name_lower {
                if depth == 0 {
                    return Some(end);
                }
                depth -= 1;
            }
            i = end;
            continue;
        }
        // Any other markup inside the dropped element is skipped verbatim. Non-ASCII
        // bytes are valid XML name starts, so they must enter the tag scan as well —
        // otherwise a quoted close-tag string inside a unicode-named element could be
        // mistaken for the real close of the dropped element (Slice 1B human review).
        if rest.len() >= 2
            && (bytes[i + 1].is_ascii_alphabetic()
                || bytes[i + 1] == b'_'
                || !bytes[i + 1].is_ascii())
            && let Some(tag) = scan_start_tag(input, i)
        {
            if tag.name_lower == name_lower && !tag.self_closing {
                depth += 1;
            }
            i = tag.end;
            continue;
        }
        i += 1;
    }
    None
}

/// True for script/foreignObject element names, including namespace-prefixed forms like
/// `x:script` — a prefix bound to the SVG namespace still executes (REQ-INGEST-04).
fn is_active_element_name(name_lower: &str) -> bool {
    name_lower == "script"
        || name_lower.ends_with(":script")
        || name_lower == "foreignobject"
        || name_lower.ends_with(":foreignobject")
}

/// Result of one scanner pass: the byte output and the number of dangerous constructs
/// encountered (script/foreignObject elements, on* attributes, javascript: hrefs).
struct ScanOut {
    output: String,
    dangers: usize,
}

fn scan_svg(input: &str) -> ScanOut {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut dangers = 0_usize;
    let mut i = 0_usize;
    while i < bytes.len() {
        let rest = &input[i..];
        if rest.starts_with("<![CDATA[") {
            let end = scan_inert_region(input, i + "<![CDATA[".len(), "]]>");
            out.push_str(&input[i..end]);
            i = end;
            continue;
        }
        if rest.starts_with("<!--") {
            let end = scan_inert_region(input, i + 4, "-->");
            out.push_str(&input[i..end]);
            i = end;
            continue;
        }
        if rest.starts_with("<?") {
            let end = scan_inert_region(input, i + 2, "?>");
            out.push_str(&input[i..end]);
            i = end;
            continue;
        }
        if rest.starts_with("<!") {
            let end = scan_inert_region(input, i + 2, ">");
            out.push_str(&input[i..end]);
            i = end;
            continue;
        }
        if bytes[i] == b'<' && rest.len() >= 2 && bytes[i + 1] == b'/' {
            // Close tags are inert; copy through `>`.
            let end = scan_inert_region(input, i + 2, ">");
            out.push_str(&input[i..end]);
            i = end;
            continue;
        }
        if bytes[i] == b'<'
            && rest.len() >= 2
            && (bytes[i + 1].is_ascii_alphabetic()
                || bytes[i + 1] == b'_'
                || bytes[i + 1] == b':'
                || !bytes[i + 1].is_ascii())
        {
            match scan_start_tag(input, i) {
                Some(tag) => {
                    let is_active_element = is_active_element_name(&tag.name_lower);
                    if is_active_element {
                        dangers += 1;
                        if tag.self_closing {
                            i = tag.end;
                        } else {
                            match find_close_tag_end(input, tag.end, &tag.name_lower) {
                                Some(end) => {
                                    i = end;
                                }
                                None => {
                                    // Unterminated active element: drop through end of input.
                                    i = bytes.len();
                                }
                            }
                        }
                        continue;
                    }
                    // Ordinary element: copy the tag, cutting removed attribute spans.
                    let tag_src = &input[i..tag.end];
                    let mut rebuilt = String::with_capacity(tag_src.len());
                    let mut cursor = i;
                    for attr in &tag.attrs {
                        let remove = is_event_handler_attr(&attr.name)
                            || attr
                                .value
                                .as_deref()
                                .is_some_and(|v| is_javascript_href(&attr.name, v));
                        if remove {
                            dangers += 1;
                            rebuilt.push_str(&input[cursor..attr.span_start]);
                            cursor = attr.span_end;
                        }
                    }
                    rebuilt.push_str(&input[cursor..tag.end]);
                    out.push_str(&rebuilt);
                    i = tag.end;
                    continue;
                }
                None => {
                    // Malformed tag: copy the `<` as text and continue scanning after it.
                    out.push('<');
                    i += 1;
                    continue;
                }
            }
        }
        // Plain text byte: copy verbatim. Multi-byte UTF-8 sequences contain no ASCII
        // bytes, so byte-wise copying never splits a code point's structure detection.
        let ch_len = input[i..].chars().next().map_or(1, |c| c.len_utf8());
        out.push_str(&input[i..i + ch_len]);
        i += ch_len;
    }
    ScanOut {
        output: out,
        dangers,
    }
}

/// Sanitizes SVG markup text by removing active content (`<script>`, `<foreignObject>`,
/// inline `on*` handlers, `javascript:` hrefs). CDATA sections, comments, and processing
/// instructions are inert text and preserved verbatim (Slice 1B review).
pub fn strip_svg_active_content(input: &str) -> String {
    scan_svg(input).output
}

/// Returns an error when post-sanitization markup still contains dangerous structure
/// that the scanner cannot verifiably eliminate (REQ-INGEST-04).
fn verify_svg_sanitized(sanitized: &str) -> CoreResult<()> {
    if scan_svg(sanitized).dangers > 0 {
        return Err(CoreError::InvalidInput(
            "SVG safety cannot be verified: residual active content".into(),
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
