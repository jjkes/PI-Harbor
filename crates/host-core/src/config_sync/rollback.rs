//! Rollback and fork handling for the account backend (detailed design §6.9,
//! task HC-07).
//!
//! A remote head that neither equals the last synced revision nor lists it in
//! its retained history means the relay served an older head (or a divergent
//! line the device cannot see). The sync stops before reading or uploading
//! anything, the local state is left untouched, and `resolveRollback` decides
//! between the remote head and the local state. A fork observed through a peer
//! device's head is advisory only and never pauses sync.

use super::*;
use crate::config_sync::crypto::validate_vault_id;

/// §6.9: a remote head that neither equals `last` nor lists it in its history
/// is a suspected rollback. A first join (`last` is `None`) is never one: the
/// device has nothing to compare the head against yet.
pub(super) fn rollback_detected(last: Option<&str>, head: &RemoteHead) -> bool {
    match last {
        Some(last) => head.revision_id != last && !head.history.iter().any(|id| id == last),
        None => false,
    }
}

/// §6.9 check right after the remote head was read and validated.
///
/// For the account backend it records `account.rollback` and returns
/// `CONFIG_SYNC_ROLLBACK_SUSPECTED` when the head lost the last synced
/// revision, and clears `account.fork` once the remote head contains the peer
/// revision. The S3 backend has neither record and is not checked.
pub(super) async fn check_remote_head(
    state: &Arc<Mutex<AppState>>,
    config: &mut StoredConfig,
    head: Option<&RemoteHead>,
) -> Result<()> {
    if config.connection.as_account().is_none() {
        return Ok(());
    }
    let Some(head) = head else {
        return Ok(());
    };
    if rollback_detected(config.last_revision_id.as_deref(), head) {
        let local_revision = config.last_revision_id.clone().unwrap_or_default();
        let st = state.lock().await;
        let mut stored = load_config(&st)?
            .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: sync is not configured"))?;
        stored.account.rollback = Some(AccountRollback {
            local_revision: local_revision.clone(),
            remote_revision: head.revision_id.clone(),
            detected_at: Utc::now().to_rfc3339(),
        });
        save_config(&st, &stored)?;
        return Err(anyhow!(
            "CONFIG_SYNC_ROLLBACK_SUSPECTED: the remote head does not contain the last synced revision"
        ));
    }
    let Some(fork) = config.account.fork.as_ref() else {
        return Ok(());
    };
    if head.revision_id == fork.peer_revision
        || head.history.iter().any(|id| id == &fork.peer_revision)
    {
        config.account.fork = None;
        let st = state.lock().await;
        let mut stored = load_config(&st)?
            .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: sync is not configured"))?;
        stored.account.fork = None;
        save_config(&st, &stored)?;
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RollbackChoice {
    Remote,
    Local,
}

fn parse_rollback_choice(params: &Value) -> Result<RollbackChoice> {
    match params.get("choice").and_then(Value::as_str) {
        Some("remote") => Ok(RollbackChoice::Remote),
        Some("local") => Ok(RollbackChoice::Local),
        _ => bail!("CONFIG_SYNC_INVALID: choice must be remote or local"),
    }
}

/// `resolveRollback { choice }` (§6.8, §6.9).
///
/// `remote`: the remote head becomes the new baseline, the rollback clears and
/// the local changes not yet uploaded are merged on top of the remote head by
/// the normal sync. `local`: a new revision whose parent is the remote head
/// and whose content is the local state is written with `put_if_match`; the
/// rollback clears only after that write succeeded.
pub(crate) async fn resolve_rollback(
    state: Arc<Mutex<AppState>>,
    params: &Value,
    tx: mpsc::UnboundedSender<String>,
) -> Result<Value> {
    let choice = parse_rollback_choice(params)?;
    let sync_lock = {
        let st = state.lock().await;
        st.config_sync_lock.clone()
    };
    let sync_guard = sync_lock.lock().await;
    let (config, key) = {
        let st = state.lock().await;
        let config = load_config(&st)?
            .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: sync is not configured"))?;
        if config.connection.as_account().is_none() {
            bail!("CONFIG_SYNC_UNSUPPORTED: resolving a rollback needs the account backend");
        }
        if config.account.rollback.is_none() {
            bail!("CONFIG_SYNC_INVALID: no rollback is pending");
        }
        let key = local_vault_key(&st, &config)?
            .ok_or_else(|| anyhow!("CONFIG_SYNC_LOCKED: backup vault is locked"))?;
        (config, key)
    };
    let transport = {
        let st = state.lock().await;
        configured_transport(&st, &config)?
    };
    let Some((head, etag)) = read_remote_head(&transport, &config, &key).await? else {
        bail!("CONFIG_SYNC_REMOTE: the remote head is missing");
    };
    match choice {
        RollbackChoice::Remote => {
            let manifest =
                read_remote_manifest(&transport, &config, &key, &head.revision_id).await?;
            {
                let st = state.lock().await;
                // §6.9: the remote head becomes the base every later merge is
                // computed against, so local differences read as local edits
                // placed on top of it.
                baseline::store(&st, &key, &manifest, &manifest)?;
                let mut stored = load_config(&st)?
                    .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: sync is not configured"))?;
                stored.account.rollback = None;
                stored.last_revision_id = Some(head.revision_id.clone());
                save_config(&st, &stored)?;
            }
            // Local changes not yet uploaded go through the normal three-way
            // merge against the new baseline.
            drop(sync_guard);
            run_account_sync(state, tx).await?;
            Ok(json!({}))
        }
        RollbackChoice::Local => {
            {
                let st = state.lock().await;
                if rotation_record_present(&st)? {
                    // §6.10: the local resolve uploads a revision directly; a
                    // rotation holds the upload gate closed.
                    bail!("VAULT_ROTATION_PENDING: a vault rotation is pending");
                }
            }
            let local = {
                let mut st = state.lock().await;
                domains::capture(
                    &mut st,
                    &key,
                    &selection(&config),
                    config.include_secrets,
                    &config.plugin_intents,
                    &identity_overrides(&config),
                )?
            };
            let digest = domains::snapshot_digest(&local);
            let revision_id = Uuid::new_v4().to_string();
            let candidate = LocalSnapshot {
                manifest: RevisionManifest {
                    format: REVISION_FORMAT.into(),
                    version: 1,
                    revision_id: revision_id.clone(),
                    parents: vec![head.revision_id.clone()],
                    created_at: Utc::now().to_rfc3339(),
                    entities: local.manifest.entities.clone(),
                    resource_ids: local.resources.keys().cloned().collect(),
                },
                resources: local.resources.clone(),
            };
            upload_snapshot(&transport, &config, &key, &candidate, &NoSyncProgress).await?;
            let next = next_head(&revision_id, Some(&head));
            if !publish_head(&transport, &config, &key, &next, Some(&etag)).await? {
                bail!("CONFIG_SYNC_CONFLICT: the remote head changed while resolving the rollback");
            }
            let mut st = state.lock().await;
            // The new revision carries the local state, so it is both the
            // acknowledged base and the local projection of it.
            baseline::store(&st, &key, &candidate.manifest, &candidate.manifest)?;
            let mut stored = load_config(&st)?
                .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: sync is not configured"))?;
            stored.account.rollback = None;
            stored.last_revision_id = Some(revision_id);
            stored.last_success_at = Some(Utc::now().to_rfc3339());
            stored.last_local_digest = Some(digest);
            stored.last_error = None;
            stored.last_error_code = None;
            stored.retry_count = 0;
            stored.next_retry_at = None;
            stored.local_change_seen_at = None;
            save_config(&st, &stored)?;
            send_state_notification(&tx, &mut st);
            Ok(json!({}))
        }
    }
}

/// `observePeerHead { peerDeviceId, vaultId, revisionId }` (§6.8, §6.9).
///
/// A peer revision that is neither this device's head nor part of the remote
/// head's history after one fresh read is recorded as `account.fork`. A fork
/// only informs the interface: sync keeps running, and the record clears once
/// the remote head contains the peer revision. Another vault id is ignored
/// because there is nothing on this device to compare it against.
pub(crate) async fn observe_peer_head(
    state: Arc<Mutex<AppState>>,
    params: &Value,
) -> Result<Value> {
    let peer_device_id = required_text(params, "peerDeviceId")?;
    let vault_id = required_text(params, "vaultId")?;
    validate_vault_id(&vault_id)?;
    let peer_revision = required_text(params, "revisionId")?;
    validate_remote_id(&peer_revision, "revision")?;
    let sync_lock = {
        let st = state.lock().await;
        st.config_sync_lock.clone()
    };
    let _sync_guard = sync_lock.lock().await;
    let (config, key) = {
        let st = state.lock().await;
        let Some(config) = load_config(&st)? else {
            return Ok(json!({}));
        };
        if config.connection.as_account().is_none() {
            return Ok(json!({}));
        }
        if config
            .connection
            .as_account()
            .is_none_or(|connection| connection.vault_id != vault_id)
        {
            return Ok(json!({}));
        }
        let key = local_vault_key(&st, &config)?
            .ok_or_else(|| anyhow!("CONFIG_SYNC_LOCKED: backup vault is locked"))?;
        (config, key)
    };
    // This device's own head is never a fork.
    if config.last_revision_id.as_deref() == Some(peer_revision.as_str()) {
        return Ok(json!({}));
    }
    let transport = {
        let st = state.lock().await;
        configured_transport(&st, &config)?
    };
    // The device keeps no separate cache of the remote history, so the "read
    // the remote head again" step is the single read that decides.
    let remote_head = read_remote_head(&transport, &config, &key).await?;
    let contains = remote_head.as_ref().is_some_and(|(head, _)| {
        head.revision_id == peer_revision || head.history.iter().any(|id| id == &peer_revision)
    });
    let st = state.lock().await;
    let mut stored =
        load_config(&st)?.ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: sync is not configured"))?;
    if contains {
        if stored
            .account
            .fork
            .as_ref()
            .is_some_and(|fork| fork.peer_revision == peer_revision)
        {
            stored.account.fork = None;
            save_config(&st, &stored)?;
        }
    } else {
        stored.account.fork = Some(AccountFork {
            peer_device_id,
            peer_revision,
        });
        save_config(&st, &stored)?;
    }
    Ok(json!({}))
}

fn required_text(params: &Value, name: &str) -> Result<String> {
    params
        .get(name)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 256
                && !value
                    .chars()
                    .any(|character| character.is_control() || character.is_whitespace())
        })
        .map(str::to_string)
        .ok_or_else(|| anyhow!("CONFIG_SYNC_INVALID: {name} is required"))
}
