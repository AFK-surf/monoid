# `host ↔ --sessions` Wire Contract & Architectural Invariants (W2-B0)

> Status: **Frozen** (Wave 1 · Track W2-B0)  
> Machine-readable whitelist: `station/test/sessions-host-ops.json`  
> Automated bidirectional coverage gate: `station/test/mb-reader-asked-coverage.test.ts` (paired with `station/test/mb-reader-contracts.test.ts`)

This document freezes the complete wire protocol, reflection-channel whitelists, mixed binary framing, and 7 architectural invariants between a station host (Node `station/src/` or Pion `pion/station-main/packages/station_sessions_host`) and the `--sessions` worker (`stillfail-pion --sessions 1 --data <dir> --sep <sep>`, assembled in `pion/station/packages/reader_sessions/`).

Subsequent tracks (`W2-B1`, `W2-B2`, `W3-A1`, `W3-A2`) implement against this contract directly without re-negotiating message names or runtime invariants.

---

## 1. Exact Message Inventory Summary

Every literal op below is extracted from production Pion sources under `pion/station/packages/{reader_sessions,sessions_core,sessions_actors,sessions_agents,sessions_jobs_live,sessions_remote}/src/*.pion` and verified 1:1 against the Node host (`station/src/sessions/mb-actor.ts`, `station/src/agents/{mb-program,mb-agents}.ts`, `station/src/jobs/{jobs,remote}.ts`, `station/src/sessions/live.ts`).

| Direction | Category | Exact Count | Notes |
|---|---|---:|---|
| Worker → Host | Actor-side envelope frames | **9** | `ready` (no `active`/`seen`), `quiet`, `changes`, `after`, `cancel`, `mirror`, `returned`, `rpc`, `tell` |
| Worker → Host | Agents stdout frames | **9** | `lines` (supports `{"bytes":N}` binary body), `exit`, `closed`, `left`, `ended`, `frozen`, `replayed`, `ownReplayed`, `attached` (sent once a runner socket the host asked to attach with `confirm` has connected, so hot and cold recovery wait on both the socket and the actor before `Ready`) |
| Worker → Host | Actor `store.*` RPCs | **27** | 26 handled locally on SQLite (`actor_store.pion`) when `db != null`; `latestThread` always RPC; all 27 may cross RPC when `db == null` |
| Worker → Host | Actor `deps.*` RPCs | **20** | Reflection channel over `SessionDeps` |
| Worker → Host | Actor `agent.*` RPCs | **13** | 6 explicit host cases + 7 `AgentSession` methods |
| Worker → Host | Actor `node.*` + `"t"` RPCs | **24** | 23 `node.*` (incl. `node.open` via `rpc_open_k`) + bare `"t"` (`node.words` has **27** frozen sub-keys) |
| Worker → Host | Actor `tell` ops | **7** | Includes `trace` (`tell_trace`) and `store.deliverySettled` |
| Worker → Host | `#jobs` `node.*` RPCs (`jnode_k`) | **17** | Prefix `"node."` |
| Worker → Host | `#jobs` `store.*` RPCs (`jstore_k`) | **10** | Prefix `"store."` |
| Worker → Host | `#jobs` `tell` ops | **2** | `log`, `node.endGroup` |
| Worker → Host | `#live` RPCs (`lnode_k`) | **4** | Bare names (no `"node."` prefix) |
| Worker → Host | `#live` `tell` ops | **11** | `arm`/`disarm`, `told`, `held`, `watching`, etc. |
| Worker → Host | `#remote` `node.*` RPCs (`rnode_k`) | **28** | Prefix `"node."` |
| Worker → Host | `#remote` `store.*` RPCs (`rstore_k`) | **6** | Prefix `"store."` |
| Worker → Host | `#remote` `tell` ops | **6** | `log`, `trace`, `used`, `usedReady`, `writing`, `wrote` |
| **Subtotal** | **Worker → Host RPC + tell ops** | **175** | **149 RPCs + 26 tells** (plus 9 actor envelopes + 8 agent frames = **192** total outbound message kinds; plus 27 `node.words` keys) |
| Host → Worker | Actors-routed top-level `post` | **10** | Matched by `sessions_core::actors_line(line)` |
| Host → Worker | Agents-routed top-level `post` | **24** | 6 global/control + 18 per-session ops in `Agents::told` |
| Host → Worker | Session Actor `call` methods | **38** | Dispatched in `actor_run_lifecycle.pion` |
| Host → Worker | `#jobs` `call` methods | **11** | Dispatched in `sessions_jobs_live/src/jobs.pion` |
| Host → Worker | `#live` `call` methods | **13** | Dispatched in `sessions_jobs_live/src/live.pion` |
| Host → Worker | `#remote` `call` methods | **17** | Dispatched in `sessions_remote/src/remote.pion` |
| **Subtotal** | **Host → Worker message kinds** | **113** | **34 top-level `post` + 79 `call` methods** |

---

## 2. Transport & Mixed Binary Framing (`{"bytes":N}\n<body>`)

Reference implementation: `station/src/read/mb-reader.ts:897-958` (`class Said`), `pion/station/packages/sessions_core/src/host.pion:140-143`, `pion/station/packages/sessions_agents/src/agents.pion:1927-1981`, `agents_codex.pion:327-391`.

### 2.1 Line Delimiter & Escaping
- Both stdin (Host → Worker) and stdout (Worker → Host) are **LF-only (`0x0A`, `\n`)** delimited UTF-8 JSON lines.
- **MUST NOT** split on Unicode line separators `U+2028` / `U+2029` (unlike Node `readline`). The worker escapes `U+2028` and `U+2029` via `builders_core::escape_line_separators` before writing stdout; the host must split strictly on byte `0x0A`.
- Empty lines (`""`) between `\n` are ignored.
- Non-JSON stdout lines are logged as warnings and skipped (never crash the frame parser).

### 2.2 Mixed Binary Frame State Machine (`Said`)
When a parsed stdout JSON object contains an integer field `bytes` with `Number.isInteger(bytes) && bytes >= 0`:
1. Strip `"bytes"` from the header object (`rest`).
2. If `bytes === 0`, immediately dispatch `{ ...rest, body: <empty bytes> }` and stay in line mode.
3. If `bytes > 0`, switch the parser to **binary-body mode** for **exactly `bytes` raw bytes** (ignoring any `0x0A` bytes inside the body).
4. Once `bytes` bytes are accumulated (possibly spanning multiple OS pipe reads), dispatch `{ ...rest, body: <raw bytes> }` and immediately return to line mode at the next byte (there is **no** trailing `\n` after the binary body).

**Used by**: `sessions_agents` (`lines` frames with `"at": [[from, to, byteLen], ...]`). The host slices `body[cursor .. cursor + byteLen]` as UTF-8 to reconstruct `lines: { text, from, to }[]` without JSON-escaping raw agent stdout lines.

### 2.3 Demultiplexing Actors vs Agents
- **Host → Worker (`stdin`)**: `reader_sessions.pion:356` routes via `sessions_core::actors_line(line)` prefix check:
  - Starts with one of `{"call":`, `{"answer":`, `{"due":`, `{"db":`, `{"maxConcurrentTurns":`, `{"drainCapQueue":`, `{"runtime":`, `{"event":`, `{"routed":`, `{"codexUpdated":` → `SessionsApp::heard(line)` + `actors.quiet()`.
  - **Every other JSON line** → `Agents::told(line)`.
  - **Wire rule**: Host serializers MUST place the routing key **first** in the JSON object for all 10 actors-routed messages (and append `"now": <ms>` after it, matching `mb-actor.ts:235`).
- **Worker → Host (`stdout`)**: `mb-program.ts:232-248`:
  - `said.ready === true` → startup readiness signal (NEVER carries `active`/`seen`).
  - `"active" in said` → Actors/Jobs/Live/Remote channel (`ActorsProgram`).
  - Otherwise → Agents channel (`AgentsHost`).

### 2.4 Generation Counters & Quiet Protocol
- Every Actors-channel stdout line (except `ready`) carries `"active": <int>` and `"seen": <int>`.
- Host tracks `#sent` (incremented per `post`), `#seen`, `#active`, and `#answering` (in-flight host RPC handlers, excluding `uncounted: true` shells like `#live`).
- Worker decrements `active` before emitting `rpc`, increments `active` upon receiving `answer` or `due`, and emits `{"quiet":true,"active":0,"seen":S}` when work completes with `active == 0`.
- On `{"db": place}`, worker seals the old `HubGen` synchronously (`counters.sealed = true`), resets `new_gen.counters.seen = 1, active = 0`, drops old-epoch `hub_asked`/`hub_timers`/`Hub(old_epoch)` shell waiters, rebuilds `#jobs`/`#live`/`#remote`, and keeps process-scoped `Agents` alive.

---

## 3. Frozen Outbound Whitelists (Worker → Host)

### 3.1 Frozen Reflection Channels (Actors)

#### Channel 1: `store.*` (27 ops)
- **Local SQLite fast-path (26 ops, `actor_store.pion`)**: When `db` is attached (`{"db": "<path>"}`), these execute directly on SQLite via `sql_db::Db::tx_err` (`BEGIN IMMEDIATE`) and emit `{"changes":[...]}` to notify the host. When `db == null` (in-memory test store), they fall back to `rpc("store.<op>")`:
  - `declareTurn`, `endCutOff`, `endTurn`, `entriesBefore`, `forgetWait`, `getSession`, `hasPending`, `hasSessionActiveWatch`, `lastTurn`, `latestTurn`, `leftThread`, `markDelivered`, `markUndelivered`, `markWidgetModelsTold`, `noteCompacted`, `notify`, `rememberSlackStop`, `setAbout`, `setNeed`, `setRunning`, `setRuntimeSessionId`, `setSessionContextBefore`, `setWaitFor`, `slackStop`, `startTurnFor`, `stopWait`
- **Always-RPC (1 op)**:
  - `latestThread`
- **Provisional delivery tracking**: 3-arg `store.markDelivered(key, ids, batchId)` registers `(batchId → owner)` on the host; 3-arg `store.markUndelivered(key, ids, batchId)` MUST route strictly to that recorded owner (never a replacement actor or `#latestRetired`), and host strips the 3rd arg before calling `store.markDelivered(args[0], args[1])` / `store.markUndelivered(args[0], args[1])`. `tell("store.deliverySettled", [batchId])` clears the registration.

#### Channel 2: `deps.*` (20 ops)
- `backgroundOnMessage`, `canAuthRetry`, `cleanArchive`, `coldAfresh`, `endJobs`, `held`, `idle`, `longChat`, `maxNudges`, `nextTs`, `ranIn`, `recheck`, `refillsAt`, `runtimeMissing`, `settled`, `spend`, `stopJobs`, `stoppedNotice`, `toolsUnreachable`, `untitled`
- Default when optional dep is absent on host: `canAuthRetry` returns `true`; all others return `null`.

#### Channel 3: `agent.*` (13 ops)
All `agent.*` RPCs pass `[handle, ...rest]`. Host resolves `handle` in the actor's handle map (or program-wide `handleOwners` for `agent.dispose` / `agent.steer` even after `forget`).
- **Host-handled cases (6)**: `busy`, `holding`, `background`, `mcpUrl`, `canCompact`, `dispose` (unregisters handle, unroutes, awaits `session.dispose()`).
- **Runtime `AgentSession` methods (7)**: `abort`, `backgroundTools`, `compact`, `lentExpired`, `prompt`, `signInExpired`, `steer`.

#### Channel 4: `node.*` + `"t"` (24 ops) & `node.words` (27 sub-keys)
- **Actor `node.*` + `"t"` (24)**:
  `node.canUpdateCodex`, `node.cardAsks`, `node.codexBefore`, `node.keepAsk`, `node.limitAfter`, `node.notice`, `node.open`, `node.outlived`, `node.pendingAndFormat`, `node.profileId`, `node.prompt`, `node.read`, `node.retune`, `node.saidLast`, `node.stateWrite`, `node.timed`, `node.told`, `node.toolsHeard`, `node.toolsUnheard`, `node.updateCodex`, `node.uuid`, `node.withChoices`, `node.words`, `t`
- **Frozen `node.words` keys (27)**:
  `BACKGROUND_STOPPED_WAITING`, `GO_ON_AFTER_AUTH`, `GO_ON_AFTER_CODEX_UPDATE`, `GO_ON_AFTER_CONTINUE`, `GO_ON_AFTER_FAILED`, `GO_ON_AFTER_OVERLOADED`, `GO_ON_AFTER_REFILL`, `GO_ON_AFTER_SPENT`, `GO_ON_AFTER_UNANSWERED`, `NUDGE`, `RESUME_AFTER_RESTART`, `TOOLS_LOST`, `cannotStartWords`, `codexStillOld`, `codexTooOld`, `compactFailed`, `compactFailedNotice`, `failureNotice`, `limitShownNotice`, `modelLimitOf`, `nameUntitled`, `quoted`, `runtimeLabel`, `shownLimitOf`, `silentProgress`, `spentBefore`, `waitOver`
- **Actor `tell` (7)**:
  `chat.standsAt`, `log`, `node.cancelOpen`, `node.tasks`, `node.working`, `store.deliverySettled`, `trace`
- **Post-forget cleanup allowlist (`CLEANUP_AFTER_FORGET_RPCS`)**:
  `store.markUndelivered`, `node.stateWrite`, `agent.dispose`, `agent.steer`.

### 3.2 Pseudo-Actor Outbound Whitelists

- **`#jobs` (`jobs_key`)**:
  - `node.*` (17): `append`, `endLeftBehind`, `follow`, `grace`, `inputIdle`, `isDir`, `keepClaims`, `lost`, `newJob`, `notify`, `pidAlive`, `pressure`, `readExit`, `recordedGroups`, `signal`, `spawn`, `tail`
  - `store.*` (10): `addJobNotice`, `forgetProcess`, `getJob`, `jobAtPort`, `jobByToken`, `jobEnded`, `jobsUp`, `now`, `remoteQueueJobs`, `runningJobsAtLeast` (Note: `jobEnded` also removes `args[0]` from host's `running` map immediately)
  - `tell` (2): `log`, `node.endGroup`
- **`#live` (`live_key`, `uncounted: true`)**:
  - bare RPC (4, **no** `node.` prefix): `locate`, `page`, `state`, `tailRead`
  - `tell` (11): `arm`, `begun`, `count`, `disarm`, `held`, `length`, `log`, `pending`, `told`, `unfollow`, `watching`
- **`#remote` (`remote_key`)**:
  - `node.*` (28): `ask`, `bringBack`, `closeRoom`, `cloudState`, `directory`, `diskLow`, `ensureIdentity`, `fileGet`, `filePut`, `jobJson`, `listStations`, `load`, `notify`, `remoteSandboxes`, `removeMirror`, `removeTask`, `resolve`, `roomInfo`, `sandboxes`, `seen`, `seenAt`, `stationFile`, `syncPacking`, `syncPut`, `tail`, `treeBytes`, `workspaceSize`, `written`
  - `store.*` (6): `getJob`, `getSession`, `jobNotices`, `jobsEnds`, `jobsUp`, `now`
  - `tell` (6): `log`, `trace`, `used`, `usedReady`, `writing`, `wrote`

---

## 4. Frozen Inbound Whitelists (Host → Worker)

### 4.1 Top-Level `post` Messages (34 total)
- **Actors-routed (10, `actors_line`)**: `answer`, `call`, `codexUpdated`, `db`, `drainCapQueue`, `due`, `event`, `maxConcurrentTurns`, `routed`, `runtime`
- **Agents-routed (24, `Agents::told`)**:
  - Global/control (6): `attach`, `codexReplay`, `codexReplayed`, `freeze`, `ownReplay`, `wall`
  - Per-session (18): `aborting`, `ack`, `acpInject`, `acpOpened`, `acpPrompt`, `acpSession`, `begin`, `codexDrop`, `codexThread`, `detach`, `done`, `keep`, `orphans`, `renewed`, `route`, `signal`, `thaw`, `write`

### 4.2 `call` Methods (79 total)
- **Session Actor (38)**: `about`, `adopt`, `allowanceReset`, `cancelRetry`, `changed`, `cleanArchive`, `clear`, `close`, `compact`, `compactToCap`, `cutOffByRestart`, `declare`, `dispose`, `evict`, `flushed`, `goOn`, `goesOn`, `kick`, `need`, `notify`, `postedForTurn`, `postedNow`, `putAway`, `reassign`, `recover`, `release`, `retryFailed`, `runChanged`, `snapshot`, `stateForTurn`, `stop`, `stopFromSlack`, `suspend`, `takeRefill`, `takeWait`, `toolsAt`, `waitFor`, `warm`
- **`#jobs` (11)**: `claims`, `exited`, `memorySeen`, `notified`, `queueOf`, `relaunch`, `screenAsked`, `screenHolder`, `shutdown`, `startId`, `stop`
- **`#live` (13)**: `carried`, `event`, `forget`, `moved`, `now`, `running`, `soon`, `subscribe`, `takePlans`, `takeTails`, `turnEnded`, `unsubscribe`, `usage`
- **`#remote` (17)**: `attached`, `budget`, `changed`, `close`, `closeSession`, `expire`, `handle`, `listLocal`, `movePrepared`, `pushOut`, `recordUse`, `relieve`, `revoke`, `start`, `sweep`, `tool`, `writeSession`

---

## 5. Seven Frozen Architectural Invariants

### Invariant 1 — 5-in-1 Hosting Scope & Thin 11-Runtime Wire Drivers
- **Decision**: `--sessions` is the **single source of truth** for all 5 subsystems: **Actors**, **Agents** (6 live parsers: `parse_{claude,codex,cursor,pi,acp,dsh}`), **`#live`**, **`#jobs`**, and **`#remote`** (including `dirsync`).
- **Host boundary**: `pion/station-main` keeps only **thin 11-runtime wire drivers** (`station_drivers` + `whole_agents.pion`): spawning/killing `stillfail-runner`, formatting runtime CLI args/env/MCP config/stdin frames, account/profile selection, and driving the 5 JS SDK bridges (`{cursor,copilot,dsh,pi,sandbox}-bridge.mjs`).
- **Why**: In-process `routed` batch delivery (`agents.take(n, k)` → `Actors` + `#live`) avoids double JSON round-trips for streaming tokens, and `#jobs`/`#remote` share `admit` queues and `SessionDispatch` directly. Duplicate turn actors, parsers, and dirsync in `pion/station-main` are retired in `W3-A2`.

### Invariant 2 — Unified `<data>/run/handover.json` & Runner ACK Offsets (Deprecating `adopted-runners.db`)
- **Decision**: Both Node and Pion hosts read and write **one** canonical handover file: `<data>/run/handover.json` (`{ "sessions": Snapshot[] }`, identical to `station/src/sessions/hub.ts:197,266`).
- Runner socket attachment, NDJSON parsing, and offset ACK (`ack` / `keepFrom`) belong **exclusively** to `--sessions` (`sessions_agents`). Host-side direct runner socket connections (`whole_daemon_runner.pion`) and `<data>/run/adopted-runners.db` are **deprecated** and removed in `W3-A2`.
- **One-time migration path for existing Pion-engine stations (zero silent output loss)**:
  - **Constraint**: Legacy Pion hosts commit runner output to `<data>/run/adopted-runners.db` *before* ACKing the runner, so already-ACKed output is no longer in the runner's ring buffer; furthermore, legacy `<data>/run/whole-handover.json` does **not** carry `Snapshot.agent` frozen parser state (`turn`/`live`). Directly attaching those live runners as if freshly frozen and deleting `adopted-runners.db` would lose `adoptedOutput` and desynchronize parser state.
  - **Frozen migration rule**:
    1. **Active turns during engine upgrade**: Either drain active turns cleanly before switching to `station_sessions_host`, **or** treat any live turn migrated from `whole-handover.json` as cut off via `cutOffByRestart` (`RESUME_AFTER_RESTART`), ending its legacy runner cleanly rather than attempting a lossy mid-turn parser handoff without `Snapshot.agent`.
    2. **`adopted-runners.db` retirement (W3-A2 final contract)**: In `W3-A2`, host-side `adopted-runners.db` creation and reads (`adoptedOutput`) are **retired**. During one-time upgrade from legacy `whole-handover.json`, active turns are cut off via `cutOffByRestart` and once all legacy runners have exited (`alive_legacy_runners == 0`), `<data>/run/adopted-runners.db`, `-wal`, and `-shm` are best-effort unlinked (and `whole-handover.json` is unlinked once `takeUp` commits). Steady-state Pion stations never create or read `adopted-runners.db`.
    3. **Steady-state `Node ↔ Pion` handover**: Once on `<data>/run/handover.json`, both Node and Pion hosts execute the same `freeze → snapshot → detach → adopt` lifecycle through `stillfail-pion --sessions` and exchange a unified `handover.json` schema (including per-runtime driver snapshots such as Codex's shared-host `CodexSnapshot` `{ runtime: "codex", threadId, profile, busy, turnId, live, host: { runner, signature, nextId, ready, key } }` and single-process `{ runtime, id, runner, turn, live }` snapshots).

### Invariant 3 — Binary Resolution & Handshake (`stillfail-pion` Sibling vs `--internal-sessions` Self-Exec)
- **Comparison**:
  | Criterion | Sibling `stillfail-pion` | Self-exec `stillfail-station-pion --internal-sessions` |
  |---|---|---|
  | Version skew risk | Mitigated by atomic release bundle (`scripts/station-bundle.sh` ships both in `<app>/station/`) + `--version` `modes:` probe | Zero skew by construction |
  | CI & native cache isolation | `pion/station/` cache stays 100% isolated from `pion/station-main/` edits (respects `pion/station-main/AGENTS.md`); zero binary bloat or extra compile time in `pion-station-main.yml` | Pulls `reader_sessions` + 6 parsers + `sessions_*` into `station-main` build graph on every edit |
  | Dual-host parity (Node vs Pion) | **Both** Node and Pion spawn the exact same `stillfail-pion --sessions 1` binary; G2/G3 test host parity against an identical worker | Divergent binary paths between Node and Pion hosts |
- **Decision**: Resolve `stillfail-pion` using the **exact 3-step precedence of `station/src/read/mb-reader.ts:132-158`**:
  1. Explicit `STILLFAIL_PION_READER` environment variable override (if set and non-empty, only that resolved path is accepted);
  2. Sibling binary beside the running station executable (`<dir(self)>/stillfail-pion` on POSIX, `stillfail-pion.exe` on Windows);
  3. Dev checkout fallback: `pion/station/_build/stillfail-pion-<os>-<arch>[.exe]`.
  - Do **not** add `--internal-sessions` to `stillfail-station-pion`.
- **Handshake**:
  1. Before spawning, probe `stillfail-pion --version` (cached per `(path, mtime, size, ino)`) and require `sessions` in `modes:`.
  2. Worker emits `{"ready":true}` as its first stdout line (preserving 100% compatibility with Node `SessionsProgram`). Additive protocol versioning (`"proto": 1` optional field on `ready`, or `{"hello":{"proto":1}}` negotiated only when bumped to `proto >= 2`) stays backward-compatible so Node and Pion hosts never break each other during cutover.

### Invariant 4 — Worker Crash Recovery Semantics
- **Decision**: **Fail-stop with exit code `70` (`EX_SOFTWARE`)** on unexpected `--sessions` exit (whenever `!host.closing`), matching Node `ActorsProgram.#lost` (`station/src/sessions/mb-actor.ts:133-141`).
- **Why fail-stop over in-place worker restart**:
  - Actor serial queues, turn epochs, provisional delivery batches, `#jobs` admission queues, `#live` subscriptions, and `#remote` sync lanes live inside `--sessions`. Respawning `--sessions` inside a live host leaves stale `handleOwners`/`stateWriteOwners`, orphaned `/mcp` requests, and split-brain SQLite `turns.running` state.
  - Exiting `70` triggers immediate clean restart by Rust `launcher/src/lifecycle.rs`, which runs `takeUp`/`recover` to re-adopt live `stillfail-runner` processes via `replayOwn`/`codexReplay` and reconcile SQLite cleanly.
- **Prerequisite dependency (`G6` Launcher circuit-breaker)**:
  - **Note**: Current `main`'s `station/native/launcher` does **not** yet implement crash-count automatic fallback (`K=3 / 5min` hysteresis back to Node engine). That guard is a **prerequisite delivered in Track `W3-C'`** and MUST land before `W3-A2` default cutover / canary rollout.
- **New Pion host pre-exit teardown requirements** (stricter than current Node `ActorsProgram.#lost`, which immediately invokes `process.exit(70)`):
  1. Reject all in-flight host `call` waiters with `"sessions worker exited"`.
  2. Fail pending `/mcp` `stateForTurn` HTTP requests with `503` (never return `200`).
  3. Close the host's SQLite handle cleanly if not inside an active transaction.
  4. **Do not** kill live `stillfail-runner` processes so the restarted station adopts them.

### Invariant 5 — Dual SQLite Writers, Write-Barrier Alignment & `--shell-dir`
- **Dual SQLite writers (`busy_timeout` parity)**:
  - Both Host (`station_store`) and `--sessions` (`actor_store.pion`) open `<data>/stillfail.db` in WAL mode and execute every write transaction via `BEGIN IMMEDIATE` (`sql_db::Db::tx_err`).
  - Actual `PRAGMA busy_timeout` values:
    - **Host**: **`5000` ms** (`station/src/store/store.ts:866`, `pion/station-main/packages/station_store/src/schema.pion:1438`).
    - **Worker (`--sessions`)**: **`30000` ms** (`pion/station/packages/sessions_core/src/hub_gen.pion:405`).
  - Local writes in `actor_store.pion` emit `{"changes":[...]}` so the host pushes `/events` SSE updates without polling.
- **Write-barrier alignment**:
  - Host MUST complete `open_primary_after_predecessor_gone` (and any `before_store` replica restore) **before** sending `{"db": "<data>/stillfail.db"}` to `--sessions`.
  - Prior to handover completion, Host MUST NOT send a file DB path to `--sessions` (either defer spawning `--sessions` until primary DB is open, or keep `db: null` until primary DB opens).
  - On `{"db": place}` rotation, `sessions_core::rotate_hub_gen` synchronously seals the previous `HubGen`, closes its SQLite handle, and attaches the new DB path.
- **`--shell-dir` current state & W2-B1 evaluation**:
  - **Current code**: `reader_sessions.pion:407` hardcodes `let shell_dir = data_dir + "/shell"` (`stillfail-pion --sessions 1 --data <dir> --sep <sep>` does **not** currently accept `--shell-dir`), whereas Pion host `daemon_core.pion:1957` uses `<data>/run/shell` (already disjoint from `<data>/shell`).
  - **Potential contention**: `whole_daemon_replica.pion:1346` also passes `<data>/shell` to `--internal-replica-chat`. During `W2-B1`, evaluate whether adding an optional `--shell-dir <dir>` flag to `--sessions` (defaulting to `<data>/shell` for Node compatibility) is warranted to isolate `--sessions` from `--internal-replica-chat`, or whether moving `--internal-replica-chat` to its own subdir is simpler.

### Invariant 6 — `/mcp` Callbacks (`node.stateWrite`) Deadline, Idempotency & Dual-Host Alignment
- **Call chain**: `/mcp` (`chat_state` / `chat_post`) → `actor.stateForTurn(turnId, state, token)` → `--sessions` actor queue → `rpc_direct_k("node.stateWrite", [turnId, state, token])` → Host `BEGIN IMMEDIATE` with `PRAGMA busy_timeout = 0` → `answer` → `--sessions` records `declared` → `returned`.
- **Dual-host scope**:
  - Current Node host (`station/src/sessions/conversations.ts:146-163, 188-206`) retries `StateWriteBusy` (`SQLITE_BUSY`/`SQLITE_LOCKED` = 5/6) with unbounded exponential backoff (`10 ms → 250 ms`) without a hard deadline.
  - The **30 s end-to-end deadline** below is a **Pion host hardening requirement** for `station_sessions_host` (if Node remains in production long-term, syncing the same 30 s cap to `conversations.ts` is an optional follow-up, not a hidden assumption about today's Node code).
- **Mandatory Commit-Boundary Idempotency Rule**:
  - **The 30 s deadline applies ONLY before the host's SQLite transaction commits.**
  - **Once the host's SQLite `COMMIT` succeeds inside `node.stateWrite`, the host MUST answer `node.stateWrite` with success and return HTTP `200 OK` to `/mcp` — NEVER `503`.** Returning `503` after a committed write would cause the agent to retry against an already-`declared` turn and fail with a duplicate/stale-turn error.
- **Pre-commit timeout / disconnect degradation**:
  1. If the 30 s deadline expires or the HTTP client disconnects **before** `node.stateWrite` begins its SQLite `COMMIT`, Host marks `token` expired and removes it from `stateWriteOwners` / `#records`.
  2. Any late `node.stateWrite` RPC arriving for an expired token is answered with `{ error: { message: "stateWrite timed out", timedOut: true } }` so `--sessions` does not record an uncommitted turn state.
  3. Host responds to `/mcp` with HTTP `503 Service Unavailable` (retryable MCP error), never a silent `200 OK`.
  4. In-flight `node.stateWrite` for a concurrently closed actor still routes strictly by `token` (`CLEANUP_AFTER_FORGET_RPCS`) so committed DB state and actor state remain atomic.

### Invariant 7 — `STDIN_MOST` Backpressure & Windows / macOS Platform Checklist
- **Backpressure (`STDIN_MOST` / `STDIN_BEHIND`)**:
  - Worker internal stdin queue cap (`pion/station/packages/host_shim/native/station_host.h:19`): `STH_STDIN_MOST = 16 MiB`. Beyond 16 MiB, the worker's stdin reader thread pauses reading from the pipe.
  - Host outbound stdin buffer (`station_sessions_host`, matching `station/src/read/mb-reader.ts:985-988`):
    - **Soft watermark `STDIN_BEHIND = 8 MiB`**: log warning once with `unreadBytes`; reset when unread drops `<= 4 MiB` or on full drain.
    - **Hard ceiling `STDIN_MOST = 64 MiB`**: mark worker stalled, drop subsequent writes, log `{ unreadBytes, behindMs, readBytes }`, terminate worker (`SIGKILL` / `TerminateJobObject`), and trigger Invariant 4 fail-stop (`exit(70)`).
    - Host writes MUST be asynchronous (`station_sys` non-blocking pipe outbox), never blocking the main event loop.
- **Windows checklist**:
  - Runner IPC uses named pipes (`\\.\pipe\...`), opened by `sessions_agents` through `libstillfail_shell.a`.
  - Set `leave: true` on `{"detach": n, "leave": true}` (`runnerSaysLeave = true` on Windows because named pipes lack half-close EOF).
  - Pass `--sep "\\"` to `--sessions`.
  - Spawn `--sessions` with `CREATE_SUSPENDED` + Job Object so `TerminateJobObject` kills the tree cleanly on `STDIN_MOST` stall or shutdown; no `taskpolicy`/`ionice` wrapper.
- **macOS checklist**:
  - `--sessions` is a foreground interactive worker and **MUST NEVER** be wrapped in `/usr/sbin/taskpolicy -b` (`PRIO_DARWIN_BG` throttles disk I/O and stalls interactive turns and SQLite commits).
  - Route `#remote` `node.directory` and protected-folder checks (`~/Desktop`, `~/Documents`, `~/Downloads`) through `station_ops` Places / still.fail Helper (never raw blocking `stat` on TCC-protected directories).
  - `#live` `arm`/`disarm` uses `station_sys` `fs.watch` (CoreServices `FSEvents` on macOS), re-arming on `rename` and falling back to `<path>.zst` when packed.

---

## 6. `W2-B1` & `W2-B2` Split Interfaces (Reusing `run_sessions_with_host` & `MemHostTransport`)

`pion/station/packages/reader_sessions/src/reader_sessions.pion:385-406` already exposes:
- `run_sessions_with_host(host : sessions_core::SessionHost, sep : String) -> Int`
- `run_sessions_with_host_and(host, sep, store_db_provider, fmt_num) -> Int`
- `sessions_core::MemHostTransport` (`sessions_core/src/host.pion:161-315`)

`station_sessions_host` in `pion/station-main` MUST define a transport-agnostic `SessionsWorkerTransport` trait with two implementations:
1. **`ProcessWorkerTransport`** (production & G3): spawns `stillfail-pion --sessions 1 --data <dir> --sep <sep>` via `station_sys`, parses stdout with `Said` mixed binary framing, writes stdin asynchronously with 8 MiB / 64 MiB backpressure, and triggers `exit(70)` on unexpected exit.
2. **`InProcessMemTransport`** (unit tests & G2 golden corpus, `<5s` in `pion-main-unit`): drives `reader_sessions::SessionsApp` directly over `MemHostTransport` with virtual clock (`now`/`wall`) and zero OS pipes.

### Track `W2-B1` Scope (Core Transport + Actors + Agents + `#live` + Handover)
1. `SessionsWorkerTransport` (`ProcessWorkerTransport` + `InProcessMemTransport`), `Said` binary frame parser, `STDIN_BEHIND`/`STDIN_MOST` backpressure, `STILLFAIL_PION_READER` + sibling + `_build` resolver + `--version` probe.
2. `ActorsHost` (`ActorsProgram` + `ActorShell` equivalent):
   - 10 Actors-routed `post`s, 38 Actor `call`s, `Mirror` sync, `handleOwners`, `stateWriteOwners`, `provisionalDeliveries`, `CLEANUP_AFTER_FORGET_RPCS`, 30 s `/mcp` pre-commit deadline & `StateWriteBusy` retry.
   - Dispatch tables for all 27 `store.*`, 20 `deps.*`, 13 `agent.*`, 24 `node.*`+`"t"`, 27 `node.words`, and 7 Actor `tell`s.
   - `{"changes":[...]}` SSE bridge + `{"after":id,"ms":ms[,"on":key]}` / `{"cancel":id}` timer bridge.
3. `AgentsHost` + `HostedProcess`:
   - 24 Agents-routed `post`s and 8 outbound frames (including binary `lines` body slicing via `at`), `routed` batch handoff to `ActorsHost`.
4. `LiveHost` (`#live` `ProgramShell`, `uncounted: true`):
   - 13 `call`s, 4 bare RPCs (`locate`, `page`, `state`, `tailRead`), 11 `tell`s, `station_sys` `fs.watch` `arm`/`disarm` with `.zst` fallback.
5. Unified `<data>/run/handover.json` write/read + legacy `whole-handover.json` / `adopted-runners.db` safe migration helper (retaining `adopted-runners.db` until all legacy-adopted runners exit).

### Track `W2-B2` Scope (`#jobs` + `#remote`)
1. `JobsHost` (`#jobs` `ProgramShell`):
   - 11 `call`s, 17 `node.*` RPCs, 10 `store.*` RPCs (with immediate `running.delete` on `jobEnded`), 2 `tell`s (`log`, `node.endGroup`), process-group `spawn`/`signal`/`grace`/`recordedGroups`/`keepClaims`.
2. `RemoteHost` (`#remote` `ProgramShell`):
   - 17 `call`s, 28 `node.*` RPCs, 6 `store.*` RPCs, 6 `tell`s (`log`, `trace`, `used`, `usedReady`, `writing`, `wrote`).
   - `sync.put` landing file (`<landing>/<id>.zst`, `O_NOFOLLOW`, `0600`, capped at `PACKED`) and `node.syncPacking`/`node.syncPut` bulk queue integration (replacing the removed `W2-D` dirsync track).
   - `writing`/`wrote` manifest write barriers and `bringBack` artifact download path.
