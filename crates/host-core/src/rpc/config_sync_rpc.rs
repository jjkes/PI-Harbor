use crate::config_sync::engine;
use crate::state::AppState;
use anyhow::Result;
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::{mpsc, Mutex};

pub(crate) async fn handle(
    state: Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
    tx: mpsc::UnboundedSender<String>,
) -> Result<Value> {
    // §6.8: `configSync.account.*` are the private account-backend calls Main
    // drives; host-core keeps them behind the config-sync error mapping.
    if let Some(method) = method.strip_prefix("configSync.account.") {
        return crate::account_rpc::handle(state, method, params, tx).await;
    }
    match method {
        "configSync.getState" => engine::get_state(state).await,
        "configSync.test" => engine::test(state, params).await,
        "configSync.configure" => engine::configure(state, params).await,
        "configSync.syncNow" => engine::sync_now(state, tx).await,
        "configSync.pause" => {
            let paused = params
                .get("paused")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            engine::pause(state, paused).await
        }
        "configSync.unlock" => engine::unlock(state, params).await,
        "configSync.approve" => engine::approve(state, params, tx).await,
        "configSync.reject" => engine::reject(state, params, tx).await,
        "configSync.mapProject" => engine::map_project(state, params).await,
        "configSync.listHistory" => engine::list_history(state).await,
        "configSync.restore" => engine::restore(state, params, tx).await,
        "configSync.changePassword" => engine::change_password(state, params).await,
        "configSync.disconnect" => engine::disconnect(state).await,
        _ => anyhow::bail!("CONFIG_SYNC_INVALID: unknown config sync method"),
    }
}

#[cfg(test)]
mod tests {
    use super::super::{config_sync_rpc_err, handle_request, JsonRpcError};
    use super::*;
    use serde_json::json;

    async fn handshook_state() -> (tempfile::TempDir, Arc<Mutex<AppState>>) {
        let dir = tempfile::tempdir().expect("temp dir");
        let mut app = AppState::open(dir.path()).expect("open state");
        app.handshook = true;
        (dir, Arc::new(Mutex::new(app)))
    }

    fn error_code(error: &JsonRpcError) -> Option<&str> {
        error
            .data
            .as_ref()
            .and_then(|data| data["errorCode"].as_str())
    }

    #[tokio::test]
    async fn account_rpcs_dispatch_under_the_config_sync_prefix_without_leaking_secrets() {
        let (_dir, state) = handshook_state().await;
        let (tx, _rx) = mpsc::unbounded_channel();

        let wrap = handle_request(
            state.clone(),
            "configSync.account.createWrapKey",
            json!({ "accountId": "account-a", "deviceId": "device-1" }),
            tx.clone(),
        )
        .await
        .expect("createWrapKey");
        let wrap_pub = wrap["wrapPub"].as_str().expect("wrapPub").to_string();

        let created = handle_request(
            state.clone(),
            "configSync.account.createVaultKey",
            json!({ "accountId": "account-a" }),
            tx.clone(),
        )
        .await
        .expect("createVaultKey");
        let vault_id = created["vaultId"].as_str().expect("vaultId").to_string();

        let wrapped = handle_request(
            state.clone(),
            "configSync.account.wrapVaultKey",
            json!({
                "accountId": "account-a",
                "vaultId": vault_id,
                "generation": 1,
                "recipients": [{ "recipient": "device-1", "wrapPub": wrap_pub }]
            }),
            tx.clone(),
        )
        .await
        .expect("wrapVaultKey");
        let entry = &wrapped["wraps"][0];

        let unwrapped = handle_request(
            state.clone(),
            "configSync.account.unwrapVaultKey",
            json!({
                "accountId": "account-a",
                "vaultId": vault_id,
                "generation": 1,
                "recipient": "device-1",
                "deviceId": "device-1",
                "enc": entry["enc"],
                "ct": entry["ct"]
            }),
            tx.clone(),
        )
        .await
        .expect("unwrapVaultKey");
        assert_eq!(unwrapped, json!({}));

        // The stored vault key never appears in any answer.
        let stored = {
            let st = state.lock().await;
            st.secrets
                .get(&format!("secret:config-sync:{vault_id}:vault-key"))
                .expect("read secret")
                .expect("vault key stored")
        };
        for answer in [&wrap, &created, &wrapped, &unwrapped] {
            let rendered = answer.to_string();
            assert!(!rendered.contains(&stored), "{rendered}");
        }

        // The first credential push binds the slot to its identity (§6.6).
        let credentials = handle_request(
            state.clone(),
            "configSync.account.setCredentials",
            json!({
                "relayOrigin": "https://relay.example.test",
                "accountId": "account-a",
                "deviceId": "device-1",
                "accessToken": "pra_fixture_token",
                "expiresAt": 9_999_999_999i64
            }),
            tx.clone(),
        )
        .await
        .expect("setCredentials");
        assert_eq!(credentials, json!({ "epoch": 1 }));
        assert!(!credentials.to_string().contains("pra_fixture_token"));

        // `clear` with the superseded scope removes only that vault's key.
        let cleared = handle_request(
            state.clone(),
            "configSync.account.clear",
            json!({ "scope": "superseded", "vaultId": vault_id }),
            tx.clone(),
        )
        .await
        .expect("clear");
        assert_eq!(cleared, json!({}));
        let st = state.lock().await;
        assert!(!st
            .secrets
            .has(&format!("secret:config-sync:{vault_id}:vault-key")));
        assert!(st
            .secrets
            .has("secret:config-sync:account:account-a:device-1:wrap-key"));
    }

    #[tokio::test]
    async fn account_rpc_errors_use_the_config_sync_numeric_codes() {
        let (_dir, state) = handshook_state().await;
        let (tx, _rx) = mpsc::unbounded_channel();

        // The rotation methods (HC-08) are registered and validate their
        // parameters before reading any state: a missing field is invalid (1002),
        // never a fake success.
        for (method, missing) in [
            ("markRotationPending", "vaultId"),
            ("stageRotation", "accountId"),
            ("reconcileRotation", "chainVaultId"),
        ] {
            let error = handle_request(
                state.clone(),
                &format!("configSync.account.{method}"),
                json!({}),
                tx.clone(),
            )
            .await
            .expect_err("a missing parameter must be refused");
            assert_eq!(error.code, 1002, "{method}");
            assert_eq!(error_code(&error), Some("CONFIG_SYNC_INVALID"), "{method}");
            assert!(
                error.message.contains(missing),
                "{method}: {}",
                error.message
            );
        }
        // An unknown account method still fails as invalid.
        let error = handle_request(
            state.clone(),
            "configSync.account.notAMethod",
            json!({}),
            tx.clone(),
        )
        .await
        .expect_err("an unknown account method must be refused");
        assert_eq!(error.code, 1002);
        assert_eq!(error_code(&error), Some("CONFIG_SYNC_INVALID"));
        // The HC-07 methods are registered and validate their parameters
        // before reading any state.
        let error = handle_request(
            state.clone(),
            "configSync.account.resolveRollback",
            json!({ "choice": "elsewhere" }),
            tx.clone(),
        )
        .await
        .expect_err("an invalid choice must be refused");
        assert_eq!(error.code, 1002);
        assert_eq!(error_code(&error), Some("CONFIG_SYNC_INVALID"));
        let error = handle_request(
            state.clone(),
            "configSync.account.observePeerHead",
            json!({}),
            tx.clone(),
        )
        .await
        .expect_err("missing parameters must be refused");
        assert_eq!(error.code, 1002);
        assert_eq!(error_code(&error), Some("CONFIG_SYNC_INVALID"));

        // configure without a local vault key reports the locked state (1001).
        let error = handle_request(
            state.clone(),
            "configSync.account.configure",
            json!({
                "relayOrigin": "https://relay.example.test",
                "accountId": "account-a",
                "deviceId": "device-1",
                "vaultId": "vault-missing-fixture",
                "generation": 1,
                "mode": "create"
            }),
            tx.clone(),
        )
        .await
        .expect_err("no local vault key");
        assert_eq!(error.code, 1001);
        assert_eq!(error_code(&error), Some("CONFIG_SYNC_LOCKED"));

        // A credential push for a mismatched identity is invalid (1002) and
        // never repeats the token.
        {
            let st = state.lock().await;
            let record = crate::config_sync::engine::AccountConfigRecord {
                connection: crate::config_sync::engine::AccountConnection {
                    relay_origin: "https://relay.example.test".into(),
                    account_id: "account-a".into(),
                    device_id: "device-1".into(),
                    vault_id: "vault-account-fixture".into(),
                    generation: 1,
                    header: crate::config_sync::StoredVaultHeader::DeviceWrap(
                        crate::config_sync::engine::device_wrap_header("vault-account-fixture", 1)
                            .expect("header"),
                    ),
                    max_object_bytes: 4096,
                },
                state: crate::config_sync::engine::AccountSyncState::default(),
            };
            crate::config_sync::engine::activate_account_backend(&st, &record)
                .expect("activate account backend");
        }
        let error = handle_request(
            state.clone(),
            "configSync.account.setCredentials",
            json!({
                "relayOrigin": "https://relay.example.test",
                "accountId": "account-b",
                "deviceId": "device-1",
                "accessToken": "pra_never_echoed_token",
                "expiresAt": 1
            }),
            tx.clone(),
        )
        .await
        .expect_err("identity mismatch");
        assert_eq!(error.code, 1002);
        assert_eq!(error_code(&error), Some("CONFIG_SYNC_INVALID"));
        assert!(!error.message.contains("pra_never_echoed_token"));
    }

    #[test]
    fn config_sync_rpc_err_maps_the_section_6_3_codes() {
        for (message, expected_code, expected_error) in [
            (
                "CONFIG_SYNC_AUTH_REQUIRED: no relay credentials match the current configuration",
                1001,
                "CONFIG_SYNC_AUTH_REQUIRED",
            ),
            (
                "CONFIG_SYNC_ROLLBACK_SUSPECTED: the remote head does not contain the local revision",
                1008,
                "CONFIG_SYNC_ROLLBACK_SUSPECTED",
            ),
            (
                "VAULT_ROTATION_PENDING: a different staged vault exists",
                1008,
                "VAULT_ROTATION_PENDING",
            ),
            (
                "VAULT_KEY_UNTRUSTED: the unwrapped vault key does not match the one stored for this vault",
                1003,
                "VAULT_KEY_UNTRUSTED",
            ),
            (
                "CONFIG_SYNC_LOCKED: backup vault is locked",
                1001,
                "CONFIG_SYNC_LOCKED",
            ),
            (
                "CONFIG_SYNC_INVALID: vault id is unsafe",
                1002,
                "CONFIG_SYNC_INVALID",
            ),
            (
                "SOME_FUTURE_CODE: passed through",
                1000,
                "SOME_FUTURE_CODE",
            ),
            ("a message without a code", 1000, "INTERNAL"),
        ] {
            let error = config_sync_rpc_err(message);
            assert_eq!(error.code, expected_code, "{message}");
            assert_eq!(error_code(&error), Some(expected_error), "{message}");
            assert_eq!(error.message, message);
        }
    }
}
