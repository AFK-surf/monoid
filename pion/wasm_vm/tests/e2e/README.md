# End-to-end parity

`plugin/` is a real `--wasm-plugin` build (`plugin.wasm`) with host imports
(`host.log`, `host.kv_get` re-entering `pion_plugin_alloc`, `host.add64`), plugin-ABI
buffers, `Map`/`String`/`Bytes`/SHA-256, out-of-bounds and panic traps, an endless loop
and deep recursion. `expected.txt` is the transcript `wasmi` 0.45 prints for it
(`wasm_vm_wasmi_ref e2e tests/e2e/plugin.wasm`); `packages/wasm_vm/src/e2e_test.pion`
replays the same calls on `pion/wasm_vm` and requires the same bytes.
