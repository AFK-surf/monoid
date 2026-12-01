# host_mesh

Vertical, self-contained Mesh, PeerAuth, Joined-Lock, Streaming Forward/Proxy,
`stationFile`, and `xshare.session` actor package for `pion/station-host`.

## Architecture

- Single serial OS-thread `MeshActor` (`src/actor.pion`) owning `host_runtime::Mailbox[MeshCmd]`
  and in-memory authorization/lock/xshare/forward state (zero disk I/O in the actor thread).
  `MeshHandle::stop()` drains and exits the actor cleanly without requiring `CancelToken`.
- Cryptographic lock verification (`src/lock_crypto.pion`, `src/lock_state.pion`) delegates to
  `pion/rules/packages/lock` (`lock_chain` + `fold`) over `crypto` (RFC 8032 Ed25519 / SHA-256 /
  P-256). Unverified `pending_pins` block all non-lock-sync peer capabilities; active pinned
  locks enforce membership in the cryptographically verified `LockState.stations`.
- Wire protocol types (`src/protocol.pion`) use `pion/tools/codecgen` to generate
  `src/protocol_codec_gen.pion` (7 types, `--check` verified, zero hand-rolled JSON).
- `src/enroll.pion` provides atomic `enroll_join(...)` matching `station/src/cli.ts:89-216`
  (clone-and-verify before commit, locked-workspace invariant, `kept another` 409 protection,
  64-hex pin/rig checks, existing rig preservation, and rig-only -> full home promotion).
- `src/forward.pion` implements `serve_peer_forward`, `proxy_peer_http_conn`, and receiver-side
  `admit_inbound_peer_port` over `PeerDialer` (never dialing local `127.0.0.1:<target_port>`),
  `host_runtime::Stream` + `io_copy_duplex` + `CancelToken`, with `Host`/`Origin` authority
  checks and non-blocking cancellable request head reading.
- `src/file_transfer.pion` implements off-actor streaming `FileStore` with authenticated caller
  identity, per-`(workspace, session_id)` root isolation, `O_NOFOLLOW` path walks (zero symlink
  escape), bounded staging quota, and offset `pread`/`pwrite` I/O.

## Verification

```sh
PIONC=$(sh pion/station/scripts/ensure-pionc.sh --print-path)
PIONC="$PIONC" "$PIONC" run -p codecgen pion/tools/codecgen -- check \
  --pkg pion/station-host/host_mesh \
  --out pion/station-host/host_mesh/src/protocol_codec_gen.pion
"$PIONC" fmt --check pion/station-host/host_mesh
"$PIONC" fmt --check pion/station-host/host_mesh/integration
"$PIONC" check --json pion/station-host/host_mesh
"$PIONC" check --json pion/station-host/host_mesh/integration
"$PIONC" test --json pion/station-host/host_mesh
"$PIONC" run pion/station-host/host_mesh/integration
```
