//! The account RPCs host-core keeps private (detailed design §6.7, task HC-06).
//!
//! Two calls live here in P2: the device wrapping key and the recovery wrapping
//! public key. Both answer only public material; the secret halves stay in
//! `SecretStore` and never cross the process boundary. The module also owns the
//! reserved-prefix rule that keeps `secrets.*` callers away from host-core's own
//! entries — `config_sync` stores the machine's vault key under that prefix.

use anyhow::{anyhow, bail, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64URL, Engine as _};
use serde_json::{json, Value};
use zeroize::Zeroizing;

use crate::secrets::SecretStore;
use crate::wrap::{
    create_wrap_key, recovery_wrap_key_from_recovery_key, wrap_key_from_bytes, RECOVERY_KEY_BYTES,
};

/// Secret references host-core owns. A renderer may neither read nor overwrite
/// them (HC-06).
const RESERVED_SECRET_PREFIXES: &[&str] = &["secret:config-sync:"];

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

/// `secret:config-sync:account:{accountId}:{deviceId}:wrap-key` (§6.7).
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

/// `recoveryWrapPub`: the wrapping public key of a recovery key (§3.9, §6.7).
///
/// The caller passes R itself, base64url of the 32 bytes. The derivation runs
/// here and nowhere else, so relay-client keeps only the signing half (§3.9);
/// every intermediate buffer on the way is wiped.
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
    Ok(json!({ "wrapPub": B64URL.encode(pair.public_key()) }))
}

fn required_str<'a>(params: &'a Value, name: &str) -> Result<&'a str> {
    params
        .get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("{name} required"))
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
