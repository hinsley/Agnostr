use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use anyhow::{anyhow, bail, Result};
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine;
use bech32::{Bech32, Hrp};
use chacha20::cipher::{KeyIvInit, StreamCipher};
use chacha20::ChaCha20;
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use k256::elliptic_curve::sec1::FromEncodedPoint;
use k256::schnorr::{Signature as SchnorrSignature, SigningKey, VerifyingKey};
use k256::{AffinePoint, EncodedPoint, ProjectivePoint, Scalar};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroize;

type HmacSha256 = Hmac<Sha256>;

pub const DIR_OWNER_TO_HOST: u8 = 0x01;
pub const DIR_HOST_TO_OWNER: u8 = 0x02;

const NIP44_VERSION_V2: u8 = 2;
const NIP44_MIN_PLAINTEXT: usize = 1;
const NIP44_MAX_PLAINTEXT: usize = 65_535;
const NIP44_MIN_B64_LEN: usize = 132;
const NIP44_MAX_B64_LEN: usize = 87_472;
const NIP44_MIN_RAW_LEN: usize = 99;
const NIP44_MAX_RAW_LEN: usize = 65_603;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NostrEvent {
    pub id: String,
    pub pubkey: String,
    pub created_at: i64,
    pub kind: u16,
    pub tags: Vec<Vec<String>>,
    pub content: String,
    pub sig: String,
}

pub fn generate_secret_key_hex() -> String {
    let mut rng = rand::rngs::OsRng;
    let signing = SigningKey::random(&mut rng);
    let mut raw = signing.to_bytes();
    let encoded = hex::encode(raw);
    raw.zeroize();
    encoded
}

pub fn generate_random_hex(byte_len: usize) -> String {
    let mut buf = vec![0u8; byte_len];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    hex::encode(buf)
}

pub fn generate_device_id() -> String {
    generate_random_hex(12)
}

pub fn parse_hex32(input: &str) -> Result<[u8; 32]> {
    let clean = input.trim().to_ascii_lowercase();
    let bytes = hex::decode(&clean).map_err(|_| anyhow!("Invalid 32-byte hex value"))?;
    if bytes.len() != 32 {
        bail!("Expected 32-byte hex string, got {} bytes", bytes.len());
    }
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&bytes);
    Ok(arr)
}

/// Accepts either a 64-hex x-only pubkey or a `npub1...` bech32 string.
pub fn parse_pubkey_hex(input: &str) -> Result<String> {
    let clean = input.trim();
    if clean.to_ascii_lowercase().starts_with("npub1") {
        let (hrp, data) = bech32::decode(clean).map_err(|_| anyhow!("Invalid npub bech32 string"))?;
        if hrp.as_str() != "npub" || data.len() != 32 {
            bail!("Invalid npub payload");
        }
        let hex_pk = hex::encode(data);
        // Validate curve point
        let _ = VerifyingKey::from_bytes(&parse_hex32(&hex_pk)?)
            .map_err(|_| anyhow!("npub is not a valid secp256k1 x-only key"))?;
        return Ok(hex_pk);
    }
    let bytes = parse_hex32(clean)?;
    let _ = VerifyingKey::from_bytes(&bytes)
        .map_err(|_| anyhow!("Hex key is not a valid secp256k1 x-only pubkey"))?;
    Ok(hex::encode(bytes))
}

pub fn encode_npub(pubkey_hex: &str) -> Result<String> {
    let bytes = parse_hex32(pubkey_hex)?;
    let hrp = Hrp::parse("npub").map_err(|_| anyhow!("Invalid HRP"))?;
    bech32::encode::<Bech32>(hrp, &bytes).map_err(|_| anyhow!("Failed to encode npub"))
}

pub fn pubkey_hex_from_secret(secret_hex: &str) -> Result<String> {
    let mut sk_bytes = parse_hex32(secret_hex)?;
    let signing = SigningKey::from_bytes(&sk_bytes)
        .map_err(|_| anyhow!("Invalid secp256k1 secret key"))?;
    sk_bytes.zeroize();
    Ok(hex::encode(signing.verifying_key().to_bytes()))
}

/// Computes canonical NIP-01 event id = sha256(JSON([0, pubkey, created_at, kind, tags, content])).
pub fn compute_event_id(
    pubkey_hex: &str,
    created_at: i64,
    kind: u16,
    tags: &[Vec<String>],
    content: &str,
) -> Result<[u8; 32]> {
    let serialized = serde_json::to_string(&(0u8, pubkey_hex, created_at, kind, tags, content))?;
    let digest = Sha256::digest(serialized.as_bytes());
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    Ok(out)
}

/// Signs a Nostr event using BIP-340 Schnorr over the canonical 32-byte event ID.
pub fn sign_nostr_event(
    secret_hex: &str,
    kind: u16,
    tags: Vec<Vec<String>>,
    content: String,
    created_at: i64,
) -> Result<NostrEvent> {
    let mut sk_bytes = parse_hex32(secret_hex)?;
    let signing = SigningKey::from_bytes(&sk_bytes)
        .map_err(|_| anyhow!("Invalid secp256k1 secret key"))?;
    sk_bytes.zeroize();

    let pubkey = hex::encode(signing.verifying_key().to_bytes());
    let id_bytes = compute_event_id(&pubkey, created_at, kind, &tags, &content)?;
    let mut aux_rand = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut aux_rand);
    let sig = signing
        .sign_raw(&id_bytes, &aux_rand)
        .map_err(|_| anyhow!("BIP-340 Schnorr signing failed"))?;
    aux_rand.zeroize();

    Ok(NostrEvent {
        id: hex::encode(id_bytes),
        pubkey,
        created_at,
        kind,
        tags,
        content,
        sig: hex::encode(sig.to_bytes()),
    })
}

/// Strictly verifies canonical event ID and BIP-340 Schnorr signature.
pub fn verify_nostr_event(event: &NostrEvent) -> bool {
    let pk_lower = event.pubkey.to_ascii_lowercase();
    if pk_lower != event.pubkey {
        return false;
    }
    let Ok(pk_bytes) = parse_hex32(&event.pubkey) else {
        return false;
    };
    let Ok(expected_id) = compute_event_id(
        &event.pubkey,
        event.created_at,
        event.kind,
        &event.tags,
        &event.content,
    ) else {
        return false;
    };
    let Ok(claimed_id) = parse_hex32(&event.id) else {
        return false;
    };
    if !ct_eq(&expected_id, &claimed_id) {
        return false;
    }
    let Ok(sig_bytes) = hex::decode(&event.sig) else {
        return false;
    };
    if sig_bytes.len() != 64 {
        return false;
    }
    let Ok(sig) = SchnorrSignature::try_from(sig_bytes.as_slice()) else {
        return false;
    };
    let Ok(vk) = VerifyingKey::from_bytes(&pk_bytes) else {
        return false;
    };
    vk.verify_raw(&expected_id, &sig).is_ok()
}

/// Exact pairing proof matching TypeScript:
/// `hex(SHA256("agnostr-aggregate-pair-v1:" + pairToken + ":" + hostPubkeyHex.toLowerCase()))`
pub fn compute_pair_proof(pair_token: &str, host_pubkey_hex: &str) -> String {
    let msg = format!(
        "agnostr-aggregate-pair-v1:{}:{}",
        pair_token.trim().to_ascii_lowercase(),
        host_pubkey_hex.trim().to_ascii_lowercase()
    );
    hex::encode(Sha256::digest(msg.as_bytes()))
}

/// Exact NIP-44 v2 32-byte conversation key:
/// `HKDF-Extract(salt = b"nip44-v2", ikm = secp256k1_ecdh_x(sk, pk_even_y))`
pub fn nip44_conversation_key(secret_hex: &str, peer_pubkey_hex: &str) -> Result<[u8; 32]> {
    let mut sk_bytes = parse_hex32(secret_hex)?;
    let pk_bytes = parse_hex32(peer_pubkey_hex)?;

    // Lift x-only pubkey with even y prefix (0x02 || x)
    let mut compressed = [0u8; 33];
    compressed[0] = 0x02;
    compressed[1..].copy_from_slice(&pk_bytes);
    let encoded = EncodedPoint::from_bytes(compressed)
        .map_err(|_| anyhow!("Invalid peer secp256k1 x-only pubkey"))?;
    let affine_opt = AffinePoint::from_encoded_point(&encoded);
    if bool::from(affine_opt.is_none()) {
        sk_bytes.zeroize();
        bail!("Peer pubkey not on secp256k1 curve");
    }
    let peer_point = ProjectivePoint::from(affine_opt.unwrap());

    let scalar = k256::NonZeroScalar::try_from(sk_bytes.as_slice())
        .map_err(|_| anyhow!("Invalid secret scalar"))?;
    sk_bytes.zeroize();
    let scalar_val: Scalar = *scalar.as_ref();

    let shared_point = (peer_point * scalar_val).to_affine();
    let shared_encoded = EncodedPoint::from(shared_point);
    let shared_x = shared_encoded
        .x()
        .ok_or_else(|| anyhow!("ECDH shared point at infinity"))?;

    let (prk, _) = Hkdf::<Sha256>::extract(Some(b"nip44-v2"), shared_x.as_slice());
    let mut key = [0u8; 32];
    key.copy_from_slice(prk.as_slice());
    Ok(key)
}

fn nip44_calc_padded_len(unpadded_len: usize) -> Result<usize> {
    if !(NIP44_MIN_PLAINTEXT..=NIP44_MAX_PLAINTEXT).contains(&unpadded_len) {
        bail!("NIP-44 plaintext length out of range: {}", unpadded_len);
    }
    if unpadded_len <= 32 {
        return Ok(32);
    }
    let next_power = 1usize << ((usize::BITS - (unpadded_len - 1).leading_zeros()) as usize);
    let chunk = if next_power <= 256 { 32 } else { next_power / 8 };
    Ok(chunk * (((unpadded_len - 1) / chunk) + 1))
}

fn nip44_message_keys(conversation_key: &[u8; 32], nonce: &[u8; 32]) -> Result<([u8; 32], [u8; 12], [u8; 32])> {
    let hk = Hkdf::<Sha256>::from_prk(conversation_key)
        .map_err(|_| anyhow!("Invalid NIP-44 conversation key PRK"))?;
    let mut okm = [0u8; 76];
    hk.expand(nonce, &mut okm)
        .map_err(|_| anyhow!("NIP-44 HKDF-Expand failed"))?;
    let mut chacha_key = [0u8; 32];
    let mut chacha_nonce = [0u8; 12];
    let mut hmac_key = [0u8; 32];
    chacha_key.copy_from_slice(&okm[0..32]);
    chacha_nonce.copy_from_slice(&okm[32..44]);
    hmac_key.copy_from_slice(&okm[44..76]);
    okm.zeroize();
    Ok((chacha_key, chacha_nonce, hmac_key))
}

pub fn nip44_encrypt_with_nonce(
    plaintext: &str,
    conversation_key: &[u8; 32],
    nonce: &[u8; 32],
) -> Result<String> {
    let pt_bytes = plaintext.as_bytes();
    let padded_len = nip44_calc_padded_len(pt_bytes.len())?;
    let mut buf = vec![0u8; 2 + padded_len];
    let len_u16 = u16::try_from(pt_bytes.len()).map_err(|_| anyhow!("Plaintext too large"))?;
    buf[0..2].copy_from_slice(&len_u16.to_be_bytes());
    buf[2..2 + pt_bytes.len()].copy_from_slice(pt_bytes);

    let (mut chacha_key, mut chacha_nonce, mut hmac_key) = nip44_message_keys(conversation_key, nonce)?;
    let mut cipher = ChaCha20::new(&chacha_key.into(), &chacha_nonce.into());
    cipher.apply_keystream(&mut buf);

    let mut mac = <HmacSha256 as Mac>::new_from_slice(&hmac_key)
        .map_err(|_| anyhow!("HMAC init failed"))?;
    mac.update(nonce);
    mac.update(&buf);
    let mac_bytes = mac.finalize().into_bytes();

    chacha_key.zeroize();
    chacha_nonce.zeroize();
    hmac_key.zeroize();

    let mut raw = Vec::with_capacity(1 + 32 + buf.len() + 32);
    raw.push(NIP44_VERSION_V2);
    raw.extend_from_slice(nonce);
    raw.extend_from_slice(&buf);
    raw.extend_from_slice(&mac_bytes);
    Ok(BASE64_STD.encode(raw))
}

pub fn nip44_encrypt(plaintext: &str, conversation_key: &[u8; 32]) -> Result<String> {
    let mut nonce = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut nonce);
    nip44_encrypt_with_nonce(plaintext, conversation_key, &nonce)
}

pub fn nip44_decrypt(payload_b64: &str, conversation_key: &[u8; 32]) -> Result<String> {
    if payload_b64.is_empty() || payload_b64.starts_with('#') {
        bail!("Unsupported NIP-44 payload version");
    }
    if !(NIP44_MIN_B64_LEN..=NIP44_MAX_B64_LEN).contains(&payload_b64.len()) {
        bail!("Invalid NIP-44 payload length");
    }
    let raw = BASE64_STD
        .decode(payload_b64)
        .map_err(|_| anyhow!("Invalid NIP-44 base64"))?;
    if !(NIP44_MIN_RAW_LEN..=NIP44_MAX_RAW_LEN).contains(&raw.len()) {
        bail!("Invalid decoded NIP-44 payload length");
    }
    if raw[0] != NIP44_VERSION_V2 {
        bail!("Unsupported NIP-44 version byte: {}", raw[0]);
    }
    let mut nonce = [0u8; 32];
    nonce.copy_from_slice(&raw[1..33]);
    let ciphertext = &raw[33..raw.len() - 32];
    let claimed_mac = &raw[raw.len() - 32..];

    let (mut chacha_key, mut chacha_nonce, mut hmac_key) = nip44_message_keys(conversation_key, &nonce)?;
    let mut mac = <HmacSha256 as Mac>::new_from_slice(&hmac_key)
        .map_err(|_| anyhow!("HMAC init failed"))?;
    mac.update(&nonce);
    mac.update(ciphertext);
    let expected_mac = mac.finalize().into_bytes();

    if !ct_eq(claimed_mac, expected_mac.as_slice()) {
        chacha_key.zeroize();
        chacha_nonce.zeroize();
        hmac_key.zeroize();
        bail!("NIP-44 MAC authentication failed");
    }

    let mut padded = ciphertext.to_vec();
    let mut cipher = ChaCha20::new(&chacha_key.into(), &chacha_nonce.into());
    cipher.apply_keystream(&mut padded);

    chacha_key.zeroize();
    chacha_nonce.zeroize();
    hmac_key.zeroize();

    if padded.len() < 2 {
        bail!("NIP-44 padded payload too short");
    }
    let unpadded_len = u16::from_be_bytes([padded[0], padded[1]]) as usize;
    let expected_padded = nip44_calc_padded_len(unpadded_len)?;
    if padded.len() != 2 + expected_padded {
        bail!("NIP-44 invalid padding length");
    }
    let pt = String::from_utf8(padded[2..2 + unpadded_len].to_vec())
        .map_err(|_| anyhow!("NIP-44 plaintext is not valid UTF-8"))?;
    Ok(pt)
}

/// Application-layer AES-256-GCM session cipher for Aggregate DataChannels.
///
/// Key derivation (exact Rust <-> TypeScript contract):
/// `HKDF-SHA256(ikm = conversation_key, salt = UTF8("agnostr-aggregate-e2ee-v1:" + sessionId), info = UTF8(clientNonce + ":" + hostNonce), len = 32)`
///
/// Packet wire layout:
/// - Byte 0: direction (`0x01` Owner->Host, `0x02` Host->Owner)
/// - Bytes 1..9: 64-bit big-endian monotonic sequence number
/// - Bytes 9..12: `0x00, 0x00, 0x00` (12-byte GCM IV = `[dir, seq_be_8, 0, 0, 0]`)
/// - Bytes 12..: `AES-256-GCM(aesKey, iv, UTF8(json), aad = UTF8(sessionId))`
pub struct SessionCipher {
    cipher: Aes256Gcm,
    session_id: Vec<u8>,
}

impl SessionCipher {
    pub fn derive(
        conversation_key: &[u8; 32],
        session_id: &str,
        client_nonce: &str,
        host_nonce: &str,
    ) -> Result<Self> {
        let salt = format!("agnostr-aggregate-e2ee-v1:{session_id}");
        let info = format!("{client_nonce}:{host_nonce}");
        let hk = Hkdf::<Sha256>::new(Some(salt.as_bytes()), conversation_key);
        let mut aes_key = [0u8; 32];
        hk.expand(info.as_bytes(), &mut aes_key)
            .map_err(|_| anyhow!("Session HKDF-SHA256 derivation failed"))?;
        let cipher = Aes256Gcm::new_from_slice(&aes_key)
            .map_err(|_| anyhow!("AES-256-GCM key init failed"))?;
        aes_key.zeroize();
        Ok(Self {
            cipher,
            session_id: session_id.as_bytes().to_vec(),
        })
    }

    pub fn encrypt_packet(&self, dir: u8, seq: u64, plaintext: &[u8]) -> Result<Vec<u8>> {
        let mut iv = [0u8; 12];
        iv[0] = dir;
        iv[1..9].copy_from_slice(&seq.to_be_bytes());
        iv[9..12].copy_from_slice(&[0u8, 0u8, 0u8]);

        let ciphertext = self
            .cipher
            .encrypt(
                Nonce::from_slice(&iv),
                Payload {
                    msg: plaintext,
                    aad: &self.session_id,
                },
            )
            .map_err(|_| anyhow!("AES-256-GCM encryption failed"))?;

        let mut out = Vec::with_capacity(12 + ciphertext.len());
        out.extend_from_slice(&iv);
        out.extend_from_slice(&ciphertext);
        Ok(out)
    }

    pub fn decrypt_packet(&self, expected_dir: u8, packet: &[u8]) -> Result<(u64, Vec<u8>)> {
        if packet.len() < 12 + 16 {
            bail!("Encrypted DataChannel packet too short");
        }
        let dir = packet[0];
        if dir != expected_dir {
            bail!(
                "Invalid DataChannel packet direction: got 0x{:02x}, expected 0x{:02x}",
                dir,
                expected_dir
            );
        }
        if packet[9] != 0 || packet[10] != 0 || packet[11] != 0 {
            bail!("Invalid DataChannel IV padding bytes");
        }
        let mut seq_bytes = [0u8; 8];
        seq_bytes.copy_from_slice(&packet[1..9]);
        let seq = u64::from_be_bytes(seq_bytes);

        let plaintext = self
            .cipher
            .decrypt(
                Nonce::from_slice(&packet[0..12]),
                Payload {
                    msg: &packet[12..],
                    aad: &self.session_id,
                },
            )
            .map_err(|_| anyhow!("AES-256-GCM authentication failed"))?;

        Ok((seq, plaintext))
    }
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nip44_round_trip_and_tamper_rejection() {
        let sk_a = generate_secret_key_hex();
        let pk_a = pubkey_hex_from_secret(&sk_a).unwrap();
        let sk_b = generate_secret_key_hex();
        let pk_b = pubkey_hex_from_secret(&sk_b).unwrap();

        let ck_ab = nip44_conversation_key(&sk_a, &pk_b).unwrap();
        let ck_ba = nip44_conversation_key(&sk_b, &pk_a).unwrap();
        assert_eq!(ck_ab, ck_ba, "ECDH conversation keys must be symmetric");

        let msg = r#"{"v":1,"type":"presence","name":"Studio Mac"}"#;
        let enc = nip44_encrypt(msg, &ck_ab).unwrap();
        let dec = nip44_decrypt(&enc, &ck_ba).unwrap();
        assert_eq!(dec, msg);

        // Tamper a ciphertext byte and ensure MAC rejects it
        let mut raw = BASE64_STD.decode(&enc).unwrap();
        raw[40] ^= 0x55;
        let tampered = BASE64_STD.encode(raw);
        assert!(nip44_decrypt(&tampered, &ck_ba).is_err());
    }

    #[test]
    fn session_cipher_round_trip_direction_and_aad_enforcement() {
        let sk_a = generate_secret_key_hex();
        let pk_a = pubkey_hex_from_secret(&sk_a).unwrap();
        let sk_b = generate_secret_key_hex();
        let pk_b = pubkey_hex_from_secret(&sk_b).unwrap();

        let ck = nip44_conversation_key(&sk_a, &pk_b).unwrap();
        let ck_peer = nip44_conversation_key(&sk_b, &pk_a).unwrap();
        let c1 = SessionCipher::derive(&ck, "sess-1234", "c-nonce", "h-nonce").unwrap();
        let c2 = SessionCipher::derive(&ck_peer, "sess-1234", "c-nonce", "h-nonce").unwrap();
        let wrong_aad = SessionCipher::derive(&ck_peer, "sess-9999", "c-nonce", "h-nonce").unwrap();

        let payload = br#"{"t":"mm","x":0.42,"y":0.73}"#;
        let pkt = c1.encrypt_packet(DIR_OWNER_TO_HOST, 7, payload).unwrap();
        assert_eq!(pkt[0], DIR_OWNER_TO_HOST);
        assert_eq!(&pkt[1..9], &7u64.to_be_bytes());
        assert_eq!(&pkt[9..12], &[0u8, 0u8, 0u8]);

        let (seq, plain) = c2.decrypt_packet(DIR_OWNER_TO_HOST, &pkt).unwrap();
        assert_eq!(seq, 7);
        assert_eq!(plain, payload);

        // Wrong direction must fail
        assert!(c2.decrypt_packet(DIR_HOST_TO_OWNER, &pkt).is_err());

        // Wrong sessionId / AAD must fail
        assert!(wrong_aad.decrypt_packet(DIR_OWNER_TO_HOST, &pkt).is_err());
    }

    #[test]
    fn pair_proof_vector_is_lowercase_sha256() {
        let token = "0123456789abcdef0123456789abcdef";
        let host_pk = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let proof = compute_pair_proof(token, host_pk);
        let expected = hex::encode(Sha256::digest(
            format!("agnostr-aggregate-pair-v1:{}:{}", token, host_pk.to_ascii_lowercase())
                .as_bytes(),
        ));
        assert_eq!(proof, expected);
        assert_eq!(proof.len(), 64);
    }

    #[test]
    fn schnorr_event_sign_and_verify() {
        let sk = generate_secret_key_hex();
        let ev = sign_nostr_event(
            &sk,
            25058,
            vec![vec!["t".to_string(), "agnostr-aggregate-v1".to_string()]],
            "hello".to_string(),
            1_750_000_000,
        )
        .unwrap();
        assert!(verify_nostr_event(&ev));

        let mut tampered = ev.clone();
        tampered.content = "forged".to_string();
        assert!(!verify_nostr_event(&tampered));
    }

    #[test]
    fn npub_round_trip() {
        let sk = generate_secret_key_hex();
        let pk = pubkey_hex_from_secret(&sk).unwrap();
        let npub = encode_npub(&pk).unwrap();
        assert!(npub.starts_with("npub1"));
        assert_eq!(parse_pubkey_hex(&npub).unwrap(), pk);
    }

    #[test]
    fn nostr_tools_and_webcrypto_byte_for_byte_interop() {
        // Cross-language vectors generated independently by nostr-tools nip44.v2 + WebCrypto HKDF/AES-GCM
        let sk_a = "1111111111111111111111111111111111111111111111111111111111111111";
        let sk_b = "2222222222222222222222222222222222222222222222222222222222222222";
        let pk_a = "4f355bdcb7cc0af728ef3cceb9615d90684bb5b2ca5f859ab0f0b704075871aa";
        let pk_b = "466d7fcae563e5cb09a0d1870bb580344804617879a14949cf22285f1bae3f27";
        assert_eq!(pubkey_hex_from_secret(sk_a).unwrap(), pk_a);
        assert_eq!(pubkey_hex_from_secret(sk_b).unwrap(), pk_b);

        let ck = nip44_conversation_key(sk_a, pk_b).unwrap();
        assert_eq!(
            hex::encode(ck),
            "2cbdf074f601178c24da3f829b504507a1f550f97d472af0f3f2cc59ab7757d1"
        );
        assert_eq!(nip44_conversation_key(sk_b, pk_a).unwrap(), ck);

        let nonce = [0x33u8; 32];
        let pt = r#"{"v":1,"type":"ping-hosts","ts":1750000000000}"#;
        let expected_enc = "AjMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzJA5r/7JPKcWvlHmmWOuHdnt5tdqaBhPq9cnFgKDjitxXG3/aSjHCEWfwNBtAFjdyt7+YALqAPgBwTsouBpJSUO1gIXplCXtAfp8mhDJf5KdCs7jk7otjzERbv7+HSZkmKsU=";
        assert_eq!(nip44_encrypt_with_nonce(pt, &ck, &nonce).unwrap(), expected_enc);
        assert_eq!(nip44_decrypt(expected_enc, &ck).unwrap(), pt);

        // Verify nostr-tools signed BIP-340 Schnorr event
        let ts_ev = NostrEvent {
            kind: 25058,
            created_at: 1_750_000_000,
            tags: vec![
                vec!["p".to_string(), pk_b.to_string()],
                vec!["t".to_string(), "agnostr-aggregate-v1".to_string()],
            ],
            content: expected_enc.to_string(),
            pubkey: pk_a.to_string(),
            id: "74b8918b3b4b59e289b28ceff062edcce9f6b8ad0ac604daff0b41be8a373c50".to_string(),
            sig: "a285cd47e55daebf7c4f4e173483cef7e6adb24bba62d91a3c0d4ad221956b5bb64bab600e1f59358c36ea086b23717fda1029b9e921eec03c827fcb19e5e133".to_string(),
        };
        assert!(verify_nostr_event(&ts_ev));

        // Verify WebCrypto HKDF-SHA256 + AES-256-GCM binary DataChannel packet byte-for-byte
        let cipher = SessionCipher::derive(
            &ck,
            "sess-interop-42",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        )
        .unwrap();
        let expected_pkt_hex = "01000000000000002a000000265655f27a73ae80cfc6a57aa112716bae6de065897ecdd2c6f8f5a2487fe1ad9058a16f2942c571e7677d6ed3a9";
        let expected_pkt = hex::decode(expected_pkt_hex).unwrap();
        let (seq, dec_plain) = cipher.decrypt_packet(DIR_OWNER_TO_HOST, &expected_pkt).unwrap();
        assert_eq!(seq, 42);
        assert_eq!(dec_plain, br#"{"t":"txt","text":"hi mobile"}"#);
        let re_enc = cipher
            .encrypt_packet(DIR_OWNER_TO_HOST, 42, br#"{"t":"txt","text":"hi mobile"}"#)
            .unwrap();
        assert_eq!(hex::encode(re_enc), expected_pkt_hex);

        // Verify SHA-256 pairing proof matches TypeScript
        assert_eq!(
            compute_pair_proof("abababababababababababababababab", pk_b),
            "1336cd201817b0d4a82b2ef3ec9da7bff12acb74493674dd79ace2620e217a12"
        );
    }
}
