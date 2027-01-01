# Working on pion/rules (for agents)

- Keep the lock and vault rules pure. Native and wasm32 use the same Pion packages without `World`.
  The pairing code (`packages/pair/AGENTS.md`) uses the crypto dependency pinned in `pion.lock`.
- `packages/usage_summary` shares the pure usage rollup between Station and Client Core. Pass calendar functions in from the caller.
- `packages/person_match` (only `base_codec`, zero `World`/IO, not in `wasm_entry`) shares `viewer_matches_person` across Station (`readops_core::is_mine`) and Client Core (`sync::viewer_matches_person`, `views::is_viewer_person`). Keep `is_xshare_starter_person` separate (never matches `email` alone).
- `packages/account_rules` (only `base_codec`, zero `World`/IO, not in `wasm_entry`) splits account/quota logic as follows: **Shared** (`stuck_reason`, `is_native_connect`, `is_request_body_too_large`, `credits_usable`/`overage_credits_json`, `scope_owned_by_model`, `window_reset_ms`, `window_effective_used_pct`, `quota_windows_used_max`, `quota_windows_within_limit`, `quota_exhausted`, `quota_refill_at`, `quota_left_percent`, `quota_fresh_or_reset`, `profile_runs_rank`, `profile_list_fit`, `profile_list_refill`, `local_usable_accounts`, `profile_check_fresh`; callers pass `quota_of` and `team_refuses`); **Station-only** (`ProfileQuota` parsing, `urgency`/pace weights, `room_to_move`, cooldown backoff, and `pick_profile` in `pion/station-main/packages/station_drivers/src/accounts.pion`; `agy_scope_for_model` in `pion/station-main/packages/station_drivers/src/accounts_scoped.pion`; live concurrency/lease/circuit failover in `pion/station-host/host_sessions/src/failover.pion`); **Client Core-only** (`quota_for` and UI formatting in `pion/client-core/packages/present/src/choose_models.pion`; reachability and dismissal persistence in `pion/client-core/packages/sync/src/cc_switch_station.pion`).
- Rebuild and commit the Wasm module and its runtime with `bash pion/rules/build.sh` when the rules change.
  Node preloads the compiled module at startup through `shared/rules-runtime.ts`. Workers pass a compiled module to
  `initWasm`. Keep file access and random calls out of Worker module evaluation. Instantiate only on first use.
- `wasm_entry`'s `rules_sha256_hex_into` writes directly into the freshly allocated, unshared linear-memory buffer of `Bytes::new(64).to_string()`; never pass a shared or immortal `String` to it.
- String ordering in `roster`, `chain`, and `supersedes` matches MoonBit's `String::compare` (UTF-16 length first, then UTF-16 code units); canonical JSON key ordering matches JS `Array.prototype.sort()` (lexicographical UTF-16 code units). Lone surrogates are preserved via WTF-8 in `form::Json`.
- Run `sh pion/rules/scripts/prove-lean.sh` from the repository root on x86-64 Linux with Bash, Python 3, Git,
  curl, GNU coreutils, tar, zstd and a C toolchain. The proofs go with one version of Pion's Lean
  translation, so `proofs/TOOLCHAIN` pins their compiler apart from the app's. To prepare just
  Lean and its libraries, run `bash pion/rules/scripts/prepare-lean.sh`. Keep the same absolute `RULES_LEAN_CACHE`
  for both commands. The default is `.deps` under `proofs/`. PionLean gives extracted code its meaning, so it comes
  from the same Pion commit as the compiler, and a new pin makes a new cache. Keep local proofs and extracted
  modules out of this cache.
- That Pion refuses `#verify`, which old releases of `pion-packages` still have. `prove-lean.sh` works on a copy of the
  workspaces, on the later releases in `proofs/DEPENDENCIES`. The check refuses a proved rule that uses a dependency's
  code, so what is proved holds for the versions that ship. When the client core moves a pin listed there, remove its line.
- `proofs/Models/` holds a hand-written pure model of each proved rule. The theorems in `proofs/RulesProofs/` are
  about the models. `proofs/Ref/` proves that each rule, as `pionc extract-lean` translates it on every run, does
  what its model does (`Px.<rule>.ref`, tactic `prefine`). `proofs/Reps/` says how the values lie in the heap.
  Change a rule and its model in the same commit. Never mark or rewrite Pion code to make a proof easier.
- Every definition in `proofs/Models/` needs its `Px.<rule>.ref`, or a theorem about it says nothing about the code:
  `scripts/check_lean.py` refuses a definition without one, and a `ref` that does not hold for all arguments (with
  `PionLean.Audit`, from Pion). It allows only `propext`, `Classical.choice` and `Quot.sound`, and forbids `sorry`,
  `admit`, `axiom`, `bv_decide` and `native_decide`. Compare the named cases in `proofs/Eval.lean` byte for byte with
  what the client core's compiler (`pion/app/TOOLCHAIN`) makes of the rules on the client core's own pins, which is
  what ships. Keep the workflow paths in sync with the proved Views sources.
- Keep the negative checks in `scripts/planted.py` tied to the theorem they test. Change one Pion expression
  in a copy and extract it again, or remove one fork premise and replay the theorem. Require the first error
  within that theorem. Broken imports, syntax errors and timeouts must fail the check.
- No package calls `debug_assert`, which `pionc test --release` leaves out whole (`pion/client-core/scripts/check-structure.mjs` refuses it here too): tests check with a `panic` of the file's own (`<package>_must`), and `pion-ui.yml` runs them as `--release` builds alone.

- `pion/rules/test/parity.test.mjs` calls every export of the Wasm and holds each fork world to the independent
  TypeScript models (`station/test/`), counting each export's calls so none goes unchecked. Run the parity and
  handle GC suites together.
- Unlike the TypeScript core's frozen rules that came before it, the Wasm runtime refuses any entry, body or record nested past 128 levels with
  `nesting too deep`, so hostile input cannot exhaust the Wasm stack. Count from the value itself, never the
  transport arrays around it, so every export accepts the same entries; Wasm's own 160 is only a stack guard.
- Cloud releases every temporary workspace lock state synchronously. Never release a state still used by a station.
  Only malformed stored JSON or an explicit rule error can invalidate a kept suffix. Propagate runtime failures.

## Wire format and trust

- Keep the rules in sync with the independent station models in `station/test/rules-fork-check.ts`.
  Update the Tamarin models in `protocol/` when signed messages change. Run `sh pion/rules/protocol/check.sh`,
  including the planted negative cases. Treat the cloud and other stations as untrusted.
- Hash the UTF-8 text `stillfail-lock/1` plus LF and canonical JSON of at, body, kind, prev, seq, v, ws.
  Exclude signatures and extra fields. Sign the domain tag, NUL and raw SHA-256 digest. Keep tags distinct
  (`stillfail-lock/1 sig`, `stillfail-lock-bind/1`, `stillfail-vault*/1`, `stillfail-rig-*/1`).
  Domain-separate every station signature from reset receipts (`stillfail-lock-reset-v1:<ws>:<station>:<genesis>:<at>`).
  Keep workspace statement bodies in the workspace. Personal logs contain only their commitments `ws {t,h}`.
- Choose forks by greater weight, then removal, then smaller signer tie (hash of parent, NUL, signer key),
  then smaller entry hash. Check every signature. Never let arrival order decide.
- A device's presence-protected key signs its personal log. Its current `sign_key` signs workspace records.
  Keep older signers for historical verification. Never substitute the personal key. Isolate collisions between
  members in `extra_devices`. Check every matching (sub, id) for admission, certificates, vaults and items.
- A linear chain follows each bound personal log. If missing, report its genesis in `needs` and grant that member
  no devices. Rebinding requires an app signer still live on the old log at replay or a valid recovery succession.
  Keep web removals effective across workspaces. Require all stations to support settings before writing them.
  Respect the build floors in `shared/moved-from.ts`.

## Handover and recovery

- D6 uses `state4_moved` and `roster_moved`. Carry chain facts the logs have yet to supply. A removal cancels
  the carried admit even without naming it. Readmission to the same log restores its carried facts.
- For a member with no binding, verify `bind` with their own carried app signer over the workspace, member,
  personal genesis and moved hash. A real admit takes precedence. A binding attacks another if it removed its signer.
  Use the grounded extension. Among accepted bindings choose the smallest signer key, then the smallest entry hash.
  Drop devices removed by any binding that is not out. Mutual removals leave the member unbound until readmitted.
- D7 (`rootOut`) treats the root person's membership as the implicit admit `~root`. Only an effective owner removal
  naming the root genesis cancels it. An undecided cycle cancels nothing. Require every station to serve `rootout`.
  The root log retains authority. Once out, carry nothing for its person. Real admits then bind them like any member.
  Follow the bound person's latest effective open, off and settings, falling back to the root log.
- `succeed {from, successor}` (moved and linear geneses) counts only from a log its person's effective admit names
  as owner now, not retired, while rooted and not off. It is a leaf: never in force nor another statement's `prev`
  (its own is a statement in force or none), so readers that know no `succeed` read the rest the same.
  `moved_return_ok` checks it; a keeper then pins the linear chain and never the moved genesis again.
- The per-workspace tag is SHA-256 of `stillfail-person-recovery-ws/1:<sub>:<ws>`. Pin one immutable recovery key
  per tag (64 tags maximum). Verify `stillfail-person-recovery-pub/1` over canonical `{v:1,sub,t,genesis,pub}`.
  Both logs must pin the same key. Check `stillfail-person-succeed/1` over `{v:1,sub,t,root,genesis}`
  for the old root and new genesis. A key on the new log alone proves nothing about the old one.
- Gate genesis recovery and terminal `chain.retire` on `person-retire`. Device retirement requires one device
  and has weight zero. Only the immutable genesis key (`stillfail-person-recovery-genesis/1`) authorizes recovery
  retirement. It dominates the whole DAG. Prefer greatest seq then smallest hash. Preserve revocations exactly.
  Retired logs grant no devices. Preserve historical device rebinds and respect the signed recovery successor.

- Run fast checks after any edit:
  - `pionc fmt --check pion/rules`
  - `pionc check --json pion/rules`
  - `pionc test --json pion/rules`
  - `sh pion/rules/scripts/prove-lean.sh`
  - `bash pion/rules/build.sh`
  - `node --test pion/rules/test/parity.test.mjs pion/rules/test/handle-gc.test.mjs`
