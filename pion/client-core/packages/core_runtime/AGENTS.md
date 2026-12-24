# Working in `pion/client-core/packages/core_runtime` (for agents)

- A speech-to-text provider run on this device (`plugin_stt_host.pion`, driven by `plugin_stt_device.pion` for
  `sync`'s `plugin.stt.device.*`) is checked as an app's plugin view is (its module hashed, its manifest cut to its
  grants, `provider.stt` held to what this core speaks, its alpha only with `plugins` on, the module audited) before it
  compiles, and reaches the network only through `SttNet` on this runtime's shell, every effect through
  `plugin_proto`'s `check_effect_with` with the person's own `NetOpts::local` ports (the prefs' `speechPorts`): never a
  loopback or private address they did not name, never a secret in the clear, nothing of the core's own blocking on an
  answer, and its timers fired on the runtime's clock, never a loop of its own. Its keys are this person's on this
  device: kept in the secure store (never asking the person) under names hashed of account, workspace, plugin and key,
  read into the session alone as it begins and never answered back but as whether one is kept.
- Each data directory `<dir>` is owned by one `core_runtime` at a time (`pion_core_dir_owner_lock_acquire`: a non-blocking `flock` / `LockFileEx` of `<dir>/.core.lock`). A second instance fails fast (`data_dir_locked`) without touching any database or blocking the worker thread. `<dir>/accounts` is the provider's sole persisted account source, written only by the atomic temp + `fsync` + `rename` + directory `fsync` path (`pion_core_accounts_write_atomic`) or removed by `pion_core_accounts_remove_atomic`, behind a startup `pion_core_accounts_sync_dir` fence, serialized by `AccountRefreshCoordinator`. Where the filesystem refuses every write, the live process closes the read gate at once and the cloud stays the authority on a cold restart; no second lease or marker file is layered on.
- `core_runtime` answers no protocol topic (`pion/client-core/packages/protocol/src/protocol.pion`) with a static placeholder: `pion/client-core/test/sfreplay-audit.test.mjs` holds the ledger's `static-stub` at 0 (`node pion/client-core/scripts/coverage-ledger.mjs` counts what is missing).
- A connection shares one bounded kept-value store between the router and the runtime topics. A first reply consumes the saved delta base. Tokens for objects identify a value in this connection's run.
- A `chat` made for the typed bus (`answer_chat_topic`'s `raw_md_bus`: the bus on and the subscription typed) carries each agent's kept Markdown JSON as a `Json::Str` in its tree's place, read by nothing on the way and crossing as `core_bus` `RawJson`. Whatever says such a value as JSON reads the trees back first (`bus_out.pion` `materialize_raw_md`), and nothing else reads its `md`.
- `core_runtime` holds the app's subscriptions itself: a change `sync` tells only through `self.router` reaches none of them, so it is also handed to the runtime's drain (a `take_*` it reads) and said with `emit_topic_refresh`. Whatever changes which database is mounted says again every topic read of it (`emit_account_switch_refresh`).

- Whether this device sends reports is asked only of `consent()` (`sync`'s `reports_consent.pion`), never of a prefs
  copy or `client.reports`: while it is not known, what is recorded and counted is held in memory, for however long.
  Every write of `device/prefs` goes through `DeviceWrites::queue_prefs`, which says while it is undecided
  (`reportsUndecided`), so a restart never takes a record written early for the person's choice.
  An account's prefs that cannot be read are never taken as not off: meanwhile a write of the prefs is refused before
  anything is written (`commit_prefs_doc`), what the app said of itself waits for the next write, and a chat opened is
  not noted as the last one. The person's own off is held to at once, whatever refused its write.

## Authorization and what is kept

- `sensitive` topics (`pion/client-core/packages/protocol/src/topic_policy.pion`, the one source of them and of the
  device-global topics) are never kept, shown kept, lasting, asked `have`, answered `same` or `from` a kept value,
  whatever else asks. What is kept of `profiles`, `station` and `stationPart` (`part` "profiles", or none named) is
  cleaned first (`sanitize_kept_value`): no `machineLogins`, `logins`, `manages`, nor an active `profiles[].login`.
- `authGen` (by account and workspace, `sync`'s `auth_cap.pion`) and the independent `vaultGen` advance strictly
  monotonically, and only on a real authorization or lock change: never on a routine workspace switch or a cold
  start's unknown becoming known. A producer writing back to the store or a page takes the topic's generation before
  its I/O and drops a write-back made stale meanwhile.
- A protected write's `CallAuth` is checked against the targets it resolves to on a handshaked connection at ingress,
  before its first dispatch or any fan-out across slots (`admit_call`, `verify_call_auth`; `client.syncAuth` turns it
  on), not only after a wait; one that fails is answered with its refusal and never sent.

## Verify

- A `pion_core_e2e_*` hook `core_runtime` declares is defined in `core_runtime_bridge.c` (its `#ifndef PION_CORE_E2E_HOOKS` block), `core_runtime_test_host.c`, `core_secure_e2e.c` and the hooks the live contract and `pion/station-host/tests/e2e/core-station-harness.ts` write, or their links fail.
- After changing `core_runtime`'s cloud or account flows: `sh pion/client-core/packages/core_runtime/run_e2e.sh` (not in CI; needs `libstillfail_shell`). Its natives have C tests beside them in `native/` and `pion/client-core/packages/core_abi/native/core_abi_test.c` (`scripts/side.sh core-abi`); `core_secure_win_test.c` runs in `pion-ui.yml`'s `pion-app-host-windows-arm64`.
