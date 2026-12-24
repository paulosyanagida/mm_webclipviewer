//! Startup/export cost harness for the Slice 1C lazy patch-baseline redesign.
//!
//! Seeds a workspace with N items that each carry a companion `_note.md` and one marker,
//! then measures a fresh `LibraryWorkspace::open` (SQL statements, `_note.md` file reads,
//! wall time) and one `export_patch` call (wall time).
//!
//! `catalog.jsonl` is removed after seeding so the measurement isolates the patch-baseline
//! cost from the orthogonal catalog re-projection pipeline (outside Slice 1C scope).
//!
//! Run: `cargo run --manifest-path src-tauri/Cargo.toml -p webclip-core --release \
//!         --example bench_patch_baseline -- 1000 4000`

use std::time::Instant;

use webclip_core::model::{ClipFormat, DuplicatePolicy, IngestClipInput, Marker, MarkerColor};
use webclip_core::state::{
    reset_sql_statement_count, set_sql_statement_counting_enabled, sql_statement_count,
};
use webclip_core::workspace::LibraryWorkspace;

fn ingest_input(idx: usize) -> IngestClipInput {
    IngestClipInput {
        title: format!("Bench Article {idx}"),
        url: format!("https://bench.example.test/article-{idx}"),
        format: ClipFormat::Html,
        collection: None,
        tags: Some(vec!["bench".to_string()]),
        body: Some(format!("bench body {idx}")),
        original_html: Some(format!("<article><p>bench body {idx}</p></article>")),
        excerpt: None,
        size_bytes: None,
        file_name: None,
        asset_token: None,
        link_only: Some(false),
        failure_reason: None,
        duplicate_policy: DuplicatePolicy::CreateNew,
    }
}

fn seed_workspace(root: &std::path::Path, n: usize) {
    let mut ws = LibraryWorkspace::open(root).expect("open seed workspace");
    for idx in 0..n {
        let created = ws
            .ingest_clip(&ingest_input(idx), "2026-12-15T09:00:00Z")
            .expect("seed ingest");
        let id = created.item.id.clone();
        ws.save_note(&id, &format!("bench note body {idx}"))
            .expect("seed note");
        ws.upsert_marker(&Marker {
            id: format!("bench-marker-{idx}"),
            item_id: id.clone(),
            child_id: None,
            order: 1.0,
            color: MarkerColor::Blue,
            quote: format!("bench quote {idx}"),
            note: None,
            anchor: format!("bench quote {idx}"),
            created: "2026-12-15T09:30:00Z".into(),
            manual: None,
        })
        .expect("seed marker");
    }
}

fn measure(root: &std::path::Path, n: usize) {
    // Isolate the patch-baseline cost from the orthogonal catalog re-projection pipeline.
    let catalog = root.join("catalog.jsonl");
    if catalog.exists() {
        std::fs::remove_file(&catalog).expect("remove catalog for isolated measurement");
    }

    set_sql_statement_counting_enabled(true);
    reset_sql_statement_count();

    let open_start = Instant::now();
    let ws = LibraryWorkspace::open(root).expect("open measured workspace");
    let open_elapsed = open_start.elapsed();
    let open_sql = sql_statement_count();
    let open_note_reads = ws.note_file_read_count();

    let export_start = Instant::now();
    let patch = ws
        .export_patch("2026-12-15T12:00:00Z")
        .expect("export patch");
    let export_elapsed = export_start.elapsed();
    let export_sql = sql_statement_count() - open_sql;
    let export_note_reads = ws.note_file_read_count() - open_note_reads;

    println!(
        "n={n:>6} | open: {:>7.1} ms, {:>6} sql, {:>6} note reads | export: {:>7.1} ms, {:>6} sql, {:>6} note reads ({} items in patch)",
        open_elapsed.as_secs_f64() * 1000.0,
        open_sql,
        open_note_reads,
        export_elapsed.as_secs_f64() * 1000.0,
        export_sql,
        export_note_reads,
        patch.items.len(),
    );
    drop(ws);
}

fn main() {
    let sizes: Vec<usize> = std::env::args()
        .skip(1)
        .map(|arg| arg.parse().expect("numeric item count"))
        .collect();
    let sizes = if sizes.is_empty() { vec![1000] } else { sizes };

    for n in sizes {
        let dir = tempfile::tempdir().expect("tempdir");
        seed_workspace(dir.path(), n);
        measure(dir.path(), n);
    }
}
