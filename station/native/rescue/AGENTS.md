# Working in `station/native/rescue` (for agents)

Minimal, failure-domain-isolated remote-execution rescue daemon (`stillfail-rescue`) for recovering broken stations over iroh mesh (`stillfail/rescue/1`).

## Boundaries

- **Zero shared runtime with station/front**: must never depend on Node, Pion, `libstillfail_shell`, SQLite, or `station/src/` code. Only minimal Rust crates (`iroh`, `tokio`, `serde_json`, `libc`).
- **Zero external ingress**: binds only an outbound iroh endpoint (ephemeral UDP + configured relays). Never open listening TCP/HTTP/SSH ports.
- **Own identity**: stores its own 32-byte Ed25519 seed in `<data>/rescue/secret.key` (`0600`) and public hex in `<data>/rescue/node_id` (`0600`), never reusing `<data>/mesh/secret.key` (which would conflict with `front` on relays).
- **Offline fail-closed peer admission**: verifies incoming iroh `remote_id()` against `<data>/rescue/trust.json` (falling back to `trust.json.bak` only if primary is unreadable/corrupt; fail-closed if neither is valid). Strictly refuses workspaces where `rig: true` and refuses self.
- **Audit every attempt**: both admitted and refused connections and every RPC call append a JSONL record to `<data>/rescue/audit.log` (size-capped with rotation).
- **Bounded resources**: 2-worker tokio runtime, Linux `PR_SET_THP_DISABLE` + periodic `malloc_trim(0)`, max 4 concurrent `exec` processes killed as whole process groups on timeout/cancel.
