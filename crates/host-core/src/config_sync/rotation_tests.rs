//! Integration tests for vault rotation (detailed design §6.10, task HC-08;
//! tests T-HC-12, T-HC-13).
//!
//! Every test runs a real host-core `AppState` against the fake relay of
//! `relay_transport_tests.rs`, with its multi-vault mode on. The rotation is
//! driven through the three private RPCs exactly as relay-client's
//! `VaultRotator` calls them: `markRotationPending`, `stageRotation`,
//! `reconcileRotation`. A "crash" drops the `AppState` and opens the same data
//! directory again, which is what a restarted process sees: the credential
//! slot is empty until Main pushes the token again (§6.6).

use super::backend::account_cache_dir;
use super::*;
use crate::account_rpc::{handle as account_handle, set_credentials_rpc};
use crate::config_sync::relay_transport::tests::{fake_relay, FakeRelay, TOKEN, VAULT_ID};

const ACCOUNT: &str = "account-fixture";
const DEVICE: &str = "device-fixture";
const DEVICE_B: &str = "device-fixture-b";
const KEY_BYTES: [u8; 32] = [0x5a; 32];

/// One account device on a data directory: its vault key, its account
/// configuration and the relay credential Main pushes at start-up.
struct TestDevice {
    dir: tempfile::TempDir,
    device_id: &'static str,
    state: Option<Arc<Mutex<AppState>>>,
}

impl TestDevice {
    async fn new(relay: &FakeRelay) -> Result<Self> {
        Self::new_as(relay, DEVICE).await
    }

    async fn new_as(relay: &FakeRelay, device_id: &'static str) -> Result<Self> {
        relay.accept_any_vault();
        let mut device = Self {
            dir: tempfile::tempdir()?,
            device_id,
            state: None,
        };
        device.boot(relay).await?;
        Ok(device)
    }

    fn state(&self) -> Arc<Mutex<AppState>> {
        self.state.clone().expect("the device is open")
    }

    /// Opens the data directory; the first start seeds the account vault,
    /// later starts find it and only re-push the relay token (§6.6).
    async fn boot(&mut self, relay: &FakeRelay) -> Result<()> {
        let st = AppState::open(self.dir.path())?;
        if load_account_config(&st)?.is_none() {
            st.secrets.set(
                &secret_ref_for_vault(VAULT_ID),
                &vault_key_b64(&VaultKey(KEY_BYTES)),
            )?;
            let record = AccountConfigRecord {
                connection: AccountConnection {
                    relay_origin: relay.origin.as_str().trim_end_matches('/').to_string(),
                    account_id: ACCOUNT.into(),
                    device_id: self.device_id.into(),
                    vault_id: VAULT_ID.into(),
                    generation: 1,
                    header: StoredVaultHeader::DeviceWrap(device_wrap_header(VAULT_ID, 1)?),
                    max_object_bytes: 4096,
                },
                state: AccountSyncState::default(),
            };
            activate_account_backend(&st, &record)?;
        }
        set_credentials_rpc(
            &st,
            &json!({
                "relayOrigin": relay.origin.as_str(),
                "accountId": ACCOUNT,
                "deviceId": self.device_id,
                "accessToken": TOKEN,
                "expiresAt": 9_999_999_999i64
            }),
        )?;
        relay.accept_token(TOKEN);
        self.state = Some(Arc::new(Mutex::new(st)));
        Ok(())
    }

    /// Drops the running state and opens the same directory again: what a
    /// process restart leaves behind.
    async fn restart(&mut self, relay: &FakeRelay) -> Result<()> {
        self.state = None;
        self.boot(relay).await
    }

    async fn config(&self) -> Result<AccountConfigRecord> {
        let state = self.state();
        let st = state.lock().await;
        load_account_config(&st)?.ok_or_else(|| anyhow!("expected an account configuration"))
    }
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
    Ok(names_of(&snapshot.manifest))
}

/// The provider names the active vault's remote head carries.
async fn remote_provider_names(state: &Arc<Mutex<AppState>>) -> Result<Vec<String>> {
    let (config, key) = {
        let st = state.lock().await;
        let config = load_config(&st)?.ok_or_else(|| anyhow!("expected a configuration"))?;
        let key = local_vault_key(&st, &config)?.ok_or_else(|| anyhow!("expected a key"))?;
        (config, key)
    };
    let transport = {
        let st = state.lock().await;
        configured_transport(&st, &config)?
    };
    let Some((head, _)) = read_remote_head(&transport, &config, &key).await? else {
        return Ok(Vec::new());
    };
    let manifest = read_remote_manifest(&transport, &config, &key, &head.revision_id).await?;
    Ok(names_of(&manifest))
}

fn names_of(manifest: &RevisionManifest) -> Vec<String> {
    manifest
        .entities
        .iter()
        .filter(|entity| entity.domain == domains::DOMAIN_PROVIDERS && !entity.deleted)
        .filter_map(|entity| {
            entity
                .payload
                .get("name")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect()
}

async fn rpc(state: &Arc<Mutex<AppState>>, method: &str, params: Value) -> Result<Value> {
    let (tx, _rx) = mpsc::unbounded_channel();
    account_handle(state.clone(), method, params, tx).await
}

async fn staged_id(state: &Arc<Mutex<AppState>>) -> Result<String> {
    let value = rpc(
        state,
        "stageRotation",
        json!({
            "accountId": ACCOUNT,
            "oldVaultId": VAULT_ID,
            "newGeneration": 2
        }),
    )
    .await?;
    value["stagedVaultId"]
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| anyhow!("stageRotation answered no stagedVaultId"))
}

async fn rotation_phase(state: &Arc<Mutex<AppState>>) -> Result<Option<String>> {
    let mut st = state.lock().await;
    let value = public_state(&mut st)?;
    Ok(value["account"]["rotation"]["phase"]
        .as_str()
        .map(str::to_string))
}

#[tokio::test]
async fn mark_rotation_pending_closes_the_gate_until_the_rotation_settles() -> Result<()> {
    let relay = fake_relay().await;
    let device = TestDevice::new(&relay).await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    {
        let state = device.state();
        let mut st = state.lock().await;
        create_provider(&mut st, "Before rotation", "sk-before")?;
    }
    sync_now(device.state(), tx.clone()).await?;
    let r1 = device.config().await?.state.last_revision_id.expect("R1");
    let head_path = format!("vault/{VAULT_ID}/head");
    let head_before = relay.snapshot_objects().get(&head_path).cloned();

    // Step 0 (§6.10): the gate closes without an error and nothing uploads.
    assert_eq!(
        rpc(
            &device.state(),
            "markRotationPending",
            json!({ "vaultId": VAULT_ID })
        )
        .await?,
        json!({})
    );
    {
        let state = device.state();
        let mut st = state.lock().await;
        let value = public_state(&mut st)?;
        assert_eq!(value["account"]["rotation"]["phase"], json!("pending"));
        assert!(
            value["account"]["rotation"].get("stagedVaultId").is_none(),
            "a pending rotation stages no vault yet: {value}"
        );
        create_provider(&mut st, "During rotation", "sk-during")?;
    }
    sync_now(device.state(), tx.clone()).await?;
    let gated = device.config().await?;
    assert_eq!(gated.state.last_revision_id.as_deref(), Some(r1.as_str()));
    assert_eq!(gated.state.last_error, None, "the gate is not an error");
    assert_eq!(
        relay.snapshot_objects().get(&head_path).cloned(),
        head_before,
        "nothing was uploaded while the gate was closed"
    );

    // A repeated mark keeps the existing record.
    rpc(
        &device.state(),
        "markRotationPending",
        json!({ "vaultId": VAULT_ID }),
    )
    .await?;
    assert_eq!(
        device.config().await?.state.last_revision_id.as_deref(),
        Some(r1.as_str())
    );

    // Reconciling against the chain's own vault aborts; because that vault is
    // the one being replaced, the record stays as pending and the gate stays
    // closed: the rotation is still owed (§6.10).
    assert_eq!(
        rpc(
            &device.state(),
            "reconcileRotation",
            json!({ "chainVaultId": VAULT_ID, "chainGeneration": 1 })
        )
        .await?,
        json!({ "outcome": "aborted" })
    );
    assert_eq!(
        rotation_phase(&device.state()).await?.as_deref(),
        Some("pending")
    );
    sync_now(device.state(), tx.clone()).await?;
    assert_eq!(
        relay.snapshot_objects().get(&head_path).cloned(),
        head_before,
        "the gate stays closed while the rotation is still owed"
    );

    // Another device's vault on the chain does not clear the record either:
    // this device is still on the old vault and the gate stays closed until
    // `configure` moves it. A device with no record answers `none`.
    assert_eq!(
        rpc(
            &device.state(),
            "reconcileRotation",
            json!({ "chainVaultId": "vault-other-0001", "chainGeneration": 2 })
        )
        .await?,
        json!({ "outcome": "aborted" })
    );
    assert_eq!(
        rotation_phase(&device.state()).await?.as_deref(),
        Some("pending")
    );
    sync_now(device.state(), tx.clone()).await?;
    assert_eq!(
        relay.snapshot_objects().get(&head_path).cloned(),
        head_before,
        "the old vault stays closed until the device switches"
    );
    let untouched = TestDevice::new_as(&relay, DEVICE_B).await?;
    assert_eq!(
        rpc(
            &untouched.state(),
            "reconcileRotation",
            json!({ "chainVaultId": VAULT_ID, "chainGeneration": 1 })
        )
        .await?,
        json!({ "outcome": "none" }),
        "a device with no record answers none"
    );
    Ok(())
}

#[tokio::test]
async fn stage_rotation_writes_the_staged_head_and_reconcile_commits_it() -> Result<()> {
    let relay = fake_relay().await;
    let device = TestDevice::new(&relay).await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    {
        let state = device.state();
        let mut st = state.lock().await;
        create_provider(&mut st, "Carried over", "sk-carried")?;
    }
    sync_now(device.state(), tx.clone()).await?;
    rpc(
        &device.state(),
        "markRotationPending",
        json!({ "vaultId": VAULT_ID }),
    )
    .await?;

    // Step 2: a new vault with its own key, connection and first head.
    let staged = staged_id(&device.state()).await?;
    assert_ne!(staged, VAULT_ID);
    let config = device.config().await?;
    assert_eq!(config.connection.vault_id, staged);
    assert_eq!(config.connection.generation, 2);
    {
        let state = device.state();
        let mut st = state.lock().await;
        assert!(st.secrets.has(&account_vault_key_ref(&staged)?));
        let value = public_state(&mut st)?;
        assert_eq!(value["backend"], json!("account"));
        assert_eq!(value["account"]["vaultId"], json!(staged));
        assert_eq!(value["account"]["rotation"]["phase"], json!("staged"));
        assert_eq!(value["account"]["rotation"]["stagedVaultId"], json!(staged));
    }
    assert!(
        relay
            .snapshot_objects()
            .contains_key(&format!("vault/{staged}/head")),
        "the staged head is written with put_if_none"
    );
    let remote = remote_provider_names(&device.state()).await?;
    assert!(
        remote.contains(&"Carried over".to_string()),
        "the staged head carries the old vault content: {remote:?}"
    );
    let local = provider_names(&device.state()).await?;
    assert!(local.contains(&"Carried over".to_string()), "{local:?}");

    // A retry with the same parameters answers the same staged vault: the
    // device is already staged and nothing is dropped.
    assert_eq!(staged_id(&device.state()).await?, staged);

    // While the record exists the gate is closed for the staged vault too: a
    // local edit waits for the rotation to settle.
    let r_staged = device
        .config()
        .await?
        .state
        .last_revision_id
        .expect("staged R");
    {
        let state = device.state();
        let mut st = state.lock().await;
        create_provider(&mut st, "While staged", "sk-staged")?;
    }
    sync_now(device.state(), tx.clone()).await?;
    assert_eq!(
        device.config().await?.state.last_revision_id.as_deref(),
        Some(r_staged.as_str()),
        "nothing is uploaded while the rotation record exists"
    );

    // A different staged vault is refused while this one is recorded.
    let error = rpc(
        &device.state(),
        "stageRotation",
        json!({
            "accountId": ACCOUNT,
            "oldVaultId": VAULT_ID,
            "newGeneration": 3
        }),
    )
    .await
    .expect_err("a different staged vault exists");
    assert!(
        error.to_string().starts_with("VAULT_ROTATION_PENDING:"),
        "{error}"
    );

    // Step 5a: the chain names the staged vault with its generation.
    assert_eq!(
        rpc(
            &device.state(),
            "reconcileRotation",
            json!({ "chainVaultId": staged, "chainGeneration": 2 })
        )
        .await?,
        json!({ "outcome": "committed" })
    );
    assert_eq!(device.config().await?.connection.vault_id, staged);
    assert_eq!(rotation_phase(&device.state()).await?, None);
    {
        let state = device.state();
        let st = state.lock().await;
        assert!(
            !st.secrets.has(&account_vault_key_ref(VAULT_ID)?),
            "the old vault key is dropped on commit"
        );
        assert!(!account_cache_dir(&st, VAULT_ID)?.exists());
        assert!(st.secrets.has(&account_vault_key_ref(&staged)?));
    }
    // The gate is open again: the local edit uploads on the staged vault.
    sync_now(device.state(), tx.clone()).await?;
    let r_after = device
        .config()
        .await?
        .state
        .last_revision_id
        .expect("R after commit");
    assert_ne!(r_staged, r_after);
    Ok(())
}

#[tokio::test]
async fn stage_rotation_validates_the_account_vault_and_generation() -> Result<()> {
    let relay = fake_relay().await;
    let device = TestDevice::new(&relay).await?;
    let state = device.state();
    let cases = [
        (
            json!({ "accountId": ACCOUNT, "oldVaultId": "vault-other", "newGeneration": 2 }),
            "CONFIG_SYNC_CONFLICT:",
        ),
        (
            json!({ "accountId": ACCOUNT, "oldVaultId": VAULT_ID, "newGeneration": 1 }),
            "CONFIG_SYNC_INVALID:",
        ),
        (
            json!({ "accountId": ACCOUNT, "oldVaultId": VAULT_ID, "newGeneration": 3 }),
            "CONFIG_SYNC_INVALID:",
        ),
        (
            json!({ "accountId": "account-other", "oldVaultId": VAULT_ID, "newGeneration": 2 }),
            "CONFIG_SYNC_CONFLICT:",
        ),
        (
            json!({ "accountId": ACCOUNT, "oldVaultId": VAULT_ID, "newGeneration": "2" }),
            "CONFIG_SYNC_INVALID:",
        ),
    ];
    for (params, expected) in cases {
        let error = rpc(&state, "stageRotation", params.clone())
            .await
            .expect_err("an invalid stageRotation is refused");
        assert!(error.to_string().starts_with(expected), "{params}: {error}");
    }
    Ok(())
}

#[tokio::test]
async fn stage_rotation_needs_a_configured_account_vault_but_mark_does_not() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let st = AppState::open(dir.path())?;
    let state = Arc::new(Mutex::new(st));
    // §3.9: a device that joined with the recovery key marks the old vault
    // while finishing its review, before any configure.
    assert_eq!(
        rpc(
            &state,
            "markRotationPending",
            json!({ "vaultId": VAULT_ID })
        )
        .await?,
        json!({})
    );
    let error = rpc(
        &state,
        "stageRotation",
        json!({ "accountId": ACCOUNT, "oldVaultId": VAULT_ID, "newGeneration": 2 }),
    )
    .await
    .expect_err("nothing is configured to rotate");
    assert!(
        error.to_string().starts_with("CONFIG_SYNC_INVALID:"),
        "{error}"
    );
    Ok(())
}

#[tokio::test]
async fn an_abort_restores_the_old_vault_and_keeps_what_was_edited_while_staged() -> Result<()> {
    let relay = fake_relay().await;
    let device = TestDevice::new(&relay).await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    {
        let state = device.state();
        let mut st = state.lock().await;
        create_provider(&mut st, "Before rotation", "sk-before")?;
    }
    sync_now(device.state(), tx.clone()).await?;
    let r1 = device.config().await?.state.last_revision_id.expect("R1");
    rpc(
        &device.state(),
        "markRotationPending",
        json!({ "vaultId": VAULT_ID }),
    )
    .await?;
    let staged = staged_id(&device.state()).await?;
    {
        let state = device.state();
        let mut st = state.lock().await;
        create_provider(&mut st, "While staged", "sk-staged")?;
    }

    // Another device won the CAS: the chain names a vault this one never had.
    assert_eq!(
        rpc(
            &device.state(),
            "reconcileRotation",
            json!({ "chainVaultId": "vault-winner-0001", "chainGeneration": 2 })
        )
        .await?,
        json!({ "outcome": "aborted", "stagedVaultId": staged })
    );
    // The old configuration, key and sync state are back; the staged copy is gone.
    let config = device.config().await?;
    assert_eq!(config.connection.vault_id, VAULT_ID);
    assert_eq!(config.connection.generation, 1);
    assert_eq!(
        config.state.last_revision_id.as_deref(),
        Some(r1.as_str()),
        "the configuration the switch replaced comes back"
    );
    // The device is back on the old vault: the record stays as pending for it,
    // so the old vault keeps its upload gate closed until this device joins
    // the chain's vault (`configure` settles it).
    assert_eq!(
        rotation_phase(&device.state()).await?.as_deref(),
        Some("pending")
    );
    {
        let state = device.state();
        let st = state.lock().await;
        assert!(!st.secrets.has(&account_vault_key_ref(&staged)?));
        assert!(st.secrets.has(&account_vault_key_ref(VAULT_ID)?));
        assert!(!account_cache_dir(&st, &staged)?.exists());
    }
    // Nothing local was lost, and nothing reaches the replaced vault.
    let names = provider_names(&device.state()).await?;
    assert!(names.contains(&"While staged".to_string()), "{names:?}");
    sync_now(device.state(), tx.clone()).await?;
    assert_eq!(
        device.config().await?.state.last_revision_id.as_deref(),
        Some(r1.as_str()),
        "the replaced vault stays closed until the device switches"
    );
    Ok(())
}

#[tokio::test]
async fn a_crash_after_the_record_or_the_head_is_settled_by_reconcile() -> Result<()> {
    // (Each crash point gets its own relay: the sub-scenarios must not see
    // each other's vault content.)

    // (a) A crash after the record was written, before the switch: the record
    // names a staged vault, the connection is still the old one.
    {
        let relay = fake_relay().await;
        let mut device = TestDevice::new(&relay).await?;
        {
            let state = device.state();
            let st = state.lock().await;
            st.db.kv_set(
                "configSyncAccount",
                "rotation",
                &json!({
                    "oldVaultId": VAULT_ID,
                    "oldGeneration": 1,
                    "stagedVaultId": "vault-crash-0001",
                    "stagedGeneration": 2,
                    "phase": "staged"
                }),
            )?;
        }
        device.restart(&relay).await?;
        assert_eq!(
            rpc(
                &device.state(),
                "reconcileRotation",
                json!({ "chainVaultId": VAULT_ID, "chainGeneration": 1 })
            )
            .await?,
            json!({ "outcome": "aborted", "stagedVaultId": "vault-crash-0001" })
        );
        assert_eq!(device.config().await?.connection.vault_id, VAULT_ID);
        assert_eq!(
            rotation_phase(&device.state()).await?.as_deref(),
            Some("pending"),
            "the rotation is still owed on the old vault"
        );
    }

    // (b) A crash after the staged head exists, before the CAS: restart, then
    // reconcile against the old chain drops the staged vault and restores the
    // old connection; the gate stays closed until the rotation happens.
    {
        let relay = fake_relay().await;
        let mut device = TestDevice::new(&relay).await?;
        let (tx, _rx) = mpsc::unbounded_channel();
        {
            let state = device.state();
            let mut st = state.lock().await;
            create_provider(&mut st, "Before crash", "sk-crash")?;
        }
        sync_now(device.state(), tx.clone()).await?;
        let r1 = device.config().await?.state.last_revision_id.expect("R1");
        rpc(
            &device.state(),
            "markRotationPending",
            json!({ "vaultId": VAULT_ID }),
        )
        .await?;
        let staged = staged_id(&device.state()).await?;
        device.restart(&relay).await?;
        assert_eq!(
            rpc(
                &device.state(),
                "reconcileRotation",
                json!({ "chainVaultId": VAULT_ID, "chainGeneration": 1 })
            )
            .await?,
            json!({ "outcome": "aborted", "stagedVaultId": staged })
        );
        let config = device.config().await?;
        assert_eq!(config.connection.vault_id, VAULT_ID);
        {
            let state = device.state();
            let st = state.lock().await;
            assert!(!st.secrets.has(&account_vault_key_ref(&staged)?));
            assert!(!account_cache_dir(&st, &staged)?.exists());
        }
        // The gate is still closed (record pending): the old head stays put.
        sync_now(device.state(), tx.clone()).await?;
        assert_eq!(
            device.config().await?.state.last_revision_id.as_deref(),
            Some(r1.as_str())
        );
        // The chain naming another vault still keeps the record as pending for
        // the replaced vault, so the old head stays closed.
        assert_eq!(
            rpc(
                &device.state(),
                "reconcileRotation",
                json!({ "chainVaultId": "vault-other-0001", "chainGeneration": 2 })
            )
            .await?,
            json!({ "outcome": "aborted" })
        );
        assert_eq!(
            rotation_phase(&device.state()).await?.as_deref(),
            Some("pending")
        );
        {
            let state = device.state();
            let mut st = state.lock().await;
            create_provider(&mut st, "After the abort", "sk-after-abort")?;
        }
        sync_now(device.state(), tx.clone()).await?;
        assert_eq!(
            device.config().await?.state.last_revision_id.as_deref(),
            Some(r1.as_str()),
            "the replaced vault stays closed until the device switches"
        );
    }

    // (c) A crash after the CAS succeeded but before reconcile: the chain
    // names the staged vault, so reconcile commits it and drops the old key.
    {
        let relay = fake_relay().await;
        let mut device = TestDevice::new(&relay).await?;
        let (tx, _rx) = mpsc::unbounded_channel();
        {
            let state = device.state();
            let mut st = state.lock().await;
            create_provider(&mut st, "Committed crash", "sk-committed")?;
        }
        sync_now(device.state(), tx.clone()).await?;
        rpc(
            &device.state(),
            "markRotationPending",
            json!({ "vaultId": VAULT_ID }),
        )
        .await?;
        let staged = staged_id(&device.state()).await?;
        device.restart(&relay).await?;
        assert_eq!(
            rpc(
                &device.state(),
                "reconcileRotation",
                json!({ "chainVaultId": staged, "chainGeneration": 2 })
            )
            .await?,
            json!({ "outcome": "committed" })
        );
        let config = device.config().await?;
        assert_eq!(config.connection.vault_id, staged);
        assert_eq!(config.connection.generation, 2);
        assert_eq!(rotation_phase(&device.state()).await?, None);
        {
            let state = device.state();
            let st = state.lock().await;
            assert!(!st.secrets.has(&account_vault_key_ref(VAULT_ID)?));
            assert!(st.secrets.has(&account_vault_key_ref(&staged)?));
        }
    }
    Ok(())
}

#[tokio::test]
async fn restore_is_refused_while_a_rotation_is_pending() -> Result<()> {
    let relay = fake_relay().await;
    let device = TestDevice::new(&relay).await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    {
        let state = device.state();
        let mut st = state.lock().await;
        create_provider(&mut st, "Before", "sk-before")?;
    }
    sync_now(device.state(), tx.clone()).await?;
    let r1 = device.config().await?.state.last_revision_id.expect("R1");
    rpc(
        &device.state(),
        "markRotationPending",
        json!({ "vaultId": VAULT_ID }),
    )
    .await?;
    let error = restore(
        device.state(),
        json!({ "revisionId": r1, "acknowledgePropagation": true }),
        tx.clone(),
    )
    .await
    .expect_err("restore is refused during a rotation");
    assert!(
        error.to_string().starts_with("VAULT_ROTATION_PENDING:"),
        "{error}"
    );
    Ok(())
}

#[tokio::test]
async fn clear_protects_every_vault_a_rotation_holds_and_sign_out_drops_them() -> Result<()> {
    let relay = fake_relay().await;
    let device = TestDevice::new(&relay).await?;

    // §6.8: `superseded` cannot clear the vault that is active right now.
    let error = rpc(
        &device.state(),
        "clear",
        json!({ "scope": "superseded", "vaultId": VAULT_ID }),
    )
    .await
    .expect_err("the active vault is not superseded");
    assert!(
        error.to_string().starts_with("CONFIG_SYNC_CONFLICT:"),
        "{error}"
    );

    // S3's disconnect must not delete the account backend's vault key.
    let error = disconnect(device.state())
        .await
        .expect_err("disconnect is S3's");
    assert!(
        error.to_string().starts_with("CONFIG_SYNC_CONFLICT:"),
        "{error}"
    );

    let staged = staged_id(&device.state()).await?;
    // Neither the vault a rotation is staging ...
    let error = rpc(
        &device.state(),
        "clear",
        json!({ "scope": "superseded", "vaultId": staged }),
    )
    .await
    .expect_err("the staged vault is still referenced");
    assert!(
        error.to_string().starts_with("CONFIG_SYNC_CONFLICT:"),
        "{error}"
    );
    // ... nor the vault being replaced, which an abort would restore.
    let error = rpc(
        &device.state(),
        "clear",
        json!({ "scope": "superseded", "vaultId": VAULT_ID }),
    )
    .await
    .expect_err("the vault being replaced is still referenced");
    assert!(
        error.to_string().starts_with("CONFIG_SYNC_CONFLICT:"),
        "{error}"
    );

    // Signing out drops every key of the account and the rotation record.
    rpc(&device.state(), "clear", json!({ "scope": "signOut" })).await?;
    let state = device.state();
    let st = state.lock().await;
    assert!(!st.secrets.has(&account_vault_key_ref(VAULT_ID)?));
    assert!(!st.secrets.has(&account_vault_key_ref(&staged)?));
    assert!(st.db.kv_get("configSyncAccount", "rotation")?.is_none());
    assert!(load_account_config(&st)?.is_none());
    Ok(())
}

#[tokio::test]
async fn two_devices_that_stage_at_once_settle_one_winner_and_one_abort() -> Result<()> {
    let relay = fake_relay().await;
    let device_a = TestDevice::new(&relay).await?;
    let device_b = TestDevice::new_as(&relay, DEVICE_B).await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    {
        let state = device_a.state();
        let mut st = state.lock().await;
        create_provider(&mut st, "From A", "sk-a")?;
    }
    sync_now(device_a.state(), tx.clone()).await?;
    {
        let state = device_b.state();
        let mut st = state.lock().await;
        create_provider(&mut st, "From B", "sk-b")?;
    }

    rpc(
        &device_a.state(),
        "markRotationPending",
        json!({ "vaultId": VAULT_ID }),
    )
    .await?;
    rpc(
        &device_b.state(),
        "markRotationPending",
        json!({ "vaultId": VAULT_ID }),
    )
    .await?;
    let staged_a = staged_id(&device_a.state()).await?;
    let staged_b = staged_id(&device_b.state()).await?;
    assert_ne!(staged_a, staged_b, "each device stages its own vault");

    // A wins the CAS; B reconciles against A's vault and aborts.
    assert_eq!(
        rpc(
            &device_a.state(),
            "reconcileRotation",
            json!({ "chainVaultId": staged_a, "chainGeneration": 2 })
        )
        .await?,
        json!({ "outcome": "committed" })
    );
    assert_eq!(
        rpc(
            &device_b.state(),
            "reconcileRotation",
            json!({ "chainVaultId": staged_a, "chainGeneration": 2 })
        )
        .await?,
        json!({ "outcome": "aborted", "stagedVaultId": staged_b })
    );

    assert_eq!(device_a.config().await?.connection.vault_id, staged_a);
    assert_eq!(device_b.config().await?.connection.vault_id, VAULT_ID);
    assert_eq!(
        rotation_phase(&device_b.state()).await?.as_deref(),
        Some("pending")
    );
    {
        let state = device_b.state();
        let st = state.lock().await;
        assert!(!st.secrets.has(&account_vault_key_ref(&staged_b)?));
        assert!(!account_cache_dir(&st, &staged_b)?.exists());
    }
    // Both devices still hold their own content; A's staged head is on the relay.
    let names_b = provider_names(&device_b.state()).await?;
    assert!(names_b.contains(&"From B".to_string()), "{names_b:?}");
    assert!(relay
        .snapshot_objects()
        .contains_key(&format!("vault/{staged_a}/head")));
    let names_a = provider_names(&device_a.state()).await?;
    assert!(names_a.contains(&"From A".to_string()), "{names_a:?}");

    // B joins A's vault (with the key it unwrapped) and the two sides meet in
    // the winner's head: both devices' content is there.
    {
        let state_a = device_a.state();
        let state_b = device_b.state();
        let st_a = state_a.lock().await;
        let staged_key = st_a
            .secrets
            .get(&account_vault_key_ref(&staged_a)?)?
            .ok_or_else(|| anyhow!("expected the staged vault key"))?;
        let st_b = state_b.lock().await;
        st_b.secrets
            .set(&account_vault_key_ref(&staged_a)?, &staged_key)?;
    }
    rpc(
        &device_b.state(),
        "configure",
        json!({
            "relayOrigin": relay.origin.as_str().trim_end_matches('/'),
            "accountId": ACCOUNT,
            "deviceId": DEVICE_B,
            "vaultId": staged_a,
            "generation": 2,
            "mode": "join"
        }),
    )
    .await?;
    assert_eq!(device_b.config().await?.connection.vault_id, staged_a);
    let joined = remote_provider_names(&device_b.state()).await?;
    assert!(joined.contains(&"From A".to_string()), "{joined:?}");
    assert!(joined.contains(&"From B".to_string()), "{joined:?}");
    Ok(())
}

#[tokio::test]
async fn stage_rotation_carries_the_remote_edits_of_the_old_vault_into_the_staged_head(
) -> Result<()> {
    let relay = fake_relay().await;
    let device_a = TestDevice::new(&relay).await?;
    let device_b = TestDevice::new_as(&relay, DEVICE_B).await?;
    let (tx, _rx) = mpsc::unbounded_channel();

    // A seeds the vault; B joins it and pushes one edit of its own.
    {
        let state = device_a.state();
        let mut st = state.lock().await;
        create_provider(&mut st, "From A", "sk-a")?;
    }
    sync_now(device_a.state(), tx.clone()).await?;
    sync_now(device_b.state(), tx.clone()).await?;
    {
        let state = device_b.state();
        let mut st = state.lock().await;
        create_provider(&mut st, "From B", "sk-b")?;
    }
    sync_now(device_b.state(), tx.clone()).await?;
    let remote_before = remote_provider_names(&device_a.state()).await?;
    assert!(
        remote_before.contains(&"From B".to_string()),
        "{remote_before:?}"
    );

    // A has not synced since: it still sees the old head. An unsynced local
    // edit joins the staged head as well.
    {
        let state = device_a.state();
        let mut st = state.lock().await;
        create_provider(&mut st, "Local A", "sk-local")?;
    }
    rpc(
        &device_a.state(),
        "markRotationPending",
        json!({ "vaultId": VAULT_ID }),
    )
    .await?;
    let staged = staged_id(&device_a.state()).await?;

    // The staged head is the merge of the old vault's latest revision and the
    // local state — not just a fresh capture of the local side.
    let remote = remote_provider_names(&device_a.state()).await?;
    assert_eq!(device_a.config().await?.connection.vault_id, staged);
    assert!(
        remote.contains(&"From B".to_string()),
        "the old vault's last merge is carried into the staged head: {remote:?}"
    );
    assert!(
        remote.contains(&"Local A".to_string()),
        "the local edit is carried into the staged head: {remote:?}"
    );
    let local = provider_names(&device_a.state()).await?;
    assert!(local.contains(&"From A".to_string()), "{local:?}");
    assert!(local.contains(&"Local A".to_string()), "{local:?}");
    Ok(())
}

#[tokio::test]
async fn an_abort_onto_the_old_chain_keeps_the_gate_closed_through_configure_and_a_retry(
) -> Result<()> {
    let relay = fake_relay().await;
    let device = TestDevice::new(&relay).await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    {
        let state = device.state();
        let mut st = state.lock().await;
        create_provider(&mut st, "Before rotation", "sk-before")?;
    }
    sync_now(device.state(), tx.clone()).await?;
    let r1 = device.config().await?.state.last_revision_id.expect("R1");
    let head_path = format!("vault/{VAULT_ID}/head");
    let head_before = relay.snapshot_objects().get(&head_path).cloned();

    rpc(
        &device.state(),
        "markRotationPending",
        json!({ "vaultId": VAULT_ID }),
    )
    .await?;
    let staged = staged_id(&device.state()).await?;
    assert_eq!(
        rpc(
            &device.state(),
            "reconcileRotation",
            json!({ "chainVaultId": VAULT_ID, "chainGeneration": 1 })
        )
        .await?,
        json!({ "outcome": "aborted", "stagedVaultId": staged })
    );
    assert_eq!(
        rotation_phase(&device.state()).await?.as_deref(),
        Some("pending")
    );

    // The caller rejoins the old vault. That configure must not reopen the
    // gate: no revision may reach the vault being replaced.
    let relay_origin = relay.origin.as_str().trim_end_matches('/').to_string();
    rpc(
        &device.state(),
        "configure",
        json!({
            "relayOrigin": relay_origin,
            "accountId": ACCOUNT,
            "deviceId": DEVICE,
            "vaultId": VAULT_ID,
            "generation": 1,
            "mode": "join"
        }),
    )
    .await?;
    assert_eq!(
        rotation_phase(&device.state()).await?.as_deref(),
        Some("pending")
    );
    {
        let state = device.state();
        let mut st = state.lock().await;
        create_provider(&mut st, "After abort", "sk-after")?;
    }
    sync_now(device.state(), tx.clone()).await?;
    assert_eq!(
        device.config().await?.state.last_revision_id.as_deref(),
        Some(r1.as_str())
    );
    assert_eq!(
        relay.snapshot_objects().get(&head_path).cloned(),
        head_before,
        "nothing reached the vault being replaced"
    );

    // The retry stages from the pending record.
    let restaged = staged_id(&device.state()).await?;
    assert_ne!(restaged, staged);
    let remote = remote_provider_names(&device.state()).await?;
    assert!(remote.contains(&"After abort".to_string()), "{remote:?}");
    Ok(())
}

#[tokio::test]
async fn configure_joining_another_vault_carries_the_baseline_so_a_local_deletion_survives(
) -> Result<()> {
    let relay = fake_relay().await;
    let device = TestDevice::new(&relay).await?;
    let (tx, _rx) = mpsc::unbounded_channel();
    let provider_id = {
        let state = device.state();
        let mut st = state.lock().await;
        create_provider(&mut st, "Shared", "sk-shared")?
    };
    sync_now(device.state(), tx.clone()).await?;

    // A second vault (the "winner" of a rotation this device lost) whose head
    // carries the same content, under the same test key.
    let winner = "vault-winner-0001";
    let winner_key = VaultKey(KEY_BYTES);
    let winner_record = AccountConfigRecord {
        connection: AccountConnection {
            relay_origin: relay.origin.as_str().trim_end_matches('/').to_string(),
            account_id: ACCOUNT.into(),
            device_id: DEVICE.into(),
            vault_id: winner.into(),
            generation: 2,
            header: StoredVaultHeader::DeviceWrap(device_wrap_header(winner, 2)?),
            max_object_bytes: 4096,
        },
        state: AccountSyncState::default(),
    };
    let winner_config = account_config_from_record(winner_record);
    {
        let state = device.state();
        let st = state.lock().await;
        st.secrets
            .set(&account_vault_key_ref(winner)?, &vault_key_b64(&winner_key))?;
        let old_config =
            load_config(&st)?.ok_or_else(|| anyhow!("expected the old configuration"))?;
        let old_key =
            local_vault_key(&st, &old_config)?.ok_or_else(|| anyhow!("expected the old key"))?;
        let old_transport = configured_transport(&st, &old_config)?;
        let (head, _) = read_remote_head(&old_transport, &old_config, &old_key)
            .await?
            .ok_or_else(|| anyhow!("expected the old head"))?;
        let (manifest, resources) = read_remote_revision(
            &old_transport,
            &old_config,
            &old_key,
            &head.revision_id,
            &NoSyncProgress,
        )
        .await?;
        let snapshot = LocalSnapshot {
            manifest: manifest.clone(),
            resources,
        };
        let winner_transport = RelayTransport::new(
            relay.origin.clone(),
            winner.to_string(),
            st.config_sync_credentials.clone(),
            4096,
        )?;
        upload_snapshot(
            &winner_transport,
            &winner_config,
            &winner_key,
            &snapshot,
            &NoSyncProgress,
        )
        .await?;
        let winner_head = next_head(&manifest.revision_id, None);
        assert!(
            publish_head(
                &winner_transport,
                &winner_config,
                &winner_key,
                &winner_head,
                None
            )
            .await?
        );
    }

    // The device deletes the provider locally, then joins the winner's vault.
    {
        let state = device.state();
        let st = state.lock().await;
        assert!(crate::providers::delete_provider(
            &st.db,
            &st.secrets,
            &provider_id
        )?);
    }
    // The device marked the vault it is leaving, as it does before rotating;
    // joining the winner's vault then carries the baseline across (§6.10).
    rpc(
        &device.state(),
        "markRotationPending",
        json!({ "vaultId": VAULT_ID }),
    )
    .await?;
    rpc(
        &device.state(),
        "configure",
        json!({
            "relayOrigin": relay.origin.as_str().trim_end_matches('/'),
            "accountId": ACCOUNT,
            "deviceId": DEVICE,
            "vaultId": winner,
            "generation": 2,
            "mode": "join"
        }),
    )
    .await?;

    // The baseline came across, so the deletion reads as a tombstone against
    // the winner's vault and wins over the remote copy.
    {
        let state = device.state();
        let st = state.lock().await;
        let config = load_config(&st)?.ok_or_else(|| anyhow!("expected a configuration"))?;
        assert_eq!(config.vault_id, winner);
        let key = local_vault_key(&st, &config)?.ok_or_else(|| anyhow!("expected the new key"))?;
        assert!(
            baseline::load(&st, &key)?.is_some(),
            "the baseline is carried into the joined vault"
        );
    }
    let remote = remote_provider_names(&device.state()).await?;
    assert!(
        !remote.contains(&"Shared".to_string()),
        "the local deletion reaches the winner's vault: {remote:?}"
    );
    Ok(())
}
