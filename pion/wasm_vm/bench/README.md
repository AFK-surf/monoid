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
`compare.py` enforces the speed gate (`--min-geomean 0.65`, `--min-case 0.48`,
calibrated with `pion/station/TOOLCHAIN` `bec1de0f2d`
(`AFK-surf/pion` `#447`/`#482`/`#483`/`#502` threaded `Jjtbl` dispatch) and
`wasm_vm` 0.1.5 on Ryzen 7 PRO 8845HS: `0.99x` fuel / `0.97x` no-fuel geomean,
`0.72x` fuel / `0.71x` no-fuel min case on `sched_score_100`, `1.33x` on
`fib_rec`, `1.37x` on `cold_instantiate`, `18.0 KB/instance` incremental RSS;
M2 stretch targets are `0.95x` / `0.75x`): it exits `2` and prints every
failing workload or geometric mean.

In GitHub Actions CI (`.github/workflows/pion-wasm-vm.yml`, `timeout-minutes: 3`),
`compare_test.py` verifies the exit-code-2 gate logic on synthetic runners
(including a 100x slowdown, single-workload 2x regressions under `--case-floor`
and `--gate-mode`, and invalid/NaN timing rejection) and checks the real runner's
7 workload checksums against `expected.txt`; `compare.py` then runs:

1. A real interleaved 3-round (`--samples 3`) speed gate on `bench.wasm` against
   a cached `wasmi 2.0.5` reference runner with per-workload calibrated floors
   (`--case-floor` on `fib_rec`, `sieve_100k`, `sha256_64kb`, `cold_instantiate`,
   plus default `0.65x` geomean / `0.48x` per-case floor so any single-workload
   2x regression fails).
2. A second real interleaved 3-round (`--samples 3`) `--gate-mode` speed gate
   against `wasmi 2.0.5` covering `f64_100k` (100k IEEE-754 f64 + sqrt),
   `coremark_mix` (fixed-iteration CoreMark 4-algorithm kernel: CRC-16,
   linked-list sort, 16x16 matrix multiply, and 8-state FSM, compiled from
   `bench/gate_kernels`), and `hostcall_noop_200k` (`define_func_raw` vs
   `wasmi` `func_wrap`), with per-kernel ratio floors (`0.38x / 0.60x / 0.80x`)
   that catch a 2x regression on any kernel without wall-clock flakiness.
3. `vmbench gate-mem --require-rss` checking deterministic 20-instance
   incremental RSS (`<= 48 KiB/inst`, fail-closed on Linux) and post-lowering
   IR expansion ratio (`<= 2.6x` across the 62/67 functions / ~90% of code
   bytes exercised on `bench.wasm`).

Official >= 10 s CoreMark 1.0 scoring (20–25 s/run, whose built-in `>= 10 s`
auto-calibration returns `0.0` under shared-runner clock jitter) is run offline
on idle machines rather than inside the 3-minute CI job. For high-precision
benchmark numbers, run `compare.py` on an idle machine:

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
