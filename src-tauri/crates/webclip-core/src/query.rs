use std::cmp::Ordering;

use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;

use crate::index::normalize_search_text;
use crate::model::{ClipItem, ListEntry, Marker, SortOption};

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedSearchQuery {
    pub types: Vec<String>,
    pub cols: Vec<String>,
    pub tags: Vec<String>,
    pub flags: Vec<String>,
    pub saved_days: Option<i64>,
    pub text: Vec<String>,
    pub unknown: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MatchOutcome {
    pub ok: bool,
    pub reason: String,
    pub snippet: String,
}

const VALID_FLAGS: &[&str] = &["unread", "fav", "local", "link"];

/// Parses structured Webclip Viewer search syntax identically to TypeScript (`src/core/query/search.ts`).
pub fn parse_search_query(raw_query: &str) -> ParsedSearchQuery {
    let mut parsed = ParsedSearchQuery::default();

    for tok in tokenize_query(raw_query) {
        if let Some((key_raw, val_raw)) = split_operator_token(&tok) {
            let key = key_raw.to_ascii_lowercase();
            let val = strip_quotes(val_raw);
            match key.as_str() {
                "type" => parsed.types.push(normalize_search_text(val)),
                "col" => parsed.cols.push(val.nfkc().collect()),
                "tag" => parsed.tags.push(normalize_search_text(val)),
                "is" => {
                    let flag = normalize_search_text(val);
                    if VALID_FLAGS.contains(&flag.as_str()) {
                        parsed.flags.push(flag);
                    } else {
                        parsed.unknown.push(tok);
                    }
                }
                "saved" => {
                    if let Some(days) = parse_saved_days(val) {
                        parsed.saved_days = Some(days);
                    } else {
                        parsed.unknown.push(tok);
                    }
                }
                _ => parsed.unknown.push(tok),
            }
        } else {
            let cleaned = strip_quotes(&tok).trim();
            if !cleaned.is_empty() {
                parsed.text.push(cleaned.to_string());
            }
        }
    }

    parsed
}

fn tokenize_query(input: &str) -> Vec<String> {
    let mut out = Vec::new();
    let chars: Vec<char> = input.trim().chars().collect();
    let mut i = 0;
    while i < chars.len() {
        while i < chars.len() && chars[i].is_whitespace() {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        let mut buf = String::new();
        let mut in_quotes = false;
        while i < chars.len() {
            let ch = chars[i];
            if ch == '"' {
                in_quotes = !in_quotes;
                buf.push(ch);
                i += 1;
                continue;
            }
            if !in_quotes && ch.is_whitespace() {
                break;
            }
            buf.push(ch);
            i += 1;
        }
        if !buf.is_empty() {
            out.push(buf);
        }
    }
    out
}

fn split_operator_token(tok: &str) -> Option<(&str, &str)> {
    let colon = tok.find(':')?;
    if colon == 0 || colon + 1 >= tok.len() {
        return None;
    }
    let key = &tok[..colon];
    if !key
        .chars()
        .all(|c| c.is_ascii_alphabetic() || c == '_' || c == '-')
    {
        return None;
    }
    Some((key, &tok[colon + 1..]))
}

fn strip_quotes(s: &str) -> &str {
    let s = s.strip_prefix('"').unwrap_or(s);
    s.strip_suffix('"').unwrap_or(s)
}

fn parse_saved_days(val: &str) -> Option<i64> {
    let trimmed = val.trim();
    if trimmed.len() < 2 {
        return None;
    }
    let last = trimmed.chars().last()?;
    if !matches!(last, 'd' | 'D') {
        return None;
    }
    let digits = &trimmed[..trimmed.len() - 1];
    if digits.chars().all(|c| c.is_ascii_digit()) {
        digits.parse::<i64>().ok()
    } else {
        None
    }
}

/// Converts `YYYY-MM-DD` (or ISO-8601 timestamp prefix) to days since Unix epoch (Howard Hinnant algorithm).
pub(crate) fn parse_iso_date_days(iso: &str) -> Option<i64> {
    let prefix = iso.get(0..10)?;
    let mut parts = prefix.split('-');
    let y: i64 = parts.next()?.parse().ok()?;
    let m: i64 = parts.next()?.parse().ok()?;
    let d: i64 = parts.next()?.parse().ok()?;
    let y_adj = if m <= 2 { y - 1 } else { y };
    let era = if y_adj >= 0 { y_adj } else { y_adj - 399 } / 400;
    let yoe = y_adj - era * 400;
    let mp = m + if m > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe - 719_468)
}

/// Inverse of `parse_iso_date_days`: converts days since Unix epoch to `YYYY-MM-DD`.
pub(crate) fn days_to_iso_date(days: i64) -> String {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + i64::from(m <= 2);
    format!("{year:04}-{m:02}-{d:02}")
}

/// Evaluates operators and free-text terms identically to TypeScript `matchClipItem`.
/// Priority order (06-search-contract.md §2): Title -> URL -> Quotes(+notes) -> Note -> Body -> Tags -> Excerpt.
pub fn match_clip_item(
    item: &ClipItem,
    parsed: &ParsedSearchQuery,
    item_markers: &[Marker],
    note_text: &str,
    reference_iso_date: &str,
) -> MatchOutcome {
    let no_match = || MatchOutcome {
        ok: false,
        reason: String::new(),
        snippet: String::new(),
    };

    if !parsed.types.is_empty() && !parsed.types.iter().any(|t| t == item.format.as_str()) {
        return no_match();
    }
    if !parsed.cols.is_empty() {
        let item_col = normalize_search_text(&item.collection);
        if !parsed
            .cols
            .iter()
            .any(|c| normalize_search_text(c) == item_col)
        {
            return no_match();
        }
    }
    if !parsed.tags.is_empty() {
        let norm_tags: Vec<String> = item.tags.iter().map(|t| normalize_search_text(t)).collect();
        if !parsed.tags.iter().all(|t| norm_tags.contains(t)) {
            return no_match();
        }
    }
    if parsed.flags.iter().any(|f| f == "unread") && !item.unread {
        return no_match();
    }
    if parsed.flags.iter().any(|f| f == "fav") && !item.fav {
        return no_match();
    }
    if parsed.flags.iter().any(|f| f == "local") && item.link_only.unwrap_or(false) {
        return no_match();
    }
    if parsed.flags.iter().any(|f| f == "link") && !item.link_only.unwrap_or(false) {
        return no_match();
    }
    if let Some(saved_days) = parsed.saved_days {
        let Some(ref_d) = parse_iso_date_days(reference_iso_date) else {
            return no_match();
        };
        let Some(item_d) = parse_iso_date_days(&item.saved) else {
            return no_match();
        };
        let diff = ref_d - item_d;
        if diff < 0 || diff > saved_days {
            return no_match();
        }
    }

    if parsed.text.is_empty() {
        return MatchOutcome {
            ok: true,
            reason: String::new(),
            snippet: String::new(),
        };
    }

    let title_n = normalize_search_text(&item.title);
    let url_n = normalize_search_text(&format!("{} {}", item.host, item.url));
    let quotes_joined = item_markers
        .iter()
        .map(|m| match &m.note {
            Some(n) if !n.is_empty() => format!("{} {n}", m.quote),
            _ => m.quote.clone(),
        })
        .collect::<Vec<_>>()
        .join(" ");
    let quotes_n = normalize_search_text(&quotes_joined);
    let note_nfkc: String = note_text.nfkc().collect();
    let note_n = note_nfkc.to_lowercase();
    let body_nfkc: String = item.body.nfkc().collect();
    let body_n = body_nfkc.to_lowercase();
    let tag_n = normalize_search_text(&item.tags.join(" "));
    let excerpt_n = normalize_search_text(&item.excerpt);
    let full = format!("{title_n} {url_n} {quotes_n} {note_n} {body_n} {tag_n} {excerpt_n}");

    for term in &parsed.text {
        let norm_term = normalize_search_text(term);
        if !full.contains(&norm_term) {
            return no_match();
        }
    }

    let first_term = normalize_search_text(&parsed.text[0]);
    if title_n.contains(&first_term) {
        return MatchOutcome {
            ok: true,
            reason: "タイトル".into(),
            snippet: item.excerpt.clone(),
        };
    }
    if url_n.contains(&first_term) {
        return MatchOutcome {
            ok: true,
            reason: "URL".into(),
            snippet: item.url.clone(),
        };
    }
    if quotes_n.contains(&first_term) {
        let snippet = item_markers
            .iter()
            .find(|m| {
                normalize_search_text(&m.quote).contains(&first_term)
                    || normalize_search_text(m.note.as_deref().unwrap_or("")).contains(&first_term)
            })
            .map(|hit| {
                if normalize_search_text(&hit.quote).contains(&first_term) {
                    hit.quote.clone()
                } else {
                    hit.note.clone().unwrap_or_else(|| hit.quote.clone())
                }
            })
            .unwrap_or_else(|| item.excerpt.clone());
        return MatchOutcome {
            ok: true,
            reason: "引用".into(),
            snippet,
        };
    }
    if let Some(byte_idx) = note_n.find(&first_term) {
        return MatchOutcome {
            ok: true,
            reason: "メモ".into(),
            snippet: build_snippet(&note_nfkc, byte_idx),
        };
    }
    if let Some(byte_idx) = body_n.find(&first_term) {
        return MatchOutcome {
            ok: true,
            reason: "本文".into(),
            snippet: build_snippet(&body_nfkc, byte_idx),
        };
    }
    if tag_n.contains(&first_term) {
        let snippet = item
            .tags
            .iter()
            .map(|t| format!("#{t}"))
            .collect::<Vec<_>>()
            .join(" ");
        return MatchOutcome {
            ok: true,
            reason: "タグ".into(),
            snippet,
        };
    }
    MatchOutcome {
        ok: true,
        reason: "抜粋".into(),
        snippet: item.excerpt.clone(),
    }
}

fn build_snippet(source: &str, match_byte_idx: usize) -> String {
    let collapsed = source.split_whitespace().collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = collapsed.chars().collect();
    let match_char_idx = source
        .get(0..match_byte_idx)
        .map(|prefix| prefix.chars().count())
        .unwrap_or(0)
        .min(chars.len());
    let start = match_char_idx.saturating_sub(18);
    let end = (start + 72).min(chars.len());
    let slice: String = chars[start..end].iter().collect();
    if start > 0 {
        format!("…{slice}")
    } else {
        slice
    }
}

/// Computes `(match_reason, match_snippet)` for an already-matched page item using the exact
/// priority order of `06-search-contract.md` §2 (Title -> URL -> Quotes -> Note -> Body ->
/// Tags -> Excerpt), invoking `load_note` / `load_body` lazily ONLY when higher-priority
/// in-memory fields did not already match `first_term` (Slice 2C).
pub(crate) fn compute_match_reason_and_snippet_lazy(
    item: &ClipItem,
    first_term_raw: &str,
    item_markers: &[Marker],
    load_note: impl FnOnce() -> String,
    load_body: impl FnOnce() -> String,
) -> (String, String) {
    let first_term = normalize_search_text(first_term_raw);
    if first_term.is_empty() {
        return (String::new(), String::new());
    }

    let title_n = normalize_search_text(&item.title);
    if title_n.contains(&first_term) {
        return ("タイトル".into(), item.excerpt.clone());
    }

    let url_n = normalize_search_text(&format!("{} {}", item.host, item.url));
    if url_n.contains(&first_term) {
        return ("URL".into(), item.url.clone());
    }

    let quotes_joined = item_markers
        .iter()
        .map(|m| match &m.note {
            Some(n) if !n.is_empty() => format!("{} {n}", m.quote),
            _ => m.quote.clone(),
        })
        .collect::<Vec<_>>()
        .join(" ");
    let quotes_n = normalize_search_text(&quotes_joined);
    if quotes_n.contains(&first_term) {
        let snippet = item_markers
            .iter()
            .find(|m| {
                normalize_search_text(&m.quote).contains(&first_term)
                    || normalize_search_text(m.note.as_deref().unwrap_or("")).contains(&first_term)
            })
            .map(|hit| {
                if normalize_search_text(&hit.quote).contains(&first_term) {
                    hit.quote.clone()
                } else {
                    hit.note.clone().unwrap_or_else(|| hit.quote.clone())
                }
            })
            .unwrap_or_else(|| item.excerpt.clone());
        return ("引用".into(), snippet);
    }

    let note_text = load_note();
    if !note_text.is_empty() {
        let note_nfkc: String = note_text.nfkc().collect();
        let note_n = note_nfkc.to_lowercase();
        if let Some(byte_idx) = note_n.find(&first_term) {
            return ("メモ".into(), build_snippet(&note_nfkc, byte_idx));
        }
    }

    let body_text = load_body();
    if !body_text.is_empty() {
        let body_nfkc: String = body_text.nfkc().collect();
        let body_n = body_nfkc.to_lowercase();
        if let Some(byte_idx) = body_n.find(&first_term) {
            return ("本文".into(), build_snippet(&body_nfkc, byte_idx));
        }
    }

    let tag_n = normalize_search_text(&item.tags.join(" "));
    if tag_n.contains(&first_term) {
        let snippet = item
            .tags
            .iter()
            .map(|t| format!("#{t}"))
            .collect::<Vec<_>>()
            .join(" ");
        return ("タグ".into(), snippet);
    }

    ("抜粋".into(), item.excerpt.clone())
}

/// Natural numeric + case-insensitive comparator matching JS `localeCompare(..., 'ja', { numeric: true })`
/// on Latin/numeric/Japanese titles.
///
/// Zero-allocation streaming implementation (Slice 2E): stops at the first differing character
/// without materializing `Vec<char>` or temporary `String`s for digit runs.
pub fn compare_natural(a: &str, b: &str) -> Ordering {
    if a.is_ascii() && b.is_ascii() {
        let ab = a.as_bytes();
        let bb = b.as_bytes();
        let (mut ia, mut ib) = (0usize, 0usize);
        while ia < ab.len() && ib < bb.len() {
            if ab[ia].is_ascii_digit() && bb[ib].is_ascii_digit() {
                // Arbitrary-length numeric comparison, zero-allocation:
                // skip leading zeros, compare significant digit counts,
                // then the first differing digit of equal-length runs.
                while ia < ab.len() && ab[ia] == b'0' {
                    ia += 1;
                }
                while ib < bb.len() && bb[ib] == b'0' {
                    ib += 1;
                }
                let mut first_diff = Ordering::Equal;
                let (mut sig_a, mut sig_b) = (0usize, 0usize);
                while ia < ab.len()
                    && ib < bb.len()
                    && ab[ia].is_ascii_digit()
                    && bb[ib].is_ascii_digit()
                {
                    if first_diff == Ordering::Equal {
                        first_diff = ab[ia].cmp(&bb[ib]);
                    }
                    ia += 1;
                    ib += 1;
                    sig_a += 1;
                    sig_b += 1;
                }
                while ia < ab.len() && ab[ia].is_ascii_digit() {
                    ia += 1;
                    sig_a += 1;
                }
                while ib < bb.len() && bb[ib].is_ascii_digit() {
                    ib += 1;
                    sig_b += 1;
                }
                match sig_a.cmp(&sig_b).then(first_diff) {
                    Ordering::Equal => continue,
                    non_eq => return non_eq,
                }
            }
            let ca = ab[ia].to_ascii_lowercase();
            let cb = bb[ib].to_ascii_lowercase();
            match ca.cmp(&cb) {
                Ordering::Equal => {
                    ia += 1;
                    ib += 1;
                }
                non_eq => return non_eq,
            }
        }
        return if ia < ab.len() {
            Ordering::Greater
        } else if ib < bb.len() {
            Ordering::Less
        } else {
            ab.len().cmp(&bb.len())
        };
    }

    let mut iter_a = a.nfkc().peekable();
    let mut iter_b = b.nfkc().peekable();
    let (mut count_a, mut count_b) = (0usize, 0usize);

    while let (Some(&ca), Some(&cb)) = (iter_a.peek(), iter_b.peek()) {
        if ca.is_ascii_digit() && cb.is_ascii_digit() {
            // Same arbitrary-length algorithm as the ASCII fast path above:
            // leading zeros are skipped, then significant digit counts decide,
            // then the first differing digit of equal-length runs.
            while iter_a.peek() == Some(&'0') {
                iter_a.next();
                count_a += 1;
            }
            while iter_b.peek() == Some(&'0') {
                iter_b.next();
                count_b += 1;
            }
            let mut first_diff = Ordering::Equal;
            let (mut sig_a, mut sig_b) = (0usize, 0usize);
            loop {
                let da = iter_a.peek().copied();
                let db = iter_b.peek().copied();
                match (da, db) {
                    (Some(da), Some(db)) if da.is_ascii_digit() && db.is_ascii_digit() => {
                        if first_diff == Ordering::Equal {
                            first_diff = da.cmp(&db);
                        }
                        iter_a.next();
                        iter_b.next();
                        count_a += 1;
                        count_b += 1;
                        sig_a += 1;
                        sig_b += 1;
                    }
                    _ => break,
                }
            }
            while let Some(&ch) = iter_a.peek() {
                if !ch.is_ascii_digit() {
                    break;
                }
                iter_a.next();
                count_a += 1;
                sig_a += 1;
            }
            while let Some(&ch) = iter_b.peek() {
                if !ch.is_ascii_digit() {
                    break;
                }
                iter_b.next();
                count_b += 1;
                sig_b += 1;
            }
            match sig_a.cmp(&sig_b).then(first_diff) {
                Ordering::Equal => continue,
                non_eq => return non_eq,
            }
        }

        let la = ca.to_lowercase().next().unwrap_or(ca);
        let lb = cb.to_lowercase().next().unwrap_or(cb);
        match la.cmp(&lb) {
            Ordering::Equal => {
                iter_a.next();
                iter_b.next();
                count_a += 1;
                count_b += 1;
            }
            non_eq => return non_eq,
        }
    }

    if iter_a.peek().is_some() {
        Ordering::Greater
    } else if iter_b.peek().is_some() {
        Ordering::Less
    } else {
        count_a.cmp(&count_b)
    }
}

/// Sorts entries deterministically with `id DESC` tie-break (06-search-contract.md §4).
pub fn sort_list_entries(entries: &mut [ListEntry], sort: SortOption) {
    entries.sort_by(|a, b| {
        let primary = match sort {
            SortOption::SavedDesc => b.item.saved.cmp(&a.item.saved),
            SortOption::SavedAsc => a.item.saved.cmp(&b.item.saved),
            SortOption::TitleAsc => compare_natural(&a.item.title, &b.item.title),
            SortOption::TitleDesc => compare_natural(&b.item.title, &a.item.title),
        };
        primary.then_with(|| b.item.id.cmp(&a.item.id))
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{ClipFormat, MarkerColor};

    #[derive(Deserialize)]
    struct ConformanceFixture {
        #[serde(rename = "referenceDate")]
        reference_date: String,
        documents: Vec<ConformanceDoc>,
        #[serde(rename = "freeTextCases")]
        free_text_cases: Vec<FreeTextCase>,
        #[serde(rename = "operatorCases")]
        operator_cases: Vec<OperatorCase>,
        #[serde(rename = "sortCases")]
        sort_cases: Vec<SortCase>,
    }

    #[derive(Deserialize)]
    struct ConformanceDoc {
        id: String,
        title: String,
        url: String,
        host: String,
        format: ClipFormat,
        collection: String,
        tags: Vec<String>,
        unread: bool,
        fav: bool,
        #[serde(rename = "linkOnly")]
        link_only: bool,
        saved: String,
        excerpt: String,
        body: String,
        quotes: Vec<String>,
        #[serde(rename = "quoteNotes")]
        quote_notes: Vec<String>,
        note: String,
    }

    #[derive(Deserialize)]
    struct FreeTextCase {
        name: String,
        term: String,
        #[serde(rename = "expectedIds")]
        expected_ids: Vec<String>,
        #[serde(rename = "expectedTopReason")]
        expected_top_reason: String,
    }

    #[derive(Deserialize)]
    struct OperatorCase {
        name: String,
        query: String,
        #[serde(rename = "expectedIds")]
        expected_ids: Vec<String>,
        #[serde(rename = "expectedUnknown")]
        expected_unknown: Option<Vec<String>>,
    }

    #[derive(Deserialize)]
    struct SortCase {
        name: String,
        sort: SortOption,
        #[serde(rename = "expectedIds")]
        expected_ids: Vec<String>,
    }

    fn doc_to_item(doc: &ConformanceDoc) -> ClipItem {
        ClipItem {
            id: doc.id.clone(),
            title: doc.title.clone(),
            host: doc.host.clone(),
            url: doc.url.clone(),
            format: doc.format,
            saved: doc.saved.clone(),
            updated: doc.saved.clone(),
            collection: doc.collection.clone(),
            tags: doc.tags.clone(),
            unread: doc.unread,
            fav: doc.fav,
            path: String::new(),
            file_stem: None,
            excerpt: doc.excerpt.clone(),
            cover_url: None,
            cover_path: None,
            thumb_path: None,
            size: "1 KB".into(),
            body: doc.body.clone(),
            pages: None,
            duration: None,
            dimensions: None,
            link_only: if doc.link_only { Some(true) } else { None },
            trashed_at: None,
            trashed_by: None,
        }
    }

    fn doc_to_markers(doc: &ConformanceDoc) -> Vec<Marker> {
        doc.quotes
            .iter()
            .enumerate()
            .map(|(idx, q)| Marker {
                id: format!("{}-m{idx}", doc.id),
                item_id: doc.id.clone(),
                child_id: None,
                order: ((idx + 1) * 10) as f64,
                color: MarkerColor::Yellow,
                quote: q.clone(),
                note: doc.quote_notes.get(idx).cloned(),
                anchor: String::new(),
                created: doc.saved.clone(),
                manual: None,
            })
            .collect()
    }

    #[test]
    fn passes_full_shared_conformance_fixture_operators_reasons_and_sorts() {
        let raw = include_str!("../../../../tests/fixtures/search-conformance.json");
        let fixture: ConformanceFixture =
            serde_json::from_str(raw).expect("parse search-conformance.json");

        for tc in &fixture.free_text_cases {
            let parsed = parse_search_query(&tc.term);
            let mut matched_ids = Vec::new();
            let mut first_reason = String::new();
            for doc in &fixture.documents {
                let outcome = match_clip_item(
                    &doc_to_item(doc),
                    &parsed,
                    &doc_to_markers(doc),
                    &doc.note,
                    &fixture.reference_date,
                );
                if outcome.ok {
                    if first_reason.is_empty() {
                        first_reason = outcome.reason;
                    }
                    matched_ids.push(doc.id.clone());
                }
            }
            assert_eq!(matched_ids, tc.expected_ids, "freeTextCase: {}", tc.name);
            assert_eq!(
                first_reason, tc.expected_top_reason,
                "topReason: {}",
                tc.name
            );
        }

        for tc in &fixture.operator_cases {
            let parsed = parse_search_query(&tc.query);
            let matched_ids: Vec<String> = fixture
                .documents
                .iter()
                .filter(|doc| {
                    match_clip_item(
                        &doc_to_item(doc),
                        &parsed,
                        &doc_to_markers(doc),
                        &doc.note,
                        &fixture.reference_date,
                    )
                    .ok
                })
                .map(|doc| doc.id.clone())
                .collect();
            assert_eq!(matched_ids, tc.expected_ids, "operatorCase: {}", tc.name);
            if let Some(expected_unknown) = &tc.expected_unknown {
                assert_eq!(&parsed.unknown, expected_unknown, "unknown: {}", tc.name);
            }
        }

        for sc in &fixture.sort_cases {
            let mut entries: Vec<ListEntry> = fixture
                .documents
                .iter()
                .map(|doc| ListEntry {
                    item: doc_to_item(doc),
                    quote_count: doc.quotes.len() as u64,
                    has_note: !doc.note.is_empty(),
                    match_reason: String::new(),
                    match_snippet: String::new(),
                })
                .collect();
            sort_list_entries(&mut entries, sc.sort);
            let actual: Vec<String> = entries.into_iter().map(|e| e.item.id).collect();
            assert_eq!(actual, sc.expected_ids, "sortCase: {}", sc.name);
        }
    }

    #[test]
    fn orders_natural_numbers_like_ja_locale() {
        assert_eq!(
            compare_natural("第2回 テスト", "第10回 テスト"),
            Ordering::Less
        );
        assert_eq!(compare_natural("alpha 10", "alpha 2"), Ordering::Greater);
        assert_eq!(compare_natural("Alpha 2", "alpha 10"), Ordering::Less);
        assert_eq!(compare_natural("第２回", "第10回"), Ordering::Less);
        assert_eq!(compare_natural("a01", "a1"), Ordering::Greater);
        assert_eq!(compare_natural("a01", "a1b"), Ordering::Less);
        assert_eq!(compare_natural("", "a"), Ordering::Less);
        assert_eq!(compare_natural("Alpha", "alpha"), Ordering::Equal);
        // Overflowing u128 runs stay deterministic and never panic.
        let huge = "9".repeat(50);
        assert_eq!(
            compare_natural(&format!("x{huge}a"), &format!("x{huge}b")),
            Ordering::Less
        );
    }

    #[test]
    fn compares_digit_runs_beyond_u128_exactly() {
        // Same-length 50-digit runs differing only in the final digit.
        let base = format!("1{}", "0".repeat(48));
        assert_eq!(
            compare_natural(&format!("x{base}1"), &format!("x{base}2")),
            Ordering::Less
        );
        assert_eq!(
            compare_natural(&format!("x{base}2"), &format!("x{base}1")),
            Ordering::Greater
        );
        // 50 significant digits vs 51: magnitude is decided by digit count, not parse overflow.
        assert_eq!(
            compare_natural(
                &format!("x{}", "9".repeat(50)),
                &format!("x0{}", "1".repeat(50))
            ),
            Ordering::Greater
        );
        assert_eq!(
            compare_natural(
                &format!("x0{}", "1".repeat(50)),
                &format!("x{}", "9".repeat(50))
            ),
            Ordering::Less
        );
        // Leading zeros inside overflowing runs: value comparison must use significant digits.
        assert_eq!(
            compare_natural(
                &format!("x{}{}", "0".repeat(5), "1".repeat(45)),
                &format!("x{}", "2".repeat(45))
            ),
            Ordering::Less
        );
        // Numerically equal with different zero padding falls through to the length tiebreak.
        assert_eq!(
            compare_natural(
                &format!("x{}{}", "0".repeat(10), "1".repeat(40)),
                &format!("x{}", "1".repeat(40))
            ),
            Ordering::Greater
        );
        // Full-width digits (NFKC path) beyond u128 as well.
        let fw = |s: &str| -> String {
            s.chars()
                .map(|c| char::from_u32(u32::from(c) + 0xFEE0).unwrap_or(c))
                .collect()
        };
        let fw_base = fw(&base);
        assert_eq!(
            compare_natural(&format!("第{fw_base}１"), &format!("第{fw_base}２")),
            Ordering::Less
        );
    }
}
