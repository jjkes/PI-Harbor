//! Object-store abstraction for the config-sync engine (detailed design §6.3,
//! task HC-01).
//!
//! The engine only needs five conditional read/write operations. S3 is the only
//! backend implemented today; the account relay backend implements the same
//! trait in a later task (HC-02). The S3 implementation delegates to the
//! existing inherent `S3Transport` methods and leaves requests, signing and
//! status mapping untouched, so `transport_tests.rs` and `engine_s3_tests.rs`
//! keep proving the S3 behavior is unchanged (T-HC-01).
//!
//! Errors stay `anyhow::Error` with the same "ERROR_CODE: message" shape; the
//! string prefix is parsed by `config_sync_rpc_err` and `mark_error`, so this
//! abstraction deliberately does not introduce an error enum.

use std::future::Future;

use anyhow::Result;

use super::transport::{ProbeResult, S3Transport};
use super::RelayTransport;

pub(crate) trait ObjectStore: Send + Sync {
    fn get(
        &self,
        relative: &str,
    ) -> impl Future<Output = Result<Option<(Vec<u8>, Option<String>)>>> + Send;

    fn put_if_none(
        &self,
        relative: &str,
        body: Vec<u8>,
    ) -> impl Future<Output = Result<bool>> + Send;

    fn put_if_match(
        &self,
        relative: &str,
        etag: &str,
        body: Vec<u8>,
    ) -> impl Future<Output = Result<bool>> + Send;

    // The S3 engine path drives the conditional put methods only. `delete` and
    // `probe` complete the backend contract for the relay transport and the
    // shared object-store contract tests of HC-02 (T-HC-02).
    #[allow(dead_code)]
    fn delete(&self, relative: &str) -> impl Future<Output = Result<()>> + Send;

    #[allow(dead_code)]
    fn probe(&self) -> impl Future<Output = Result<ProbeResult>> + Send;
}

impl ObjectStore for S3Transport {
    fn get(
        &self,
        relative: &str,
    ) -> impl Future<Output = Result<Option<(Vec<u8>, Option<String>)>>> + Send {
        S3Transport::get(self, relative)
    }

    fn put_if_none(
        &self,
        relative: &str,
        body: Vec<u8>,
    ) -> impl Future<Output = Result<bool>> + Send {
        S3Transport::put_if_none(self, relative, body)
    }

    fn put_if_match(
        &self,
        relative: &str,
        etag: &str,
        body: Vec<u8>,
    ) -> impl Future<Output = Result<bool>> + Send {
        S3Transport::put_if_match(self, relative, etag, body)
    }

    fn delete(&self, relative: &str) -> impl Future<Output = Result<()>> + Send {
        S3Transport::delete(self, relative)
    }

    fn probe(&self) -> impl Future<Output = Result<ProbeResult>> + Send {
        S3Transport::probe(self)
    }
}

/// The object store of the active config-sync backend (§6.3). S3 is the only
/// The object store of the active config-sync backend (§6.3).
pub(crate) enum ConfigTransport {
    S3(S3Transport),
    Relay(RelayTransport),
}

impl ObjectStore for ConfigTransport {
    async fn get(&self, relative: &str) -> Result<Option<(Vec<u8>, Option<String>)>> {
        match self {
            ConfigTransport::S3(transport) => ObjectStore::get(transport, relative).await,
            ConfigTransport::Relay(transport) => ObjectStore::get(transport, relative).await,
        }
    }

    async fn put_if_none(&self, relative: &str, body: Vec<u8>) -> Result<bool> {
        match self {
            ConfigTransport::S3(transport) => {
                ObjectStore::put_if_none(transport, relative, body).await
            }
            ConfigTransport::Relay(transport) => {
                ObjectStore::put_if_none(transport, relative, body).await
            }
        }
    }

    async fn put_if_match(&self, relative: &str, etag: &str, body: Vec<u8>) -> Result<bool> {
        match self {
            ConfigTransport::S3(transport) => {
                ObjectStore::put_if_match(transport, relative, etag, body).await
            }
            ConfigTransport::Relay(transport) => {
                ObjectStore::put_if_match(transport, relative, etag, body).await
            }
        }
    }

    async fn delete(&self, relative: &str) -> Result<()> {
        match self {
            ConfigTransport::S3(transport) => ObjectStore::delete(transport, relative).await,
            ConfigTransport::Relay(transport) => ObjectStore::delete(transport, relative).await,
        }
    }

    async fn probe(&self) -> Result<ProbeResult> {
        match self {
            ConfigTransport::S3(transport) => ObjectStore::probe(transport).await,
            ConfigTransport::Relay(transport) => ObjectStore::probe(transport).await,
        }
    }
}
