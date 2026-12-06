#!/usr/bin/env python3
"""Unit tests for pion/station-main/scripts/ci_plan_pion_station_main.py."""
from __future__ import annotations

import pathlib
import re
import unittest

import ci_plan_pion_station_main as planner


REPO_ROOT = pathlib.Path(__file__).resolve().parents[3]
WORKFLOW_PATH = REPO_ROOT / ".github/workflows/pion-station-main.yml"


def parse_push_paths(workflow_path: pathlib.Path) -> list[str]:
    lines = workflow_path.read_text(encoding="utf-8").splitlines()
    out: list[str] = []
    in_on = in_push = in_paths = False
    for line in lines:
        if re.match(r"^on:\s*$", line):
            in_on = True
            continue
        if in_on and re.match(r"^\S", line):
            break
        if not in_on:
            continue
        if re.match(r"^  push:\s*$", line):
            in_push = True
            continue
        if in_push and re.match(r"^  \S", line):
            in_push = False
            in_paths = False
            continue
        if not in_push:
            continue
        if re.match(r"^    paths:\s*$", line):
            in_paths = True
            continue
        if in_paths and re.match(r"^    \S", line):
            in_paths = False
            continue
        if in_paths:
            m = re.match(r'^\s+-\s*["\']?([^"\'\s#]+)["\']?', line)
            if m:
                out.append(m.group(1))
    return out


class TestCiPlanPionStationMain(unittest.TestCase):
    def test_force_all(self) -> None:
        res = planner.plan_paths([], force_all=True)
        self.assertTrue(all(res.values()))
        self.assertEqual(planner.portable_targets_of(res), ["linux-x64", "linux-arm64"])

    def test_main_mode_scopes_c_shims_only(self) -> None:
        res = planner.plan_paths(["pion/station-host/host_sessions/src/app.pion"], main_mode=True)
        self.assertFalse(res["c_shims"])
        for k in planner.ALL_WORK_KEYS:
            self.assertTrue(res[k], k)

        res_shim = planner.plan_paths(["pion/station-main/packages/station_sys/native/station_sys.c"], main_mode=True)
        self.assertTrue(res_shim["c_shims"])
        for k in planner.ALL_WORK_KEYS:
            self.assertTrue(res_shim[k], k)

    def test_host_unit_test_only_skips_heavy_suites(self) -> None:
        res = planner.plan_paths(["pion/station-host/host_upkeep/src/resources_shell_share_parity_test.pion"])
        self.assertTrue(res["host_unit"])
        self.assertFalse(res["c_shims"])
        self.assertFalse(res["main_unit"])
        self.assertFalse(res["test_harness"])
        self.assertFalse(res["host_upkeep"])
        self.assertFalse(res["host_portable_x64"])
        self.assertFalse(res["host_portable_arm64"])
        self.assertFalse(res["host_e2e"])
        self.assertFalse(res["host_token"])
        self.assertFalse(res["host_engines"])
        self.assertEqual(planner.portable_targets_of(res), [])

    def test_host_production_source_skips_main_unit_and_harness(self) -> None:
        res = planner.plan_paths(["pion/station-host/host_sessions/src/app.pion"])
        self.assertFalse(res["c_shims"])
        self.assertFalse(res["main_unit"])
        self.assertFalse(res["test_harness"])
        for k in planner.HOST_RUNTIME_KEYS:
            self.assertTrue(res[k], k)
        self.assertEqual(planner.portable_targets_of(res), ["linux-x64", "linux-arm64"])

    def test_host_e2e_shard_isolation(self) -> None:
        r_eng = planner.plan_paths(["pion/station-host/tests/e2e/cross-engine-front-stall.test.ts"])
        self.assertTrue(r_eng["host_engines"])
        self.assertFalse(r_eng["host_e2e"])
        self.assertFalse(r_eng["host_token"])
        self.assertFalse(r_eng["host_portable_x64"])

        r_tok = planner.plan_paths(["station/side/claude-token-e2e.ts"])
        self.assertTrue(r_tok["host_token"])
        self.assertFalse(r_tok["host_engines"])
        self.assertFalse(r_tok["host_e2e"])

        r_e2e = planner.plan_paths(["pion/station-host/tests/peers.mjs"])
        self.assertTrue(r_e2e["host_e2e"])
        self.assertFalse(r_e2e["host_token"])
        self.assertFalse(r_e2e["host_engines"])

        # Shared fixture under pion/station-host/tests/ fails open across host suites.
        r_fix = planner.plan_paths(["pion/station-host/tests/claude_fixture.mjs"])
        self.assertTrue(r_fix["host_unit"])
        self.assertTrue(r_fix["host_e2e"])
        self.assertTrue(r_fix["host_token"])
        self.assertTrue(r_fix["host_engines"])
        self.assertFalse(r_fix["host_portable_arm64"])

    def test_host_upkeep_tests(self) -> None:
        r_js = planner.plan_paths(["pion/station-host/host_upkeep/tests/integration.mjs"])
        self.assertTrue(r_js["host_upkeep"])
        self.assertFalse(r_js["host_unit"])
        self.assertFalse(r_js["host_e2e"])

        r_pion = planner.plan_paths(["pion/station-host/host_upkeep/tests/contract/src/connects.pion"])
        self.assertTrue(r_pion["host_upkeep"])
        self.assertTrue(r_pion["host_unit"])
        self.assertFalse(r_pion["host_e2e"])

    def test_launcher_only_runs_x64_real_e2e_token_engines(self) -> None:
        res = planner.plan_paths(["station/native/launcher/src/run.rs"])
        self.assertTrue(res["host_portable_x64"])
        self.assertTrue(res["host_token"])
        self.assertTrue(res["host_engines"])
        self.assertFalse(res["host_portable_arm64"])
        self.assertFalse(res["main_unit"])
        self.assertFalse(res["test_harness"])
        self.assertEqual(planner.portable_targets_of(res), ["linux-x64"])

    def test_real_e2e_gate_only_runs_x64_portable(self) -> None:
        res = planner.plan_paths(["scripts/pion-station-e2e-gate.mjs"])
        self.assertTrue(res["host_portable_x64"])
        self.assertFalse(res["host_portable_arm64"])
        self.assertFalse(res["host_e2e"])
        self.assertEqual(planner.portable_targets_of(res), ["linux-x64"])

    def test_station_test_harness_only(self) -> None:
        res = planner.plan_paths(["pion/station-test-harness/packages/station_test_harness/src/main.pion"])
        self.assertTrue(res["test_harness"])
        self.assertFalse(res["main_unit"])
        self.assertFalse(res["host_unit"])
        self.assertFalse(res["host_e2e"])

    def test_codecgen_only(self) -> None:
        res = planner.plan_paths(["pion/tools/codecgen/src/main.pion"])
        self.assertTrue(res["main_unit"])
        self.assertTrue(res["host_unit"])
        self.assertFalse(res["test_harness"])
        self.assertFalse(res["host_e2e"])

    def test_station_main_test_only(self) -> None:
        res = planner.plan_paths(["pion/station-main/packages/station_ops/src/foo_test.pion"])
        self.assertTrue(res["main_unit"])
        self.assertFalse(res["test_harness"])
        self.assertFalse(res["host_unit"])

    def test_station_main_prod_enables_all_runtime(self) -> None:
        res = planner.plan_paths(["pion/station-main/packages/station_store/src/schema.pion"])
        for k in planner.ALL_WORK_KEYS:
            self.assertTrue(res[k], k)
        self.assertFalse(res["c_shims"])

    def test_guards_only_files_enable_zero_heavy_jobs(self) -> None:
        # launcher-and-guards runs independently in ~18s using prebuilt launcher.
        for path in ("scripts/check.sh", "scripts/mesh-base.ts", "scripts/ci-timeouts.py", "station/test/w10-0-station-pion-guards.test.ts"):
            res = planner.plan_paths([path])
            self.assertFalse(any(res.values()), f"{path} should not trigger heavy host/main jobs: {res}")

    def test_station_src_alongside_host_test_covers_cross_engine(self) -> None:
        res = planner.plan_paths(["station/src/mesh/mesh.ts", "pion/station-host/host_mesh/src/foo_test.pion"])
        self.assertTrue(res["host_unit"])
        self.assertTrue(res["host_portable_x64"])
        self.assertTrue(res["host_e2e"])
        self.assertTrue(res["host_token"])
        self.assertTrue(res["host_engines"])
        self.assertFalse(res["main_unit"])
        self.assertFalse(res["test_harness"])
        self.assertFalse(res["host_portable_arm64"])

    def test_docs_and_unrelated_paths_are_noops(self) -> None:
        res = planner.plan_paths(["pion/station-host/AGENTS.md", "docs/development.md"])
        self.assertFalse(any(res.values()))

    def test_workflow_file_enables_everything(self) -> None:
        res = planner.plan_paths([".github/workflows/pion-station-main.yml"])
        self.assertTrue(all(res.values()))

    def test_every_workflow_push_path_is_accounted_for(self) -> None:
        # Guard-only paths intentionally run only launcher-and-guards.
        guard_only = {
            "station/test/w10-0-station-pion-guards.test.ts",
            "scripts/check.sh",
            "scripts/mesh-base.ts",
            "scripts/ci-timeouts.py",
        }
        patterns = parse_push_paths(WORKFLOW_PATH)
        self.assertGreater(len(patterns), 20)
        for pat in patterns:
            if pat in guard_only:
                continue
            sample = pat.replace("**", "pkg/src/file.pion").replace("*", "x")
            res = planner.plan_paths([sample])
            self.assertTrue(
                any(res.values()),
                f"on.push.paths entry {pat!r} (sample {sample!r}) did not enable any job",
            )


if __name__ == "__main__":
    unittest.main()
