//! Phase 1A: Deterministic 30,000-item temporary Webclip workspace fixture generator & verifier.
//!
//! Creates a complete isolated workspace (`catalog.jsonl`, `state.db` v1.1, Two-Tier `index.db`)
//! strictly inside `tempfile::tempdir()` (never touches `~/Webclip`, per REQ-NFR-03), matching
//! `docs/design-docs/07-security-and-benchmarks.md` §2.1:
//!   - 30,000 items (html 60%, pdf 15%, image 10%, video 5%, epub 5%, bundle 5% w/ 4,500 bundle_children)
//!   - 25 collections (2 tiers + system `unsorted`), 120 tags, 15,000 12-color markers, 4,500 noted items
//!
//! Usage:
//!   cargo run --release --example gen_30k_workspace --manifest-path src-tauri/crates/webclip-core/Cargo.toml

use std::time::Instant;

use rusqlite::params;
use tempfile::tempdir;
use webclip_core::catalog::write_catalog_jsonl_atomic;
use webclip_core::model::{
    CatalogBundleChild, CatalogRecord, ClipFormat, IndexDocument, ListQuery, MarkerColor,
    SortOption,
};
use webclip_core::workspace::LibraryWorkspace;

fn percentile_ms(samples: &mut [f64], pct: f64) -> f64 {
    samples.sort_by(|a, b| a.total_cmp(b));
    if samples.is_empty() {
        return 0.0;
    }
    let idx = ((samples.len() - 1) as f64 * pct).round() as usize;
    samples[idx.min(samples.len() - 1)]
}

fn main() {
    let total_docs: usize = std::env::args()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(30_000);

    let tmp = tempdir().expect("tempdir");
    println!(
        "=== Phase 1A: Generating {total_docs}-item temporary workspace in {} ===",
        tmp.path().display()
    );

    let gen_start = Instant::now();
    let html_end = (total_docs * 60) / 100;
    let pdf_end = html_end + (total_docs * 15) / 100;
    let img_end = pdf_end + (total_docs * 10) / 100;
    let vid_end = img_end + (total_docs * 5) / 100;
    let epub_end = vid_end + (total_docs * 5) / 100;

    let mut catalog = Vec::with_capacity(total_docs);
    let mut index_docs = Vec::with_capacity(total_docs);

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

    for i in 0..total_docs {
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
                    headings: vec![format!("見出し {p}.1"), format!("見出し {p}.2")],
                })
                .collect()
        } else {
            Vec::new()
        };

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
            file_stem: format!("clip-{i:05}"),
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

        let has_marker = i < (total_docs / 2);
        let has_note = i % 20 < 3; // exact 15% = 4,500 noted items at 30,000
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
            note: if has_note {
                format!("実装メモ #{i:05}: ローカル正本と Two-Tier 検索の検証")
            } else {
                String::new()
            },
            body: format!(
                "{rare}日本語本文サンプル #{i:05}。ローカルファーストな知識基盤では SQLite WAL と FTS5 trigram を用いて高速検索を行う。"
            ),
            tags: format!("{tag_a} {tag_b}"),
            excerpt,
            content_hash: format!("h-{i:05}"),
        });
    }

    write_catalog_jsonl_atomic(&tmp.path().join("catalog.jsonl"), &catalog)
        .expect("write catalog.jsonl");

    let mut ws = LibraryWorkspace::open(tmp.path()).expect("open workspace");

    // Seed 24 user collections (2 tiers) + 1 system `unsorted` = 25 collections total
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

    // Batch-populate user state (collections, tags, 15,000 12-color markers, 4,500 notes) in 1 tx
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
                let has_marker = i < (total_docs / 2);
                let has_note = i % 20 < 3;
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

    let index_start = Instant::now();
    ws.index_mut()
        .bulk_upsert(&index_docs)
        .expect("bulk upsert Two-Tier index");
    let index_secs = index_start.elapsed().as_secs_f64();
    println!(
        "Workspace ready in {:.2}s (Two-Tier index build: {:.2}s)",
        gen_start.elapsed().as_secs_f64(),
        index_secs
    );

    // 1. Verify get_nav_counts & list_known_tags accuracy & speed (warmed once after bulk insert)
    let _ = ws.get_nav_counts().expect("warmup get_nav_counts");
    let mut counts_samples = Vec::new();
    let mut counts = ws.get_nav_counts().expect("get_nav_counts");
    for _ in 0..5 {
        let t_counts = Instant::now();
        counts = ws.get_nav_counts().expect("get_nav_counts");
        counts_samples.push(t_counts.elapsed().as_secs_f64() * 1000.0);
    }
    let counts_p50 = percentile_ms(&mut counts_samples, 0.50);
    let counts_p95 = percentile_ms(&mut counts_samples, 0.95);
    assert_eq!(counts.all, total_docs as u64);
    assert_eq!(counts.noted, ((total_docs * 15) / 100) as u64);
    assert_eq!(counts.collections.len(), 25);
    assert_eq!(counts.tags.len(), 120);
    assert_eq!(counts.colors.len(), 12);

    let mut tags_samples = Vec::new();
    let mut known_tags = Vec::new();
    for _ in 0..5 {
        let t_tags = Instant::now();
        known_tags = ws.state().list_known_tags().expect("list_known_tags");
        tags_samples.push(t_tags.elapsed().as_secs_f64() * 1000.0);
    }
    assert_eq!(known_tags.len(), 120);
    println!(
        "[Check 1] get_nav_counts(): p50={:.2}ms p95={:.2}ms | list_known_tags(): p50={:.2}ms | all={} noted={} cols={} tags={} colors=12",
        counts_p50,
        counts_p95,
        percentile_ms(&mut tags_samples, 0.50),
        counts.all,
        counts.noted,
        counts.collections.len(),
        counts.tags.len()
    );

    // 2. Verify SQL fast-path initial 50-row list query & mid-library offset=15000 page
    let t_page = Instant::now();
    let page = ws
        .query_items_page(
            &ListQuery {
                nav: "all".into(),
                search: String::new(),
                sort: SortOption::SavedDesc,
                limit: Some(50),
                offset: Some(0),
                ..Default::default()
            },
            "2026-12-15",
        )
        .expect("initial page");
    let page_ms = t_page.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(page.items.len(), 50);
    assert_eq!(page.total_count, total_docs as u64);

    let t_mid = Instant::now();
    let mid_page = ws
        .query_items_page(
            &ListQuery {
                nav: "all".into(),
                search: String::new(),
                sort: SortOption::SavedDesc,
                limit: Some(50),
                offset: Some(total_docs / 2),
                ..Default::default()
            },
            "2026-12-15",
        )
        .expect("mid-library page");
    let mid_ms = t_mid.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(mid_page.items.len(), 50);
    println!(
        "[Check 2] Initial 50-row list load: {:.2}ms | Mid-library offset={} (50 rows): {:.2}ms",
        page_ms,
        total_docs / 2,
        mid_ms
    );

    // 3. Verify Stage 1 Two-Tier search latencies (3+ char, 2-char, 1-char)
    let queries_3 = [
        "量子耐性暗号",
        "ＦＴＳ５",
        "カスタムプロトコル",
        "仮想スクロール",
        "双方向同期",
        "コンパニオン",
    ];
    let mut times_3 = Vec::new();
    for q in &queries_3 {
        let t0 = Instant::now();
        let hits = ws.index().search_stage1(q, 50).expect("stage1 3+");
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        assert!(!hits.is_empty(), "expected hits for {q}");
        times_3.push(ms);
    }
    let queries_2 = ["索引", "同期", "組版", "暗号", "設計"];
    let mut times_2 = Vec::new();
    for q in &queries_2 {
        let t0 = Instant::now();
        let hits = ws.index().search_stage1(q, 50).expect("stage1 2-char");
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        assert!(!hits.is_empty(), "expected hits for {q}");
        times_2.push(ms);
    }
    let queries_1 = ["検", "索", "組", "同", "設"];
    let mut times_1 = Vec::new();
    for q in &queries_1 {
        let t0 = Instant::now();
        let hits = ws.index().search_stage1(q, 50).expect("stage1 1-char");
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        assert!(!hits.is_empty(), "expected hits for {q}");
        times_1.push(ms);
    }
    println!(
        "[Check 3] Two-Tier Stage 1 (30k): 3+ char p50={:.2}ms p95={:.2}ms | 2-char p95={:.2}ms | 1-char p50={:.2}ms",
        percentile_ms(&mut times_3.clone(), 0.50),
        percentile_ms(&mut times_3, 0.95),
        percentile_ms(&mut times_2, 0.95),
        percentile_ms(&mut times_1, 0.50),
    );

    // 4. Verify end-to-end LibraryWorkspace::query_items_page across representative Slice 2E queries
    let e2e_cases: &[(&str, &str, &str, SortOption)] = &[
        ("selective_id", "all", "#15000", SortOption::SavedDesc),
        ("rare_3char", "all", "量子耐性暗号", SortOption::SavedDesc),
        (
            "op_plus_rare",
            "all",
            "type:html 量子耐性暗号",
            SortOption::SavedDesc,
        ),
        ("mid_3char", "all", "仮想スクロール", SortOption::SavedDesc),
        (
            "op_plus_mid",
            "all",
            "type:pdf 仮想スクロール",
            SortOption::SavedDesc,
        ),
        ("bigram_ja", "all", "組版", SortOption::SavedDesc),
        ("nav_unread", "unread", "", SortOption::SavedDesc),
        ("nav_fav", "fav", "", SortOption::SavedDesc),
        ("nav_noted", "noted", "", SortOption::SavedDesc),
        ("nav_tag", "tag-tag-042", "", SortOption::SavedDesc),
        ("nav_color", "color-teal", "", SortOption::SavedDesc),
        ("sort_title_asc", "all", "", SortOption::TitleAsc),
        ("broad_30k", "all", "example.dev", SortOption::SavedDesc),
    ];
    println!("[Check 4] End-to-end query_items_page (limit=50, 30k items):");
    for (label, nav, search, sort) in e2e_cases {
        let mut samples = Vec::new();
        let mut last_total = 0u64;
        let mut last_len = 0usize;
        let mut top_reason = String::new();
        for _ in 0..5 {
            let t0 = Instant::now();
            let res = ws
                .query_items_page(
                    &ListQuery {
                        nav: (*nav).into(),
                        search: (*search).into(),
                        sort: *sort,
                        limit: Some(50),
                        offset: Some(0),
                        ..Default::default()
                    },
                    "2026-12-15",
                )
                .expect("query_items_page");
            samples.push(t0.elapsed().as_secs_f64() * 1000.0);
            last_total = res.total_count;
            last_len = res.items.len();
            top_reason = res
                .items
                .first()
                .map(|r| r.match_reason.clone())
                .unwrap_or_default();
        }
        assert!(last_total > 0, "expected hits for {label}");
        assert!(last_len <= 50);
        println!(
            "  - {label:16}: p50={:6.2}ms p95={:6.2}ms | total={:5} page={:2} top_reason='{}'",
            percentile_ms(&mut samples.clone(), 0.50),
            percentile_ms(&mut samples, 0.95),
            last_total,
            last_len,
            top_reason,
        );
    }

    // 5. Verify warm reopen (`LibraryWorkspace::open` + initial 50-row page + nav counts)
    drop(ws);
    let t_open = Instant::now();
    let ws2 = LibraryWorkspace::open(tmp.path()).expect("warm reopen");
    let open_ms = t_open.elapsed().as_secs_f64() * 1000.0;
    let t_boot_page = Instant::now();
    let boot_page = ws2
        .query_items_page(
            &ListQuery {
                nav: "all".into(),
                search: String::new(),
                sort: SortOption::SavedDesc,
                limit: Some(50),
                offset: Some(0),
                ..Default::default()
            },
            "2026-12-15",
        )
        .expect("warm boot page");
    let boot_page_ms = t_boot_page.elapsed().as_secs_f64() * 1000.0;
    let t_boot_counts = Instant::now();
    let boot_counts = ws2.get_nav_counts().expect("warm boot counts");
    let boot_counts_ms = t_boot_counts.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(boot_page.total_count, total_docs as u64);
    assert_eq!(boot_counts.all, total_docs as u64);
    println!(
        "[Check 5] Warm reopen: open={:.2}ms + initial50={:.2}ms + nav_counts={:.2}ms (total={:.2}ms)",
        open_ms,
        boot_page_ms,
        boot_counts_ms,
        open_ms + boot_page_ms + boot_counts_ms
    );

    println!("=== Phase 1A / Slice 2E 30k temporary workspace verification PASSED ===");
}
