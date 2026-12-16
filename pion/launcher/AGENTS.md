# Station launcher

- Keep this workspace standalone. Use the station TOOLCHAIN and scripts/ensure-pionc.sh. Pin only the same revision's std packages. Do not link the app shell, a station engine, or a network library.
- Share lifecycle and wire decisions in Pion. Keep native resources in their OS adapters. Keep carry data out of logs and files.
- Build the release launcher here. Keep the Rust fallback in `station/native/launcher` in sync, including the front generation. Use STILLFAIL_LAUNCHER_TEST_BIN, STILLFAIL_LAUNCHER_TEST_RENEW_BIN and STILLFAIL_LAUNCHER_TEST_BIN_W for black-box tests.
- Run pionc fmt --check, pionc check --json and pionc test --json here. Use bash scripts/build.sh TARGET for linux-x64, linux-arm64, darwin-arm64, win32-x64 or win32-arm64. Check both Windows executables together.
- Use bash scripts/test-unix.sh on Linux. Run signal tests only in a private PID namespace with its own procfs or a disposable dedicated runner. Never signal a PID or group ID below 2.
- Keep `station/native/launcher` only for rollback. Remove it and the dual build after 7 stable days in production, no earlier than 2026-12-23.
