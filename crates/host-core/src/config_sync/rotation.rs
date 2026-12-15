//! Vault rotation for the account backend (detailed design §6.10, task HC-08).
//!
//! Three private RPCs carry it (§6.8): `markRotationPending` closes the upload
//! gate of the vault being replaced, `stageRotation` builds the next vault
//! from the merged old-vault content and moves this device onto it, and
//! `reconcileRotation` settles the record against the chain's latest
//! `vault.set`. Everything a rotation needs is one record in
//! `configSyncAccount/rotation`, so a crash at any step leaves a state the
//! next reconcile finishes instead of a half-rotated configuration.
//!
//! While a record exists the upload gate is closed for every account vault
//! (`rotation_record_present`, §6.10 step 0): the old vault stops taking new
//! revisions as soon as a trigger entry appears, and the staged vault only
//! receives its first head from `stageRotation` itself. Local edits made in
//! between stay on the device and upload once the device is on the chain's
//! vault again: `reconcileRotation` keeps a `pending` record for the vault
//! being replaced until `configure` moves the device to the chain's vault.

use super::backend::{ACCOUNT_NS, ROTATION_KEY};
use super::*;
use crate::config_sync::crypto::validate_vault_id;
use crate::wrap::VAULT_KEY_BYTES;
use rand::{rng, RngExt};
use zeroize::Zeroizing;

/// `phase` after `markRotationPending`: the gate is closed, nothing is staged.
pub(super) const ROTATION_PHASE_PENDING: &str = "pending";
/// `phase` after `stageRotation`: this device is on the staged vault.
pub(super) const ROTATION_PHASE_STAGED: &str = "staged";

/// §6.10: the rotation record stored in `configSyncAccount/rotation`.
///
/// `pending` carries only the vault whose upload gate closed. `staged` adds
/// the staged vault, the generation it holds and `restore`, the account
/// configuration the switch replaced, so an abort puts the old connection and
/// its sync state back (§6.10 step 5b). Every field but `phase` defaults, so a
/// record written by an older build still decodes.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RotationRecord {
    #[serde(default)]
    pub old_vault_id: String,
    #[serde(default)]
    pub old_generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub staged_vault_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub staged_generation: Option<u64>,
    pub phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restore: Option<AccountConfigRecord>,
}

fn load_rotation_record(st: &AppState) -> Result<Option<RotationRecord>> {
    let Some(value) = st.db.kv_get(ACCOUNT_NS, ROTATION_KEY)? else {
        return Ok(None);
    };
    Ok(Some(
        serde_json::from_value(value).context("decode the rotation record")?,
    ))
}

fn save_rotation_record(st: &AppState, record: &RotationRecord) -> Result<()> {
    st.db
        .kv_set(ACCOUNT_NS, ROTATION_KEY, &serde_json::to_value(record)?)
}

fn clear_rotation_record(st: &AppState) -> Result<()> {
    st.db.kv_delete(ACCOUNT_NS, ROTATION_KEY)
}

/// A `pending` record for `vault_id`: the gate stays closed until a rotation
/// of that vault settles.
fn pending_record(vault_id: &str, generation: u64) -> RotationRecord {
    RotationRecord {
        old_vault_id: vault_id.to_string(),
        old_generation: generation,
        phase: ROTATION_PHASE_PENDING.into(),
        ..RotationRecord::default()
    }
}

/// §6.8: every vault id a rotation record names — the staged vault and the
/// vault the switch replaced — read straight from the kv value. `clear` drops
/// all of an account's vault keys, including these; the `superseded` guard
/// protects them.
pub(crate) fn rotation_vault_ids(st: &AppState) -> Result<Vec<String>> {
    let Some(value) = st.db.kv_get(ACCOUNT_NS, ROTATION_KEY)? else {
        return Ok(Vec::new());
    };
    let mut ids: Vec<String> = Vec::new();
    if let Some(staged) = value.get("stagedVaultId").and_then(Value::as_str) {
        ids.push(staged.to_string());
    }
    let old = value
        .get("restore")
        .and_then(|restore| restore.get("connection"))
        .and_then(|connection| connection.get("vaultId"))
        .and_then(Value::as_str)
        .or_else(|| value.get("oldVaultId").and_then(Value::as_str));
    if let Some(old) = old {
        ids.push(old.to_string());
    }
    ids.retain(|id| validate_vault_id(id).is_ok());
    ids.sort();
    ids.dedup();
    Ok(ids)
}

/// `markRotationPending { vaultId }` (§6.8, §6.10 step 0): close the upload
/// gate of the vault being replaced.
///
/// Every vault-access device calls it when a trigger entry appears after the
/// latest `vault.set`, whether or not it stages the next vault itself. It also
/// runs before anything is configured on this machine: a device that joined
/// through the recovery key marks the old vault while finishing its review
/// (§3.9). The gate itself is not an error (§6.3), and a repeated mark keeps
/// the existing record — a staged vault is never downgraded.
pub(crate) async fn mark_rotation_pending(
    state: Arc<Mutex<AppState>>,
    vault_id: &str,
    tx: &mpsc::UnboundedSender<String>,
) -> Result<Value> {
    let sync_lock = {
        let st = state.lock().await;
        st.config_sync_lock.clone()
    };
    let _sync_guard = sync_lock.lock().await;
    let mut st = state.lock().await;
    if st.db.kv_get(ACCOUNT_NS, ROTATION_KEY)?.is_some() {
        return Ok(json!({}));
    }
    let generation = load_account_config(&st)?
        .map(|record| record.connection.generation)
        .unwrap_or(0);
    save_rotation_record(&st, &pending_record(vault_id, generation))?;
    send_state_notification(tx, &mut st);
    Ok(json!({}))
}

/// The account configuration of the staged vault (§6.10 step 2): new vault id,
/// generation and device-wrap header, while the relay origin, account, device
/// and object limit stay. The old vault's sync bookkeeping does not come
/// along — the staged vault has its own head — but the user-level state
/// (paused switch, project mappings, dismissed approvals, plugin intents,
/// recovery points) does.
fn staged_record(
    old: &AccountConfigRecord,
    staged_vault_id: &str,
    generation: u64,
) -> Result<AccountConfigRecord> {
    let record = AccountConfigRecord {
        connection: AccountConnection {
            relay_origin: old.connection.relay_origin.clone(),
            account_id: old.connection.account_id.clone(),
            device_id: old.connection.device_id.clone(),
            vault_id: staged_vault_id.to_string(),
            generation,
            header: StoredVaultHeader::DeviceWrap(device_wrap_header(staged_vault_id, generation)?),
            max_object_bytes: old.connection.max_object_bytes,
        },
        state: AccountSyncState {
            paused: old.state.paused,
            project_mappings: old.state.project_mappings.clone(),
            project_group_mappings: old.state.project_group_mappings.clone(),
            dismissed: old.state.dismissed.clone(),
            resolved_conflicts: old.state.resolved_conflicts.clone(),
            plugin_intents: old.state.plugin_intents.clone(),
            recovery_points: old.state.recovery_points.clone(),
            ..AccountSyncState::default()
        },
    };
    record.validate()?;
    Ok(record)
}

/// The configuration to restore on an abort: the connection the switch
/// replaced, with the user-level state as it stands now (the user may have
/// paused or re-mapped while the device was staged) and the old sync
/// bookkeeping.
fn restored_old_config(
    old: &AccountConfigRecord,
    active: Option<&AccountConfigRecord>,
) -> Result<AccountConfigRecord> {
    let Some(active) = active else {
        return Ok(old.clone());
    };
    let record = AccountConfigRecord {
        connection: old.connection.clone(),
        state: AccountSyncState {
            paused: active.state.paused,
            project_mappings: active.state.project_mappings.clone(),
            project_group_mappings: active.state.project_group_mappings.clone(),
            dismissed: active.state.dismissed.clone(),
            resolved_conflicts: active.state.resolved_conflicts.clone(),
            plugin_intents: active.state.plugin_intents.clone(),
            recovery_points: active.state.recovery_points.clone(),
            ..old.state.clone()
        },
    };
    record.validate()?;
    Ok(record)
}

/// Drops the staged vault's key and local cache: the staged copy a failed
/// attempt or an abort leaves behind.
fn drop_staged_vault(st: &AppState, record: &RotationRecord) -> Result<()> {
    if let Some(staged_id) = record.staged_vault_id.as_deref() {
        st.secrets.delete(&account_vault_key_ref(staged_id)?)?;
        remove_account_cache(st, staged_id)?;
    }
    Ok(())
}

/// Rolls a failed stage back to the old connection (§6.10): the staged copy
/// goes and the record stays as pending, so the old vault keeps its upload
/// gate closed until a later attempt succeeds.
fn settle_failed_stage(
    st: &AppState,
    restore: &AccountConfigRecord,
    staged_vault_id: &str,
    old_vault_id: &str,
    old_generation: u64,
) -> Result<()> {
    st.secrets
        .delete(&account_vault_key_ref(staged_vault_id)?)?;
    remove_account_cache(st, staged_vault_id)?;
    restore.validate()?;
    save_account_config(st, restore)?;
    save_rotation_record(st, &pending_record(old_vault_id, old_generation))
}

/// `stageRotation { accountId, oldVaultId, newGeneration }` (§6.8, §6.10
/// step 2): create the next vault from the merged old-vault content.
///
/// The old vault is pulled and merged one last time (its head plus the local
/// state against the local baseline, after the same rollback and missing-head
/// checks an ordinary sync makes), and that merged content becomes the staged
/// vault's first head, written with `put_if_none` under the new vault key. The
/// local state is then brought to the same merged content, so both sides agree
/// the way they do after an ordinary sync. An unresolved rollback, a pending
/// approval, a missing head or a merge conflict refuses the stage instead of
/// dropping data.
///
/// Order of the durable steps: record → staged key → staged head → switch →
/// local apply. The record is written before anything a crash could orphan,
/// and the switch comes after the head exists, so a retry of the same old
/// vault and generation that finds the device already staged answers the same
/// staged vault (idempotent); an attempt that never reached the switch is
/// dropped and restarted. A different staged vault that is still recorded is
/// refused with `VAULT_ROTATION_PENDING`.
pub(crate) async fn stage_rotation(
    state: Arc<Mutex<AppState>>,
    account_id: &str,
    old_vault_id: &str,
    new_generation: u64,
    tx: &mpsc::UnboundedSender<String>,
) -> Result<Value> {
    let sync_lock = {
        let st = state.lock().await;
        st.config_sync_lock.clone()
    };
    let _sync_guard = sync_lock.lock().await;

    // ---- validate and capture the local side of the last merge ----
    let (current, old_key, base, local_before, local, current_config) = {
        let mut st = state.lock().await;
        let current = load_account_config(&st)?
            .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: the account vault is not configured"))?;
        if current.connection.account_id != account_id {
            bail!("CONFIG_SYNC_CONFLICT: another account vault is configured");
        }
        if let Some(existing) = load_rotation_record(&st)? {
            if existing.phase == ROTATION_PHASE_STAGED {
                let same = existing.old_vault_id == old_vault_id
                    && existing.staged_generation == Some(new_generation);
                let staged = existing.staged_vault_id.clone().filter(|_| same);
                match staged {
                    Some(staged) if current.connection.vault_id == staged => {
                        // This rotation already staged and switched: a retry
                        // (for example after a wrap upload failed) gets the
                        // same staged vault back, nothing is dropped.
                        return Ok(json!({ "stagedVaultId": staged }));
                    }
                    Some(_) => {
                        // The record names the staged vault but the switch
                        // never happened (a crash in between): no wrap can
                        // exist yet, so it is dropped and the rotation starts
                        // over. The record stays as pending for the old vault,
                        // so a failure before the new record is written keeps
                        // the old vault's upload gate closed.
                        drop_staged_vault(&st, &existing)?;
                        save_rotation_record(
                            &st,
                            &pending_record(old_vault_id, existing.old_generation),
                        )?;
                    }
                    None => {
                        bail!("VAULT_ROTATION_PENDING: a different staged vault exists");
                    }
                }
            }
        }
        if current.connection.vault_id != old_vault_id {
            bail!("CONFIG_SYNC_CONFLICT: rotation does not match the configured account vault");
        }
        if new_generation != current.connection.generation.saturating_add(1) {
            bail!("CONFIG_SYNC_INVALID: newGeneration must be the next generation");
        }
        if current.state.rollback.is_some() {
            bail!("CONFIG_SYNC_CONFLICT: resolve the pending rollback before rotating the vault");
        }
        let current_config = account_config_from_record(current.clone());
        let old_key = local_vault_key(&st, &current_config)?
            .ok_or_else(|| anyhow!("CONFIG_SYNC_LOCKED: backup vault is locked"))?;
        if load_pending(&st, &old_key)?.is_some_and(|pending| !pending.approvals.is_empty()) {
            bail!("CONFIG_SYNC_CONFLICT: resolve the pending changes before rotating the vault");
        }
        let base = baseline::load(&st, &old_key)?;
        let mut local = domains::capture(
            &mut st,
            &old_key,
            &selection(&current_config),
            current_config.include_secrets,
            &current_config.plugin_intents,
            &identity_overrides(&current_config),
        )?;
        let local_before = local.manifest.clone();
        if let Some(base) = &base {
            baseline::merge_input(&mut local.manifest, base, current_config.include_secrets);
        }
        merge::snapshot_with_tombstones(
            base.as_ref().map(|value| &value.shared),
            &mut local,
            &selection(&current_config),
        );
        (current, old_key, base, local_before, local, current_config)
    };

    // ---- pull the old vault's latest revision (no state lock across it) ----
    let (remote_manifest, remote_resources) = {
        let transport = {
            let st = state.lock().await;
            configured_transport(&st, &current_config)?
        };
        let head = read_remote_head(&transport, &current_config, &old_key).await?;
        // §6.9: the same checks an ordinary sync makes before merging, on the
        // head alone — a head that lost the last synced revision, or a head
        // that disappeared over a recorded one, stops the stage before any
        // revision is read: merging against it would read the local state as
        // deletions and publish an incomplete vault.
        {
            let mut check_config = current_config.clone();
            rollback::check_remote_head(
                &state,
                &mut check_config,
                head.as_ref().map(|(head, _)| head),
            )
            .await?;
            if head.is_none() && current_config.last_revision_id.is_some() {
                bail!(
                    "CONFIG_SYNC_REMOTE: configured remote head is missing; refusing to overwrite recovery history"
                );
            }
        }
        match head {
            Some((head, _)) => {
                let (manifest, resources) = read_remote_revision(
                    &transport,
                    &current_config,
                    &old_key,
                    &head.revision_id,
                    &NoSyncProgress,
                )
                .await?;
                (Some(manifest), resources)
            }
            None => (None, BTreeMap::new()),
        }
    };

    // ---- the merged content becomes the staged vault's first head ----
    let merged = merge::three_way(
        base.as_ref().map(|value| &value.shared),
        &local.manifest,
        remote_manifest.as_ref(),
    )?;
    if !merged.conflicts.is_empty() {
        bail!("CONFIG_SYNC_CONFLICT: resolve the sync conflict before rotating the vault");
    }
    let mut resources = local.resources.clone();
    resources.extend(remote_resources);
    let referenced = merged
        .entities
        .iter()
        .flat_map(|entity| entity.resource_ids.iter().cloned())
        .collect::<BTreeSet<_>>();
    resources.retain(|id, _| referenced.contains(id));
    let revision_id = Uuid::new_v4().to_string();
    let candidate = LocalSnapshot {
        manifest: RevisionManifest {
            format: REVISION_FORMAT.into(),
            version: 1,
            revision_id: revision_id.clone(),
            parents: Vec::new(),
            created_at: Utc::now().to_rfc3339(),
            entities: merged.entities.clone(),
            resource_ids: resources.keys().cloned().collect(),
        },
        resources,
    };

    // ---- record then staged key, while the connection is still the old one ----
    let staged_vault_id = Uuid::new_v4().simple().to_string();
    let (staged_key, staged_connection, staged_config) = {
        let st = state.lock().await;
        let record_new = staged_record(&current, &staged_vault_id, new_generation)?;
        let rotation = RotationRecord {
            old_vault_id: old_vault_id.to_string(),
            old_generation: current.connection.generation,
            staged_vault_id: Some(staged_vault_id.clone()),
            staged_generation: Some(new_generation),
            phase: ROTATION_PHASE_STAGED.into(),
            restore: Some(current.clone()),
        };
        // The record is written before the key, so a crash in between leaves
        // no key that no record references.
        save_rotation_record(&st, &rotation)?;
        let mut raw = Zeroizing::new([0u8; VAULT_KEY_BYTES]);
        rng().fill(raw.as_mut_slice());
        let encoded = Zeroizing::new(vault_key_b64(&VaultKey(*raw)));
        st.secrets
            .set(&account_vault_key_ref(&staged_vault_id)?, &encoded)?;
        let key = VaultKey(*raw);
        let connection = record_new.connection.clone();
        let config = account_config_from_record(record_new);
        (key, connection, config)
    };

    // ---- the staged vault's first head: `put_if_none`, then switch ----
    let published = async {
        let transport = {
            let st = state.lock().await;
            RelayTransport::new(
                reqwest::Url::parse(&staged_connection.relay_origin)?,
                staged_connection.vault_id.clone(),
                st.config_sync_credentials.clone(),
                staged_connection.max_object_bytes,
            )?
        };
        upload_snapshot(
            &transport,
            &staged_config,
            &staged_key,
            &candidate,
            &NoSyncProgress,
        )
        .await?;
        let head = next_head(&revision_id, None);
        if !publish_head(&transport, &staged_config, &staged_key, &head, None).await? {
            bail!("CONFIG_SYNC_CONFLICT: the staged vault already holds a head");
        }
        Ok(())
    }
    .await;
    if let Err(error) = published {
        let mut st = state.lock().await;
        settle_failed_stage(
            &st,
            &current,
            &staged_vault_id,
            old_vault_id,
            current.connection.generation,
        )?;
        send_state_notification(tx, &mut st);
        return Err(error);
    }

    // ---- switch, then bring the local state to the same merged content ----
    let applied = async {
        {
            let mut st = state.lock().await;
            let record_new = staged_record(&current, &staged_vault_id, new_generation)?;
            save_account_config(&st, &record_new)?;
            send_state_notification(tx, &mut st);
        }
        let bundle = build_pending(
            &staged_config,
            base.as_ref().map(|value| &value.shared),
            &local_before,
            remote_manifest.as_ref(),
            &merged,
            &revision_id,
            candidate.resources.clone(),
        );
        let mut journal = bundle.clone();
        journal.journal_state = "applying".into();
        let mut next_config = staged_config.clone();
        {
            let st = state.lock().await;
            store_pending(&st, &staged_key, &journal)?;
        }
        apply_bundle(
            &state,
            &mut next_config,
            &staged_key,
            base.as_ref().map(|value| &value.shared),
            &local_before,
            &journal,
        )
        .await
    }
    .await;
    if let Err(error) = applied {
        let mut st = state.lock().await;
        settle_failed_stage(
            &st,
            &current,
            &staged_vault_id,
            old_vault_id,
            current.connection.generation,
        )?;
        send_state_notification(tx, &mut st);
        return Err(error);
    }
    Ok(json!({ "stagedVaultId": staged_vault_id }))
}

/// `reconcileRotation { chainVaultId, chainGeneration }` (§6.8, §6.10
/// step 5): settle the rotation record against the chain's latest
/// `vault.set`.
///
/// The chain naming the staged vault is `committed`: the staged connection
/// stays, the old vault's key and cache go and the record clears. Anything
/// else is `aborted`: the staged copy on this device goes, the configuration
/// the switch replaced comes back, and the staged id is returned so the caller
/// can delete the staged vault on the relay. The record then stays as
/// `pending` for the vault being replaced: the rotation is still owed on this
/// device, and the old vault keeps its upload gate closed until `configure`
/// moves the device to the chain's vault. No record answers `none`.
pub(crate) async fn reconcile_rotation(
    state: Arc<Mutex<AppState>>,
    chain_vault_id: &str,
    chain_generation: u64,
    tx: &mpsc::UnboundedSender<String>,
) -> Result<Value> {
    let sync_lock = {
        let st = state.lock().await;
        st.config_sync_lock.clone()
    };
    let _sync_guard = sync_lock.lock().await;
    let mut st = state.lock().await;
    let Some(record) = load_rotation_record(&st)? else {
        return Ok(json!({ "outcome": "none" }));
    };
    let staged = record.staged_vault_id.clone();
    let committed = record.phase == ROTATION_PHASE_STAGED
        && staged.as_deref() == Some(chain_vault_id)
        && record.staged_generation == Some(chain_generation);
    if committed {
        // The chain adopted the staged vault. A crash before the switch is
        // repaired from the recorded configuration; the old vault's key and
        // cache go here, because a crash before the CAS confirmation never
        // reaches the client's later `clear(superseded)` (§6.10 step 7).
        if let Some(old) = record.restore.as_ref() {
            let active = load_account_config(&st)?;
            if active
                .as_ref()
                .is_some_and(|active| active.connection.vault_id != chain_vault_id)
            {
                let repaired = staged_record(old, chain_vault_id, chain_generation)?;
                save_account_config(&st, &repaired)?;
            }
            if old.connection.vault_id != chain_vault_id {
                st.secrets
                    .delete(&account_vault_key_ref(&old.connection.vault_id)?)?;
                remove_account_cache(&st, &old.connection.vault_id)?;
            }
        }
        clear_rotation_record(&st)?;
        send_state_notification(tx, &mut st);
        return Ok(json!({ "outcome": "committed" }));
    }
    // §6.10 step 5b: the chain does not name the staged vault. The staged copy
    // on this device goes and the configuration the switch replaced comes
    // back; the caller deletes the staged vault on the relay and joins the
    // winner. The record stays as pending for the vault being replaced: the
    // device has not switched yet, so that vault keeps its gate closed until
    // `configure` moves it (settle_rotation_for_configure) or a later
    // rotation settles the record.
    drop_staged_vault(&st, &record)?;
    let active = load_account_config(&st)?;
    let on_staged = staged.as_deref().is_some_and(|staged_id| {
        active
            .as_ref()
            .is_some_and(|active| active.connection.vault_id == staged_id)
    });
    if on_staged {
        if let Some(old) = record.restore.as_ref() {
            let restored = restored_old_config(old, active.as_ref())?;
            save_account_config(&st, &restored)?;
        }
    }
    save_rotation_record(
        &st,
        &pending_record(&record.old_vault_id, record.old_generation),
    )?;
    send_state_notification(tx, &mut st);
    Ok(match staged {
        Some(id) => json!({ "outcome": "aborted", "stagedVaultId": id }),
        None => json!({ "outcome": "aborted" }),
    })
}

/// Settles a rotation record when `configure` moves the active vault (§6.10).
///
/// A record naming the vault being configured stays (a pending record for the
/// vault being replaced keeps its upload gate closed until the rotation is
/// done; a staged record for the vault being configured is the staged state
/// itself). Any other record belongs to a rotation that is over or abandoned:
/// its staged key and cache go, and the record is downgraded to pending when
/// the configured vault is the one the rotation replaces.
pub(crate) fn settle_rotation_for_configure(st: &AppState, vault_id: &str) -> Result<()> {
    let Some(value) = st.db.kv_get(ACCOUNT_NS, ROTATION_KEY)? else {
        return Ok(());
    };
    let Ok(record) = serde_json::from_value::<RotationRecord>(value) else {
        // A record this build cannot read names no vault to keep; it would
        // only wedge the gate forever.
        return clear_rotation_record(st);
    };
    if record.phase == ROTATION_PHASE_PENDING && record.old_vault_id == vault_id {
        return Ok(());
    }
    if record.phase == ROTATION_PHASE_STAGED && record.staged_vault_id.as_deref() == Some(vault_id)
    {
        return Ok(());
    }
    drop_staged_vault(st, &record)?;
    if record.old_vault_id == vault_id {
        save_rotation_record(st, &pending_record(vault_id, record.old_generation))
    } else {
        clear_rotation_record(st)
    }
}

/// §6.10 ("不丢改动"): carries the old account vault's baseline into the vault
/// this device switched to, when that vault has none yet.
///
/// Rotation copies the vault's content, so the acknowledged shared state of
/// the old vault is a legitimate ancestor of the new one. A device that
/// staged its own vault, lost the CAS and now joins the winner's vault has
/// never seen that vault before; without the baseline its local deletions
/// would read as absent entities and remote copies would win. Callers only
/// carry from the vault a rotation record names, so an unrelated vault switch
/// is still a first join.
pub(crate) fn carry_baseline_across_vaults(
    st: &AppState,
    old_vault_id: &str,
    old_key: &VaultKey,
    new_vault_id: &str,
    new_key: &VaultKey,
) -> Result<()> {
    if old_vault_id == new_vault_id {
        return Ok(());
    }
    let new_path = account_local_path(st, new_vault_id, "base.bin")?;
    if load_encrypted_for::<baseline::Baseline>(new_key, new_vault_id, "local-base", &new_path)?
        .is_some()
    {
        return Ok(());
    }
    let old_path = account_local_path(st, old_vault_id, "base.bin")?;
    let Some(previous) =
        load_encrypted_for::<baseline::Baseline>(old_key, old_vault_id, "local-base", &old_path)?
    else {
        return Ok(());
    };
    persist_encrypted_for(new_key, new_vault_id, "local-base", &new_path, &previous)
}
