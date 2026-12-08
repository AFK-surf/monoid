# Working in `pion/wasm_vm` (for agents)

Pure-Pion WebAssembly interpreter (Core 1.0 + sign-ext + sat-ftoi + bulk-memory): decode and validate, lower to a register IR, run it with fuel. It runs where JIT is not allowed (iOS), so it never maps executable memory.

## Boundaries

- Production code (`packages/wasm_vm`) is pure Pion: no `extern "C"`, no Node/JS, no Rust, no JIT or `PROT_EXEC`. `wasmi` lives only in `bench/wasmi_ref` as a same-machine reference and never becomes a dependency.
- It is the one Wasm interpreter of the repository: the app runs mini-programs and workspace plugins' views on it (`pion/app/packages/sfbase/src/viz_wasm_vm.pion` and `plugin_view_host.pion`, hosts over `packages/wasm_vm`'s API and nothing more), and no other decoder, validator or executor of Wasm is written beside it. `packages/wasm_vm` builds with the app's pionc (`pion/app/TOOLCHAIN`) as with this workspace's (`pion/station/TOOLCHAIN`), natively and for `wasm32`, and depends on nothing (no CI job runs its tests under the app's pionc: after a change to it or a bump of `pion/app/TOOLCHAIN`, run `pionc test --release --target wasm32 pion/wasm_vm/packages/wasm_vm` with that pionc); a change to it runs `pion-ui.yml` too and goes out with every app.
- Do not change `pion/station-host/` or `cloud/` from here.
- `tests/plugin_examples` (a package of its own, outside the workspace: it depends on `pion/plugin_sdk`'s harness, which depends on no engine) runs `pion/plugin_sdk`'s example plugins as their real modules on this VM; `pion-plugin-sdk.yml` runs it for a change to either side.

## Rules the code relies on

- The hot `match` in `exec.pion` must stay a QBE jump table: its scrutinee is a plain `Int` local, every arm a single integer literal (no `|`, no named constants) followed by a `// OP_NAME` comment that `ir_test.pion` holds equal to `ir.pion`. Ops that need large constants or rarely run (bit counts, floats, bulk memory, tables) go through `exec_cold`, so the loop keeps `pc`, `fp`, `mem`, `mem_len` and `fuel` in registers.
- Registers are 8-byte slots read and written through `ld`/`st` at absolute addresses (`ptr_read_f64` on a null base, which QBE inlines; `ptr_read_i64` is a runtime call). An i32/f32 register keeps its value in the low 32 bits with the upper bits unspecified: every i32 reader looks at 32 bits only, and `i64.extend_i32_s` must emit `EXT32_S`.
- A callee's frame starts at the caller's argument temps; its two link slots (return pc, caller fp) sit right after its parameters, and `RET_V` reads them before writing the result over register 0.
- Lazy operands (`local.get`, constants) never cross control flow: entering a block, loop or `if` materializes pending local reads.
- Compile paths allocate nothing per instruction: operands are stack indices, errors go to `FnState.err`/`Reader.err`, one `FnState` is reused for every function of a module, its stacks are capacity arrays with a height (`sp`, `cn`), and a last element goes with `truncate` (`pop` boxes it in an `Option`). In those paths a value an argument would compute by calling a method of the receiver is read into a local first: such an argument makes the call take a reference to the receiver.
- Every malformed or invalid module ends in `Err` from `compile`, never a panic (`fuzz_test.pion`).
- Errors keep the spec's stages: `malformed:` from decoding (it wins over a validation error found earlier: `skip_rest`), `invalid:` from validation, `unlinkable:` / `uninstantiable:` from `instantiate`; the spec runner checks the stage and the trap kind.
- Fuel bounds all work, not just instructions: bulk memory/table ops and `memory.grow` charge before they act, `ENTER` charges the locals it zeroes, a call into another instance runs on the caller's fuel and depth (`cross_call`) and a metered caller never enters unmetered code. `max_call_depth` counts Wasm frames and host re-entries alike, and nested host entries stop at 64 along a whole cross-instance chain (`reentry_left`, native stack). Every preset config starts with finite fuel.

## Fixtures

- `tests/spec/*.bin` come only from `tests/gen/wast2bundle.py` over the upstream commits in `tests/spec/SOURCES.md`; never edit them by hand.
- `bench/bench.wasm` and `tests/e2e/plugin.wasm` are the builds of their plugin sources through binaryen `version_125`'s `wasm-opt` (`PION_WASM_OPT`, commands in each source's head); CI fails when they differ, so a bump of `pion/station/TOOLCHAIN` rebuilds them in the same change. `tests/e2e/expected.txt` is `wasmi`'s transcript (`bench/wasmi_ref e2e`) and `bench/expected.txt` its workload checksums (`bench/README.md`); each changes only with its plugin.
- Performance claims come from `bench/compare.py` (interleaved runs, every checksum equal to `wasmi`'s, its speed gate) on an idle machine, never from a loaded one, and never from CI.

## Verify

- `pionc fmt --check pion/wasm_vm`
- `pionc check --json pion/wasm_vm`
- `pionc test --release pion/wasm_vm` (iterate with `--filter <name>`)
- `bash pion/wasm_vm/tests/plugin_examples/run.sh [<out>]` (the example plugins as modules)
- `bench/README.md` for the benchmark against `wasmi`
