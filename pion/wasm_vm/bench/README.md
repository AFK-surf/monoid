# Benchmarks

Six workloads in one plugin (`plugin/src/lib.pion`, built to `bench.wasm`), run by
two runners on the same machine with the same inner repeats and FNV-1a checksums:

| runner | what |
|---|---|
| `runner` (`wasm_vm_bench`) | `pion/wasm_vm`, fuel on or off |
| `wasmi_ref` | Rust `wasmi` 1.1 (the latest 1.x), fuel on or off, eager or lazy translation |

Workloads: `fib_rec` (`fib(30)`), `sieve_100k`, `sha256_64kb`, `json_filter_1k`
(parse 1000 records, filter, aggregate, buffers through `pion_plugin_alloc/free`),
`sched_score_100` (100 station/account candidates, tag match and weighted ranking),
`cold_instantiate` (compile + validate + instantiate + first call). `warm_instantiate`
(instantiate + first call from a `WasmModule` compiled once, as a host that caches
modules by hash does) is reported beside them and stays out of the geometric means.

`wasmi_ref` translates every function body at compile time (`eager`, its fourth
argument's default), as `pion/wasm_vm` does. wasmi 1.x's own default,
`lazy-translation`, validates every body at compile time but translates one only when
it is first called, so its `cold_instantiate` translates 2 of the plugin's 67 bodies
(`ping` and the start function): `compare.py --wasmi-compilation lazy-translation`
reports against that, as a measure of a different amount of work.

Pass marks: against `wasmi` 1.x (eager) a 0.85x geometric mean (1.0x aimed for) and
0.65x for each workload, judged with fuel on (the production plugin configuration) and
with fuel off alike. `compare.py` enforces them (`--min-geomean`, `--min-case`): it exits
2 and names each workload or mean below its mark. Before wasmi 1.1 the reference was
wasmi 0.45 (eager by default too): `git show 9f3d7edf79:pion/wasm_vm/bench/wasmi_ref` for its runner.

```sh
eval "$(sh pion/station/scripts/ensure-pionc.sh --print-env)"
PION_WASM_OPT=/path/to/binaryen-version_125/bin/wasm-opt pionc build --release --target wasm32 --wasm-plugin pion/wasm_vm/bench/plugin -o pion/wasm_vm/bench/bench.wasm
pionc build --release -p wasm_vm_bench -o /tmp/vmbench pion/wasm_vm
cargo build --release --manifest-path pion/wasm_vm/bench/wasmi_ref/Cargo.toml
python3 pion/wasm_vm/bench/compare.py pion/wasm_vm/bench/bench.wasm /tmp/vmbench <target>/release/wasm_vm_wasmi_ref 7
```

`compare.py` interleaves the runners round by round (so machine load hits all of
them), reports per-workload medians, the speedups (geometric means), whether every
checksum equals `wasmi`'s, and the gate's verdict. Run it on an idle machine; CI never
times anything.

`compare_test.py` checks `compare.py` without timing: synthetic runners with fixed
medians (one 100 times slower than wasmi must fail the gate, one as fast must pass, a
checksum mismatch or a missing workload must fail), and, given the built runner and
`bench.wasm`, one sample of every workload with fuel on and off whose checksums must
equal `expected.txt` (`wasmi_ref bench.wasm fuel 1`, columns 1 and 4). CI
(`pion-wasm-vm.yml`) runs both.

The stack interpreter the app ran mini-programs on before this VM (`viz_wasm_vm`, once a
third runner here) is deleted. To measure against it again, check out `2b57f317ee` (the last
commit with `pion/wasm_vm/bench/viz_baseline` and the three-way `compare.py`, which `2bb00c0fbc`
brought in) and follow this file as it is there; its source is
`git show 2b57f317ee:pion/app/packages/sfbase/src/viz_wasm_vm.pion`.
