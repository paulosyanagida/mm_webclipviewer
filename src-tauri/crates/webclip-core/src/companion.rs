use std::fs;
use std::io::Write;
use std::path::Path;

use crate::CoreResult;
use crate::model::{Marker, MarkerColor};

/// Atomically writes bytes via sibling temporary file + `sync_all` + `rename` (REQ-DATA-03).
pub fn write_bytes_atomic(path: &Path, content: &[u8]) -> CoreResult<()> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let mut temp_file = tempfile::NamedTempFile::new_in(parent)?;
    temp_file.write_all(content)?;
    temp_file.flush()?;
    temp_file.as_file().sync_all()?;
    temp_file.persist(path).map_err(std::io::Error::from)?;
    Ok(())
}

/// Atomically writes UTF-8 text via sibling temporary file + `sync_all` + `rename` (REQ-DATA-03).
pub fn write_text_atomic(path: &Path, content: &str) -> CoreResult<()> {
    write_bytes_atomic(path, content.as_bytes())
}

/// Strips the canonical leading `# <title>_note` H1 header used on disk (ADR-02).
pub fn strip_note_disk_header(markdown: &str) -> String {
    let normalized = markdown.replace("\r\n", "\n");
    let trimmed = normalized.trim();
    if let Some(first_nl) = trimmed.find('\n') {
        let first_line = trimmed[..first_nl].trim();
        if first_line.starts_with("# ") && first_line.ends_with("_note") {
            return trimmed[first_nl + 1..].trim().to_string();
        }
    } else if trimmed.starts_with("# ") && trimmed.ends_with("_note") {
        return String::new();
    }
    trimmed.to_string()
}

/// Wraps note body Markdown with the canonical `# <title>_note` H1 for disk persistence.
pub fn format_note_for_disk(title: &str, body_markdown: &str) -> String {
    let clean_body = strip_note_disk_header(body_markdown);
    if clean_body.is_empty() {
        format!("# {title}_note\n")
    } else {
        format!("# {title}_note\n\n{clean_body}\n")
    }
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        let b = *byte;
        let is_unreserved = b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'-' | b'_' | b'.' | b'~' | b'!' | b'\'' | b'(' | b')' | b'*'
            );
        if is_unreserved {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn percent_hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let high = percent_hex_value(bytes[i + 1]);
            let low = percent_hex_value(bytes[i + 2]);
            if let (Some(high), Some(low)) = (high, low) {
                out.push((high << 4) | low);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

/// Serializes markers into `<file_stem>_quotation.md` matching `src/core/markdown/companion.ts` 1:1.
pub fn serialize_quotation_markdown(title: &str, markers: &[Marker]) -> String {
    let mut sorted = markers.to_vec();
    sorted.sort_by(|a, b| a.order.total_cmp(&b.order).then_with(|| a.id.cmp(&b.id)));

    let mut sections = Vec::with_capacity(sorted.len());
    for m in &sorted {
        let quote_lines = m
            .quote
            .replace("\r\n", "\n")
            .split('\n')
            .map(|line| {
                if line.is_empty() {
                    ">".to_string()
                } else {
                    format!("> {line}")
                }
            })
            .collect::<Vec<_>>()
            .join("\n");

        let mut meta_parts = vec![
            format!("id={}", percent_encode(&m.id)),
            format!("color={}", m.color.as_str()),
            format!("order={}", m.order),
        ];
        if !m.anchor.is_empty() {
            meta_parts.push(format!("anchor={}", percent_encode(&m.anchor)));
        }
        if !m.created.is_empty() {
            meta_parts.push(format!("created={}", percent_encode(&m.created)));
        }
        if m.manual.unwrap_or(false) {
            meta_parts.push("manual=1".to_string());
        }
        let meta_line = format!("<!-- wc:{} -->", meta_parts.join(" "));

        let note_trimmed = m
            .note
            .as_deref()
            .unwrap_or("")
            .replace("\r\n", "\n")
            .trim()
            .to_string();
        if note_trimmed.is_empty() {
            sections.push(format!("{quote_lines}\n{meta_line}"));
        } else {
            sections.push(format!("{quote_lines}\n{meta_line}\n\n{note_trimmed}"));
        }
    }

    let body = sections.join("\n\n---\n\n");
    if body.is_empty() {
        format!("# {title}_quotation\n")
    } else {
        format!("# {title}_quotation\n\n{body}\n")
    }
}

fn parse_meta_comment(line: &str) -> Option<Vec<(String, String)>> {
    let trimmed = line.trim();
    let inner = trimmed.strip_prefix("<!--")?.strip_suffix("-->")?.trim();
    let rest = inner.strip_prefix("wc:")?.trim();
    let mut pairs = Vec::new();
    for tok in rest.split_whitespace() {
        if let Some((k, v)) = tok.split_once('=')
            && !k.is_empty()
        {
            pairs.push((k.trim().to_string(), percent_decode(v.trim())));
        }
    }
    Some(pairs)
}

fn quote_line_content(line: &str) -> Option<&str> {
    let leading_spaces = line.bytes().take_while(|byte| *byte == b' ').count();
    if leading_spaces > 3 {
        return None;
    }
    let rest = &line[leading_spaces..];
    if rest == ">" {
        Some("")
    } else {
        rest.strip_prefix("> ")
    }
}

fn is_quote_line(line: &str) -> bool {
    quote_line_content(line).is_some()
}

fn is_thematic_break(line: &str) -> bool {
    let leading_spaces = line.bytes().take_while(|byte| *byte == b' ').count();
    if leading_spaces > 3 {
        return false;
    }
    line[leading_spaces..].trim_end_matches([' ', '\t']) == "---"
}

fn thematic_break_introduces_quote(lines: &[&str], break_index: usize) -> bool {
    let mut cursor = break_index + 1;
    while cursor < lines.len() && lines[cursor].trim().is_empty() {
        cursor += 1;
    }
    if cursor >= lines.len() || !is_quote_line(lines[cursor]) {
        return false;
    }
    while cursor < lines.len() && is_quote_line(lines[cursor]) {
        cursor += 1;
    }
    if cursor < lines.len() && parse_meta_comment(lines[cursor]).is_some() {
        return true;
    }

    // Metadata-free legacy quotes are accepted only when the candidate is a pure quote block.
    // Plain text after the quote makes the block indistinguishable from an inline-note thematic
    // break, so the conservative migration behavior is to keep it inside the original note.
    while cursor < lines.len() {
        if is_thematic_break(lines[cursor]) {
            return true;
        }
        if !lines[cursor].trim().is_empty() {
            return false;
        }
        cursor += 1;
    }
    true
}

#[derive(Clone, Copy)]
struct Indentation {
    position: usize,
    column: usize,
}

#[derive(Clone, Copy)]
struct ListContentLevel {
    marker_column: usize,
    content_column: usize,
}

struct ListContentPosition {
    position: usize,
    column: usize,
    content_indent: usize,
    levels: Vec<ListContentLevel>,
}

fn advance_whitespace_column(column: usize, byte: u8) -> usize {
    if byte == b'\t' {
        column + (4 - (column % 4))
    } else {
        column + 1
    }
}

fn measure_leading_whitespace(line: &str) -> Indentation {
    let mut position = 0;
    let mut column = 0;
    while let Some(byte) = line.as_bytes().get(position).copied() {
        if byte != b' ' && byte != b'\t' {
            break;
        }
        column = advance_whitespace_column(column, byte);
        position += 1;
    }
    Indentation { position, column }
}

fn is_markdown_thematic_break(content: &str) -> bool {
    let mut marker = None;
    let mut count = 0usize;
    for byte in content.bytes() {
        if byte == b' ' || byte == b'\t' {
            continue;
        }
        if byte != b'-' && byte != b'_' && byte != b'*' {
            return false;
        }
        if let Some(active) = marker {
            if byte != active {
                return false;
            }
        } else {
            marker = Some(byte);
        }
        count += 1;
    }
    count >= 3
}

fn list_marker_content_position(line: &str, leading: Indentation) -> Option<ListContentPosition> {
    let bytes = line.as_bytes();
    let mut pos = leading.position;
    let mut column = leading.column;
    let mut levels = Vec::new();
    let mut content_position = None;
    loop {
        if is_markdown_thematic_break(&line[pos..]) {
            break;
        }
        let marker_len = if matches!(bytes.get(pos), Some(b'-' | b'+' | b'*'))
            && matches!(bytes.get(pos + 1), Some(b' ' | b'\t'))
        {
            1
        } else {
            let digit_len = bytes
                .iter()
                .skip(pos)
                .take_while(|byte| byte.is_ascii_digit())
                .count();
            if (1..=9).contains(&digit_len)
                && matches!(bytes.get(pos + digit_len), Some(b'.' | b')'))
                && matches!(bytes.get(pos + digit_len + 1), Some(b' ' | b'\t'))
            {
                digit_len + 1
            } else {
                0
            }
        };
        if marker_len == 0 {
            break;
        }
        let marker_column = column;
        pos += marker_len;
        column += marker_len;
        let marker_end_column = column;
        let padding_start_column = column;
        while let Some(byte) = bytes.get(pos).copied() {
            if byte != b' ' && byte != b'\t' {
                break;
            }
            column = advance_whitespace_column(column, byte);
            pos += 1;
        }
        let padding = column - padding_start_column;
        if padding == 0 {
            break;
        }
        if padding > 4 {
            let content_column = marker_end_column + 1;
            levels.push(ListContentLevel {
                marker_column,
                content_column,
            });
            content_position = Some((pos, content_column, column - content_column));
            break;
        }
        levels.push(ListContentLevel {
            marker_column,
            content_column: column,
        });
        content_position = Some((pos, column, 0));
    }
    content_position.map(|(position, column, content_indent)| ListContentPosition {
        position,
        column,
        content_indent,
        levels,
    })
}

fn fence_candidate(content: &str) -> Option<(u8, usize, &str)> {
    let bytes = content.as_bytes();
    let marker = *bytes.first()?;
    if marker != b'`' && marker != b'~' {
        return None;
    }
    let fence_len = bytes.iter().take_while(|byte| **byte == marker).count();
    if fence_len < 3 {
        return None;
    }
    Some((marker, fence_len, &content[fence_len..]))
}

/// Tracks enough Markdown container state to keep `---` examples inside fenced code blocks
/// from becoming quotation boundaries. Opening backtick fences reject info strings containing
/// backticks (so inline code is not mistaken for a fence), closing fences may only be followed
/// by whitespace, and fences opened in a list measure indentation from that item's content column.
/// Nested list content columns are kept as a stack so returning to a parent item restores the
/// parent's column. Indentation is compared in tab-stop-expanded visual columns while string
/// slices keep their original byte offsets.
fn update_code_fence_state(
    line: &str,
    state: &mut Option<(u8, usize, usize)>,
    list_content_columns: &mut Vec<usize>,
) {
    let leading = measure_leading_whitespace(line);
    if line.trim().is_empty() {
        return;
    }

    loop {
        if let Some((active_marker, required_len, container_indent)) = *state {
            if container_indent > 0 && leading.column < container_indent {
                // An outdented line has left the list item that owned this fence. Do not carry
                // the fence state into the following top-level quotation structure.
                *state = None;
                continue;
            }
            let effective_indent = leading.column.saturating_sub(container_indent);
            if effective_indent <= 3 {
                let content = &line[leading.position..];
                if let Some((marker, fence_len, trailing)) = fence_candidate(content)
                    && marker == active_marker
                    && fence_len >= required_len
                    && trailing.chars().all(|ch| ch == ' ' || ch == '\t')
                {
                    *state = None;
                }
            }
            return;
        }

        while list_content_columns
            .last()
            .is_some_and(|column| *column > leading.column)
        {
            list_content_columns.pop();
        }
        let parent_column = list_content_columns.last().copied();
        let list_content_position = list_marker_content_position(line, leading);
        let can_start_list_item = list_content_position
            .as_ref()
            .and_then(|content_position| content_position.levels.first())
            .is_some_and(|first_level| match parent_column {
                None => first_level.marker_column <= 3,
                Some(parent) => first_level.marker_column - parent <= 3,
            });

        let (container_indent, effective_indent, content) = if let Some(content_position) =
            list_content_position
            && can_start_list_item
        {
            for level in &content_position.levels {
                while list_content_columns
                    .last()
                    .is_some_and(|column| *column > level.marker_column)
                {
                    list_content_columns.pop();
                }
                list_content_columns.push(level.content_column);
            }
            (
                content_position.column,
                content_position.content_indent,
                &line[content_position.position..],
            )
        } else if let Some(parent) = parent_column {
            (parent, leading.column - parent, &line[leading.position..])
        } else {
            (0, leading.column, &line[leading.position..])
        };

        if effective_indent > 3 {
            return;
        }
        if let Some((marker, fence_len, trailing)) = fence_candidate(content) {
            if marker == b'`' && trailing.contains('`') {
                return;
            }
            *state = Some((marker, fence_len, container_indent));
        }
        return;
    }
}

fn split_quotation_blocks(body: &str) -> Vec<String> {
    let lines: Vec<&str> = body.split('\n').collect();
    let mut blocks = Vec::new();
    let mut current = Vec::new();
    let mut code_fence = None;
    let mut list_content_columns = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        update_code_fence_state(line, &mut code_fence, &mut list_content_columns);
        if code_fence.is_none()
            && is_thematic_break(line)
            && thematic_break_introduces_quote(&lines, index)
        {
            blocks.push(current.join("\n"));
            current.clear();
            list_content_columns.clear();
        } else {
            current.push(*line);
        }
    }
    blocks.push(current.join("\n"));
    blocks
}

/// Parses `<file_stem>_quotation.md` back into structured `Marker` records (12 colors + inline quote notes).
pub fn parse_quotation_markdown(item_id: &str, markdown: &str) -> Vec<Marker> {
    let normalized = markdown.replace("\r\n", "\n");
    let mut body = normalized.trim();
    if body.is_empty() {
        return Vec::new();
    }

    if let Some(first_nl) = body.find('\n') {
        let first_line = body[..first_nl].trim();
        if first_line.starts_with("# ") && first_line.ends_with("_quotation") {
            body = body[first_nl + 1..].trim();
        }
    } else if body.starts_with("# ") && body.ends_with("_quotation") {
        return Vec::new();
    }

    if body.is_empty() {
        return Vec::new();
    }

    let mut markers = Vec::new();
    for (idx, raw_block) in split_quotation_blocks(body).iter().enumerate() {
        let block = raw_block.trim();
        if block.is_empty() {
            continue;
        }
        let lines: Vec<&str> = block.split('\n').collect();
        let mut cursor = 0usize;
        let mut quote_lines = Vec::new();
        while cursor < lines.len() {
            let line = lines[cursor];
            if let Some(rest) = quote_line_content(line) {
                quote_lines.push(rest);
                cursor += 1;
            } else {
                break;
            }
        }

        let meta = if cursor < lines.len() {
            let parsed = parse_meta_comment(lines[cursor]);
            if parsed.is_some() {
                cursor += 1;
            }
            parsed
        } else {
            None
        };

        let remaining_note = lines[cursor..].join("\n").trim().to_string();
        let quote_text = quote_lines.join("\n").trim().to_string();
        if quote_text.is_empty() && remaining_note.is_empty() {
            continue;
        }

        let get_meta = |key: &str| -> Option<String> {
            meta.as_ref()
                .and_then(|pairs| pairs.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone()))
        };

        let order = get_meta("order")
            .and_then(|v| v.parse::<f64>().ok())
            .filter(|n| n.is_finite())
            .unwrap_or(((idx + 1) * 10) as f64);
        let id = get_meta("id")
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("mk-ext-{}", idx + 1));
        let color = get_meta("color")
            .map(|c| MarkerColor::normalize(&c))
            .unwrap_or(MarkerColor::Yellow);
        let anchor = get_meta("anchor").unwrap_or_default();
        let created = get_meta("created").unwrap_or_default();
        let manual_flag = get_meta("manual").as_deref() == Some("1") || meta.is_none();

        markers.push(Marker {
            id,
            item_id: item_id.to_string(),
            child_id: None,
            order,
            color,
            quote: if quote_text.is_empty() {
                remaining_note.clone()
            } else {
                quote_text.clone()
            },
            note: if !quote_text.is_empty() && !remaining_note.is_empty() {
                Some(remaining_note)
            } else {
                None
            },
            anchor,
            created,
            manual: if manual_flag { Some(true) } else { None },
        });
    }

    markers
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn round_trips_12_color_quotations_inline_notes_and_legacy_aliases() {
        let markers = vec![
            Marker {
                id: "mk-1".into(),
                item_id: "wc-1".into(),
                child_id: None,
                order: 10.0,
                color: MarkerColor::Teal,
                quote: "2文字の検索語は2-gram索引へ切り替える。".into(),
                note: Some("30,000件で p95 3.46ms 実測済み".into()),
                anchor: "§2「短い語」".into(),
                created: "2026-12-15".into(),
                manual: None,
            },
            Marker {
                id: "mk-2".into(),
                item_id: "wc-1".into(),
                child_id: None,
                order: 20.0,
                color: MarkerColor::Orange,
                quote: "外部通信を完全に遮断する。".into(),
                note: None,
                anchor: String::new(),
                created: "2026-12-15".into(),
                manual: Some(true),
            },
        ];

        let md = serialize_quotation_markdown("SQLite FTS5", &markers);
        let reparsed = parse_quotation_markdown("wc-1", &md);
        assert_eq!(reparsed, markers);

        // Legacy 4-color alias normalization (`amber` -> `yellow`, `violet` -> `purple`)
        let legacy = "# Legacy_quotation\n\n> 旧色引用\n<!-- wc:id=mk-old color=violet order=10 -->\n\n注釈あり\n";
        let parsed_legacy = parse_quotation_markdown("wc-1", legacy);
        assert_eq!(parsed_legacy.len(), 1);
        assert_eq!(parsed_legacy[0].color, MarkerColor::Purple);
        assert_eq!(parsed_legacy[0].note.as_deref(), Some("注釈あり"));
    }

    #[test]
    fn thematic_break_inside_inline_note_survives_before_real_next_quote() {
        let markers = vec![
            Marker {
                id: "quote-note-break".into(),
                item_id: "wc-1".into(),
                child_id: None,
                order: 10.0,
                color: MarkerColor::Blue,
                quote: "水平線を含む引用".into(),
                note: Some("前半\n\n---\n\n後半".into()),
                anchor: "§1".into(),
                created: "2026-12-15T10:00:00Z".into(),
                manual: Some(true),
            },
            Marker {
                id: "real-next-quote".into(),
                item_id: "wc-1".into(),
                child_id: None,
                order: 20.0,
                color: MarkerColor::Teal,
                quote: "本物の次の引用".into(),
                note: Some("次の引用メモ".into()),
                anchor: "§2".into(),
                created: "2026-12-15T10:00:00Z".into(),
                manual: Some(true),
            },
        ];

        let markdown = serialize_quotation_markdown("Review", &markers);
        let parsed = parse_quotation_markdown("wc-1", &markdown);
        assert_eq!(parsed, markers);
        assert_eq!(serialize_quotation_markdown("Review", &parsed), markdown);
    }

    #[test]
    fn ambiguous_metadata_free_quote_text_stays_inside_inline_note() {
        let markdown = "# Review_quotation\n\n> 元の引用\n<!-- wc:id=quote1 color=blue order=10 created=2026-12-15 manual=1 -->\n\n前半\n\n---\n\n> メモ内の引用表現\n\n後半\n";
        let parsed = parse_quotation_markdown("wc-1", markdown);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].id, "quote1");
        assert_eq!(
            parsed[0].note.as_deref(),
            Some("前半\n\n---\n\n> メモ内の引用表現\n\n後半")
        );
    }

    #[test]
    fn up_to_three_space_indented_external_quote_keeps_metadata_and_id() {
        let markdown = "# Review_quotation\n\n> 最初の引用\n<!-- wc:id=first color=blue order=10 created=2026-12-15T10:00:00Z manual=1 -->\n\n---\n\n   > 字下げ外部引用\n   > 続き\n<!-- wc:id=indented color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->\n";
        let parsed = parse_quotation_markdown("wc-1", markdown);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[1].id, "indented");
        assert_eq!(parsed[1].quote, "字下げ外部引用\n続き");
        assert_eq!(parsed[1].color, MarkerColor::Teal);
    }

    #[test]
    fn fenced_code_example_thematic_breaks_stay_inside_inline_note() {
        let markdown = "# Review_quotation\n\n> 元の引用\n<!-- wc:id=quote1 color=blue order=10 created=2026-12-15 manual=1 -->\n\nコード例:\n\n```md\n---\n   > 例\n---\n```\n\n---\n\n> 本物の次の引用\n<!-- wc:id=next color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->\n";
        let parsed = parse_quotation_markdown("wc-1", markdown);
        assert_eq!(parsed.len(), 2);
        assert_eq!(
            parsed[0].note.as_deref(),
            Some("コード例:\n\n```md\n---\n   > 例\n---\n```")
        );
        assert_eq!(parsed[1].id, "next");
        assert_eq!(parsed[1].quote, "本物の次の引用");
    }

    #[test]
    fn list_item_fenced_code_example_thematic_breaks_stay_inside_inline_note() {
        let markdown = "# Review_quotation\n\n> 元の引用\n<!-- wc:id=quote1 color=blue order=10 created=2026-12-15 manual=1 -->\n\n- ```md\n  ---\n  > 例\n  ---\n  ```\n\n---\n\n> 本物の次の引用\n<!-- wc:id=next color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->\n";
        let parsed = parse_quotation_markdown("wc-1", markdown);
        assert_eq!(parsed.len(), 2);
        assert_eq!(
            parsed[0].note.as_deref(),
            Some("- ```md\n  ---\n  > 例\n  ---\n  ```")
        );
        assert_eq!(parsed[1].id, "next");
    }

    #[test]
    fn tab_indented_list_fence_content_does_not_split_following_quote() {
        let markdown = "# Review_quotation\n\n> 元の引用\n<!-- wc:id=first color=blue order=10 created=2026-12-15 manual=1 -->\n\n- ```md\n\ttext\n  ---\n  > sample\n  <!-- wc:id=sample color=blue order=10 -->\n  ```\n\n---\n\n> 本物の次の引用\n<!-- wc:id=next color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->\n";
        let parsed = parse_quotation_markdown("wc-1", markdown);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].id, "first");
        assert_eq!(
            parsed[0].note.as_deref(),
            Some(
                "- ```md\n\ttext\n  ---\n  > sample\n  <!-- wc:id=sample color=blue order=10 -->\n  ```"
            )
        );
        assert_eq!(parsed[1].id, "next");
        assert_eq!(parsed[1].quote, "本物の次の引用");
    }

    #[test]
    fn returning_from_nested_list_restores_parent_fence_indentation() {
        let markdown = "# Review_quotation\n\n> 元の引用\n<!-- wc:id=first color=blue order=10 created=2026-12-15 manual=1 -->\n\n- outer\n  \t- inner\n  ```md\n  example\n  \t```\n\n---\n\n> 本物の次の引用\n<!-- wc:id=next color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->\n";
        let parsed = parse_quotation_markdown("wc-1", markdown);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].id, "first");
        assert_eq!(
            parsed[0].note.as_deref(),
            Some("- outer\n  \t- inner\n  ```md\n  example\n  \t```")
        );
        assert_eq!(parsed[1].id, "next");
        assert_eq!(parsed[1].quote, "本物の次の引用");
    }

    #[test]
    fn thematic_break_is_not_tracked_as_nested_list_before_fence() {
        let markdown = "# Review_quotation\n\n> 元の引用\n<!-- wc:id=first color=blue order=10 created=2026-12-15 manual=1 -->\n\n* * *\n\n  ```md\n  example\n```\n\n---\n\n> 本物の次の引用\n<!-- wc:id=next color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->\n";
        let parsed = parse_quotation_markdown("wc-1", markdown);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].id, "first");
        assert_eq!(
            parsed[0].note.as_deref(),
            Some("* * *\n\n  ```md\n  example\n```")
        );
        assert_eq!(parsed[1].id, "next");
    }

    #[test]
    fn quotation_boundary_clears_prior_list_state() {
        let markdown = "# Review_quotation\n\n> 最初の引用\n<!-- wc:id=first color=blue order=10 created=2026-12-15 manual=1 -->\n\n- outer\n  - inner\n  ---\n  > 二件目の引用\n  <!-- wc:id=second color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->\n\n  ```md\n  example\n```\n\n---\n\n> 三件目の引用\n<!-- wc:id=third color=blue order=30 created=2026-12-15T10:00:00Z manual=1 -->\n";
        let parsed = parse_quotation_markdown("wc-1", markdown);
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].id, "first");
        assert_eq!(parsed[0].note.as_deref(), Some("- outer\n  - inner"));
        assert_eq!(parsed[1].id, "second");
        assert_eq!(parsed[1].note.as_deref(), Some("```md\n  example\n```"));
        assert_eq!(parsed[2].id, "third");
    }

    #[test]
    fn inline_backtick_code_line_does_not_hide_following_quote() {
        let markdown = "# Review_quotation\n\n> 元の引用\n<!-- wc:id=quote1 color=blue order=10 created=2026-12-15 manual=1 -->\n\n```inline```\n\n---\n\n> 本物の次の引用\n<!-- wc:id=next color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->\n";
        let parsed = parse_quotation_markdown("wc-1", markdown);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].note.as_deref(), Some("```inline```"));
        assert_eq!(parsed[1].id, "next");
        assert_eq!(parsed[1].quote, "本物の次の引用");
    }

    #[test]
    fn closing_fence_with_trailing_text_is_code_not_a_fence_close() {
        let markdown = "# Review_quotation\n\n> 元の引用\n<!-- wc:id=quote1 color=blue order=10 created=2026-12-15 manual=1 -->\n\n```md\n```example\n```\n\n---\n\n> 本物の次の引用\n<!-- wc:id=next color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->\n";
        let parsed = parse_quotation_markdown("wc-1", markdown);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].note.as_deref(), Some("```md\n```example\n```"));
        assert_eq!(parsed[1].id, "next");
    }

    #[test]
    fn ordered_list_item_fence_close_uses_list_content_indentation() {
        let markdown = "# Review_quotation\n\n> 元の引用\n<!-- wc:id=quote1 color=blue order=10 created=2026-12-15 manual=1 -->\n\n10. ```\n    code\n    ```\n\n---\n\n> 本物の次の引用\n<!-- wc:id=next color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->\n";
        let parsed = parse_quotation_markdown("wc-1", markdown);
        assert_eq!(parsed.len(), 2);
        assert_eq!(
            parsed[0].note.as_deref(),
            Some("10. ```\n    code\n    ```")
        );
        assert_eq!(parsed[1].id, "next");
    }

    #[test]
    fn four_space_indented_ordered_list_like_fence_is_indented_code_not_a_container_fence() {
        let markdown = "# Review_quotation\n\n> 元の引用\n<!-- wc:id=quote1 color=blue order=10 created=2026-12-15 manual=1 -->\n\n    10. ```\n    code\n    ```\n\n---\n\n> 本物の次の引用\n<!-- wc:id=next color=teal order=20 created=2026-12-15T10:00:00Z manual=1 -->\n";
        let parsed = parse_quotation_markdown("wc-1", markdown);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[1].id, "next");
    }

    #[test]
    fn four_space_indented_thematic_line_is_code_inside_inline_note() {
        let markdown = "# Review_quotation\n\n> 元の引用\n<!-- wc:id=quote1 color=blue order=10 created=2026-12-15 manual=1 -->\n\n設定例:\n\n    ---\n\n> 仕様書からの補足\n";
        let parsed = parse_quotation_markdown("wc-1", markdown);
        assert_eq!(parsed.len(), 1);
        assert_eq!(
            parsed[0].note.as_deref(),
            Some("設定例:\n\n    ---\n\n> 仕様書からの補足")
        );
    }

    #[test]
    fn percent_decode_does_not_panic_when_percent_is_followed_by_non_ascii() {
        assert_eq!(percent_decode("%日本語"), "%日本語");
        assert_eq!(percent_decode("%E3%81%82"), "あ");

        let markdown = "# Review_quotation\n\n> 引用\n<!-- wc:id=quote1 color=blue order=10 anchor=%日本語 created=2026-12-15 manual=1 -->\n";
        let parsed = parse_quotation_markdown("wc-1", markdown);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].anchor, "%日本語");
    }

    #[cfg(unix)]
    #[test]
    fn atomic_write_does_not_follow_preplaced_temp_symlink() {
        let dir = tempdir().expect("tempdir");
        let outside = tempdir().expect("outside tempdir");
        let victim = outside.path().join("victim.txt");
        fs::write(&victim, "outside original").expect("write victim");
        let target = dir.path().join("sample_note.md");
        std::os::unix::fs::symlink(&victim, dir.path().join(".sample_note.md.tmp"))
            .expect("preplace temp symlink");

        write_text_atomic(&target, "new workspace content").expect("atomic write");
        assert_eq!(
            fs::read_to_string(&victim).expect("victim must remain unchanged"),
            "outside original"
        );
        assert_eq!(
            fs::read_to_string(&target).expect("target content"),
            "new workspace content"
        );
        assert!(
            !fs::symlink_metadata(&target)
                .expect("target metadata")
                .file_type()
                .is_symlink(),
            "atomic write must not leave the preplaced symlink as the target"
        );
    }

    #[test]
    fn writes_companion_note_atomically_and_strips_h1_header() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("clips/a/sample_note.md");
        let body = "## 要点\n\n> [!TIP] 実測\n> 非常に高速";
        let disk = format_note_for_disk("Sample", body);
        write_text_atomic(&path, &disk).expect("atomic write");
        assert!(!path.with_file_name(".sample_note.md.tmp").exists());

        let raw = fs::read_to_string(&path).expect("read");
        assert!(raw.starts_with("# Sample_note\n\n"));
        assert_eq!(strip_note_disk_header(&raw), body);
    }
}
