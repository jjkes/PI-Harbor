//! Vault wrapping keys (detailed design §3.9, §6.7, task HC-05).
//!
//! Two wrapping pairs exist, and they are derived differently on purpose:
//!
//! - A **device** wrapping key is random. Its public half goes into the device
//!   descriptor on the chain, where the contract forbids changing it later (§6.7),
//!   so the pair is created once and the secret never leaves host-core.
//! - The **recovery** wrapping key is derived from the recovery key. relay-client
//!   computes the input keying material (`deriveRecoveryWrapIkm`) and host-core runs
//!   RFC 9180 §7.1.3 `DeriveKeyPair` for DHKEM(X25519, HKDF-SHA256) over it. The
//!   derivation clamps exactly once, inside X25519, so both ends agree on the
//!   public key without either of them clamping beforehand.
//!
//! HPKE sealing and opening stay in P5 (§6.10); this module only produces the keys
//! that phase will use.

use anyhow::{anyhow, bail, Result};
use hkdf::Hkdf;
use rand::{rng, RngExt};
use sha2::Sha256;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroize;

/// `DHKEM(X25519, HKDF-SHA256)`, RFC 9180 §7.1.
const KEM_ID_X25519: u16 = 0x0020;
/// `Nsk` for that KEM: the private key is 32 bytes.
const NSK: usize = 32;
/// Every labelled derivation starts with this, RFC 9180 §4.
const VERSION_LABEL: &[u8] = b"HPKE-v1";

/// The length relay-client's `deriveRecoveryWrapIkm` produces, and the only ikm
/// length this module accepts.
pub const RECOVERY_WRAP_IKM_BYTES: usize = 32;

/// One X25519 wrapping pair. The secret is deliberately not `Debug`.
pub struct WrapKeyPair {
    secret: StaticSecret,
    public: [u8; 32],
}

impl WrapKeyPair {
    /// The public half, which is what the chain and the relay ever see.
    pub fn public_key(&self) -> &[u8; 32] {
        &self.public
    }

    /// The secret half, for the P5 sealing code that will call `diffie_hellman`.
    pub fn secret(&self) -> &StaticSecret {
        &self.secret
    }

    /// The raw secret bytes, for storing the device wrapping key.
    pub fn secret_bytes(&self) -> [u8; 32] {
        self.secret.to_bytes()
    }
}

impl std::fmt::Debug for WrapKeyPair {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Like `VaultKey`, a stray `{:?}` must not put key material in a log.
        formatter.write_str("WrapKeyPair(..)")
    }
}

impl WrapKeyPair {
    fn from_secret(secret: StaticSecret) -> Self {
        let public = PublicKey::from(&secret).to_bytes();
        Self { secret, public }
    }
}

/// A fresh device wrapping pair (§6.7). Random, because a device key is not
/// derived from anything and never needs to be recreated.
pub fn create_wrap_key() -> WrapKeyPair {
    let mut bytes = [0u8; NSK];
    rng().fill(&mut bytes);
    WrapKeyPair::from_secret(StaticSecret::from(bytes))
}

/// `DeriveKeyPair` for the recovery key's wrapping pair (§3.9, RFC 9180 §7.1.3):
///
/// ```text
/// dkp_prk = LabeledExtract("", "dkp_prk", ikm)
/// sk      = LabeledExpand(dkp_prk, "sk", "", Nsk)
/// ```
pub fn recovery_wrap_key(ikm: &[u8]) -> Result<WrapKeyPair> {
    if ikm.len() != RECOVERY_WRAP_IKM_BYTES {
        bail!("the wrap ikm must be {RECOVERY_WRAP_IKM_BYTES} bytes");
    }
    let prk = labeled_extract(b"", b"dkp_prk", ikm);
    let expanded = labeled_expand(&prk, b"sk", b"", NSK)?;
    let mut secret = [0u8; NSK];
    secret.copy_from_slice(&expanded);
    Ok(WrapKeyPair::from_secret(StaticSecret::from(secret)))
}

/// The recovery wrapping public key only, which is all the recovery descriptor
/// carries.
pub fn recovery_wrap_pub(ikm: &[u8]) -> Result<[u8; 32]> {
    Ok(*recovery_wrap_key(ikm)?.public_key())
}

/// R itself is 32 bytes (detailed design §3.9).
pub const RECOVERY_KEY_BYTES: usize = 32;
/// The HKDF salt both derivations from a recovery key share.
const RECOVERY_HKDF_SALT: &[u8] = b"pi-relay.recovery.v1";
/// The `info` that separates the wrapping input from the signing seed.
const RECOVERY_WRAP_INFO: &[u8] = b"wrap";

/// The wrapping ikm for a recovery key: `HKDF-Expand(HKDF-Extract(R), "wrap", 32)`.
pub fn recovery_wrap_ikm(recovery_key: &[u8; RECOVERY_KEY_BYTES]) -> [u8; RECOVERY_WRAP_IKM_BYTES] {
    let hkdf = Hkdf::<Sha256>::new(Some(RECOVERY_HKDF_SALT), recovery_key);
    let mut ikm = [0u8; RECOVERY_WRAP_IKM_BYTES];
    // 32 bytes never exceeds one HKDF-SHA256 block, so this cannot fail.
    hkdf.expand(RECOVERY_WRAP_INFO, &mut ikm)
        .expect("32 bytes is within one HKDF-SHA256 block");
    ikm
}

/// The recovery key's wrapping pair, straight from R (§3.9). The intermediate ikm
/// is wiped before returning: the caller only keeps the key pair.
pub fn recovery_wrap_key_from_recovery_key(
    recovery_key: &[u8; RECOVERY_KEY_BYTES],
) -> Result<WrapKeyPair> {
    let mut ikm = recovery_wrap_ikm(recovery_key);
    let pair = recovery_wrap_key(&ikm)?;
    ikm.zeroize();
    Ok(pair)
}

/// A wrapping pair from stored secret bytes, refusing anything that is not `Nsk`.
pub fn wrap_key_from_bytes(bytes: &[u8]) -> Result<WrapKeyPair> {
    let secret: [u8; NSK] = bytes
        .try_into()
        .map_err(|_| anyhow!("a wrapping key is {NSK} bytes, not {}", bytes.len()))?;
    Ok(WrapKeyPair::from_secret(StaticSecret::from(secret)))
}

/// `suite_id = "KEM" || I2OSP(kem_id, 2)` for this KEM.
fn suite_id() -> [u8; 5] {
    let id = KEM_ID_X25519.to_be_bytes();
    [b'K', b'E', b'M', id[0], id[1]]
}

/// `LabeledExtract(salt, label, ikm)`.
fn labeled_extract(salt: &[u8], label: &[u8], ikm: &[u8]) -> [u8; NSK] {
    let mut input = Vec::with_capacity(VERSION_LABEL.len() + 5 + label.len() + ikm.len());
    input.extend_from_slice(VERSION_LABEL);
    input.extend_from_slice(&suite_id());
    input.extend_from_slice(label);
    input.extend_from_slice(ikm);

    let (prk, _) = Hkdf::<Sha256>::extract(Some(salt), &input);
    let mut out = [0u8; NSK];
    out.copy_from_slice(&prk);
    out
}

/// `LabeledExpand(prk, label, info, L)`.
fn labeled_expand(prk: &[u8; NSK], label: &[u8], info: &[u8], length: usize) -> Result<Vec<u8>> {
    let length_ok = u16::try_from(length)
        .map_err(|_| anyhow!("the derived length does not fit I2OSP(L, 2)"))?;
    let mut labelled_info =
        Vec::with_capacity(2 + VERSION_LABEL.len() + 5 + label.len() + info.len());
    labelled_info.extend_from_slice(&length_ok.to_be_bytes());
    labelled_info.extend_from_slice(VERSION_LABEL);
    labelled_info.extend_from_slice(&suite_id());
    labelled_info.extend_from_slice(label);
    labelled_info.extend_from_slice(info);

    let hkdf = Hkdf::<Sha256>::from_prk(prk)
        .map_err(|_| anyhow!("the extract output is not a usable prk"))?;
    let mut out = vec![0u8; length];
    hkdf.expand(&labelled_info, &mut out)
        .map_err(|_| anyhow!("HKDF could not expand to {length} bytes"))?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The ikm relay-client computes for the key `00 01 02 ... 1f`; the same value
    /// the TypeScript side pins, so a drift between the two shows up here.
    const IKM: [u8; NSK] = [
        0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e,
        0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d,
        0x1e, 0x1f,
    ];

    #[test]
    fn recovery_derivation_is_deterministic() {
        let first = recovery_wrap_pub(&IKM).expect("derive");
        let second = recovery_wrap_pub(&IKM).expect("derive again");
        assert_eq!(first, second);
        assert_eq!(first.len(), 32);
    }

    #[test]
    fn a_different_ikm_gives_a_different_key() {
        let mut other = IKM;
        other[31] ^= 1;
        assert_ne!(
            recovery_wrap_pub(&IKM).expect("derive"),
            recovery_wrap_pub(&other).expect("derive")
        );
    }

    #[test]
    fn the_ikm_must_be_the_length_relay_client_produces() {
        let short = recovery_wrap_pub(&IKM[..31]).expect_err("short ikm");
        assert!(short.to_string().contains("32 bytes"));
        let long = recovery_wrap_pub(&[0u8; 33]).expect_err("long ikm");
        assert!(long.to_string().contains("32 bytes"));
    }

    #[test]
    fn derived_keys_agree_on_a_shared_secret() {
        // Both ends derive independently and must reach the same DH result: that
        // is what proves the single clamp inside X25519 is the only one.
        let mut other_ikm = IKM;
        other_ikm[0] ^= 0xff;
        let first = recovery_wrap_key(&IKM).expect("derive first");
        let second = recovery_wrap_key(&other_ikm).expect("derive second");

        let first_shared = first
            .secret()
            .diffie_hellman(&PublicKey::from(*second.public_key()));
        let second_shared = second
            .secret()
            .diffie_hellman(&PublicKey::from(*first.public_key()));

        assert_eq!(first_shared.as_bytes(), second_shared.as_bytes());
    }

    #[test]
    fn a_device_wrapping_key_is_random_and_honest_about_it() {
        let first = create_wrap_key();
        let second = create_wrap_key();
        assert_ne!(first.public_key(), second.public_key());
        assert_eq!(format!("{first:?}"), "WrapKeyPair(..)");
    }

    #[test]
    fn the_recovery_public_key_is_the_one_derived_from_its_ikm() {
        // A regression vector. The value was cross-checked against a separate
        // implementation (hand-written HKDF over node's HMAC, public key from
        // node's X25519), so it pins the derivation rather than one run of it.
        // Changing it means the recovery descriptors already on a chain no longer
        // unlock.
        let expected = "b1f1b840de7a3241b02748cf9b05b74dc8c5e8451298738817bd76aa8ebe8c2b";
        assert_eq!(
            hex::encode(recovery_wrap_pub(&IKM).expect("derive")),
            expected
        );
    }
}
