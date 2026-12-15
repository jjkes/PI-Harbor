//! Reserved secret references: every `secrets.*` RPC entry point refuses the
//! `secret:config-sync:` prefix host-core owns, so a caller that reaches
//! host-core RPC can neither read nor overwrite the vault key, the wrapping
//! keys or the S3 credentials (detailed design §6.8, task HC-12 / T-HC-08).

use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::{mpsc, Mutex};

use super::handle_request;
use crate::state::AppState;

const RESERVED_REF: &str = "secret:config-sync:vault-1:vault-key";
const PROVIDER_REF: &str = "secret:provider:openai:api_key";

/// One handshook host state with a vault key already stored under the reserved
/// prefix, plus the notification sink `handle_request` expects.
async fn seeded_state() -> (
    tempfile::TempDir,
    Arc<Mutex<AppState>>,
    mpsc::UnboundedSender<String>,
) {
    let dir = tempfile::tempdir().expect("temp dir");
    let mut app = AppState::open(dir.path()).expect("open state");
    app.handshook = true;
    app.secrets
        .set(RESERVED_REF, "vault-key-material")
        .expect("seed reserved secret");
    let (tx, _rx) = mpsc::unbounded_channel();
    (dir, Arc::new(Mutex::new(app)), tx)
}

#[tokio::test]
async fn every_secret_rpc_refuses_the_reserved_config_sync_prefix() {
    let (_dir, state, tx) = seeded_state().await;

    let calls = [
        (
            "secrets.getForRuntime",
            json!({ "secretRef": RESERVED_REF }),
        ),
        ("secrets.has", json!({ "secretRef": RESERVED_REF })),
        (
            "secrets.set",
            json!({ "secretRef": RESERVED_REF, "value": "overwrite-attempt" }),
        ),
        ("secrets.delete", json!({ "secretRef": RESERVED_REF })),
    ];
    for (method, params) in calls {
        let error = handle_request(state.clone(), method, params, tx.clone())
            .await
            .expect_err("a reserved secret reference must be refused");
        assert_eq!(error.code, 1003, "{method}");
        assert_eq!(
            error
                .data
                .as_ref()
                .and_then(|data| data["errorCode"].as_str()),
            Some("FORBIDDEN"),
            "{method}"
        );
        // The message never echoes the reference, so neither the UI nor a log
        // line names an account's key.
        assert!(
            error.message.contains("reserved"),
            "{method}: {}",
            error.message
        );
        assert!(
            !error.message.contains("secret:config-sync:"),
            "{method}: {}",
            error.message
        );
    }

    // Refused writes and deletes left the stored entry untouched.
    let st = state.lock().await;
    assert_eq!(
        st.secrets
            .get(RESERVED_REF)
            .expect("read reserved secret")
            .as_deref(),
        Some("vault-key-material")
    );
}

#[tokio::test]
async fn non_reserved_secret_rpcs_keep_working() {
    let (_dir, state, tx) = seeded_state().await;

    let stored: Value = handle_request(
        state.clone(),
        "secrets.set",
        json!({ "secretRef": PROVIDER_REF, "value": "sk-fixture" }),
        tx.clone(),
    )
    .await
    .expect("a provider secret can still be stored");
    assert_eq!(stored["ok"], json!(true));

    let has = handle_request(
        state.clone(),
        "secrets.has",
        json!({ "secretRef": PROVIDER_REF }),
        tx.clone(),
    )
    .await
    .expect("has");
    assert_eq!(has["has"], json!(true));

    let read = handle_request(
        state.clone(),
        "secrets.getForRuntime",
        json!({ "secretRef": PROVIDER_REF }),
        tx.clone(),
    )
    .await
    .expect("getForRuntime");
    assert_eq!(read["value"], json!("sk-fixture"));

    let deleted = handle_request(
        state.clone(),
        "secrets.delete",
        json!({ "secretRef": PROVIDER_REF }),
        tx.clone(),
    )
    .await
    .expect("delete");
    assert_eq!(deleted["ok"], json!(true));

    let has_after_delete = handle_request(
        state,
        "secrets.has",
        json!({ "secretRef": PROVIDER_REF }),
        tx,
    )
    .await
    .expect("has after delete");
    assert_eq!(has_after_delete["has"], json!(false));
}
