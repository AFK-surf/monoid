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
- Test data uses made-up people, stations and accounts (`lin@example.com`, `edge-east-1`, `prover-acct`), never real ones.
- No package calls `debug_assert`, which `pionc test --release` leaves out: tests check with `sched_must` (a `panic`).
- Use the pionc of `pion/app/TOOLCHAIN` (what `pion-ui.yml` runs); an older pionc may refuse `test --release`.

## Verify

- `pionc fmt --check pion/sched`
- `pionc check --json pion/sched`
- `pionc test --release --jobs 4 --json pion/sched`
- `pionc build --release --jobs 4 -p sched_cli -o /tmp/stillfail-sched pion/sched`, then
  `/tmp/stillfail-sched conformance pion/sched/vectors/conformance.json` and
  `/tmp/stillfail-sched embed-vectors pion/sched/vectors/conformance.json --check pion/sched/packages/sched_core/conformance_vectors_test.pion`
