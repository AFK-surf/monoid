# Benchmarks

Six workloads in one plugin (`plugin/src/lib.pion`, built to `bench.wasm`), run by
three runners on the same machine with the same inner repeats and FNV-1a checksums:

| runner | what |
|---|---|
| `runner` (`wasm_vm_bench`) | `pion/wasm_vm`, fuel on or off |
| `viz_baseline` (`viz_bench`) | the old `viz_wasm_vm` (byte-for-byte copy, own workspace) |
| `wasmi_ref` | Rust `wasmi` 0.45, fuel on or off |

Workloads: `fib_rec` (`fib(30)`), `sieve_100k`, `sha256_64kb`, `json_filter_1k`
(parse 1000 records, filter, aggregate, buffers through `pion_plugin_alloc/free`),
`sched_score_100` (100 station/account candidates, tag match and weighted ranking),
`cold_instantiate` (compile + validate + instantiate + first call). `warm_instantiate`
(instantiate + first call from a `WasmModule` compiled once, as a host that caches
modules by hash does; the old VM has no compiled module to keep) is reported beside
them and stays out of the geometric means.

Pass marks: against the old `viz_wasm_vm` a 3.0x geometric mean; against `wasmi` 0.45
a 0.85x geometric mean (1.0x aimed for) and 0.65x for each workload; each workload's
absolute time at most 1.15x `wasmi`'s on the same machine and `.wasm`, judged with fuel on
(the production plugin configuration) on both sides.

```sh
eval "$(sh pion/station/scripts/ensure-pionc.sh --print-env)"
PION_WASM_OPT=/path/to/binaryen-version_125/bin/wasm-opt pionc build --release --target wasm32 --wasm-plugin pion/wasm_vm/bench/plugin -o pion/wasm_vm/bench/bench.wasm
pionc build --release -p wasm_vm_bench -o /tmp/vmbench pion/wasm_vm
(cd pion/wasm_vm/bench/viz_baseline && pionc build --release -p viz_bench -o /tmp/vizbench .)
cargo build --release --manifest-path pion/wasm_vm/bench/wasmi_ref/Cargo.toml
python3 pion/wasm_vm/bench/compare.py pion/wasm_vm/bench/bench.wasm /tmp/vmbench /tmp/vizbench <target>/release/wasm_vm_wasmi_ref 5
```

`compare.py` interleaves the runners round by round (so machine load hits all of
them), reports per-workload medians, the speedups (geometric means) and whether every
checksum equals `wasmi`'s. Run it on an idle machine.
