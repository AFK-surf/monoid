# Station mesh base, ways, relays, and marks (for agents)

## Mesh base isolation

- The mesh base knows nothing of still.fail admission or routes so another program can run on it:
  - `station/src/mesh/wire.ts`: lines and requests on a stream.
  - `station/src/mesh/door.ts`: control-stream hello, renewals, and one request per stream. Holds a refused hello until closed, or closes it with the refusal code and reason after `REFUSED_CLOSE_MS`.
  - `station/src/mesh/endpoint.ts`: addon endpoint wrapper loaded from a caller-provided path (`STILLFAIL_MESH_NATIVE` and extras live in `station/src/mesh/native.ts`).
  - `station/src/mesh/accept.ts`: accepts connections, serves them with the caller's handler (`station/src/mesh/mesh.ts` provides station protocols), and closes each with code 0 after serving finishes so writes arrive first.
- `station/src/mesh/serve.ts` owns still.fail admission (credentials, locks, revocations) and request handling, passed to `door.ts` as `Admit`.
- `scripts/mesh-base.ts` (run by `scripts/check.sh`) rejects imports from station business modules (including types) and any occurrence of still.fail's name in base files. Pass needed data as parameters.

## Through a hub (optional)

- With `hub.url` in config (or `STILLFAIL_HUB_URL`), a station keeps one outbound WebSocket to its workspace's trusted hub (`station/src/mesh/hub-*.ts`, protocol v1 in `hub-protocol.ts`, Pion `pion/station-main/packages/station_mesh/src/hub.pion`). Without one, nothing of it runs and the mesh is as before.
- On connect, the hub sends a per-connection `challenge` nonce; the station authenticates its identity with a post-quantum FIPS 204 / CNSA 2.0 **ML-DSA-87** signature (`<data>/mesh/hub-mldsa87.key`, `hubHelloSignMessage`) alongside its workspace credential (`hub.token`). Requests to the workspace's stations go through the hub beneath PeerBus (`hub-transport.ts`); bytes, files asked whole, the roster, streams' methods, rigs and other workspaces' stations stay on iroh. Inbound `ask.in` and `inbox.msg` go through `peer.ts` `answerPeerRequest` after hub-side ML-DSA-87 + workspace verification.
- What the stations keep level (lock, persons' logs and bodies, ways, marks, memory, the mesh directory) is kept level with the hub as one peer (`hub-sync.ts` `HubMirror`, `HUB_PEER`), running the existing syncs unchanged against it: never write a hub-only merge. `HubMirror.#heads` advances only from `state.sync.ok.headSeq` so any NATS/hub gap heals on reconnect. Rigs stay on iroh.
- Tests use the in-memory mock hub (`station/test/mock-hub.ts`); the real hub lives elsewhere and keeps to the same v1 frames.

## Workspace ways and relays

- A workspace's custom relays and disabled routes live on its stations (`station/src/mesh/ways.ts`): one newest record per workspace, synced across its stations, read by devices via `GET /ways`, and pushed via `ways`.
- An agent adds a relay with the `relays` tool without human approval because relays carry only end-to-end encrypted packets and slow relays are ignored. Probe relay reachability before adding, and record who added it.
- Each station reports its kept record to still.fail cloud on the presence socket (`station/src/cloud/presence.ts` `waysTeller`) without waiting on it, so browsers and new devices learn workspace relays from `/v1/me`.
- Disabled relays apply to stations too (`station/src/mesh/relays.ts`): keep each station on its workspaces' enabled relays (`wantedRelays`, falling back to still.fail's when in none) and dial peers only through relays enabled by shared workspaces (`stationAddr`, `disabledRelays`, overriding Address Lookup). `stationAddr` also forwards up to 8 valid literal `ip:port` hints from shared-workspace `peer.ips` (parity with Pion's peer dialers); those are dial hints only, and peer identity is still authenticated by Ed25519 `EndpointId`.
- still.fail's relays admit an endpoint by a relay token bound to its id (`cloud/src/grants.ts` `signRelayToken`): a station takes it from its presence socket (`relay_token`), keeps it in `<data>/mesh/relay-token.json` (0600) to bind with after a restart, and gives every relay it is on a new one (`relay-token.ts`, `relays.ts` `keepRelays`; Pion `daemon_relay_token.pion`, station-host `pion/station-host/host_mesh/src/relay_token.pion`). A relay already connected keeps its connection and presents the new token from its next dial (zzj3720/iroh `UpdateAuthToken`). An endpoint of the station's own with another id (a keeper, a relay probe, a mesh scope's neighbor) carries that token handed on to it, signed by the station's key (zzj3720/iroh `iroh_relay::delegate`, `docs/operations.md`).
- `station/src/mesh/peer-relays.ts` holds the live per-peer policy shared by RPC, HTTP, and existing backup paths across all shared workspaces. Await it before use, and restore it on front reconnect before routing or dialing.

## Lock routes on the wire

- On the Node station, `/lock*`, `/ways` and `/station-mark(s)` answers go through `serve.ts` `sentOf` like every other admin answer: compressed for a client that asks so, as they were for one that does not. Devices read them at every reconnect. The Pion whole station's admin door compresses them the same way (`pion/station-main/packages/station_main/src/admin_zstd.pion`).
- `GET /lock/person` carries an `ETag` and answers `304` with no body to a matching `If-None-Match` (Node `serve.ts` `tagged`, Pion `whole_daemon_lock_http.pion` `lock_http_tagged`). A device that sends none is answered whole.
- `seen-devices.json` keeps one row a device by `(workspace, sub, base)`, by endpoint only for a client that says no base key, and merges a file's older per-endpoint rows on load (Node `seen-devices.ts`, Pion `seen_devices.pion`): an app's endpoint changes at every start.

## Station name and icon

- A station's name and mark (emoji, glyph, or image address) belong to the station (`station/src/mesh/station-marks.ts`), shared across all its workspaces and changed only while online.
- Owners and admins set it via `PUT /station-mark`. Peer stations keep and sync copies, devices read `GET /station-marks`, and changes push via `stationMarks`.
- Unset stations fall back to the cloud listing. Devices still mirror updates to the cloud for older apps. Images stay in the cloud image store while the record holds the address.
- A rig (task-only station) keeps no station-mark record and keeps its cloud name.

## Screen frames as datagrams

- A view's video and audio frames go as QUIC datagrams with Reed-Solomon parity where the client offers a token (`datagrams`) and the stream can send them (`Stream.mediaDatagrams`, asked before the reply's head; the reply says `x-screen-dgram`). The sending and receiving engine is `client/shell/src/screen_dgram.rs`, shared by the shell and `station/native/mesh`. A wrapper of a member's stream (`serve.ts` `counted`) must pass `mediaDatagrams` on, or every view silently stays on the stream.
- Acknowledgements may never come (a `KIND_ACK` datagram lost, a client dropping one), and a view's frame timestamps start over with each stillfail-screen process (a stream opened again). Never let a view's pace wait on acknowledgements without a deadline (`screens.ts` `#pump`, `ackLostMs`), and never drop a client's acknowledgement for being older than one of an earlier stream (`apps/mbui/src/sfpages/screen.mbt` `screen_ack`).

## Pre-registered device keys (first-time personal vault TOFU)

- `station/src/mesh/device-keys.ts` (`<meshDir>/device-keys.json`, v2 `{v: 2, devices, revoked}`) and `pion/station-main/packages/station_vault/src/device_keys.pion` (wired into `whole_daemon_admin_routes.pion`'s `dispatch_admin_request` and `upsert_and_save_person_chain`) store per-`(ws, sub, base)` pre-registered device public keys and monotonic revocation tombstones for accounts that do not yet have a personal lock.
- Routes (`PUT/GET/DELETE /lock/device-keys`, advertised via `device-keys` in both Node's and Pion's `GET /lock` and `GET /lock/person` `serves`) require `endpointProof` matching `base` on `PUT`/`DELETE`, self-only `GET`, streaming 8 KiB body cap, refusal in safe mode or once a personal lock exists for `sub`, strict RFC 8032 cryptographic verification of all 3 Ed25519 signatures + `box_cert` + canonical X25519 key, UTF-8 byte length bounds (`ws <= 128`, `sub <= 200`, `label <= 120`), 31-day TTL, serialized copy-on-write transactional commits (mutation + pruning run on a candidate snapshot, disk write succeeds BEFORE committed maps swap so `GET` only observes committed state and failed writes return 500 without leaking rows or pruning other slots' tombstones), and automatic pruning of records + tombstones for `sub` as soon as a personal lock is accepted.
- Sign-out `DELETE /lock/device-keys` accepts an optional `{at}` floor (clamped to `nowSecs + TOFU_FUTURE_SKEW_SECS`) and persists a tombstone `revokedAt = max(nowSecs, priorAt, boundedAt)` so delayed in-flight PUTs (even future-skewed ones) cannot resurrect a withdrawn registration; late `PUT`s at `at <= revokedAt` return `409 {code: "prereg_revoked", revokedAt}` so a lagging device clock can advance on genuine re-sign-in. Tombstones are unsigned station advisories: a Byzantine station forging tombstones cannot inject keys or weaken authenticity and can only degrade TOFU enrollment to face-to-face approval.
- Pion's `/lock`, `/lock/entries`, `/lock/person`, `/lock/bodies`, `/lock/logs`, `/lock/heads`, `/lock/given`, `/lock/devices`, `/ways`, `/station-marks`, and `/station-mark` routes live in `pion/station-main/packages/station_main/src/whole_daemon_lock_http.pion`: `GET /lock` advertises `serves: ["person", "device-keys", "devices", "forks", "bodies", "heads", "builds"]` (with `builds` backed by `device_builds` via `whole_daemon_lock_builds.pion` and `devices` backed by `<meshDir>/seen-devices.json`) and `GET /lock/person` advertises only `serves: ["device-keys"]` (never advertising unported `told`/`logs`/`carried`/`bind`/`rootout`); `POST /lock` enforces `pinBrought` on unpinned moved chains before any writes; `POST /lock/person` enforces `CHAIN_MOST = 1024`, `PERSON_CHAINS_A_PERSON = 8` (refused past it, `person_full`, never evicting; past it only with room `lock reset --person` granted), `#onHead` prefix matching, and supports `keep: true` forks and statement `bodies`.
