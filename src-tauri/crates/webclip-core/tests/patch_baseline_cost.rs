//! Slice 1C: startup/export cost regression guard (REQ-NFR-01 / REQ-DUAL-03a).
//!
//! Single-test binary on purpose: the SQL statement counter is process-global, so cost
//! assertions must not share a process with other tests executing SQL concurrently.
//! `LibraryWorkspace::open` must not read any `_note.md` file and must not run
//! item-count-proportional SQL loops; `export_patch` must not scan unchanged items.
use tempfile::tempdir;
use webclip_core::model::{ClipFormat, DuplicatePolicy, IngestClipInput, Marker, MarkerColor};
use webclip_core::state::{
    reset_sql_statement_count, set_sql_statement_counting_enabled, sql_statement_count,
};
use webclip_core::workspace::LibraryWorkspace;

const ITEMS: usize = 120;
/// Generous constant bound for fixed startup work (migrations, nav counts, bulk baseline
/// row loads). Before Slice 1C the baseline capture loop alone added one marker query
/// plus item lookups per item — well above this bound at 120 items.
const OPEN_SQL_BUDGET: u64 = 100;
/// `export_patch` reloads rows in bulk and stats note files, but must not loop per-item
/// SQL for unchanged items.
const EXPORT_SQL_BUDGET: u64 = 100;

fn seed_workspace(root: &std::path::Path) {
    let mut ws = LibraryWorkspace::open(root).expect("open seed session");
    for idx in 0..ITEMS {
        let created = ws
            .ingest_clip(
                &IngestClipInput {
                    title: format!("Cost Article {idx}"),
                    url: format!("https://cost.example.test/article-{idx}"),
                    format: ClipFormat::Html,
                    collection: None,
                    tags: None,
                    body: Some(format!("cost body {idx}")),
                    original_html: Some(format!("<article><p>cost body {idx}</p></article>")),
                    excerpt: None,
                    size_bytes: None,
                    file_name: None,
                    asset_token: None,
                    link_only: Some(false),
                    failure_reason: None,
                    duplicate_policy: DuplicatePolicy::CreateNew,
                },
                "2026-12-15T09:00:00Z",
            )
            .expect("seed ingest");
        let id = created.item.id.clone();
        ws.save_note(&id, &format!("cost note {idx}"))
            .expect("seed note");
        ws.upsert_marker(&Marker {
            id: format!("cost-marker-{idx}"),
            item_id: id,
            child_id: None,
            order: 1.0,
            color: MarkerColor::Blue,
            quote: format!("cost quote {idx}"),
            note: None,
            anchor: format!("cost quote {idx}"),
            created: "2026-12-15T09:30:00Z".into(),
            manual: None,
        })
        .expect("seed marker");
    }
}

#[test]
fn open_and_export_avoid_item_proportional_note_reads_and_sql() {
    let dir = tempdir().expect("tempdir");
    seed_workspace(dir.path());
    // Isolate the patch-baseline cost from the orthogonal catalog re-projection pipeline.
    std::fs::remove_file(dir.path().join("catalog.jsonl")).expect("remove catalog");

    set_sql_statement_counting_enabled(true);
    reset_sql_statement_count();

    let ws = LibraryWorkspace::open(dir.path()).expect("open measured session");
    let open_sql = sql_statement_count();
    let open_note_reads = ws.note_file_read_count();
    assert_eq!(
        open_note_reads, 0,
        "workspace open must not read any `_note.md` file"
    );
    assert!(
        open_sql <= OPEN_SQL_BUDGET,
        "workspace open executed {open_sql} SQL statements for {ITEMS} items — \
         an item-proportional loop is still present (budget {OPEN_SQL_BUDGET})"
    );

    reset_sql_statement_count();
    ws.reset_note_file_read_count();
    let patch = ws.export_patch("2026-12-15T12:00:00Z").expect("export");
    assert!(patch.items.is_empty());
    let export_sql = sql_statement_count();
    let export_note_reads = ws.note_file_read_count();
    assert_eq!(
        export_note_reads, 0,
        "export must not read notes of unchanged items"
    );
    assert!(
        export_sql <= EXPORT_SQL_BUDGET,
        "export executed {export_sql} SQL statements for {ITEMS} unchanged items — \
         an item-proportional loop is still present (budget {EXPORT_SQL_BUDGET})"
    );
}
