//! Integration tests for the account sync backend (detailed design §6.8–§6.11,
//! tasks HC-06, HC-07, HC-10, HC-11).
//!
//! Everything runs against the fake relay of `relay_transport_tests.rs`, which
//! serves the committed relay's vault object API and probe on loopback. The
//! account vault key is a fixed test key; no real relay, account or network
//! leaves the process.

use super::*;
use crate::account_rpc::{handle as account_handle, set_credentials_rpc};
use crate::config_sync::relay_transport::tests::{fake_relay, FakeRelay, TOKEN, VAULT_ID};
use crate::user_skills::UserSkillInput;
use std::collections::BTreeSet;

const ACCOUNT: &str = "account-fixture";
const KEY_BYTES: [u8; 32] = [0x5a; 32];

struct AccountDevice {
    _dir: tempfile::TempDir,
    state: Arc<Mutex<AppState>>,
}

/// One account-backend device: vault key stored, account record active,
/// credential slot bound to the device identity and accepted by the relay.
async fn account_device(
    relay: &FakeRelay,
    device_id: &str,
    vault_id: &str,
    token: &str,
) -> Result<AccountDevice> {
    let dir = tempfile::tempdir()?;
    let st = AppState::open(dir.path())?;
    st.secrets.set(
        &secret_ref_for_vault(vault_id),
        &vault_key_b64(&VaultKey(KEY_BYTES)),
    )?;
    let record = AccountConfigRecord {
        connection: AccountConnection {
            relay_origin: relay.origin.as_str().trim_end_matches('/').to_string(),
            account_id: ACCOUNT.into(),
            device_id: device_id.into(),
            vault_id: vault_id.into(),
            generation: 1,
            header: StoredVaultHeader::DeviceWrap(device_wrap_header(vault_id, 1)?),
            max_object_bytes: 4096,
        },
        state: AccountSyncState::default(),
    };
    activate_account_backend(&st, &record)?;
    bind_credentials(&st, relay, device_id, token)?;
    relay.accept_token(token);
    Ok(AccountDevice {
        _dir: dir,
        state: Arc::new(Mutex::new(st)),
    })
}

fn bind_credentials(st: &AppState, relay: &FakeRelay, device_id: &str, token: &str) -> Result<()> {
    set_credentials_rpc(
        st,
        &json!({
            "relayOrigin": relay.origin.as_str(),
            "accountId": ACCOUNT,
            "deviceId": device_id,
            "accessToken": token,
            "expiresAt": 9_999_999_999i64
        }),
    )?;
    Ok(())
}

fn create_provider(st: &mut AppState, name: &str, secret: &str) -> Result<String> {
    let provider = crate::providers::create_provider(
        &st.db,
        &st.secrets,
        serde_json::from_value(json!({
            "name": name,
            "vendorKey": "portable-test",
            "type": "openai_compatible",
            "protocol": "openai_compatible",
            "baseUrl": "https://provider.example.test/v1",
            "authKind": "api_key_and_base_url",
            "secretValue": secret,
            "models": [{
                "id": "portable-model",
                "alias": "Portable",
                "contextWindow": 128000,
                "maxTokens": 4096,
                "thinkingLevels": []
            }]
        }))?,
    )?;
    Ok(provider.id)
}

async fn active_config(state: &Arc<Mutex<AppState>>) -> Result<StoredConfig> {
    let st = state.lock().await;
    load_config(&st)?.ok_or_else(|| anyhow!("expected an active configuration"))
}

async fn active_key(state: &Arc<Mutex<AppState>>, config: &StoredConfig) -> Result<VaultKey> {
    let st = state.lock().await;
    local_vault_key(&st, config)?.ok_or_else(|| anyhow!("expected a local vault key"))
}

async fn provider_names(state: &Arc<Mutex<AppState>>) -> Result<Vec<String>> {
    let mut st = state.lock().await;
    let config = load_config(&st)?.ok_or_else(|| anyhow!("expected an active configuration"))?;
    let key = local_vault_key(&st, &config)?.ok_or_else(|| anyhow!("expected a vault key"))?;
    let snapshot = domains::capture(
        &mut st,
        &key,
        &selection(&config),
        config.include_secrets,
        &config.plugin_intents,
        &identity_overrides(&config),
    )?;
    Ok(snapshot
        .manifest
        .entities
        .iter()
        .filter(|entity| entity.domain == domains::DOMAIN_PROVIDERS)
        .filter_map(|entity| {
            entity
                .payload
                .get("name")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect())
}

async fn remote_manifest(
    state: &Arc<Mutex<AppState>>,
    revision_id: &str,
) -> Result<(RemoteHead, RevisionManifest)> {
    let config = active_config(state).await?;
    let key = active_key(state, &config).await?;
    let transport = {
        let st = state.lock().await;
        configured_transport(&st, &config)?
    };
    let (head, _) = read_remote_head(&transport, &config, &key)
        .await?
        .ok_or_else(|| anyhow!("expected a remote head"))?;
    let manifest = read_remote_manifest(&transport, &config, &key, revision_id).await?;
    Ok((head, manifest))
}

fn remote_provider_names(manifest: &RevisionManifest) -> Vec<String> {
    manifest
        .entities
        .iter()
        .filter(|entity| entity.domain == domains::DOMAIN_PROVIDERS)
        .filter_map(|entity| {
            entity
                .payload
                .get("name")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect()
}

#[tokio::test]
async fn t_hc_10_rollback_pauses_sync_and_resolving_remote_merges_local_changes_on_top(
) -> Result<()> {
    let relay = fake_relay().await;
    let device = account_device(&relay, "device-fixture", VAULT_ID, TOKEN).await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    {
        let mut st = device.state.lock().await;
        create_provider(&mut st, "First provider", "sk-first-secret")?;
        st.db.set_setting("app", &json!({ "theme": "dark" }))?;
    }
    sync_now(device.state.clone(), tx.clone()).await?;
    let first = active_config(&device.state).await?;
    let r1 = first.last_revision_id.clone().expect("first revision");
    let snapshot_r1 = relay.snapshot_objects();
    let head_path = format!("vault/{VAULT_ID}/head");

    {
        let mut st = device.state.lock().await;
        create_provider(&mut st, "Second provider", "sk-second-secret")?;
    }
    sync_now(device.state.clone(), tx.clone()).await?;
    let second = active_config(&device.state).await?;
    let r2 = second.last_revision_id.clone().expect("second revision");
    assert_ne!(r1, r2);

    // The relay replays the older head: its history does not contain R2.
    relay.restore_objects(snapshot_r1.clone());

    // A local edit made while the relay is behind must survive the pause.
    {
        let mut st = device.state.lock().await;
        create_provider(&mut st, "Offline provider", "sk-offline-secret")?;
    }
    let error = sync_now(device.state.clone(), tx.clone())
        .await
        .expect_err("a head without the last synced revision is a suspected rollback");
    assert!(
        error
            .to_string()
            .starts_with("CONFIG_SYNC_ROLLBACK_SUSPECTED:"),
        "{error}"
    );
    {
        let st = device.state.lock().await;
        let config = load_config(&st)?.expect("account config");
        let rollback = config.account.rollback.clone().expect("rollback recorded");
        assert_eq!(rollback.local_revision, r2);
        assert_eq!(rollback.remote_revision, r1);
        assert!(!rollback.detected_at.is_empty());
        assert_eq!(
            config.last_error_code.as_deref(),
            Some("ROLLBACK_SUSPECTED")
        );
    }
    // Nothing was uploaded: the relay still serves the old head.
    assert_eq!(
        relay
            .snapshot_objects()
            .get(&head_path)
            .map(|(bytes, _)| bytes.clone()),
        snapshot_r1.get(&head_path).map(|(bytes, _)| bytes.clone())
    );

    // While the rollback stands, a sync run returns early and sends nothing.
    let requests_while_paused = relay.request_count();
    sync_now(device.state.clone(), tx.clone()).await?;
    assert_eq!(
        relay.request_count(),
        requests_while_paused,
        "a paused rollback must not contact the relay"
    );
    let names = provider_names(&device.state).await?;
    assert_eq!(names.len(), 3, "local changes stay: {names:?}");
    assert!(names.iter().any(|name| name == "Offline provider"));

    // resolveRollback(remote): the remote head becomes the baseline and the
    // local changes go through the three-way merge on top of it.
    resolve_rollback(
        device.state.clone(),
        &json!({ "choice": "remote" }),
        tx.clone(),
    )
    .await?;
    let resolved = active_config(&device.state).await?;
    assert!(resolved.account.rollback.is_none(), "rollback cleared");
    assert_eq!(resolved.account.last_error_code, None);
    let published = resolved
        .last_revision_id
        .clone()
        .expect("published revision");
    assert_ne!(published, r1);
    assert_ne!(published, r2);
    let (head, manifest) = remote_manifest(&device.state, &published).await?;
    assert_eq!(head.revision_id, published);
    assert!(head.history.contains(&r1), "{:?}", head.history);
    let names = remote_provider_names(&manifest);
    assert!(names.contains(&"First provider".to_string()), "{names:?}");
    assert!(names.contains(&"Offline provider".to_string()), "{names:?}");
    let names = provider_names(&device.state).await?;
    assert_eq!(names.len(), 3, "local changes stay: {names:?}");
    Ok(())
}

#[tokio::test]
async fn t_hc_10_resolve_rollback_local_publishes_local_state_on_top_of_the_remote_head(
) -> Result<()> {
    let relay = fake_relay().await;
    let device = account_device(&relay, "device-fixture", VAULT_ID, TOKEN).await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    {
        let mut st = device.state.lock().await;
        create_provider(&mut st, "Provider A", "sk-a")?;
    }
    sync_now(device.state.clone(), tx.clone()).await?;
    let r1 = active_config(&device.state)
        .await?
        .last_revision_id
        .expect("R1");
    let snapshot_r1 = relay.snapshot_objects();
    {
        let mut st = device.state.lock().await;
        create_provider(&mut st, "Provider B", "sk-b")?;
    }
    sync_now(device.state.clone(), tx.clone()).await?;
    let r2 = active_config(&device.state)
        .await?
        .last_revision_id
        .expect("R2");

    relay.restore_objects(snapshot_r1);
    {
        let mut st = device.state.lock().await;
        create_provider(&mut st, "Provider C", "sk-c")?;
    }
    let error = sync_now(device.state.clone(), tx.clone())
        .await
        .expect_err("suspected rollback");
    assert!(
        error
            .to_string()
            .starts_with("CONFIG_SYNC_ROLLBACK_SUSPECTED:"),
        "{error}"
    );

    // resolveRollback(local): a new revision with the remote head as parent
    // and the local state as content, written with put_if_match.
    resolve_rollback(
        device.state.clone(),
        &json!({ "choice": "local" }),
        tx.clone(),
    )
    .await?;
    let resolved = active_config(&device.state).await?;
    assert!(resolved.account.rollback.is_none(), "rollback cleared");
    assert_eq!(resolved.account.last_error_code, None);
    let published = resolved
        .last_revision_id
        .clone()
        .expect("published revision");
    assert_ne!(published, r1);
    assert_ne!(published, r2);
    let (head, manifest) = remote_manifest(&device.state, &published).await?;
    assert_eq!(head.revision_id, published);
    assert_eq!(head.history, vec![published.clone(), r1.clone()]);
    let mut names = remote_provider_names(&manifest);
    names.sort();
    assert_eq!(
        names,
        vec![
            "Provider A".to_string(),
            "Provider B".to_string(),
            "Provider C".to_string()
        ]
    );
    // The new revision is the acknowledged base now.
    {
        let st = device.state.lock().await;
        let base = load_base(&st, &VaultKey(KEY_BYTES))?.expect("baseline stored");
        assert_eq!(base.revision_id, published);
    }
    // A follow-up sync finds nothing left to publish and keeps the head.
    sync_now(device.state.clone(), tx.clone()).await?;
    let settled = active_config(&device.state).await?;
    assert_eq!(
        settled.last_revision_id.as_deref(),
        Some(published.as_str())
    );
    let (head, _) = remote_manifest(&device.state, &published).await?;
    assert_eq!(head.revision_id, published);
    Ok(())
}

#[tokio::test]
async fn t_hc_11_observe_peer_head_records_a_fork_without_pausing_and_clears_it() -> Result<()> {
    let relay = fake_relay().await;
    let device = account_device(&relay, "device-fixture", VAULT_ID, TOKEN).await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    {
        let mut st = device.state.lock().await;
        create_provider(&mut st, "Fork test provider", "sk-fork")?;
    }
    sync_now(device.state.clone(), tx.clone()).await?;
    let r1 = active_config(&device.state)
        .await?
        .last_revision_id
        .expect("R1");

    // This device's own head is never a fork.
    observe_peer_head(
        device.state.clone(),
        &json!({
            "peerDeviceId": "peer-device-1",
            "vaultId": VAULT_ID,
            "revisionId": r1
        }),
    )
    .await?;
    assert!(active_config(&device.state).await?.account.fork.is_none());

    // A peer revision the remote head does not know is recorded as a fork.
    observe_peer_head(
        device.state.clone(),
        &json!({
            "peerDeviceId": "peer-device-1",
            "vaultId": VAULT_ID,
            "revisionId": "peer-revision-unknown"
        }),
    )
    .await?;
    {
        let config = active_config(&device.state).await?;
        let fork = config.account.fork.clone().expect("fork recorded");
        assert_eq!(fork.peer_device_id, "peer-device-1");
        assert_eq!(fork.peer_revision, "peer-revision-unknown");
        assert!(
            config.account.rollback.is_none(),
            "a fork never pauses sync"
        );
    }
    // Another vault id is ignored: there is nothing here to compare it with.
    observe_peer_head(
        device.state.clone(),
        &json!({
            "peerDeviceId": "peer-device-2",
            "vaultId": "vault-other-0123456789",
            "revisionId": "peer-revision-other"
        }),
    )
    .await?;
    assert_eq!(
        active_config(&device.state)
            .await?
            .account
            .fork
            .map(|fork| fork.peer_revision),
        Some("peer-revision-unknown".to_string())
    );

    // A fork only warns: sync keeps running and publishes local changes.
    {
        let mut st = device.state.lock().await;
        create_provider(&mut st, "After fork provider", "sk-after-fork")?;
    }
    sync_now(device.state.clone(), tx.clone()).await?;
    let r2 = active_config(&device.state)
        .await?
        .last_revision_id
        .expect("R2");
    assert_ne!(r1, r2);
    assert!(
        active_config(&device.state).await?.account.fork.is_some(),
        "a fork stays until the remote head contains the peer revision"
    );

    // The remote head catches up with the peer revision: the fork clears.
    {
        let config = active_config(&device.state).await?;
        let key = active_key(&device.state, &config).await?;
        let transport = {
            let st = device.state.lock().await;
            configured_transport(&st, &config)?
        };
        let (head, etag) = read_remote_head(&transport, &config, &key)
            .await?
            .expect("remote head");
        let caught_up = RemoteHead {
            format: FORMAT.into(),
            version: 1,
            revision_id: "peer-revision-unknown".into(),
            history: vec!["peer-revision-unknown".into(), head.revision_id],
        };
        assert!(
            publish_head(&transport, &config, &key, &caught_up, Some(&etag)).await?,
            "the crafted head replaces the current one"
        );
    }
    observe_peer_head(
        device.state.clone(),
        &json!({
            "peerDeviceId": "peer-device-1",
            "vaultId": VAULT_ID,
            "revisionId": "peer-revision-unknown"
        }),
    )
    .await?;
    assert!(
        active_config(&device.state).await?.account.fork.is_none(),
        "the fork clears once the remote head contains the peer revision"
    );
    Ok(())
}

#[tokio::test]
async fn t_hc_16_account_snapshot_has_only_provider_entities_and_their_secrets() -> Result<()> {
    if super::tests::run_in_isolated_process(
        "config_sync::engine::account_sync_tests::t_hc_16_account_snapshot_has_only_provider_entities_and_their_secrets",
    )? {
        return Ok(());
    }
    let relay = fake_relay().await;
    let device = account_device(&relay, "device-fixture", VAULT_ID, TOKEN).await?;
    let project_dir = device._dir.path().join("project");
    fs::create_dir_all(&project_dir)?;
    let project_path = project_dir.canonicalize()?.to_string_lossy().into_owned();
    {
        let mut st = device.state.lock().await;
        let provider_id = create_provider(&mut st, "Portable provider", "sk-provider-secret")?;
        st.db.set_setting("app", &json!({ "theme": "dark" }))?;
        st.db.ensure_project(&project_path, false)?;
        st.mcp_servers.upsert(McpServerInput {
            id: "account-mcp".into(),
            label: Some("Account MCP".into()),
            level: Some("project".into()),
            project_path: Some(project_path.clone()),
            transport: Some("stdio".into()),
            command: Some("account-mcp".into()),
            args: Some(vec!["--safe".into()]),
            ..McpServerInput::default()
        })?;
        st.user_skills.create(UserSkillInput {
            id: Some("account-skill".into()),
            name: Some("Account Skill".into()),
            level: Some("project".into()),
            project_path: Some(project_path.clone()),
            body: Some("Account skill body".into()),
            enabled: Some(true),
            shape: Some("dir".into()),
            ..UserSkillInput::default()
        })?;
        assert!(st
            .secrets
            .get(&crate::providers::secret_ref_for_provider(&provider_id))?
            .is_some());
    }
    let (config, key, snapshot) = {
        let mut st = device.state.lock().await;
        let config = load_config(&st)?.expect("account config");
        let key = local_vault_key(&st, &config)?.expect("vault key");
        let selection = selection(&config);
        // §6.11: providers plus credentials only; every other domain unselected.
        assert!(selection.is_selected(domains::DOMAIN_PROVIDERS));
        assert_eq!(
            selection.0.get("credentials").copied(),
            Some(true),
            "credentials follow includeSecrets"
        );
        for domain in domains::ALL_DOMAINS {
            if domain != domains::DOMAIN_PROVIDERS {
                assert!(
                    !selection.is_selected(domain),
                    "{domain} must stay unselected"
                );
            }
        }
        assert!(config.include_secrets);
        for (domain, selected) in &config.categories {
            let expected = domain == domains::DOMAIN_PROVIDERS || domain == "credentials";
            assert_eq!(*selected, expected, "category {domain}");
        }
        let snapshot = domains::capture(
            &mut st,
            &key,
            &selection,
            config.include_secrets,
            &config.plugin_intents,
            &identity_overrides(&config),
        )?;
        (config, key, snapshot)
    };
    let captured: BTreeSet<&str> = snapshot
        .manifest
        .entities
        .iter()
        .map(|entity| entity.domain.as_str())
        .collect();
    assert_eq!(
        captured,
        BTreeSet::from([domains::DOMAIN_PROVIDERS]),
        "the account snapshot carries the provider domain only"
    );
    let provider = snapshot
        .manifest
        .entities
        .iter()
        .find(|entity| entity.domain == domains::DOMAIN_PROVIDERS)
        .expect("provider entity");
    assert_eq!(
        provider
            .payload
            .get("portableApiKey")
            .and_then(Value::as_str),
        Some("sk-provider-secret"),
        "provider API keys enter the snapshot through includeSecrets"
    );
    // The secret is only attached when includeSecrets is on (the "sync API
    // keys" switch, §6.11; domains_capture.rs:667).
    let without_secrets = {
        let mut st = device.state.lock().await;
        domains::capture(
            &mut st,
            &key,
            &selection(&config),
            false,
            &config.plugin_intents,
            &identity_overrides(&config),
        )?
    };
    assert!(
        without_secrets
            .manifest
            .entities
            .iter()
            .all(|entity| entity.payload.get("portableApiKey").is_none()),
        "includeSecrets=false never exports a provider key"
    );
    Ok(())
}

#[tokio::test]
async fn public_state_reports_backend_and_account_fields() -> Result<()> {
    // No configuration: `backend` is null and there is no account block.
    {
        let dir = tempfile::tempdir()?;
        let mut st = AppState::open(dir.path())?;
        let value = public_state(&mut st)?;
        assert_eq!(value.get("backend"), Some(&Value::Null), "{value}");
        assert!(value.get("account").is_none(), "{value}");
    }
    // S3 configuration: `backend` is "s3" and there is no account block.
    {
        let dir = tempfile::tempdir()?;
        let mut st = AppState::open(dir.path())?;
        let (header, _key) = create_vault("backup-password", "vault-s3-state")?;
        let config = config_from_input(
            None,
            &json!({
                "endpoint": "https://s3.example.test",
                "region": "us-east-1",
                "bucket": "config-bucket",
                "accessKeyId": "fixture-access",
                "prefix": "config",
                "deviceLabel": "Test"
            }),
            header,
        )?;
        save_config(&st, &config)?;
        let value = public_state(&mut st)?;
        assert_eq!(value["backend"], json!("s3"), "{value}");
        assert!(value.get("account").is_none(), "{value}");
    }
    // Account configuration: vault id, generation, credential state and the
    // rollback/fork/rotation projections.
    let relay = fake_relay().await;
    let device = account_device(&relay, "device-fixture", VAULT_ID, TOKEN).await?;
    {
        let mut st = device.state.lock().await;
        let value = public_state(&mut st)?;
        assert_eq!(value["backend"], json!("account"), "{value}");
        assert!(value.get("endpoint").is_none(), "{value}");
        assert_eq!(value["includeSecrets"], json!(true));
        assert_eq!(value["categories"]["providers"], json!(true));
        assert_eq!(value["categories"]["credentials"], json!(true));
        assert_eq!(value["categories"]["application"], json!(false));
        let account = value.get("account").expect("account block");
        assert_eq!(account["vaultId"], json!(VAULT_ID));
        assert_eq!(account["generation"], json!(1));
        assert_eq!(account["authRequired"], json!(false));
        assert_eq!(account["credentialsExpiring"], json!(false));
        assert!(account.get("rollback").is_none());
        assert!(account.get("fork").is_none());
        assert!(account.get("rotation").is_none());
    }
    // Empty slot → authRequired; a token expiring within 60 seconds →
    // credentialsExpiring.
    {
        let mut st = device.state.lock().await;
        st.config_sync_credentials.clear();
        let value = public_state(&mut st)?;
        assert_eq!(value["account"]["authRequired"], json!(true));
        let now = Utc::now().timestamp();
        set_credentials_rpc(
            &st,
            &json!({
                "relayOrigin": relay.origin.as_str(),
                "accountId": ACCOUNT,
                "deviceId": "device-fixture",
                "accessToken": "pra_expiring_token",
                "expiresAt": now + 30
            }),
        )?;
        let value = public_state(&mut st)?;
        assert_eq!(value["account"]["authRequired"], json!(false));
        assert_eq!(value["account"]["credentialsExpiring"], json!(true));
        set_credentials_rpc(
            &st,
            &json!({
                "relayOrigin": relay.origin.as_str(),
                "accountId": ACCOUNT,
                "deviceId": "device-fixture",
                "accessToken": "pra_fresh_token",
                "expiresAt": now + 3600
            }),
        )?;
        let value = public_state(&mut st)?;
        assert_eq!(value["account"]["credentialsExpiring"], json!(false));
    }
    {
        let mut st = device.state.lock().await;
        let mut config = load_config(&st)?.expect("account config");
        config.account.rollback = Some(AccountRollback {
            local_revision: "rev-local".into(),
            remote_revision: "rev-remote".into(),
            detected_at: "2026-12-01T00:00:00Z".into(),
        });
        config.account.fork = Some(AccountFork {
            peer_device_id: "peer-1".into(),
            peer_revision: "rev-peer".into(),
        });
        save_config(&st, &config)?;
        st.db.kv_set(
            "configSyncAccount",
            "rotation",
            &json!({ "stagedVaultId": "vault-staged-0001", "phase": "staged" }),
        )?;
        let value = public_state(&mut st)?;
        let account = value.get("account").expect("account block");
        assert_eq!(account["rollback"]["localRevision"], json!("rev-local"));
        assert_eq!(account["rollback"]["remoteRevision"], json!("rev-remote"));
        assert_eq!(account["fork"]["peerDeviceId"], json!("peer-1"));
        assert_eq!(account["fork"]["peerRevision"], json!("rev-peer"));
        assert_eq!(
            account["rotation"]["stagedVaultId"],
            json!("vault-staged-0001")
        );
        assert_eq!(account["rotation"]["phase"], json!("staged"));
    }
    Ok(())
}

#[tokio::test]
async fn configure_create_writes_a_new_head_and_join_merges_the_remote_vault() -> Result<()> {
    let relay = fake_relay().await;
    let (tx, _rx) = mpsc::unbounded_channel();

    // Device A creates the vault: it holds the vault key and one provider, and
    // its token is pushed before configure so the probe authenticates.
    let dir_a = tempfile::tempdir()?;
    let state_a = {
        let mut st = AppState::open(dir_a.path())?;
        st.secrets.set(
            &secret_ref_for_vault(VAULT_ID),
            &vault_key_b64(&VaultKey(KEY_BYTES)),
        )?;
        create_provider(&mut st, "Shared provider", "sk-shared-secret")?;
        bind_credentials(&st, &relay, "device-a", TOKEN)?;
        relay.accept_token(TOKEN);
        Arc::new(Mutex::new(st))
    };
    let created = account_handle(
        state_a.clone(),
        "configure",
        json!({
            "relayOrigin": relay.origin.as_str(),
            "accountId": ACCOUNT,
            "deviceId": "device-a",
            "vaultId": VAULT_ID,
            "generation": 1,
            "mode": "create"
        }),
        tx.clone(),
    )
    .await?;
    assert_eq!(created, json!({}));
    let config_a = active_config(&state_a).await?;
    let r1 = config_a
        .last_revision_id
        .clone()
        .expect("create publishes a head");
    let (head, manifest) = remote_manifest(&state_a, &r1).await?;
    assert_eq!(head.history, vec![r1.clone()]);
    assert_eq!(remote_provider_names(&manifest), vec!["Shared provider"]);
    assert!(config_a.account.rollback.is_none());
    assert_eq!(
        config_a
            .connection
            .as_account()
            .map(|connection| connection.max_object_bytes),
        Some(4096),
        "configure stores the probed object limit"
    );

    // Device B joins the same vault: a fresh account backend with the same
    // vault key, its own device id, an existing local provider and no prior
    // last revision (a first join is never judged as a rollback).
    let dir_b = tempfile::tempdir()?;
    let state_b = {
        let mut st = AppState::open(dir_b.path())?;
        st.secrets.set(
            &secret_ref_for_vault(VAULT_ID),
            &vault_key_b64(&VaultKey(KEY_BYTES)),
        )?;
        create_provider(&mut st, "Local provider", "sk-local-secret")?;
        bind_credentials(&st, &relay, "device-b", TOKEN)?;
        Arc::new(Mutex::new(st))
    };
    let joined = account_handle(
        state_b.clone(),
        "configure",
        json!({
            "relayOrigin": relay.origin.as_str(),
            "accountId": ACCOUNT,
            "deviceId": "device-b",
            "vaultId": VAULT_ID,
            "generation": 1,
            "mode": "join"
        }),
        tx.clone(),
    )
    .await?;
    assert_eq!(joined, json!({}));
    let config_b = active_config(&state_b).await?;
    assert!(
        config_b.account.rollback.is_none(),
        "first join is not a rollback"
    );
    let r2 = config_b
        .last_revision_id
        .clone()
        .expect("join publishes the merged head");
    assert_ne!(r1, r2);
    let (head, manifest) = remote_manifest(&state_b, &r2).await?;
    assert_eq!(head.revision_id, r2);
    assert!(
        head.history.contains(&r1),
        "the joined head descends from the creator's head: {:?}",
        head.history
    );
    let mut names = remote_provider_names(&manifest);
    names.sort();
    assert_eq!(
        names,
        vec!["Local provider".to_string(), "Shared provider".to_string()]
    );
    assert_eq!(
        provider_names(&state_b).await?,
        vec!["Local provider".to_string()],
        "the local state survives the join"
    );
    assert_eq!(
        config_b
            .connection
            .as_account()
            .map(|connection| connection.device_id.as_str()),
        Some("device-b")
    );

    // The creator picks the joined head up on its next run and publishes a
    // revision on top of it (the joined provider waits for approval there).
    sync_now(state_a.clone(), tx.clone()).await?;
    let settled_a = active_config(&state_a).await?;
    let r3 = settled_a.last_revision_id.clone().expect("A advanced");
    assert_ne!(r3, r1);
    assert_ne!(r3, r2);
    let (head, _) = remote_manifest(&state_a, &r3).await?;
    assert!(head.history.contains(&r2), "{:?}", head.history);

    // Joining an empty vault is refused: there is nothing to merge against.
    let dir_empty = tempfile::tempdir()?;
    let state_empty = {
        let st = AppState::open(dir_empty.path())?;
        let empty_vault = "vault-empty-0123456789";
        st.secrets.set(
            &secret_ref_for_vault(empty_vault),
            &vault_key_b64(&VaultKey(KEY_BYTES)),
        )?;
        bind_credentials(&st, &relay, "device-c", TOKEN)?;
        Arc::new(Mutex::new(st))
    };
    let error = account_handle(
        state_empty,
        "configure",
        json!({
            "relayOrigin": relay.origin.as_str(),
            "accountId": ACCOUNT,
            "deviceId": "device-c",
            "vaultId": "vault-empty-0123456789",
            "generation": 1,
            "mode": "join"
        }),
        tx.clone(),
    )
    .await
    .expect_err("nothing to join");
    assert!(
        error.to_string().starts_with("CONFIG_SYNC_REMOTE:"),
        "{error}"
    );
    Ok(())
}

#[tokio::test]
async fn resolve_rollback_and_observe_peer_head_validate_their_parameters() -> Result<()> {
    let relay = fake_relay().await;
    let device = account_device(&relay, "device-fixture", VAULT_ID, TOKEN).await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    for params in [
        json!({}),
        json!({ "choice": "other" }),
        json!({ "choice": 1 }),
        json!({ "choice": "remote", "extra": true }),
    ] {
        let error = resolve_rollback(device.state.clone(), &params, tx.clone())
            .await
            .expect_err("an invalid choice is refused");
        assert!(
            error.to_string().starts_with("CONFIG_SYNC_INVALID:"),
            "{params}: {error}"
        );
    }
    // Nothing pending: a valid choice is still refused.
    let error = resolve_rollback(
        device.state.clone(),
        &json!({ "choice": "remote" }),
        tx.clone(),
    )
    .await
    .expect_err("no rollback is pending");
    assert!(
        error.to_string().starts_with("CONFIG_SYNC_INVALID:"),
        "{error}"
    );
    for params in [
        json!({ "vaultId": VAULT_ID, "revisionId": "revision-1" }),
        json!({ "peerDeviceId": "peer-1", "revisionId": "revision-1" }),
        json!({ "peerDeviceId": "peer-1", "vaultId": VAULT_ID }),
        json!({ "peerDeviceId": "peer-1", "vaultId": "../escape", "revisionId": "revision-1" }),
        json!({ "peerDeviceId": "peer-1", "vaultId": VAULT_ID, "revisionId": "../revision" }),
        json!({ "peerDeviceId": "has space", "vaultId": VAULT_ID, "revisionId": "revision-1" }),
    ] {
        let error = observe_peer_head(device.state.clone(), &params)
            .await
            .expect_err("invalid observePeerHead parameters");
        assert!(
            error.to_string().starts_with("CONFIG_SYNC_INVALID:"),
            "{params}: {error}"
        );
    }
    // With an S3 configuration, resolving a rollback is unsupported and
    // observing a peer head is ignored.
    let dir = tempfile::tempdir()?;
    let state = {
        let st = AppState::open(dir.path())?;
        let (header, _key) = create_vault("backup-password", "vault-s3-rollback")?;
        let config = config_from_input(
            None,
            &json!({
                "endpoint": "https://s3.example.test",
                "region": "us-east-1",
                "bucket": "config-bucket",
                "accessKeyId": "fixture-access",
                "prefix": "config",
                "deviceLabel": "Test"
            }),
            header,
        )?;
        save_config(&st, &config)?;
        Arc::new(Mutex::new(st))
    };
    let error = resolve_rollback(state.clone(), &json!({ "choice": "remote" }), tx.clone())
        .await
        .expect_err("an S3 configuration has no rollback state");
    assert!(
        error.to_string().starts_with("CONFIG_SYNC_UNSUPPORTED:"),
        "{error}"
    );
    assert_eq!(
        observe_peer_head(
            state,
            &json!({ "peerDeviceId": "peer-1", "vaultId": VAULT_ID, "revisionId": "revision-1" }),
        )
        .await?,
        json!({})
    );
    Ok(())
}

#[tokio::test]
async fn a_rotation_record_closes_the_account_upload_gate() -> Result<()> {
    let relay = fake_relay().await;
    let device = account_device(&relay, "device-fixture", VAULT_ID, TOKEN).await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    {
        let mut st = device.state.lock().await;
        create_provider(&mut st, "Before rotation", "sk-before")?;
    }
    sync_now(device.state.clone(), tx.clone()).await?;
    let r1 = active_config(&device.state)
        .await?
        .last_revision_id
        .expect("R1");
    let head_path = format!("vault/{VAULT_ID}/head");
    let head_before = relay
        .snapshot_objects()
        .get(&head_path)
        .map(|(bytes, _)| bytes.clone())
        .expect("head stored");

    // A rotation record closes the upload gate (§6.10): pull and merge still
    // run, nothing is uploaded, no error is recorded.
    {
        let st = device.state.lock().await;
        st.db.kv_set(
            "configSyncAccount",
            "rotation",
            &json!({ "stagedVaultId": "vault-staged-0001", "phase": "staged" }),
        )?;
    }
    {
        let mut st = device.state.lock().await;
        create_provider(&mut st, "During rotation", "sk-during")?;
    }
    sync_now(device.state.clone(), tx.clone()).await?;
    let config = active_config(&device.state).await?;
    assert_eq!(
        config.last_revision_id.as_deref(),
        Some(r1.as_str()),
        "the gated run must not advance the head"
    );
    assert_eq!(config.account.last_error, None, "the gate is not an error");
    assert_eq!(
        relay
            .snapshot_objects()
            .get(&head_path)
            .map(|(bytes, _)| bytes.clone()),
        Some(head_before),
        "nothing was uploaded while the gate was closed"
    );

    // Removing the record opens the gate again.
    {
        let st = device.state.lock().await;
        st.db.kv_delete("configSyncAccount", "rotation")?;
    }
    sync_now(device.state.clone(), tx.clone()).await?;
    let config = active_config(&device.state).await?;
    let r2 = config.last_revision_id.expect("R2 after the gate opens");
    assert_ne!(r1, r2);
    Ok(())
}

#[tokio::test]
async fn pause_acts_on_the_active_account_backend() -> Result<()> {
    let relay = fake_relay().await;
    let device = account_device(&relay, "device-fixture", VAULT_ID, TOKEN).await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    {
        let mut st = device.state.lock().await;
        create_provider(&mut st, "Paused provider", "sk-paused")?;
    }
    let paused = pause(device.state.clone(), true).await?;
    assert_eq!(paused["paused"], json!(true));
    assert_eq!(paused["backend"], json!("account"));
    {
        let st = device.state.lock().await;
        let record = load_account_config(&st)?.expect("account record");
        assert!(record.state.paused, "pause is kept in the account record");
    }
    // A paused account backend uploads nothing and sends nothing.
    sync_now(device.state.clone(), tx.clone()).await?;
    assert_eq!(relay.request_count(), 0);
    // Resuming runs the account backend again.
    let resumed = pause(device.state.clone(), false).await?;
    assert_eq!(resumed["paused"], json!(false));
    {
        let st = device.state.lock().await;
        let record = load_account_config(&st)?.expect("account record");
        assert!(!record.state.paused);
    }
    sync_now(device.state.clone(), tx.clone()).await?;
    assert!(active_config(&device.state)
        .await?
        .last_revision_id
        .is_some());
    Ok(())
}
