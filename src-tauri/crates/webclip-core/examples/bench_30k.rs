//! Phase 0.5 Spike 1: Reproducible 30,000-item SQLite FTS5 trigram & 1-2 char search benchmark.
//!
//! Runs exclusively inside an OS temporary directory (`tempfile::tempdir()`) with deterministic
//! seed `20261214` matching `docs/design-docs/07-security-and-benchmarks.md` §2.1.
//!
//! Usage:
//!   cargo run --release --example bench_30k --manifest-path src-tauri/crates/webclip-core/Cargo.toml

use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::time::Instant;

use rusqlite::{Connection, params};
use tempfile::tempdir;
use webclip_core::index::{SearchIndex, normalize_search_text};
use webclip_core::model::IndexDocument;

struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed)
    }

    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn pick<'a, T>(&mut self, slice: &'a [T]) -> &'a T {
        let idx = (self.next_u64() as usize) % slice.len();
        &slice[idx]
    }

    fn range(&mut self, lo: usize, hi: usize) -> usize {
        if hi <= lo {
            return lo;
        }
        lo + ((self.next_u64() as usize) % (hi - lo))
    }
}

const TITLE_TOPICS_JP: &[&str] = &[
    "SQLite FTS5 trigram で日本語全文検索を設計する",
    "Tauri 2 のカスタムプロトコルと CSP 隔離構成",
    "和文組版の行間と字送りに関する実践メモ",
    "ローカルファーストな知識ベースの同期競合解決",
    "仮想スクロールで 30,000 件を 60fps 描画する手法",
    "Rust の所有権と非同期ワーカー設計パターン",
    "PDF レンダリングとインラインワーカーの最適化",
    "EPUB CFI アンカー復元とハイライト永続化",
    "コンパニオン Markdown の往復シリアライズ設計",
    "デザインシステムの無彩色トークンとコントラスト",
];

const TITLE_TOPICS_EN: &[&str] = &[
    "Designing Calm Local-First Workspaces",
    "SQLite WAL Concurrency and Checkpoint Tuning",
    "Browser Sandboxed Iframe CSP Hardening Guide",
    "TypeScript Dual-Runtime Architecture Patterns",
    "Incremental Indexing with Trigram Tokenizers",
    "Raindrop REST v1 Highlights Synchronization",
];

const BODY_PARAGRAPHS: &[&str] = &[
    "日本語は単語境界に空白を使わないため、一般的な英語向けトークナイザーでは部分一致を取りこぼす。trigram 方式は本文を 3 文字単位で切り出すことで形態素解析辞書なしに安定した再現率を得られる。ただし 1〜2 文字の短い検索語は別経路が必要になる。",
    "ローカル正本を人間可読なファイル群で保持し、SQLite の派生検索索引は破損時にいつでも再構築できる構造にしておくと、長期アーカイブとしての安全性が大きく高まる。書き込みは必ず一時ファイルへの同期と原子リネームを経由する。",
    "Local-first software prioritizes immediate responsiveness and offline durability. When synchronizing with external bookmark services, three-way merging prevents silent data loss while surfacing explicit conflict resolution cards only when both sides diverged.",
    "画面の静謐さを保つには、未読や状態変化を過剰な色ドットではなく文字の明度差と余白の設計で表すことが重要である。検索欄での演算子指定と自由語検索を組み合わせることで、大量の保存記事から目的の引用へ瞬時に到達できる。",
    "Performance budgets must be verified on realistic distributions rather than toy fixtures. Overflow pages in SQLite B-trees strongly influence full-scan latency whenever large text columns sit ahead of compact metadata columns.",
    "バンドル形式では複数の関連記事を 1 つの束として扱い、子ページ単位のアウトラインや引用を保持する。ドラッグ並び替えや論理削除からの復元でも物理ディレクトリ名を変更しないことで外部参照の破損を防ぐ。",
];

const RARE_MARKERS: &[&str] = &[
    "形態素解析",
    "量子耐性暗号",
    "ambient-status-signal",
    "trigram-fallback-probe",
    "固有識別子検証",
    "obsidian-callout-sync",
    "非破壊差分パッチ",
    "raindrop-reconcile",
];

const TAG_POOL: &[&str] = &[
    "rust",
    "sqlite",
    "tauri",
    "typescript",
    "ux",
    "typography",
    "design-system",
    "pdf",
    "epub",
    "sync",
    "security",
    "performance",
    "markdown",
    "local-first",
    "browser",
    "wasm",
];

fn generate_body(rng: &mut Rng, target_bytes: usize, inject_rare: Option<&str>) -> String {
    let mut out = String::with_capacity(target_bytes + 256);
    if let Some(rare) = inject_rare {
        out.push_str(rare);
        out.push(' ');
    }
    while out.len() < target_bytes {
        out.push_str(rng.pick(BODY_PARAGRAPHS));
        out.push('\n');
    }
    out
}

fn generate_corpus(count: usize, seed: u64) -> Vec<IndexDocument> {
    let mut rng = Rng::new(seed);
    let mut docs = Vec::with_capacity(count);

    // Exact format ratios from 07-security-and-benchmarks.md §2.1:
    // 60% html (18,000), 15% pdf (4,500), 10% image (3,000), 5% video (1,500), 5% epub (1,500), 5% bundle (1,500)
    let html_end = (count * 60) / 100;
    let pdf_end = html_end + (count * 15) / 100;
    let img_end = pdf_end + (count * 10) / 100;
    let vid_end = img_end + (count * 5) / 100;
    let epub_end = vid_end + (count * 5) / 100;

    for i in 0..count {
        let format_tag = if i < html_end {
            "html"
        } else if i < pdf_end {
            "pdf"
        } else if i < img_end {
            "image"
        } else if i < vid_end {
            "video"
        } else if i < epub_end {
            "epub"
        } else {
            "bundle"
        };

        // Keep realistic sizes matching 07-security-and-benchmarks.md §2.1
        // (HTML avg ~18KB with long-tail up to ~200KB, PDF ~35KB, EPUB ~80KB, Bundle ~36KB)
        let target_body_bytes = match format_tag {
            "html" => {
                if i % 200 == 0 {
                    rng.range(120_000, 260_000)
                } else {
                    rng.range(6_000, 30_000)
                }
            }
            "pdf" => rng.range(15_000, 55_000),
            "epub" => rng.range(40_000, 110_000),
            "bundle" => rng.range(18_000, 54_000),
            "image" => rng.range(120, 400),
            _ => rng.range(180, 600),
        };

        let rare_token = if i % 600 == 0 {
            Some(RARE_MARKERS[(i / 600) % RARE_MARKERS.len()])
        } else {
            None
        };

        let title = if i % 3 == 0 {
            format!("{} #{:05}", rng.pick(TITLE_TOPICS_EN), i)
        } else {
            format!("{} 第{:05}回", rng.pick(TITLE_TOPICS_JP), i)
        };

        let url = format!(
            "https://example-{}.dev/articles/{}/{}",
            i % 120,
            format_tag,
            i
        );
        let tags = format!(
            "{} {} {}",
            rng.pick(TAG_POOL),
            rng.pick(TAG_POOL),
            format_tag
        );
        let quotes = if i % 5 == 0 {
            format!(
                "重要な引用抜粋 {}: 索引と同期の整合性を検証する。補足メモ: ベンチ対象 #{:05}",
                rare_token.unwrap_or("基準"),
                i
            )
        } else {
            String::new()
        };
        let note = if i % 7 == 0 {
            format!(
                "実装メモ #{:05}: 2文字クエリと FTS5 trigram の遅延を比較記録する。UI 応答重視。",
                i
            )
        } else {
            String::new()
        };
        let excerpt = format!(
            "{} の要約抜粋。{} に関するローカル保管記録。",
            title,
            rare_token.unwrap_or("検索設計")
        );
        let body = generate_body(&mut rng, target_body_bytes, rare_token);

        docs.push(IndexDocument {
            item_id: format!("wc-20261214-{:05}", i),
            title,
            url,
            quotes,
            note,
            body,
            tags,
            excerpt,
            content_hash: format!("h-{:05}", i),
        });
    }
    docs
}

fn percentile_ms(samples: &mut [f64], pct: f64) -> f64 {
    samples.sort_by(|a, b| a.total_cmp(b));
    if samples.is_empty() {
        return 0.0;
    }
    let idx = ((samples.len() - 1) as f64 * pct).round() as usize;
    samples[idx.min(samples.len() - 1)]
}

fn file_size_mb(path: &Path) -> f64 {
    fs::metadata(path)
        .map(|m| (m.len() as f64) / (1024.0 * 1024.0))
        .unwrap_or(0.0)
}

fn escape_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if matches!(ch, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn extract_unique_bigrams(text: &str) -> HashSet<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut set = HashSet::new();
    for win in chars.windows(2) {
        if win[0].is_whitespace() || win[1].is_whitespace() {
            continue;
        }
        let mut s = String::with_capacity(8);
        s.push(win[0]);
        s.push(win[1]);
        set.insert(s);
    }
    set
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let only_twotier = args.iter().any(|a| a == "--only-twotier");
    let total_docs: usize = args
        .iter()
        .skip(1)
        .find(|a| !a.starts_with("--"))
        .and_then(|s| s.parse().ok())
        .unwrap_or(30_000);

    println!(
        "=== Phase 0.5 Spike 1: {total_docs} Document SQLite FTS5 & Short-Query Benchmark ==="
    );
    let gen_start = Instant::now();
    let docs = generate_corpus(total_docs, 20_261_214);
    let raw_bytes: usize = docs
        .iter()
        .map(|d| {
            d.title.len()
                + d.url.len()
                + d.quotes.len()
                + d.note.len()
                + d.body.len()
                + d.tags.len()
                + d.excerpt.len()
        })
        .sum();
    println!(
        "Corpus generated in {:.2}s (raw text: {:.1} MiB)",
        gen_start.elapsed().as_secs_f64(),
        (raw_bytes as f64) / (1024.0 * 1024.0)
    );

    let tmp = tempdir().expect("tempdir");

    let fts_queries = [
        "形態素解析",
        "量子耐性暗号",
        "ambient-status-signal",
        "trigram-fallback-probe",
        "固有識別子検証",
        "obsidian-callout-sync",
        "非破壊差分パッチ",
        "raindrop-reconcile",
        "ＦＴＳ５",
        "SQLite",
        "カスタムプロトコル",
        "仮想スクロール",
        "所有権",
        "ハイライト永続化",
        "無彩色トークン",
        "Local-first",
        "Overflow",
        "ドラッグ並び替え",
        "ベンチ対象",
        "差分再索引",
    ];

    if only_twotier {
        run_twotier_meta_fts_bench(tmp.path(), &docs, &fts_queries);
        return;
    }

    // -------------------------------------------------------------------------
    // 1. Baseline SearchIndex (current single-table doc_corpus + FTS5 trigram)
    // -------------------------------------------------------------------------
    let base_db_path = tmp.path().join("index_baseline.db");
    let build_start = Instant::now();
    let mut idx = SearchIndex::open_file(&base_db_path).expect("open baseline index");
    idx.bulk_upsert(&docs).expect("bulk upsert baseline");
    let build_secs = build_start.elapsed().as_secs_f64();
    let base_db_mb = file_size_mb(&base_db_path);
    println!(
        "\n[1] Baseline FTS5 Trigram Build: {:.2}s | index.db size: {:.1} MiB",
        build_secs, base_db_mb
    );

    // Single-document incremental upsert latency (50 iterations)
    let mut upsert_times = Vec::with_capacity(50);
    for i in 0..50 {
        let mut updated = docs[i * 100].clone();
        updated.note = format!("更新メモ {i}: 差分再索引テスト");
        let t0 = Instant::now();
        idx.upsert_document(&updated).expect("incremental upsert");
        upsert_times.push(t0.elapsed().as_secs_f64() * 1000.0);
    }
    println!(
        "[1b] Incremental single-doc upsert (50 runs): p50={:.2}ms  p95={:.2}ms  max={:.2}ms",
        percentile_ms(&mut upsert_times.clone(), 0.50),
        percentile_ms(&mut upsert_times.clone(), 0.95),
        percentile_ms(&mut upsert_times, 1.00),
    );

    // 20 diverse >=3 char FTS5 trigram queries
    let mut fts_times = Vec::with_capacity(fts_queries.len());
    println!("\n[2] 3+ char FTS5 Trigram Queries (20 queries, LIMIT 50):");
    for q in &fts_queries {
        let t0 = Instant::now();
        let hits = idx.search(q, 50).expect("fts query");
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        fts_times.push(ms);
        println!("  q={q:<24} hits={:<3}  {:.2}ms", hits.len(), ms);
    }
    println!(
        "  => FTS5 Trigram Summary: p50={:.2}ms  p95={:.2}ms  max={:.2}ms",
        percentile_ms(&mut fts_times.clone(), 0.50),
        percentile_ms(&mut fts_times.clone(), 0.95),
        percentile_ms(&mut fts_times, 1.00),
    );

    // -------------------------------------------------------------------------
    // 2. Short (1-2 char) Queries — Baseline full-table LIKE
    // -------------------------------------------------------------------------
    let short_queries = ["索引", "検索", "UI", "設計", "暗号", "本", "図", "束"];
    let mut base_short_times = Vec::with_capacity(short_queries.len());
    println!("\n[3] 1-2 char Short Queries — Baseline (all 7 cols LIKE on doc_corpus):");
    for q in &short_queries {
        let t0 = Instant::now();
        let hits = idx.search(q, 50).expect("baseline short search");
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        base_short_times.push(ms);
        println!("  q={q:<8} hits={:<3}  {:.2}ms", hits.len(), ms);
    }
    println!(
        "  => Baseline Short LIKE: p50={:.2}ms  p95={:.2}ms  max={:.2}ms",
        percentile_ms(&mut base_short_times.clone(), 0.50),
        percentile_ms(&mut base_short_times.clone(), 0.95),
        percentile_ms(&mut base_short_times, 1.00),
    );

    // -------------------------------------------------------------------------
    // 3. Option A: Split doc_meta (compact) + doc_body (overflow isolated)
    //    Stage 1 scans doc_meta only (<30ms target); Stage 2 scans doc_body async
    // -------------------------------------------------------------------------
    let opt_a_path = tmp.path().join("index_option_a.db");
    let mut conn_a = Connection::open(&opt_a_path).expect("open option A");
    conn_a
        .execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            CREATE TABLE doc_meta (
                doc_rowid INTEGER PRIMARY KEY,
                item_id TEXT NOT NULL UNIQUE,
                title TEXT NOT NULL,
                url TEXT NOT NULL,
                quotes TEXT NOT NULL,
                note TEXT NOT NULL,
                tags TEXT NOT NULL,
                excerpt TEXT NOT NULL
            );
            CREATE TABLE doc_body (
                doc_rowid INTEGER PRIMARY KEY,
                body TEXT NOT NULL
            );
            ",
        )
        .expect("init option A");

    let build_a_start = Instant::now();
    {
        let tx = conn_a.transaction().expect("tx a");
        {
            let mut sm = tx
                .prepare("INSERT INTO doc_meta (item_id, title, url, quotes, note, tags, excerpt) VALUES (?1,?2,?3,?4,?5,?6,?7)")
                .expect("prep meta");
            let mut sb = tx
                .prepare("INSERT INTO doc_body (doc_rowid, body) VALUES (?1, ?2)")
                .expect("prep body");
            for d in &docs {
                sm.execute(params![
                    d.item_id,
                    normalize_search_text(&d.title),
                    normalize_search_text(&d.url),
                    normalize_search_text(&d.quotes),
                    normalize_search_text(&d.note),
                    normalize_search_text(&d.tags),
                    normalize_search_text(&d.excerpt),
                ])
                .expect("ins meta");
                let rowid = tx.last_insert_rowid();
                sb.execute(params![rowid, normalize_search_text(&d.body)])
                    .expect("ins body");
            }
        }
        tx.commit().expect("commit a");
    }
    let build_a_secs = build_a_start.elapsed().as_secs_f64();

    let mut opt_a_s1_times = Vec::with_capacity(short_queries.len());
    let mut opt_a_s2_times = Vec::with_capacity(short_queries.len());
    println!(
        "\n[4] Option A (Split doc_meta + doc_body, build={:.2}s, db={:.1} MiB):",
        build_a_secs,
        file_size_mb(&opt_a_path)
    );
    for q in &short_queries {
        let pat = format!("%{}%", escape_like(&normalize_search_text(q)));
        let t0 = Instant::now();
        let mut s1 = conn_a
            .prepare_cached(
                "
                SELECT item_id
                FROM doc_meta
                WHERE title LIKE ?1 ESCAPE '\\'
                   OR url LIKE ?1 ESCAPE '\\'
                   OR quotes LIKE ?1 ESCAPE '\\'
                   OR note LIKE ?1 ESCAPE '\\'
                   OR tags LIKE ?1 ESCAPE '\\'
                   OR excerpt LIKE ?1 ESCAPE '\\'
                ORDER BY
                    CASE
                        WHEN title LIKE ?1 ESCAPE '\\' THEN 1
                        WHEN url LIKE ?1 ESCAPE '\\' THEN 2
                        WHEN quotes LIKE ?1 ESCAPE '\\' THEN 3
                        WHEN note LIKE ?1 ESCAPE '\\' THEN 4
                        WHEN tags LIKE ?1 ESCAPE '\\' THEN 5
                        ELSE 6
                    END ASC,
                    item_id DESC
                LIMIT 50
                ",
            )
            .expect("prep s1");
        let hits1: Vec<String> = s1
            .query_map(params![&pat], |r| r.get(0))
            .expect("q s1")
            .collect::<Result<Vec<_>, _>>()
            .expect("collect s1");
        let ms1 = t0.elapsed().as_secs_f64() * 1000.0;
        opt_a_s1_times.push(ms1);

        let t1 = Instant::now();
        let mut s2 = conn_a
            .prepare_cached(
                "
                SELECT m.item_id
                FROM doc_body b
                JOIN doc_meta m ON m.doc_rowid = b.doc_rowid
                WHERE b.body LIKE ?1 ESCAPE '\\'
                ORDER BY m.item_id DESC
                LIMIT 50
                ",
            )
            .expect("prep s2");
        let hits2: Vec<String> = s2
            .query_map(params![&pat], |r| r.get(0))
            .expect("q s2")
            .collect::<Result<Vec<_>, _>>()
            .expect("collect s2");
        let ms2 = t1.elapsed().as_secs_f64() * 1000.0;
        opt_a_s2_times.push(ms2);
        println!(
            "  q={q:<8} stage1(meta)={:.2}ms ({:<2} hits) | stage2(body)={:.2}ms ({:<2} hits)",
            ms1,
            hits1.len(),
            ms2,
            hits2.len()
        );
    }
    println!(
        "  => Option A Stage 1 (meta): p50={:.2}ms  p95={:.2}ms  max={:.2}ms",
        percentile_ms(&mut opt_a_s1_times.clone(), 0.50),
        percentile_ms(&mut opt_a_s1_times.clone(), 0.95),
        percentile_ms(&mut opt_a_s1_times, 1.00),
    );
    println!(
        "  => Option A Stage 2 (body): p50={:.2}ms  p95={:.2}ms  max={:.2}ms",
        percentile_ms(&mut opt_a_s2_times.clone(), 0.50),
        percentile_ms(&mut opt_a_s2_times.clone(), 0.95),
        percentile_ms(&mut opt_a_s2_times, 1.00),
    );

    // -------------------------------------------------------------------------
    // 4. Option B: 2-gram auxiliary inverted table on metadata (doc_meta_bigrams)
    //    (Full-body 2-grams would explode storage on ~500MB corpus; test metadata bigrams + body)
    // -------------------------------------------------------------------------
    let opt_b_path = tmp.path().join("index_option_b_bigrams.db");
    let mut conn_b = Connection::open(&opt_b_path).expect("open option B");
    conn_b
        .execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            CREATE TABLE doc_bigrams (
                gram TEXT NOT NULL,
                item_id TEXT NOT NULL,
                priority INTEGER NOT NULL,
                PRIMARY KEY (gram, priority, item_id)
            ) WITHOUT ROWID;
            ",
        )
        .expect("init option B");

    let build_b_start = Instant::now();
    let mut total_bigram_rows: usize = 0;
    {
        let tx = conn_b.transaction().expect("tx b");
        {
            let mut sb = tx
                .prepare("INSERT OR IGNORE INTO doc_bigrams (gram, item_id, priority) VALUES (?1, ?2, ?3)")
                .expect("prep bigram");
            for d in &docs {
                let fields = [
                    (1i32, normalize_search_text(&d.title)),
                    (2, normalize_search_text(&d.url)),
                    (3, normalize_search_text(&d.quotes)),
                    (4, normalize_search_text(&d.note)),
                    (6, normalize_search_text(&d.tags)),
                    (7, normalize_search_text(&d.excerpt)),
                ];
                let mut seen_for_doc: HashSet<String> = HashSet::new();
                for (prio, text) in fields {
                    for gram in extract_unique_bigrams(&text) {
                        if seen_for_doc.insert(gram.clone()) {
                            sb.execute(params![gram, d.item_id, prio])
                                .expect("ins bigram");
                            total_bigram_rows += 1;
                        }
                    }
                }
            }
        }
        tx.commit().expect("commit b");
    }
    let build_b_secs = build_b_start.elapsed().as_secs_f64();
    let opt_b_mb = file_size_mb(&opt_b_path);
    println!(
        "\n[5] Option B (Metadata 2-gram WITHOUT ROWID table: build={:.2}s, rows={total_bigram_rows}, db={:.1} MiB):",
        build_b_secs, opt_b_mb
    );

    let two_char_queries = ["索引", "検索", "UI", "設計", "暗号"];
    let mut opt_b_times = Vec::with_capacity(two_char_queries.len());
    for q in &two_char_queries {
        let g = normalize_search_text(q);
        let t0 = Instant::now();
        let mut s = conn_b
            .prepare_cached(
                "
                SELECT item_id
                FROM doc_bigrams
                WHERE gram = ?1
                ORDER BY priority ASC, item_id DESC
                LIMIT 50
                ",
            )
            .expect("prep b query");
        let hits: Vec<String> = s
            .query_map(params![g], |r| r.get(0))
            .expect("q b")
            .collect::<Result<Vec<_>, _>>()
            .expect("collect b");
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        opt_b_times.push(ms);
        println!("  q={q:<8} hits={:<3}  {:.3}ms", hits.len(), ms);
    }
    println!(
        "  => Option B (2-char indexed): p50={:.3}ms  p95={:.3}ms  max={:.3}ms",
        percentile_ms(&mut opt_b_times.clone(), 0.50),
        percentile_ms(&mut opt_b_times.clone(), 0.95),
        percentile_ms(&mut opt_b_times, 1.00),
    );

    run_twotier_meta_fts_bench(tmp.path(), &docs, &fts_queries);
}

fn run_twotier_meta_fts_bench(dir: &Path, docs: &[IndexDocument], queries: &[&str]) {
    let db_path = dir.join("index_twotier_meta.db");
    let mut conn = Connection::open(&db_path).expect("open twotier meta");
    conn.execute_batch(
        "
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA cache_size = -65536;
        PRAGMA temp_store = MEMORY;

        CREATE TABLE doc_meta (
            doc_rowid INTEGER PRIMARY KEY,
            item_id TEXT NOT NULL UNIQUE,
            title TEXT NOT NULL,
            url TEXT NOT NULL,
            quotes TEXT NOT NULL,
            note TEXT NOT NULL,
            tags TEXT NOT NULL,
            excerpt TEXT NOT NULL
        );

        CREATE VIRTUAL TABLE doc_meta_fts USING fts5(
            title,
            url,
            quotes,
            note,
            tags,
            excerpt,
            content='doc_meta',
            content_rowid='doc_rowid',
            tokenize='trigram'
        );

        CREATE TRIGGER doc_meta_ai AFTER INSERT ON doc_meta BEGIN
            INSERT INTO doc_meta_fts(rowid, title, url, quotes, note, tags, excerpt)
            VALUES (new.doc_rowid, new.title, new.url, new.quotes, new.note, new.tags, new.excerpt);
        END;
        ",
    )
    .expect("init twotier meta");

    let build_start = Instant::now();
    {
        let tx = conn.transaction().expect("tx meta");
        {
            let mut stmt = tx
                .prepare("INSERT INTO doc_meta (item_id, title, url, quotes, note, tags, excerpt) VALUES (?1,?2,?3,?4,?5,?6,?7)")
                .expect("prep meta");
            for d in docs {
                stmt.execute(params![
                    d.item_id,
                    normalize_search_text(&d.title),
                    normalize_search_text(&d.url),
                    normalize_search_text(&d.quotes),
                    normalize_search_text(&d.note),
                    normalize_search_text(&d.tags),
                    normalize_search_text(&d.excerpt),
                ])
                .expect("ins meta");
            }
        }
        tx.commit().expect("commit meta");
    }
    let build_secs = build_start.elapsed().as_secs_f64();
    println!(
        "\n[6] Two-Tier Stage-1 doc_meta_fts (Phase A fast index): build={:.2}s | db={:.1} MiB",
        build_secs,
        file_size_mb(&db_path)
    );

    let mut times = Vec::with_capacity(queries.len());
    for q in queries {
        let norm = normalize_search_text(q);
        let phrase = format!("\"{}\"", norm.replace('"', "\"\""));
        let t0 = Instant::now();
        let mut stmt = conn
            .prepare_cached(
                "
                SELECT m.item_id
                FROM doc_meta_fts
                JOIN doc_meta m ON m.doc_rowid = doc_meta_fts.rowid
                WHERE doc_meta_fts MATCH ?1
                ORDER BY bm25(doc_meta_fts, 10.0, 8.0, 6.0, 5.0, 2.0, 1.0) ASC, m.item_id DESC
                LIMIT 50
                ",
            )
            .expect("prep meta fts");
        let hits: Vec<String> = stmt
            .query_map(params![phrase], |r| r.get(0))
            .expect("q meta fts")
            .collect::<Result<Vec<_>, _>>()
            .expect("collect meta fts");
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        times.push(ms);
        println!("  q={q:<24} hits={:<3}  {:.2}ms", hits.len(), ms);
    }
    println!(
        "  => Two-Tier Stage-1 doc_meta_fts Summary: p50={:.2}ms  p95={:.2}ms  max={:.2}ms",
        percentile_ms(&mut times.clone(), 0.50),
        percentile_ms(&mut times.clone(), 0.95),
        percentile_ms(&mut times, 1.00),
    );
}
