//! T-HC-04: `mark_error` ordering, the account backend's crypto rule, the
//! scheduler skip list and the account scheduling gate (detailed design §6.3,
//! §6.6).
//!
//! The numeric RPC codes for the new error strings live in `rpc/mod.rs`
//! (`config_sync_rpc_err`), owned by the RPC layer; this module tests what
//! config_sync itself decides.

use super::*;
use crate::config_sync::relay_transport::CredentialTarget;

fn stored_config() -> Result<StoredConfig> {
    // A fixed header is enough here: these tests only classify error strings.
    // Building it directly keeps the test free of Argon2 key derivation.
    let header = VaultHeader {
        format: FORMAT.into(),
        version: 2,
        vault_id: "test-vault".into(),
        cipher: "aes-256-gcm".into(),
        kdf: crate::config_sync::crypto::KdfParameters {
            algorithm: "argon2id".into(),
            memory_kib: 65_536,
            iterations: 3,
            parallelism: 1,
            salt: "c2FsdA".into(),
        },
        wrap_nonce: "bm9uY2U".into(),
        wrapped_key: "d3JhcA".into(),
    };
    config_from_input(
        None,
        &json!({
            "endpoint": "https://s3.example.test",
            "region": "us-east-1",
            "bucket": "config-bucket",
            "accessKeyId": "fixture-access",
            "prefix": "config",
            "deviceLabel": "Test",
        }),
        header,
    )
}

#[test]
fn t_hc_04_rejected_relay_token_is_recorded_as_token_rejected() -> Result<()> {
    let mut config = stored_config()?;
    mark_error(
        &mut config,
        &anyhow!("CONFIG_SYNC_AUTH_REQUIRED: the relay rejected the access token"),
    );
    assert_eq!(config.last_error_code.as_deref(), Some("TOKEN_REJECTED"));
    assert_eq!(
        config.last_error.as_deref(),
        Some("CONFIG_SYNC_AUTH_REQUIRED: the relay rejected the access token")
    );

    // S3's own authentication failures keep their old classification.
    for message in [
        "CONFIG_SYNC_AUTH: S3 credentials are not available",
        "CONFIG_SYNC_PERMISSION: S3 read returned HTTP 403",
        "CONFIG_SYNC_CRYPTO: authentication failed",
        "remote call failed: 401 Unauthorized",
        "remote call failed: 403 Forbidden",
        "the server asked for authentication",
    ] {
        let mut config = stored_config()?;
        mark_error(&mut config, &anyhow!("{message}"));
        assert_eq!(
            config.last_error_code.as_deref(),
            Some("AUTH_REQUIRED"),
            "{message}"
        );
    }
    Ok(())
}

#[test]
fn t_hc_04_account_backend_crypto_failure_is_an_ordinary_error() -> Result<()> {
    for message in [
        "CONFIG_SYNC_CRYPTO: authentication failed",
        "CONFIG_SYNC_CRYPTO: encrypted object is truncated",
        "CONFIG_SYNC_CRYPTO: immutable resource id collision",
    ] {
        // The S3 backend has a passphrase to re-enter: unchanged.
        let mut s3 = stored_config()?;
        mark_error(&mut s3, &anyhow!("{message}"));
        assert_eq!(
            s3.last_error_code.as_deref(),
            Some("AUTH_REQUIRED"),
            "{message}"
        );

        // The account backend has no passphrase: an ordinary error that keeps
        // the existing backoff instead of stopping the scheduler.
        let mut account = stored_config()?;
        mark_error_for_backend(&mut account, &anyhow!("{message}"), true);
        assert_eq!(
            account.last_error_code.as_deref(),
            Some("ERROR"),
            "{message}"
        );
    }

    // A rejected relay token is still TOKEN_REJECTED on the account backend.
    let mut account = stored_config()?;
    mark_error_for_backend(
        &mut account,
        &anyhow!("CONFIG_SYNC_AUTH_REQUIRED: the relay rejected the access token"),
        true,
    );
    assert_eq!(account.last_error_code.as_deref(), Some("TOKEN_REJECTED"));

    // A relay 403 (an ordinary error carrying only the relay error code) does
    // not become AUTH_REQUIRED on either backend.
    for account_backend in [false, true] {
        let mut config = stored_config()?;
        mark_error_for_backend(
            &mut config,
            &anyhow!("CONFIG_SYNC_REMOTE: relay refused the write: DEVICE_BLOCKED"),
            account_backend,
        );
        assert_eq!(config.last_error_code.as_deref(), Some("ERROR"));
    }

    // Vault quota failures stay ordinary errors with the existing backoff.
    for message in [
        "VAULT_QUOTA_EXCEEDED: the relay vault quota is exhausted",
        "CONFIG_SYNC_REMOTE: relay refused the read: VAULT_KEY_UNTRUSTED",
    ] {
        let mut config = stored_config()?;
        mark_error_for_backend(&mut config, &anyhow!("{message}"), true);
        assert_eq!(
            config.last_error_code.as_deref(),
            Some("ERROR"),
            "{message}"
        );
    }
    Ok(())
}

#[test]
fn t_hc_04_token_rejected_never_enters_the_scheduler_skip_list() -> Result<()> {
    let mut config = stored_config()?;
    for (code, skipped) in [
        ("LOCKED", true),
        ("AUTH_REQUIRED", true),
        ("UNSUPPORTED_SERVER", true),
        ("TOKEN_REJECTED", false),
        ("OFFLINE", false),
        ("ERROR", false),
        ("CONFLICT", false),
    ] {
        config.last_error_code = Some(code.into());
        assert_eq!(
            super::coordinator::schedule_skipped_by_error(&config),
            skipped,
            "{code}"
        );
    }
    // A fresh configuration has no error and is not skipped.
    assert!(!super::coordinator::schedule_skipped_by_error(
        &stored_config()?
    ));

    // mark_error really produces TOKEN_REJECTED that the skip list ignores.
    let mut config = stored_config()?;
    mark_error(
        &mut config,
        &anyhow!("CONFIG_SYNC_AUTH_REQUIRED: the relay rejected the access token"),
    );
    assert!(!super::coordinator::schedule_skipped_by_error(&config));
    Ok(())
}

#[test]
fn t_hc_04_account_schedule_follows_the_credential_epoch() -> Result<()> {
    use super::coordinator::{account_schedule, AccountSchedule};

    let slot = AccountCredentialSlot::new();
    let target = CredentialTarget {
        relay_origin: "https://relay.example.test".into(),
        account_id: "account-a".into(),
        device_id: "device-a".into(),
    };

    // Empty slot: skip the account backend and report TOKEN_REJECTED.
    assert_eq!(account_schedule(&slot), AccountSchedule::SkipTokenRejected);

    slot.bind(target.clone());
    assert_eq!(slot.set_credentials(&target, "pra_token_one", 10_000)?, 1);
    assert_eq!(account_schedule(&slot), AccountSchedule::Run);

    // A 401 on this epoch: skipped again until Main pushes a new token.
    assert!(slot.record_rejected(1));
    assert_eq!(account_schedule(&slot), AccountSchedule::SkipTokenRejected);

    assert_eq!(slot.set_credentials(&target, "pra_token_two", 10_000)?, 2);
    assert_eq!(account_schedule(&slot), AccountSchedule::Run);

    // Re-pushing the token that was just rejected stays rejected.
    assert!(slot.record_rejected(2));
    assert_eq!(slot.set_credentials(&target, "pra_token_two", 10_000)?, 3);
    assert_eq!(account_schedule(&slot), AccountSchedule::SkipTokenRejected);

    // A different token resumes scheduling.
    assert_eq!(slot.set_credentials(&target, "pra_token_three", 10_000)?, 4);
    assert_eq!(account_schedule(&slot), AccountSchedule::Run);
    Ok(())
}
