# Benchmarks

Six workloads in one plugin (`plugin/src/lib.pion`, built to `bench.wasm`), run by
two runners on the same machine with the same inner repeats and FNV-1a checksums:

| runner | what |
|---|---|
| `runner` (`wasm_vm_bench`) | `pion/wasm_vm`, fuel on or off |
| `wasmi_ref` | Rust `wasmi` 2.0.5, fuel on or off, `lazy-translation` (default) or `eager` |

Workloads: `fib_rec` (`fib(30)`), `sieve_100k`, `sha256_64kb`, `json_filter_1k`
(parse 1000 records, filter, aggregate, buffers through `pion_plugin_alloc/free`),
`sched_score_100` (100 station/account candidates, tag match and weighted ranking),
`cold_instantiate` (compile + validate + instantiate + first call). `warm_instantiate`
(instantiate + first call from a `WasmModule` compiled once, as a host that caches
modules by hash does) is reported beside them and stays out of the geometric means.

`wasmi_ref` defaults to `lazy-translation` (bodies validated eagerly at compile time,
translated on first call), matching `pion/wasm_vm` 0.1.3+'s eager-validation + lazy
IR lowering. Pass `--wasmi-compilation eager` to compare against eager full-module
translation.

Pass marks: against `wasmi` 2.0.5 (fuel on and fuel off), M1 requires a `0.65x`
geometric mean (`0.95x` M2 target) and `0.48x` for each of the six workloads (`0.75x`
M2 target). `compare.py` enforces them (`--min-geomean`, `--min-case`): it exits `2`
and prints every failing workload or geometric mean. `compare_test.py` tests the
gate on synthetic runners (including a 100x regression) and verifies the real runner's
checksums against `expected.txt` in CI.

```sh
eval "$(sh pion/station/scripts/ensure-pionc.sh --print-env)"
PION_WASM_OPT=/path/to/binaryen-version_125/bin/wasm-opt pionc build --release --target wasm32 --wasm-plugin pion/wasm_vm/bench/plugin -o pion/wasm_vm/bench/bench.wasm
pionc build --release -p wasm_vm_bench -o /tmp/vmbench pion/wasm_vm
cargo build --release --manifest-path pion/wasm_vm/bench/wasmi_ref/Cargo.toml
python3 pion/wasm_vm/bench/compare.py pion/wasm_vm/bench/bench.wasm /tmp/vmbench pion/wasm_vm/bench/wasmi_ref/target/release/wasm_vm_wasmi_ref 7
```

`compare.py` interleaves the runners round by round (so machine load hits all of
them), reports per-workload medians, the speedups (geometric means) and whether every
checksum equals `wasmi`'s. Run it on an idle machine.
