//! Relay object-store transport and the in-memory relay credential slot
//! (detailed design §6.4, §6.6; tasks HC-02 and HC-03).
//!
//! `RelayTransport` implements the config-sync `ObjectStore` against the
//! account relay's vault object API (§2.9). Errors keep the engine's string
//! `ERROR_CODE: message` shape so `config_sync_rpc_err`, `mark_error` and
//! `remote_error_is_offline` keep working. Error text never repeats a relay
//! `message` nor an HTTP status phrase: `mark_error` matches "authentication"
//! and "401 Unauthorized"/"403 Forbidden" inside messages, and a relay error
//! must not be mistaken for an S3 credential problem.
//!
//! The access token lives only in `AccountCredentialSlot` (memory, never on
//! disk). Every push bumps the epoch; a 401 rejects exactly the epoch that was
//! sent, so the same token is not sent again until Main pushes a new one.

use std::fmt;
use std::future::Future;
use std::sync::{Arc, Mutex};

use anyhow::{anyhow, bail, Result};
use reqwest::header::{
    HeaderMap, HeaderValue, AUTHORIZATION, CONTENT_TYPE, ETAG, IF_MATCH, IF_NONE_MATCH,
};
use reqwest::{Method, StatusCode, Url};
use serde::Deserialize;
use zeroize::Zeroizing;

use super::object_store::ObjectStore;
use super::transport::{
    http_client, limited_body, origin_allowed, request_error_for, status_error_for, ProbeResult,
    MAX_REMOTE_OBJECT_BYTES,
};

#[cfg(test)]
#[path = "relay_transport_tests.rs"]
pub(crate) mod tests;

/// Route segment for vault objects on the relay (§2.9). The committed relay
/// server registers `GET|PUT|DELETE /v1/vaults/{vaultId}/objects/{path*}`
/// (`apps/relay-server/src/vault/routes.ts:28-30`); the design text writes
/// `/o/`, which that server does not serve. Keeping the segment in one
/// constant makes the two sides align in a single line if the route is renamed.
const OBJECT_ROUTE_SEGMENT: &str = "objects";
const PROBE_PATH: &str = "/v1/vault/probe";
const MAX_RELATIVE_BYTES: usize = 512;
const MAX_PROBE_BYTES: usize = 64 * 1024;
const MAX_ERROR_BODY_BYTES: usize = 8192;
const MAX_ERROR_CODE_BYTES: usize = 64;
const MAX_TOKEN_BYTES: usize = 8192;
/// §6.6: `credentialsExpiring` turns on when less than this many seconds are
/// left before `expires_at`.
const EXPIRY_REMINDER_SECONDS: i64 = 60;

pub(crate) struct RelayTransport {
    origin: Url,
    vault_id: String,
    slot: Arc<AccountCredentialSlot>,
    max_object_bytes: u64,
    client: reqwest::Client,
}

impl RelayTransport {
    pub(crate) fn new(
        origin: Url,
        vault_id: String,
        slot: Arc<AccountCredentialSlot>,
        max_object_bytes: u64,
    ) -> Result<Self> {
        let origin = origin_allowed(origin.as_str(), crate::network_policy::relaxed(), "relay")?;
        validate_vault_id(&vault_id)?;
        Ok(Self {
            origin,
            vault_id,
            slot,
            max_object_bytes,
            client: http_client("relay")?,
        })
    }

    pub(crate) async fn get(&self, relative: &str) -> Result<Option<(Vec<u8>, Option<String>)>> {
        let path = self.object_path(relative)?;
        let (response, epoch) = self
            .send(Method::GET, &path, Vec::new(), HeaderMap::new())
            .await?;
        match response.status() {
            StatusCode::NOT_FOUND => Ok(None),
            StatusCode::OK => {
                // The relay ETag is an opaque string: hand it back as-is for
                // `put_if_match`, without S3's strong-ETag validation (§6.4).
                let etag = response
                    .headers()
                    .get(ETAG)
                    .and_then(|value| value.to_str().ok())
                    .filter(|value| !value.is_empty())
                    .map(str::to_string);
                let body = limited_body(response, MAX_REMOTE_OBJECT_BYTES, "relay").await?;
                Ok(Some((body, etag)))
            }
            _ => Err(self.error_for("read", response, epoch).await),
        }
    }

    pub(crate) async fn put_if_none(&self, relative: &str, body: Vec<u8>) -> Result<bool> {
        let mut headers = HeaderMap::new();
        headers.insert(IF_NONE_MATCH, HeaderValue::from_static("*"));
        self.conditional_put(relative, body, headers).await
    }

    pub(crate) async fn put_if_match(
        &self,
        relative: &str,
        etag: &str,
        body: Vec<u8>,
    ) -> Result<bool> {
        if etag.is_empty() {
            bail!("CONFIG_SYNC_INVALID: a relay ETag is required");
        }
        let mut headers = HeaderMap::new();
        headers.insert(
            IF_MATCH,
            HeaderValue::from_str(etag)
                .map_err(|_| anyhow!("CONFIG_SYNC_INVALID: invalid relay ETag"))?,
        );
        self.conditional_put(relative, body, headers).await
    }

    pub(crate) async fn delete(&self, relative: &str) -> Result<()> {
        let path = self.object_path(relative)?;
        let (response, epoch) = self
            .send(Method::DELETE, &path, Vec::new(), HeaderMap::new())
            .await?;
        if response.status().is_success() || response.status() == StatusCode::NOT_FOUND {
            return Ok(());
        }
        Err(self.error_for("delete", response, epoch).await)
    }

    /// `GET /v1/vault/probe` (§2.9): conditional write support, the per-object
    /// cap and the account quota. The relay proves conditional writes itself;
    /// unlike S3, nothing is written to the vault by a probe.
    pub(crate) async fn probe(&self) -> Result<ProbeResult> {
        let (response, epoch) = self
            .send(Method::GET, PROBE_PATH, Vec::new(), HeaderMap::new())
            .await?;
        if response.status() != StatusCode::OK {
            return Err(self.error_for("probe", response, epoch).await);
        }
        let bytes = limited_body(response, MAX_PROBE_BYTES, "relay").await?;
        let probe: RelayVaultProbe = serde_json::from_slice(&bytes).map_err(|_| {
            anyhow!("CONFIG_SYNC_UNSUPPORTED: relay vault probe response is invalid")
        })?;
        Ok(ProbeResult {
            conditional_writes: probe.conditional_writes,
            max_object_bytes: Some(probe.max_object_bytes),
            max_account_bytes: Some(probe.max_account_bytes),
            used_bytes: Some(probe.used_bytes),
        })
    }

    async fn conditional_put(
        &self,
        relative: &str,
        body: Vec<u8>,
        headers: HeaderMap,
    ) -> Result<bool> {
        let path = self.object_path(relative)?;
        // §6.4: an oversized body is refused locally and never uploaded.
        if body.len() as u64 > self.max_object_bytes {
            bail!("VAULT_QUOTA_EXCEEDED: the object is larger than the relay's per-object limit");
        }
        let (response, epoch) = self.send(Method::PUT, &path, body, headers).await?;
        match response.status() {
            StatusCode::PRECONDITION_FAILED | StatusCode::CONFLICT => Ok(false),
            status if status.is_success() => Ok(true),
            _ => Err(self.error_for("write", response, epoch).await),
        }
    }

    /// Validate `relative`, then put it under the vault's object collection.
    fn object_path(&self, relative: &str) -> Result<String> {
        validate_relative(relative)?;
        Ok(format!(
            "/v1/vaults/{}/{OBJECT_ROUTE_SEGMENT}/{relative}",
            self.vault_id
        ))
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        body: Vec<u8>,
        mut headers: HeaderMap,
    ) -> Result<(reqwest::Response, u64)> {
        let credential = self.slot.credential()?;
        headers.insert(
            AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {}", credential.access_token.as_str()))
                .map_err(|_| {
                    anyhow!("CONFIG_SYNC_AUTH_REQUIRED: the relay access token cannot be sent")
                })?,
        );
        if method == Method::PUT {
            // The relay reads raw bytes only for `application/octet-stream`
            // and parses every other request body as JSON (§2.4).
            headers.insert(
                CONTENT_TYPE,
                HeaderValue::from_static("application/octet-stream"),
            );
        }
        let mut url = self.origin.clone();
        url.set_path(path);
        let response = self
            .client
            .request(method, url)
            .headers(headers)
            .body(body)
            .send()
            .await
            .map_err(|error| request_error_for("relay", error))?;
        if response.status().is_redirection() {
            bail!("CONFIG_SYNC_REDIRECT: use the direct relay origin; redirects are not followed");
        }
        Ok((response, credential.epoch))
    }

    /// Status mapping of §6.4. 401 rejects the epoch that was sent; 403 is an
    /// ordinary error that carries only the relay error code; 413/507 are the
    /// vault quota; everything else keeps the S3 wording so offline detection
    /// works unchanged.
    async fn error_for(
        &self,
        operation: &str,
        response: reqwest::Response,
        epoch: u64,
    ) -> anyhow::Error {
        let status = response.status();
        match status.as_u16() {
            401 => {
                self.slot.record_rejected(epoch);
                anyhow!("CONFIG_SYNC_AUTH_REQUIRED: the relay rejected the access token")
            }
            403 => match relay_error_code(response).await {
                Some(code) => anyhow!("CONFIG_SYNC_REMOTE: relay refused the {operation}: {code}"),
                None => anyhow!("CONFIG_SYNC_REMOTE: relay refused the {operation}"),
            },
            413 | 507 => anyhow!("VAULT_QUOTA_EXCEEDED: the relay vault quota is exhausted"),
            _ => status_error_for("relay", operation, status),
        }
    }
}

impl ObjectStore for RelayTransport {
    fn get(
        &self,
        relative: &str,
    ) -> impl Future<Output = Result<Option<(Vec<u8>, Option<String>)>>> + Send {
        RelayTransport::get(self, relative)
    }

    fn put_if_none(
        &self,
        relative: &str,
        body: Vec<u8>,
    ) -> impl Future<Output = Result<bool>> + Send {
        RelayTransport::put_if_none(self, relative, body)
    }

    fn put_if_match(
        &self,
        relative: &str,
        etag: &str,
        body: Vec<u8>,
    ) -> impl Future<Output = Result<bool>> + Send {
        RelayTransport::put_if_match(self, relative, etag, body)
    }

    fn delete(&self, relative: &str) -> impl Future<Output = Result<()>> + Send {
        RelayTransport::delete(self, relative)
    }

    fn probe(&self) -> impl Future<Output = Result<ProbeResult>> + Send {
        RelayTransport::probe(self)
    }
}

/// `GET /v1/vault/probe` body (§2.9).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RelayVaultProbe {
    conditional_writes: bool,
    max_object_bytes: u64,
    max_account_bytes: u64,
    used_bytes: u64,
}

#[derive(Deserialize)]
struct RelayErrorBody {
    #[serde(default)]
    code: Option<String>,
}

/// Only the relay error code is taken from a 403 body; the relay `message` and
/// the HTTP status phrase are never echoed into an error string (§6.4).
async fn relay_error_code(mut response: reqwest::Response) -> Option<String> {
    let mut bytes = Vec::new();
    while let Ok(Some(chunk)) = response.chunk().await {
        if bytes.len() + chunk.len() > MAX_ERROR_BODY_BYTES {
            break;
        }
        bytes.extend_from_slice(&chunk);
    }
    let body: RelayErrorBody = serde_json::from_slice(&bytes).ok()?;
    let code = body.code?;
    if code.is_empty()
        || code.len() > MAX_ERROR_CODE_BYTES
        || !code
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_')
    {
        return None;
    }
    Some(code)
}

/// Overall design §10.3: an object path holds only `A-Za-z0-9._/-`, has no
/// `..` segment, no leading slash and is at most 512 bytes. Anything else is
/// refused before a request leaves the process.
fn validate_relative(relative: &str) -> Result<()> {
    if relative.is_empty()
        || relative.len() > MAX_RELATIVE_BYTES
        || relative.starts_with('/')
        || relative.contains("..")
        || !relative
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b'/'))
    {
        bail!("CONFIG_SYNC_INVALID: unsafe relay object path");
    }
    Ok(())
}

/// §2.9: `vaultId` matches `^[A-Za-z0-9_-]{16,64}$`. The id becomes a URL
/// segment, so it is checked once when the transport is built.
fn validate_vault_id(vault_id: &str) -> Result<()> {
    if !(16..=64).contains(&vault_id.len())
        || !vault_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        bail!("CONFIG_SYNC_INVALID: unsafe relay vault id");
    }
    Ok(())
}

/// The account identity relay credentials belong to (§6.6). `setCredentials`
/// refuses a push whose origin, account or device differs from the configured
/// one, so the slot never holds a token for another account.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CredentialTarget {
    pub relay_origin: String,
    pub account_id: String,
    pub device_id: String,
}

/// The credential one request sends, with the epoch it belongs to.
pub(crate) struct RelayCredential {
    pub access_token: Zeroizing<String>,
    pub epoch: u64,
}

/// §6.6: the scheduling state of the relay credential, derived only from the
/// slot. `authRequired` is never inferred from an error string.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AccountCredentialState {
    /// Nothing was pushed for the current configuration, or the slot was cleared.
    Missing,
    /// The relay rejected the current epoch (401).
    Rejected,
    /// A token for the current epoch is available.
    Ready,
}

/// §6.6: process-local relay credential with an epoch. Never persisted: after
/// a host-core restart the slot is empty until Main pushes again.
pub(crate) struct AccountCredentialSlot {
    inner: Mutex<SlotState>,
}

struct SlotState {
    /// The account identity of the current configuration. `None` until the
    /// account backend (HC-04) or a test binds it.
    expected: Option<CredentialTarget>,
    entry: Option<SlotEntry>,
    /// The highest epoch ever issued, so a cleared slot never reuses one.
    last_epoch: u64,
}

struct SlotEntry {
    relay_origin: String,
    account_id: String,
    device_id: String,
    access_token: Zeroizing<String>,
    expires_at: i64,
    epoch: u64,
    rejected_epoch: Option<u64>,
}

impl SlotEntry {
    fn matches(&self, target: &CredentialTarget) -> bool {
        self.relay_origin == target.relay_origin
            && self.account_id == target.account_id
            && self.device_id == target.device_id
    }
}

impl fmt::Debug for SlotEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SlotEntry")
            .field("relay_origin", &self.relay_origin)
            .field("account_id", &self.account_id)
            .field("device_id", &self.device_id)
            .field("access_token", &"<redacted>")
            .field("expires_at", &self.expires_at)
            .field("epoch", &self.epoch)
            .field("rejected_epoch", &self.rejected_epoch)
            .finish()
    }
}

impl fmt::Debug for AccountCredentialSlot {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let state = self.lock();
        f.debug_struct("AccountCredentialSlot")
            .field("expected", &state.expected)
            .field("entry", &state.entry)
            .field("last_epoch", &state.last_epoch)
            .finish()
    }
}

impl AccountCredentialSlot {
    pub(crate) fn new() -> Self {
        Self {
            inner: Mutex::new(SlotState {
                expected: None,
                entry: None,
                last_epoch: 0,
            }),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, SlotState> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Record the account identity of the current configuration. Credentials
    /// for another origin, account or device stop being usable right away.
    pub(crate) fn bind(&self, target: CredentialTarget) {
        let mut state = self.lock();
        let keep = state
            .entry
            .as_ref()
            .is_some_and(|entry| entry.matches(&target));
        if !keep {
            state.entry = None;
        }
        state.expected = Some(target);
    }

    /// Drop the credentials and the bound identity (`configSync.account.clear`).
    /// The epoch counter keeps rising, so a late 401 for an old epoch can
    /// never mark a later push rejected.
    pub(crate) fn clear(&self) {
        let mut state = self.lock();
        state.entry = None;
        state.expected = None;
    }

    /// §6.6 `setCredentials`: replace the entry in memory and bump the epoch.
    /// A push for another origin, account or device is refused and the slot is
    /// left untouched. A token equal to the one that was just rejected is born
    /// rejected, so the coordinator keeps skipping until a different token
    /// arrives.
    pub(crate) fn set_credentials(
        &self,
        target: &CredentialTarget,
        access_token: &str,
        expires_at: i64,
    ) -> Result<u64> {
        if access_token.is_empty()
            || access_token.len() > MAX_TOKEN_BYTES
            || !access_token.bytes().all(|byte| byte.is_ascii_graphic())
        {
            bail!("CONFIG_SYNC_INVALID: the relay access token is not a valid token");
        }
        let mut state = self.lock();
        if state.expected.as_ref() != Some(target) {
            bail!("CONFIG_SYNC_INVALID: relay credentials do not match the configured account");
        }
        let epoch = state.last_epoch.saturating_add(1);
        let rejected = state.entry.as_ref().is_some_and(|previous| {
            previous.matches(target)
                && previous.rejected_epoch == Some(previous.epoch)
                && previous.access_token.as_str() == access_token
        });
        state.last_epoch = epoch;
        state.entry = Some(SlotEntry {
            relay_origin: target.relay_origin.clone(),
            account_id: target.account_id.clone(),
            device_id: target.device_id.clone(),
            access_token: Zeroizing::new(access_token.to_string()),
            expires_at,
            epoch,
            rejected_epoch: rejected.then_some(epoch),
        });
        Ok(epoch)
    }

    /// The token for the current configuration and epoch, or
    /// `CONFIG_SYNC_AUTH_REQUIRED` when the slot is empty, holds credentials
    /// for another identity, or the current epoch was rejected.
    pub(crate) fn credential(&self) -> Result<RelayCredential> {
        let state = self.lock();
        let entry = state
            .entry
            .as_ref()
            .filter(|entry| {
                state
                    .expected
                    .as_ref()
                    .is_some_and(|expected| entry.matches(expected))
            })
            .ok_or_else(|| {
                anyhow!("CONFIG_SYNC_AUTH_REQUIRED: no relay credentials match the current configuration")
            })?;
        if entry.rejected_epoch == Some(entry.epoch) {
            bail!("CONFIG_SYNC_AUTH_REQUIRED: the relay rejected the current access token");
        }
        Ok(RelayCredential {
            access_token: entry.access_token.clone(),
            epoch: entry.epoch,
        })
    }

    /// Record that the relay answered 401 to a request of `epoch`. A stale 401
    /// for an epoch that already moved on changes nothing.
    pub(crate) fn record_rejected(&self, epoch: u64) -> bool {
        let mut state = self.lock();
        match state.entry.as_mut().filter(|entry| entry.epoch == epoch) {
            Some(entry) => {
                entry.rejected_epoch = Some(epoch);
                true
            }
            None => false,
        }
    }

    pub(crate) fn state(&self) -> AccountCredentialState {
        let state = self.lock();
        let Some(entry) = state.entry.as_ref().filter(|entry| {
            state
                .expected
                .as_ref()
                .is_some_and(|expected| entry.matches(expected))
        }) else {
            return AccountCredentialState::Missing;
        };
        if entry.rejected_epoch == Some(entry.epoch) {
            AccountCredentialState::Rejected
        } else {
            AccountCredentialState::Ready
        }
    }

    /// §6.6: the coordinator skips the account backend while the slot is empty
    /// or the current epoch was rejected; the state reports `TOKEN_REJECTED`.
    pub(crate) fn schedule_blocked(&self) -> bool {
        !matches!(self.state(), AccountCredentialState::Ready)
    }

    /// §6.6: `expires_at` only exists to remind Main to refresh. True when
    /// less than 60 seconds remain before expiry.
    pub(crate) fn credentials_expiring(&self, now_unix_seconds: i64) -> bool {
        let state = self.lock();
        match state.entry.as_ref().filter(|entry| {
            state
                .expected
                .as_ref()
                .is_some_and(|expected| entry.matches(expected))
        }) {
            Some(entry) => {
                entry.expires_at.saturating_sub(now_unix_seconds) < EXPIRY_REMINDER_SECONDS
            }
            None => false,
        }
    }
}
