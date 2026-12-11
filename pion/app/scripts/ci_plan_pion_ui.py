#!/usr/bin/env python3
"""Path-based planner for `.github/workflows/pion-ui.yml`.

Given newline-separated changed repo-relative paths on stdin (or `--all` for
`refs/heads/main`, `workflow_dispatch`, `workflow_call`, or git diff errors),
emits `key=true|false` lines for `GITHUB_OUTPUT`:

  ui_check             pion-ui-check (static gates incl. the three-way shell contract, pionc check, pion/ui + core app
                       tests + sf motion, wasm32)
  ui_suites            9 pure-UI/app Linux test/build jobs (no pion/client-core, base or rules; the plugins' protocol and
                       registry, which settings links, are theirs)
  host                 pion-app-host-build (Linux sffilm + stillfail_host + stillfail_host_ts + stillfail_host_dual link +
                       Android arm64)
  host_win             pion-app-host-windows + pion-app-host-windows-arm64 (stillfail_host + x64 TS UI link + the
                       dual-core switch's and host's C)
  ui_win               pion-app-ui-windows-arm64 (STILLFAIL_CORE=ts ARM64 UI link; no client-core/base/rules, the plugins'
                       protocol and registry as ui_suites)
  client_core_test     pion-client-core-test (pion/client-core, pion/rules, pion/sched + what sched_plugin links, schema/perf/math-font parity)
  client_core_contract pion-client-core-contract (live contract against cloud/src and station/src; both cores fed one station)
  fullstack            pion-app-sfapp-smoke's full-stack step (`pion/fullstack`: the app over the real core
                       over the station's own store and reads), run where any of them changes

Fail-open: `--all` sets every output to `true`. On branch pushes, any change to
the workflow file or shared Pion toolchain bootstrap scripts also sets all
outputs to `true`.
"""
from __future__ import annotations

import argparse
import sys

ALL_KEYS = (
    "ui_check",
    "ui_suites",
    "host",
    "host_win",
    "ui_win",
    "client_core_test",
    "client_core_contract",
    "fullstack",
)

ALL_TRIGGER_EXACT = frozenset({
    ".github/workflows/pion-ui.yml",
    "pion/app/TOOLCHAIN",
    "pion/app/TOOLCHAIN_SEED",
    "pion/app/scripts/check-toolchain.sh",
    "pion/app/scripts/ci_build_pion_toolchain.sh",
    "pion/app/scripts/ci_plan_pion_ui.py",
})

SCHED_INPUTS = ("pion/sched/",)

# (the plugins' registry and protocol: the client core's sync links them, so the app, its hosts and the core's tests
# do too, as pion/sched's sched_plugin does)
CLIENT_CORE_PREFIXES = (
    "pion/client-core/",
    "pion/base/",
    "pion/rules/",
    "pion/plugin_registry/packages/plugin_registry/",
    "pion/plugin_sdk/packages/plugin_proto/",
)

# (the app's recorded sessions: `pion/client-core/test/sfreplay-audit.test.mjs` replays them through both cores)
APP_RECORDINGS = (
    "pion/app/e2e/traces/",
    "pion/app/e2e/tapes/",
)

# (the full-stack test (`pion/fullstack`) and the station's store and reads it runs the app over)
FULLSTACK_PREFIXES = (
    "pion/fullstack/",
    "pion/station/packages/",
    "pion/station-main/packages/station_store/",
    "pion/station-main/packages/station_ops/",
    "pion/station-main/packages/station_common/",
    "pion/station-main/packages/station_sys/",
)

# (what of them the app's settings links itself, whatever the core: a plugin ask's card works out what a plugin may do)
APP_PLUGIN_PREFIXES = (
    "pion/plugin_registry/packages/plugin_registry/",
    "pion/plugin_sdk/packages/plugin_proto/",
)

CONTRACT_PREFIXES = (
    "cloud/src/",
    "station/src/api/",
    "client/core-ts/src/station/",
    # (the TypeScript core's own database layer, which writes and reads the account databases the cross-core test
    # opens: `pion/client-core/test/ts-account-db.mjs`)
    "client/core-ts/src/db/",
    # (the TypeScript core whole, its tests' station and what it reads beside it: both cores fed one station in
    # `pion/client-core/test/parity-stateful.test.mjs`)
    "client/core-ts/src/",
    "client/i18n/",
    "shared/",
    "rules/js/",
)

CONTRACT_EXACT = frozenset({
    "client/core-ts/test/station-fixture.ts",
    "client/core-ts/test/helpers.ts",
    "client/core-ts/test/views-rig.ts",
    "client/core-ts/package.json",
    "client/core-ts/pnpm-lock.yaml",
    "station/src/agents/runtime.ts",
    "station/src/read/runtime-view.ts",
    "station/test/fixtures/vault-vectors.json",
    "pion/station-host/host_sessions/src/runtime_compat.pion",
    "pion/station-host/host_sessions/src/plugins_door.pion",
    "pion/station-host/host_plugins/src/install.pion",
    "pion/station-host/host_plugins/src/asks.pion",
    "client/core-ts/src/titles.ts",
    "client/core-ts/src/util.ts",
    "client/core-ts/src/whitespace.ts",
    "client/core-ts/src/work.ts",
    # (the TypeScript core's plugin module request, pinned beside the Pion core's)
    "client/core-ts/src/views/plugin-module.ts",
})


def plan_paths(paths: list[str], force_all: bool = False) -> dict[str, bool]:
    if force_all:
        return {k: True for k in ALL_KEYS}

    out = {k: False for k in ALL_KEYS}
    for raw in paths:
        p = raw.strip()
        if not p:
            continue

        if p in ALL_TRIGGER_EXACT:
            return {k: True for k in ALL_KEYS}

        if p.startswith("pion/ui/packages/sf_assets_data/"):
            out["ui_check"] = True
            out["ui_suites"] = True
            out["host"] = True
            out["host_win"] = True
            out["ui_win"] = True
            out["client_core_test"] = True
        elif p.startswith("pion/app/android/"):
            out["host"] = True
        elif p == "pion/app/scripts/check-android-java.py":
            out["ui_check"] = True
            out["host"] = True
        elif p == "pion/app/scripts/test_check_android_java.py":
            out["ui_check"] = True
        elif p in (
            "pion/app/scripts/prune_pion_git_cache.py",
            "pion/app/scripts/test_prune_pion_git_cache.py",
        ):
            out["ui_check"] = True
        elif p in (
            "pion/app/scripts/ui-motion-weights.json",
            "pion/app/scripts/pages-motion-weights.json",
            "pion/app/scripts/replay-motion-weights.json",
        ):
            out["ui_check"] = True
            out["ui_suites"] = True
        elif p.startswith(("pion/ui/", "pion/app/")):
            # (the Wasm VM mini-programs run on is pion-packages' `wasm_vm`, pinned by pion/app's pion.toml and
            # pion.lock; pion/wasm_vm, its spec runner, benches and fixtures, is pion-wasm-vm.yml's alone)
            out["ui_check"] = True
            out["ui_suites"] = True
            out["host"] = True
            out["host_win"] = True
            out["ui_win"] = True
            if p.startswith(APP_RECORDINGS):
                # (the app's recordings, which `sfreplay-audit` replays through both cores in the contract job)
                out["client_core_contract"] = True
        elif p.startswith("pion/client-core/test/"):
            out["client_core_test"] = True
            out["client_core_contract"] = True
            if p == "pion/client-core/test/shell-contract-parity.test.mjs":
                out["ui_check"] = True
        elif p.startswith("pion/station/packages/sqlite_ffi/"):
            # (linked by parity_cli/sqlite_shell in client_core_test/client_core_contract and by pion/fullstack, not the app or hosts)
            out["client_core_test"] = True
            out["client_core_contract"] = True
        elif p.startswith(CLIENT_CORE_PREFIXES):
            out["ui_check"] = True
            out["host"] = True
            out["host_win"] = True
            out["client_core_test"] = True
            out["client_core_contract"] = True
            if p.startswith(APP_PLUGIN_PREFIXES):
                out["ui_suites"] = True
                out["ui_win"] = True
        elif p.startswith(SCHED_INPUTS) or p == "pion/plugin_sdk/examples/sched_vn_affinity/manifest.json":
            # (the scheduler's own workspace, and what its sched_plugin links and loads beside pion/wasm_vm, above:
            # no UI, host or contract depends on them)
            out["client_core_test"] = True
        elif p.startswith("client/hermes-host/"):
            out["ui_check"] = True
            out["host"] = True
            out["host_win"] = True
            out["ui_win"] = True
            out["client_core_contract"] = True
        elif p == "bin/stillfail.ps1" or p == ".github/test_win_warm.py":
            out["ui_check"] = True
        elif p == ".github/win-warm.py":
            out["ui_check"] = True
            out["host_win"] = True
            out["ui_win"] = True
        elif p.startswith(".github/actions/apt/"):
            out["host"] = True
        elif p.startswith(".github/actions/node/"):
            out["client_core_test"] = True
            out["client_core_contract"] = True
        elif p.startswith("client/shell/src/") or p == "client/core-ts/src/hosts/bridge.ts":
            # (the shell's ops and the TypeScript core's calls of them: pion-ui-check's three-way shell contract,
            # `pion/client-core/test/shell-contract-parity.test.mjs`, beside net_ops.pion's own core changes above)
            out["ui_check"] = True
            if p.startswith("client/core-ts/src/"):
                out["client_core_test"] = True
        elif p == "scripts/native.ts":
            out["client_core_contract"] = True
        elif p.startswith(("client/core-ts/src/", "client/i18n/")):
            out["client_core_test"] = True

        if (
            p.startswith(("pion/ui/packages/", "pion/app/packages/"))
            or p in ("pion/app/pion.toml", "pion/app/pion.lock")
            or (p.startswith(CLIENT_CORE_PREFIXES) and not p.startswith("pion/client-core/test/"))
            or p.startswith(FULLSTACK_PREFIXES)
        ):
            out["fullstack"] = True

        if p == ".node-version":
            out["client_core_test"] = True
            out["client_core_contract"] = True
        elif p.startswith(CONTRACT_PREFIXES) or p in CONTRACT_EXACT:
            out["client_core_contract"] = True

    return out


def read_paths_from_stream(nul: bool) -> list[str]:
    if nul:
        raw = sys.stdin.buffer.read()
        return [part.decode("utf-8", errors="surrogateescape") for part in raw.split(b"\0") if part]
    return sys.stdin.read().splitlines()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true", help="Enable all jobs (fail-open / main / dispatch / call)")
    ap.add_argument("--nul", action="store_true", help="Read NUL-delimited paths from stdin (git diff --no-renames --name-only -z)")
    args = ap.parse_args(argv)

    paths = [] if args.all else read_paths_from_stream(args.nul)
    res = plan_paths(paths, force_all=args.all)
    for k in ALL_KEYS:
        print(f"{k}={'true' if res[k] else 'false'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
