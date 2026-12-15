mod crypto;
pub(crate) mod domains;
pub(crate) mod engine;
pub(crate) mod merge;
mod object_store;
mod relay_transport;
mod transport;

pub(crate) use crypto::{
    create_vault, decrypt_object, encrypt_object, object_id, rewrap_vault, unlock_vault,
    validate_vault_id, vault_key_b64, vault_key_from_b64, DeviceWrapHeader, StoredVaultHeader,
    VaultHeader, VaultKey, HEADER_VERSION_DEVICE_WRAP, KEY_SOURCE_DEVICE_WRAP,
};
pub(crate) use object_store::{ConfigTransport, ObjectStore};
pub(crate) use relay_transport::{AccountCredentialSlot, CredentialTarget, RelayTransport};
pub(crate) use transport::{
    remote_error_is_offline, remote_error_requires_auth, S3Config, S3Transport,
};
