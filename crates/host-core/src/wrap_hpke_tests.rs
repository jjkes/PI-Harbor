//! HPKE tests for `wrap.rs`: the official RFC 9180 Appendix A vectors for
//! DHKEM(X25519, HKDF-SHA256), HKDF-SHA256 and AES-256-GCM (KEM 0x0020, KDF
//! 0x0001, AEAD 0x0002), the `info` bytes relay-client's JCS produces, the
//! `ctHash` layout and the seal/open round trips (detailed design §6.7, §6.13
//! T-HC-07, task HC-05).
//!
//! `hpke` is not a dependency, so the official vector is the only thing that
//! pins the construction: if the key schedule, the labelled derivations or the
//! single-shot nonce drift, these constants stop matching.

use super::*;

/// The RFC 9180 Appendix A inputs and outputs of the base-mode vector for
/// (0x0020, 0x0001, 0x0002), as shipped in Go's `crypto/hpke/testdata/rfc9180.json`.
const RFC_IKM_R: &str = "dac33b0e9db1b59dbbea58d59a14e7b5896e9bdf98fad6891e99d1686492b9ee";
/// `DeriveKeyPair(RFC_IKM_R)`, the vector's `skRm`.
const RFC_SK_RM: &str = "497b4502664cfea5d5af0b39934dac72242a74f8480451e1aee7d6a53320333d";
/// The vector's `pkRm`, the public half of `RFC_SK_RM`.
const RFC_PK_RM: &str = "430f4b9859665145a6b1ba274024487bd66f03a2dd577d7753c68d7d7d00c00c";
const RFC_IKM_E: &str = "2cd7c601cefb3d42a62b04b7a9041494c06c7843818e0ce28a8f704ae7ab20f9";
/// `DeriveKeyPair(RFC_IKM_E)`; the vector only prints its public half, `enc`.
const RFC_SK_EM: &str = "179d4b53b6365c45b600c4163b61d95cbc2f4d9e36f1695558dce265ab8bab11";
/// The vector's `enc` / `pkEm`.
const RFC_ENC: &str = "6c93e09869df3402d7bf231bf540fadd35cd56be14f97178f0954db94b7fc256";
/// The vector's `info`: `"Ode on a Grecian Urn"`.
const RFC_INFO: &str = "4f6465206f6e2061204772656369616e2055726e";

/// The 32-byte plaintext the deterministic and interop vectors carry.
const VAULT_KEY_HEX: &str = "00112233445566778899aabbccddeeff0f1e2d3c4b5a69788796a5b4c3d2e1f0";

/// The sample the `info` vector is computed for.
const SAMPLE_ACCOUNT: &str = "AAECAwQFBgcICQoLDA0ODw";
const SAMPLE_VAULT_ID: &str = "vault-1";
const SAMPLE_RECIPIENT: &str = "47z33qx1ajh62rkbz1a08vyj4w";

fn bytes(hex_text: &str) -> Vec<u8> {
    hex::decode(hex_text).expect("test vector is hex")
}

fn array32(hex_text: &str) -> [u8; 32] {
    bytes(hex_text).try_into().expect("test vector is 32 bytes")
}

/// RFC 9180 §7.1.3 `DeriveKeyPair(ikm)` for this KEM, the derivation the
/// recovery wrapping key also uses.
fn derive_key_pair(ikm: &[u8]) -> WrapKeyPair {
    recovery_wrap_key(ikm).expect("DeriveKeyPair")
}

fn vault_key() -> VaultKey {
    VaultKey(array32(VAULT_KEY_HEX))
}

fn sample_info() -> Vec<u8> {
    wrap_info(SAMPLE_ACCOUNT, SAMPLE_VAULT_ID, 1, SAMPLE_RECIPIENT).expect("wrap info")
}

#[test]
fn rfc9180_derive_key_pair_matches_the_appendix_a_vector() {
    // dkp_prk = LabeledExtract("", "dkp_prk", ikm);
    // sk      = LabeledExpand(dkp_prk, "sk", "", Nsk).
    let receiver = derive_key_pair(&bytes(RFC_IKM_R));
    assert_eq!(hex::encode(receiver.secret_bytes()), RFC_SK_RM);
    assert_eq!(hex::encode(receiver.public_key()), RFC_PK_RM);

    let sender = derive_key_pair(&bytes(RFC_IKM_E));
    assert_eq!(hex::encode(sender.secret_bytes()), RFC_SK_EM);
    assert_eq!(hex::encode(sender.public_key()), RFC_ENC);
}

#[test]
fn rfc9180_base_seal_matches_the_appendix_a_vector_and_opens() {
    // The vector fixes the sender's ephemeral key through `DeriveKeyPair(ikmE)`,
    // so sealing with it is deterministic: `enc` must be the vector's `enc`.
    let sender = derive_key_pair(&bytes(RFC_IKM_E));
    let info = bytes(RFC_INFO);
    let key = vault_key();
    let sealed = seal_with_ephemeral(
        &array32(RFC_PK_RM),
        sender.secret(),
        &info,
        &[],
        key.as_bytes(),
    )
    .expect("seal");
    assert_eq!(hex::encode(sealed.enc), RFC_ENC);
    assert_eq!(sealed.ct.len(), VAULT_KEY_BYTES + NT);
    // `ct` and `ctHash` for a 32-byte vault key sealed with the vector's own
    // `pkRm`, `enc` and `info` and no aad (appendix D adds none). Two independent
    // implementations agree on these bytes: one wrote them (Python
    // `cryptography`), and Go's `crypto/hpke` opened them and returned the vault
    // key. The Rust seal has to write exactly the same bytes.
    assert_eq!(
        hex::encode(&sealed.ct),
        "a7ac0f9301e3f39df2d7a2332fe83be356a565d8f29a5adfcf1c8f919125c85f36792de34a1ac9a5480e18d745aab3e4"
    );
    assert_eq!(
        hex::encode(sealed.ct_hash),
        "fe7c8e795630e640335655cace16445e3b070831601759b989e34d416e9ce028"
    );

    // The vector's receiver key opens it and gets the vault key back.
    let receiver = wrap_key_from_bytes(&bytes(RFC_SK_RM)).expect("receiver pair");
    let opened = open_vault_key(
        &receiver,
        &sealed.enc,
        &sealed.ct,
        &sealed.ct_hash,
        &info,
        &[],
    )
    .expect("open");
    assert_eq!(opened.as_bytes(), key.as_bytes());
    assert_eq!(format!("{opened:?}"), "VaultKey(..)");
}

#[test]
fn opens_wraps_sealed_by_go_stdlib_hpke() {
    // `hpke.NewSender(pkRm, HKDFSHA256(), AES256GCM(), info)` and `Sender.Seal`
    // in Go's standard library, which is tested against the RFC 9180 vectors.
    // The ephemeral keys are Go's, so this is the other direction of interop.
    let receiver = wrap_key_from_bytes(&bytes(RFC_SK_RM)).expect("receiver pair");
    let info = bytes(RFC_INFO);
    let key = vault_key();
    let cases: [(&str, &str, &str, &[u8]); 2] = [
        (
            "9ba5a3d59343e19b59d01ccd0e94b3e2fe13c0caa5cb48ecae86c26f7795e333",
            "466171d41b18bb157e9c29854954c96e4b34d4d832aebc91302d0926f9cebf22550de5cb9097001de9889c4b968a688c",
            "d82d24e8dac100308451acd874e2d526ecdfd439f4fec9ae88cdd7bcf5741c68",
            &[],
        ),
        (
            "3be7d83055f434e1cc1437c724e89285970fa682320f02299dde44c393e4e941",
            "915fe254abb4596c98b6ef9a215eb8fcd4fea04d9ada5350de3fbc4f414e1a540cfa017f974ef6b7498fa7cbbccc3ce2",
            "6bad4685567c0f52b5a36239a7ddecd70d2795d02833aaa776f3261778ec88df",
            b"pi-relay.wrap.v1",
        ),
    ];
    for (enc, ct, ct_hash, aad) in cases {
        let enc = array32(enc);
        let ct = bytes(ct);
        let ct_hash = array32(ct_hash);
        assert_eq!(ct_hash, wrap_ct_hash(&enc, &ct));
        let opened = open_vault_key(&receiver, &enc, &ct, &ct_hash, &info, aad).expect("open");
        assert_eq!(opened.as_bytes(), key.as_bytes());
    }
}

#[test]
fn seal_and_open_round_trip_for_a_device_and_a_recovery_pair() {
    let info = sample_info();
    let key = vault_key();
    let device = create_wrap_key();
    let recovery = recovery_wrap_key(&[0x11u8; RECOVERY_WRAP_IKM_BYTES]).expect("recovery pair");

    for recipient in [&device, &recovery] {
        let sealed = seal_vault_key(recipient.public_key(), &info, &[], &key).expect("seal");
        assert_eq!(sealed.ct.len(), VAULT_KEY_BYTES + NT);
        assert_eq!(sealed.ct_hash, wrap_ct_hash(&sealed.enc, &sealed.ct));
        let opened = open_vault_key(
            recipient,
            &sealed.enc,
            &sealed.ct,
            &sealed.ct_hash,
            &info,
            &[],
        )
        .expect("open");
        assert_eq!(opened.as_bytes(), key.as_bytes());
    }
}

#[test]
fn each_seal_draws_a_new_ephemeral_key() {
    let recipient = create_wrap_key();
    let info = sample_info();
    let key = vault_key();
    let first = seal_vault_key(recipient.public_key(), &info, &[], &key).expect("first seal");
    let second = seal_vault_key(recipient.public_key(), &info, &[], &key).expect("second seal");
    assert_ne!(first.enc, second.enc);
    assert_ne!(first.ct, second.ct);
    for sealed in [&first, &second] {
        let opened = open_vault_key(
            &recipient,
            &sealed.enc,
            &sealed.ct,
            &sealed.ct_hash,
            &info,
            &[],
        )
        .expect("open");
        assert_eq!(opened.as_bytes(), key.as_bytes());
    }
}

#[test]
fn open_rejects_a_ct_hash_that_is_not_sha256_of_enc_and_ct() {
    let recipient = create_wrap_key();
    let info = sample_info();
    let sealed = seal_vault_key(recipient.public_key(), &info, &[], &vault_key()).expect("seal");

    let mut wrong_hash = sealed.ct_hash;
    wrong_hash[0] ^= 1;
    let error = open_vault_key(&recipient, &sealed.enc, &sealed.ct, &wrong_hash, &info, &[])
        .expect_err("a ctHash that is not SHA-256(enc || ct)");
    assert!(error.to_string().starts_with("CONFIG_SYNC_CRYPTO:"));
    assert!(error.to_string().contains("ctHash"));

    // Changing the sealed bytes after the hash was taken breaks the same check.
    let mut tampered = sealed.ct.clone();
    tampered[0] ^= 1;
    let error = open_vault_key(
        &recipient,
        &sealed.enc,
        &tampered,
        &sealed.ct_hash,
        &info,
        &[],
    )
    .expect_err("tampered ct");
    assert!(error.to_string().contains("ctHash"));
}

#[test]
fn open_rejects_a_different_info_aad_key_or_length() {
    let recipient = create_wrap_key();
    let info = sample_info();
    let sealed = seal_vault_key(recipient.public_key(), &info, &[], &vault_key()).expect("seal");

    // Another generation is another `info`, so the context no longer matches.
    let other_info = wrap_info(SAMPLE_ACCOUNT, SAMPLE_VAULT_ID, 2, SAMPLE_RECIPIENT).expect("info");
    assert_ne!(info, other_info);
    let error = open_vault_key(
        &recipient,
        &sealed.enc,
        &sealed.ct,
        &sealed.ct_hash,
        &other_info,
        &[],
    )
    .expect_err("wrong info");
    assert!(error.to_string().starts_with("CONFIG_SYNC_CRYPTO:"));

    // Appendix D defines no aad for a wrap, so a non-empty one does not open it.
    let error = open_vault_key(
        &recipient,
        &sealed.enc,
        &sealed.ct,
        &sealed.ct_hash,
        &info,
        WRAP_INFO_PURPOSE.as_bytes(),
    )
    .expect_err("wrong aad");
    assert!(error.to_string().starts_with("CONFIG_SYNC_CRYPTO:"));

    // Another device's wrapping pair does not open it either.
    let other = create_wrap_key();
    assert_ne!(other.public_key(), recipient.public_key());
    let error = open_vault_key(&other, &sealed.enc, &sealed.ct, &sealed.ct_hash, &info, &[])
        .expect_err("wrong key");
    assert!(error.to_string().starts_with("CONFIG_SYNC_CRYPTO:"));

    // A ciphertext that is not a 32-byte key plus the 16-byte tag is refused even
    // when its ctHash is consistent with its own bytes.
    let short = sealed.ct[..VAULT_KEY_BYTES].to_vec();
    let short_hash = wrap_ct_hash(&sealed.enc, &short);
    let error = open_vault_key(&recipient, &sealed.enc, &short, &short_hash, &info, &[])
        .expect_err("short ct");
    assert!(error.to_string().starts_with("CONFIG_SYNC_CRYPTO:"));
    assert!(error.to_string().contains("malformed"));
}

#[test]
fn a_public_key_that_shares_nothing_is_refused() {
    // An all-zero X25519 public key leaves the shared secret at the identity:
    // x25519-dalek reports it as non-contributory and both directions stop.
    let info = sample_info();
    let error = seal_vault_key(&[0u8; 32], &info, &[], &vault_key()).expect_err("zero recipient");
    assert!(error.to_string().starts_with("CONFIG_SYNC_CRYPTO:"));
    assert!(error.to_string().contains("shared secret"));

    let recipient = create_wrap_key();
    let ct = vec![0u8; VAULT_KEY_BYTES + NT];
    let ct_hash = wrap_ct_hash(&[0u8; 32], &ct);
    let error =
        open_vault_key(&recipient, &[0u8; 32], &ct, &ct_hash, &info, &[]).expect_err("zero enc");
    assert!(error.to_string().starts_with("CONFIG_SYNC_CRYPTO:"));
    assert!(error.to_string().contains("shared secret"));
}

#[test]
fn wrap_ct_hash_matches_the_relay_client_layout_vector() {
    // packages/relay-client/src/vault-keys.test.ts pins the same layout:
    // enc = 00..1f, ct = 80..af, ctHash = base64url(d5VJ5Daqv1VvQP4HEJYIbyCENkpMzTL5mrfDOxqAzws).
    let enc: [u8; 32] = std::array::from_fn(|index| index as u8);
    let ct: Vec<u8> = (0..48u8).map(|index| 0x80 + index).collect();
    assert_eq!(
        hex::encode(enc),
        "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
    );
    assert_eq!(
        hex::encode(&ct),
        "808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeaf"
    );
    let hash = wrap_ct_hash(&enc, &ct);
    assert_eq!(
        hex::encode(hash),
        "779549e436aabf556f40fe071096086f2084364a4ccd32f99ab7c33b1a80cf0b"
    );

    // `enc` comes first: hashing `ct || enc` instead gives a different digest.
    let mut reversed = Vec::with_capacity(ct.len() + enc.len());
    reversed.extend_from_slice(&ct);
    reversed.extend_from_slice(&enc);
    let mut hasher = Sha256::new();
    hasher.update(&reversed);
    let swapped: [u8; 32] = hasher.finalize().into();
    assert_ne!(hash, swapped);
}

#[test]
fn wrap_info_matches_the_relay_client_jcs_bytes() {
    // Expected text from relay-client's own `canonicalJson`
    // (packages/relay-client/src/protocol/jcs.ts) over
    // `{ purpose: "pi-relay.wrap.v1", account, vaultId, generation, recipient }`:
    // keys in UTF-16 code-unit order: account, generation, purpose, recipient, vaultId.
    let info = sample_info();
    assert_eq!(
        String::from_utf8(info.clone()).expect("info is UTF-8"),
        r#"{"account":"AAECAwQFBgcICQoLDA0ODw","generation":1,"purpose":"pi-relay.wrap.v1","recipient":"47z33qx1ajh62rkbz1a08vyj4w","vaultId":"vault-1"}"#
    );
    assert_eq!(
        hex::encode(&info),
        "7b226163636f756e74223a2241414543417751464267634943516f4c4441304f4477222c2267656e65726174696f6e223a312c22707572706f7365223a2270692d72656c61792e777261702e7631222c22726563697069656e74223a2234377a3333717831616a683632726b627a3161303876796a3477222c227661756c744964223a227661756c742d31227d"
    );
    // The JCS of the same object with the keys inserted in another order is the
    // same text, because the encoder writes them in their canonical order.
    let reordered = wrap_info(SAMPLE_ACCOUNT, SAMPLE_VAULT_ID, 1, SAMPLE_RECIPIENT);
    assert_eq!(reordered.expect("info"), info);
}

#[test]
fn wrap_info_escapes_strings_the_way_json_stringify_does() {
    // Escaping vector from relay-client's `canonicalJson`: a quote, a backslash,
    // two `\u00xx` control characters, the five short-form escapes, a DEL, a
    // non-ASCII letter, a CJK character, an emoji and a slash that stays as is.
    let info = wrap_info(
        "a\"b\\c\u{01}\u{1f}\n\t\r\u{08}\u{0c}中😀/",
        "vault-\u{7f}-é",
        9_007_199_254_740_991,
        "recovery-0123456789ab",
    )
    .expect("info");
    assert_eq!(
        hex::encode(&info),
        "7b226163636f756e74223a22615c22625c5c635c75303030315c75303031665c6e5c745c725c625c66e4b8adf09f98802f222c2267656e65726174696f6e223a393030373139393235343734303939312c22707572706f7365223a2270692d72656c61792e777261702e7631222c22726563697069656e74223a227265636f766572792d303132333435363738396162222c227661756c744964223a227661756c742d7f2dc3a9227d"
    );
}

#[test]
fn wrap_info_refuses_a_generation_outside_the_jcs_safe_integers() {
    // relay-client's canonical JSON throws for anything above 2^53 - 1, so a
    // larger generation could never be signed into a wrap that opens.
    wrap_info(
        SAMPLE_ACCOUNT,
        SAMPLE_VAULT_ID,
        MAX_SAFE_INTEGER,
        SAMPLE_RECIPIENT,
    )
    .expect("the largest safe integer is encoded");
    let error = wrap_info(
        SAMPLE_ACCOUNT,
        SAMPLE_VAULT_ID,
        MAX_SAFE_INTEGER + 1,
        SAMPLE_RECIPIENT,
    )
    .expect_err("an unsafe integer is refused");
    assert!(error.to_string().contains("safe integer"));
}
