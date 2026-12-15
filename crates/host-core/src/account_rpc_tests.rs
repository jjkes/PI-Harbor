//! Contract tests for the private `configSync.account.*` RPCs (detailed design
//! §6.6, §6.7, §6.8; task HC-06, T-HC-08, T-HC-09, T-HC-15).
//!
//! Response and error strings are asserted never to carry the vault key, the
//! wrapping private key or the relay token, because the same strings reach the
//! renderer and the logs.

use std::path::Path;
use std::sync::Arc;

use tokio::sync::Mutex;

use super::*;
use crate::config_sync::engine::{
    activate_account_backend, device_wrap_header, load_account_config, AccountConfigRecord,
    AccountConnection, AccountSyncState,
};
use crate::config_sync::{vault_key_from_b64, StoredVaultHeader};

const ACCOUNT: &str = "account-a";
const DEVICE: &str = "device-1";
const RELAY_ORIGIN: &str = "https://relay.example.test";
const S3_STATE_ID: &str = "00000000-0000-4000-8000-000000000001";
const S3_CONFIG_NS: &str = "configSyncS3";
const S3_CONFIG_KEY: &str = "config";
const ACTIVE_NS: &str = "configSyncBackend";
const ACTIVE_KEY: &str = "active";
const ACCOUNT_NS: &str = "configSyncAccount";
const ACCOUNT_KEY: &str = "config";
const PROVIDER_REF: &str = "secret:provider:openai:api_key";
const PROVIDER_VALUE: &str = "sk-fixture-provider";

fn app() -> (tempfile::TempDir, AppState) {
    let dir = tempfile::tempdir().expect("temp dir");
    let state = AppState::open(dir.path()).expect("open state");
    (dir, state)
}

fn account_record(
    account_id: &str,
    device_id: &str,
    vault_id: &str,
    generation: u64,
) -> Result<AccountConfigRecord> {
    Ok(AccountConfigRecord {
        connection: AccountConnection {
            relay_origin: RELAY_ORIGIN.into(),
            account_id: account_id.into(),
            device_id: device_id.into(),
            vault_id: vault_id.into(),
            generation,
            header: StoredVaultHeader::DeviceWrap(device_wrap_header(vault_id, generation)?),
            max_object_bytes: 4096,
        },
        state: AccountSyncState::default(),
    })
}

/// The S3 record the account switch pauses, written straight into kv: the S3
/// tests cover its own decoding, and clear must leave it alone apart from the
/// `paused` flag §6.5 restores.
async fn write_s3_config(state: &Arc<Mutex<AppState>>, paused: bool) -> Result<()> {
    let st = state.lock().await;
    st.db.kv_set(
        S3_CONFIG_NS,
        S3_CONFIG_KEY,
        &json!({
            "format": "pi-harbor-config-sync-s3",
            "version": 1,
            "endpoint": "https://s3.example.test",
            "region": "us-east-1",
            "bucket": "config-bucket",
            "prefix": "config",
            "accessKeyId": "fixture-access",
            "pathStyle": true,
            "mode": "sync",
            "stateId": S3_STATE_ID,
            "deviceLabel": "Test",
            "deviceId": "00000000-0000-4000-8000-000000000002",
            "categories": {},
            "includeSecrets": false,
            "includeMemory": false,
            "automaticSync": false,
            "enabled": true,
            "paused": paused,
            "vaultId": "vault-s3-fixture",
            "vaultHeader": {
                "format": "pi-harbor-config-vault",
                "version": 2,
                "vaultId": "vault-s3-fixture",
                "cipher": "AES-256-GCM",
                "kdf": {
                    "algorithm": "argon2id",
                    "memoryKib": 65536,
                    "iterations": 3,
                    "parallelism": 1,
                    "salt": "c2FsdC1maXh0dXJl"
                },
                "wrapNonce": "bm9uY2UtZml4dHVyZQ",
                "wrappedKey": "d3JhcHBlZC1rZXktZml4dHVyZQ"
            },
            "recoveryPoints": []
        }),
    )?;
    Ok(())
}

fn s3_paused(st: &AppState) -> bool {
    st.db
        .kv_get(S3_CONFIG_NS, S3_CONFIG_KEY)
        .expect("read s3 config")
        .expect("s3 config present")["paused"]
        .as_bool()
        .unwrap_or(false)
}

async fn account_cache_dir(data_dir: &Path, vault_id: &str) -> std::path::PathBuf {
    let dir = data_dir.join("config-sync").join("account").join(vault_id);
    std::fs::create_dir_all(&dir).expect("account cache dir");
    std::fs::write(dir.join("base.bin"), b"account-cache").expect("account cache file");
    dir
}

/// Seeds a full account backend: device wrapping key, vault key, account
/// configuration (which switches the active backend and pauses S3), an account
/// cache directory and a pushed relay credential.
async fn seed_account(
    state: &Arc<Mutex<AppState>>,
    data_dir: &Path,
    account_id: &str,
    device_id: &str,
) -> Result<(String, std::path::PathBuf)> {
    let vault_id = {
        let st = state.lock().await;
        create_wrap_key_rpc(
            &st.secrets,
            &json!({ "accountId": account_id, "deviceId": device_id }),
        )?;
        let created = create_vault_key_rpc(&st.secrets, &json!({ "accountId": account_id }))?;
        let vault_id = created["vaultId"].as_str().expect("vaultId").to_string();
        let record = account_record(account_id, device_id, &vault_id, 1)?;
        activate_account_backend(&st, &record)?;
        set_credentials_rpc(
            &st,
            &json!({
                "relayOrigin": RELAY_ORIGIN,
                "accountId": account_id,
                "deviceId": device_id,
                "accessToken": "pra_fixture_access_token",
                "expiresAt": 9_999_999_999i64
            }),
        )?;
        vault_id
    };
    let cache = account_cache_dir(data_dir, &vault_id).await;
    Ok((vault_id, cache))
}

#[test]
fn set_credentials_binds_before_configure_and_refuses_identity_mismatch() -> Result<()> {
    let (_dir, state) = app();
    let slot = state.config_sync_credentials.clone();
    assert!(slot.schedule_blocked());

    // Before the first `configure` there is no account configuration; the
    // first push binds the slot to its identity so the probe can authenticate.
    let first = set_credentials_rpc(
        &state,
        &json!({
            "relayOrigin": "https://relay.example.test/",
            "accountId": ACCOUNT,
            "deviceId": DEVICE,
            "accessToken": "pra_secret_token_one",
            "expiresAt": 1_000
        }),
    )?;
    assert_eq!(first, json!({ "epoch": 1 }));
    assert!(!slot.schedule_blocked());

    // With an account configuration present a mismatched identity is refused
    // and the slot stays exactly as it was (§6.6).
    let record = account_record(ACCOUNT, DEVICE, "vault-account-fixture", 1)?;
    activate_account_backend(&state, &record)?;
    for (field, value) in [
        ("relayOrigin", "https://other-relay.example.test"),
        ("accountId", "account-b"),
        ("deviceId", "device-2"),
    ] {
        let mut params = json!({
            "relayOrigin": RELAY_ORIGIN,
            "accountId": ACCOUNT,
            "deviceId": DEVICE,
            "accessToken": "pra_never_used_token",
            "expiresAt": 500_000
        });
        params[field] = json!(value);
        let error = set_credentials_rpc(&state, &params).expect_err("mismatch must be refused");
        let message = error.to_string();
        assert!(message.starts_with("CONFIG_SYNC_INVALID:"), "{message}");
        assert!(message.contains("do not match"), "{message}");
        assert!(!message.contains("pra_never_used_token"), "{message}");
    }
    // Slot untouched: the old expiry is still the one remembered.
    assert!(slot.credentials_expiring(999));
    assert!(!slot.credentials_expiring(400));

    // A matching push (trailing slash is normalized) takes the next epoch.
    let second = set_credentials_rpc(
        &state,
        &json!({
            "relayOrigin": "https://relay.example.test/",
            "accountId": ACCOUNT,
            "deviceId": DEVICE,
            "accessToken": "pra_secret_token_two",
            "expiresAt": 500_000
        }),
    )?;
    assert_eq!(second, json!({ "epoch": 2 }));
    assert!(slot.credentials_expiring(499_999));
    let rendered = format!("{:?} {second}", slot);
    assert!(!rendered.contains("pra_secret_token_two"), "{rendered}");

    // An invalid token is refused before the slot is touched and never echoed.
    let error = set_credentials_rpc(
        &state,
        &json!({
            "relayOrigin": RELAY_ORIGIN,
            "accountId": ACCOUNT,
            "deviceId": DEVICE,
            "accessToken": "has a space",
            "expiresAt": 10
        }),
    )
    .expect_err("whitespace token is invalid");
    assert!(error.to_string().starts_with("CONFIG_SYNC_INVALID:"));
    assert!(slot.credentials_expiring(499_999));
    assert!(slot.credential().is_ok());

    // Missing or mistyped fields.
    for params in [
        json!({ "accountId": ACCOUNT, "deviceId": DEVICE, "accessToken": "t", "expiresAt": 1 }),
        json!({ "relayOrigin": RELAY_ORIGIN, "deviceId": DEVICE, "accessToken": "t", "expiresAt": 1 }),
        json!({ "relayOrigin": RELAY_ORIGIN, "accountId": ACCOUNT, "accessToken": "t", "expiresAt": 1 }),
        json!({ "relayOrigin": RELAY_ORIGIN, "accountId": ACCOUNT, "deviceId": DEVICE, "expiresAt": 1 }),
        json!({ "relayOrigin": RELAY_ORIGIN, "accountId": ACCOUNT, "deviceId": DEVICE, "accessToken": "t" }),
        json!({ "relayOrigin": "not a url", "accountId": ACCOUNT, "deviceId": DEVICE, "accessToken": "t", "expiresAt": 1 }),
    ] {
        let error = set_credentials_rpc(&state, &params).expect_err("invalid parameters");
        assert!(
            error.to_string().starts_with("CONFIG_SYNC_INVALID:"),
            "{params}: {error}"
        );
    }
    Ok(())
}

#[test]
fn create_vault_key_stores_the_key_and_returns_only_the_id() -> Result<()> {
    let (_dir, state) = app();
    let created = create_vault_key_rpc(&state.secrets, &json!({ "accountId": ACCOUNT }))?;
    let map = created.as_object().expect("object");
    assert_eq!(map.len(), 1, "only the id leaves host-core: {created}");
    let vault_id = created["vaultId"].as_str().expect("vaultId").to_string();
    validate_vault_id(&vault_id)?;

    let reference = account_vault_key_ref(&vault_id)?;
    assert_eq!(
        reference,
        format!("secret:config-sync:{vault_id}:vault-key")
    );
    let stored = state.secrets.get(&reference)?.expect("vault key is stored");
    let raw = vault_key_from_b64(&stored)?;
    assert_eq!(raw.as_bytes().len(), 32);
    let rendered = created.to_string();
    assert!(!rendered.contains(&stored), "{rendered}");
    assert!(
        !rendered.contains(&hex::encode(raw.as_bytes())),
        "{rendered}"
    );

    // Each call creates a fresh vault id and key.
    let second = create_vault_key_rpc(&state.secrets, &json!({ "accountId": ACCOUNT }))?;
    let other_id = second["vaultId"].as_str().expect("vaultId");
    assert_ne!(vault_id, other_id);
    assert!(state.secrets.has(&account_vault_key_ref(other_id)?));

    // Parameter validation.
    for params in [
        json!({}),
        json!({ "accountId": "" }),
        json!({ "accountId": "has space" }),
        json!({ "accountId": 7 }),
    ] {
        let error = create_vault_key_rpc(&state.secrets, &params).expect_err("invalid accountId");
        assert!(
            error.to_string().starts_with("CONFIG_SYNC_INVALID:"),
            "{params}: {error}"
        );
    }
    Ok(())
}

#[test]
fn wrap_and_unwrap_round_trip_for_device_and_recovery_recipients() -> Result<()> {
    let (_dir, state) = app();
    let device_wrap = create_wrap_key_rpc(
        &state.secrets,
        &json!({ "accountId": ACCOUNT, "deviceId": DEVICE }),
    )?;
    let device_pub = device_wrap["wrapPub"]
        .as_str()
        .expect("wrapPub")
        .to_string();
    let created = create_vault_key_rpc(&state.secrets, &json!({ "accountId": ACCOUNT }))?;
    let vault_id = created["vaultId"].as_str().expect("vaultId").to_string();
    let key_ref = account_vault_key_ref(&vault_id)?;
    let stored_key = state.secrets.get(&key_ref)?.expect("vault key");
    let key_hex = hex::encode(vault_key_from_b64(&stored_key)?.as_bytes());

    // Recovery recipient: "recovery-" plus the fingerprint, and its wrapPub.
    let recovery_key = [7u8; RECOVERY_KEY_BYTES];
    let recovery_pub =
        crate::wrap::recovery_wrap_pub(&crate::wrap::recovery_wrap_ikm(&recovery_key))?;
    let recovery_recipient = "recovery-abcdefghijkl";
    let wrap_params = json!({
        "accountId": ACCOUNT,
        "vaultId": vault_id,
        "generation": 1,
        "recipients": [
            { "recipient": DEVICE, "wrapPub": device_pub },
            { "recipient": recovery_recipient, "wrapPub": B64URL.encode(recovery_pub) }
        ]
    });
    let wrapped = wrap_vault_key_rpc(&state.secrets, &wrap_params)?;
    let wraps = wrapped["wraps"].as_array().expect("wraps");
    assert_eq!(wraps.len(), 2);
    assert_eq!(wraps[0]["recipient"], json!(DEVICE));
    assert_eq!(wraps[1]["recipient"], json!(recovery_recipient));
    // No key material in the answer.
    let rendered = wrapped.to_string();
    assert!(!rendered.contains(&stored_key), "{rendered}");
    assert!(!rendered.contains(&key_hex), "{rendered}");
    // Wire shape: base64url `enc` (32 bytes), `ct` (32 + 16 tag) and
    // `ctHash = SHA-256(enc || ct)`.
    let enc = B64URL.decode(wraps[0]["enc"].as_str().expect("enc"))?;
    let ct = B64URL.decode(wraps[0]["ct"].as_str().expect("ct"))?;
    let hash = B64URL.decode(wraps[0]["ctHash"].as_str().expect("ctHash"))?;
    assert_eq!(enc.len(), 32);
    assert_eq!(ct.len(), VAULT_KEY_BYTES + WRAP_TAG_BYTES);
    let enc_bytes: [u8; 32] = enc.as_slice().try_into().expect("enc is 32 bytes");
    assert_eq!(wrap_ct_hash(&enc_bytes, &ct).as_slice(), hash.as_slice());
    // Every seal draws a fresh ephemeral key.
    let sealed_again = wrap_vault_key_rpc(&state.secrets, &wrap_params)?;
    assert_ne!(wraps[0]["enc"], sealed_again["wraps"][0]["enc"]);

    let device_unwrap = json!({
        "accountId": ACCOUNT,
        "vaultId": vault_id,
        "generation": 1,
        "recipient": DEVICE,
        "deviceId": DEVICE,
        "enc": wraps[0]["enc"],
        "ct": wraps[0]["ct"]
    });
    // Without an account configuration or an explicit deviceId the device
    // wrapping key cannot be located.
    let mut no_device = device_unwrap.clone();
    no_device
        .as_object_mut()
        .expect("object")
        .remove("deviceId");
    let error = unwrap_vault_key_rpc(&state, &no_device).expect_err("no device id");
    assert!(
        error.to_string().starts_with("CONFIG_SYNC_LOCKED:"),
        "{error}"
    );

    // Same key already stored: the call succeeds and answers `{}`.
    let answered = unwrap_vault_key_rpc(&state, &device_unwrap)?;
    assert_eq!(answered, json!({}));
    assert_eq!(
        state.secrets.get(&key_ref)?.as_deref(),
        Some(stored_key.as_str())
    );

    // Fresh device (no stored key yet): the unwrapped key is stored.
    state.secrets.delete(&key_ref)?;
    unwrap_vault_key_rpc(&state, &device_unwrap)?;
    assert_eq!(
        state.secrets.get(&key_ref)?.as_deref(),
        Some(stored_key.as_str())
    );

    // With an account configuration the device id comes from it.
    let record = account_record(ACCOUNT, DEVICE, &vault_id, 1)?;
    activate_account_backend(&state, &record)?;
    state.secrets.delete(&key_ref)?;
    let without_device_id = {
        let mut params = device_unwrap.clone();
        params.as_object_mut().expect("object").remove("deviceId");
        params
    };
    unwrap_vault_key_rpc(&state, &without_device_id)?;
    assert_eq!(
        state.secrets.get(&key_ref)?.as_deref(),
        Some(stored_key.as_str())
    );

    // The recovery key opens the recovery wrap without any device identity.
    {
        let fresh = create_vault_key_rpc(&state.secrets, &json!({ "accountId": ACCOUNT }))?;
        let fresh_id = fresh["vaultId"].as_str().expect("vaultId").to_string();
        let fresh_ref = account_vault_key_ref(&fresh_id)?;
        let fresh_key = state.secrets.get(&fresh_ref)?.expect("vault key");
        let fresh_wrap = wrap_vault_key_rpc(
            &state.secrets,
            &json!({
                "accountId": ACCOUNT,
                "vaultId": fresh_id,
                "generation": 2,
                "recipients": [{ "recipient": recovery_recipient, "wrapPub": B64URL.encode(recovery_pub) }]
            }),
        )?;
        let entry = &fresh_wrap["wraps"][0];
        state.secrets.delete(&fresh_ref)?;
        let answered = unwrap_vault_key_rpc(
            &state,
            &json!({
                "accountId": ACCOUNT,
                "vaultId": fresh_id,
                "generation": 2,
                "recipient": recovery_recipient,
                "enc": entry["enc"],
                "ct": entry["ct"],
                "recoveryKey": B64URL.encode(recovery_key)
            }),
        )?;
        assert_eq!(answered, json!({}));
        assert_eq!(
            state.secrets.get(&fresh_ref)?.as_deref(),
            Some(fresh_key.as_str())
        );

        // A wrong device key does not open the wrap, and the error names no key.
        let error = unwrap_vault_key_rpc(
            &state,
            &json!({
                "accountId": ACCOUNT,
                "vaultId": fresh_id,
                "generation": 2,
                "recipient": recovery_recipient,
                "deviceId": DEVICE,
                "enc": entry["enc"],
                "ct": entry["ct"]
            }),
        )
        .expect_err("wrong wrapping key");
        let message = error.to_string();
        assert!(message.starts_with("CONFIG_SYNC_CRYPTO:"), "{message}");
        assert!(!message.contains(&fresh_key), "{message}");
    }

    // A wrap that opens to a different key is refused and never overwrites:
    // the stored key and the response stay untouched (`VAULT_KEY_UNTRUSTED`).
    let mut other_key = [0u8; VAULT_KEY_BYTES];
    other_key[0] = 0x55;
    let device_pub_bytes: [u8; 32] = B64URL
        .decode(&device_pub)?
        .as_slice()
        .try_into()
        .expect("wrapPub is 32 bytes");
    let info = wrap_info(ACCOUNT, &vault_id, 1, DEVICE)?;
    let foreign = seal_vault_key(&device_pub_bytes, &info, &[], &VaultKey(other_key))?;
    let error = unwrap_vault_key_rpc(
        &state,
        &json!({
            "accountId": ACCOUNT,
            "vaultId": vault_id,
            "generation": 1,
            "recipient": DEVICE,
            "deviceId": DEVICE,
            "enc": B64URL.encode(foreign.enc),
            "ct": B64URL.encode(&foreign.ct)
        }),
    )
    .expect_err("a different key must be refused");
    assert!(
        error.to_string().starts_with("VAULT_KEY_UNTRUSTED:"),
        "{error}"
    );
    assert_eq!(
        state.secrets.get(&key_ref)?.as_deref(),
        Some(stored_key.as_str())
    );
    assert!(!error.to_string().contains(&key_hex));

    // A stored value that cannot be read back is treated the same way: never
    // overwritten.
    state.secrets.set(&key_ref, "not-a-vault-key")?;
    let error = unwrap_vault_key_rpc(&state, &device_unwrap)
        .expect_err("unreadable stored key must not be overwritten");
    assert!(
        error.to_string().starts_with("VAULT_KEY_UNTRUSTED:"),
        "{error}"
    );
    assert_eq!(
        state.secrets.get(&key_ref)?.as_deref(),
        Some("not-a-vault-key")
    );
    Ok(())
}

#[test]
fn wrap_and_unwrap_reject_unsafe_or_incomplete_parameters() -> Result<()> {
    let (_dir, state) = app();
    let created = create_vault_key_rpc(&state.secrets, &json!({ "accountId": ACCOUNT }))?;
    let vault_id = created["vaultId"].as_str().expect("vaultId").to_string();
    let wrap_pub = B64URL.encode([3u8; 32]);
    let base = json!({
        "accountId": ACCOUNT,
        "vaultId": vault_id,
        "generation": 1,
        "recipients": [{ "recipient": DEVICE, "wrapPub": wrap_pub }]
    });

    // No vault key for the requested vault.
    let error = wrap_vault_key_rpc(
        &state.secrets,
        &json!({
            "accountId": ACCOUNT,
            "vaultId": "vault-unknown-fixture",
            "generation": 1,
            "recipients": [{ "recipient": DEVICE, "wrapPub": wrap_pub }]
        }),
    )
    .expect_err("unknown vault");
    assert!(
        error.to_string().starts_with("CONFIG_SYNC_LOCKED:"),
        "{error}"
    );

    let mut invalid = Vec::new();
    let mut empty = base.clone();
    empty["recipients"] = json!([]);
    invalid.push(("empty recipients", empty));
    let mut too_many = base.clone();
    too_many["recipients"] = Value::Array(
        (0..MAX_WRAP_RECIPIENTS + 1)
            .map(|index| json!({ "recipient": format!("device-{index}"), "wrapPub": wrap_pub }))
            .collect(),
    );
    invalid.push(("too many recipients", too_many));
    let mut not_array = base.clone();
    not_array["recipients"] = json!("device-1");
    invalid.push(("recipients not an array", not_array));
    let mut short_pub = base.clone();
    short_pub["recipients"] = json!([{ "recipient": DEVICE, "wrapPub": B64URL.encode([1u8; 31]) }]);
    invalid.push(("wrapPub not 32 bytes", short_pub));
    let mut bad_pub = base.clone();
    bad_pub["recipients"] = json!([{ "recipient": DEVICE, "wrapPub": "not base64url!" }]);
    invalid.push(("wrapPub not base64url", bad_pub));
    let mut missing_recipient = base.clone();
    missing_recipient["recipients"] = json!([{ "wrapPub": wrap_pub }]);
    invalid.push(("recipient missing", missing_recipient));
    let mut unsafe_vault = base.clone();
    unsafe_vault["vaultId"] = json!("../escape");
    invalid.push(("unsafe vault id", unsafe_vault));
    let mut unsafe_account = base.clone();
    unsafe_account["accountId"] = json!("has space");
    invalid.push(("unsafe account id", unsafe_account));
    let mut negative_generation = base.clone();
    negative_generation["generation"] = json!(-1);
    invalid.push(("negative generation", negative_generation));
    let mut unsafe_generation = base.clone();
    unsafe_generation["generation"] = json!(MAX_SAFE_GENERATION + 1);
    invalid.push(("generation above safe integer", unsafe_generation));
    let mut text_generation = base.clone();
    text_generation["generation"] = json!("1");
    invalid.push(("generation not a number", text_generation));
    for (label, params) in invalid {
        let error =
            wrap_vault_key_rpc(&state.secrets, &params).expect_err("invalid wrap parameters");
        let message = error.to_string();
        assert!(
            message.starts_with("CONFIG_SYNC_INVALID:"),
            "{label}: {message}"
        );
        assert!(!message.contains(&wrap_pub), "{label}: {message}");
    }

    // The device limit bounds the recipients at 16; a full set succeeds.
    let mut sixteen = base.clone();
    sixteen["recipients"] = Value::Array(
        (0..MAX_WRAP_RECIPIENTS)
            .map(|index| json!({ "recipient": format!("device-{index}"), "wrapPub": wrap_pub }))
            .collect(),
    );
    let wrapped = wrap_vault_key_rpc(&state.secrets, &sixteen)?;
    assert_eq!(
        wrapped["wraps"].as_array().expect("wraps").len(),
        MAX_WRAP_RECIPIENTS
    );

    // unwrapVaultKey parameter checks; none of them reach a key operation.
    let valid_unwrap = json!({
        "accountId": ACCOUNT,
        "vaultId": vault_id,
        "generation": 1,
        "recipient": DEVICE,
        "deviceId": DEVICE,
        "enc": B64URL.encode([0u8; 32]),
        "ct": B64URL.encode([0u8; VAULT_KEY_BYTES + WRAP_TAG_BYTES])
    });
    let mut unwrap_invalid = Vec::new();
    let mut short_enc = valid_unwrap.clone();
    short_enc["enc"] = json!(B64URL.encode([0u8; 31]));
    unwrap_invalid.push(("enc not 32 bytes", short_enc));
    let mut bad_enc = valid_unwrap.clone();
    bad_enc["enc"] = json!("not base64url!");
    unwrap_invalid.push(("enc not base64url", bad_enc));
    let mut short_ct = valid_unwrap.clone();
    short_ct["ct"] = json!(B64URL.encode([0u8; 32]));
    unwrap_invalid.push(("ct not 48 bytes", short_ct));
    let mut oversized = valid_unwrap.clone();
    oversized["ct"] = json!("A".repeat(MAX_WRAPPED_FIELD_BYTES + 1));
    unwrap_invalid.push(("ct too long", oversized));
    let mut missing_recipient = valid_unwrap.clone();
    missing_recipient
        .as_object_mut()
        .expect("object")
        .remove("recipient");
    unwrap_invalid.push(("recipient missing", missing_recipient));
    let mut unsafe_vault = valid_unwrap.clone();
    unsafe_vault["vaultId"] = json!("../escape");
    unwrap_invalid.push(("unsafe vault id", unsafe_vault));
    let mut short_recovery = valid_unwrap.clone();
    short_recovery["recoveryKey"] = json!(B64URL.encode([0u8; 31]));
    unwrap_invalid.push(("recoveryKey not 32 bytes", short_recovery));
    let mut bad_recovery = valid_unwrap.clone();
    bad_recovery["recoveryKey"] = json!("not base64url!");
    unwrap_invalid.push(("recoveryKey not base64url", bad_recovery));
    let mut text_recovery = valid_unwrap.clone();
    text_recovery["recoveryKey"] = json!(7);
    unwrap_invalid.push(("recoveryKey not text", text_recovery));
    for (label, params) in unwrap_invalid {
        let error = unwrap_vault_key_rpc(&state, &params).expect_err("invalid unwrap parameters");
        let message = error.to_string();
        assert!(
            message.starts_with("CONFIG_SYNC_INVALID:"),
            "{label}: {message}"
        );
    }

    // With valid shape but no usable wrapping key the call reports the locked
    // state rather than guessing a key.
    let error = unwrap_vault_key_rpc(&state, &valid_unwrap).expect_err("no wrapping key");
    assert!(
        error.to_string().starts_with("CONFIG_SYNC_LOCKED:"),
        "{error}"
    );
    Ok(())
}

#[tokio::test]
async fn clear_scopes_delete_only_what_the_section_6_8_table_lists() -> Result<()> {
    let (dir, state) = app();
    let state = Arc::new(Mutex::new(state));
    write_s3_config(&state, false).await?;
    let s3_cache = dir
        .path()
        .join("config-sync")
        .join("s3")
        .join(S3_STATE_ID)
        .join("base.bin");
    std::fs::create_dir_all(s3_cache.parent().expect("parent")).expect("s3 cache dir");
    std::fs::write(&s3_cache, b"s3-cache-fixture").expect("s3 cache file");
    {
        let st = state.lock().await;
        st.secrets.set(
            &format!("secret:config-sync:s3:{S3_STATE_ID}:connection"),
            "{\"secretAccessKey\":\"fixture-secret\"}",
        )?;
        st.secrets.set(PROVIDER_REF, PROVIDER_VALUE)?;
    }

    let wrap_ref = wrap_key_ref(ACCOUNT, DEVICE);

    // signOut: the account namespace, active record (S3 restored), token and
    // the account vault key and cache go; the wrapping key and every provider
    // and S3 entry stay.
    let (vault_id, cache) = seed_account(&state, dir.path(), ACCOUNT, DEVICE).await?;
    {
        let st = state.lock().await;
        assert!(s3_paused(&st), "the switch pauses S3");
        assert!(load_account_config(&st)?.is_some());
        assert!(st.db.kv_get(ACTIVE_NS, ACTIVE_KEY)?.is_some());
    }
    clear_rpc(&state, &json!({ "scope": "signOut" })).await?;
    {
        let st = state.lock().await;
        assert!(!s3_paused(&st), "S3 is restored by the switch record");
        assert!(st.db.kv_get(ACTIVE_NS, ACTIVE_KEY)?.is_none());
        assert!(st.db.kv_get(ACCOUNT_NS, ACCOUNT_KEY)?.is_none());
        assert!(load_account_config(&st)?.is_none());
        assert!(st.config_sync_credentials.schedule_blocked());
        assert!(st.config_sync_credentials.credential().is_err());
        assert!(!st.secrets.has(&account_vault_key_ref(&vault_id)?));
        assert!(st.secrets.has(&wrap_ref), "signOut keeps the wrapping key");
        assert_eq!(
            st.secrets.get(PROVIDER_REF)?.as_deref(),
            Some(PROVIDER_VALUE)
        );
        assert!(st
            .secrets
            .has(&format!("secret:config-sync:s3:{S3_STATE_ID}:connection")));
    }
    assert!(!cache.exists(), "the account cache is removed");
    assert!(s3_cache.exists(), "the S3 cache is untouched");

    // removed: the same, plus the device wrapping key.
    let (vault_id, cache) = seed_account(&state, dir.path(), ACCOUNT, DEVICE).await?;
    clear_rpc(&state, &json!({ "scope": "removed" })).await?;
    {
        let st = state.lock().await;
        assert!(!st.secrets.has(&account_vault_key_ref(&vault_id)?));
        assert!(!st.secrets.has(&wrap_ref), "removed drops the wrapping key");
        assert_eq!(
            st.secrets.get(PROVIDER_REF)?.as_deref(),
            Some(PROVIDER_VALUE)
        );
        assert!(st
            .secrets
            .has(&format!("secret:config-sync:s3:{S3_STATE_ID}:connection")));
        assert!(st.db.kv_get(ACTIVE_NS, ACTIVE_KEY)?.is_none());
        assert!(load_account_config(&st)?.is_none());
        assert!(st.config_sync_credentials.schedule_blocked());
    }
    assert!(!cache.exists());

    // superseded: only the given old vault's key and cache go.
    let (current_vault, current_cache) = seed_account(&state, dir.path(), ACCOUNT, DEVICE).await?;
    let old_vault = {
        let st = state.lock().await;
        let created = create_vault_key_rpc(&st.secrets, &json!({ "accountId": ACCOUNT }))?;
        created["vaultId"].as_str().expect("vaultId").to_string()
    };
    let old_cache = account_cache_dir(dir.path(), &old_vault).await;
    clear_rpc(
        &state,
        &json!({ "scope": "superseded", "vaultId": old_vault }),
    )
    .await?;
    {
        let st = state.lock().await;
        assert!(!st.secrets.has(&account_vault_key_ref(&old_vault)?));
        assert!(st.secrets.has(&account_vault_key_ref(&current_vault)?));
        let record = load_account_config(&st)?.expect("account namespace stays");
        assert_eq!(record.connection.vault_id, current_vault);
        assert!(st.db.kv_get(ACTIVE_NS, ACTIVE_KEY)?.is_some());
        assert!(!st.config_sync_credentials.schedule_blocked());
        assert!(st.secrets.has(&wrap_ref));
        assert!(s3_paused(&st));
    }
    assert!(!old_cache.exists());
    assert!(current_cache.exists());

    // Parameter validation.
    for params in [
        json!({}),
        json!({ "scope": "bogus" }),
        json!({ "scope": "superseded" }),
        json!({ "scope": "superseded", "vaultId": "../escape" }),
        json!({ "scope": "signOut", "vaultId": 7 }),
    ] {
        let error = clear_rpc(&state, &params)
            .await
            .expect_err("invalid clear parameters");
        assert!(
            error.to_string().starts_with("CONFIG_SYNC_INVALID:"),
            "{params}: {error}"
        );
    }

    // clear is idempotent when nothing is configured.
    let (_other_dir, empty) = app();
    let empty = Arc::new(Mutex::new(empty));
    assert_eq!(
        clear_rpc(&empty, &json!({ "scope": "signOut" })).await?,
        json!({})
    );
    Ok(())
}

/// A loopback relay that answers `GET /v1/vault/probe` and records every
/// request with its `Authorization` header. No other route is served.
struct ProbeRelay {
    origin: String,
    requests: Arc<Mutex<Vec<(String, String)>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for ProbeRelay {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn probe_relay(conditional_writes: bool, max_object_bytes: u64) -> ProbeRelay {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind probe relay");
    let origin = format!("http://{}", listener.local_addr().expect("local addr"));
    let requests = Arc::new(Mutex::new(Vec::new()));
    let recorded = requests.clone();
    let body = json!({
        "conditionalWrites": conditional_writes,
        "maxObjectBytes": max_object_bytes,
        "maxAccountBytes": 64 * 1024 * 1024,
        "usedBytes": 0
    })
    .to_string();
    let task = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let recorded = recorded.clone();
            let body = body.clone();
            tokio::spawn(async move {
                let mut buffer = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    let Ok(read) = stream.read(&mut chunk).await else {
                        return;
                    };
                    if read == 0 {
                        return;
                    }
                    buffer.extend_from_slice(&chunk[..read]);
                    if buffer.windows(4).any(|window| window == b"\r\n\r\n") {
                        break;
                    }
                }
                let text = String::from_utf8_lossy(&buffer).into_owned();
                let mut lines = text.split("\r\n");
                let request_line = lines.next().unwrap_or_default();
                let mut parts = request_line.split_whitespace();
                let method = parts.next().unwrap_or_default().to_string();
                let path = parts.next().unwrap_or_default().to_string();
                let authorization = lines
                    .filter_map(|line| line.split_once(':'))
                    .find(|(name, _)| name.trim().eq_ignore_ascii_case("authorization"))
                    .map(|(_, value)| value.trim().to_string())
                    .unwrap_or_default();
                recorded
                    .lock()
                    .await
                    .push((format!("{method} {path}"), authorization));
                let response = if path == "/v1/vault/probe" {
                    format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    )
                } else {
                    let missing = r#"{"code":"NOT_FOUND","message":"no route"}"#;
                    format!(
                        "HTTP/1.1 404 Not Found\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{missing}",
                        missing.len()
                    )
                };
                let _ = stream.write_all(response.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    ProbeRelay {
        origin,
        requests,
        task,
    }
}

#[tokio::test]
async fn configure_validates_probes_and_switches_then_reports_the_missing_head_exchange(
) -> Result<()> {
    let (_dir, state) = app();
    let state = Arc::new(Mutex::new(state));
    write_s3_config(&state, false).await?;
    let relay = probe_relay(true, 4096).await;
    let (tx, _rx) = mpsc::unbounded_channel();

    // Parameter validation runs before anything touches the relay.
    let mut invalid = Vec::new();
    invalid.push((
        "missing relayOrigin",
        json!({ "accountId": ACCOUNT, "deviceId": DEVICE, "vaultId": "vault-fixture-0001", "generation": 1, "mode": "create" }),
    ));
    invalid.push((
        "relayOrigin not a URL",
        json!({ "relayOrigin": "not a url", "accountId": ACCOUNT, "deviceId": DEVICE, "vaultId": "vault-fixture-0001", "generation": 1, "mode": "create" }),
    ));
    invalid.push((
        "relayOrigin with a path",
        json!({ "relayOrigin": "https://relay.example.test/path", "accountId": ACCOUNT, "deviceId": DEVICE, "vaultId": "vault-fixture-0001", "generation": 1, "mode": "create" }),
    ));
    invalid.push((
        "mode not create or join",
        json!({ "relayOrigin": RELAY_ORIGIN, "accountId": ACCOUNT, "deviceId": DEVICE, "vaultId": "vault-fixture-0001", "generation": 1, "mode": "sync" }),
    ));
    invalid.push((
        "generation missing",
        json!({ "relayOrigin": RELAY_ORIGIN, "accountId": ACCOUNT, "deviceId": DEVICE, "vaultId": "vault-fixture-0001", "mode": "create" }),
    ));
    invalid.push((
        "unsafe vaultId",
        json!({ "relayOrigin": RELAY_ORIGIN, "accountId": ACCOUNT, "deviceId": DEVICE, "vaultId": "../escape", "generation": 1, "mode": "create" }),
    ));
    invalid.push((
        "unsafe accountId",
        json!({ "relayOrigin": RELAY_ORIGIN, "accountId": "has space", "deviceId": DEVICE, "vaultId": "vault-fixture-0001", "generation": 1, "mode": "create" }),
    ));
    for (label, params) in invalid {
        let error = configure_rpc(&state, &params, &tx)
            .await
            .expect_err("invalid configure parameters");
        assert!(
            error.to_string().starts_with("CONFIG_SYNC_INVALID:"),
            "{label}: {error}"
        );
    }
    assert!(relay.requests.lock().await.is_empty());

    // Without a local vault key: the existing locked error, nothing probed.
    let error = configure_rpc(
        &state,
        &json!({
            "relayOrigin": relay.origin,
            "accountId": ACCOUNT,
            "deviceId": DEVICE,
            "vaultId": "vault-fixture-0001",
            "generation": 1,
            "mode": "create"
        }),
        &tx,
    )
    .await
    .expect_err("no local vault key");
    assert!(
        error.to_string().starts_with("CONFIG_SYNC_LOCKED:"),
        "{error}"
    );
    assert!(relay.requests.lock().await.is_empty());
    {
        let st = state.lock().await;
        assert!(load_account_config(&st)?.is_none());
        assert!(st.db.kv_get(ACTIVE_NS, ACTIVE_KEY)?.is_none());
        assert!(!s3_paused(&st));
    }

    // A real local vault key, and the token Main pushes for the identity.
    let vault_id = {
        let st = state.lock().await;
        create_vault_key_rpc(&st.secrets, &json!({ "accountId": ACCOUNT }))?["vaultId"]
            .as_str()
            .expect("vaultId")
            .to_string()
    };
    let params = json!({
        "relayOrigin": relay.origin,
        "accountId": ACCOUNT,
        "deviceId": DEVICE,
        "vaultId": vault_id,
        "generation": 1,
        "mode": "create"
    });
    // No credential yet: the probe is refused before any request is sent.
    let error = configure_rpc(&state, &params, &tx)
        .await
        .expect_err("no credentials");
    assert!(
        error.to_string().starts_with("CONFIG_SYNC_AUTH_REQUIRED:"),
        "{error}"
    );
    assert!(relay.requests.lock().await.is_empty());

    {
        let st = state.lock().await;
        set_credentials_rpc(
            &st,
            &json!({
                "relayOrigin": relay.origin,
                "accountId": ACCOUNT,
                "deviceId": DEVICE,
                "accessToken": "pra_fixture_token",
                "expiresAt": 9_999_999_999i64
            }),
        )?;
    }

    // Probe succeeds and the backend switch is applied; the follow-up sync
    // runs against the relay and fails at its first object write because the
    // probe fixture serves no object routes (CONFIG_SYNC_NOT_FOUND). The
    // account head exchange itself is covered against the fake relay in
    // `config_sync::engine::account_sync_tests`.
    let error = configure_rpc(&state, &params, &tx)
        .await
        .expect_err("the probe fixture stores no objects");
    let message = error.to_string();
    assert!(message.starts_with("CONFIG_SYNC_NOT_FOUND:"), "{message}");
    let requests = relay.requests.lock().await.clone();
    assert!(requests.len() >= 2, "{requests:?}");
    assert_eq!(requests[0].0, "GET /v1/vault/probe");
    assert_eq!(requests[0].1, "Bearer pra_fixture_token");
    {
        let st = state.lock().await;
        let record = load_account_config(&st)?.expect("account namespace written");
        assert_eq!(record.connection.relay_origin, relay.origin);
        assert_eq!(record.connection.account_id, ACCOUNT);
        assert_eq!(record.connection.device_id, DEVICE);
        assert_eq!(record.connection.vault_id, vault_id);
        assert_eq!(record.connection.generation, 1);
        assert_eq!(record.connection.max_object_bytes, 4096);
        assert_eq!(
            record
                .connection
                .header
                .device_wrap()
                .map(|header| header.version),
            Some(3)
        );
        let active = st
            .db
            .kv_get(ACTIVE_NS, ACTIVE_KEY)?
            .expect("active backend record");
        assert_eq!(active["kind"], "account");
        assert_eq!(active["s3PausedBySwitch"], true);
        assert!(s3_paused(&st));
        assert!(!st.config_sync_credentials.schedule_blocked());
    }
    Ok(())
}

#[tokio::test]
async fn configure_refuses_unproven_conditional_writes_and_a_conflicting_account() -> Result<()> {
    let (_dir, state) = app();
    let state = Arc::new(Mutex::new(state));
    let relay = probe_relay(false, 4096).await;
    let (tx, _rx) = mpsc::unbounded_channel();
    let vault_id = {
        let st = state.lock().await;
        create_vault_key_rpc(&st.secrets, &json!({ "accountId": ACCOUNT }))?["vaultId"]
            .as_str()
            .expect("vaultId")
            .to_string()
    };
    {
        let st = state.lock().await;
        set_credentials_rpc(
            &st,
            &json!({
                "relayOrigin": relay.origin,
                "accountId": ACCOUNT,
                "deviceId": DEVICE,
                "accessToken": "pra_fixture_token",
                "expiresAt": 9_999_999_999i64
            }),
        )?;
    }
    let error = configure_rpc(
        &state,
        &json!({
            "relayOrigin": relay.origin,
            "accountId": ACCOUNT,
            "deviceId": DEVICE,
            "vaultId": vault_id,
            "generation": 1,
            "mode": "join"
        }),
        &tx,
    )
    .await
    .expect_err("conditional writes are required");
    assert!(
        error.to_string().starts_with("CONFIG_SYNC_UNSUPPORTED:"),
        "{error}"
    );
    assert_eq!(relay.requests.lock().await.len(), 1);
    {
        let st = state.lock().await;
        assert!(
            load_account_config(&st)?.is_none(),
            "no switch on a failed probe"
        );
        assert!(st.db.kv_get(ACTIVE_NS, ACTIVE_KEY)?.is_none());
    }

    // A configuration for another account is not replaced silently.
    let ok_relay = probe_relay(true, 4096).await;
    {
        let st = state.lock().await;
        let other = account_record("account-other", DEVICE, &vault_id, 1)?;
        activate_account_backend(&st, &other)?;
    }
    let error = configure_rpc(
        &state,
        &json!({
            "relayOrigin": ok_relay.origin,
            "accountId": ACCOUNT,
            "deviceId": DEVICE,
            "vaultId": vault_id,
            "generation": 1,
            "mode": "join"
        }),
        &tx,
    )
    .await
    .expect_err("another account is configured");
    assert!(
        error.to_string().starts_with("CONFIG_SYNC_CONFLICT:"),
        "{error}"
    );
    assert!(ok_relay.requests.lock().await.is_empty());
    {
        let st = state.lock().await;
        let record = load_account_config(&st)?.expect("other account stays");
        assert_eq!(record.connection.account_id, "account-other");
    }
    Ok(())
}
