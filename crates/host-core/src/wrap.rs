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
//! HPKE sealing and opening (RFC 9180 base mode, single-shot) also live here:
//! [`seal_vault_key`] wraps the 32-byte vault key for one recipient,
//! [`open_vault_key`] opens it again, and [`wrap_info`] produces the `info` both
//! ends have to agree on (§6.7, appendix D). The suite is
//! DHKEM(X25519, HKDF-SHA256), HKDF-SHA256 and AES-256-GCM. `hpke` is not a
//! dependency, so the two derivations this suite needs are written out here and
//! pinned by the official RFC 9180 Appendix A vectors.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use anyhow::{anyhow, bail, Result};
use hkdf::Hkdf;
use rand::{rng, RngExt};
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::{Zeroize, Zeroizing};

use crate::config_sync::VaultKey;

/// `DHKEM(X25519, HKDF-SHA256)`, RFC 9180 §7.1.
const KEM_ID_X25519: u16 = 0x0020;
/// `Nsk` for that KEM: the private key is 32 bytes.
const NSK: usize = 32;
/// Every labelled derivation starts with this, RFC 9180 §4.
const VERSION_LABEL: &[u8] = b"HPKE-v1";
/// `Nh` for HKDF-SHA256: the hash length, and the length of every `prk`.
const NH: usize = 32;
/// The KDF of the suite: `HKDF-SHA256`, RFC 9180 §7.2.
const KDF_ID_HKDF_SHA256: u16 = 0x0001;
/// The AEAD of the suite: `AES-256-GCM`, RFC 9180 §7.3.
const AEAD_ID_AES_256_GCM: u16 = 0x0002;
/// `Nk` for AES-256-GCM: the AEAD key is 32 bytes.
const NK: usize = 32;
/// `Nn` for AES-256-GCM: a nonce is 12 bytes; a single-shot seal uses `base_nonce`.
const NN: usize = 12;
/// `Nt` for AES-256-GCM: the tag is 16 bytes and sits at the end of the ciphertext.
const NT: usize = 16;
/// `Nsecret` for DHKEM(X25519, HKDF-SHA256): the KEM shared secret is 32 bytes.
const NSECRET: usize = 32;
/// A vault key is 32 bytes, and it is the only plaintext a wrap carries (§6.7).
pub const VAULT_KEY_BYTES: usize = 32;
/// The largest integer the restricted JCS profile encodes
/// (`Number.MAX_SAFE_INTEGER`, detailed design §3.2).
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
/// The purpose every wrap `info` starts with (appendix D).
const WRAP_INFO_PURPOSE: &str = "pi-relay.wrap.v1";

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

    /// The secret half, for sealing and opening in this module.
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
///
/// For X25519 this is the whole derivation: the clamp happens inside the curve
/// arithmetic, so the bytes here and the bytes on the wire agree unclamped.
pub fn recovery_wrap_key(ikm: &[u8]) -> Result<WrapKeyPair> {
    if ikm.len() != RECOVERY_WRAP_IKM_BYTES {
        bail!("the wrap ikm must be {RECOVERY_WRAP_IKM_BYTES} bytes");
    }
    let suite = kem_suite_id();
    let prk = labeled_extract(&suite, b"", b"dkp_prk", ikm);
    let expanded = labeled_expand(&suite, &prk, b"sk", b"", NSK)?;
    let mut secret = Zeroizing::new([0u8; NSK]);
    secret.copy_from_slice(&expanded);
    Ok(WrapKeyPair::from_secret(StaticSecret::from(*secret)))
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
fn kem_suite_id() -> [u8; 5] {
    let id = KEM_ID_X25519.to_be_bytes();
    [b'K', b'E', b'M', id[0], id[1]]
}

/// `suite_id = "HPKE" || I2OSP(kem_id, 2) || I2OSP(kdf_id, 2) || I2OSP(aead_id, 2)`
/// for the whole suite (RFC 9180 §5.1, §5.2).
fn hpke_suite_id() -> [u8; 10] {
    let kem = KEM_ID_X25519.to_be_bytes();
    let kdf = KDF_ID_HKDF_SHA256.to_be_bytes();
    let aead = AEAD_ID_AES_256_GCM.to_be_bytes();
    [
        b'H', b'P', b'K', b'E', kem[0], kem[1], kdf[0], kdf[1], aead[0], aead[1],
    ]
}

/// `LabeledExtract(suite_id, salt, label, ikm)` (RFC 9180 §4). The output is one
/// SHA-256 block, so it is `Nh` bytes and wiped when the caller drops it.
fn labeled_extract(suite: &[u8], salt: &[u8], label: &[u8], ikm: &[u8]) -> Zeroizing<[u8; NH]> {
    let mut input = Vec::with_capacity(VERSION_LABEL.len() + suite.len() + label.len() + ikm.len());
    input.extend_from_slice(VERSION_LABEL);
    input.extend_from_slice(suite);
    input.extend_from_slice(label);
    input.extend_from_slice(ikm);

    let (prk, _) = Hkdf::<Sha256>::extract(Some(salt), &input);
    let mut out = Zeroizing::new([0u8; NH]);
    out.copy_from_slice(&prk);
    out
}

/// `LabeledExpand(suite_id, prk, label, info, L)` (RFC 9180 §4). The output is
/// key material, so it stays in a `Zeroizing` buffer.
fn labeled_expand(
    suite: &[u8],
    prk: &[u8; NH],
    label: &[u8],
    info: &[u8],
    length: usize,
) -> Result<Zeroizing<Vec<u8>>> {
    let length_ok = u16::try_from(length)
        .map_err(|_| anyhow!("the derived length does not fit I2OSP(L, 2)"))?;
    let mut labelled_info =
        Vec::with_capacity(2 + VERSION_LABEL.len() + suite.len() + label.len() + info.len());
    labelled_info.extend_from_slice(&length_ok.to_be_bytes());
    labelled_info.extend_from_slice(VERSION_LABEL);
    labelled_info.extend_from_slice(suite);
    labelled_info.extend_from_slice(label);
    labelled_info.extend_from_slice(info);

    let hkdf = Hkdf::<Sha256>::from_prk(prk)
        .map_err(|_| anyhow!("the extract output is not a usable prk"))?;
    let mut out = Zeroizing::new(vec![0u8; length]);
    hkdf.expand(&labelled_info, &mut out)
        .map_err(|_| anyhow!("HKDF could not expand to {length} bytes"))?;
    Ok(out)
}

/// `ExtractAndExpand(dh, kem_context)` for `DHKEM(X25519, HKDF-SHA256)`
/// (RFC 9180 §4.1): the shared secret both ends derive from the DH output.
fn extract_and_expand(dh: &[u8; 32], kem_context: &[u8]) -> Result<Zeroizing<[u8; NSECRET]>> {
    let suite = kem_suite_id();
    let eae_prk = labeled_extract(&suite, b"", b"eae_prk", dh);
    let expanded = labeled_expand(&suite, &eae_prk, b"shared_secret", kem_context, NSECRET)?;
    let mut shared_secret = Zeroizing::new([0u8; NSECRET]);
    shared_secret.copy_from_slice(&expanded);
    Ok(shared_secret)
}

/// The AEAD key and single-shot nonce a base-mode context derives (RFC 9180
/// §5.1). `info` enters the key schedule, so a wrap sealed for one `info` opens
/// under no other.
fn key_schedule(
    shared_secret: &[u8; NSECRET],
    info: &[u8],
) -> Result<(Zeroizing<[u8; NK]>, [u8; NN])> {
    let suite = hpke_suite_id();
    let psk_id_hash = labeled_extract(&suite, b"", b"psk_id_hash", b"");
    let info_hash = labeled_extract(&suite, b"", b"info_hash", info);
    // `key_schedule_context = mode || psk_id_hash || info_hash`: base mode is 0
    // and the pre-shared key is empty.
    let mut key_schedule_context = Vec::with_capacity(1 + NH + NH);
    key_schedule_context.push(0);
    key_schedule_context.extend_from_slice(&*psk_id_hash);
    key_schedule_context.extend_from_slice(&*info_hash);

    let secret = labeled_extract(&suite, shared_secret, b"secret", b"");
    let key = labeled_expand(&suite, &secret, b"key", &key_schedule_context, NK)?;
    let base_nonce = labeled_expand(&suite, &secret, b"base_nonce", &key_schedule_context, NN)?;

    let mut key_bytes = Zeroizing::new([0u8; NK]);
    key_bytes.copy_from_slice(&key);
    let mut nonce = [0u8; NN];
    nonce.copy_from_slice(&base_nonce);
    Ok((key_bytes, nonce))
}

/// One AES-256-GCM seal under `key` and the context's single-shot nonce.
fn seal_aead(key: &[u8; NK], nonce: &[u8; NN], aad: &[u8], plaintext: &[u8]) -> Result<Vec<u8>> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|_| anyhow!("CONFIG_SYNC_CRYPTO: the derived AEAD key is invalid"))?;
    let nonce = Nonce::try_from(&nonce[..])
        .map_err(|_| anyhow!("CONFIG_SYNC_CRYPTO: the derived AEAD nonce is invalid"))?;
    cipher
        .encrypt(
            &nonce,
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| anyhow!("CONFIG_SYNC_CRYPTO: sealing the vault key failed"))
}

/// The inverse of [`seal_aead`], into a buffer that is wiped on drop. Any
/// failure reads the same: a wrong key, a wrong `info` and a wrong `aad` must
/// not be distinguishable from each other or from a corrupt ciphertext.
fn open_aead(
    key: &[u8; NK],
    nonce: &[u8; NN],
    aad: &[u8],
    ciphertext: &[u8],
) -> Result<Zeroizing<Vec<u8>>> {
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|_| anyhow!("CONFIG_SYNC_CRYPTO: the derived AEAD key is invalid"))?;
    let nonce = Nonce::try_from(&nonce[..])
        .map_err(|_| anyhow!("CONFIG_SYNC_CRYPTO: the derived AEAD nonce is invalid"))?;
    let plaintext = cipher
        .decrypt(
            &nonce,
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|_| anyhow!("CONFIG_SYNC_CRYPTO: the wrapped vault key could not be opened"))?;
    Ok(Zeroizing::new(plaintext))
}

/// One sealed vault key: the part of a wrap object host-core computes (§6.7,
/// appendix D). Nothing here is secret — the relay stores it — so `Debug` is
/// derived; `account.rs` adds the `recipient` of the request and relay-client
/// signs `{ account, vaultId, generation, recipient, enc, ctHash }`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrappedKey {
    /// `enc`: the ephemeral public key, 32 bytes for X25519.
    pub enc: [u8; 32],
    /// `ct`: the ciphertext followed by its 16-byte GCM tag.
    pub ct: Vec<u8>,
    /// `ctHash = SHA-256(enc || ct)`.
    pub ct_hash: [u8; 32],
}

/// `ctHash = SHA-256(enc || ct)` (appendix D, §6.7), base64url in the wire
/// object. `enc` comes first: the reversed concatenation is a different hash.
pub fn wrap_ct_hash(enc: &[u8; 32], ct: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(enc);
    hasher.update(ct);
    hasher.finalize().into()
}

/// Seal `plaintext` for one recipient under a caller-supplied ephemeral key.
/// Production sealing draws its own ephemeral; the official RFC 9180 vectors
/// fix one through `DeriveKeyPair(ikmE)`, which is the only reason this takes
/// the secret instead of making it.
fn seal_with_ephemeral(
    recipient_wrap_pub: &[u8; 32],
    ephemeral: &StaticSecret,
    info: &[u8],
    aad: &[u8],
    plaintext: &[u8],
) -> Result<WrappedKey> {
    let enc = PublicKey::from(ephemeral).to_bytes();
    let shared = ephemeral.diffie_hellman(&PublicKey::from(*recipient_wrap_pub));
    if !shared.was_contributory() {
        bail!("CONFIG_SYNC_CRYPTO: the recipient wrapping key gives no usable shared secret");
    }
    let mut kem_context = Vec::with_capacity(2 * NSK);
    kem_context.extend_from_slice(&enc);
    kem_context.extend_from_slice(recipient_wrap_pub);
    let shared_secret = extract_and_expand(shared.as_bytes(), &kem_context)?;
    let (key, nonce) = key_schedule(&shared_secret, info)?;
    let ct = seal_aead(&key, &nonce, aad, plaintext)?;
    let ct_hash = wrap_ct_hash(&enc, &ct);
    Ok(WrappedKey { enc, ct, ct_hash })
}

/// Seal a vault key for one recipient: HPKE base mode, single-shot, suite
/// DHKEM(X25519, HKDF-SHA256) / HKDF-SHA256 / AES-256-GCM (§6.7).
///
/// `recipient_wrap_pub` is the recipient's wrapping public key from the chain,
/// `info` is [`wrap_info`], and `aad` is whatever appendix D adds to a wrap —
/// nothing, so callers pass `&[]`. Every call draws a fresh ephemeral key, so
/// the same vault key sealed twice gives two different objects.
pub fn seal_vault_key(
    recipient_wrap_pub: &[u8; 32],
    info: &[u8],
    aad: &[u8],
    vault_key: &VaultKey,
) -> Result<WrappedKey> {
    let mut ephemeral_bytes = Zeroizing::new([0u8; NSK]);
    rng().fill(ephemeral_bytes.as_mut_slice());
    let ephemeral = StaticSecret::from(*ephemeral_bytes);
    seal_with_ephemeral(
        recipient_wrap_pub,
        &ephemeral,
        info,
        aad,
        vault_key.as_bytes(),
    )
}

/// Open a sealed vault key with this machine's wrapping pair (§6.7).
///
/// The pair is both halves at once, so the public key the DH context needs can
/// never be a different key than the one the secret belongs to. `ct_hash` must
/// be `SHA-256(enc || ct)`; only then is the single-shot ciphertext opened
/// under `info` and `aad`, and the plaintext must be exactly one 32-byte vault
/// key. Every failure carries the `CONFIG_SYNC_CRYPTO` prefix, so `mark_error`
/// treats it as a retryable decryption failure rather than a lost login (§6.6).
pub fn open_vault_key(
    wrap_key: &WrapKeyPair,
    enc: &[u8; 32],
    ct: &[u8],
    ct_hash: &[u8; 32],
    info: &[u8],
    aad: &[u8],
) -> Result<VaultKey> {
    if wrap_ct_hash(enc, ct) != *ct_hash {
        bail!("CONFIG_SYNC_CRYPTO: the wrapped vault key does not match its ctHash");
    }
    if ct.len() != VAULT_KEY_BYTES + NT {
        bail!("CONFIG_SYNC_CRYPTO: wrapped vault key is malformed");
    }
    let shared = wrap_key.secret().diffie_hellman(&PublicKey::from(*enc));
    if !shared.was_contributory() {
        bail!("CONFIG_SYNC_CRYPTO: the wrapped vault key carries no usable shared secret");
    }
    let mut kem_context = Vec::with_capacity(2 * NSK);
    kem_context.extend_from_slice(enc);
    kem_context.extend_from_slice(wrap_key.public_key());
    let shared_secret = extract_and_expand(shared.as_bytes(), &kem_context)?;
    let (key, nonce) = key_schedule(&shared_secret, info)?;
    let plaintext = open_aead(&key, &nonce, aad, ct)?;
    let raw: [u8; VAULT_KEY_BYTES] = plaintext
        .as_slice()
        .try_into()
        .map_err(|_| anyhow!("CONFIG_SYNC_CRYPTO: vault key has an invalid length"))?;
    Ok(VaultKey(raw))
}

/// The HPKE `info` of a wrap: the JCS of
/// `{ purpose: "pi-relay.wrap.v1", account, vaultId, generation, recipient }`
/// (appendix D, §6.7).
///
/// The object has one fixed shape, so this writes it out instead of pulling in
/// a JCS library: members in UTF-16 code-unit order of their names (all ASCII,
/// so byte order is the same), strings escaped the way `JSON.stringify` does,
/// and the generation in decimal. relay-client refuses anything but a safe
/// integer, so a generation outside that range is an error here too rather than
/// bytes the other end cannot reproduce.
pub fn wrap_info(
    account: &str,
    vault_id: &str,
    generation: u64,
    recipient: &str,
) -> Result<Vec<u8>> {
    if generation > MAX_SAFE_INTEGER {
        bail!("the wrap generation {generation} is not a safe integer");
    }
    let mut info = Vec::with_capacity(160);
    info.extend_from_slice(br#"{"account":"#);
    push_json_string(&mut info, account);
    info.extend_from_slice(br#","generation":"#);
    info.extend_from_slice(generation.to_string().as_bytes());
    info.extend_from_slice(br#","purpose":"#);
    push_json_string(&mut info, WRAP_INFO_PURPOSE);
    info.extend_from_slice(br#","recipient":"#);
    push_json_string(&mut info, recipient);
    info.extend_from_slice(br#","vaultId":"#);
    push_json_string(&mut info, vault_id);
    info.push(b'}');
    Ok(info)
}

/// One JSON string as ECMAScript `JSON.stringify` writes it (RFC 8785
/// §3.2.2.2): the two mandatory escapes, the short forms for backspace, tab,
/// newline, form feed and carriage return, `\u00xx` for the other control
/// characters, and every other character as its own UTF-8 bytes. A `&str`
/// cannot hold a lone surrogate, so there is nothing else to escape.
fn push_json_string(out: &mut Vec<u8>, value: &str) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.push(b'"');
    for character in value.chars() {
        match character {
            '"' => out.extend_from_slice(br#"\""#),
            '\\' => out.extend_from_slice(br#"\\"#),
            '\u{08}' => out.extend_from_slice(br#"\b"#),
            '\u{09}' => out.extend_from_slice(br#"\t"#),
            '\u{0a}' => out.extend_from_slice(br#"\n"#),
            '\u{0c}' => out.extend_from_slice(br#"\f"#),
            '\u{0d}' => out.extend_from_slice(br#"\r"#),
            control if (control as u32) < 0x20 => {
                let code = control as usize;
                out.extend_from_slice(br#"\u00"#);
                out.push(HEX[(code >> 4) & 0x0f]);
                out.push(HEX[code & 0x0f]);
            }
            other => {
                let mut buffer = [0u8; 4];
                out.extend_from_slice(other.encode_utf8(&mut buffer).as_bytes());
            }
        }
    }
    out.push(b'"');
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

// The RFC 9180 Appendix A vectors, the `info` bytes and the seal/open tests
// live in their own file so this module stays near its §6.2 line budget; the
// layout is the one `config_sync/relay_transport.rs` uses for its tests.
#[cfg(test)]
#[path = "wrap_hpke_tests.rs"]
mod hpke_tests;
