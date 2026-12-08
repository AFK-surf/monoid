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

Pass marks: against `wasmi` 2.0.5 (`lazy-translation`, fuel on and fuel off),
`compare.py` enforces an idle-machine regression floor (`--min-geomean 0.18`,
`--min-case 0.09`, calibrated on Ryzen 7 PRO 8845HS with the repo's pinned
`pion/station/TOOLCHAIN` `d5c7e5fb84`, where `wasm_vm` 0.1.3 measures `0.26x`
fuel / `0.23x` no-fuel geomean and `0.12x` on `sieve_100k`, with
`cold_instantiate` 1.75x–1.99x faster than 0.1.1; higher speeds and the 17.4 KB
per-instance RSS require bumping `TOOLCHAIN` past `AFK-surf/pion` `#482`/`#483`
and landing Wave 2/3 toward the M1 `0.65x` / `0.48x` and M2 `0.95x` / `0.75x`
targets): it exits `2` and prints every failing workload or geometric mean.

In GitHub Actions CI (where wall-clock timing on shared runners is non-deterministic
and forbidden by repo policy), `compare_test.py` verifies the exit-code-2 gate logic
on synthetic runners (including a 100x slowdown) and checks the real runner's 7
workload checksums against `expected.txt`. Actual speed-gate runs are executed on an
idle machine with `compare.py`.

```sh
eval "$(sh pion/station/scripts/ensure-pionc.sh --print-env)"
PION_WASM_OPT=/path/to/binaryen-version_125/bin/wasm-opt pionc build --release --target wasm32 --wasm-plugin pion/wasm_vm/bench/plugin -o pion/wasm_vm/bench/bench.wasm
pionc build --release -p wasm_vm_bench -o /tmp/vmbench pion/wasm_vm
CARGO_TARGET_DIR=/tmp/wasmi_ref_target cargo build --release --manifest-path pion/wasm_vm/bench/wasmi_ref/Cargo.toml
python3 pion/wasm_vm/bench/compare.py pion/wasm_vm/bench/bench.wasm /tmp/vmbench /tmp/wasmi_ref_target/release/wasm_vm_wasmi_ref 7
```

`compare.py` interleaves the runners round by round (so machine load hits all of
them), reports per-workload medians, the speedups (geometric means) and whether every
checksum equals `wasmi`'s. Run it on an idle machine.
