//! Slice 2C (`TD-07`): Paged search parity, non-N+1 SQL budget, and zero off-page disk I/O
//! integration tests (docs/design-docs/06-search-contract.md §6).
//!
//! Kept as a single `#[test]` binary on purpose: `sql_statement_count()` uses a process-global
//! SQLite trace hook, so running all assertions sequentially in one test eliminates cross-test
//! counter noise while building the 30,000-item isolated workspace only once.
//!
//! Strictly uses `tempfile::tempdir()` and never touches `~/Webclip` (REQ-NFR-03).

use std::collections::HashSet;
use std::fs;
use std::time::Instant;

use rusqlite::params;
use serde::Deserialize;
use tempfile::tempdir;
use webclip_core::catalog::write_catalog_jsonl_atomic;
use webclip_core::model::{
    CatalogBundleChild, CatalogRecord, ClipFormat, IndexDocument, ListEntry, ListPage, ListQuery,
    Marker, MarkerColor, QueryCompleteness, SortOption,
};
use webclip_core::state::{
    reset_sql_statement_count, set_sql_statement_counting_enabled, sql_statement_count,
};
use webclip_core::workspace::LibraryWorkspace;

const TOTAL_30K: usize = 30_000;
const PDF_30K: usize = 4_500;
const BODY_DISK_HITS: usize = 120;
const NOTE_DISK_HITS: usize = 80;
const SQL_PAGE_BUDGET: u64 = 25;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConformanceFixture {
    reference_date: String,
    documents: Vec<ConformanceDoc>,
    free_text_cases: Vec<FreeTextCase>,
    operator_cases: Vec<OperatorCase>,
    sort_cases: Vec<SortCase>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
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
    link_only: bool,
    saved: String,
    excerpt: String,
    body: String,
    quotes: Vec<String>,
    quote_notes: Vec<String>,
    note: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FreeTextCase {
    name: String,
    term: String,
    expected_ids: Vec<String>,
    expected_top_reason: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OperatorCase {
    name: String,
    query: String,
    expected_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SortCase {
    name: String,
    sort: SortOption,
    expected_ids: Vec<String>,
}

fn collect_all_pages(
    ws: &LibraryWorkspace,
    base_query: &ListQuery,
    page_size: usize,
    today: &str,
) -> (u64, Vec<ListEntry>) {
    let mut offset = 0usize;
    let mut all = Vec::new();
    let mut seen_ids = HashSet::new();
    let mut expected_total: Option<u64> = None;

    loop {
        let mut q = base_query.clone();
        q.limit = Some(page_size);
        q.offset = Some(offset);
        let page: ListPage = ws.query_items_page(&q, today).expect("query_items_page");
        assert_eq!(page.completeness, QueryCompleteness::Final);
        assert!(page.provisional_reason.is_none());
        assert_eq!(page.offset, offset);
        assert_eq!(page.limit, page_size);
        if let Some(prev_total) = expected_total {
            assert_eq!(
                page.total_count, prev_total,
                "total_count drifted across pages"
            );
        } else {
            expected_total = Some(page.total_count);
        }
        assert_eq!(
            page.has_more,
            (offset + page.items.len()) < page.total_count as usize,
            "has_more mismatch at offset={offset}"
        );
        for entry in &page.items {
            assert!(
                seen_ids.insert(entry.item.id.clone()),
                "duplicate item id {} across pages",
                entry.item.id
            );
            assert!(
                entry.item.body.is_empty(),
                "list page entry must not carry full document body"
            );
        }
        let fetched = page.items.len();
        all.extend(page.items);
        if !page.has_more || fetched == 0 {
            break;
        }
        offset += fetched;
    }

    let total = expected_total.unwrap_or(0);
    assert_eq!(all.len(), total as usize, "concatenated len != total_count");

    // Beyond-end offset must return an empty page with has_more == false and exact total_count.
    let mut past_end = base_query.clone();
    past_end.limit = Some(page_size);
    past_end.offset = Some(total as usize + 10);
    let empty_tail = ws
        .query_items_page(&past_end, today)
        .expect("past-end page");
    assert_eq!(empty_tail.total_count, total);
    assert!(empty_tail.items.is_empty());
    assert!(!empty_tail.has_more);

    (total, all)
}

fn build_30k_workspace(root: &std::path::Path) -> LibraryWorkspace {
    let html_end = (TOTAL_30K * 60) / 100; // 18,000
    let pdf_end = html_end + PDF_30K; // 22,500
    let img_end = pdf_end + (TOTAL_30K * 10) / 100; // 25,500
    let vid_end = img_end + (TOTAL_30K * 5) / 100; // 27,000
    let epub_end = vid_end + (TOTAL_30K * 5) / 100; // 28,500

    let topics = [
        "SQLite FTS5 trigram で日本語全文検索を組む",
        "Tauri 2 のカスタムプロトコルと CSP 隔離設計",
        "Designing Calm Local-First Interfaces",
        "和文組版の行間・字送り・約物の基準",
        "Raindrop REST v1 12色ハイライト双方向同期",
        "仮想スクロール 60fps 描画の測定と最適化",
        "コンパニオン Markdown の往復シリアライズ",
        "Rust 所有権と非同期ワーカー設計",
    ];

    let mut catalog = Vec::with_capacity(TOTAL_30K);
    let mut index_docs = Vec::with_capacity(TOTAL_30K);

    for i in 0..TOTAL_30K {
        let format = if i < html_end {
            ClipFormat::Html
        } else if i < pdf_end {
            ClipFormat::Pdf
        } else if i < img_end {
            ClipFormat::Image
        } else if i < vid_end {
            ClipFormat::Video
        } else if i < epub_end {
            ClipFormat::Epub
        } else {
            ClipFormat::Bundle
        };

        let day = 1 + (i % 28);
        let month = 1 + ((i / 28) % 12);
        let saved_date = format!("2026-{month:02}-{day:02}");
        let saved_iso = format!("{saved_date}T10:00:00Z");
        let id = format!("wc-2026{month:02}{day:02}-{i:05}");
        let rare = if i % 1000 == 0 {
            "量子耐性暗号 "
        } else {
            ""
        };
        let title = format!("{} #{i:05}", topics[i % topics.len()]);
        let link_only = matches!(format, ClipFormat::Video);
        let path = if link_only {
            String::new()
        } else {
            format!("clips/2026/{month:02}/{day:02}/{id}-clip/")
        };
        let file_stem = format!("clip-{i:05}");
        let excerpt = format!("{rare}{} の要約抜粋（項目 {i:05}）。", title);
        let children = if matches!(format, ClipFormat::Bundle) {
            (1..=3)
                .map(|p| CatalogBundleChild {
                    id: format!("{id}-p{p}"),
                    title: format!("子ページ {p}: {}", topics[(i + p) % topics.len()]),
                    url: format!("https://bundle.example.dev/{i}/page/{p}"),
                    host: "bundle.example.dev".into(),
                    file_rel_path: format!("pages/p{p}.md"),
                    saved_at: saved_iso.clone(),
                    updated_at: saved_iso.clone(),
                    size_bytes: 4096,
                    excerpt: format!("バンドル子ページ {p} の抜粋"),
                    headings: vec![format!("見出し {p}.1")],
                })
                .collect()
        } else {
            Vec::new()
        };

        let has_body_disk_token = i < BODY_DISK_HITS;
        let has_note_disk_token = (200..(200 + NOTE_DISK_HITS)).contains(&i);
        let body_text = if has_body_disk_token {
            format!("本文専用検証トークン bodyonlyslice2c を含む記事 #{i:05}。")
        } else {
            format!("{rare}日本語本文サンプル #{i:05}。SQLite WAL と FTS5 trigram で高速検索。")
        };
        let note_text = if has_note_disk_token {
            format!("メモ専用検証トークン noteonlyslice2c の記録 #{i:05}。")
        } else if i % 20 < 3 {
            format!("実装メモ #{i:05}: ローカル正本と Two-Tier 検索の検証")
        } else {
            String::new()
        };

        // Materialize real physical article.md / _note.md files for disk-read budget assertions.
        if has_body_disk_token || has_note_disk_token {
            let abs_dir = root.join(&path);
            fs::create_dir_all(&abs_dir).expect("mkdir physical clip dir");
            if has_body_disk_token {
                fs::write(abs_dir.join("article.md"), &body_text).expect("write article.md");
            }
            if has_note_disk_token {
                fs::write(
                    abs_dir.join(format!("{file_stem}_note.md")),
                    format!("# {file_stem}_note\n\n{note_text}\n"),
                )
                .expect("write companion _note.md");
            }
        }

        let url = format!("https://site-{}.example.dev/item/{i}", i % 200);
        let host = format!("site-{}.example.dev", i % 200);
        catalog.push(CatalogRecord {
            schema: 1,
            id: id.clone(),
            title: title.clone(),
            url: url.clone(),
            host: host.clone(),
            format,
            path,
            file_stem,
            saved_at: saved_iso.clone(),
            updated_at: saved_iso,
            size_bytes: 8192 + ((i as u64) % 64) * 1024,
            excerpt: excerpt.clone(),
            cover_url: Some(format!("https://cdn.example.dev/covers/{}.webp", i % 500)),
            cover_path: None,
            link_only,
            pages: if matches!(format, ClipFormat::Pdf) {
                Some(8 + ((i as u32) % 112))
            } else {
                None
            },
            duration_sec: if matches!(format, ClipFormat::Video) {
                Some(300 + ((i as u32) % 3600))
            } else {
                None
            },
            dimensions: if matches!(format, ClipFormat::Image) {
                Some("1920x1080".into())
            } else {
                None
            },
            children,
        });

        let has_marker = i < (TOTAL_30K / 2);
        let tag_a = format!("tag-{:03}", i % 120);
        let tag_b = format!("tag-{:03}", (i * 7 + 13) % 120);
        index_docs.push(IndexDocument {
            item_id: id,
            title,
            url: format!("{host} {url}"),
            quotes: if has_marker {
                format!("{rare}重要な引用抜粋: 索引と同期の整合性 #{i:05} 引用内メモ")
            } else {
                String::new()
            },
            note: note_text,
            body: body_text,
            tags: format!("{tag_a} {tag_b}"),
            excerpt,
            content_hash: format!("h-{i:05}"),
        });
    }

    write_catalog_jsonl_atomic(&root.join("catalog.jsonl"), &catalog).expect("write catalog.jsonl");
    // Pre-populate index.db before opening the workspace so `LibraryWorkspace::open` does not
    // run a redundant 30k initial `rebuild_index` only to be overwritten immediately after.
    {
        let mut pre_index = webclip_core::index::SearchIndex::open_file(&root.join("index.db"))
            .expect("open pre-seeded index.db");
        pre_index
            .bulk_upsert(&index_docs)
            .expect("pre-seed 30k index");
    }
    let mut ws = LibraryWorkspace::open(root).expect("open 30k workspace");

    for c in 0..8 {
        let parent_id = format!("col-top-{c:02}");
        ws.state_mut()
            .upsert_collection(
                &parent_id,
                &format!("分野{c:02}"),
                None,
                None,
                (c + 1) as i64 * 10,
            )
            .expect("parent col");
        for sub in 0..2 {
            let child_id = format!("col-sub-{c:02}-{sub}");
            ws.state_mut()
                .upsert_collection(
                    &child_id,
                    &format!("詳細{c:02}-{sub}"),
                    Some(&parent_id),
                    None,
                    (sub + 1) as i64 * 10,
                )
                .expect("child col");
        }
    }

    {
        let conn = ws.state().connection();
        conn.execute_batch("BEGIN IMMEDIATE;").expect("begin tx");
        {
            let mut upd_item = conn
                .prepare("UPDATE items SET collection_id = ?2, unread = ?3, fav = ?4, has_note = ?5, quote_count = ?6 WHERE id = ?1")
                .expect("prep upd_item");
            let mut ins_tag = conn
                .prepare("INSERT OR IGNORE INTO tags (name) VALUES (?1)")
                .expect("prep tag");
            let mut ins_rel = conn
                .prepare("INSERT OR IGNORE INTO item_tags (item_id, tag_name) VALUES (?1, ?2)")
                .expect("prep item_tag");
            let mut ins_mk = conn
                .prepare(
                    "INSERT INTO markers (id, item_id, sort_order, color, quote, note, anchor_kind, anchor_json, anchor_label, manual, anchor_linked, created_at, updated_at)
                     VALUES (?1, ?2, 10.0, ?3, ?4, ?5, 'text_quote', '{}', '§1', 0, 1, '2026-10-01', '2026-10-01')",
                )
                .expect("prep marker");

            for t in 0..120 {
                ins_tag
                    .execute(params![format!("tag-{t:03}")])
                    .expect("seed tag");
            }

            for (i, rec) in catalog.iter().enumerate() {
                let col_id = if i % 25 == 0 {
                    "unsorted".to_string()
                } else if i % 3 == 0 {
                    format!("col-top-{:02}", i % 8)
                } else {
                    format!("col-sub-{:02}-{}", i % 8, i % 2)
                };
                let has_marker = i < (TOTAL_30K / 2);
                let has_note = (200..(200 + NOTE_DISK_HITS)).contains(&i) || (i % 20 < 3);
                upd_item
                    .execute(params![
                        rec.id,
                        col_id,
                        i32::from(i % 2 == 0),
                        i32::from(i % 5 == 0),
                        i32::from(has_note),
                        i32::from(has_marker),
                    ])
                    .expect("upd item");

                let tag_a = format!("tag-{:03}", i % 120);
                let tag_b = format!("tag-{:03}", (i * 7 + 13) % 120);
                ins_rel.execute(params![rec.id, tag_a]).expect("rel a");
                ins_rel.execute(params![rec.id, tag_b]).expect("rel b");

                if has_marker {
                    let color = MarkerColor::ALL[i % MarkerColor::ALL.len()];
                    ins_mk
                        .execute(params![
                            format!("mk-{i:05}"),
                            rec.id,
                            color.as_str(),
                            format!("重要な引用抜粋: 索引と同期の整合性 #{i:05}"),
                            format!("引用内メモ ({})", color.as_str()),
                        ])
                        .expect("ins marker");
                }
            }
        }
        conn.execute_batch("COMMIT;").expect("commit tx");
    }

    ws
}

fn verify_30k_paged_cost_and_parity(ws: &LibraryWorkspace) {
    let today = "2026-12-15";

    // 1. Broad 30,000-hit free-text search (`example.dev`): constant SQL, 0 disk I/O
    set_sql_statement_counting_enabled(true);
    reset_sql_statement_count();
    ws.reset_note_file_read_count();
    ws.reset_body_file_read_count();
    let t_broad = Instant::now();
    let broad = ws
        .query_items_page(
            &ListQuery {
                nav: "all".into(),
                search: "example.dev".into(),
                sort: SortOption::SavedDesc,
                limit: Some(50),
                offset: Some(0),
                ..Default::default()
            },
            today,
        )
        .expect("broad 30k search");
    let broad_ms = t_broad.elapsed().as_secs_f64() * 1000.0;
    let broad_sql = sql_statement_count();
    let broad_note_reads = ws.note_file_read_count();
    let broad_body_reads = ws.body_file_read_count();
    assert_eq!(broad.total_count, TOTAL_30K as u64);
    assert_eq!(broad.items.len(), 50);
    assert!(broad.has_more);
    assert_eq!(broad.completeness, QueryCompleteness::Final);
    assert!(broad.provisional_reason.is_none());
    assert_eq!(broad_note_reads, 0, "broad URL search must not read notes");
    assert_eq!(broad_body_reads, 0, "broad URL search must not read bodies");
    assert!(
        broad_sql <= SQL_PAGE_BUDGET,
        "broad 30k search ran {broad_sql} SQL statements (budget {SQL_PAGE_BUDGET})"
    );
    for entry in &broad.items {
        assert!(entry.item.body.is_empty());
        assert_eq!(entry.match_reason, "URL");
    }

    // 2. Broad 4,500-hit operator + free-text search (`type:pdf example.dev`)
    reset_sql_statement_count();
    ws.reset_note_file_read_count();
    ws.reset_body_file_read_count();
    let t_pdf = Instant::now();
    let pdf_page = ws
        .query_items_page(
            &ListQuery {
                nav: "all".into(),
                search: "type:pdf example.dev".into(),
                sort: SortOption::SavedDesc,
                limit: Some(50),
                offset: Some(0),
                ..Default::default()
            },
            today,
        )
        .expect("pdf 4.5k search");
    let pdf_ms = t_pdf.elapsed().as_secs_f64() * 1000.0;
    let pdf_sql = sql_statement_count();
    assert_eq!(pdf_page.total_count, PDF_30K as u64);
    assert_eq!(pdf_page.items.len(), 50);
    assert!(pdf_page.has_more);
    assert_eq!(ws.note_file_read_count(), 0);
    assert_eq!(ws.body_file_read_count(), 0);
    assert!(
        pdf_sql <= SQL_PAGE_BUDGET,
        "type:pdf example.dev ran {pdf_sql} SQL statements (budget {SQL_PAGE_BUDGET})"
    );
    assert!(
        pdf_page
            .items
            .iter()
            .all(|e| e.item.format == ClipFormat::Pdf)
    );

    // 3. Initial unfiltered list page 0 + direct jump to offset 15,000
    reset_sql_statement_count();
    ws.reset_note_file_read_count();
    ws.reset_body_file_read_count();
    let t_list0 = Instant::now();
    let list_page0 = ws
        .query_items_page(
            &ListQuery {
                nav: "all".into(),
                search: String::new(),
                sort: SortOption::SavedDesc,
                limit: Some(50),
                offset: Some(0),
                ..Default::default()
            },
            today,
        )
        .expect("list page 0");
    let list0_ms = t_list0.elapsed().as_secs_f64() * 1000.0;
    let list0_sql = sql_statement_count();
    assert_eq!(list_page0.total_count, TOTAL_30K as u64);
    assert_eq!(list_page0.items.len(), 50);
    assert!(list_page0.has_more);
    assert!(
        list0_sql <= SQL_PAGE_BUDGET,
        "initial list page 0 ran {list0_sql} SQL statements"
    );

    reset_sql_statement_count();
    let list_mid = ws
        .query_items_page(
            &ListQuery {
                nav: "all".into(),
                search: String::new(),
                sort: SortOption::SavedDesc,
                limit: Some(50),
                offset: Some(15_000),
                ..Default::default()
            },
            today,
        )
        .expect("list page mid");
    let list_mid_sql = sql_statement_count();
    assert_eq!(list_mid.total_count, TOTAL_30K as u64);
    assert_eq!(list_mid.items.len(), 50);
    assert!(list_mid.has_more);
    assert!(list_mid_sql <= SQL_PAGE_BUDGET);
    let page0_ids: HashSet<&str> = list_page0
        .items
        .iter()
        .map(|e| e.item.id.as_str())
        .collect();
    assert!(
        list_mid
            .items
            .iter()
            .all(|e| !page0_ids.contains(e.item.id.as_str()))
    );

    // 4. Body-only search with 120 disk files: strictly <= 50 article.md reads (0 off-page reads!)
    reset_sql_statement_count();
    ws.reset_note_file_read_count();
    ws.reset_body_file_read_count();
    let body_page = ws
        .query_items_page(
            &ListQuery {
                nav: "all".into(),
                search: "bodyonlyslice2c".into(),
                sort: SortOption::SavedDesc,
                limit: Some(50),
                offset: Some(0),
                ..Default::default()
            },
            today,
        )
        .expect("body-only paged search");
    let body_sql = sql_statement_count();
    let body_reads = ws.body_file_read_count();
    assert_eq!(body_page.total_count, BODY_DISK_HITS as u64);
    assert_eq!(body_page.items.len(), 50);
    assert!(body_page.has_more);
    assert!(
        body_reads > 0 && body_reads <= 50,
        "expected 1..=50 body reads for page of 50 (out of 120 hits), got {body_reads}"
    );
    assert!(
        body_sql <= SQL_PAGE_BUDGET,
        "body-only search ran {body_sql} SQL statements"
    );
    for entry in &body_page.items {
        assert_eq!(entry.match_reason, "本文");
        assert!(entry.match_snippet.contains("bodyonlyslice2c"));
    }

    // 5. Note-only search with 80 disk files: strictly <= 50 _note.md reads and 0 article.md reads
    reset_sql_statement_count();
    ws.reset_note_file_read_count();
    ws.reset_body_file_read_count();
    let note_page = ws
        .query_items_page(
            &ListQuery {
                nav: "all".into(),
                search: "noteonlyslice2c".into(),
                sort: SortOption::SavedDesc,
                limit: Some(50),
                offset: Some(0),
                ..Default::default()
            },
            today,
        )
        .expect("note-only paged search");
    let note_sql = sql_statement_count();
    let note_reads = ws.note_file_read_count();
    let note_body_reads = ws.body_file_read_count();
    assert_eq!(note_page.total_count, NOTE_DISK_HITS as u64);
    assert_eq!(note_page.items.len(), 50);
    assert!(note_page.has_more);
    assert!(
        note_reads > 0 && note_reads <= 50,
        "expected 1..=50 note reads for page of 50 (out of 80 hits), got {note_reads}"
    );
    assert_eq!(
        note_body_reads, 0,
        "lazy snippet evaluation must stop at Note and not read article.md"
    );
    assert!(
        note_sql <= SQL_PAGE_BUDGET,
        "note-only search ran {note_sql} SQL statements"
    );
    for entry in &note_page.items {
        assert_eq!(entry.match_reason, "メモ");
        assert!(entry.match_snippet.contains("noteonlyslice2c"));
    }

    set_sql_statement_counting_enabled(false);

    // 6. Full page-concatenation parity across all 4 sorts, operators, and toolbar filters
    let parity_queries: Vec<(&str, ListQuery)> = vec![
        (
            "saved-desc bodyonlyslice2c",
            ListQuery {
                nav: "all".into(),
                search: "bodyonlyslice2c".into(),
                sort: SortOption::SavedDesc,
                ..Default::default()
            },
        ),
        (
            "saved-asc bodyonlyslice2c",
            ListQuery {
                nav: "all".into(),
                search: "bodyonlyslice2c".into(),
                sort: SortOption::SavedAsc,
                ..Default::default()
            },
        ),
        (
            "title-asc bodyonlyslice2c",
            ListQuery {
                nav: "all".into(),
                search: "bodyonlyslice2c".into(),
                sort: SortOption::TitleAsc,
                ..Default::default()
            },
        ),
        (
            "title-desc bodyonlyslice2c",
            ListQuery {
                nav: "all".into(),
                search: "bodyonlyslice2c".into(),
                sort: SortOption::TitleDesc,
                ..Default::default()
            },
        ),
        (
            "compound operators + 2-char term + toolbar tags/colors",
            ListQuery {
                nav: "all".into(),
                search: "type:html type:pdf tag:tag-000 is:fav 索引".into(),
                sort: SortOption::SavedDesc,
                tags: Some(vec!["tag-013".into(), "tag-020".into()]),
                colors: Some(vec![MarkerColor::Yellow, MarkerColor::Blue]),
                ..Default::default()
            },
        ),
        (
            "rare 30-hit trigram with title-asc",
            ListQuery {
                nav: "all".into(),
                search: "量子耐性暗号".into(),
                sort: SortOption::TitleAsc,
                ..Default::default()
            },
        ),
    ];

    for (label, base_query) in &parity_queries {
        let mut unpaged_q = base_query.clone();
        unpaged_q.limit = Some(TOTAL_30K);
        unpaged_q.offset = Some(0);
        let unpaged = ws
            .query_items(&unpaged_q, today)
            .expect("unpaged query_items");
        assert!(
            !unpaged.is_empty(),
            "parity case `{label}` must be non-empty"
        );

        let (total, paged) = collect_all_pages(ws, base_query, 37, today);
        assert_eq!(
            total as usize,
            unpaged.len(),
            "total mismatch for `{label}`"
        );
        let unpaged_ids: Vec<&str> = unpaged.iter().map(|e| e.item.id.as_str()).collect();
        let paged_ids: Vec<&str> = paged.iter().map(|e| e.item.id.as_str()).collect();
        assert_eq!(paged_ids, unpaged_ids, "ID order mismatch for `{label}`");
        let unpaged_reasons: Vec<&str> = unpaged.iter().map(|e| e.match_reason.as_str()).collect();
        let paged_reasons: Vec<&str> = paged.iter().map(|e| e.match_reason.as_str()).collect();
        assert_eq!(
            paged_reasons, unpaged_reasons,
            "match_reason mismatch for `{label}`"
        );
    }

    // 7. Partial-sort (`select_nth_unstable_by`) parity on 4,500-item TitleAsc & TitleDesc slices
    for sort in [SortOption::TitleAsc, SortOption::TitleDesc] {
        let base = ListQuery {
            nav: "all".into(),
            search: "type:pdf example.dev".into(),
            sort,
            ..Default::default()
        };
        let mut full_q = base.clone();
        full_q.limit = Some(10_000);
        full_q.offset = Some(0);
        let full = ws
            .query_items(&full_q, today)
            .expect("full 4.5k title sort");
        assert_eq!(full.len(), PDF_30K);

        for offset in [0usize, 100, 4_460] {
            let mut slice_q = base.clone();
            slice_q.limit = Some(50);
            slice_q.offset = Some(offset);
            let page = ws
                .query_items_page(&slice_q, today)
                .expect("title partial page");
            assert_eq!(page.total_count, PDF_30K as u64);
            let expected_end = (offset + 50).min(PDF_30K);
            let expected_ids: Vec<&str> = full[offset..expected_end]
                .iter()
                .map(|e| e.item.id.as_str())
                .collect();
            let actual_ids: Vec<&str> = page.items.iter().map(|e| e.item.id.as_str()).collect();
            assert_eq!(
                actual_ids, expected_ids,
                "partial-sort mismatch for {sort:?} at offset {offset}"
            );
        }
    }

    eprintln!(
        "[Slice 2C 30k parity] list0={list0_ms:.2}ms (sql={list0_sql}) | broad30k={broad_ms:.2}ms (sql={broad_sql}, note_io={broad_note_reads}, body_io={broad_body_reads}) | pdf4.5k={pdf_ms:.2}ms (sql={pdf_sql}) | body120_io={body_reads}/50 | note80_io={note_reads}/50"
    );
}

fn verify_same_day_tiebreak_and_trash_pagination() {
    let tmp = tempdir().expect("tempdir");
    // Same saved date `2026-11-05` with inverted timestamps: earlier timestamp has HIGHER id.
    // Contract (`06-search-contract.md` §4): date-prefix ties break by `id DESC` in both
    // `saved-desc` and `saved-asc`, across unfiltered SQL fast path and free-text search path.
    let records = vec![
        CatalogRecord {
            schema: 1,
            id: "wc-20261105-9000".into(),
            title: "SameDay HighID Alpha".into(),
            url: "https://tie.example.dev/high".into(),
            host: "tie.example.dev".into(),
            format: ClipFormat::Html,
            path: "clips/high/".into(),
            file_stem: "high".into(),
            saved_at: "2026-11-05T08:00:00Z".into(),
            updated_at: "2026-11-05T08:00:00Z".into(),
            size_bytes: 512,
            excerpt: "same-day sharedtoken".into(),
            cover_url: None,
            cover_path: None,
            link_only: false,
            pages: None,
            duration_sec: None,
            dimensions: None,
            children: Vec::new(),
        },
        CatalogRecord {
            schema: 1,
            id: "wc-20261105-1000".into(),
            title: "SameDay LowID Beta".into(),
            url: "https://tie.example.dev/low".into(),
            host: "tie.example.dev".into(),
            format: ClipFormat::Html,
            path: "clips/low/".into(),
            file_stem: "low".into(),
            saved_at: "2026-11-05T23:59:59Z".into(),
            updated_at: "2026-11-05T23:59:59Z".into(),
            size_bytes: 512,
            excerpt: "same-day sharedtoken".into(),
            cover_url: None,
            cover_path: None,
            link_only: false,
            pages: None,
            duration_sec: None,
            dimensions: None,
            children: Vec::new(),
        },
        CatalogRecord {
            schema: 1,
            id: "wc-20261104-5000".into(),
            title: "Trashed Item Gamma".into(),
            url: "https://tie.example.dev/trashed".into(),
            host: "tie.example.dev".into(),
            format: ClipFormat::Pdf,
            path: "clips/trashed/".into(),
            file_stem: "trashed".into(),
            saved_at: "2026-11-04T12:00:00Z".into(),
            updated_at: "2026-11-04T12:00:00Z".into(),
            size_bytes: 512,
            excerpt: "trashed sharedtoken".into(),
            cover_url: None,
            cover_path: None,
            link_only: false,
            pages: Some(3),
            duration_sec: None,
            dimensions: None,
            children: Vec::new(),
        },
    ];
    write_catalog_jsonl_atomic(&tmp.path().join("catalog.jsonl"), &records).expect("write catalog");
    let mut ws = LibraryWorkspace::open(tmp.path()).expect("open tiebreak ws");
    ws.trash_items(
        &["wc-20261104-5000".into()],
        "2026-11-06T00:00:00Z",
        "viewer",
    )
    .expect("trash gamma");

    let expected_active = vec!["wc-20261105-9000", "wc-20261105-1000"];
    for sort in [SortOption::SavedDesc, SortOption::SavedAsc] {
        for search in ["", "sharedtoken"] {
            let (total, entries) = collect_all_pages(
                &ws,
                &ListQuery {
                    nav: "all".into(),
                    search: search.into(),
                    sort,
                    ..Default::default()
                },
                1,
                "2026-11-10",
            );
            assert_eq!(total, 2);
            let ids: Vec<&str> = entries.iter().map(|e| e.item.id.as_str()).collect();
            assert_eq!(
                ids, expected_active,
                "same-day tie-break mismatch for sort={sort:?} search={search:?}"
            );
        }
    }

    // Trash nav pagination + search inside trash
    let (trash_total, trash_entries) = collect_all_pages(
        &ws,
        &ListQuery {
            nav: "trash".into(),
            search: "sharedtoken".into(),
            sort: SortOption::SavedDesc,
            ..Default::default()
        },
        1,
        "2026-11-10",
    );
    assert_eq!(trash_total, 1);
    assert_eq!(trash_entries[0].item.id, "wc-20261104-5000");
}

fn verify_shared_search_conformance_paged_parity() {
    let raw = include_str!("../../../../tests/fixtures/search-conformance.json");
    let fixture: ConformanceFixture =
        serde_json::from_str(raw).expect("parse search-conformance.json");
    let tmp = tempdir().expect("tempdir");

    let mut catalog_records = Vec::new();
    for doc in &fixture.documents {
        let rel_dir = if doc.link_only {
            String::new()
        } else {
            format!("clips/{}/", doc.id)
        };
        if !rel_dir.is_empty() {
            let abs_dir = tmp.path().join(&rel_dir);
            fs::create_dir_all(&abs_dir).expect("mkdir clip");
            fs::write(abs_dir.join("article.md"), &doc.body).expect("write body");
            if !doc.note.is_empty() {
                fs::write(
                    abs_dir.join(format!("{}_note.md", doc.id)),
                    format!("# {}_note\n\n{}\n", doc.title, doc.note),
                )
                .expect("write note");
            }
        }
        catalog_records.push(CatalogRecord {
            schema: 1,
            id: doc.id.clone(),
            title: doc.title.clone(),
            url: doc.url.clone(),
            host: doc.host.clone(),
            format: doc.format,
            path: rel_dir,
            file_stem: doc.id.clone(),
            saved_at: format!("{}T00:00:00Z", doc.saved),
            updated_at: format!("{}T00:00:00Z", doc.saved),
            size_bytes: 2048,
            excerpt: doc.excerpt.clone(),
            cover_url: None,
            cover_path: None,
            link_only: doc.link_only,
            pages: None,
            duration_sec: None,
            dimensions: None,
            children: Vec::new(),
        });
    }
    write_catalog_jsonl_atomic(&tmp.path().join("catalog.jsonl"), &catalog_records)
        .expect("write conformance catalog");

    let mut ws = LibraryWorkspace::open(tmp.path()).expect("open conformance ws");
    ws.state_mut()
        .upsert_collection("dev", "開発", None, None, 10)
        .expect("col dev");
    ws.state_mut()
        .upsert_collection("dev-rust", "Rust", Some("dev"), None, 20)
        .expect("col rust");
    ws.state_mut()
        .upsert_collection("design", "デザイン", None, None, 30)
        .expect("col design");

    let mut index_docs = Vec::new();
    for doc in &fixture.documents {
        let col_id = match doc.collection.as_str() {
            "開発" => "dev",
            "Rust" => "dev-rust",
            "デザイン" => "design",
            _ => "unsorted",
        };
        ws.state_mut()
            .set_item_collection(&doc.id, col_id)
            .expect("set col");
        ws.state_mut()
            .set_item_flags(&doc.id, doc.unread, doc.fav, !doc.note.is_empty())
            .expect("set flags");
        ws.state_mut()
            .set_item_tags(&doc.id, &doc.tags)
            .expect("set tags");
        for (idx, q) in doc.quotes.iter().enumerate() {
            ws.state_mut()
                .upsert_marker(&Marker {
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
                .expect("upsert marker");
        }
        let mut quote_parts = doc.quotes.clone();
        quote_parts.extend(doc.quote_notes.iter().cloned());
        index_docs.push(IndexDocument {
            item_id: doc.id.clone(),
            title: doc.title.clone(),
            url: format!("{} {}", doc.host, doc.url),
            quotes: quote_parts.join(" "),
            note: doc.note.clone(),
            body: doc.body.clone(),
            tags: doc.tags.join(" "),
            excerpt: doc.excerpt.clone(),
            content_hash: "conformance-v1".into(),
        });
    }
    ws.index_mut()
        .bulk_upsert(&index_docs)
        .expect("bulk upsert conformance index");

    let today = &fixture.reference_date[..10];

    for case in &fixture.free_text_cases {
        let (total, entries) = collect_all_pages(
            &ws,
            &ListQuery {
                nav: "all".into(),
                search: case.term.clone(),
                sort: SortOption::SavedDesc,
                ..Default::default()
            },
            2,
            today,
        );
        let ids: Vec<String> = entries.iter().map(|e| e.item.id.clone()).collect();
        assert_eq!(
            total as usize,
            case.expected_ids.len(),
            "case: {}",
            case.name
        );
        assert_eq!(ids, case.expected_ids, "free-text case: {}", case.name);
        assert_eq!(
            entries[0].match_reason, case.expected_top_reason,
            "match_reason mismatch for {}",
            case.name
        );
    }

    for case in &fixture.operator_cases {
        let (total, entries) = collect_all_pages(
            &ws,
            &ListQuery {
                nav: "all".into(),
                search: case.query.clone(),
                sort: SortOption::SavedDesc,
                ..Default::default()
            },
            2,
            today,
        );
        let ids: Vec<String> = entries.iter().map(|e| e.item.id.clone()).collect();
        assert_eq!(
            total as usize,
            case.expected_ids.len(),
            "case: {}",
            case.name
        );
        assert_eq!(ids, case.expected_ids, "operator case: {}", case.name);
    }

    for case in &fixture.sort_cases {
        let (total, entries) = collect_all_pages(
            &ws,
            &ListQuery {
                nav: "all".into(),
                search: String::new(),
                sort: case.sort,
                ..Default::default()
            },
            2,
            today,
        );
        let ids: Vec<String> = entries.iter().map(|e| e.item.id.clone()).collect();
        assert_eq!(
            total as usize,
            case.expected_ids.len(),
            "case: {}",
            case.name
        );
        assert_eq!(ids, case.expected_ids, "sort case: {}", case.name);
    }
}

#[test]
fn slice_2c_paged_search_parity_and_cost_guard() {
    let dir = tempdir().expect("tempdir 30k");
    let ws = build_30k_workspace(dir.path());
    verify_30k_paged_cost_and_parity(&ws);
    verify_same_day_tiebreak_and_trash_pagination();
    verify_shared_search_conformance_paged_parity();
}
