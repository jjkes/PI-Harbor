//! The account RPCs host-core keeps private (detailed design §6.7, §6.8; task HC-06).
//!
//! Two groups live here. P2 added the device wrapping key and the recovery
//! wrapping public key. P5 adds the `configSync.account.*` calls Main drives
//! the account vault backend with: the in-memory relay credential, the vault
//! key create/wrap/unwrap round trip, the backend switch and the three `clear`
//! scopes. Every answer carries public material only: the vault key and the
//! wrapping private keys stay in `SecretStore`, the relay access token stays in
//! `AccountCredentialSlot` in memory, and no error repeats any of them. The
//! module also owns the reserved-prefix rule that keeps `secrets.*` callers
//! away from host-core's own entries — `config_sync` stores the machine's vault
//! key under that prefix.
//!
//! `markRotationPending`, `stageRotation` and `reconcileRotation` belong to
//! the rotation state machine in `config_sync/rotation.rs` (HC-08) and are
//! dispatched here like every other account RPC.
//!
//! `resolveRollback` and `observePeerHead` live in `config_sync/rollback.rs`
//! (HC-07); the dispatcher below forwards to them.

use std::sync::Arc;

use anyhow::{anyhow, bail, Context, Result};
use base64::engine::general_purpose::{STANDARD as B64, URL_SAFE_NO_PAD as B64URL};
use base64::Engine as _;
use rand::{rng, RngExt};
use reqwest::Url;
use serde_json::{json, Value};
use tokio::sync::{mpsc, Mutex};
use zeroize::Zeroizing;

use crate::config_sync::engine::{
    account_vault_key_ref, activate_account_backend, activate_s3_backend, clear_account_namespace,
    device_wrap_header, load_account_config, remove_account_cache, AccountConfigRecord,
    AccountConnection, AccountSyncState,
};
use crate::config_sync::{
    validate_vault_id, vault_key_from_b64, CredentialTarget, RelayTransport, StoredVaultHeader,
    VaultKey,
};
use crate::secrets::SecretStore;
use crate::state::AppState;
use crate::wrap::{
    create_wrap_key, open_vault_key, recovery_wrap_key_from_recovery_key, seal_vault_key,
    wrap_ct_hash, wrap_info, wrap_key_from_bytes, WrapKeyPair, WrappedKey, RECOVERY_KEY_BYTES,
    VAULT_KEY_BYTES,
};

/// Secret references host-core owns. A renderer may neither read nor overwrite
/// them (HC-06).
const RESERVED_SECRET_PREFIXES: &[&str] = &["secret:config-sync:"];

/// §6.8: the recipients of one `wrapVaultKey` call are bounded by the relay's
/// device limit (16 devices, overview design §15).
const MAX_WRAP_RECIPIENTS: usize = 16;
/// The largest integer `wrap_info` (appendix D) encodes (`Number.MAX_SAFE_INTEGER`).
const MAX_SAFE_GENERATION: u64 = 9_007_199_254_740_991;
/// Bound on account, device and vault identifiers before they become part of
/// a secret reference or a wrap `info`.
const MAX_IDENTIFIER_BYTES: usize = 256;
/// Bound on a recipient id (`deviceId` or `recovery-<fingerprint>`).
const MAX_RECIPIENT_BYTES: usize = 128;
/// Bound on a base64url field accepted by `unwrapVaultKey` before decoding, so
/// a caller cannot make host-core allocate an arbitrary buffer.
const MAX_WRAPPED_FIELD_BYTES: usize = 256;
/// The relay access token length the credential slot enforces (§6.6).
const MAX_TOKEN_BYTES: usize = 8192;
/// Placeholder object limit of the transport used for `GET /v1/vault/probe`.
/// A probe writes nothing, so the real value is the one the probe reports and
/// `configure` stores in `AccountConnection.maxObjectBytes`.
const PROBE_MAX_OBJECT_BYTES: u64 = 64 * 1024 * 1024;
/// AES-256-GCM tag length at the end of a wrapped vault key (`wrap.rs`).
const WRAP_TAG_BYTES: usize = 16;

/// Refuse a `secrets.*` call on a reference host-core owns. The message is fixed:
/// it never repeats the reference, so a log line cannot name an account's key.
pub fn reject_reserved_secret(secret_ref: &str) -> Result<()> {
    if RESERVED_SECRET_PREFIXES
        .iter()
        .any(|prefix| secret_ref.starts_with(prefix))
    {
        bail!("this secret reference is reserved for host-core");
    }
    Ok(())
}

/// `secret:config-sync:account:{accountId}:{deviceId}:wrap-key` (§6.5, §6.7).
fn wrap_key_ref(account_id: &str, device_id: &str) -> String {
    format!("secret:config-sync:account:{account_id}:{device_id}:wrap-key")
}

/// `createWrapKey`: idempotent by contract. A device whose public key is already
/// on the chain must get the same key back — regenerating it would leave this
/// machine unable to open anything wrapped to that device (§6.7).
pub fn create_wrap_key_rpc(secrets: &SecretStore, params: &Value) -> Result<Value> {
    let account_id = required_str(params, "accountId")?;
    let device_id = required_str(params, "deviceId")?;
    let reference = wrap_key_ref(account_id, device_id);

    if let Some(stored) = secrets.get(&reference)? {
        let bytes = Zeroizing::new(
            B64URL
                .decode(stored.trim())
                .context("the stored wrapping key is not base64url")?,
        );
        let pair = wrap_key_from_bytes(&bytes)?;
        return Ok(json!({ "wrapPub": B64URL.encode(pair.public_key()) }));
    }

    let pair = create_wrap_key();
    let stored = Zeroizing::new(B64URL.encode(pair.secret_bytes()));
    secrets.set(&reference, &stored)?;
    Ok(json!({ "wrapPub": B64URL.encode(pair.public_key()) }))
}

/// `recoveryWrapPub`: the wrapping public key of a recovery key and the
/// recipient id relay-client addresses it by (§3.9, §6.7, §6.8).
///
/// The caller passes R itself, base64url of the 32 bytes. The derivation runs
/// here and nowhere else, so relay-client keeps only the signing half (§3.9);
/// every intermediate buffer on the way is wiped. `recipient` is `recovery-`
/// plus the first twelve lowercase Crockford base32 characters of
/// `SHA-256(wrapPub)`, the same encoding relay-client's `recoveryRecipient`
/// produces (appendix D).
pub fn recovery_wrap_pub_rpc(params: &Value) -> Result<Value> {
    let encoded = required_str(params, "recoveryKey")?;
    let decoded = Zeroizing::new(
        B64URL
            .decode(encoded)
            .context("recoveryKey is not base64url")?,
    );
    let key: [u8; RECOVERY_KEY_BYTES] = decoded.as_slice().try_into().map_err(|_| {
        anyhow!(
            "a recovery key is {RECOVERY_KEY_BYTES} bytes, not {}",
            decoded.len()
        )
    })?;
    let pair = recovery_wrap_key_from_recovery_key(&key)?;
    let wrap_pub = pair.public_key();
    Ok(json!({
        "wrapPub": B64URL.encode(wrap_pub),
        "recipient": recovery_recipient(wrap_pub),
    }))
}

/// The canonical lowercase Crockford base32 alphabet (appendix D).
const CROCKFORD: &[u8; 32] = b"0123456789abcdefghjkmnpqrstvwxyz";
/// `recovery-` plus this many Crockford characters of the key hash (§3.9).
const RECOVERY_RECIPIENT_CHARS: usize = 12;

/// Lowercase Crockford base32, high bits first, zero-padded last group, no
/// padding characters. Identical to relay-client's `crockfordBase32`.
fn crockford_base32(bytes: &[u8]) -> String {
    let mut text = String::with_capacity(bytes.len() * 8 / 5 + 2);
    let mut buffer: u32 = 0;
    let mut bits: u32 = 0;
    for &byte in bytes {
        buffer = (buffer << 8) | u32::from(byte);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            text.push(CROCKFORD[((buffer >> bits) & 31) as usize] as char);
        }
        buffer &= (1 << bits) - 1;
    }
    if bits > 0 {
        text.push(CROCKFORD[((buffer << (5 - bits)) & 31) as usize] as char);
    }
    text
}

/// §3.9: `recovery-` plus twelve Crockford characters of `SHA-256(wrapPub)`.
fn recovery_recipient(wrap_pub: &[u8; 32]) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(wrap_pub);
    let encoded = crockford_base32(&digest);
    format!(
        "recovery-{}",
        &encoded[..RECOVERY_RECIPIENT_CHARS.min(encoded.len())]
    )
}

/// The `configSync.account.*` dispatcher (§6.8). `method` is the part after
/// the `configSync.account.` prefix; `rpc/config_sync_rpc.rs` strips it and
/// `rpc/mod.rs` maps the error string to its numeric code.
pub(crate) async fn handle(
    state: Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
    tx: mpsc::UnboundedSender<String>,
) -> Result<Value> {
    match method {
        // P2 handlers, also reachable under the `configSync.account.` prefix.
        "createWrapKey" => {
            let st = state.lock().await;
            create_wrap_key_rpc(&st.secrets, &params)
        }
        "recoveryWrapPub" => recovery_wrap_pub_rpc(&params),
        "setCredentials" => {
            let (result, credential_ready) = {
                let st = state.lock().await;
                let result = set_credentials_rpc(&st, &params)?;
                (result, !st.config_sync_credentials.schedule_blocked())
            };
            if credential_ready {
                // §6.6: a new token makes the account backend runnable again,
                // so schedule a run now instead of waiting for the 30-second
                // scheduler tick.
                let state = state.clone();
                let tx = tx.clone();
                tokio::spawn(async move {
                    let _ = crate::config_sync::engine::sync_if_enabled(state, tx).await;
                });
            }
            Ok(result)
        }
        "createVaultKey" => {
            let st = state.lock().await;
            create_vault_key_rpc(&st.secrets, &params)
        }
        "wrapVaultKey" => {
            let st = state.lock().await;
            wrap_vault_key_rpc(&st.secrets, &params)
        }
        "unwrapVaultKey" => {
            let st = state.lock().await;
            unwrap_vault_key_rpc(&st, &params)
        }
        "markRotationPending" => {
            let vault_id = required_identifier(&params, "vaultId")?;
            validate_vault_id(&vault_id)?;
            crate::config_sync::engine::mark_rotation_pending(state, &vault_id, &tx).await
        }
        "stageRotation" => {
            let account_id = required_identifier(&params, "accountId")?;
            let old_vault_id = required_identifier(&params, "oldVaultId")?;
            validate_vault_id(&old_vault_id)?;
            let new_generation = named_generation(&params, "newGeneration")?;
            crate::config_sync::engine::stage_rotation(
                state,
                &account_id,
                &old_vault_id,
                new_generation,
                &tx,
            )
            .await
        }
        "reconcileRotation" => {
            let chain_vault_id = required_identifier(&params, "chainVaultId")?;
            validate_vault_id(&chain_vault_id)?;
            let chain_generation = named_generation(&params, "chainGeneration")?;
            crate::config_sync::engine::reconcile_rotation(
                state,
                &chain_vault_id,
                chain_generation,
                &tx,
            )
            .await
        }
        "resolveRollback" => crate::config_sync::engine::resolve_rollback(state, &params, tx).await,
        "observePeerHead" => crate::config_sync::engine::observe_peer_head(state, &params).await,
        "clear" => clear_rpc(&state, &params).await,
        "configure" => configure_rpc(&state, &params, &tx).await,
        _ => bail!("CONFIG_SYNC_INVALID: unknown account sync method"),
    }
}

/// `setCredentials` (§6.6): replace the in-memory relay credential and bump
/// the epoch. The token is never persisted and never repeated in a response or
/// an error.
///
/// The identity must match the configured account backend when one exists; a
/// push for another origin, account or device is refused and the slot stays
/// unchanged. Before the first `configure` there is no account configuration
/// to compare against, so the first push binds the slot to the identity it
/// carries — otherwise `configure` could never authenticate its probe.
pub fn set_credentials_rpc(st: &AppState, params: &Value) -> Result<Value> {
    let relay_origin = normalize_relay_origin(required_str(params, "relayOrigin")?)?;
    let account_id = required_identifier(params, "accountId")?;
    let device_id = required_identifier(params, "deviceId")?;
    let access_token = required_str(params, "accessToken")?;
    let expires_at = required_i64(params, "expiresAt")?;
    // Checked before binding the slot, so an invalid token leaves the slot
    // exactly as it was. The slot repeats this check as its own invariant.
    if access_token.is_empty()
        || access_token.len() > MAX_TOKEN_BYTES
        || !access_token.bytes().all(|byte| byte.is_ascii_graphic())
    {
        bail!("CONFIG_SYNC_INVALID: the relay access token is not a valid token");
    }

    let target = match load_account_config(st)? {
        Some(record) => {
            let connection = record.connection;
            if connection.relay_origin != relay_origin
                || connection.account_id != account_id
                || connection.device_id != device_id
            {
                bail!("CONFIG_SYNC_INVALID: relay credentials do not match the configured account");
            }
            CredentialTarget {
                relay_origin: connection.relay_origin,
                account_id: connection.account_id,
                device_id: connection.device_id,
            }
        }
        None => CredentialTarget {
            relay_origin,
            account_id,
            device_id,
        },
    };
    let slot = &st.config_sync_credentials;
    slot.bind(target.clone());
    let epoch = slot.set_credentials(&target, access_token, expires_at)?;
    Ok(json!({ "epoch": epoch }))
}

/// `createVaultKey` (§6.8): a fresh account vault id and a random 32-byte
/// vault key stored under `secret_ref_for_vault(vaultId)`. Only the id leaves
/// host-core; the key never appears in a response or an error.
pub fn create_vault_key_rpc(secrets: &SecretStore, params: &Value) -> Result<Value> {
    required_identifier(params, "accountId")?;
    let vault_id = uuid::Uuid::new_v4().simple().to_string();
    let mut raw = Zeroizing::new([0u8; VAULT_KEY_BYTES]);
    rng().fill(raw.as_mut_slice());
    secrets.set(&account_vault_key_ref(&vault_id)?, &encode_vault_key(&raw))?;
    Ok(json!({ "vaultId": vault_id }))
}

/// `wrapVaultKey` (§6.7, §6.8): seal this machine's vault key for each
/// recipient with HPKE. Every field of the answer is public ciphertext or a
/// recipient id; the vault key and the derived AEAD keys never leave the call.
pub fn wrap_vault_key_rpc(secrets: &SecretStore, params: &Value) -> Result<Value> {
    let account_id = required_identifier(params, "accountId")?;
    let vault_id = required_identifier(params, "vaultId")?;
    validate_vault_id(&vault_id)?;
    let generation = required_generation(params)?;
    let recipients = params
        .get("recipients")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: recipients must be an array"))?;
    if recipients.is_empty() || recipients.len() > MAX_WRAP_RECIPIENTS {
        bail!("CONFIG_SYNC_INVALID: one to {MAX_WRAP_RECIPIENTS} recipients are required");
    }
    let recipients = recipients
        .iter()
        .map(recipient_wrap_pub)
        .collect::<Result<Vec<_>>>()?;
    let raw = read_vault_key(secrets, &vault_id)?;
    let vault_key = VaultKey(*raw);
    let mut wraps = Vec::with_capacity(recipients.len());
    for (recipient, wrap_pub) in recipients {
        let info = wrap_info(&account_id, &vault_id, generation, &recipient)
            .map_err(|error| anyhow!("CONFIG_SYNC_INVALID: {error}"))?;
        let wrapped = seal_vault_key(&wrap_pub, &info, &[], &vault_key)?;
        wraps.push(wrap_json(&recipient, &wrapped));
    }
    Ok(json!({ "wraps": wraps }))
}

/// `unwrapVaultKey` (§6.7, §6.8): open a wrapped vault key with this device's
/// wrapping key, or with the recovery wrapping key when `recoveryKey` is
/// given, and store it under `secret_ref_for_vault(vaultId)`.
///
/// A key that differs from one already stored for the vault — or a stored
/// value that cannot be read back — is refused with `VAULT_KEY_UNTRUSTED` and
/// never overwritten: a different key means the wrap was not made for this
/// vault. The answer is always `{}`; the vault key never crosses the boundary.
pub fn unwrap_vault_key_rpc(st: &AppState, params: &Value) -> Result<Value> {
    let account_id = required_identifier(params, "accountId")?;
    let vault_id = required_identifier(params, "vaultId")?;
    validate_vault_id(&vault_id)?;
    let generation = required_generation(params)?;
    let recipient = required_recipient(params, "recipient")?;
    let enc = decode_b64url(required_str(params, "enc")?)
        .map_err(|_| anyhow!("CONFIG_SYNC_INVALID: enc is not base64url"))?;
    let enc: [u8; 32] = enc
        .as_slice()
        .try_into()
        .map_err(|_| anyhow!("CONFIG_SYNC_INVALID: enc must be 32 bytes"))?;
    let ct = decode_b64url(required_str(params, "ct")?)
        .map_err(|_| anyhow!("CONFIG_SYNC_INVALID: ct is not base64url"))?;
    if ct.len() != VAULT_KEY_BYTES + WRAP_TAG_BYTES {
        bail!("CONFIG_SYNC_INVALID: the wrapped vault key has an invalid length");
    }
    let pair = match params.get("recoveryKey") {
        None | Some(Value::Null) => device_wrap_key_pair(st, &account_id, params)?,
        Some(Value::String(encoded)) => recovery_wrap_key_pair(encoded)?,
        Some(_) => bail!("CONFIG_SYNC_INVALID: recoveryKey must be text"),
    };
    let info = wrap_info(&account_id, &vault_id, generation, &recipient)
        .map_err(|error| anyhow!("CONFIG_SYNC_INVALID: {error}"))?;
    let ct_hash = wrap_ct_hash(&enc, &ct);
    let key = Zeroizing::new(open_vault_key(&pair, &enc, &ct, &ct_hash, &info, &[])?.0);
    store_unwrapped_vault_key(st, &vault_id, &key)?;
    Ok(json!({}))
}

/// Deletes one account vault key and its local cache: the `superseded` scope of
/// §6.8. The account namespace, the token and the wrapping key all stay.
fn clear_superseded_vault(st: &AppState, vault_id: &str) -> Result<()> {
    st.secrets.delete(&account_vault_key_ref(vault_id)?)?;
    remove_account_cache(st, vault_id)
}

/// The three `clear` scopes of §6.8. None of them touches provider settings or
/// provider credentials; only the account backend's own records, the
/// credential slot and account vault keys and caches are removed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ClearScope {
    SignOut,
    Removed,
    Superseded,
}

fn parse_clear_scope(params: &Value) -> Result<ClearScope> {
    match required_str(params, "scope")? {
        "signOut" => Ok(ClearScope::SignOut),
        "removed" => Ok(ClearScope::Removed),
        "superseded" => Ok(ClearScope::Superseded),
        _ => bail!("CONFIG_SYNC_INVALID: scope must be signOut, removed or superseded"),
    }
}

async fn clear_rpc(state: &Arc<Mutex<AppState>>, params: &Value) -> Result<Value> {
    let scope = parse_clear_scope(params)?;
    let requested_vault = match params.get("vaultId") {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) => {
            let vault_id = value.trim().to_string();
            validate_vault_id(&vault_id)?;
            Some(vault_id)
        }
        Some(_) => bail!("CONFIG_SYNC_INVALID: vaultId must be text"),
    };
    if scope == ClearScope::Superseded && requested_vault.is_none() {
        bail!("CONFIG_SYNC_INVALID: vaultId is required for the superseded scope");
    }
    let sync_lock = {
        let st = state.lock().await;
        st.config_sync_lock.clone()
    };
    let _sync_guard = sync_lock.lock().await;
    let st = state.lock().await;
    match scope {
        ClearScope::Superseded => {
            let vault_id = requested_vault.as_deref().unwrap_or_default();
            // §6.8: `superseded` names a vault the chain and this device have
            // already left. Clearing the active vault, or any vault a rotation
            // still holds (the vault being replaced and the staged one), would
            // break the account backend or turn an abort into data loss.
            let active_vault = load_account_config(&st)?.map(|record| record.connection.vault_id);
            if active_vault.as_deref() == Some(vault_id) {
                bail!(
                    "CONFIG_SYNC_CONFLICT: the superseded scope cannot clear the active account vault"
                );
            }
            if crate::config_sync::engine::rotation_vault_ids(&st)?
                .iter()
                .any(|id| id == vault_id)
            {
                bail!(
                    "CONFIG_SYNC_CONFLICT: the superseded scope cannot clear a vault a rotation still holds"
                );
            }
            clear_superseded_vault(&st, vault_id)?;
        }
        ClearScope::SignOut | ClearScope::Removed => {
            let record = load_account_config(&st)?;
            // §6.8: signOut and removed drop every vault key this account owns,
            // including every vault a pending rotation names. The keys go first
            // and the namespace last, so a crash in between leaves the ids
            // `clear` needs to finish the job.
            let mut vault_ids = crate::config_sync::engine::rotation_vault_ids(&st)?;
            if let Some(record) = record.as_ref() {
                vault_ids.push(record.connection.vault_id.clone());
            }
            vault_ids.sort();
            vault_ids.dedup();
            for vault_id in &vault_ids {
                clear_superseded_vault(&st, vault_id)?;
            }
            if scope == ClearScope::Removed {
                if let Some(record) = record.as_ref() {
                    // §6.8: the device left the chain, so its wrapping key
                    // cannot be reused and is removed with the rest.
                    st.secrets.delete(&wrap_key_ref(
                        &record.connection.account_id,
                        &record.connection.device_id,
                    ))?;
                }
            }
            st.config_sync_credentials.clear();
            // §6.5: drop the active-backend record and restore S3 last.
            activate_s3_backend(&st)?;
            clear_account_namespace(&st)?;
        }
    }
    Ok(json!({}))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ConfigureMode {
    Create,
    Join,
}

/// `configure` (§6.5, §6.8): switch the active backend to an account vault and
/// bring the vault to a working head.
///
/// Order: parameter validation, the local vault key check (the existing
/// `CONFIG_SYNC_LOCKED` error when it is missing), the relay probe
/// (conditional writes and `maxObjectBytes`), the backend switch through
/// `activate_account_backend` (account namespace first, S3 paused without
/// deleting its data), then one account-backend sync: `create` writes the new
/// head, `join` pulls the remote revision and merges it through the existing
/// three-way merge. A join without a remote head is refused, because there is
/// nothing to merge against. The sync lock and the state lock are released
/// before that run, which takes both itself.
async fn configure_rpc(
    state: &Arc<Mutex<AppState>>,
    params: &Value,
    tx: &mpsc::UnboundedSender<String>,
) -> Result<Value> {
    let relay_origin = normalize_relay_origin(required_str(params, "relayOrigin")?)?;
    let origin = Url::parse(&relay_origin)?;
    let account_id = required_identifier(params, "accountId")?;
    let device_id = required_identifier(params, "deviceId")?;
    let vault_id = required_identifier(params, "vaultId")?;
    validate_vault_id(&vault_id)?;
    let generation = required_generation(params)?;
    let mode = match required_str(params, "mode")? {
        "create" => ConfigureMode::Create,
        "join" => ConfigureMode::Join,
        _ => bail!("CONFIG_SYNC_INVALID: mode must be create or join"),
    };
    let header = device_wrap_header(&vault_id, generation)?;
    let key_ref = account_vault_key_ref(&vault_id)?;
    let target = CredentialTarget {
        relay_origin: relay_origin.clone(),
        account_id: account_id.clone(),
        device_id: device_id.clone(),
    };

    let sync_lock = {
        let st = state.lock().await;
        st.config_sync_lock.clone()
    };
    {
        let _sync_guard = sync_lock.lock().await;
        let transport = {
            let st = state.lock().await;
            let slot = st.config_sync_credentials.clone();
            // The shared origin policy (relay origin allowed by the network
            // policy), the conflicting-account check and the local vault key all
            // run before any request; the token is only needed by the probe.
            let transport = RelayTransport::new(
                origin,
                vault_id.clone(),
                slot.clone(),
                PROBE_MAX_OBJECT_BYTES,
            )?;
            ensure_same_account(&st, &target)?;
            require_account_vault_key(&st, &key_ref)?;
            // Bind the slot to the identity being configured so the token Main
            // pushed for it authenticates the probe; a token for another identity
            // is dropped by `bind`.
            slot.bind(target.clone());
            transport
        };
        let probe = transport.probe().await?;
        if !probe.conditional_writes {
            bail!("CONFIG_SYNC_UNSUPPORTED: relay vault did not prove reliable conditional writes");
        }
        let Some(max_object_bytes) = probe.max_object_bytes.filter(|limit| *limit > 0) else {
            bail!("CONFIG_SYNC_UNSUPPORTED: relay vault probe did not report an object size limit");
        };

        let st = state.lock().await;
        // Re-check after the network round-trip: the key could have been cleared
        // and the account namespace is shared with `clear`.
        require_account_vault_key(&st, &key_ref)?;
        let existing_record = load_account_config(&st)?;
        let sync_state = match &existing_record {
            Some(existing) => {
                ensure_same_account(&st, &target)?;
                if existing.connection.vault_id == vault_id {
                    existing.state.clone()
                } else {
                    AccountSyncState::default()
                }
            }
            None => AccountSyncState::default(),
        };
        let record = AccountConfigRecord {
            connection: AccountConnection {
                relay_origin,
                account_id,
                device_id,
                vault_id,
                generation,
                header: StoredVaultHeader::DeviceWrap(header),
                max_object_bytes,
            },
            state: sync_state,
        };
        // §6.10 ("不丢改动"): a device that joins the vault of a rotation it
        // took part in keeps the local baseline of the vault the rotation
        // replaces, so its local deletions read as tombstones against the new
        // vault. Only a vault a rotation record names qualifies — any other
        // switch stays a first join — and the copy happens before the switch,
        // so a crash in between leaves it already in place for the retry.
        if let Some(existing) = existing_record.as_ref() {
            let rotated_from = crate::config_sync::engine::rotation_vault_ids(&st)?;
            if existing.connection.vault_id != record.connection.vault_id
                && rotated_from
                    .iter()
                    .any(|named| named == &existing.connection.vault_id)
            {
                let old_key = st
                    .secrets
                    .get(&account_vault_key_ref(&existing.connection.vault_id)?)?
                    .map(|stored| vault_key_from_b64(&stored))
                    .transpose()
                    .map_err(|_| {
                        anyhow!(
                            "CONFIG_SYNC_CRYPTO: the stored vault key for the old vault is unreadable"
                        )
                    })?;
                let new_key = st
                    .secrets
                    .get(&account_vault_key_ref(&record.connection.vault_id)?)?
                    .map(|stored| vault_key_from_b64(&stored))
                    .transpose()
                    .map_err(|_| {
                        anyhow!("CONFIG_SYNC_CRYPTO: the stored vault key is unreadable")
                    })?;
                if let (Some(old_key), Some(new_key)) = (old_key, new_key) {
                    crate::config_sync::engine::carry_baseline_across_vaults(
                        &st,
                        &existing.connection.vault_id,
                        &old_key,
                        &record.connection.vault_id,
                        &new_key,
                    )?;
                }
            }
        }
        // §6.5: the account namespace is written first and the active record
        // last, so a crash leaves either S3 or a complete switch. S3's local
        // state and remote objects are never deleted.
        activate_account_backend(&st, &record)?;
        st.config_sync_credentials.bind(target);
        // §6.10: a rotation record that does not name this vault belongs to a
        // rotation that is over; it must not keep the new vault's gate closed.
        // Running last lets the carry above still see the old rotation.
        crate::config_sync::engine::settle_rotation_for_configure(
            &st,
            &record.connection.vault_id,
        )?;
    }

    if mode == ConfigureMode::Join {
        // §6.8: `join` merges against the remote head; without one there is
        // nothing to join.
        crate::config_sync::engine::require_account_remote_head(state).await?;
    }
    // One account-backend run: `create` writes the new head, `join` pulls and
    // merges. A retry after a crash finds the switch already applied and runs
    // the sync again.
    crate::config_sync::engine::run_account_sync(state.clone(), tx.clone()).await?;
    Ok(json!({}))
}

/// §6.8: without the local vault key the device cannot sync the vault; report
/// the existing locked error. The key exists after `createVaultKey` or
/// `unwrapVaultKey`.
fn require_account_vault_key(st: &AppState, key_ref: &str) -> Result<()> {
    if st.secrets.get(key_ref)?.is_none() {
        bail!("CONFIG_SYNC_LOCKED: the vault key for this account vault is not available");
    }
    Ok(())
}

/// An account configuration for another account, device or relay origin must
/// not be replaced silently: switching accounts goes through `clear` first.
/// Re-configuring the same identity (a new vault and generation after a
/// rotation, or a retry) is allowed.
fn ensure_same_account(st: &AppState, target: &CredentialTarget) -> Result<()> {
    let Some(existing) = load_account_config(st)? else {
        return Ok(());
    };
    let connection = existing.connection;
    if connection.relay_origin != target.relay_origin
        || connection.account_id != target.account_id
        || connection.device_id != target.device_id
    {
        bail!(
            "CONFIG_SYNC_CONFLICT: another account vault is configured; clear it before configuring this one"
        );
    }
    Ok(())
}

/// `[{ recipient, wrapPub }]` → `(recipient, wrapPub bytes)`.
fn recipient_wrap_pub(entry: &Value) -> Result<(String, [u8; 32])> {
    let recipient = required_recipient(entry, "recipient")?;
    let encoded = entry
        .get("wrapPub")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: every recipient needs a wrapPub"))?;
    let decoded = decode_b64url(encoded)
        .map_err(|_| anyhow!("CONFIG_SYNC_INVALID: a recipient wrapPub is not base64url"))?;
    let wrap_pub: [u8; 32] = decoded
        .as_slice()
        .try_into()
        .map_err(|_| anyhow!("CONFIG_SYNC_INVALID: a recipient wrapPub is not 32 bytes"))?;
    Ok((recipient, wrap_pub))
}

/// One wire wrap object: `{ recipient, enc, ct, ctHash }`, base64url fields.
fn wrap_json(recipient: &str, wrapped: &WrappedKey) -> Value {
    json!({
        "recipient": recipient,
        "enc": B64URL.encode(wrapped.enc),
        "ct": B64URL.encode(&wrapped.ct),
        "ctHash": B64URL.encode(wrapped.ct_hash),
    })
}

/// Reads the vault key `createVaultKey` or `unwrapVaultKey` stored for this
/// vault into a buffer that is wiped on drop.
fn read_vault_key(
    secrets: &SecretStore,
    vault_id: &str,
) -> Result<Zeroizing<[u8; VAULT_KEY_BYTES]>> {
    let reference = account_vault_key_ref(vault_id)?;
    let stored = secrets.get(&reference)?.ok_or_else(|| {
        anyhow!("CONFIG_SYNC_LOCKED: the vault key for this account vault is not available")
    })?;
    let stored = Zeroizing::new(stored);
    let key = vault_key_from_b64(&stored).map_err(|_| {
        anyhow!("CONFIG_SYNC_CRYPTO: the stored vault key for this account vault is unreadable")
    })?;
    Ok(Zeroizing::new(*key.as_bytes()))
}

/// The SecretStore encoding of a vault key, identical to `vault_key_b64`
/// (standard base64), in a buffer that is wiped on drop.
fn encode_vault_key(raw: &[u8; VAULT_KEY_BYTES]) -> Zeroizing<String> {
    Zeroizing::new(B64.encode(raw))
}

/// Stores the unwrapped key unless this vault already has one. A stored key
/// that differs — or that cannot be read back — is never overwritten: a
/// different key means the wrap was not made for this vault (§6.7).
fn store_unwrapped_vault_key(
    st: &AppState,
    vault_id: &str,
    key: &[u8; VAULT_KEY_BYTES],
) -> Result<()> {
    let reference = account_vault_key_ref(vault_id)?;
    if let Some(stored) = st.secrets.get(&reference)? {
        let stored = Zeroizing::new(stored);
        let matches = vault_key_from_b64(&stored)
            .map(|existing| existing.as_bytes() == key)
            .unwrap_or(false);
        if !matches {
            bail!("VAULT_KEY_UNTRUSTED: the unwrapped vault key does not match the one stored for this vault");
        }
        return Ok(());
    }
    st.secrets.set(&reference, &encode_vault_key(key))?;
    Ok(())
}

/// The device wrapping pair of this account (§6.5 ref
/// `secret:config-sync:account:{accountId}:{deviceId}:wrap-key`).
///
/// `deviceId` comes from the account configuration of this account. §6.8 does
/// not put a device id in `unwrapVaultKey`, but the first join has no account
/// configuration yet, so an explicit `deviceId` parameter is accepted as well.
fn device_wrap_key_pair(st: &AppState, account_id: &str, params: &Value) -> Result<WrapKeyPair> {
    let device_id = match params.get("deviceId") {
        None | Some(Value::Null) => load_account_config(st)?
            .filter(|record| record.connection.account_id == account_id)
            .map(|record| record.connection.device_id)
            .ok_or_else(|| {
                anyhow!("CONFIG_SYNC_LOCKED: this device has no wrapping key for the account")
            })?,
        Some(Value::String(_)) => required_identifier(params, "deviceId")?,
        Some(_) => bail!("CONFIG_SYNC_INVALID: deviceId must be text"),
    };
    let reference = wrap_key_ref(account_id, &device_id);
    let stored = st.secrets.get(&reference)?.ok_or_else(|| {
        anyhow!("CONFIG_SYNC_LOCKED: this device has no wrapping key for the account")
    })?;
    let stored = Zeroizing::new(stored);
    let bytes =
        Zeroizing::new(B64URL.decode(stored.trim()).map_err(|_| {
            anyhow!("CONFIG_SYNC_CRYPTO: the stored wrapping key is not base64url")
        })?);
    wrap_key_from_bytes(&bytes)
        .map_err(|_| anyhow!("CONFIG_SYNC_CRYPTO: the stored wrapping key is malformed"))
}

/// The recovery wrapping pair derived from R (§3.9). The recovery key is
/// passed for this call only; it is decoded into a wiped buffer and never
/// stored.
fn recovery_wrap_key_pair(encoded: &str) -> Result<WrapKeyPair> {
    let decoded = Zeroizing::new(
        B64URL
            .decode(encoded)
            .map_err(|_| anyhow!("CONFIG_SYNC_INVALID: recoveryKey is not base64url"))?,
    );
    let key: [u8; RECOVERY_KEY_BYTES] = decoded.as_slice().try_into().map_err(|_| {
        anyhow!(
            "CONFIG_SYNC_INVALID: a recovery key is {RECOVERY_KEY_BYTES} bytes, not {}",
            decoded.len()
        )
    })?;
    recovery_wrap_key_from_recovery_key(&key)
        .map_err(|error| anyhow!("CONFIG_SYNC_INVALID: {error}"))
}

/// Decodes a bounded base64url field. The bound keeps a caller from making
/// host-core allocate an arbitrary buffer.
fn decode_b64url(encoded: &str) -> Result<Zeroizing<Vec<u8>>> {
    if encoded.len() > MAX_WRAPPED_FIELD_BYTES {
        bail!("the field is too long");
    }
    Ok(Zeroizing::new(B64URL.decode(encoded)?))
}

/// Trims a relay origin and drops a trailing slash, so `configure` and
/// `setCredentials` always compare the same string. It must parse as a URL.
fn normalize_relay_origin(raw: &str) -> Result<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        bail!("CONFIG_SYNC_INVALID: relayOrigin is required");
    }
    Url::parse(trimmed).map_err(|_| anyhow!("CONFIG_SYNC_INVALID: relayOrigin must be a URL"))?;
    Ok(trimmed.to_string())
}

fn required_identifier(params: &Value, name: &str) -> Result<String> {
    let value = required_str(params, name)?.trim();
    if value.is_empty()
        || value.len() > MAX_IDENTIFIER_BYTES
        || value
            .chars()
            .any(|character| character.is_control() || character.is_whitespace())
    {
        bail!("CONFIG_SYNC_INVALID: {name} is not a valid identifier");
    }
    Ok(value.to_string())
}

fn required_recipient(value: &Value, name: &str) -> Result<String> {
    let recipient = value
        .get(name)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|recipient| {
            !recipient.is_empty()
                && recipient.len() <= MAX_RECIPIENT_BYTES
                && !recipient
                    .chars()
                    .any(|character| character.is_control() || character.is_whitespace())
        })
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: {name} is not a valid recipient id"))?;
    Ok(recipient.to_string())
}

/// The generation must be a safe integer, because appendix D encodes it into
/// the wrap `info` and relay-client refuses anything else (§6.7).
fn required_generation(params: &Value) -> Result<u64> {
    params
        .get("generation")
        .and_then(Value::as_u64)
        .filter(|generation| *generation <= MAX_SAFE_GENERATION)
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: generation must be a safe integer"))
}

/// A generation parameter a rotation method names itself (§6.7: safe integer
/// only, the same bound `required_generation` applies to `generation`).
fn named_generation(params: &Value, name: &str) -> Result<u64> {
    params
        .get(name)
        .and_then(Value::as_u64)
        .filter(|generation| *generation <= MAX_SAFE_GENERATION)
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: {name} must be a safe integer"))
}

fn required_i64(params: &Value, name: &str) -> Result<i64> {
    params
        .get(name)
        .and_then(Value::as_i64)
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: {name} must be an integer"))
}

fn required_str<'a>(params: &'a Value, name: &str) -> Result<&'a str> {
    params
        .get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: {name} required"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (SecretStore, std::path::PathBuf) {
        let dir =
            std::env::temp_dir().join(format!("host-core-account-rpc-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let store = SecretStore::open(&dir).expect("secret store");
        (store, dir)
    }

    fn recovery_key() -> [u8; RECOVERY_KEY_BYTES] {
        let mut key = [0u8; RECOVERY_KEY_BYTES];
        for (index, byte) in key.iter_mut().enumerate() {
            *byte = index as u8;
        }
        key
    }

    #[test]
    fn create_wrap_key_is_idempotent_per_device() {
        let (store, dir) = store();
        let params = json!({ "accountId": "account-a", "deviceId": "device-1" });

        let first = create_wrap_key_rpc(&store, &params).expect("first call");
        let second = create_wrap_key_rpc(&store, &params).expect("second call");
        assert_eq!(first, second);

        // A different device gets a different key.
        let other = create_wrap_key_rpc(
            &store,
            &json!({ "accountId": "account-a", "deviceId": "device-2" }),
        )
        .expect("other device");
        assert_ne!(first, other);

        // The private half is stored, and it is not the public half.
        let stored = store
            .get("secret:config-sync:account:account-a:device-1:wrap-key")
            .expect("read secret")
            .expect("secret present");
        assert!(!stored.contains(first["wrapPub"].as_str().unwrap_or_default()));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_stored_key_survives_a_reopen() {
        let dir =
            std::env::temp_dir().join(format!("host-core-account-rpc-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let params = json!({ "accountId": "account-b", "deviceId": "device-1" });
        let first = {
            let store = SecretStore::open(&dir).expect("secret store");
            create_wrap_key_rpc(&store, &params).expect("first call")
        };
        let reopened = {
            let store = SecretStore::open(&dir).expect("secret store again");
            create_wrap_key_rpc(&store, &params).expect("after reopen")
        };
        assert_eq!(first, reopened);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn recovery_wrap_pub_matches_the_derivation_from_ikm() {
        let key = recovery_key();
        let encoded = B64URL.encode(key);
        let answered = recovery_wrap_pub_rpc(&json!({ "recoveryKey": encoded })).expect("rpc");
        let expected =
            crate::wrap::recovery_wrap_pub(&crate::wrap::recovery_wrap_ikm(&key)).expect("derive");
        assert_eq!(
            answered["wrapPub"].as_str().unwrap_or_default(),
            B64URL.encode(expected)
        );
    }

    #[test]
    fn recovery_wrap_pub_refuses_a_key_of_the_wrong_size() {
        let short = recovery_wrap_pub_rpc(&json!({ "recoveryKey": B64URL.encode([0u8; 31]) }));
        assert!(short
            .expect_err("short key")
            .to_string()
            .contains("32 bytes"));
        let missing = recovery_wrap_pub_rpc(&json!({}));
        assert!(missing
            .expect_err("missing key")
            .to_string()
            .contains("required"));
    }

    #[test]
    fn recovery_wrap_pub_returns_the_relay_client_recipient_encoding() {
        // Fixed vectors: `wrapPub = 00..1f` is the relay-client `ids.json`
        // vector (`recovery-cc6wtab6rgsp`); both recovery-key answers were
        // cross-checked against an independent Node implementation of the
        // §3.9 derivation (HKDF, RFC 9180 DeriveKeyPair, Crockford base32).
        let wrap_pub: [u8; 32] = core::array::from_fn(|index| index as u8);
        assert_eq!(recovery_recipient(&wrap_pub), "recovery-cc6wtab6rgsp");

        let key: [u8; RECOVERY_KEY_BYTES] = core::array::from_fn(|index| index as u8);
        let answered = recovery_wrap_pub_rpc(&json!({ "recoveryKey": B64URL.encode(key) }))
            .expect("recovery key 00..1f");
        assert_eq!(
            answered["wrapPub"].as_str().unwrap_or_default(),
            B64URL.encode(
                hex::decode("43d418ecd77c8b737a57b57fb8dcedb14fdb63a31face0df734847d18bd38e5d")
                    .expect("expected wrapPub hex")
            )
        );
        assert_eq!(
            answered["recipient"].as_str().unwrap_or_default(),
            "recovery-gq6qfpc9x94z"
        );
        let seven = recovery_wrap_pub_rpc(
            &json!({ "recoveryKey": B64URL.encode([7u8; RECOVERY_KEY_BYTES]) }),
        )
        .expect("recovery key 07*32");
        assert_eq!(
            seven["wrapPub"].as_str().unwrap_or_default(),
            B64URL.encode(
                hex::decode("5fb153d5f5e7aa5e5d8a7a76bb18160dadc03a2a170bb92836253bfd9587d375")
                    .expect("expected wrapPub hex")
            )
        );
        assert_eq!(
            seven["recipient"].as_str().unwrap_or_default(),
            "recovery-5yz6fs2vet93"
        );
        // The recipient always matches the wrap key it was derived from and
        // uses the `recovery-` plus twelve Crockford characters shape.
        for answer in [&answered, &seven] {
            let encoded = answer["wrapPub"].as_str().unwrap_or_default();
            let decoded = B64URL.decode(encoded).expect("wrapPub is base64url");
            let bytes: [u8; 32] = decoded.as_slice().try_into().expect("wrapPub is 32 bytes");
            assert_eq!(answer["recipient"], json!(recovery_recipient(&bytes)));
            let recipient = answer["recipient"].as_str().unwrap_or_default();
            let suffix = recipient.strip_prefix("recovery-").expect("prefix");
            assert_eq!(suffix.len(), RECOVERY_RECIPIENT_CHARS);
            assert!(suffix.bytes().all(|byte| CROCKFORD.contains(&byte)));
        }
    }

    #[test]
    fn reserved_secret_prefixes_are_refused() {
        let reserved = reject_reserved_secret("secret:config-sync:account:a:device:wrap-key");
        assert!(reserved
            .expect_err("reserved")
            .to_string()
            .contains("reserved"));
        reject_reserved_secret("secret:provider:openai:api_key")
            .expect("a provider key is allowed");
        reject_reserved_secret("secret:vendor-account:openai:oauth")
            .expect("an OAuth entry is allowed");
    }
}

#[cfg(test)]
#[path = "account_rpc_tests.rs"]
mod account_rpc_tests;
