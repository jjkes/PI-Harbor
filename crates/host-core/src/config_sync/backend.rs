//! Backend selection, the account namespace and the active-backend record
//! (detailed design §6.5, task HC-04).
//!
//! The S3 backend keeps its storage exactly as it was: the serialized shape of
//! `configSyncS3/config`, the `config-sync/s3/{stateId}` cache files and the
//! `secret:config-sync:s3:{stateId}:connection` credentials. The account
//! backend writes `configSyncAccount/config` and marks itself active in
//! `configSyncBackend/active`; an absent record means S3, which is the state
//! of every installation that never switched.
//!
//! Switching never deletes data. S3 cache files, S3 remote objects and the
//! account namespace stay; only the S3 `paused` flag and the active record
//! move. The write order below leaves either the old backend or a complete
//! switch after a crash.

use super::*;
use serde::{Deserializer, Serializer};

use crate::config_sync::crypto::validate_vault_id;

/// kv namespace and key of the account connection (§6.5).
pub(crate) const ACCOUNT_NS: &str = "configSyncAccount";
pub(crate) const ACCOUNT_CONFIG_KEY: &str = "config";
/// kv namespace and key of the active-backend record (§6.5).
pub(crate) const BACKEND_NS: &str = "configSyncBackend";
pub(crate) const ACTIVE_BACKEND_KEY: &str = "active";
/// kv key of the rotation record (HC-07/HC-08, §6.10). HC-08 writes it;
/// `sync_once` already reads it as the upload gate and the state reports it.
pub(crate) const ROTATION_KEY: &str = "rotation";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum BackendKind {
    S3,
    Account,
}

/// The `configSyncBackend/active` record (§6.5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActiveBackend {
    pub kind: BackendKind,
    /// True when the switch to the account backend paused S3, so switching
    /// back can unpause it. A pause the user chose stays paused.
    #[serde(default)]
    pub s3_paused_by_switch: bool,
}

/// The account connection stored in `configSyncAccount/config` (§6.5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AccountConnection {
    pub relay_origin: String,
    pub account_id: String,
    pub device_id: String,
    pub vault_id: String,
    pub generation: u64,
    pub header: StoredVaultHeader,
    pub max_object_bytes: u64,
}

/// A suspected rollback recorded by the account backend (§6.9).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AccountRollback {
    pub local_revision: String,
    pub remote_revision: String,
    pub detected_at: String,
}

/// A fork observed through a peer device head (§6.9).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AccountFork {
    pub peer_device_id: String,
    pub peer_revision: String,
}

/// Account-backend sync state stored beside the connection (§6.5).
///
/// `rollback` and `fork` are the §6.9 checks; the remaining fields mirror the
/// bookkeeping the S3 record carries in `StoredConfig` (`lastRevisionId`,
/// `paused`, retry/error state, project mappings, approvals), because the
/// account record is the only place the account backend persists them. Every
/// field defaults, so an older record without them still decodes.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AccountSyncState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rollback: Option<AccountRollback>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fork: Option<AccountFork>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_revision_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_success_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_local_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_change_seen_at: Option<String>,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub retry_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_retry_at: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub paused: bool,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub project_mappings: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub project_group_mappings: BTreeMap<String, Vec<String>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub dismissed: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub resolved_conflicts: Vec<conflicts::ConflictResolution>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub plugin_intents: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recovery_points: Vec<String>,
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

impl AccountSyncState {
    /// True when nothing is stored, so an S3 record never serializes an
    /// `account` key (§6.5, T-HC-06).
    pub(crate) fn is_empty(&self) -> bool {
        self.rollback.is_none()
            && self.fork.is_none()
            && self.last_revision_id.is_none()
            && self.last_run_at.is_none()
            && self.last_success_at.is_none()
            && self.last_local_digest.is_none()
            && self.last_error.is_none()
            && self.last_error_code.is_none()
            && self.local_change_seen_at.is_none()
            && self.retry_count == 0
            && self.next_retry_at.is_none()
            && !self.paused
            && self.project_mappings.is_empty()
            && self.project_group_mappings.is_empty()
            && self.dismissed.is_empty()
            && self.resolved_conflicts.is_empty()
            && self.plugin_intents.is_empty()
            && self.recovery_points.is_empty()
    }
}

/// The connection half of `StoredConfig` (§6.5).
///
/// An S3 connection serializes as the same flat fields the S3 record always
/// had, so the S3 record stays byte-for-byte compatible; an account connection
/// serializes as `AccountConnection`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SyncConnection {
    S3(S3Connection),
    Account(AccountConnection),
}

impl SyncConnection {
    pub(crate) fn as_s3(&self) -> Option<&S3Connection> {
        match self {
            SyncConnection::S3(connection) => Some(connection),
            SyncConnection::Account(_) => None,
        }
    }

    pub(crate) fn as_account(&self) -> Option<&AccountConnection> {
        match self {
            SyncConnection::Account(connection) => Some(connection),
            SyncConnection::S3(_) => None,
        }
    }
}

impl Serialize for SyncConnection {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        match self {
            SyncConnection::S3(connection) => connection.serialize(serializer),
            SyncConnection::Account(connection) => connection.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for SyncConnection {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        // An account connection always carries `relayOrigin`; an S3
        // connection never does. No other key tells them apart (`deviceId`
        // and `vaultId` exist in both shapes).
        let value = Value::deserialize(deserializer)?;
        if value.get("relayOrigin").is_some() {
            AccountConnection::deserialize(value)
                .map(SyncConnection::Account)
                .map_err(serde::de::Error::custom)
        } else {
            S3Connection::deserialize(value)
                .map(SyncConnection::S3)
                .map_err(serde::de::Error::custom)
        }
    }
}

/// The record stored in `configSyncAccount/config`: `AccountConnection` plus
/// `AccountSyncState` (§6.5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct AccountConfigRecord {
    #[serde(flatten)]
    pub connection: AccountConnection,
    #[serde(flatten)]
    pub state: AccountSyncState,
}

impl AccountConfigRecord {
    /// Checks what later account-backend code relies on: the ids are present,
    /// the vault id is safe as a cache directory name, and the header is the
    /// v3 device-wrap header of this vault and generation.
    pub(crate) fn validate(&self) -> Result<()> {
        let connection = &self.connection;
        if connection.relay_origin.is_empty()
            || connection.account_id.is_empty()
            || connection.device_id.is_empty()
        {
            bail!("CONFIG_SYNC_INVALID: relay origin, account id and device id are required");
        }
        validate_vault_id(&connection.vault_id)?;
        if connection.max_object_bytes == 0 {
            bail!("CONFIG_SYNC_INVALID: the account vault object limit must be positive");
        }
        let Some(header) = connection.header.device_wrap() else {
            bail!("CONFIG_SYNC_INVALID: an account vault requires a device-wrap header");
        };
        if header.format != FORMAT
            || header.version != HEADER_VERSION_DEVICE_WRAP
            || header.key_source != KEY_SOURCE_DEVICE_WRAP
            || header.vault_id != connection.vault_id
            || header.generation != connection.generation
        {
            bail!("CONFIG_SYNC_INVALID: the vault header does not match the account connection");
        }
        Ok(())
    }
}

/// The v3 header for an account vault at `generation`. The format reuses the
/// sync `FORMAT` constant so a remote format check needs no branch (§6.5).
pub(crate) fn device_wrap_header(vault_id: &str, generation: u64) -> Result<DeviceWrapHeader> {
    DeviceWrapHeader::new(FORMAT, vault_id, generation, Utc::now().to_rfc3339())
}

/// The active-backend record, or `None` when S3 is active.
pub(crate) fn active_backend(st: &AppState) -> Result<Option<ActiveBackend>> {
    let Some(value) = st.db.kv_get(BACKEND_NS, ACTIVE_BACKEND_KEY)? else {
        return Ok(None);
    };
    let active: ActiveBackend =
        serde_json::from_value(value).context("decode active config sync backend")?;
    Ok(Some(active))
}

/// Which backend is active right now. Absent records mean S3.
pub(crate) fn backend_kind(st: &AppState) -> Result<BackendKind> {
    Ok(active_backend(st)?.map_or(BackendKind::S3, |active| active.kind))
}

/// The account connection stored in `configSyncAccount/config`, if one was
/// ever configured. It is kept after switching back to S3 (§6.5).
pub(crate) fn load_account_config(st: &AppState) -> Result<Option<AccountConfigRecord>> {
    let Some(value) = st.db.kv_get(ACCOUNT_NS, ACCOUNT_CONFIG_KEY)? else {
        return Ok(None);
    };
    let record: AccountConfigRecord =
        serde_json::from_value(value).context("decode account sync settings")?;
    Ok(Some(record))
}

/// Writes the account namespace. The active-backend record is separate so the
/// account record can be written before the switch becomes visible.
pub(crate) fn save_account_config(st: &AppState, record: &AccountConfigRecord) -> Result<()> {
    st.db.kv_set(
        ACCOUNT_NS,
        ACCOUNT_CONFIG_KEY,
        &serde_json::to_value(record)?,
    )
}

/// §6.5: while the account backend is active, S3's `configure` reports
/// `CONFIG_SYNC_CONFLICT` and points at the backend switch on the cloud sync
/// page. S3 data itself is never touched.
pub(crate) fn ensure_s3_backend_active(st: &AppState) -> Result<()> {
    if backend_kind(st)? == BackendKind::Account {
        bail!(
            "CONFIG_SYNC_CONFLICT: the account backend is active; switch back to S3 before configuring it"
        );
    }
    Ok(())
}

/// Pauses S3 for a backend switch when the user has not paused it already.
/// Returns whether this call paused it.
///
/// Only the S3 record is read: `load_config` would return the account record
/// once the account backend is active — the caller has just written it — and
/// the switch would pause the account backend instead of S3.
fn pause_s3_for_switch(st: &AppState) -> Result<bool> {
    let Some(mut config) = load_s3_config(st)? else {
        return Ok(false);
    };
    if config.paused {
        return Ok(false);
    }
    config.paused = true;
    save_config(st, &config)?;
    Ok(true)
}

/// Switches the active backend to the account vault (§6.5).
///
/// Write order, so a crash leaves either the old backend or a complete
/// switch:
/// 1. the account namespace (`configSyncAccount/config`);
/// 2. pause S3 if it is not paused (its `paused` flag; its local cache and
///    remote objects are never deleted);
/// 3. the active record (`configSyncBackend/active`), which records whether
///    this switch paused S3.
pub(crate) fn activate_account_backend(
    st: &AppState,
    record: &AccountConfigRecord,
) -> Result<ActiveBackend> {
    record.validate()?;
    save_account_config(st, record)?;
    let previous = active_backend(st)?;
    let paused_here = pause_s3_for_switch(st)?;
    let active = ActiveBackend {
        kind: BackendKind::Account,
        s3_paused_by_switch: paused_here
            || previous.is_some_and(|active| active.s3_paused_by_switch),
    };
    st.db.kv_set(
        BACKEND_NS,
        ACTIVE_BACKEND_KEY,
        &serde_json::to_value(&active)?,
    )?;
    Ok(active)
}

/// Switches the active backend back to S3 (§6.5).
///
/// Deletes `configSyncBackend/active` and unpauses S3 only when the switch to
/// the account backend paused it. The account namespace and the vault key stay,
/// so switching to the account vault again does not have to re-join.
pub(crate) fn activate_s3_backend(st: &AppState) -> Result<()> {
    let active = active_backend(st)?;
    st.db.kv_delete(BACKEND_NS, ACTIVE_BACKEND_KEY)?;
    if active.is_some_and(|active| active.s3_paused_by_switch) {
        if let Some(mut config) = load_config(st)? {
            if config.paused {
                config.paused = false;
                save_config(st, &config)?;
            }
        }
    }
    Ok(())
}

/// §6.5: the account backend keeps its `base.bin` / `pending.bin` in a
/// vaultId-scoped directory. The S3 cache (`config-sync/s3/{stateId}`) stays
/// where it was and is never moved or deleted by a backend switch.
pub(crate) fn account_cache_dir(st: &AppState, vault_id: &str) -> Result<PathBuf> {
    validate_vault_id(vault_id)?;
    Ok(st
        .data_dir
        .join("config-sync")
        .join("account")
        .join(vault_id))
}

pub(crate) fn account_local_path(st: &AppState, vault_id: &str, name: &str) -> Result<PathBuf> {
    if name.is_empty() || name.contains('/') || name.contains('\\') || name.contains("..") {
        bail!("CONFIG_SYNC_INVALID: unsafe local account cache file name");
    }
    Ok(account_cache_dir(st, vault_id)?.join(name))
}

/// Writes one account-backend cache file with the same encrypted format as
/// the S3 cache files, keyed by the account vault id.
/// Exercises the `account_local_path` layout directly; the engine reaches the
/// same files through `local_path` + `persist_encrypted`.
#[allow(dead_code)]
pub(crate) fn store_account_cache<T: Serialize>(
    st: &AppState,
    key: &VaultKey,
    vault_id: &str,
    name: &str,
    purpose: &str,
    value: &T,
) -> Result<()> {
    persist_encrypted_for(
        key,
        vault_id,
        purpose,
        &account_local_path(st, vault_id, name)?,
        value,
    )
}

/// Reads one account-backend cache file, or `None` when it was never written.
/// Read side of `store_account_cache`, exercised by the account cache tests.
#[allow(dead_code)]
pub(crate) fn load_account_cache<T: for<'de> Deserialize<'de>>(
    st: &AppState,
    key: &VaultKey,
    vault_id: &str,
    name: &str,
    purpose: &str,
) -> Result<Option<T>> {
    load_encrypted_for(
        key,
        vault_id,
        purpose,
        &account_local_path(st, vault_id, name)?,
    )
}

/// The SecretStore reference of an account vault key (§6.5, §6.8):
/// `secret:config-sync:{vaultId}:vault-key`, the same as the S3 vault key, with
/// the vault id validated first so a caller cannot shape an arbitrary ref.
pub(crate) fn account_vault_key_ref(vault_id: &str) -> Result<String> {
    validate_vault_id(vault_id)?;
    Ok(secret_ref_for_vault(vault_id))
}

/// Deletes the account namespace's records (`configSyncAccount/*`, §6.5).
/// A missing record is not an error, so `clear` is idempotent.
pub(crate) fn clear_account_namespace(st: &AppState) -> Result<()> {
    st.db.kv_delete(ACCOUNT_NS, ACCOUNT_CONFIG_KEY)?;
    st.db.kv_delete(ACCOUNT_NS, ROTATION_KEY)?;
    Ok(())
}

/// Deletes one account vault's local cache directory (`config-sync/account/{vaultId}`).
/// The cache is derived data; the remote vault and the S3 cache are untouched.
pub(crate) fn remove_account_cache(st: &AppState, vault_id: &str) -> Result<()> {
    let dir = account_cache_dir(st, vault_id)?;
    if dir.exists() {
        fs::remove_dir_all(&dir)?;
    }
    Ok(())
}

/// §6.11: the account backend's fixed category policy. v1 syncs provider
/// configuration and its API keys only; every other domain stays unselected
/// until P6 opens it, and the S3 page's category selection is not consulted.
pub(crate) fn account_categories() -> BTreeMap<String, bool> {
    let mut values = BTreeMap::new();
    for domain in domains::ALL_DOMAINS {
        values.insert(domain.to_string(), domain == domains::DOMAIN_PROVIDERS);
    }
    values.insert("credentials".to_string(), true);
    values
}

/// §6.10: the public projection of a rotation record, `{ stagedVaultId, phase }`.
/// A record written by `markRotationPending` names no staged vault yet, so the
/// id is absent while the phase is `pending`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AccountRotation {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub staged_vault_id: Option<String>,
    pub phase: String,
}

/// §6.10: the upload gate asks only whether a rotation record exists. HC-08
/// writes the full record; a record this build cannot project still closes
/// the gate.
pub(crate) fn rotation_record_present(st: &AppState) -> Result<bool> {
    Ok(st.db.kv_get(ACCOUNT_NS, ROTATION_KEY)?.is_some())
}

/// The rotation record's `stagedVaultId`/`phase` for `PublicState.account`.
pub(crate) fn load_rotation(st: &AppState) -> Result<Option<AccountRotation>> {
    let Some(value) = st.db.kv_get(ACCOUNT_NS, ROTATION_KEY)? else {
        return Ok(None);
    };
    Ok(serde_json::from_value(value).ok())
}
