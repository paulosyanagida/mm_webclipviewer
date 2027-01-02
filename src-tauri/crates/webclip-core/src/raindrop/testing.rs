//! Stateful in-memory Raindrop.io behavior double for integration tests.
//!
//! This is NOT a stub router: it implements the upstream behavioral contract the sync
//! engine depends on — collection hierarchies, trash (`-99`) semantics, permanent
//! deletion on second delete, merge-by-id highlight updates with empty-text tombstones,
//! `lastUpdate` monotonicity for cursor paging, and programmable fault injection for
//! retry classification tests. Everything is loopback-only (`127.0.0.1`); no code path
//! here can reach the real service.
//!
//! The module is compiled into the library so both the core integration tests and the
//! desktop shell's IPC tests drive the identical double. It carries `#[doc(hidden)]`
//! because it is test-support infrastructure, not public API.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct MockHighlight {
    pub id: String,
    pub text: String,
    pub color: Option<String>,
    pub note: Option<String>,
    pub created: Option<String>,
}

#[derive(Debug, Clone)]
pub struct MockBookmark {
    pub id: i64,
    pub title: String,
    pub link: String,
    pub excerpt: String,
    pub note: String,
    pub important: bool,
    pub tags: Vec<String>,
    pub collection_id: i64,
    pub highlights: Vec<MockHighlight>,
    pub created: String,
    pub last_update: String,
    pub trashed: bool,
}

#[derive(Debug, Clone)]
pub struct MockCollection {
    pub id: i64,
    pub title: String,
    pub parent: Option<i64>,
}

/// One programmed fault: the next matching request fails with this status instead of
/// executing. Consumed on use — retry-recovery tests program finite bursts.
#[derive(Debug, Clone)]
struct FaultInjection {
    status: u16,
    remaining: u32,
    retry_after_secs: Option<u64>,
    /// when true only mutating verbs consume the fault — pull GETs pass through so
    /// tests can target the push window precisely
    mutations_only: bool,
}

#[derive(Debug)]
struct MockState {
    collections: HashMap<i64, MockCollection>,
    raindrops: HashMap<i64, MockBookmark>,
    next_collection_id: i64,
    next_raindrop_id: i64,
    next_highlight_id: u64,
    /// monotonic seconds counter — every mutation advances the clock so lastUpdate
    /// ordering is strict and cursor paging is deterministic
    clock_secs: u64,
    faults: Vec<FaultInjection>,
    /// request log for behavioral assertions: (method, path, body)
    log: Vec<(String, String, String)>,
}

impl MockState {
    fn tick(&mut self) -> String {
        self.clock_secs += 1;
        iso_from_secs(1_768_000_000 + self.clock_secs)
    }
}

fn iso_from_secs(secs: u64) -> String {
    // compact civil-from-days for test timestamps — no external crate
    let days = secs / 86_400;
    let secs_of_day = secs % 86_400;
    let z = days as i64 + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!(
        "{year:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        secs_of_day / 3600,
        (secs_of_day % 3600) / 60,
        secs_of_day % 60
    )
}

pub struct MockRaindropServer {
    pub base_url: String,
    state: Arc<Mutex<MockState>>,
    shutdown: Arc<Mutex<bool>>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl MockRaindropServer {
    pub fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("addr").port();
        let state = Arc::new(Mutex::new(MockState {
            collections: HashMap::new(),
            raindrops: HashMap::new(),
            next_collection_id: 1000,
            next_raindrop_id: 5000,
            next_highlight_id: 1,
            clock_secs: 0,
            faults: Vec::new(),
            log: Vec::new(),
        }));
        let shutdown = Arc::new(Mutex::new(false));
        let state_worker = Arc::clone(&state);
        let shutdown_worker = Arc::clone(&shutdown);
        let handle = std::thread::spawn(move || {
            listener.set_nonblocking(true).expect("nonblocking");
            loop {
                if *shutdown_worker.lock().expect("flag") {
                    break;
                }
                match listener.accept() {
                    Ok((stream, _)) => {
                        let state_conn = Arc::clone(&state_worker);
                        std::thread::spawn(move || {
                            serve_connection(stream, state_conn);
                        });
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(1));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            base_url: format!("http://127.0.0.1:{port}"),
            state,
            shutdown,
            handle: Some(handle),
        }
    }

    // ——— test inspection & programming surface ———

    pub fn bookmark(&self, id: i64) -> Option<MockBookmark> {
        self.state
            .lock()
            .expect("state")
            .raindrops
            .get(&id)
            .cloned()
    }

    pub fn raindrop_count(&self) -> usize {
        self.state.lock().expect("state").raindrops.len()
    }

    pub fn collection(&self, id: i64) -> Option<MockCollection> {
        self.state
            .lock()
            .expect("state")
            .collections
            .get(&id)
            .cloned()
    }

    pub fn collections(&self) -> Vec<MockCollection> {
        self.state
            .lock()
            .expect("state")
            .collections
            .values()
            .cloned()
            .collect()
    }

    pub fn all_raindrop_ids(&self) -> Vec<i64> {
        self.state
            .lock()
            .expect("state")
            .raindrops
            .keys()
            .copied()
            .collect()
    }

    pub fn request_log(&self) -> Vec<(String, String, String)> {
        self.state.lock().expect("state").log.clone()
    }

    /// Seeds a bookmark directly — remote-side test fixture setup.
    pub fn seed_bookmark(&self, title: &str, link: &str, collection_id: i64) -> MockBookmark {
        let mut st = self.state.lock().expect("state");
        let now = st.tick();
        let id = st.next_raindrop_id;
        st.next_raindrop_id += 1;
        let bm = MockBookmark {
            id,
            title: title.to_string(),
            link: link.to_string(),
            excerpt: String::new(),
            note: String::new(),
            important: false,
            tags: vec![],
            collection_id,
            highlights: vec![],
            created: now.clone(),
            last_update: now,
            trashed: false,
        };
        st.raindrops.insert(id, bm.clone());
        bm
    }

    /// Mutates a bookmark in place as the "remote user" would — bumps lastUpdate.
    pub fn mutate_bookmark(&self, id: i64, mutate: impl FnOnce(&mut MockBookmark)) {
        let mut st = self.state.lock().expect("state");
        let now = st.tick();
        if let Some(bm) = st.raindrops.get_mut(&id) {
            mutate(bm);
            bm.last_update = now;
        }
    }

    pub fn trash_bookmark(&self, id: i64) {
        self.mutate_bookmark(id, |bm| bm.trashed = true);
    }

    pub fn destroy_bookmark(&self, id: i64) {
        self.state.lock().expect("state").raindrops.remove(&id);
    }

    pub fn seed_collection(&self, title: &str, parent: Option<i64>) -> MockCollection {
        let mut st = self.state.lock().expect("state");
        st.tick();
        let id = st.next_collection_id;
        st.next_collection_id += 1;
        let col = MockCollection {
            id,
            title: title.to_string(),
            parent,
        };
        st.collections.insert(id, col.clone());
        col
    }

    /// Programs `count` upcoming requests to fail with `status` (consumed per use).
    pub fn inject_fault(&self, status: u16, count: u32, retry_after_secs: Option<u64>) {
        self.state
            .lock()
            .expect("state")
            .faults
            .push(FaultInjection {
                status,
                remaining: count,
                retry_after_secs,
                mutations_only: false,
            });
    }

    /// Faults only mutating verbs — read-side pull passes, push window fails.
    pub fn inject_push_fault(&self, status: u16, count: u32, retry_after_secs: Option<u64>) {
        self.state
            .lock()
            .expect("state")
            .faults
            .push(FaultInjection {
                status,
                remaining: count,
                retry_after_secs,
                mutations_only: true,
            });
    }

    /// Programs a one-shot auth failure wall: every request 401s until cleared.
    pub fn inject_persistent_fault(&self, status: u16) {
        self.state
            .lock()
            .expect("state")
            .faults
            .push(FaultInjection {
                status,
                remaining: u32::MAX,
                retry_after_secs: None,
                mutations_only: false,
            });
    }

    pub fn clear_faults(&self) {
        self.state.lock().expect("state").faults.clear();
    }
}

impl Drop for MockRaindropServer {
    fn drop(&mut self) {
        *self.shutdown.lock().expect("flag") = true;
        let _ = std::net::TcpStream::connect(self.base_url.trim_start_matches("http://"));
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

// ---------------------------------------------------------------------------
// HTTP plumbing — minimal blocking HTTP/1.1 for loopback tests
// ---------------------------------------------------------------------------

fn serve_connection(stream: std::net::TcpStream, state: Arc<Mutex<MockState>>) {
    stream.set_nonblocking(false).expect("blocking stream");
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .expect("read timeout");
    let mut stream = stream;
    let mut buf = Vec::new();
    let mut tmp = [0u8; 8192];
    // read until headers complete
    let header_end;
    loop {
        match stream.read(&mut tmp) {
            Ok(0) => return,
            Ok(n) => {
                buf.extend_from_slice(&tmp[..n]);
                if let Some(pos) = find_subsequence(&buf, b"\r\n\r\n") {
                    header_end = pos + 4;
                    break;
                }
                if buf.len() > 64 * 1024 {
                    return;
                }
            }
            Err(_) => return,
        }
    }
    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = head.lines();
    let Some(request_line) = lines.next() else {
        return;
    };
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("").to_string();
    let mut content_len = 0usize;
    let mut authorization = None;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            if key == "content-length" {
                content_len = v.trim().parse().unwrap_or(0);
            } else if key == "authorization" {
                authorization = Some(v.trim().to_string());
            }
        }
    }
    while buf.len() < header_end + content_len {
        match stream.read(&mut tmp) {
            Ok(0) => break,
            Ok(n) => buf.extend_from_slice(&tmp[..n]),
            Err(_) => break,
        }
    }
    let body = String::from_utf8_lossy(&buf[header_end..buf.len().min(header_end + content_len)])
        .to_string();

    let response = dispatch(&method, &path, &body, authorization.as_deref(), &state);
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn dispatch(
    method: &str,
    path: &str,
    body: &str,
    authorization: Option<&str>,
    state: &Arc<Mutex<MockState>>,
) -> String {
    let mut st = state.lock().expect("state");
    st.log
        .push((method.to_string(), path.to_string(), body.to_string()));

    // auth wall — any bearer at all passes; absence fails (the canary is irrelevant here)
    if authorization.is_none() {
        return json_response(
            401,
            r#"{"result":false,"errorMessage":"unauthorized"}"#,
            &[],
        );
    }

    // fault injection — consumed per matching request; mutation-only faults ignore reads
    let is_mutation = matches!(method, "POST" | "PUT" | "DELETE");
    let fault_applies = st
        .faults
        .first()
        .map(|f| !f.mutations_only || is_mutation)
        .unwrap_or(false);
    if fault_applies {
        let fault = st.faults.first_mut().expect("checked");
        fault.remaining = fault.remaining.saturating_sub(1);
        let status = fault.status;
        let retry = fault.retry_after_secs;
        if fault.remaining == 0 && fault.status != 0 {
            st.faults.remove(0);
        }
        let headers: Vec<(String, String)> = retry
            .map(|s| vec![("retry-after".to_string(), s.to_string())])
            .unwrap_or_default();
        return json_response(
            status,
            r#"{"result":false,"errorMessage":"injected fault"}"#,
            &headers,
        );
    }

    let (path_only, query) = path.split_once('?').unwrap_or((path, ""));
    let segments: Vec<&str> = path_only.trim_start_matches('/').split('/').collect();

    match (method, segments.as_slice()) {
        ("GET", ["user"]) => json_response(
            200,
            r#"{"result":true,"user":{"_id":1,"email":"mock@example.com","fullName":"Mock User"}}"#,
            &[],
        ),
        ("GET", ["collections"]) => {
            let roots: Vec<&MockCollection> = st
                .collections
                .values()
                .filter(|c| c.parent.is_none())
                .collect();
            json_response(200, &collections_envelope(&roots), &[])
        }
        ("GET", ["collections", "childrens"]) => {
            let children: Vec<&MockCollection> = st
                .collections
                .values()
                .filter(|c| c.parent.is_some())
                .collect();
            json_response(200, &collections_envelope(&children), &[])
        }
        ("POST", ["collection"]) => {
            let parsed: serde_json::Value = serde_json::from_str(body).unwrap_or_default();
            let title = parsed["title"].as_str().unwrap_or("untitled").to_string();
            let parent = parsed["parent"]["$id"].as_i64();
            st.tick();
            let id = st.next_collection_id;
            st.next_collection_id += 1;
            let col = MockCollection {
                id,
                title: title.clone(),
                parent,
            };
            st.collections.insert(id, col.clone());
            json_response(200, &collection_item_envelope(&col), &[])
        }
        ("PUT", ["collection", id_raw]) => {
            let Ok(id) = id_raw.parse::<i64>() else {
                return json_response(404, r#"{"result":false}"#, &[]);
            };
            let Some(col) = st.collections.get_mut(&id) else {
                return json_response(404, r#"{"result":false}"#, &[]);
            };
            let parsed: serde_json::Value = serde_json::from_str(body).unwrap_or_default();
            if let Some(t) = parsed["title"].as_str() {
                col.title = t.to_string();
            }
            if parsed.get("parent").is_some() {
                col.parent = parsed["parent"]["$id"].as_i64();
            }
            let col = col.clone();
            json_response(200, &collection_item_envelope(&col), &[])
        }
        ("DELETE", ["collection", id_raw]) => {
            let Ok(id) = id_raw.parse::<i64>() else {
                return json_response(404, r#"{"result":false}"#, &[]);
            };
            if st.collections.remove(&id).is_some() {
                // upstream semantics: orphaned raindrops fall to unsorted
                for bm in st.raindrops.values_mut() {
                    if bm.collection_id == id {
                        bm.collection_id = -1;
                    }
                }
                json_response(200, r#"{"result":true}"#, &[])
            } else {
                json_response(404, r#"{"result":false}"#, &[])
            }
        }
        ("GET", ["raindrops", id_raw]) => {
            let collection_id: i64 = id_raw.parse().unwrap_or(0);
            let params = parse_query(query);
            let page: u32 = params.get("page").and_then(|v| v.parse().ok()).unwrap_or(0);
            let perpage: u32 = params
                .get("perpage")
                .and_then(|v| v.parse().ok())
                .unwrap_or(50);
            let mut items: Vec<&MockBookmark> = match collection_id {
                0 => st.raindrops.values().filter(|b| !b.trashed).collect(),
                -99 => st.raindrops.values().filter(|b| b.trashed).collect(),
                other => st
                    .raindrops
                    .values()
                    .filter(|b| !b.trashed && b.collection_id == other)
                    .collect(),
            };
            // sort=-lastUpdate — newest first
            items.sort_by(|a, b| b.last_update.cmp(&a.last_update));
            let start = (page * perpage) as usize;
            let slice: Vec<&MockBookmark> = items
                .iter()
                .skip(start)
                .take(perpage as usize)
                .copied()
                .collect();
            json_response(200, &raindrops_envelope(&slice, items.len()), &[])
        }
        ("GET", ["raindrop", id_raw]) => {
            let Ok(id) = id_raw.parse::<i64>() else {
                return json_response(404, r#"{"result":false}"#, &[]);
            };
            match st.raindrops.get(&id) {
                Some(bm) => {
                    let bm = bm.clone();
                    json_response(200, &bookmark_item_envelope(&bm), &[])
                }
                None => json_response(404, r#"{"result":false}"#, &[]),
            }
        }
        ("POST", ["raindrop"]) => {
            let parsed: serde_json::Value = serde_json::from_str(body).unwrap_or_default();
            let now = st.tick();
            let id = st.next_raindrop_id;
            st.next_raindrop_id += 1;
            let bm = MockBookmark {
                id,
                title: parsed["title"].as_str().unwrap_or("").to_string(),
                link: parsed["link"].as_str().unwrap_or("").to_string(),
                excerpt: parsed["excerpt"].as_str().unwrap_or("").to_string(),
                note: parsed["note"].as_str().unwrap_or("").to_string(),
                important: parsed["important"].as_bool().unwrap_or(false),
                tags: parsed["tags"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(|t| t.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default(),
                collection_id: parsed["collection"]["$id"].as_i64().unwrap_or(-1),
                highlights: parse_highlights_in(&parsed, &mut st),
                created: now.clone(),
                last_update: now,
                trashed: false,
            };
            st.raindrops.insert(id, bm.clone());
            json_response(200, &bookmark_item_envelope(&bm), &[])
        }
        ("PUT", ["raindrop", id_raw]) => {
            let Ok(id) = id_raw.parse::<i64>() else {
                return json_response(404, r#"{"result":false}"#, &[]);
            };
            if !st.raindrops.contains_key(&id) {
                return json_response(404, r#"{"result":false}"#, &[]);
            }
            let parsed: serde_json::Value = serde_json::from_str(body).unwrap_or_default();
            let now = st.tick();
            let bm = st.raindrops.get_mut(&id).expect("checked");
            if let Some(t) = parsed["title"].as_str() {
                bm.title = t.to_string();
            }
            if let Some(l) = parsed["link"].as_str() {
                bm.link = l.to_string();
            }
            if let Some(n) = parsed["note"].as_str() {
                bm.note = n.to_string();
            }
            if let Some(imp) = parsed["important"].as_bool() {
                bm.important = imp;
            }
            if let Some(tags) = parsed["tags"].as_array() {
                bm.tags = tags
                    .iter()
                    .filter_map(|t| t.as_str().map(str::to_string))
                    .collect();
            }
            if let Some(col) = parsed["collection"]["$id"].as_i64() {
                bm.collection_id = col;
                // moving into a real collection or unsorted restores from trash upstream
                if col != -99 {
                    bm.trashed = false;
                }
            }
            // merge-by-id highlight semantics: entries with _id update or delete
            // (empty text), entries without create; unmentioned rows persist
            if let Some(arr) = parsed["highlights"].as_array() {
                for h in arr {
                    let hid = h["_id"].as_str().map(str::to_string);
                    let text = h["text"].as_str().unwrap_or("").to_string();
                    match hid {
                        Some(idstr) => {
                            if text.is_empty() {
                                bm.highlights.retain(|x| x.id != idstr);
                            } else if let Some(existing) =
                                bm.highlights.iter_mut().find(|x| x.id == idstr)
                            {
                                existing.text = text;
                                if let Some(c) = h["color"].as_str() {
                                    existing.color = Some(c.to_string());
                                }
                                if h.get("note").is_some() {
                                    existing.note = h["note"].as_str().map(str::to_string);
                                }
                            } else {
                                bm.highlights.push(MockHighlight {
                                    id: idstr,
                                    text,
                                    color: h["color"].as_str().map(str::to_string),
                                    note: h["note"].as_str().map(str::to_string),
                                    created: Some(now.clone()),
                                });
                            }
                        }
                        None => {
                            // id assignment must happen outside the bm borrow — staged
                            bm.highlights.push(MockHighlight {
                                id: "__pending__".to_string(),
                                text,
                                color: h["color"].as_str().map(str::to_string),
                                note: h["note"].as_str().map(str::to_string),
                                created: Some(now.clone()),
                            });
                        }
                    }
                }
            }
            bm.last_update = now;
            // assign ids for pending highlights
            let mut bm = bm.clone();
            for h in &mut bm.highlights {
                if h.id == "__pending__" {
                    h.id = format!("hl-{}", st.next_highlight_id);
                    st.next_highlight_id += 1;
                }
            }
            st.raindrops.insert(id, bm.clone());
            json_response(200, &bookmark_item_envelope(&bm), &[])
        }
        ("DELETE", ["raindrop", id_raw]) => {
            let Ok(id) = id_raw.parse::<i64>() else {
                return json_response(404, r#"{"result":false}"#, &[]);
            };
            let was_trashed = st.raindrops.get(&id).map(|bm| bm.trashed);
            match was_trashed {
                Some(true) => {
                    // second delete while in trash = permanent destruction (ADR-03)
                    st.raindrops.remove(&id);
                    json_response(200, r#"{"result":true}"#, &[])
                }
                Some(false) => {
                    let now = st.tick();
                    if let Some(bm) = st.raindrops.get_mut(&id) {
                        bm.trashed = true;
                        bm.last_update = now;
                    }
                    json_response(200, r#"{"result":true}"#, &[])
                }
                None => json_response(404, r#"{"result":false}"#, &[]),
            }
        }
        _ => json_response(
            404,
            r#"{"result":false,"errorMessage":"unknown route"}"#,
            &[],
        ),
    }
}

fn parse_highlights_in(parsed: &serde_json::Value, st: &mut MockState) -> Vec<MockHighlight> {
    let mut out = Vec::new();
    if let Some(arr) = parsed["highlights"].as_array() {
        for h in arr {
            let text = h["text"].as_str().unwrap_or("").to_string();
            if text.is_empty() {
                continue;
            }
            let id = h["_id"].as_str().map(str::to_string).unwrap_or_else(|| {
                let id = format!("hl-{}", st.next_highlight_id);
                st.next_highlight_id += 1;
                id
            });
            out.push(MockHighlight {
                id,
                text,
                color: h["color"].as_str().map(str::to_string),
                note: h["note"].as_str().map(str::to_string),
                created: None,
            });
        }
    }
    out
}

fn parse_query(query: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            out.insert(k.to_string(), v.to_string());
        }
    }
    out
}

fn collections_envelope(collections: &[&MockCollection]) -> String {
    let items: Vec<String> = collections.iter().map(|c| collection_json(c)).collect();
    format!(
        r#"{{"result":true,"items":[{}],"count":{}}}"#,
        items.join(","),
        items.len()
    )
}

fn collection_item_envelope(col: &MockCollection) -> String {
    format!(r#"{{"result":true,"item":{}}}"#, collection_json(col))
}

fn collection_json(col: &MockCollection) -> String {
    let parent_fragment = col
        .parent
        .map(|p| format!(r#","parent":{{"$id":{p}}}"#))
        .unwrap_or_default();
    format!(
        r#"{{"_id":{},"title":{}{}}}"#,
        col.id,
        json_str(&col.title),
        parent_fragment
    )
}

fn bookmark_json(bm: &MockBookmark) -> String {
    let highlights: Vec<String> = bm
        .highlights
        .iter()
        .map(|h| {
            let color = h
                .color
                .as_ref()
                .map(|c| format!(r#""color":{}"#, json_str(c)))
                .unwrap_or_default();
            let note = h
                .note
                .as_ref()
                .map(|n| format!(r#","note":{}"#, json_str(n)))
                .unwrap_or_default();
            format!(
                r#"{{"_id":{},"text":{}{}{}}}"#,
                json_str(&h.id),
                json_str(&h.text),
                if color.is_empty() {
                    color
                } else {
                    format!(",{}", color)
                },
                note
            )
        })
        .collect();
    let tags: Vec<String> = bm.tags.iter().map(|t| json_str(t)).collect();
    format!(
        r#"{{"_id":{},"title":{},"link":{},"excerpt":{},"note":{},"important":{},"tags":[{}],"collection":{{"$id":{}}},"highlights":[{}],"created":{},"lastUpdate":{}}}"#,
        bm.id,
        json_str(&bm.title),
        json_str(&bm.link),
        json_str(&bm.excerpt),
        json_str(&bm.note),
        bm.important,
        tags.join(","),
        bm.collection_id,
        highlights.join(","),
        json_str(&bm.created),
        json_str(&bm.last_update)
    )
}

fn raindrops_envelope(items: &[&MockBookmark], total: usize) -> String {
    let rendered: Vec<String> = items.iter().map(|b| bookmark_json(b)).collect();
    format!(
        r#"{{"result":true,"items":[{}],"count":{}}}"#,
        rendered.join(","),
        total
    )
}

fn bookmark_item_envelope(bm: &MockBookmark) -> String {
    format!(r#"{{"result":true,"item":{}}}"#, bookmark_json(bm))
}

fn json_str(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

fn json_response(status: u16, body: &str, extra_headers: &[(String, String)]) -> String {
    let mut response = format!(
        "HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\ncontent-length: {len}\r\nconnection: close\r\n",
        reason = match status {
            200 => "OK",
            204 => "No Content",
            400 => "Bad Request",
            401 => "Unauthorized",
            403 => "Forbidden",
            404 => "Not Found",
            429 => "Too Many Requests",
            500 => "Internal Server Error",
            503 => "Service Unavailable",
            _ => "Status",
        },
        len = body.len()
    );
    for (k, v) in extra_headers {
        response.push_str(&format!("{k}: {v}\r\n"));
    }
    response.push_str("\r\n");
    response.push_str(body);
    response
}
