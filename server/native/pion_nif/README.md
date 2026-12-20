# Isolated Pion NIF PoC (`server/native/pion_nif/`)

This directory is an isolated proof of concept evaluating direct Pion-to-BEAM NIF
integration. It is **not** wired into the production Org control-plane request path.

## Production Decision: Erlang Port

Production keeps the supervised Erlang Port (`monoid_port_ffi.erl` + `server/pion_helper/`):
- A Pion panic, abort, or native memory fault inside a NIF terminates the entire BEAM VM.
- Over `{packet, 4}` stdio Port, a child crash, truncated frame, hang, or stale frame is
  contained to the child OS process, answered honestly (`port_exited` / `504 outcome_unknown`),
  and cleanly restarted for the next request.

## Verified PoC Results (`pvg-office-1`, OTP 29.1.2 + `beamc v2026.12.18`)

- Compiler flags: `#![no_io]`, `#any_thread` on zero-arg `extern "C"` exports reading/writing
  `_Thread_local` C staging slots (so no Pion RC/Ptr crosses threads; `pion_enter_mt()` called
  once in `nif_load`).
- Artifacts verified: `--emit-staticlib` (`libpion_nif_core.a`) and `--emit-cdylib` (`libpion_nif_core.so`).
- Dirty CPU scheduler flag: `ERL_NIF_DIRTY_JOB_CPU_BOUND`.
- Concurrent fuzz (`workers=8`, `iters=250`, `total=2000`):
  - OTP 29 (`+S 4:4 +SDcpu 4:4`, dynamic `.so`): `NIF_FUZZ_OK workers=8 iters=250 total=2000`
  - `beamc` (dynamic `.so`): `NIF_FUZZ_OK workers=8 iters=250 total=2000`
  - `beamc` (static `.a` via `--link-extra`): `NIF_FUZZ_OK workers=8 iters=250 total=2000`
- Zero panics observed in fuzzing; however, arbitrary Pion aborts cannot be statically ruled
  out inside the VM address space, so production remains on Erlang Port.
