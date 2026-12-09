# Post-quantum TLS provider (`libs/pq-tls`)

- Single source of truth for the `rustls::crypto::CryptoProvider` used by every Rust crate in this repository (native targets and `wasm32-unknown-unknown`).
- Offers IETF `X25519MLKEM768` (`0x11ec`, TLS 1.3 only, pure-Rust FIPS 203 ML-KEM-768 + `ring` X25519) first, with `X25519`, `SECP256R1`, and `SECP384R1` fallback and `hybrid_component` zero-HRR classical sharing.
- Keep dependencies strictly pure-Rust on top of `rustls`/`ring` (no CMake/NASM/C-compiler build scripts) so every cross-compiled native target and `client/iroh-wasm` (`wasm32`) build cleanly.
- Never add new `rustls::crypto::ring::default_provider()` calls or bare `Endpoint::builder(Minimal)` calls outside this crate (`scripts/check.sh` rejects them unless explicitly annotated `// pq-exempt: <reason>`).
