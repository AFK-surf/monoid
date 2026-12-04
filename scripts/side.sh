#!/bin/sh
# The side run (docs/development.md, "Tests"): the tests CI does not run because they are not the same every run (real
# time, real processes and sockets, networks made up at random), run every few hours, blocking nothing. A failure here
# is for an agent to reproduce as a test CI runs, one that fails the same way every time, and to fix; one it cannot
# reproduce is let be.
#
#   sh scripts/side.sh           every part's
#   sh scripts/side.sh core-ts   one part's
set -u
cd "$(dirname "$0")/.."
parts=${*:-core-ts station station-pion pion-scale rust cloud}
status=0
for part in $parts; do
  echo "· side: $part"
  case $part in
    # The mesh on the real addon and iroh-relay (side/mesh-real.test.ts), and on simulated networks made up at random
    # (side/mesh-explore.test.ts, SIM_EXPLORE of them); a new device approved face to face over two real endpoints
    # (side/lock-pair-iroh.test.ts).
    core-ts) (cd client/core-ts && pnpm side) || status=1 ;;
    # Real browser/WASM mesh, on a machine with Chrome (CHROME_BIN can name it).
    browser-mesh) (cd client/core-ts && pnpm side:browser) || status=1 ;;
    # The station's of real processes and the file system as they take their time (station/side): a lock across
    # processes, logs followed by fs.watch, two endpoints on one station's key at a real iroh-relay, and iOS Simulators.
    # The full Pion station E2E and scale files run separately under `station-pion` and `pion-scale` below so side-mac stays within its budget.
    # Keep the native parts list in sync with `station/package.json` `test:side`.
    station) (
      cd station
      # Non-screen side tests each use isolated temp dirs and ephemeral ports, so run them concurrently
      # to keep `side-mac` well under its 10-minute budget even when iOS Simulator rendering spikes under load;
      # keep `side/screen-*.test.ts` serial because they share `SIM_SHARED_UDID`, `SIM_DUO_UDID`, and the desktop screen.
      node ../scripts/native.ts run mesh runner archive-rs pion-reader iroh-relay mesh-relay -- sh -c '
        rc=0
        set --
        for f in side/*.test.ts; do
          case $f in side/pion-station-*.test.ts|side/pion-scale-gate.test.ts|side/screen-*.test.ts) ;; *) set -- "$@" "$f" ;; esac
        done
        if [ $# -gt 0 ]; then
          node --import ./test/setup-env.mjs --test --test-concurrency="${STILLFAIL_SIDE_STATION_JOBS:-4}" "$@" || rc=1
        fi
        set --
        for f in side/screen-*.test.ts; do
          [ -e "$f" ] && set -- "$@" "$f"
        done
        if [ $# -gt 0 ]; then
          node --import ./test/setup-env.mjs --test --test-concurrency=1 "$@" || rc=1
        fi
        exit $rc
      '
    ) || status=1 ;;
    # The full Pion station's real-machine E2E suite (station/side/pion-station-*.test.ts), using the prebuilt
    # `station-pion` and `pion-reader` binaries via scripts/native.ts instead of resolving/building per test file.
    # Run up to 3 independent files in parallel (each uses its own mkdtempSync dir and ephemeral ports; Node sorts
    # test files alphabetically) so macOS and 4-vCPU Linux stay well under the 5-minute cap.
    station-pion) (
      cd station && node ../scripts/native.ts run mesh runner archive-rs pion-reader launcher station-pion -- \
        node --import ./test/setup-env.mjs --test --test-concurrency="${STILLFAIL_SIDE_PION_JOBS:-3}" side/pion-station-*.test.ts
    ) || status=1 ;;
    # G4 20k-chunk / 5k-file scale latency gate (Node baseline vs Pion), isolated from parallel E2E workers and
    # iOS Simulators so latency budgets measure real contention rather than sibling jobs, using prebuilt
    # `station-pion`, `pion-reader`, `launcher`, and `runner` binaries via scripts/native.ts.
    pion-scale) (
      cd station && node ../scripts/native.ts run mesh runner archive-rs pion-reader launcher station-pion -- \
        node --import ./test/setup-env.mjs --test --test-concurrency=1 side/pion-scale-gate.test.ts
    ) || status=1 ;;
    # The native parts' tests of real processes' timing (#[ignore = "side: …"]): a handover with no gap on real ports,
    # restarts' backoff, a signal that leaves a grandchild be, and live-binary rescue chaos recovery.
    rust) for crate in launcher runner rescue; do (cd station/native/$crate && cargo test --locked -- --ignored) || status=1; done ;;
    # The Linux screen helper on a private Xvfb display. SCREEN_BIN names a built stillfail-screen-linux binary.
    x11-keys) python3 station/side/x11-key-leases.py || status=1 ;;
    # A self-hosted cloud on workerd (cloud/side): built, signing people in through an SMTP relay and an OpenID provider of
    # the test's own, over real sockets with a CA of its own.
    cloud) (cd cloud && pnpm side) || status=1 ;;
    *) echo "no side part $part"; status=1 ;;
  esac
done
exit $status
