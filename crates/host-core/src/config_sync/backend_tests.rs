//! T-HC-06 (S3 record byte compatibility) and T-HC-14 (backend switch pauses
//! S3 without deleting its data, restores it, and S3 `configure` conflicts
//! while the account backend is active) for detailed design §6.5, task HC-04.

use super::backend::{
    account_cache_dir, account_local_path, activate_account_backend, activate_s3_backend,
    active_backend, backend_kind, device_wrap_header, load_account_cache, load_account_config,
    store_account_cache, AccountConfigRecord, AccountConnection, AccountSyncState, BackendKind,
    ACCOUNT_CONFIG_KEY, ACCOUNT_NS, ACTIVE_BACKEND_KEY, BACKEND_NS,
};
use super::tests::{configure_test_device_mode, run_in_isolated_process};
use super::*;
use crate::config_sync::transport::tests::fixture;

/// The S3 record exactly as the code serialized it before the account backend
/// existed: same fields, same order, no extra key. Any drift fails here.
const S3_CONFIG_GOLDEN: &str = r#"{"format":"pi-harbor-config-sync-s3","version":1,"endpoint":"https://s3.example.test","region":"us-east-1","bucket":"config-bucket","prefix":"config","accessKeyId":"fixture-access","pathStyle":true,"mode":"sync","stateId":"00000000-0000-4000-8000-000000000001","deviceLabel":"Test","deviceId":"00000000-0000-4000-8000-000000000002","categories":{"application":true,"automation":true,"credentials":true,"instructions":true,"mcp":true,"memory":false,"plugins":true,"providers":true,"skills":true,"subagents":true},"includeSecrets":true,"includeMemory":false,"automaticSync":false,"enabled":true,"paused":false,"vaultId":"vault-golden","vaultHeader":{"format":"pi-harbor-config-vault","version":2,"vaultId":"vault-golden","cipher":"AES-256-GCM","kdf":{"algorithm":"argon2id","memoryKib":65536,"iterations":3,"parallelism":1,"salt":"c2FsdC1nb2xkZW4"},"wrapNonce":"bm9uY2UtZ29sZGVu","wrappedKey":"d3JhcHBlZC1rZXktZ29sZGVu"},"lastRunAt":null,"lastSuccessAt":null,"lastRevisionId":null,"lastError":null,"lastErrorCode":null,"lastLocalDigest":null,"localChangeSeenAt":null,"retryCount":0,"nextRetryAt":null,"projectMappings":{},"projectGroupMappings":{},"dismissed":{},"resolvedConflicts":[],"pluginIntents":{},"recoveryPoints":[]}"#;

fn golden_vault_header() -> VaultHeader {
    VaultHeader {
        format: "pi-harbor-config-vault".into(),
        version: 2,
        vault_id: "vault-golden".into(),
        cipher: "AES-256-GCM".into(),
        kdf: crate::config_sync::crypto::KdfParameters {
            algorithm: "argon2id".into(),
            memory_kib: 65_536,
            iterations: 3,
            parallelism: 1,
            salt: "c2FsdC1nb2xkZW4".into(),
        },
        wrap_nonce: "bm9uY2UtZ29sZGVu".into(),
        wrapped_key: "d3JhcHBlZC1rZXktZ29sZGVu".into(),
    }
}

fn golden_config() -> Result<StoredConfig> {
    let mut config = config_from_input(
        None,
        &json!({
            "endpoint": "https://s3.example.test",
            "region": "us-east-1",
            "bucket": "config-bucket",
            "accessKeyId": "fixture-access",
            "prefix": "config",
            "deviceLabel": "Test",
            "backupPassword": "portable-backup-password",
            "includeSecrets": true,
            "automaticSync": false,
            "mode": "sync",
            "pathStyle": true,
        }),
        golden_vault_header(),
    )?;
    config.state_id = "00000000-0000-4000-8000-000000000001".into();
    config.device_id = "00000000-0000-4000-8000-000000000002".into();
    Ok(config)
}

fn account_record(vault_id: &str, generation: u64) -> Result<AccountConfigRecord> {
    Ok(AccountConfigRecord {
        connection: AccountConnection {
            relay_origin: "https://relay.example.test".into(),
            account_id: "account-fixture".into(),
            device_id: "device-fixture".into(),
            vault_id: vault_id.into(),
            generation,
            header: StoredVaultHeader::DeviceWrap(device_wrap_header(vault_id, generation)?),
            max_object_bytes: 8 * 1024 * 1024,
        },
        state: AccountSyncState::default(),
    })
}

fn s3_input() -> Value {
    json!({
        "endpoint": "https://s3.example.test",
        "region": "us-east-1",
        "bucket": "config-bucket",
        "accessKeyId": "fixture-access",
        "prefix": "config",
        "deviceLabel": "Test",
    })
}

#[test]
fn t_hc_06_s3_configuration_serialization_is_byte_identical() -> Result<()> {
    let config = golden_config()?;
    assert!(config.connection.as_s3().is_some());
    assert!(config.account.is_empty());
    assert!(matches!(
        config.vault_header,
        StoredVaultHeader::Passphrase(_)
    ));
    let encoded = serde_json::to_string(&config)?;
    assert_eq!(encoded, S3_CONFIG_GOLDEN);

    // The stored record still reads back and writes out unchanged, so an
    // existing installation upgrades without touching its S3 configuration.
    let read: StoredConfig = serde_json::from_str(&encoded)?;
    assert!(read.connection.as_s3().is_some());
    assert!(read.account.is_empty());
    assert_eq!(serde_json::to_string(&read)?, S3_CONFIG_GOLDEN);
    Ok(())
}

#[tokio::test]
async fn t_hc_14_switching_to_account_pauses_s3_and_keeps_its_data() -> Result<()> {
    if run_in_isolated_process(
        "config_sync::engine::backend_tests::t_hc_14_switching_to_account_pauses_s3_and_keeps_its_data",
    )? {
        return Ok(());
    }
    let fixture = fixture(false).await;
    let directory = tempfile::tempdir()?;
    // Backup mode stores a local baseline (`base.bin`) on every sync, so S3
    // local cache data exists before the switch.
    let device = configure_test_device_mode(directory.path(), &fixture.endpoint, "backup").await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    device
        .lock()
        .await
        .db
        .set_setting("app", &json!({ "theme": "light" }))?;
    let first_revision = sync_now(device.clone(), tx.clone()).await?["lastRevisionId"].clone();
    assert!(first_revision.is_string(), "{first_revision:?}");

    let (s3_config, key, base_path, remote_head_before) = {
        let state = device.lock().await;
        let config = load_config(&state)?.expect("S3 configured");
        let key = local_vault_key(&state, &config)?.expect("vault key");
        let base_path = local_path(&state, "base.bin")?;
        assert!(
            base_path.exists(),
            "S3 cache file must exist before the switch"
        );
        let transport = configured_transport(&state, &config)?;
        let (head, _) = read_remote_head(&transport, &config, &key)
            .await?
            .expect("remote head before the switch");
        (config, key, base_path, head.revision_id)
    };
    assert_eq!(first_revision, json!(remote_head_before));

    // Switch to the account backend.
    let record = account_record("vault-account-fixture", 1)?;
    {
        let state = device.lock().await;
        let active = activate_account_backend(&state, &record)?;
        assert_eq!(active.kind, BackendKind::Account);
        assert!(active.s3_paused_by_switch);
        assert_eq!(backend_kind(&state)?, BackendKind::Account);
        assert_eq!(active_backend(&state)?, Some(active));
        // §6.5: S3 is paused, not deleted.
        assert!(load_s3_config(&state)?.expect("S3 config kept").paused);
        assert!(base_path.exists(), "S3 cache file must survive the switch");
        // The account record sits in its own namespace: flattened
        // AccountConnection plus AccountSyncState.
        let raw = state
            .db
            .kv_get(ACCOUNT_NS, ACCOUNT_CONFIG_KEY)?
            .expect("account record");
        assert_eq!(raw["relayOrigin"], "https://relay.example.test");
        assert_eq!(raw["accountId"], "account-fixture");
        assert_eq!(raw["deviceId"], "device-fixture");
        assert_eq!(raw["vaultId"], "vault-account-fixture");
        assert_eq!(raw["generation"].as_u64(), Some(1));
        assert_eq!(raw["header"]["version"].as_u64(), Some(3));
        assert_eq!(raw["header"]["keySource"], "device-wrap");
        assert_eq!(raw["header"]["vaultId"], "vault-account-fixture");
        assert_eq!(raw["header"]["generation"].as_u64(), Some(1));
        assert_eq!(raw["header"]["format"], FORMAT);
        assert_eq!(raw["maxObjectBytes"].as_u64(), Some(8 * 1024 * 1024));
        assert!(raw.get("endpoint").is_none(), "{raw}");
        assert!(raw.get("rollback").is_none(), "{raw}");
        assert!(raw.get("fork").is_none(), "{raw}");
        let active_raw = state
            .db
            .kv_get(BACKEND_NS, ACTIVE_BACKEND_KEY)?
            .expect("active backend record");
        assert_eq!(active_raw["kind"], "account");
        assert_eq!(active_raw["s3PausedBySwitch"], true);
        assert_eq!(load_account_config(&state)?, Some(record.clone()));
    }
    // S3 remote objects are untouched and still readable.
    {
        let state = device.lock().await;
        let transport = configured_transport(&state, &s3_config)?;
        assert!(
            transport.get("header").await?.is_some(),
            "S3 remote vault header must survive the switch"
        );
        let (head, _) = read_remote_head(&transport, &s3_config, &key)
            .await?
            .expect("remote head after the switch");
        assert_eq!(head.revision_id, remote_head_before);
    }
    // §6.5: S3's `configure` reports CONFIG_SYNC_CONFLICT while the account
    // backend is active.
    let error = configure(device.clone(), json!({}))
        .await
        .expect_err("S3 configure must conflict while the account backend is active");
    assert!(
        error.to_string().starts_with("CONFIG_SYNC_CONFLICT:"),
        "{error}"
    );

    // Switch back to S3.
    {
        let state = device.lock().await;
        activate_s3_backend(&state)?;
        assert_eq!(active_backend(&state)?, None);
        assert_eq!(backend_kind(&state)?, BackendKind::S3);
        assert!(!load_s3_config(&state)?.expect("S3 config kept").paused);
        assert!(
            base_path.exists(),
            "S3 cache file must survive the round trip"
        );
        // The account namespace is kept, so switching back needs no re-join.
        assert_eq!(load_account_config(&state)?, Some(record));
    }
    // S3 sync works again and continues the same remote history.
    device
        .lock()
        .await
        .db
        .set_setting("app", &json!({ "theme": "dark" }))?;
    let second_revision = sync_now(device.clone(), tx.clone()).await?["lastRevisionId"].clone();
    assert_ne!(second_revision, first_revision);
    {
        let state = device.lock().await;
        let transport = configured_transport(&state, &s3_config)?;
        let (head, _) = read_remote_head(&transport, &s3_config, &key)
            .await?
            .expect("remote head after switching back");
        assert_eq!(second_revision, json!(head.revision_id));
    }
    Ok(())
}

#[test]
fn switching_keeps_a_user_pause_and_requires_a_matching_account_header() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let state = AppState::open(directory.path())?;
    let record = account_record("vault-account-paused", 3)?;

    // Without an S3 configuration the switch records no S3 pause, and
    // switching back leaves no S3 configuration behind.
    let active = activate_account_backend(&state, &record)?;
    assert_eq!(active.kind, BackendKind::Account);
    assert!(!active.s3_paused_by_switch);
    assert!(load_s3_config(&state)?.is_none());
    activate_s3_backend(&state)?;
    assert_eq!(active_backend(&state)?, None);
    assert!(load_s3_config(&state)?.is_none());
    assert_eq!(load_account_config(&state)?, Some(record.clone()));

    // An S3 configuration the user already paused stays paused across the
    // switch and after switching back.
    let (header, _) = create_vault("backup-password", "vault-paused")?;
    let mut config = config_from_input(None, &s3_input(), header)?;
    config.paused = true;
    save_config(&state, &config)?;
    let active = activate_account_backend(&state, &record)?;
    assert!(!active.s3_paused_by_switch);
    assert!(load_s3_config(&state)?.expect("S3 config kept").paused);
    activate_s3_backend(&state)?;
    assert!(
        load_s3_config(&state)?.expect("S3 config kept").paused,
        "a pause the user set stays paused"
    );

    // S3 that the switch itself paused is unpaused when switching back.
    let mut config = load_s3_config(&state)?.expect("S3 config kept");
    config.paused = false;
    save_config(&state, &config)?;
    let active = activate_account_backend(&state, &record)?;
    assert!(active.s3_paused_by_switch);
    assert!(load_s3_config(&state)?.expect("S3 config kept").paused);
    activate_s3_backend(&state)?;
    assert!(!load_s3_config(&state)?.expect("S3 config kept").paused);

    // An account record must carry the device-wrap header of its own vault.
    let mut mismatched = record.clone();
    mismatched.connection.header =
        StoredVaultHeader::DeviceWrap(device_wrap_header("vault-other", 3)?);
    let error = activate_account_backend(&state, &mismatched)
        .expect_err("a mismatched header must be refused");
    assert!(
        error.to_string().starts_with("CONFIG_SYNC_INVALID:"),
        "{error}"
    );
    assert_eq!(backend_kind(&state)?, BackendKind::S3);
    Ok(())
}

#[test]
fn account_cache_lives_under_a_vault_scoped_directory() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let state = AppState::open(directory.path())?;
    let (header, _) = create_vault("backup-password", "vault-s3-cache")?;
    let config = config_from_input(None, &s3_input(), header)?;
    save_config(&state, &config)?;

    // The S3 cache path is unchanged.
    let s3_base = local_path(&state, "base.bin")?;
    assert_eq!(
        s3_base,
        directory
            .path()
            .join("config-sync")
            .join("s3")
            .join(&config.state_id)
            .join("base.bin")
    );
    // The account cache is scoped by vault id and uses the same file names.
    let account_dir = account_cache_dir(&state, "vault-account-cache")?;
    assert_eq!(
        account_dir,
        directory
            .path()
            .join("config-sync")
            .join("account")
            .join("vault-account-cache")
    );
    let account_pending = account_local_path(&state, "vault-account-cache", "pending.bin")?;
    assert_eq!(account_pending, account_dir.join("pending.bin"));
    // A vault id or file name cannot escape the cache directory.
    assert!(account_local_path(&state, "../escape", "base.bin").is_err());
    assert!(account_local_path(&state, "vault-account-cache", "../base.bin").is_err());

    // Account cache files encrypt with the account vault id and round-trip.
    let key = VaultKey([0x2a; 32]);
    let value = json!({ "manifest": "pending" });
    store_account_cache(
        &state,
        &key,
        "vault-account-cache",
        "pending.bin",
        "local-pending",
        &value,
    )?;
    assert!(account_pending.exists());
    let loaded: Option<Value> = load_account_cache(
        &state,
        &key,
        "vault-account-cache",
        "pending.bin",
        "local-pending",
    )?;
    assert_eq!(loaded, Some(value));
    // The S3 cache directory was not touched by the account cache writes.
    assert!(!s3_base.exists());
    Ok(())
}
