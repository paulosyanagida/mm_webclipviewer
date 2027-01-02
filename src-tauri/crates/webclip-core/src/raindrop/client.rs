//! Typed Raindrop REST v1 client (03-raindrop-sync-spec.md §1/§3, REQ-SYNC-04).
//!
//! Hard guarantees:
//! - `base_url` is injectable — production default is the real API, tests point at a
//!   loopback mock. No code path in this crate ever contacts the real service in tests.
//! - The bearer token is only ever consumed inside [`RaindropClient::authorized`],
//!   which builds the `Authorization` header in-place. Error values, logs, and debug
//!   output never carry token material.
//! - Rate control is enforced client-side through the injected [`Clock`]-driven
//!   [`TokenBucket`]; waits are spent through an injectable sleeper so tests are
//!   deterministic and never actually sleep.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::rate_limit::{
    Clock, RaindropHttpError, SystemClock, TokenBucket, parse_ratelimit_reset, parse_retry_after,
    truncate_excerpt,
};
use super::token::SecretToken;
use super::types::{
    EnvelopeResult, ItemEnvelope, ItemsEnvelope, RaindropBookmark, RaindropCollection,
    RaindropUser, ResultOnlyEnvelope, UserEnvelope,
};

pub const DEFAULT_BASE_URL: &str = "https://api.raindrop.io/rest/v1";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const USER_AGENT: &str = concat!("mm_webclipviewer/", env!("CARGO_PKG_VERSION"));

type SleepFn = Box<dyn Fn(Duration) + Send + Sync>;

/// Synchronous typed client. One instance per sync-engine session; the bucket state is
/// shared across clones of the internal agent by design (rate limiting is per-token).
pub struct RaindropClient {
    base_url: String,
    agent: ureq::Agent,
    clock: Arc<dyn Clock>,
    bucket: Mutex<TokenBucket>,
    sleeper: SleepFn,
}

impl RaindropClient {
    /// Production constructor: real API endpoint, system clock, real sleeps.
    pub fn production() -> Self {
        Self::new(DEFAULT_BASE_URL, Arc::new(SystemClock::new()), None)
    }

    /// Fully injectable constructor. `sleeper` defaults to `std::thread::sleep`.
    pub fn new(base_url: &str, clock: Arc<dyn Clock>, sleeper: Option<SleepFn>) -> Self {
        let now = clock.now_ms();
        let config = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .timeout_global(Some(REQUEST_TIMEOUT))
            .user_agent(USER_AGENT)
            .build();
        Self {
            base_url: base_url.trim_end_matches('/').to_string(),
            agent: ureq::Agent::new_with_config(config),
            clock,
            bucket: Mutex::new(TokenBucket::raindrop_default(now)),
            sleeper: sleeper.unwrap_or_else(|| Box::new(std::thread::sleep)),
        }
    }

    /// Blocks (really or virtually) until the token bucket permits one more request.
    fn throttle(&self) {
        let wait = {
            let mut bucket = self.bucket.lock().expect("rate bucket poisoned");
            bucket.acquire(self.clock.now_ms())
        };
        if !wait.is_zero() {
            (self.sleeper)(wait);
        }
    }

    fn url(&self, path: &str) -> String {
        format!("{}/{}", self.base_url, path.trim_start_matches('/'))
    }

    /// Replaces every occurrence of the secret value with the redaction marker. Applied
    /// to all upstream-controlled text before it can reach errors, logs, or persistent
    /// stores. Over-redaction of a pathologically short token is safe-direction; the
    /// reverse (under-redaction) is the failure mode this exists to prevent.
    fn scrub_secret(raw: &str, token: &SecretToken) -> String {
        let secret = token.expose_secret();
        if secret.is_empty() || !raw.contains(secret) {
            return raw.to_string();
        }
        raw.replace(secret, "[REDACTED]")
    }

    /// The ONLY place the secret is exposed: building the per-request header value.
    /// The constructed header value is never stored, logged, or returned.
    fn authorize<B>(&self, builder: B, token: &SecretToken) -> B
    where
        B: Authorizable,
    {
        builder.with_header(
            "Authorization",
            &format!("Bearer {}", token.expose_secret()),
        )
    }

    /// Executes one request lifecycle: throttle → send → classify. Non-2xx responses
    /// are mapped to typed errors; response bodies are decoded at the type boundary.
    /// Every upstream-controlled byte that can reach an error message is scrubbed of
    /// token material first — error pages of misbehaving proxies may echo request
    /// headers, and the "not one byte" invariant is unconditional (REQ-SYNC-01).
    fn execute(
        &self,
        token: &SecretToken,
        send: impl FnOnce() -> Result<ureq::http::Response<ureq::Body>, ureq::Error>,
    ) -> Result<ureq::http::Response<ureq::Body>, RaindropHttpError> {
        self.throttle();
        let response = send().map_err(|err| {
            // scrub BEFORE truncating: a secret straddling the truncation boundary would
            // otherwise survive as a leading fragment the full-token replace can no
            // longer match (REQ-SYNC-01 — not one byte, not even a partial one).
            RaindropHttpError::transport(truncate_excerpt(&Self::scrub_secret(
                &err.to_string(),
                token,
            )))
        })?;
        let status = response.status().as_u16();
        if (200..300).contains(&status) {
            return Ok(response);
        }
        let retry_after = response
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| parse_retry_after(v, unix_now_secs()));
        let ratelimit_reset = response
            .headers()
            .get("x-ratelimit-reset")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| parse_ratelimit_reset(v, unix_now_secs()));
        let body_excerpt = {
            let mut resp = response;
            resp.body_mut().read_to_string().unwrap_or_default()
        };
        let body_excerpt = Self::scrub_secret(&body_excerpt, token);
        Err(RaindropHttpError::from_status(
            status,
            retry_after,
            ratelimit_reset,
            &body_excerpt,
        ))
    }

    // ——— typed endpoints (03-raindrop-sync-spec.md §1) ———

    /// `GET /user` — connectivity check and minimal profile (never echoes credentials).
    pub fn get_user(&self, token: &SecretToken) -> Result<RaindropUser, RaindropHttpError> {
        let url = self.url("/user");
        let response =
            self.execute(token, || self.authorize(self.agent.get(&url), token).call())?;
        decode_envelope(response, token, |env: UserEnvelope| env.user)
    }

    /// `GET /collections` — top-level collections.
    pub fn list_collections(
        &self,
        token: &SecretToken,
    ) -> Result<Vec<RaindropCollection>, RaindropHttpError> {
        let url = self.url("/collections");
        let response =
            self.execute(token, || self.authorize(self.agent.get(&url), token).call())?;
        decode_envelope(response, token, |env: ItemsEnvelope<RaindropCollection>| {
            Some(env.items)
        })
    }

    /// `GET /collections/childrens` — nested child collections.
    pub fn list_collection_children(
        &self,
        token: &SecretToken,
    ) -> Result<Vec<RaindropCollection>, RaindropHttpError> {
        let url = self.url("/collections/childrens");
        let response =
            self.execute(token, || self.authorize(self.agent.get(&url), token).call())?;
        decode_envelope(response, token, |env: ItemsEnvelope<RaindropCollection>| {
            Some(env.items)
        })
    }

    /// `POST /collection` — create; returns the created collection id.
    pub fn create_collection(
        &self,
        token: &SecretToken,
        title: &str,
        parent_id: Option<i64>,
    ) -> Result<RaindropCollection, RaindropHttpError> {
        #[derive(serde::Serialize)]
        struct NewCollection<'a> {
            title: &'a str,
            #[serde(skip_serializing_if = "Option::is_none")]
            parent: Option<super::types::RaindropRef>,
        }
        let payload = NewCollection {
            title,
            parent: parent_id.map(|id| super::types::RaindropRef { id }),
        };
        let url = self.url("/collection");
        let response = self.execute(token, || {
            self.authorize(self.agent.post(&url), token)
                .send_json(&payload)
        })?;
        decode_envelope(response, token, |env: ItemEnvelope<RaindropCollection>| {
            env.item
        })
    }

    /// `PUT /collection/{id}` — rename/reparent.
    pub fn update_collection(
        &self,
        token: &SecretToken,
        id: i64,
        title: &str,
        parent_id: Option<i64>,
    ) -> Result<RaindropCollection, RaindropHttpError> {
        #[derive(serde::Serialize)]
        struct UpdateCollection<'a> {
            title: &'a str,
            #[serde(skip_serializing_if = "Option::is_none")]
            parent: Option<super::types::RaindropRef>,
        }
        let payload = UpdateCollection {
            title,
            parent: parent_id.map(|pid| super::types::RaindropRef { id: pid }),
        };
        let url = self.url(&format!("/collection/{id}"));
        let response = self.execute(token, || {
            self.authorize(self.agent.put(&url), token)
                .send_json(&payload)
        })?;
        decode_envelope(response, token, |env: ItemEnvelope<RaindropCollection>| {
            env.item
        })
    }

    /// `DELETE /collection/{id}` — removal; bookmarks fall back to Unsorted upstream.
    pub fn delete_collection(&self, token: &SecretToken, id: i64) -> Result<(), RaindropHttpError> {
        let url = self.url(&format!("/collection/{id}"));
        let response = self.execute(token, || {
            self.authorize(self.agent.delete(&url), token).call()
        })?;
        validate_delete_response(response, token)
    }

    /// `GET /raindrops/{collection_id}` — paged listing. `sort` is typically
    /// `-lastUpdate` for delta pulls; `search` is passed through verbatim.
    pub fn list_raindrops(
        &self,
        token: &SecretToken,
        collection_id: i64,
        page: u32,
        perpage: u32,
        sort: Option<&str>,
        search: Option<&str>,
    ) -> Result<Vec<RaindropBookmark>, RaindropHttpError> {
        let mut url = format!(
            "{}?page={}&perpage={}",
            self.url(&format!("/raindrops/{collection_id}")),
            page,
            perpage.min(50)
        );
        if let Some(sort) = sort {
            url.push_str(&format!("&sort={}", urlencoding_encode(sort)));
        }
        if let Some(search) = search {
            url.push_str(&format!("&search={}", urlencoding_encode(search)));
        }
        let response =
            self.execute(token, || self.authorize(self.agent.get(&url), token).call())?;
        decode_envelope(response, token, |env: ItemsEnvelope<RaindropBookmark>| {
            Some(env.items)
        })
    }

    /// `GET /raindrop/{id}` — fetch a single bookmark. Used by conflict resolution,
    /// where the freshest remote truth must be re-read rather than trusting the
    /// display-grade witnesses recorded at conflict-creation time.
    pub fn get_raindrop(
        &self,
        token: &SecretToken,
        id: i64,
    ) -> Result<RaindropBookmark, RaindropHttpError> {
        let url = self.url(&format!("/raindrop/{id}"));
        let response =
            self.execute(token, || self.authorize(self.agent.get(&url), token).call())?;
        decode_envelope(response, token, |env: ItemEnvelope<RaindropBookmark>| {
            env.item
        })
    }

    /// `POST /raindrop` — create a bookmark.
    pub fn create_raindrop(
        &self,
        token: &SecretToken,
        bookmark: &RaindropBookmark,
    ) -> Result<RaindropBookmark, RaindropHttpError> {
        let value = serde_json::to_value(bookmark).unwrap_or_default();
        self.create_raindrop_value(token, &value)
    }

    /// Value-shaped create — the sync engine strips conflict-quarantined fields out of
    /// the payload object, which the typed shape cannot represent.
    pub fn create_raindrop_value(
        &self,
        token: &SecretToken,
        payload: &serde_json::Value,
    ) -> Result<RaindropBookmark, RaindropHttpError> {
        let url = self.url("/raindrop");
        let response = self.execute(token, || {
            self.authorize(self.agent.post(&url), token)
                .send_json(payload)
        })?;
        decode_envelope(response, token, |env: ItemEnvelope<RaindropBookmark>| {
            env.item
        })
    }

    /// `PUT /raindrop/{id}` — update fields, restore-from-trash, or rewrite highlights.
    pub fn update_raindrop(
        &self,
        token: &SecretToken,
        id: i64,
        bookmark: &RaindropBookmark,
    ) -> Result<RaindropBookmark, RaindropHttpError> {
        let value = serde_json::to_value(bookmark).unwrap_or_default();
        self.update_raindrop_value(token, id, &value)
    }

    /// Value-shaped update — partial-field payloads for conflict-quarantined pushes.
    /// Upstream PUT semantics are field-merge: absent keys remain untouched.
    pub fn update_raindrop_value(
        &self,
        token: &SecretToken,
        id: i64,
        payload: &serde_json::Value,
    ) -> Result<RaindropBookmark, RaindropHttpError> {
        let url = self.url(&format!("/raindrop/{id}"));
        let response = self.execute(token, || {
            self.authorize(self.agent.put(&url), token)
                .send_json(payload)
        })?;
        decode_envelope(response, token, |env: ItemEnvelope<RaindropBookmark>| {
            env.item
        })
    }

    /// ADR-03 permanent deletion: deleting a raindrop that already sits in Trash `-99`
    /// removes it permanently upstream. Callers orchestrate the two-step (ensure-trash
    /// then delete-again); 404s surface through the standard classification so the
    /// engine can treat them as idempotent success.
    pub fn purge_raindrop(&self, token: &SecretToken, id: i64) -> Result<(), RaindropHttpError> {
        self.delete_raindrop(token, id)
    }

    /// `DELETE /raindrop/{id}` — moves the bookmark to Trash (`-99`). When invoked on a
    /// bookmark already inside Trash, Raindrop permanently destroys it (ADR-03); the
    /// distinction is the caller's responsibility, not hidden here.
    pub fn delete_raindrop(&self, token: &SecretToken, id: i64) -> Result<(), RaindropHttpError> {
        let url = self.url(&format!("/raindrop/{id}"));
        let response = self.execute(token, || {
            self.authorize(self.agent.delete(&url), token).call()
        })?;
        validate_delete_response(response, token)
    }
}

/// Header-injection seam that keeps token handling generic over ureq's typed builders
/// (`WithBody`/`WithoutBody` are distinct types).
pub trait Authorizable {
    fn with_header(self, key: &str, value: &str) -> Self;
}

impl<Scope> Authorizable for ureq::RequestBuilder<Scope> {
    fn with_header(self, key: &str, value: &str) -> Self {
        self.header(key, value)
    }
}

/// Decodes a 2xx response body into the expected envelope, treating both transport
/// JSON errors and `result: false`/`item: null` as boundary validation failures.
fn decode_envelope<T, E, F>(
    mut response: ureq::http::Response<ureq::Body>,
    token: &SecretToken,
    extract: F,
) -> Result<T, RaindropHttpError>
where
    E: serde::de::DeserializeOwned + EnvelopeResult,
    F: FnOnce(E) -> Option<T>,
{
    let body = response.body_mut().read_to_string().map_err(|err| {
        RaindropHttpError::transport(truncate_excerpt(&scrub_secret_free(
            &err.to_string(),
            token,
        )))
    })?;
    // Parse-error text is upstream-influenced input territory: scrub before truncate so
    // neither the whole secret nor a truncation fragment can escape through it.
    let env: E = serde_json::from_str(&body).map_err(|err| RaindropHttpError::InvalidPayload {
        message: truncate_excerpt(&scrub_secret_free(&err.to_string(), token)),
    })?;
    // `result: false` on HTTP 200 is an upstream failure signal — never a success,
    // even when the payload itself would otherwise deserialize cleanly.
    if !env.envelope_result() {
        return Err(RaindropHttpError::InvalidPayload {
            message: "envelope carried result=false".to_string(),
        });
    }
    extract(env).ok_or_else(|| RaindropHttpError::InvalidPayload {
        message: "envelope missing expected payload".to_string(),
    })
}

/// Free-function sibling of the client method so module-level helpers share one
/// implementation of the scrub invariant.
fn scrub_secret_free(raw: &str, token: &SecretToken) -> String {
    let secret = token.expose_secret();
    if secret.is_empty() || !raw.contains(secret) {
        return raw.to_string();
    }
    raw.replace(secret, "[REDACTED]")
}

/// Validates a delete response: 204/empty means clean success; a JSON body must carry
/// `result: true` — upstream failure flags or malformed JSON are never a deletion.
fn validate_delete_response(
    mut response: ureq::http::Response<ureq::Body>,
    token: &SecretToken,
) -> Result<(), RaindropHttpError> {
    if response.status().as_u16() == 204 {
        return Ok(());
    }
    let body = response.body_mut().read_to_string().map_err(|err| {
        RaindropHttpError::transport(truncate_excerpt(&scrub_secret_free(
            &err.to_string(),
            token,
        )))
    })?;
    if body.trim().is_empty() {
        return Ok(());
    }
    let probe: ResultOnlyEnvelope =
        serde_json::from_str(&body).map_err(|err| RaindropHttpError::InvalidPayload {
            message: truncate_excerpt(&scrub_secret_free(&err.to_string(), token)),
        })?;
    if probe.result {
        Ok(())
    } else {
        Err(RaindropHttpError::InvalidPayload {
            message: "delete response carried result=false".to_string(),
        })
    }
}

fn unix_now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Percent-encoding for query values without an extra dependency: the only characters
/// Raindrop sort/search strings realistically carry that MUST be encoded are those
/// outside the unreserved set; we encode everything outside `A-Za-z0-9-_.~` conservatively.
fn urlencoding_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(char::from(byte));
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}
