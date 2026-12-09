//! Shared post-quantum hybrid TLS 1.3 [`rustls::crypto::CryptoProvider`] (`X25519MLKEM768` + `ring`).
//!
//! Built strictly on `ring` plus pure-Rust FIPS 203 ML-KEM-768 (`ml-kem`) so every native cross-build
//! target (macOS, iOS, Android, Linux glibc 2.28 zigbuild, Windows x64/ARM64 MSVC & MinGW) and
//! `wasm32-unknown-unknown` (`client/iroh-wasm`) share one identical, zero-C-toolchain provider.
//!
//! Wire format follows IETF `draft-ietf-tls-ecdhe-mlkem` (`NamedGroup::X25519MLKEM768`, `0x11ec`):
//! - Client key share (1216 bytes): `mlkem768_ek (1184) || x25519_pk (32)`
//! - Server key share (1120 bytes): `mlkem768_ct (1088) || x25519_pk (32)`
//! - Shared secret (64 bytes): `mlkem768_ss (32) || x25519_ss (32)`
//! - Classical `X25519` share is exposed via [`ActiveKeyExchange::hybrid_component`] so handshakes
//!   with classical-only peers fall back to `X25519` without a HelloRetryRequest round trip.

use std::sync::{Arc, OnceLock};

use ml_kem::{
    B32, Ciphertext, Decapsulate, DecapsulationKey, EncapsulationKey, KeyExport, MlKem768, Seed,
    array::Array,
};
use rustls::crypto::{
    ActiveKeyExchange, CompletedKeyExchange, CryptoProvider, SharedSecret, SupportedKxGroup, ring,
};
use rustls::ffdhe_groups::FfdheGroup;
use rustls::{Error, NamedGroup, PeerMisbehaved, ProtocolVersion};
use zeroize::Zeroizing;

const X25519_LEN: usize = 32;
const MLKEM768_EK_LEN: usize = 1184;
const MLKEM768_CT_LEN: usize = 1088;
const MLKEM768_SS_LEN: usize = 32;
const CLIENT_SHARE_LEN: usize = MLKEM768_EK_LEN + X25519_LEN;
const SERVER_SHARE_LEN: usize = MLKEM768_CT_LEN + X25519_LEN;
const HYBRID_SS_LEN: usize = MLKEM768_SS_LEN + X25519_LEN;

const INVALID_KEY_SHARE: Error = Error::PeerMisbehaved(PeerMisbehaved::InvalidKeyShare);

/// IETF `X25519MLKEM768` (`0x11ec`) hybrid post-quantum key exchange for TLS 1.3.
pub static X25519MLKEM768: &dyn SupportedKxGroup = &X25519MlKem768;

/// Process-wide singleton `CryptoProvider` built on `ring` with `X25519MLKEM768` preferred first,
/// followed by classical `X25519`, `SECP256R1`, and `SECP384R1` for backwards compatibility.
pub fn provider() -> Arc<CryptoProvider> {
    static PROVIDER: OnceLock<Arc<CryptoProvider>> = OnceLock::new();
    PROVIDER.get_or_init(|| Arc::new(build_provider())).clone()
}

/// Builds a fresh `CryptoProvider` configured with `X25519MLKEM768` first, then `SECP384R1`,
/// `X25519`, and `SECP256R1` (matching rustls 0.23.48's post-quantum + P-384 preference order).
pub fn build_provider() -> CryptoProvider {
    // Wrap `ring::default_provider()` specifically to prepend pure-Rust `X25519MLKEM768` so all
    // native cross-targets and wasm32 negotiate post-quantum KEX without C/CMake dependencies.
    #[allow(deprecated)]
    let mut base = ring::default_provider();
    base.kx_groups = vec![
        X25519MLKEM768,
        ring::kx_group::SECP384R1,
        ring::kx_group::X25519,
        ring::kx_group::SECP256R1,
    ];
    base
}

/// Installs [`provider()`] as the process-default rustls `CryptoProvider` if none is installed yet.
pub fn install_default() {
    if CryptoProvider::get_default().is_none() {
        let _ = build_provider().install_default();
    }
}

fn fill_random(buf: &mut [u8]) -> Result<(), Error> {
    #[allow(deprecated)]
    let sr = ring::default_provider().secure_random;
    sr.fill(buf)
        .map_err(|_| Error::General("random number generation failed".into()))
}

#[derive(Debug)]
struct X25519MlKem768;

impl SupportedKxGroup for X25519MlKem768 {
    fn start(&self) -> Result<Box<dyn ActiveKeyExchange>, Error> {
        let classical = ring::kx_group::X25519.start()?;

        let mut seed_bytes = Zeroizing::new([0u8; 64]);
        fill_random(&mut *seed_bytes)?;
        let seed: Seed = Array::from(*seed_bytes);
        let decaps_key = Box::new(DecapsulationKey::<MlKem768>::from_seed(seed));
        let ek_bytes = decaps_key.encapsulation_key().to_bytes();

        let mut combined_pub_key = Vec::with_capacity(CLIENT_SHARE_LEN);
        combined_pub_key.extend_from_slice(ek_bytes.as_slice());
        combined_pub_key.extend_from_slice(classical.pub_key());
        debug_assert_eq!(combined_pub_key.len(), CLIENT_SHARE_LEN);

        Ok(Box::new(ActiveX25519MlKem768 {
            classical,
            decaps_key,
            combined_pub_key,
        }))
    }

    fn start_and_complete(&self, client_share: &[u8]) -> Result<CompletedKeyExchange, Error> {
        if client_share.len() != CLIENT_SHARE_LEN {
            return Err(INVALID_KEY_SHARE);
        }
        let (pq_share, cl_share) = client_share.split_at(MLKEM768_EK_LEN);

        // Perform classical X25519 first (rejects low-order points via ring).
        let cl = ring::kx_group::X25519.start_and_complete(cl_share)?;

        // Decode and validate ML-KEM-768 encapsulation key (FIPS 203 §7.2 modulus check).
        let ek_arr = Array::try_from(pq_share).map_err(|_| INVALID_KEY_SHARE)?;
        let ek = EncapsulationKey::<MlKem768>::new(&ek_arr).map_err(|_| INVALID_KEY_SHARE)?;

        let mut m_bytes = Zeroizing::new([0u8; 32]);
        fill_random(&mut *m_bytes)?;
        let m: B32 = Array::from(*m_bytes);
        let (ct, pq_ss) = ek.encapsulate_deterministic(&m);
        let pq_ss = Zeroizing::new(pq_ss);

        let mut combined_pub_key = Vec::with_capacity(SERVER_SHARE_LEN);
        combined_pub_key.extend_from_slice(ct.as_slice());
        combined_pub_key.extend_from_slice(&cl.pub_key);
        debug_assert_eq!(combined_pub_key.len(), SERVER_SHARE_LEN);

        let mut secret = Zeroizing::new([0u8; HYBRID_SS_LEN]);
        secret[..MLKEM768_SS_LEN].copy_from_slice(pq_ss.as_slice());
        secret[MLKEM768_SS_LEN..].copy_from_slice(cl.secret.secret_bytes());

        Ok(CompletedKeyExchange {
            group: NamedGroup::X25519MLKEM768,
            pub_key: combined_pub_key,
            secret: SharedSecret::from(&secret[..]),
        })
    }

    fn ffdhe_group(&self) -> Option<FfdheGroup<'static>> {
        None
    }

    fn name(&self) -> NamedGroup {
        NamedGroup::X25519MLKEM768
    }

    fn fips(&self) -> bool {
        false
    }

    fn usable_for_version(&self, version: ProtocolVersion) -> bool {
        version == ProtocolVersion::TLSv1_3
    }
}

struct ActiveX25519MlKem768 {
    classical: Box<dyn ActiveKeyExchange>,
    decaps_key: Box<DecapsulationKey<MlKem768>>,
    combined_pub_key: Vec<u8>,
}

impl ActiveKeyExchange for ActiveX25519MlKem768 {
    fn complete(self: Box<Self>, peer_pub_key: &[u8]) -> Result<SharedSecret, Error> {
        if peer_pub_key.len() != SERVER_SHARE_LEN {
            return Err(INVALID_KEY_SHARE);
        }
        let (pq_ct_slice, cl_share) = peer_pub_key.split_at(MLKEM768_CT_LEN);

        let cl_ss = self.classical.complete(cl_share)?;
        let ct: Ciphertext<MlKem768> = Array::try_from(pq_ct_slice).map_err(|_| INVALID_KEY_SHARE)?;
        let pq_ss = Zeroizing::new(self.decaps_key.decapsulate(&ct));

        let mut secret = Zeroizing::new([0u8; HYBRID_SS_LEN]);
        secret[..MLKEM768_SS_LEN].copy_from_slice(pq_ss.as_slice());
        secret[MLKEM768_SS_LEN..].copy_from_slice(cl_ss.secret_bytes());
        Ok(SharedSecret::from(&secret[..]))
    }

    /// Expose the classical X25519 share so rustls sends it alongside X25519MLKEM768 in ClientHello,
    /// avoiding a HelloRetryRequest when speaking to classical-only peers.
    fn hybrid_component(&self) -> Option<(NamedGroup, &[u8])> {
        Some((self.classical.group(), self.classical.pub_key()))
    }

    fn complete_hybrid_component(
        self: Box<Self>,
        peer_pub_key: &[u8],
    ) -> Result<SharedSecret, Error> {
        self.classical.complete(peer_pub_key)
    }

    fn pub_key(&self) -> &[u8] {
        &self.combined_pub_key
    }

    fn ffdhe_group(&self) -> Option<FfdheGroup<'static>> {
        None
    }

    fn group(&self) -> NamedGroup {
        NamedGroup::X25519MLKEM768
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName};
    use rustls::{ClientConfig, ClientConnection, RootCertStore, ServerConfig, ServerConnection};

    fn self_signed_cert() -> (CertificateDer<'static>, PrivateKeyDer<'static>) {
        let certified = rcgen::generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
        let cert = CertificateDer::from(certified.cert.der().to_vec());
        let key = PrivateKeyDer::try_from(certified.signing_key.serialize_der()).unwrap();
        (cert, key)
    }

    fn run_tls_handshake(
        client_provider: Arc<CryptoProvider>,
        server_provider: Arc<CryptoProvider>,
    ) -> (NamedGroup, NamedGroup, usize) {
        let (cert, key) = self_signed_cert();
        let mut roots = RootCertStore::empty();
        roots.add(cert.clone()).unwrap();

        let client_cfg = Arc::new(
            ClientConfig::builder_with_provider(client_provider)
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_root_certificates(roots)
                .with_no_client_auth(),
        );
        let server_cfg = Arc::new(
            ServerConfig::builder_with_provider(server_provider)
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_no_client_auth()
                .with_single_cert(vec![cert], key)
                .unwrap(),
        );

        let mut client =
            ClientConnection::new(client_cfg, ServerName::try_from("localhost").unwrap()).unwrap();
        let mut server = ServerConnection::new(server_cfg).unwrap();

        let mut rounds = 0usize;
        let mut buf = Vec::new();
        while client.is_handshaking() || server.is_handshaking() {
            rounds += 1;
            assert!(rounds < 16, "TLS handshake did not complete");

            buf.clear();
            client.write_tls(&mut buf).unwrap();
            if !buf.is_empty() {
                server.read_tls(&mut &buf[..]).unwrap();
                server.process_new_packets().unwrap();
            }

            buf.clear();
            server.write_tls(&mut buf).unwrap();
            if !buf.is_empty() {
                client.read_tls(&mut &buf[..]).unwrap();
                client.process_new_packets().unwrap();
            }
        }

        // Verify encrypted application data round-trip.
        client.writer().write_all(b"ping-pq").unwrap();
        buf.clear();
        client.write_tls(&mut buf).unwrap();
        server.read_tls(&mut &buf[..]).unwrap();
        server.process_new_packets().unwrap();
        let mut got = [0u8; 7];
        server.reader().read_exact(&mut got).unwrap();
        assert_eq!(&got, b"ping-pq");

        let c_group = client.negotiated_key_exchange_group().unwrap().name();
        let s_group = server.negotiated_key_exchange_group().unwrap().name();
        (c_group, s_group, rounds)
    }

    #[test]
    fn provider_orders_x25519mlkem768_then_secp384r1_with_classical_fallbacks() {
        let p = provider();
        let names: Vec<NamedGroup> = p.kx_groups.iter().map(|g| g.name()).collect();
        assert_eq!(
            names,
            vec![
                NamedGroup::X25519MLKEM768,
                NamedGroup::secp384r1,
                NamedGroup::X25519,
                NamedGroup::secp256r1,
            ]
        );
        assert!(X25519MLKEM768.usable_for_version(ProtocolVersion::TLSv1_3));
        assert!(!X25519MLKEM768.usable_for_version(ProtocolVersion::TLSv1_2));
    }

    #[test]
    fn tls13_negotiates_x25519mlkem768_between_pq_peers() {
        let (cg, sg, rounds) = run_tls_handshake(provider(), provider());
        assert_eq!(cg, NamedGroup::X25519MLKEM768);
        assert_eq!(sg, NamedGroup::X25519MLKEM768);
        assert_eq!(rounds, 2, "expected 1-RTT TLS 1.3 handshake without HRR");
    }

    #[test]
    fn tls13_pq_client_falls_back_to_legacy_x25519_server_without_hrr() {
        #[allow(deprecated)]
        let mut legacy = ring::default_provider();
        legacy.kx_groups = vec![ring::kx_group::X25519, ring::kx_group::SECP256R1];
        let (cg, sg, rounds) = run_tls_handshake(provider(), Arc::new(legacy));
        assert_eq!(cg, NamedGroup::X25519);
        assert_eq!(sg, NamedGroup::X25519);
        assert_eq!(rounds, 2, "hybrid_component must avoid HelloRetryRequest");
    }

    #[test]
    fn tls13_pq_client_falls_back_to_p384_server() {
        #[allow(deprecated)]
        let mut p384_only = ring::default_provider();
        p384_only.kx_groups = vec![ring::kx_group::SECP384R1];
        let (cg, sg, _rounds) = run_tls_handshake(provider(), Arc::new(p384_only));
        assert_eq!(cg, NamedGroup::secp384r1);
        assert_eq!(sg, NamedGroup::secp384r1);
    }

    #[test]
    fn tls13_classical_ring_client_falls_back_with_pq_server() {
        #[allow(deprecated)]
        let mut classical = ring::default_provider();
        classical.kx_groups = vec![
            ring::kx_group::SECP384R1,
            ring::kx_group::X25519,
            ring::kx_group::SECP256R1,
        ];
        let (cg, sg, rounds) = run_tls_handshake(Arc::new(classical), provider());
        assert_eq!(cg, NamedGroup::secp384r1);
        assert_eq!(sg, NamedGroup::secp384r1);
        assert_eq!(rounds, 2);
    }

    #[test]
    fn rejects_invalid_shares_and_implicitly_rejects_tampered_ciphertext() {
        // Wrong lengths
        assert!(X25519MLKEM768.start_and_complete(&[0u8; 32]).is_err());
        assert!(X25519MLKEM768.start_and_complete(&[0u8; CLIENT_SHARE_LEN - 1]).is_err());
        assert!(X25519MLKEM768.start_and_complete(&[0u8; CLIENT_SHARE_LEN + 1]).is_err());

        // Non-canonical ML-KEM-768 encapsulation key (coefficients 0xfff >= q=3329) must be rejected.
        let mut bad_ek = vec![0xffu8; CLIENT_SHARE_LEN];
        let valid_cl = ring::kx_group::X25519.start().unwrap();
        bad_ek[MLKEM768_EK_LEN..].copy_from_slice(valid_cl.pub_key());
        assert!(X25519MLKEM768.start_and_complete(&bad_ek).is_err());

        // Low-order all-zero X25519 key must be rejected.
        let active = X25519MLKEM768.start().unwrap();
        let mut bad_x25519 = active.pub_key().to_vec();
        bad_x25519[MLKEM768_EK_LEN..].fill(0);
        assert!(X25519MLKEM768.start_and_complete(&bad_x25519).is_err());

        // Valid exchange + wrong server share length + tampered ciphertext implicit rejection.
        let completed = X25519MLKEM768.start_and_complete(active.pub_key()).unwrap();
        assert_eq!(completed.pub_key.len(), SERVER_SHARE_LEN);
        assert_eq!(completed.secret.secret_bytes().len(), HYBRID_SS_LEN);

        let active2 = X25519MLKEM768.start().unwrap();
        assert!(active2.complete(&completed.pub_key[..SERVER_SHARE_LEN - 1]).is_err());

        let mut tampered = completed.pub_key.clone();
        tampered[0] ^= 0x01;
        let derived = active.complete(&tampered).unwrap();
        assert_ne!(derived.secret_bytes(), completed.secret.secret_bytes());
    }
}
