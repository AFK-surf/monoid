# Working in `pion/sched` (for agents)

Monoid's scheduling core: one pure, deterministic decision (`chat_placement`, `turn_account_route`, `compute_task`)
over a `SchedulingPolicy` v1, the world and a request, with a white-box `DecisionTrace`. `packages/sched_core` is the
single source of truth every consumer (the Node and Pion stations, the client core, Monoid Hub, a Gleam port) calls or
matches; `packages/sched_cli` (`stillfail-sched`) is a thin native CLI over it.

## Rules

- `sched_core` is pure Pion on `pion/rules/packages/form` alone: no IO, clock, random number, global mutable state,
  `extern "C"`, `World`, script VM or Wasm runtime, so it compiles ahead of time for every target (iOS with no JIT
  included). Time is the input's `nowMs`; a weighted split hashes the request key with the input's `seed` (FNV-1a 32).
  Anything a host must plug in goes through `PluginHooks` (`decide_json_with_hooks`), never a new dependency.
- Constraints are the bounded CEL subset of `packages/sched_core/src/expr.pion` (length, node, depth and step bounds; no loops or
  recursion an expression can drive). Never add a construct that can run unbounded, and keep `validate_policy_json`
  refusing what it cannot check statically.
- Output is bytes other languages compare: every score part is rounded to 4 decimals, every list ordered by a fixed
  rule (score, then target id, then profile id, bytewise; a rule with `strictMeteredPriority` puts accounts paid
  for already first and metered ones by `priority` before the score), every refusal a stable code. Changing a code, a default
  weight, a field name or an order changes the contract: update `vectors/conformance.json` in the same change.
- `vectors/conformance.json` is the cross-language golden file. Each case keeps readable `assert`s beside its frozen
  `expect`; `stillfail-sched conformance <file> --update` rewrites `expect` from this build (review the diff, never
  update to make a failing assert pass). `packages/sched_core/conformance_vectors_test.pion` is generated from it:
  `stillfail-sched embed-vectors pion/sched/vectors/conformance.json > pion/sched/packages/sched_core/conformance_vectors_test.pion`.
- `project_world_json` is the one projection of stations' rows (the Pion station's directory, Monoid Hub's `describe`
  rows, the client core's) into the world a decision takes; every side calls it or matches `vectors/projection.json`
  byte for byte (`stillfail-sched projection <file> [--update]`, embedded as
  `packages/sched_core/projection_vectors_test.pion` by `embed-vectors`). A fact a station does not say stays
  unsaid (never a 0 turns, sessions or cap, never the station's egress group for an account), a delivery in flight
  is a turn and only `inflightNewSessions` a session, and an account is never made up wider than its own station: a
  missing `accountSummary` gets a host-only `legacy:` account only where the caller allows it, `[]` gets none. Which
  stations' accounts are all given is said (`fullAccountStations`), never guessed from a lent copy's host. A lent copy
  says `borrowedCopy: true` on itself and never runs on its host, whose own word says what it has.
- An `accountSummary` carries no profile id, so `accountPolicies` cannot reach its buckets here: the station folds
  the workspace's policy into each account (`apply_account_policy`) before it sums them, and the projection marks its
  buckets and `legacy:` accounts `summary: true`, which a decision never matches against `accountPolicies`.
- An account feeds a spillover reason only where it may run at all (`scope_blocker`: runtime, borrowed copy, NoBorrow,
  host gone, share scope, egress group): its refusals elsewhere are said in the trace (`note`), never counted. One
  that lends itself nowhere (no share scope) is judged only in a branch where its host is a live target and paired
  with that host alone, so pairing stays linear in the stations; a route moves a current account that may no longer
  run on its station for that, before its health.
- An account that lists no `models` runs any model but its `disabledModels`: a request for one of them is refused for
  its model (`MODEL_UNSUPPORTED`), before its sessions are read, so a full account never spills such a chat as
  capacity. The projection says a bucket's `disabledModels` in bytewise order, each once, and leaves out an empty list.
- Selectors fail closed and run as validation reads them: a share selector that names no label, expression or egress
  group, has a key validation does not know, an unknown operator or a value not a string selects no station.
- A policy record's canonical bytes, SHA-256, size bound and which of two stands are
  `packages/sched_core/src/policy_wire.pion`'s alone: stations, the client core and the Hub call or match it, never a
  copy of their own.
- Test data uses made-up people, stations and accounts (`lin@example.com`, `edge-east-1`, `prover-acct`), never real ones.
- No package calls `debug_assert`, which `pionc test --release` leaves out: tests check with `sched_must` (a `panic`).
- Use the pionc of `pion/app/TOOLCHAIN` (what `pion-ui.yml` runs); an older pionc may refuse `test --release`.

## Verify

- `pionc fmt --check pion/sched`
- `pionc check --json pion/sched`
- `pionc test --release --jobs 4 --json pion/sched`
- `pionc build --release --jobs 4 -p sched_cli -o /tmp/stillfail-sched pion/sched`, then
  `/tmp/stillfail-sched conformance pion/sched/vectors/conformance.json` and
  `/tmp/stillfail-sched embed-vectors pion/sched/vectors/conformance.json --check pion/sched/packages/sched_core/conformance_vectors_test.pion`,
  `/tmp/stillfail-sched projection pion/sched/vectors/projection.json` and
  `/tmp/stillfail-sched embed-vectors pion/sched/vectors/projection.json --check pion/sched/packages/sched_core/projection_vectors_test.pion`
