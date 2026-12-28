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
- A plugin view's requests and sign-ins (`plugin_view_net.pion`, for `sync`'s `plugin.view.*`) are held to the manifest
  cut to its grants again here, whatever the app's view host let through, and each redirect to the address rules anew,
  the token never going to another host. A sign-in's token is this person's on this device: kept in the secure store
  under a name hashed of account, workspace, plugin and key, never answered, logged or said in an error, an answer that
  echoes any token of its plugin withheld; with no secure store it is held in memory for the run and never written. One sign-in is refreshed
  once at a time and the new token is kept before it is used, as a refresh token works once. Only the site's explicit
  refusal clears it: no network, a 5xx or a 429 leaves it. It is bound to the manifest's client id and addresses, and
  to what the plugin could reach and asked for as the person signed in (`http.outbound`, cut to its grants; `scopes`):
  one of them changed, or a plugin that reaches further or asks for more, asks the person again. It goes with the
  account, the workspace and the plugin (never on the word of a registry older than its last write), and a deletion that
  failed stays owed.
- A plugin with a view carried built in (`builtin_view_of`) is a standard module and its committed manifest, held to its
  example by `pion/plugin_sdk/scripts/check-app-fixture.py` and run under the same checks as an installed one, never a way
  round them. Its sign-ins are kept under the workspace `builtin`: the person's in every workspace, so no workspace left
  and no registry read clears them, only its own sign-out and the account's. A browser's core carries none
  (`builtin_view_web.pion`).
- Each data directory `<dir>` is owned by one `core_runtime` at a time (`pion_core_dir_owner_lock_acquire`: a non-blocking `flock` / `LockFileEx` of `<dir>/.core.lock`). A second instance fails fast (`data_dir_locked`) without touching any database or blocking the worker thread. `<dir>/accounts` is the provider's sole persisted account source, written only by the atomic temp + `fsync` + `rename` + directory `fsync` path (`pion_core_accounts_write_atomic`) or removed by `pion_core_accounts_remove_atomic`, behind a startup `pion_core_accounts_sync_dir` fence, serialized by `AccountRefreshCoordinator`. Where the filesystem refuses every write, the live process closes the read gate at once and the cloud stays the authority on a cold restart; no second lease or marker file is layered on.
- `core_runtime` starts `bootstrap_secure_v2` (from `secure_v2.pion` / `secure.pion`) after `shell_native::open` and strictly before `accounts`, DB open, `boot_reads`, `pair_mesh`, or `DeviceIdentity`. On Apple and Linux (`pion_core_secure_v2_mode() == 1`), `<data>/secure/v2/install` is written first (`stage`: `init_fresh` | `init_migrating` | `ready` | `migrating`, preserving `legacy_path` across moves) pinning a random 128-bit `install_id` and `backend`; slots are ChaCha20-Poly1305 `SFV2` envelopes (with `pub_key` bound via AAD for Ed25519 signers and both 32B and 96B hybrid `vault-box` keys, readable prompt-free via `v2_peek_pub_key`) under a single KEK keyed by `install_id`. Corrupt metadata/envelopes, missing/locked KEK, backend mismatch (including Linux `.kr` with offline Secret Service), or copied directories fail closed across all account slots (surfaced first in `lock`'s `me.stateText` with retry via `lock.confirmSigner` for retryable faults) and never mint a replacement identity or dual-write legacy names.
- This device's keys are read whole and told once (`device_identity_publish.pion`): `read_device_identity` tells no core before every read answered, then `publish_identity` tells every slot the keys, every slot the fault, that the keys are read, and one look for a shared key to replace, in that order. A slot mounted meanwhile is told only that they are being read. Nothing else tells a core its keys or that a fault is gone: a core told part of a reading replaces a key or refuses on it. The exceptions tell at once, as their core needs the key before it goes on: a signing key made, the next key made ready, promoted or read again. What nothing waits on (a key found again, the mesh's id) is left to the reading's end.
- A reading ends with its bootstrap: one run again voids every reading before it (`bootstrap_ended`, the only place its end is acted on, whoever ran it). Come up, a new reading takes over who waited; failed, they are answered by the fault at once. A session closed ends its reading too, so nothing is left loading; a pairing that waited for the keys is closed, never served then. An account signed out beside the primary lets go of the pairings that waited in its slot the same way, the reading going on for the others.
- A read that failed for a while becomes `secure_io_retry` where it fails (`read_fault`), its words in the log alone, a named code kept. K2's failure disables K2 alone, the retired key's that one. The id of the person's key unread for a while is still the device's fault: it is kept in the same storage as the others, and to stop and read again is steadier than to go on with part of it.
- `SecureV2State.fault` is the whole store's (its KEK, manifest, device). One key damaged is that key's alone: K1's shows its card and stops the replacement of a shared key (`on_signer_damage`), is never written over, and leaves the person's and the vault's keys readable.
- A lock names the next key only once `ensure_next_signer_k` said its slot keeps it, whoever writes the entry: a key only in memory is lost with the run, and the device with it. The one in hand is sealed again where the slot has none, never replaced where the slot cannot be read or keeps another. Another is drawn only where none is kept nor in hand and the device is sure of itself.
- Whatever takes the place of the signing key in use retires that one first: sealed as `lock-signer-prev`, read back the same, only then replaced (`device_identity_retired.pion`). Where the slot or this run's memory holds another key a lock may still name, or the slot cannot be read, neither is written; one in memory whose slot is gone is sealed there again, the replacement refused all the same. One equal to the key in use is none: the replacement was cut short, and is done whole the next time. The storage from before never puts the retired key back over the one in use, nor any while that slot is not read.
- The first device id a run verifies stays that run's (`run_device_id`): a retry that finds another valid identity on disk, or none, is refused before anything is written (the directory only read until its device is known), told or handed out. Only a start of the app lets go of it.
- `core_runtime` answers no protocol topic (`pion/client-core/packages/protocol/src/protocol.pion`) with a static placeholder: `pion/client-core/test/sfreplay-audit.test.mjs` holds the ledger's `static-stub` at 0 (`node pion/client-core/scripts/coverage-ledger.mjs` counts what is missing).
- A connection shares one bounded kept-value store between the router and the runtime topics. A first reply consumes the saved delta base. Tokens for objects identify a value in this connection's run.
- A `chat` is built directly as `core_bus::TypedChatView` (`answer_chat_topic` -> `CoreEvent::View`), carrying cloud messages' kept Markdown JSON verbatim in `TypedMd.raw`. On the native bus (`typed_sub` and bus on) it crosses as `CoreFrameKind::Typed` with zero JSON; off-bus/wire hosts convert incrementally via `bus_out.pion` `chat_wire_json` (reusing unchanged message JSON objects by `physical_equal` on `sub.chat_wire_msgs`) and emit `CoreEvent::Delta` through `protocol::diff` / `protocol::larger_than`.
- A chat list said again gives way part way through to a chat being opened alone (`opening_waits`: `core_pion.c` counts
  its `subscribe`), never to words typed or sent, and is made to its end after `LIST_GIVES_MOST` times or
  `LIST_GIVES_US` in a row. One that stopped is no list: nothing of it is said or kept but the rows made, and every row
  or station it took as changed is owed again beside what changed meanwhile (`sync`'s `cc_chats_give_way.pion`). A step
  added to the list's making that grows with the chats asks `RowsMemo::stops` as it goes, reads the database only
  through `RowsMemo::reading`, and keeps nothing outside the list being made of a read that failed.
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
