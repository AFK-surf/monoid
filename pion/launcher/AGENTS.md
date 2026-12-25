# Station launcher

- Keep this workspace standalone. Use the station TOOLCHAIN and scripts/ensure-pionc.sh. Pin only the same revision's std packages. Do not link the app shell, a station engine, or a network library.
- Share lifecycle and wire decisions in Pion. Keep native resources in their OS adapters. Keep carry data out of logs and files.
- A station's stall (exit 75), or a start past its deadline, is no crash: `stall.pion` counts it apart, and what it falls back to is held only until the release's Pion is tried again. Never restart without an end, and never clear an engine a person named (`config.json`, `STILLFAIL_STATION_ENGINE`). `stillfail engine` (`explain.pion`) says why; it reads only and names no path or account.
- Build the release launcher here. `launcher/src/renew.pion` (`front_generation`) is the single source of truth for the mesh front generation. Use STILLFAIL_LAUNCHER_TEST_BIN, STILLFAIL_LAUNCHER_TEST_RENEW_BIN and STILLFAIL_LAUNCHER_TEST_BIN_W for the black-box tests in `tests/blackbox`.
- Run pionc fmt --check, pionc check --json and pionc test --json here. Use bash scripts/build.sh TARGET for linux-x64, linux-arm64, darwin-arm64, win32-x64 or win32-arm64. Check both Windows executables together.
- Use bash scripts/test-unix.sh on Linux. Run signal tests only in a private PID namespace with its own procfs or a disposable dedicated runner. Never signal a PID or group ID below 2.
