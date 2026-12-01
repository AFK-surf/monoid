# host_mesh

Vertical, self-contained Mesh, PeerAuth, Joined-Lock, Streaming Forward/Proxy,
`stationFile`, and `xshare.session` actor package for `pion/station-host`.

## Architecture

- Single serial OS-thread `MeshActor` (`src/actor.pion`) owning `host_runtime::Mailbox[MeshCmd]`
  and all mutable state (`PeerAuthState`, `XShareState`, `FileTransferState`, and active forward
  registrations). Every `MeshCmd` payload is strictly `Send`, so `MeshHandle` can be shared
  across worker threads without mutexes.
- Wire protocol types (`src/protocol.pion`) use `pion/tools/codecgen` to generate
  `src/protocol_codec_gen.pion` (zero hand-rolled JSON assembly).
- `src/enroll.pion` provides `enroll_join(...)` matching `station/src/cli.ts:89` (locked-workspace
  join invariant, 64-hex lock/rig hash validation, expected workspace check, rig owner check,
  and rig-only -> full home promotion).
- `src/forward.pion` implements both `serve_peer_forward` and `proxy_peer_http_conn` strictly on
  `127.0.0.1` over `host_runtime::Stream` + `host_runtime::io_copy_duplex` + `CancelToken`
  (bounded high/low water backpressure, FIN half-close, immediate teardown on cancel, zero 413
  body buffering limit).

## Verification

```sh
PIONC=$(sh pion/station/scripts/ensure-pionc.sh --print-path)
PIONC="$PIONC" "$PIONC" run -p codecgen pion/tools/codecgen -- check \
  --pkg pion/station-host/host_mesh \
  --out pion/station-host/host_mesh/src/protocol_codec_gen.pion
"$PIONC" fmt --check pion/station-host/host_mesh
"$PIONC" check --json pion/station-host/host_mesh
"$PIONC" test --json pion/station-host/host_mesh
"$PIONC" run pion/station-host/host_mesh/integration
```
