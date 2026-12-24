use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};

use tempfile::tempdir;
use webclip_core::model::{ClipFormat, DuplicatePolicy, IngestClipInput};
use webclip_core::workspace::LibraryWorkspace;

const PAYLOAD_LEN: usize = 4 * 1024 * 1024;
const LARGE_ALLOC_THRESHOLD: usize = 3 * 1024 * 1024;
static LARGE_ALLOCATIONS: AtomicUsize = AtomicUsize::new(0);

struct CountingAllocator;

unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if layout.size() >= LARGE_ALLOC_THRESHOLD {
            LARGE_ALLOCATIONS.fetch_add(1, Ordering::SeqCst);
        }
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static GLOBAL: CountingAllocator = CountingAllocator;

#[test]
fn ingest_asset_write_verification_avoids_second_full_allocation() {
    let dir = tempdir().expect("tempdir");
    let mut ws = LibraryWorkspace::open(dir.path()).expect("open workspace");
    let payload = vec![0x5a_u8; PAYLOAD_LEN];
    LARGE_ALLOCATIONS.store(0, Ordering::SeqCst);
    let token = ws
        .begin_ingest_asset(PAYLOAD_LEN as u64)
        .expect("begin staging");
    // Stream the payload in bounded chunks like the frontend does over IPC.
    for chunk in payload.chunks(1024 * 1024) {
        ws.append_ingest_asset_chunk(&token, chunk)
            .expect("append chunk");
    }
    let result = ws
        .ingest_clip(
            &IngestClipInput {
                title: "large asset".into(),
                url: "file:///tmp/large.pdf".into(),
                format: ClipFormat::Pdf,
                collection: None,
                tags: None,
                body: None,
                original_html: None,
                excerpt: None,
                size_bytes: Some(PAYLOAD_LEN as u64),
                file_name: Some("large.pdf".into()),
                asset_token: Some(token),
                link_only: Some(false),
                failure_reason: None,
                duplicate_policy: DuplicatePolicy::Detect,
            },
            "2026-12-15T10:00:00Z",
        )
        .expect("ingest staged asset");
    let large_allocations = LARGE_ALLOCATIONS.load(Ordering::SeqCst);

    assert_eq!(result.status, "created");
    assert_eq!(
        large_allocations, 0,
        "staging + write verification allocated a payload-sized copy"
    );
    let written = std::fs::read(dir.path().join(&result.item.path).join("original.pdf"))
        .expect("read written asset");
    assert_eq!(written.len(), PAYLOAD_LEN);
    assert!(written.iter().all(|byte| *byte == 0x5a));
}
