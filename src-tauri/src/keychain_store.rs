//! OS Keychain-backed token custody for the desktop shell (REQ-SYNC-01, ADR-04).
//!
//! The token lives exclusively in the operating system secret store — macOS Keychain,
//! Windows Credential Manager, or a Linux Secret Service keyring — never in `state.db`,
//! settings JSON, logs, or any file inside the workspace. All formatting of the secret
//! itself is structurally impossible via [`SecretToken`]; this module additionally
//! guarantees that keyring error chains are reduced to static, content-free messages
//! because platform error strings may embed the service/account names or worse.

use webclip_core::raindrop::token::{SecretToken, TokenStore};
use webclip_core::{CoreError, CoreResult};

/// Namespace inside the OS secret store. Both halves are deliberately non-secret
/// identifiers; they appear in keychain UI listings and must not carry user data.
const KEYRING_SERVICE: &str = "mm_webclipviewer.raindrop";
const KEYRING_ACCOUNT: &str = "test_token";

fn keyring_failure(context: &'static str) -> CoreError {
    // Platform error text is deliberately discarded: it can embed environment detail
    // (paths, daemon state, localized descriptions) that does not belong in our error
    // surfaces, and the operator-actionable information is the context itself.
    CoreError::SecretStore {
        message: format!("raindrop keychain {context} failed"),
    }
}

/// Production token store backed by the platform keyring. Constructing it never
/// touches the OS store — every operation is lazy so headless CI can hold the type
/// without a running secret service as long as no operation is invoked.
pub struct KeychainTokenStore {
    entry: keyring::Entry,
}

impl KeychainTokenStore {
    pub fn new() -> Result<Self, String> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT)
            .map_err(|_| "raindrop keychain unavailable".to_string())?;
        Ok(Self { entry })
    }
}

impl TokenStore for KeychainTokenStore {
    fn get_token(&self) -> CoreResult<Option<SecretToken>> {
        match self.entry.get_password() {
            Ok(raw) => {
                // Defensive: a hand-edited keychain entry could hold whitespace-only
                // content, which is not a usable credential.
                Ok(SecretToken::new(&raw).ok())
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(keyring_failure("read")),
        }
    }

    fn set_token(&self, token: &SecretToken) -> CoreResult<()> {
        self.entry
            .set_password(token.expose_secret())
            .map_err(|_| keyring_failure("write"))
    }

    fn delete_token(&self) -> CoreResult<()> {
        match self.entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(keyring_failure("delete")),
        }
    }
}
