//! Raindrop token custody abstraction (REQ-SYNC-01, ADR-04).
//!
//! Tokens are bearer secrets: they must never appear in `state.db`, settings JSON,
//! logs, error messages, panic output, or debug formatting. [`SecretToken`] makes
//! accidental leakage structurally impossible by redacting both `Debug` and `Display`;
//! the only way to read the inner value is the deliberately named [`SecretToken::expose_secret`],
//! which is used exclusively at the point of constructing the `Authorization` header.

use std::fmt;
use std::sync::Mutex;

use crate::CoreResult;

/// A bearer token whose contents can never leak through formatting machinery.
///
/// `Debug` and `Display` both render as `[REDACTED]`, so `unwrap`/`expect` panic
/// messages, `thiserror` chains, log macros, and `format!("{token:?}")` accidents
/// cannot disclose the secret. Clone is implemented manually for the same reason
/// (derived Clone would be fine, but the explicit impl documents the invariant).
#[derive(PartialEq, Eq)]
pub struct SecretToken {
    inner: String,
}

impl SecretToken {
    /// Creates a secret from a raw value. The value is trimmed and rejected when empty:
    /// an empty bearer token can never be a valid credential and storing one would
    /// masquerade as a configured state while failing every request.
    pub fn new(raw: &str) -> Result<Self, SecretTokenError> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(SecretTokenError::Empty);
        }
        // ASCII control characters are a header-injection vector: CR/LF bytes inside
        // the bearer value would smuggle attacker-controlled headers into every request.
        // The error is static by design — it must never echo the offending content.
        if trimmed.chars().any(char::is_control) {
            return Err(SecretTokenError::InvalidCharacters);
        }
        Ok(Self {
            inner: trimmed.to_string(),
        })
    }

    /// Length-bounded smoke signal for diagnostics that never discloses content.
    pub fn len(&self) -> usize {
        self.inner.len()
    }

    pub fn is_empty(&self) -> bool {
        self.inner.is_empty()
    }

    /// The single deliberate point of exposure. Callers must use the returned value
    /// only to construct the `Authorization: Bearer` header on the wire; they must
    /// never store, format, clone, or log it.
    pub fn expose_secret(&self) -> &str {
        &self.inner
    }
}

impl Clone for SecretToken {
    fn clone(&self) -> Self {
        Self {
            inner: self.inner.clone(),
        }
    }
}

impl fmt::Debug for SecretToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

impl fmt::Display for SecretToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

/// Validation failures for secret material. Carries no secret content.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SecretTokenError {
    #[error("token must not be empty")]
    Empty,
    #[error("token contains control characters")]
    InvalidCharacters,
}

/// Token custody boundary (ADR-04). Implementations: OS Keychain in the desktop
/// shell (`src-tauri`), deterministic in-memory store for tests/CI. The trait is
/// object-safe so the shell can inject either implementation behind one handle.
///
/// Implementations must never persist tokens into `state.db`, settings JSON,
/// `workspace-state.json`, `sync_history`, `sync_outbox`, or log output.
pub trait TokenStore: Send + Sync {
    /// Returns the stored token, or `None` when unconfigured.
    fn get_token(&self) -> CoreResult<Option<SecretToken>>;
    /// Stores a token, replacing any previous one.
    fn set_token(&self, token: &SecretToken) -> CoreResult<()>;
    /// Removes the token. Deleting an absent token is not an error.
    fn delete_token(&self) -> CoreResult<()>;
    /// True when a token is configured. Default implementation reads the token;
    /// backends may override with a cheaper existence probe.
    fn has_token(&self) -> CoreResult<bool> {
        Ok(self.get_token()?.is_some())
    }
}

/// Deterministic in-memory store for unit/integration tests and CI.
#[derive(Default)]
pub struct InMemoryTokenStore {
    inner: Mutex<Option<SecretToken>>,
}

impl InMemoryTokenStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl TokenStore for InMemoryTokenStore {
    fn get_token(&self) -> CoreResult<Option<SecretToken>> {
        Ok(self
            .inner
            .lock()
            .expect("in-memory token store poisoned")
            .clone())
    }

    fn set_token(&self, token: &SecretToken) -> CoreResult<()> {
        *self.inner.lock().expect("in-memory token store poisoned") = Some(token.clone());
        Ok(())
    }

    fn delete_token(&self) -> CoreResult<()> {
        *self.inner.lock().expect("in-memory token store poisoned") = None;
        Ok(())
    }
}
