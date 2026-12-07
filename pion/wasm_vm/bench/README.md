# Benchmarks

Six workloads in one plugin (`plugin/src/lib.pion`, built to `bench.wasm`), run by
two runners on the same machine with the same inner repeats and FNV-1a checksums:

| runner | what |
|---|---|
| `runner` (`wasm_vm_bench`) | `pion/wasm_vm`, fuel on or off |
| `wasmi_ref` | Rust `wasmi` 0.45, fuel on or off |

Workloads: `fib_rec` (`fib(30)`), `sieve_100k`, `sha256_64kb`, `json_filter_1k`
(parse 1000 records, filter, aggregate, buffers through `pion_plugin_alloc/free`),
`sched_score_100` (100 station/account candidates, tag match and weighted ranking),
`cold_instantiate` (compile + validate + instantiate + first call). `warm_instantiate`
(instantiate + first call from a `WasmModule` compiled once, as a host that caches
modules by hash does) is reported beside them and stays out of the geometric means.

Pass marks: against `wasmi` 0.45 a 0.85x geometric mean (1.0x aimed for) and 0.65x for each workload; each workload's
absolute time at most 1.15x `wasmi`'s on the same machine and `.wasm`, judged with fuel on
(the production plugin configuration) on both sides.

```sh
eval "$(sh pion/station/scripts/ensure-pionc.sh --print-env)"
PION_WASM_OPT=/path/to/binaryen-version_125/bin/wasm-opt pionc build --release --target wasm32 --wasm-plugin pion/wasm_vm/bench/plugin -o pion/wasm_vm/bench/bench.wasm
pionc build --release -p wasm_vm_bench -o /tmp/vmbench pion/wasm_vm
cargo build --release --manifest-path pion/wasm_vm/bench/wasmi_ref/Cargo.toml
python3 pion/wasm_vm/bench/compare.py pion/wasm_vm/bench/bench.wasm /tmp/vmbench <target>/release/wasm_vm_wasmi_ref 5
```

`compare.py` interleaves the runners round by round (so machine load hits all of
them), reports per-workload medians, the speedups (geometric means) and whether every
checksum equals `wasmi`'s. Run it on an idle machine.

The stack interpreter the app ran mini-programs on before this VM (`viz_wasm_vm`, once a
third runner here) is deleted. To measure against it again, check out `2b57f317ee` (the last
commit with `pion/wasm_vm/bench/viz_baseline` and the three-way `compare.py`, which `2bb00c0fbc`
brought in) and follow this file as it is there; its source is
`git show 2b57f317ee:pion/app/packages/sfbase/src/viz_wasm_vm.pion`.
