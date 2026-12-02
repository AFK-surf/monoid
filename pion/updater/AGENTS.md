# Working in `pion/updater` (for agents)

Standalone Pion workspace (`pion.toml`) for the unified, crash-safe desktop and station auto-updater (`stillfail-updater`).

## Boundaries

- Reuse `pion/station/TOOLCHAIN` and `pion/station/scripts/ensure-pionc.sh`. Never add a second toolchain pin.
- Keep `pion/updater/` independent of `libstillfail_shell.a`, SQLite, `pion/station-main/`, `pion/client-core/`, and `pion/app/`. Only depend on `pion/base/packages/base_codec` and locked `AFK-surf/pion-packages` crates (`base64`, `crypto`, `flate`).
- `packages/updater_core` is 100% pure Pion (zero `World`, zero `extern "C"`). All transactional invariants (monotone 64-bit build, never-GC last-known-good while `Swapping`/`Trial`/`RollingBack`, crash recovery, `bad_builds` anti-loop, `min_os` check, Ed25519 manifest verification, `SFDELTA1` apply) live here and are covered by deterministic unit tests.
- `packages/updater_sys` holds the minimal C11/ObjC OS shim (`flock`/Named Mutex, atomic durable file write, macOS APFS `renameatx_np(..., RENAME_SWAP)`, macOS `SecStaticCodeCheckValidity` + `LSMinimumSystemVersion` + `SecTranslocate` + quarantine strip, OS-native HTTPS Range download, detached process launch, persistent rotating `updater.log`). Never shell out with interpolated strings.
- `packages/updater_cli` builds the standalone `stillfail-updater` binary (`darwin-arm64`, `linux-x64`, `linux-arm64`, `win32-x64`), serving both macOS transactional bundle swap (`apply-mac`) and Windows/Linux immutable versioned slots + thin stub launch (`launch-slot`).

## Verification

- `sh pion/station/scripts/ensure-pionc.sh`
- `bash pion/updater/scripts/test.sh`
- `bash pion/updater/scripts/build.sh <target> <out>`
