#!/usr/bin/env python3
"""Path-based planner for `.github/workflows/pion-station.yml`.

Given newline-separated (or `--nul`) changed repo-relative paths on stdin, emits
`key=true|false` lines for `GITHUB_OUTPUT`:

  run_pion_station_unit  pion/station fmt, check, and unit tests
  run_pion_base_unit     pion/base unit tests
  run_pion_unit          run_pion_station_unit || run_pion_base_unit
  run_build_linux        build-linux (C shims, stillfail-pion-linux-x64, readops harness)
  gate_data_2            gate-data-2 (W7-A front + data-2 mb-reader-* + read-tail)
  gate_data_1_replica    gate-data-1-replica (W7 data-1 + locator + search + replica)
  gate_workers_sqlite    gate-workers-sqlite (footprint/memory/packed/builders/usage/contracts)
  gate_w8_sessions_1     gate-w8-sessions-1 (hub/handover/actor W8 sessions)
  gate_w7_w8_sessions    gate-w7-w8-sessions (served-programs, agent drivers, jobs/remote/live)
  need_gate_natives      gate_w8_sessions_1 || gate_w7_w8_sessions
  any_gate               any of the 5 gate_* jobs enabled

Modes:
  --all    Enable every key (workflow_dispatch, or git diff fallback).
  --main   Enable every key (`main` push keeps 100% coverage).
  (branch) Scope jobs to the `merge-base..HEAD` diff.
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

GATE_JOB_TO_KEY = {
    "gate-data-2": "gate_data_2",
    "gate-data-1-replica": "gate_data_1_replica",
    "gate-workers-sqlite": "gate_workers_sqlite",
    "gate-w8-sessions-1": "gate_w8_sessions_1",
    "gate-w7-w8-sessions": "gate_w7_w8_sessions",
}

ALL_GATE_KEYS = tuple(GATE_JOB_TO_KEY.values())

ALL_OUTPUT_KEYS = (
    "run_pion_station_unit",
    "run_pion_base_unit",
    "run_pion_unit",
    "run_build_linux",
    "gate_data_2",
    "gate_data_1_replica",
    "gate_workers_sqlite",
    "gate_w8_sessions_1",
    "gate_w7_w8_sessions",
    "need_gate_natives",
    "any_gate",
)

WORKFLOW_WIDE_EXACT = frozenset({
    ".github/workflows/pion-station.yml",
    "pion/station/scripts/ci_plan_pion_station.py",
})

BUILD_AND_GATES_EXACT = frozenset({
    "client/Cargo.toml",
    "client/Cargo.lock",
    "scripts/native.ts",
    "scripts/wait-shell.sh",
})

BUILD_AND_GATES_PREFIXES = (
    "client/shell/",
)

SHARED_STATION_TEST_PREFIXES = (
    "shared/",
    "vendor/",
    "rules/",
    "pion/rules/js/",
    "client/i18n/",
)

SHARED_STATION_TEST_EXACT = frozenset({
    "package.json",
    "pnpm-lock.yaml",
    "station/package.json",
    "station/pnpm-lock.yaml",
    "station/test/setup-env.mjs",
})

WORKERS_SQLITE_SESSION_SRCS = frozenset({
    "station/src/sessions/footprint.ts",
    "station/src/sessions/packed-mb.ts",
    "station/src/sessions/post-block-builder.ts",
    "station/src/sessions/sandbox-name-builder.ts",
    "station/src/sessions/session-count-builder.ts",
    "station/src/sessions/session-directory-builder.ts",
    "station/src/sessions/workspace-activity-builder.ts",
})

SHARED_STORE_SRCS = frozenset({
    "station/src/store/schema.ts",
    "station/src/store/chat-list.ts",
    "station/src/store/backfill.ts",
})


def parse_workflow_gate_tests(workflow_text: str) -> dict[str, set[str]]:
    """Parse `.github/workflows/pion-station.yml` for `station/test/*.test.ts` per gate job."""
    mapping: dict[str, set[str]] = {}
    current_key: str | None = None
    in_jobs = False
    for line in workflow_text.splitlines():
        if line == "jobs:":
            in_jobs = True
            continue
        if not in_jobs:
            continue
        m_job = re.match(r"^  ([a-zA-Z0-9_-]+):\s*$", line)
        if m_job:
            current_key = GATE_JOB_TO_KEY.get(m_job.group(1))
            continue
        if current_key is None:
            continue
        for test_path in re.findall(r"station/test/[A-Za-z0-9_.-]+\.test\.ts", line):
            mapping.setdefault(test_path, set()).add(current_key)
    return mapping


def _all_true() -> dict[str, bool]:
    return {k: True for k in ALL_OUTPUT_KEYS}


def _enable_all_gates(out: dict[str, bool]) -> None:
    for k in ALL_GATE_KEYS:
        out[k] = True


def _finalize(out: dict[str, bool]) -> dict[str, bool]:
    out["run_pion_unit"] = out["run_pion_station_unit"] or out["run_pion_base_unit"]
    out["need_gate_natives"] = out["gate_w8_sessions_1"] or out["gate_w7_w8_sessions"]
    out["any_gate"] = any(out[k] for k in ALL_GATE_KEYS)
    return out


def _route_station_src(p: str, out: dict[str, bool]) -> None:
    if p.startswith("station/src/agents/"):
        out["gate_w8_sessions_1"] = True
        out["gate_w7_w8_sessions"] = True
        return
    if p in (
        "station/src/jobs/dirsync.ts",
        "station/src/jobs/jobs.ts",
        "station/src/jobs/remote.ts",
    ):
        out["gate_w7_w8_sessions"] = True
        return
    if p == "station/src/jobs/process-jobs-builder.ts":
        out["gate_workers_sqlite"] = True
        return
    if p.startswith("station/src/replica/"):
        out["gate_data_1_replica"] = True
        return
    if p == "station/src/search/scope-builder.ts":
        out["gate_workers_sqlite"] = True
        out["gate_data_1_replica"] = True
        return
    if p in ("station/src/search/module.ts", "station/src/search/search.ts"):
        out["gate_data_1_replica"] = True
        out["gate_data_2"] = True
        return
    if p.startswith("station/src/usage/") or p.startswith("station/src/store/usage-"):
        out["gate_workers_sqlite"] = True
        out["gate_data_2"] = True
        return
    if (
        p.startswith("station/src/vault/")
        or p.startswith("station/src/xshare/")
        or p.startswith("station/src/share/memory")
    ):
        out["gate_workers_sqlite"] = True
        return
    if p in WORKERS_SQLITE_SESSION_SRCS:
        out["gate_workers_sqlite"] = True
        return
    if p in (
        "station/src/sessions/live-locator.ts",
        "station/src/sessions/live-location-protocol.ts",
    ):
        out["gate_data_1_replica"] = True
        out["gate_w7_w8_sessions"] = True
        return
    if p in (
        "station/src/sessions/actor.ts",
        "station/src/sessions/agents.ts",
        "station/src/sessions/hub.ts",
        "station/src/sessions/live.ts",
        "station/src/sessions/mb-actor.ts",
    ):
        out["gate_w8_sessions_1"] = True
        out["gate_w7_w8_sessions"] = True
        return
    if p.startswith("station/src/store/") and p not in SHARED_STORE_SRCS:
        out["gate_workers_sqlite"] = True
        out["gate_data_1_replica"] = True
        out["gate_data_2"] = True
        return
    # Shared station runtime (`main.ts`, `services.ts`, `mesh/`, `move/`, `ops/`, `read/`, `rig/`,
    # `store/{schema,chat-list,backfill}.ts`, or any unlisted `station/src/` file): run all 5 gates.
    _enable_all_gates(out)


def _route_station_test(
    p: str,
    gate_tests: dict[str, set[str]],
    out: dict[str, bool],
) -> None:
    if p in gate_tests:
        for k in gate_tests[p]:
            out[k] = True
        return
    if p == "station/test/carry-reference.ts":
        out["gate_data_1_replica"] = True
        return
    if p in (
        "station/test/footprint-mounts.ts",
        "station/test/footprint-reference.ts",
        "station/test/memory-program.ts",
    ) or p.startswith("station/test/reference/backfill/"):
        out["gate_workers_sqlite"] = True
        return
    # Shared test helpers (e.g. `pion-pinned.ts`, `pion-sqlite-tx-scanner.ts`) or unlisted tests:
    # fail open across all 5 gates (still using prebuilt pion-reader).
    _enable_all_gates(out)


def plan(
    paths: list[str],
    gate_tests: dict[str, set[str]],
    *,
    main: bool = False,
    force_all: bool = False,
) -> dict[str, bool]:
    if force_all or main:
        return _all_true()

    cleaned = [p.strip().lstrip("./") for p in paths if p.strip()]
    if not cleaned:
        return _all_true()

    out = {k: False for k in ALL_OUTPUT_KEYS}
    matched_any_known = False

    for p in cleaned:
        if p in WORKFLOW_WIDE_EXACT:
            return _all_true()

        if p == "pion/station/scripts/test_ci_plan_pion_station.py":
            # Covered directly by the fast unittest step in pion-unit.
            matched_any_known = True
            continue

        if p.startswith("pion/base/packages/base_codec/"):
            return _all_true()

        if p.startswith("pion/base/"):
            out["run_pion_base_unit"] = True
            matched_any_known = True
            continue

        if p.startswith("pion/station/"):
            out["run_pion_station_unit"] = True
            out["run_build_linux"] = True
            _enable_all_gates(out)
            matched_any_known = True
            continue

        if p.startswith("pion/station-test-harness/"):
            out["run_build_linux"] = True
            matched_any_known = True
            continue

        if p in BUILD_AND_GATES_EXACT or p.startswith(BUILD_AND_GATES_PREFIXES):
            out["run_build_linux"] = True
            _enable_all_gates(out)
            matched_any_known = True
            continue

        if p.startswith("station/native/"):
            out["gate_w8_sessions_1"] = True
            out["gate_w7_w8_sessions"] = True
            matched_any_known = True
            continue

        if p in SHARED_STATION_TEST_EXACT or p.startswith(SHARED_STATION_TEST_PREFIXES):
            _enable_all_gates(out)
            matched_any_known = True
            continue

        if p.startswith("station/test/"):
            _route_station_test(p, gate_tests, out)
            matched_any_known = True
            continue

        if p.startswith("station/src/"):
            _route_station_src(p, out)
            matched_any_known = True
            continue

    if not matched_any_known:
        # Workflow triggered on a path outside our known rules: fail open.
        return _all_true()

    return _finalize(out)


def read_paths_from_stream(nul: bool) -> list[str]:
    if nul:
        raw = sys.stdin.buffer.read()
        return [part.decode("utf-8", errors="surrogateescape") for part in raw.split(b"\0") if part]
    return sys.stdin.read().splitlines()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Plan pion-station.yml jobs from changed paths")
    ap.add_argument("--all", action="store_true", dest="force_all", help="Enable all jobs")
    ap.add_argument("--main", action="store_true", help="Main branch mode (full coverage)")
    ap.add_argument("--nul", action="store_true", help="Read NUL-delimited paths from stdin")
    ap.add_argument(
        "--workflow",
        default=".github/workflows/pion-station.yml",
        help="Path to pion-station.yml for extracting gate-* test mappings",
    )
    args = ap.parse_args(argv)

    gate_tests: dict[str, set[str]] = {}
    wf_path = Path(args.workflow)
    if wf_path.is_file():
        gate_tests = parse_workflow_gate_tests(wf_path.read_text(encoding="utf-8"))
    elif not (args.force_all or args.main):
        # Missing workflow file on branch diff: fail open rather than under-testing.
        res = _all_true()
        for k in ALL_OUTPUT_KEYS:
            print(f"{k}={'true' if res[k] else 'false'}")
        return 0

    paths = [] if (args.force_all or args.main) else read_paths_from_stream(args.nul)
    res = plan(paths, gate_tests, main=args.main, force_all=args.force_all)
    for k in ALL_OUTPUT_KEYS:
        print(f"{k}={'true' if res[k] else 'false'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
