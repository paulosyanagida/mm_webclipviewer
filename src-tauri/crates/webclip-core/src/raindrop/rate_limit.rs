//! Token-bucket rate control and retry classification for the Raindrop REST API
//! (REQ-SYNC-04, 03-raindrop-sync-spec.md §1).
//!
//! Determinism contract: all time-dependent behavior is driven by an injected [`Clock`]
//! and an injectable sleep function, so tests never call `thread::sleep` and never
//! depend on wall-clock timing.

use std::sync::Mutex;
use std::time::Duration;

/// Raindrop API hard limit: 120 requests per minute (03-raindrop-sync-spec.md §1).
pub const RAINDROP_RATE_LIMIT_PER_MINUTE: u32 = 120;

/// Burst capacity of the client-side bucket: small enough that a burst cannot
/// trip the server-side window even when the bucket is full.
pub const RAINDROP_RATE_BURST: u32 = 10;

/// Monotonic milliseconds source. Production uses [`SystemClock`]; tests use
/// [`ManualClock`] for fully deterministic verification.
pub trait Clock: Send + Sync {
    fn now_ms(&self) -> u64;
}

/// Wall-clock source anchored at process boot (monotonic — immune to clock skew).
pub struct SystemClock {
    anchor: std::time::Instant,
}

impl SystemClock {
    pub fn new() -> Self {
        Self {
            anchor: std::time::Instant::now(),
        }
    }
}

impl Default for SystemClock {
    fn default() -> Self {
        Self::new()
    }
}

impl Clock for SystemClock {
    fn now_ms(&self) -> u64 {
        u64::try_from(self.anchor.elapsed().as_millis()).unwrap_or(u64::MAX)
    }
}

/// Deterministic clock for tests: time only advances when [`ManualClock::advance`] is called.
pub struct ManualClock {
    now: Mutex<u64>,
}

impl ManualClock {
    pub fn new() -> Self {
        Self { now: Mutex::new(0) }
    }

    pub fn advance(&self, delta: Duration) {
        let mut guard = self.now.lock().expect("manual clock poisoned");
        *guard += u64::try_from(delta.as_millis()).unwrap_or(u64::MAX);
    }

    pub fn advance_ms(&self, delta_ms: u64) {
        let mut guard = self.now.lock().expect("manual clock poisoned");
        *guard += delta_ms;
    }
}

impl Default for ManualClock {
    fn default() -> Self {
        Self::new()
    }
}

impl Clock for ManualClock {
    fn now_ms(&self) -> u64 {
        *self.now.lock().expect("manual clock poisoned")
    }
}

/// Classic token bucket. Tokens refill continuously at `rate_per_minute`; each request
/// consumes one token. [`TokenBucket::acquire`] mutates the bucket for any tokens that
/// are already available and returns the additional wait required before the request
/// may proceed — the caller decides how to spend that wait (real sleep or virtual).
/// Fixed-point milli-token accounting: one token is `1000` milli-tokens. Integer math
/// keeps every computation exact — rate control must be bit-for-bit reproducible in
/// tests, and `120/min` happens to be exactly `2` milli-tokens per millisecond.
const MILLI_PER_TOKEN: i64 = 1000;

#[derive(Debug, Clone)]
pub struct TokenBucket {
    rate_per_minute: u32,
    capacity_milli: i64,
    available_milli: i64,
    last_refill_ms: u64,
}

impl TokenBucket {
    pub fn new(rate_per_minute: u32, capacity: u32, now_ms: u64) -> Self {
        Self {
            rate_per_minute,
            capacity_milli: i64::from(capacity) * MILLI_PER_TOKEN,
            available_milli: i64::from(capacity) * MILLI_PER_TOKEN,
            last_refill_ms: now_ms,
        }
    }

    pub fn raindrop_default(now_ms: u64) -> Self {
        Self::new(RAINDROP_RATE_LIMIT_PER_MINUTE, RAINDROP_RATE_BURST, now_ms)
    }

    fn refill(&mut self, now_ms: u64) {
        if now_ms <= self.last_refill_ms {
            return;
        }
        let elapsed_ms = now_ms - self.last_refill_ms;
        // milli-tokens per millisecond = rate_per_minute * 1000 / 60_000 = rate / 60.
        // Truncation only ever under-mints, which is the safe direction for rate control.
        let minted = i64::try_from(elapsed_ms)
            .unwrap_or(i64::MAX)
            .saturating_mul(i64::from(self.rate_per_minute))
            / 60;
        self.available_milli = self
            .available_milli
            .saturating_add(minted)
            .min(self.capacity_milli);
        self.last_refill_ms = now_ms;
    }

    /// Consumes one token — borrowing against future refills when the bucket is empty —
    /// and returns the wait required before the request may fire. Zero means the request
    /// may proceed immediately. The borrowed token is repaid by subsequent refills, so a
    /// throttled request never mints a free token for its successor.
    pub fn acquire(&mut self, now_ms: u64) -> Duration {
        self.refill(now_ms);
        self.available_milli -= MILLI_PER_TOKEN;
        if self.available_milli >= 0 {
            return Duration::ZERO;
        }
        let deficit_milli = -self.available_milli;
        // milli-tokens per millisecond is `rate / 60`; the wait in milliseconds is
        // deficit / rate-per-ms, rounded up. Multiply out first to stay in integers:
        // wait_ms = ceil(deficit_milli * 60 / rate_per_minute).
        let numerator = u64::try_from(deficit_milli).unwrap_or(u64::MAX) * 60;
        let rate = u64::from(self.rate_per_minute).max(1);
        let wait_ms = numerator.div_ceil(rate);
        Duration::from_millis(wait_ms)
    }

    /// Remaining milli-tokens — exposed for deterministic assertions.
    pub fn available_milli_tokens(&self) -> i64 {
        self.available_milli
    }
}

/// Classification of a failed upstream interaction. The two top-level families decide
/// outbox handling: [`RaindropHttpError::Retryable`] re-arms with backoff, everything
/// else requires operator attention and must not spin. **No variant may ever carry
/// token material** — messages are constructed from status codes and upstream error
/// bodies only.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum RaindropHttpError {
    /// HTTP 429, 5xx, or a transport-level failure: retry after the indicated delay.
    #[error("retryable upstream failure (status {status:?}): {message}")]
    Retryable {
        retry_after_secs: Option<u64>,
        status: Option<u16>,
        message: String,
    },
    /// HTTP 401/403: credentials invalid or revoked — operator must reconfigure.
    #[error("raindrop authentication failed (status {status}): {message}")]
    Auth { status: u16, message: String },
    /// Other 4xx: the request itself is malformed or the resource is gone.
    #[error("raindrop client error (status {status}): {message}")]
    Client { status: u16, message: String },
    /// Response could not be parsed into the typed schema.
    #[error("raindrop payload validation failed: {message}")]
    InvalidPayload { message: String },
}

impl RaindropHttpError {
    /// Classifies a non-2xx HTTP response. `retry_after`/`ratelimit_reset` are the
    /// parsed upstream headers when present. Authentication and hard client errors
    /// are never retryable; 429 and 5xx always are; transport failures are retryable
    /// without a status.
    pub fn from_status(
        status: u16,
        retry_after_secs: Option<u64>,
        ratelimit_reset_secs: Option<u64>,
        body_excerpt: &str,
    ) -> Self {
        let message = truncate_excerpt(body_excerpt);
        match status {
            401 | 403 => Self::Auth { status, message },
            429 => Self::Retryable {
                retry_after_secs: retry_after_secs.or(ratelimit_reset_secs),
                status: Some(status),
                message,
            },
            500..=599 => Self::Retryable {
                retry_after_secs,
                status: Some(status),
                message,
            },
            _ => Self::Client { status, message },
        }
    }

    pub fn transport(message: String) -> Self {
        Self::Retryable {
            retry_after_secs: None,
            status: None,
            message,
        }
    }

    pub fn is_retryable(&self) -> bool {
        matches!(self, Self::Retryable { .. })
    }

    /// Suggested delay before retry, when the error is retryable.
    pub fn retry_after_secs(&self) -> Option<u64> {
        match self {
            Self::Retryable {
                retry_after_secs, ..
            } => *retry_after_secs,
            _ => None,
        }
    }
}

/// Bounds upstream-controlled text so error stores never grow unboundedly.
pub fn truncate_excerpt(raw: &str) -> String {
    const MAX: usize = 240;
    let trimmed = raw.trim();
    if trimmed.chars().count() <= MAX {
        trimmed.to_string()
    } else {
        trimmed.chars().take(MAX).collect::<String>() + "…"
    }
}

/// Deterministic exponential backoff for outbox retries (REQ-SYNC-04):
/// `base * 2^(attempts-1)`, capped. Jitter is deliberately omitted at this layer —
/// retry instants must stay reproducible in tests; the push engine may add jitter
/// when scheduling real sleeps.
pub const OUTBOX_RETRY_BASE_SECS: u64 = 30;
pub const OUTBOX_RETRY_MAX_SECS: u64 = 3600;

pub fn outbox_backoff_secs(attempts_after_increment: u32) -> u64 {
    let shift = attempts_after_increment.saturating_sub(1).min(20);
    OUTBOX_RETRY_BASE_SECS
        .saturating_mul(1u64 << shift)
        .min(OUTBOX_RETRY_MAX_SECS)
}

/// Parses a `Retry-After` header value: either delta-seconds or an HTTP-date.
/// HTTP-dates are evaluated against `now_unix_secs` injected by the caller.
pub fn parse_retry_after(value: &str, now_unix_secs: u64) -> Option<u64> {
    let trimmed = value.trim();
    if let Ok(secs) = trimmed.parse::<u64>() {
        return Some(secs);
    }
    parse_http_date_unix(trimmed).map(|then| then.saturating_sub(now_unix_secs))
}

/// `X-RateLimit-Reset` per the Raindrop docs is a UTC **epoch-seconds timestamp** (not a
/// delta like `Retry-After`). The retry delay is the remaining span from now; a reset
/// already in the past clamps to zero (retry immediately). HTTP-date form is tolerated
/// defensively even though the upstream contract uses epoch seconds.
pub fn parse_ratelimit_reset(value: &str, now_unix_secs: u64) -> Option<u64> {
    let trimmed = value.trim();
    if let Ok(epoch) = trimmed.parse::<u64>() {
        return Some(epoch.saturating_sub(now_unix_secs));
    }
    parse_http_date_unix(trimmed).map(|then| then.saturating_sub(now_unix_secs))
}

/// Leap-year-aware month length — shared civil-date validation for both the HTTP-date
/// parser and the sync-store ISO arithmetic (rejecting impossible dates like Feb 30
/// instead of silently normalizing them into wrong epochs).
pub(crate) fn days_in_month(year: u64, month: u64) -> Option<u64> {
    if !(1..=12).contains(&month) {
        return None;
    }
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400)) {
                29
            } else {
                28
            }
        }
        _ => unreachable!(),
    };
    Some(days)
}

/// Minimal IMF-fixdate parser (`Sun, 06 Nov 1994 08:49:37 GMT`) — sufficient for
/// `Retry-After` HTTP-dates without pulling in a date crate.
fn parse_http_date_unix(value: &str) -> Option<u64> {
    let parts: Vec<&str> = value.split_whitespace().collect();
    if parts.len() != 5 && parts.len() != 6 {
        return None;
    }
    // Accept with or without the weekday comma segment.
    let date_parts: Vec<&str> = if parts.len() == 6 {
        parts[1..].to_vec()
    } else {
        parts
    };
    if date_parts.len() != 5 {
        return None;
    }
    let day: u64 = date_parts[0].parse().ok()?;
    let month = match date_parts[1] {
        "Jan" => 1u64,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    let year: u64 = date_parts[2].parse().ok()?;
    let hms: Vec<&str> = date_parts[3].split(':').collect();
    if hms.len() != 3 || date_parts[4] != "GMT" {
        return None;
    }
    let hour: u64 = hms[0].parse().ok()?;
    let minute: u64 = hms[1].parse().ok()?;
    let second: u64 = hms[2].parse().ok()?;
    // Strict validation — pre-epoch years both underflow the u64 subtraction below and
    // are meaningless for retry scheduling; impossible civil dates must never normalize
    // into wrong epochs silently.
    if year < 1970
        || day == 0
        || day > days_in_month(year, month)?
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    // Days-from-civil (Howard Hinnant's algorithm) — no external date crate needed.
    // With year >= 1970 the u64 subtraction cannot underflow; conversions stay checked.
    let y = if month <= 2 { year - 1 } else { year } as i64;
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (i64::try_from(month).ok()? + 9) % 12;
    let doy = (153 * mp + 2) / 5 + i64::try_from(day).ok()? - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    let days = u64::try_from(days).ok()?;
    days.checked_mul(86_400)?
        .checked_add(hour.checked_mul(3_600)?)?
        .checked_add(minute.checked_mul(60)?)?
        .checked_add(second)
}
