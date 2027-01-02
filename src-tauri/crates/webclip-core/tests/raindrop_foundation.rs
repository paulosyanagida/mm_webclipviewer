//! Phase 5 Slice 5A: Raindrop sync foundation integration tests (REQ-SYNC-01/04,
//! ADR-01/02/03/04/08, 03-raindrop-sync-spec.md).
//!
//! Everything here is hermetic: a deterministic loopback HTTP server on `127.0.0.1`,
//! virtual clocks, and recording sleepers. No test ever contacts the real Raindrop
//! service, and no test may sleep on wall-clock time.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use webclip_core::raindrop::client::RaindropClient;
use webclip_core::raindrop::rate_limit::{
    Clock, ManualClock, RaindropHttpError, TokenBucket, outbox_backoff_secs, parse_retry_after,
};
use webclip_core::raindrop::token::{InMemoryTokenStore, SecretToken, TokenStore};
use webclip_core::raindrop::types::{
    HighlightColor, RAINDROP_NOTE_MAX_CHARS, RaindropBookmark, RaindropHighlight, RaindropRef,
};

// ---------------------------------------------------------------------------
// deterministic loopback mock server
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct RecordedRequest {
    method: String,
    path: String,
    authorization: Option<String>,
    body: String,
}

struct MockResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: String,
}

impl MockResponse {
    fn json(status: u16, body: &str) -> Self {
        Self {
            status,
            headers: vec![("content-type".into(), "application/json".into())],
            body: body.to_string(),
        }
    }

    fn with_header(mut self, key: &str, value: &str) -> Self {
        self.headers.push((key.into(), value.into()));
        self
    }
}

type Router = Arc<dyn Fn(&str, &str) -> Option<MockResponse> + Send + Sync>;

struct MockServer {
    base_url: String,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
    shutdown: Arc<Mutex<bool>>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl MockServer {
    /// Starts a mock server where `router` maps `(method, path-prefix)` to a response
    /// builder. The router is consulted per request inside a mutex — responses may be
    /// reprogrammed mid-test by using interior state in the closure.
    fn start(router: impl Fn(&str, &str) -> Option<MockResponse> + Send + Sync + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback mock");
        let port = listener.local_addr().expect("local addr").port();
        let requests: Arc<Mutex<Vec<RecordedRequest>>> = Arc::new(Mutex::new(Vec::new()));
        let shutdown = Arc::new(Mutex::new(false));
        let requests_worker = Arc::clone(&requests);
        let shutdown_worker = Arc::clone(&shutdown);
        let router: Router = Arc::new(move |m: &str, p: &str| router(m, p));
        let handle = std::thread::spawn(move || {
            listener
                .set_nonblocking(true)
                .expect("nonblocking listener");
            loop {
                if *shutdown_worker.lock().expect("shutdown flag") {
                    break;
                }
                match listener.accept() {
                    Ok((stream, _)) => {
                        let requests_conn = Arc::clone(&requests_worker);
                        let router_conn = Arc::clone(&router);
                        std::thread::spawn(move || {
                            handle_connection(stream, requests_conn, router_conn);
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
            requests,
            shutdown,
            handle: Some(handle),
        }
    }

    fn recorded(&self) -> Vec<RecordedRequest> {
        self.requests.lock().expect("requests log").clone()
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        *self.shutdown.lock().expect("shutdown flag") = true;
        // Nudge the listener loop out of its accept wait.
        let _ = std::net::TcpStream::connect(self.base_url.trim_start_matches("http://"));
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn handle_connection(
    stream: std::net::TcpStream,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
    router: Router,
) {
    // macOS/BSD accept() inherits the listener's nonblocking flag — force blocking
    // mode or reads fail intermittently with WouldBlock under parallel test load.
    stream.set_nonblocking(false).expect("blocking stream");
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .expect("read timeout");
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(clone) => clone,
        Err(_) => return,
    });
    let mut writer = stream;
    // One request per connection — the client is told `Connection: close`, so it
    // never pipelines. This keeps the mock fully deterministic.
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).is_err() || request_line.is_empty() {
        return;
    }
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("").to_string();
    let mut content_length = 0usize;
    let mut authorization = None;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).is_err() {
            return;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((key, value)) = trimmed.split_once(':') {
            let key_l = key.trim().to_ascii_lowercase();
            let value = value.trim();
            if key_l == "content-length" {
                content_length = value.parse().unwrap_or(0);
            } else if key_l == "authorization" {
                authorization = Some(value.to_string());
            }
        }
    }
    let mut body_bytes = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body_bytes).is_err() {
        return;
    }
    let recorded = RecordedRequest {
        method: method.clone(),
        path: path.clone(),
        authorization,
        body: String::from_utf8_lossy(&body_bytes).into_owned(),
    };
    requests
        .lock()
        .expect("requests log")
        .push(recorded.clone());
    let response = router(&method, &path).unwrap_or(MockResponse {
        status: 404,
        headers: vec![],
        body: "{\"result\":false}".to_string(),
    });
    let reason = match response.status {
        200 => "OK",
        201 => "Created",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "Status",
    };
    let mut head = format!(
        "HTTP/1.1 {} {}\r\ncontent-length: {}\r\nconnection: close\r\n",
        response.status,
        reason,
        response.body.len()
    );
    for (key, value) in &response.headers {
        head.push_str(&format!("{key}: {value}\r\n"));
    }
    head.push_str("\r\n");
    let _ = writer.write_all(head.as_bytes());
    let _ = writer.write_all(response.body.as_bytes());
    let _ = writer.flush();
}

const TEST_TOKEN: &str = "test-token-CANARY-9f8e7d6c5b";

fn test_token() -> SecretToken {
    SecretToken::new(TEST_TOKEN).expect("canary token is non-empty")
}

fn client_for(server: &MockServer) -> RaindropClient {
    client_for_with_clock(server, Arc::new(ManualClock::new()))
}

fn client_for_with_clock(server: &MockServer, clock: Arc<ManualClock>) -> RaindropClient {
    RaindropClient::new(&server.base_url, clock, Some(Box::new(|_| {})))
}

// ---------------------------------------------------------------------------
// 1-1: SecretToken / TokenStore
// ---------------------------------------------------------------------------

#[test]
fn secret_token_debug_and_display_are_redacted() {
    let token = test_token();
    assert_eq!(format!("{token:?}"), "[REDACTED]");
    assert_eq!(format!("{token}"), "[REDACTED]");
    let debug_blob = format!("{token:?}{token}");
    assert!(
        !debug_blob.contains(TEST_TOKEN),
        "no formatting path may ever disclose the secret"
    );
}

#[test]
fn secret_token_rejects_empty_and_whitespace() {
    assert!(SecretToken::new("").is_err());
    assert!(SecretToken::new("   ").is_err());
    assert!(SecretToken::new("\t\n ").is_err());
}

#[test]
fn secret_token_trims_surrounding_whitespace() {
    let token = SecretToken::new("  abc123  ").expect("trimmed token");
    assert_eq!(token.expose_secret(), "abc123");
}

#[test]
fn in_memory_token_store_roundtrip() {
    let store = InMemoryTokenStore::new();
    assert!(!store.has_token().expect("has_token"));
    assert!(store.get_token().expect("get").is_none());
    store.set_token(&test_token()).expect("set");
    assert!(store.has_token().expect("has_token"));
    assert_eq!(
        store
            .get_token()
            .expect("get")
            .expect("present")
            .expose_secret(),
        TEST_TOKEN
    );
    store.delete_token().expect("delete");
    assert!(!store.has_token().expect("has_token after delete"));
    // deleting twice is not an error
    store.delete_token().expect("idempotent delete");
}

// ---------------------------------------------------------------------------
// 1-2: schema validation (12 colors / notes)
// ---------------------------------------------------------------------------

#[test]
fn highlight_color_roundtrip_all_twelve() {
    let colors = [
        ("yellow", HighlightColor::Yellow),
        ("orange", HighlightColor::Orange),
        ("red", HighlightColor::Red),
        ("pink", HighlightColor::Pink),
        ("purple", HighlightColor::Purple),
        ("indigo", HighlightColor::Indigo),
        ("blue", HighlightColor::Blue),
        ("cyan", HighlightColor::Cyan),
        ("teal", HighlightColor::Teal),
        ("green", HighlightColor::Green),
        ("brown", HighlightColor::Brown),
        ("gray", HighlightColor::Gray),
    ];
    for (wire, variant) in colors {
        let parsed: HighlightColor = serde_json::from_str(&format!("\"{wire}\"")).expect("parse");
        assert_eq!(parsed, variant);
        assert_eq!(
            serde_json::to_string(&variant).expect("ser"),
            format!("\"{wire}\"")
        );
        assert_eq!(variant.as_str(), wire);
    }
}

#[test]
fn highlight_color_unknown_is_rejected_not_coerced() {
    // ADR-01 non-destructive guarantee: an unknown color must fail loudly — silently
    // mapping it to a neighbor color would be destructive data crushing.
    assert!(serde_json::from_str::<'_, HighlightColor>("\"magenta\"").is_err());
    assert!(serde_json::from_str::<'_, HighlightColor>("\"blueviolet\"").is_err());
    assert!(serde_json::from_str::<'_, HighlightColor>("\"\"").is_err());
}

#[test]
fn bookmark_highlight_note_roundtrip_preserves_unicode() {
    let bookmark = RaindropBookmark {
        id: 42,
        title: "題名".into(),
        link: "https://example.com/article".into(),
        excerpt: String::new(),
        note: "ブックマークメモ\n複数行".into(),
        important: true,
        tags: vec!["開発".into(), "rust".into()],
        collection: Some(RaindropRef { id: 555 }),
        highlights: vec![RaindropHighlight {
            id: Some("hl-1".into()),
            text: "引用テキスト".into(),
            color: Some(HighlightColor::Indigo),
            note: Some("引用内メモ".into()),
            created: Some("2026-01-01T00:00:00Z".into()),
        }],
        created: None,
        last_update: None,
    };
    let json = serde_json::to_string(&bookmark).expect("serialize");
    let back: RaindropBookmark = serde_json::from_str(&json).expect("deserialize");
    assert_eq!(back, bookmark, "full JSON round-trip must be lossless");
    assert_eq!(back.highlights[0].note.as_deref(), Some("引用内メモ"));
}

#[test]
fn note_max_chars_contract_constant() {
    assert_eq!(RAINDROP_NOTE_MAX_CHARS, 10_000);
}

// ---------------------------------------------------------------------------
// 1-2: token bucket & backoff (deterministic)
// ---------------------------------------------------------------------------

#[test]
fn token_bucket_allows_burst_then_throttles() {
    let clock = ManualClock::new();
    let mut bucket = TokenBucket::new(120, 10, clock.now_ms());
    // full burst of 10 fires immediately
    for _ in 0..10 {
        assert_eq!(bucket.acquire(clock.now_ms()), Duration::ZERO);
    }
    // 11th request must wait half a second (120/min → 500ms per token)
    let wait = bucket.acquire(clock.now_ms());
    assert_eq!(
        wait,
        Duration::from_millis(500),
        "one token deficit at 2/sec"
    );
    // the waiting request fires once its token materializes; because the token was
    // borrowed in advance, the NEXT request must wait a full interval of its own —
    // the bucket never mints a free token for the successor.
    clock.advance(wait);
    let second_wait = bucket.acquire(clock.now_ms());
    assert_eq!(second_wait, Duration::from_millis(500));
    // burst capacity refills after a quiet minute: 120 tokens/min → the full burst
    // of 10 is available again after 60s even though heavy borrowing happened.
    clock.advance(Duration::from_secs(60));
    assert_eq!(bucket.acquire(clock.now_ms()), Duration::ZERO);
}

#[test]
fn token_bucket_refill_is_capped_at_capacity() {
    let clock = ManualClock::new();
    let mut bucket = TokenBucket::new(120, 10, clock.now_ms());
    clock.advance(Duration::from_secs(3600));
    for _ in 0..10 {
        assert_eq!(bucket.acquire(clock.now_ms()), Duration::ZERO);
    }
    assert!(
        bucket.acquire(clock.now_ms()) > Duration::ZERO,
        "capacity cap: an idle hour must not mint more than one burst"
    );
}

#[test]
fn outbox_backoff_is_exponential_and_capped() {
    assert_eq!(outbox_backoff_secs(1), 30);
    assert_eq!(outbox_backoff_secs(2), 60);
    assert_eq!(outbox_backoff_secs(3), 120);
    assert_eq!(outbox_backoff_secs(4), 240);
    assert_eq!(outbox_backoff_secs(6), 960);
    assert_eq!(outbox_backoff_secs(7), 1920);
    assert_eq!(outbox_backoff_secs(8), 3600, "cap at one hour");
    assert_eq!(outbox_backoff_secs(20), 3600, "cap holds far out");
    assert_eq!(
        outbox_backoff_secs(0),
        30,
        "defensive: zero behaves as first attempt"
    );
}

#[test]
fn retry_after_parses_seconds_and_http_date() {
    assert_eq!(parse_retry_after("17", 1_000), Some(17));
    // Sun, 06 Nov 1994 08:49:37 GMT is unix 784111777
    assert_eq!(
        parse_retry_after("Sun, 06 Nov 1994 08:49:37 GMT", 784_111_700),
        Some(77)
    );
    // a date in the past clamps to zero rather than underflowing
    assert_eq!(
        parse_retry_after("Sun, 06 Nov 1994 08:49:37 GMT", 999_999_999),
        Some(0)
    );
    assert_eq!(parse_retry_after("garbage", 0), None);
}

// ---------------------------------------------------------------------------
// 1-2: client against the mock server
// ---------------------------------------------------------------------------

#[test]
fn get_user_sends_bearer_and_decodes_profile() {
    let server = MockServer::start(|method, path| {
        if method == "GET" && path == "/user" {
            Some(MockResponse::json(
                200,
                r#"{"result":true,"user":{"_id":7,"email":"user@example.com","fullName":"Test User"}}"#,
            ))
        } else {
            None
        }
    });
    let client = client_for(&server);
    let user = client.get_user(&test_token()).expect("user");
    assert_eq!(user.id, 7);
    assert_eq!(user.full_name, "Test User");
    let recorded = server.recorded();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].method, "GET");
    assert_eq!(
        recorded[0].authorization.as_deref(),
        Some(format!("Bearer {TEST_TOKEN}").as_str()),
        "the bearer header is the one deliberate use of the secret"
    );
}

#[test]
fn auth_failure_is_classified_and_never_leaks_the_token() {
    let server = MockServer::start(|_method, _path| {
        Some(MockResponse::json(
            401,
            r#"{"result":false,"errorMessage":"unauthorized"}"#,
        ))
    });
    let client = client_for(&server);
    let err = client.get_user(&test_token()).expect_err("must fail");
    assert!(
        matches!(err, RaindropHttpError::Auth { status: 401, .. }),
        "401 must classify as Auth, got {err:?}"
    );
    assert!(!err.is_retryable(), "auth failures are never retried");
    let rendered = format!("{err}{err:?}");
    assert!(
        !rendered.contains(TEST_TOKEN),
        "error text must never carry the token: {rendered}"
    );
}

/// A hostile or misconfigured upstream/proxy may echo request headers — including the
/// `Authorization` bearer — back inside an error body. The excerpt that feeds error
/// messages is upstream-controlled, so the client must scrub token material out of it
/// before classification: the spec's "not one byte in error strings" invariant holds
/// regardless of what the server reflects.
#[test]
fn error_text_is_scrubbed_even_when_the_upstream_echoes_the_token() {
    let server = MockServer::start(|_method, _path| {
        Some(MockResponse::json(
            401,
            &format!(r#"{{"result":false,"errorMessage":"bad token: {TEST_TOKEN} in request"}}"#),
        ))
    });
    let client = client_for(&server);
    let err = client.get_user(&test_token()).expect_err("must fail");
    let rendered = format!("{err}{err:?}");
    assert!(
        !rendered.contains(TEST_TOKEN),
        "upstream echo must be scrubbed from the error text: {rendered}"
    );
    assert!(
        rendered.contains("bad token:"),
        "benign body content survives the scrub so diagnostics stay useful: {rendered}"
    );
}

#[test]
fn rate_limited_429_is_retryable_with_retry_after() {
    let server = MockServer::start(|_method, _path| {
        Some(
            MockResponse::json(429, r#"{"result":false}"#)
                .with_header("retry-after", "23")
                .with_header("x-ratelimit-remaining", "0"),
        )
    });
    let client = client_for(&server);
    let err = client.get_user(&test_token()).expect_err("must fail");
    match err {
        RaindropHttpError::Retryable {
            retry_after_secs,
            status,
            ..
        } => {
            assert_eq!(retry_after_secs, Some(23));
            assert_eq!(status, Some(429));
        }
        other => panic!("429 must be Retryable, got {other:?}"),
    }
}

#[test]
fn server_error_503_is_retryable_and_404_is_not() {
    let server = MockServer::start(|_method, path| {
        if path == "/user" {
            Some(MockResponse::json(503, r#"{"result":false}"#))
        } else {
            Some(MockResponse::json(404, r#"{"result":false}"#))
        }
    });
    let client = client_for(&server);
    let err503 = client.get_user(&test_token()).expect_err("503");
    assert!(err503.is_retryable(), "5xx is retryable");
    assert_eq!(
        err503.retry_after_secs(),
        None,
        "no Retry-After header → None"
    );
    let err404 = client
        .delete_raindrop(&test_token(), 999_999)
        .expect_err("404");
    assert!(!err404.is_retryable(), "404 is a hard client error");
    assert!(
        matches!(err404, RaindropHttpError::Client { status: 404, .. }),
        "404 classification"
    );
}

#[test]
fn transport_failure_is_retryable_without_status() {
    // nothing listens on this port — a connection-refused transport error
    let client = RaindropClient::new(
        "http://127.0.0.1:1",
        Arc::new(ManualClock::new()),
        Some(Box::new(|_| {})),
    );
    let err = client.get_user(&test_token()).expect_err("must fail");
    match err {
        RaindropHttpError::Retryable { status, .. } => assert_eq!(status, None),
        other => panic!("transport failure must be retryable, got {other:?}"),
    }
}

#[test]
fn highlights_roundtrip_through_wire_create_and_readback() {
    let canonical_body = r#"{"result":true,"item":{"_id":1001,"title":"t","link":"https://a.example/","note":"bm-note","important":false,"tags":[],"highlights":[{"_id":"h1","text":"quoted","color":"indigo","note":"hl-note"}]}}"#;
    let server = MockServer::start(move |method, path| {
        if method == "POST" && path == "/raindrop" {
            Some(MockResponse::json(200, canonical_body))
        } else {
            None
        }
    });
    let client = client_for(&server);
    let outgoing = RaindropBookmark {
        id: 0,
        title: "t".into(),
        link: "https://a.example/".into(),
        excerpt: String::new(),
        note: "bm-note".into(),
        important: false,
        tags: vec![],
        collection: None,
        highlights: vec![RaindropHighlight {
            id: None,
            text: "quoted".into(),
            color: Some(HighlightColor::Indigo),
            note: Some("hl-note".into()),
            created: None,
        }],
        created: None,
        last_update: None,
    };
    let created = client
        .create_raindrop(&test_token(), &outgoing)
        .expect("created");
    assert_eq!(created.id, 1001);
    assert_eq!(created.highlights[0].color, Some(HighlightColor::Indigo));
    assert_eq!(created.highlights[0].note.as_deref(), Some("hl-note"));
    let recorded = server.recorded();
    let sent: serde_json::Value = serde_json::from_str(&recorded[0].body).expect("sent json");
    assert_eq!(sent["highlights"][0]["color"], "indigo");
    assert_eq!(sent["highlights"][0]["note"], "hl-note");
    assert_eq!(sent["note"], "bm-note");
}

#[test]
fn unknown_inbound_color_fails_validation_loudly() {
    let server = MockServer::start(|method, path| {
        if method == "GET" && path.starts_with("/raindrops/") {
            Some(MockResponse::json(
                200,
                r#"{"result":true,"items":[{"_id":1,"highlights":[{"_id":"h","text":"x","color":"magenta"}]}],"count":1}"#,
            ))
        } else {
            None
        }
    });
    let client = client_for(&server);
    let err = client
        .list_raindrops(&test_token(), 0, 0, 50, None, None)
        .expect_err("unknown color must surface as a validation failure");
    assert!(
        matches!(err, RaindropHttpError::InvalidPayload { .. }),
        "strict boundary, got {err:?}"
    );
}

#[test]
fn list_raindrops_builds_paged_query() {
    let server = MockServer::start(|method, path| {
        if method == "GET" && path.starts_with("/raindrops/-99") {
            Some(MockResponse::json(
                200,
                r#"{"result":true,"items":[],"count":0}"#,
            ))
        } else {
            None
        }
    });
    let client = client_for(&server);
    let items = client
        .list_raindrops(
            &test_token(),
            -99,
            3,
            50,
            Some("-lastUpdate"),
            Some("foo bar"),
        )
        .expect("items");
    assert!(items.is_empty());
    let recorded = server.recorded();
    assert!(
        recorded[0].path.contains("page=3"),
        "paging propagates: {}",
        recorded[0].path
    );
    assert!(recorded[0].path.contains("perpage=50"));
    assert!(recorded[0].path.contains("sort=-lastUpdate"), "sort param");
    assert!(
        recorded[0].path.contains("search=foo%20bar"),
        "search is percent-encoded: {}",
        recorded[0].path
    );
}

#[test]
fn throttle_defers_requests_through_injected_sleeper() {
    let clock = Arc::new(ManualClock::new());
    let sleeps: Arc<Mutex<Vec<Duration>>> = Arc::new(Mutex::new(Vec::new()));
    let sleeps_injected = Arc::clone(&sleeps);
    let server = MockServer::start(|method, path| {
        if method == "GET" && path == "/user" {
            Some(MockResponse::json(
                200,
                r#"{"result":true,"user":{"_id":1}}"#,
            ))
        } else {
            None
        }
    });
    let client = RaindropClient::new(
        &server.base_url,
        clock.clone(),
        Some(Box::new(move |d: Duration| {
            // virtual time travel: the sleeper advances the manual clock instead of sleeping
            clock.advance(d);
            sleeps_injected.lock().expect("sleeps").push(d);
        })),
    );
    // burst capacity is 10 — fire 12 requests; the 11th and 12th must throttle
    for _ in 0..12 {
        client.get_user(&test_token()).expect("user");
    }
    let recorded_sleeps = sleeps.lock().expect("sleeps");
    assert_eq!(
        recorded_sleeps.len(),
        2,
        "exactly the over-burst requests wait"
    );
    assert!(
        recorded_sleeps
            .iter()
            .all(|d| *d == Duration::from_millis(500)),
        "120/min → 500ms per token: {recorded_sleeps:?}"
    );
    assert_eq!(
        server.recorded().len(),
        12,
        "every request eventually fired"
    );
}

// ---------------------------------------------------------------------------
// Final-fix-round Block 1: envelope rigor, rate-reset parsing, scrub ordering, create payload
// ---------------------------------------------------------------------------

/// HTTP 200 with `result: false` is an upstream failure signal, never a success —
/// every endpoint must reject it as InvalidPayload even when the payload itself
/// would otherwise deserialize cleanly.
#[test]
fn result_false_is_rejected_on_every_endpoint() {
    // list endpoints: result:false WITH otherwise-valid items present
    let server = MockServer::start(|method, path| {
        if method == "GET" && path.starts_with("/raindrops/") {
            Some(MockResponse::json(
                200,
                r#"{"result":false,"items":[{"_id":1,"title":"t","link":"https://a/"}],"count":1}"#,
            ))
        } else if method == "GET" && path == "/collections" {
            Some(MockResponse::json(
                200,
                r#"{"result":false,"items":[{"_id":1,"title":"c"}],"count":1}"#,
            ))
        } else if method == "GET" && path == "/user" {
            Some(MockResponse::json(
                200,
                r#"{"result":false,"user":{"_id":1,"email":"e@x.com","fullName":"F"}}"#,
            ))
        } else if method == "POST" && path == "/raindrop" {
            Some(MockResponse::json(
                200,
                r#"{"result":false,"item":{"_id":1,"title":"t","link":"https://a/"}}"#,
            ))
        } else if method == "DELETE" {
            Some(MockResponse::json(200, r#"{"result":false}"#))
        } else {
            None
        }
    });
    let client = client_for(&server);
    let token = test_token();

    let err = client
        .list_raindrops(&token, 0, 0, 50, None, None)
        .expect_err("raindrops result:false must fail");
    assert!(
        matches!(err, RaindropHttpError::InvalidPayload { .. }),
        "list_raindrops: {err:?}"
    );
    let err = client
        .list_collections(&token)
        .expect_err("collections result:false must fail");
    assert!(
        matches!(err, RaindropHttpError::InvalidPayload { .. }),
        "list_collections: {err:?}"
    );
    let err = client
        .get_user(&token)
        .expect_err("user result:false must fail");
    assert!(
        matches!(err, RaindropHttpError::InvalidPayload { .. }),
        "get_user: {err:?}"
    );
    let bookmark = RaindropBookmark {
        id: 0,
        title: "t".into(),
        link: "https://a/".into(),
        excerpt: String::new(),
        note: String::new(),
        important: false,
        tags: vec![],
        collection: None,
        highlights: vec![],
        created: None,
        last_update: None,
    };
    let err = client
        .create_raindrop(&token, &bookmark)
        .expect_err("create result:false must fail");
    assert!(
        matches!(err, RaindropHttpError::InvalidPayload { .. }),
        "create_raindrop: {err:?}"
    );
    let err = client
        .delete_raindrop(&token, 1)
        .expect_err("delete result:false must fail");
    assert!(
        matches!(err, RaindropHttpError::InvalidPayload { .. }),
        "delete_raindrop: {err:?}"
    );
}

/// `X-RateLimit-Reset` is a UTC epoch-seconds timestamp per Raindrop docs — the retry
/// delay is the delta from now, never the raw epoch value (~1.7 billion seconds).
#[test]
fn ratelimit_reset_epoch_is_converted_to_delta_seconds() {
    let now = unix_now_secs_for_test();
    let server = MockServer::start(move |_method, _path| {
        Some(
            MockResponse::json(429, r#"{"result":false}"#)
                .with_header("x-ratelimit-reset", &format!("{}", now + 45)),
        )
    });
    let client = client_for(&server);
    let err = client.get_user(&test_token()).expect_err("429 must fail");
    let delay = err.retry_after_secs().expect("retryable delay");
    assert!(
        (5..=60).contains(&delay),
        "epoch reset must become a delta in a sane range, not the raw epoch: {delay}"
    );
}

fn unix_now_secs_for_test() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// When truncation happens BEFORE scrubbing, a token straddling the 240-char cut is
/// clipped mid-secret: the full-token replace then misses and the leading fragment
/// leaks. Scrubbing must run on the untruncated text first.
#[test]
fn truncation_boundary_never_leaks_a_token_fragment() {
    // pad so the token starts at 236 — the 240-char cut slices it after 4 chars
    let pad = "A".repeat(236);
    let body = format!(r#"{{"result":false,"errorMessage":"{pad}{TEST_TOKEN}"}}"#);
    let server = MockServer::start(move |_method, _path| Some(MockResponse::json(500, &body)));
    let client = client_for(&server);
    let err = client.get_user(&test_token()).expect_err("500 must fail");
    let rendered = format!("{err}{err:?}");
    assert!(
        !rendered.contains(TEST_TOKEN),
        "full token absent: {rendered}"
    );
    // the leading fragment of the token must not survive either — check prefixes
    // of increasing length that would straddle the cut
    for prefix_len in [4usize, 8, 12] {
        let prefix = &TEST_TOKEN[..prefix_len];
        assert!(
            !rendered.contains(prefix),
            "token fragment of len {prefix_len} must not survive truncation: {rendered}"
        );
    }
}

/// Serde/ureq parse errors can echo the offending input. A 2xx response whose body
/// is broken JSON embedding the token must not leak it through the parse error text.
#[test]
fn invalid_json_body_never_leaks_token_through_parse_errors() {
    let body = format!(r#"{{"result":true,"user":{{{{ broken {TEST_TOKEN} "#);
    let server = MockServer::start(move |_method, _path| Some(MockResponse::json(200, &body)));
    let client = client_for(&server);
    let err = client
        .get_user(&test_token())
        .expect_err("broken json must fail");
    assert!(
        matches!(err, RaindropHttpError::InvalidPayload { .. }),
        "broken json classifies as InvalidPayload: {err:?}"
    );
    let rendered = format!("{err}{err:?}");
    assert!(
        !rendered.contains(TEST_TOKEN),
        "parse error text must never carry the token: {rendered}"
    );
}

/// `POST /raindrop` creates server-side ids — sending `"_id": 0` is at best ignored
/// and at worst rejected/misinterpreted upstream. The create payload must omit it.
#[test]
fn create_raindrop_omits_the_id_key() {
    let server = MockServer::start(|method, path| {
        if method == "POST" && path == "/raindrop" {
            Some(MockResponse::json(
                200,
                r#"{"result":true,"item":{"_id":42,"title":"t","link":"https://a/"}}"#,
            ))
        } else {
            None
        }
    });
    let client = client_for(&server);
    let bookmark = RaindropBookmark {
        id: 0,
        title: "t".into(),
        link: "https://a/".into(),
        excerpt: String::new(),
        note: String::new(),
        important: false,
        tags: vec![],
        collection: None,
        highlights: vec![],
        created: None,
        last_update: None,
    };
    client
        .create_raindrop(&test_token(), &bookmark)
        .expect("create succeeds");
    let recorded = server.recorded();
    let create = recorded
        .iter()
        .find(|r| r.method == "POST")
        .expect("create request recorded");
    let body: serde_json::Value = serde_json::from_str(&create.body).expect("request json");
    assert!(
        body.get("_id").is_none(),
        "create payload must not carry _id: {}",
        create.body
    );
}

/// delete endpoints accept 204/empty-body success but must validate JSON bodies when
/// present — a result:false body is an upstream failure, not a deletion.
#[test]
fn delete_accepts_empty_success_but_rejects_result_false() {
    let server = MockServer::start(|method, _path| {
        if method == "DELETE" {
            Some(MockResponse::json(200, r#"{"result":true}"#))
        } else {
            None
        }
    });
    let client = client_for(&server);
    client
        .delete_raindrop(&test_token(), 7)
        .expect("result:true delete succeeds");

    let server204 = MockServer::start(|method, _path| {
        if method == "DELETE" {
            Some(MockResponse {
                status: 204,
                headers: vec![],
                body: String::new(),
            })
        } else {
            None
        }
    });
    let client204 = client_for(&server204);
    client204
        .delete_raindrop(&test_token(), 7)
        .expect("204 empty delete succeeds");
}

/// Control characters in a token are a header-injection vector: `\r\n` inside the
/// bearer value would let a hostile clipboard smuggle extra headers into every
/// request. Construction rejects them with a content-free static error.
#[test]
fn secret_token_rejects_control_characters_without_echoing() {
    for hostile in ["abc\ndef", "abc\r\nX-Inject: 1", "abc\0def", "abc\x0Bdef"] {
        let err = SecretToken::new(hostile).expect_err("control chars rejected");
        let rendered = format!("{err}{err:?}");
        assert!(
            !rendered.contains("abc"),
            "error never carries token content: {rendered}"
        );
    }
    // control: ordinary bearer characters still construct fine
    assert!(SecretToken::new("valid-token-0123456789").is_ok());
}
