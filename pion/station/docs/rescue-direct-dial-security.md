# `stillfail-rescue` Initiator Direct-Dial Fallback — Security Threat Model & Design

> Status: Wave 1.5 (`W1-C2`) · Baseline: `AFK-surf/monoid` `origin/main` (post-`W1-C1` #9376 `21297dc524`)  
> Scope: `station/native/rescue` (Rust), `station/src/rescue/client.ts` (Node), `pion/station-main/packages/station_main/src/daemon_rescue_dial.pion` (Pion)

## 1. Purpose & Non-Goals

`stillfail-rescue` is a failure-domain-isolated remote-execution rescue daemon (`stillfail/rescue/1`) that runs independently of the main station process and communicates over iroh QUIC. Normally, an initiating station dials the target's `rescueId` through workspace-configured iroh relays (DERP).

When relays are unreachable, partitioned, or severely degraded (for example during a cross-border relay outage or upstream relay failure) while the target `stillfail-rescue` daemon is reachable over direct UDP (e.g., same LAN/VPN or routable WAN UDP), **Initiator Direct-Dial Fallback** lets the initiator fall back to direct QUIC dialing against validated candidate `ip:port` hints without weakening any cryptographic, isolation, or audit guarantee.

### Explicit Non-Goals
- **No new listening ports / zero external ingress**: `stillfail-rescue` continues to bind only its outbound ephemeral UDP iroh endpoint. No TCP, HTTP, SSH, or static bind-address listener is added.
- **No modification to `station/native/mesh/src/lib.rs`**: Uses existing `iroh` `Addr.ips` / `EndpointAddr` transport hints and existing `stillfail/rescue/1` wire framing (`proto.rs`).
- **No trust elevation of IP addresses**: Direct `ip:port` candidates are strictly untrusted **routing hints**, never authentication anchors.

---

## 2. Trust Anchors & Cryptographic Identity

1. **Workspace Roster & Fail-Closed Target Resolution**:
   - The initiator resolves the target station strictly inside the caller's workspace roster (`resolveRescueTarget` / `resolve_verified_rescue_target`).
   - Self, task-only `rig` stations, safe-mode `unprotected` peers, and foreign workspaces are refused before any network I/O.
2. **Domain-Separated Ed25519 Binding (`stationId -> rescueId`)**:
   - The target's main station signs `"stillfail-rescue-bind-v1\0" || stationId || rescueId` using its `<data>/mesh/secret.key`.
   - The initiator re-verifies this Ed25519 signature offline against `stationId` before dialing.
3. **End-to-End Mutual QUIC / TLS 1.3 Authentication**:
   - Every rescue connection — whether `relay` or `direct` — uses iroh QUIC/TLS 1.3 with ALPN `stillfail/rescue/1`.
   - The initiator dials `EndpointAddr { id: verified_rescue_id, ... }`. iroh cryptographically verifies that the responder proves possession of the Ed25519 private key for `verified_rescue_id`.
   - **Defense-in-depth**: After `connect()` succeeds, the initiator explicitly asserts `conn.remoteId() == verified_rescue_id` (case-insensitive 64-hex match) before opening any bidirectional stream, closing with code `403` on any mismatch.
   - On the responder (`station/native/rescue/src/mesh.rs`), `TrustStore::admit(&remote_id)` is checked on connection accept **and re-checked on every incoming stream**, refusing self, `rig: true` workspaces, and unauthorized peers regardless of whether packets arrived over `relay` or `direct`.

---

## 3. Threat Model & Mitigations

### T1. Active MITM / IP Hijacking / Stale NAT Port Reuse
- **Threat**: A direct candidate `ip:port` becomes stale (NAT rebinding, DHCP reassignment, or compromised LAN host) and an attacker answers UDP packets on that `ip:port` with their own QUIC/rescue server.
- **Mitigation**:
  - Direct fallback **never** dials a bare `ip:port` without `EndpointId`; it always binds `EndpointAddr` to the cryptographically verified `rescueId`.
  - TLS 1.3 mutual authentication fails hard during the QUIC handshake if the responder's Ed25519 public key does not match `rescueId`. Zero `stillfail/rescue/1` request bytes are sent.
  - Post-connect `remoteId` assertion provides a second independent check against buggy shims or proxies.

### T2. Protocol or Encryption Downgrade
- **Threat**: Fallback attempts plaintext UDP/TCP, HTTP, or an alternate ALPN.
- **Mitigation**: Direct fallback invokes the exact same `iroh` QUIC `connect(..., RESCUE_ALPN)` transport with TLS 1.3 encryption and `stillfail/rescue/1` ALPN. No plaintext transport exists.

### T3. SSRF, Cloud Metadata Probing & UDP Amplification
- **Threat**: Malicious, corrupted, or attacker-influenced candidate lists attempt to make the initiator emit UDP packets toward cloud metadata endpoints, unspecified/wildcard addresses, local host services, multicast/broadcast ranges, privileged UDP amplification ports (DNS 53, NTP 123, SNMP 161), or arbitrary DNS names (DNS rebinding).
- **Mitigation**: All three implementations (Rust `direct.rs`, Node `client.ts`, Pion `daemon_rescue_dial.pion`) enforce an identical, fail-closed `validateDirectDialCandidates` gate **before any endpoint/socket call**:
  1. **Batch-size hard cap (`MAX_DIRECT_CANDIDATES = 4`)**: If the raw input list contains more than 4 entries, the **entire** candidate list is rejected fail-closed (`accepted = []`, zero outbound packets).
  2. **Strict literal `IP:port` syntax only**:
     - IPv4: `a.b.c.d:port` with canonical decimal octets (no leading zeros like `0177.0.0.1`, no hex `0x7f000001`, no integer `2130706433`, no shorthand `127.1`).
     - IPv6: `[addr]:port` with no zone ID (`%eth0`).
     - Rejects hostnames/FQDNs (prevents DNS rebinding), URLs/schemes, paths, whitespace, and control characters.
  3. **Port range `1024..=65535`**:
     - Rejects port `0` and all privileged ports `1..=1023` (`stillfail-rescue` binds ephemeral unprivileged UDP ports).
  4. **Blocked IP ranges**:
     - Unspecified / "this network": `0.0.0.0/8`, `::/128`.
     - Link-local & cloud metadata: `169.254.0.0/16` (includes AWS/GCP/Azure IMDS `169.254.169.254/32`), `100.100.100.200/32` (Alibaba Cloud metadata), `fe80::/10`, `fd00:ec2::254/128` (AWS IPv6 IMDS).
     - Loopback: `127.0.0.0/8`, `::1/128` — rejected by default (`allow_loopback = false`); permitted **only** when explicit local test mode (`allow_loopback = true`) is set by tests.
     - Multicast & broadcast / reserved: `224.0.0.0/4`, `240.0.0.0/4` (includes `255.255.255.255`), `ff00::/8`.
     - IPv4-mapped & IPv4-compatible IPv6: `::ffff:0:0/96`, `::/96` (prevents dual-stack filter bypasses such as `[::ffff:169.254.169.254]:4433` or `[::ffff:127.0.0.1]:4433`).
  5. **Allowed routable ranges**: Global unicast IPv4/IPv6 and private LAN/VPN ranges (RFC 1918 `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, CGNAT `100.64.0.0/10` excluding `100.100.100.200/32`, IPv6 ULA `fc00::/7` excluding `fd00:ec2::254/128`) are permitted because office/LAN stations legitimately rescue each other over LAN UDP during relay outages, while `EndpointId` mutual auth + port `>= 1024` prevent unauthorized service access.
  6. **Deduplication**: Canonicalized accepted candidates are deduplicated in order.

### T4. Cross-Workspace Lateral Movement & Audit Evasion
- **Threat**: A station in Workspace B attempts to reach a station in Workspace A via direct UDP, or direct connections bypass audit logging.
- **Mitigation**:
  - Responder `stillfail-rescue` runs the exact same `TrustStore::admit(&remote_id)` on connect and per-stream for both `relay` and `direct` connections.
  - `audit.rs` records `"path": "direct" | "relay" | "unknown"` (derived from live `conn.paths()`) on every admitted and rejected connect/stream/RPC audit entry in `<data>/rescue/audit.log` (`0600`).
  - Rejected direct connections share the same per-peer `RejectAuditLimiter` (1 log/min + suppressed counter) and handshake/connection semaphores (`MAX_INCOMING_HANDSHAKES = 32`, `MAX_ACTIVE_CONNS = 32`).
  - Neither initiator logs nor responder audit logs ever record private keys, tokens, or raw credentials.

### T5. Connection Storm, Retry Amplification & Timeout Starvation
- **Threat**: Fallback loops or parallel fan-outs amplify traffic or violate `W1-C1`'s bounded connect/exec budgets.
- **Mitigation**:
  - **Two-phase sequential dial (at most 1 relay attempt + at most 1 direct fallback attempt)**:
    - **No validated direct candidates (legacy / default)**: Phase 1 (relay) receives **100%** of `connectMs` (identical to `W1-C1`).
    - **Validated direct candidates present**:
      - Phase 1 (relay, `ips: []`) receives `relayConnectMs = max(250, floor(connectMs * 0.6))` (clamped to `<= connectMs`).
      - Phase 2 (direct, `relays: []`, `ips: validated[<=4]`) triggers **only** if Phase 1 fails during connect (never on post-connect RPC error or `403` refusal) and receives the remaining connect budget `connectDeadlineAt - now`, bounded strictly by `connectMs <= RESCUE_CONNECT_MAX_MS (10_000 ms)`.
    - Post-connect stream open/write/read still receives the full independent `execMs` budget, with total call time strictly capped at `maxTotalMs <= RESCUE_MAX_TIMEOUT_MS (120_000 ms)`.
  - Each phase uses its own `givenUp` cancellation handle and closes connections in `finally`.

### T6. Backward Compatibility
- Legacy rescue daemons and legacy peer caches that provide no direct candidates continue using Phase 1 relay-only with 100% of `connectMs` and zero wire changes.
- `stillfail/rescue/1` framing (`proto.rs`) is unchanged.

---

## 4. Hard Security Invariants (Audit Checklist)

| # | Invariant | Enforced In |
|---|---|---|
| I1 | Direct fallback always authenticates `EndpointId == verified rescueId` via iroh QUIC/TLS 1.3 + post-connect `remoteId` check. | `direct.rs`, `client.ts`, `daemon_rescue_dial.pion` |
| I2 | Zero unvalidated `ips` ever reach `endpoint.connect` or `front` `connect`. | `direct.rs`, `client.ts`, `daemon_rescue_dial.pion` |
| I3 | Oversized candidate list (`> 4`) fails closed with `accepted = []` and zero outbound packets. | `direct.rs`, `client.ts`, `daemon_rescue_dial.pion` |
| I4 | `169.254.0.0/16`, `100.100.100.200/32`, `fd00:ec2::254`, `fe80::/10`, `0.0.0.0/8`, `::`, multicast/broadcast, `::ffff:0:0/96`, `::/96`, hostnames, and ports `< 1024` are unconditionally rejected with zero outbound packets. | `direct.rs`, `client.ts`, `daemon_rescue_dial.pion` |
| I5 | Loopback (`127.0.0.0/8`, `::1`) is rejected by default and enabled only via explicit test-only policy. | `direct.rs`, `client.ts`, `daemon_rescue_dial.pion` |
| I6 | Direct fallback never retries more than once per call and never exceeds `W1-C1` `connectMs` / `RESCUE_MAX_TIMEOUT_MS`. | `direct.rs`, `client.ts`, `daemon_rescue_dial.pion` |
| I7 | Server enforces identical `TrustStore::admit` (connect + per-stream) and records `path: "relay" \| "direct"` in `audit.log` without secrets. | `mesh.rs`, `audit.rs` |
| I8 | Zero changes to `station/native/mesh/src/lib.rs` and zero new listening ports. | Repo diff |
