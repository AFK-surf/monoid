# Working in `pion/client-core/packages/passwords` (for agents)

`passwords_core`: a third-party password manager's cryptography and protocol as pure steps, 1:1 with
`client/core-ts/src/passwords/` (`bitwarden-crypto.ts`, `bitwarden.ts`, `crypto.ts`, `site-match.ts`, `totp.ts`,
`provider.ts`). No IO, no clock, no state but the Public Suffix List read once; it builds for `wasm32`. The host's fetch
sits between a `*_request` and its `*_answer`.

- Every refusal is the TypeScript core's (its `CoreError` code and words, or its thrown message), so a page shows the
  same either way. `pion/client-core/scripts/gen-passwords-parity.mjs` writes `src/passwords_parity_data_test.pion` from the live
  TypeScript core (it needs `client/core-ts`'s `node_modules`); rerun it after either side changes (`--check` says
  whether it is current). Never edit that file.
- An EncString's MAC is checked in constant time before anything of it is decrypted; its padding after, in constant
  time over the last block, one refusal for every way it is wrong. AES is `crypto-v0.4.1`'s bitsliced one (no table
  indexed by a secret), copied into `aes_cbc.pion` because that package keeps it private; take it from there once a
  `crypto` tag exposes it.
- Every key derived on the way (a PIN's master key, a stretched key, a seal's shared secret and key, Argon2's memory) is
  wiped once done with; what a caller hands in or gets back is the caller's to wipe.
- Argon2id never allocates past `ARGON2_MOST_KIB` (Bitwarden's 1,024 MiB); the KDF's own bounds (`kdf_ok`) are checked
  before any derivation.
- `site_match.pion` runs no expression a server gives (Regular expression URIs are skipped, as the TypeScript core skips
  them) and reads every input in linear time. `psl_data.pion` is `pion/station-main/packages/station_browser/src/psl_data.pion`
  (`tldts@7.5.4`'s list) as it is: refresh both together.
- Letters' case is folded in ASCII alone where the TypeScript core folds every script's (`toLowerCase`): an email with a
  capital past ASCII derives another master key (its sign-in is refused, never let in), a name or folder so written
  matches only as written.
- Verify with `pionc test pion/client-core/packages/passwords` (and `--release`) and
  `pionc build --target wasm32 pion/client-core/packages/passwords`.
