#!/usr/bin/env python3
"""Unit tests for `pion/station/scripts/ci_plan_pion_station.py`."""
from __future__ import annotations

import pathlib
import sys
import unittest

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parents[2]
WORKFLOW_PATH = REPO_ROOT / ".github/workflows/pion-station.yml"
sys.path.insert(0, str(SCRIPT_DIR))

import ci_plan_pion_station as planner  # noqa: E402


class TestCiPlanPionStation(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.workflow_text = WORKFLOW_PATH.read_text(encoding="utf-8")
        cls.gate_tests = planner.parse_workflow_gate_tests(cls.workflow_text)

    def test_parses_all_five_gate_jobs(self) -> None:
        gates_seen = set().union(*self.gate_tests.values())
        self.assertEqual(gates_seen, set(planner.ALL_GATE_KEYS))
        self.assertGreaterEqual(len(self.gate_tests), 100)

    def test_every_workflow_test_routes_only_to_owning_gates(self) -> None:
        for test_path, expected_gates in self.gate_tests.items():
            res = planner.plan([test_path], self.gate_tests)
            self.assertFalse(res["run_pion_unit"], test_path)
            self.assertFalse(res["run_build_linux"], test_path)
            for gate_key in planner.ALL_GATE_KEYS:
                self.assertEqual(res[gate_key], gate_key in expected_gates, f"{test_path} -> {gate_key}")
            expected_natives = res["gate_w8_sessions_1"] or res["gate_w7_w8_sessions"]
            self.assertEqual(res["need_gate_natives"], expected_natives, test_path)
            self.assertTrue(res["any_gate"], test_path)

    def test_main_and_all_enable_everything(self) -> None:
        for kw in ({"main": True}, {"force_all": True}):
            res = planner.plan(["station/test/read-tail.test.ts"], self.gate_tests, **kw)
            self.assertTrue(all(res.values()), kw)

    def test_empty_diff_and_unknown_only_fail_open(self) -> None:
        self.assertTrue(all(planner.plan([], self.gate_tests).values()))
        self.assertTrue(all(planner.plan(["some/unknown/trigger.txt"], self.gate_tests).values()))

    def test_non_base_codec_pion_base_runs_only_base_unit(self) -> None:
        res = planner.plan(["pion/base/packages/sql/src/db.pion"], self.gate_tests)
        self.assertTrue(res["run_pion_base_unit"])
        self.assertTrue(res["run_pion_unit"])
        self.assertFalse(res["run_pion_station_unit"])
        self.assertFalse(res["run_build_linux"])
        self.assertFalse(res["any_gate"])
        self.assertFalse(res["need_gate_natives"])

    def test_base_codec_runs_everything(self) -> None:
        res = planner.plan(["pion/base/packages/base_codec/src/json.pion"], self.gate_tests)
        self.assertTrue(all(res.values()))

    def test_pion_station_runs_station_unit_build_and_all_gates(self) -> None:
        res = planner.plan(["pion/station/packages/smoke/src/main.pion"], self.gate_tests)
        self.assertTrue(res["run_pion_station_unit"])
        self.assertFalse(res["run_pion_base_unit"])
        self.assertTrue(res["run_pion_unit"])
        self.assertTrue(res["run_build_linux"])
        for g in planner.ALL_GATE_KEYS:
            self.assertTrue(res[g])

    def test_readops_harness_runs_only_build_linux(self) -> None:
        res = planner.plan(
            ["pion/station-test-harness/packages/station_readops_harness/src/main.pion"],
            self.gate_tests,
        )
        self.assertFalse(res["run_pion_unit"])
        self.assertTrue(res["run_build_linux"])
        self.assertFalse(res["any_gate"])

    def test_client_shell_runs_build_and_all_gates(self) -> None:
        res = planner.plan(["client/shell/src/lib.rs"], self.gate_tests)
        self.assertFalse(res["run_pion_unit"])
        self.assertTrue(res["run_build_linux"])
        for g in planner.ALL_GATE_KEYS:
            self.assertTrue(res[g])

    def test_station_native_runs_only_sessions_gates(self) -> None:
        res = planner.plan(["station/native/mesh/src/lib.rs"], self.gate_tests)
        self.assertFalse(res["run_pion_unit"])
        self.assertFalse(res["run_build_linux"])
        self.assertTrue(res["gate_w8_sessions_1"])
        self.assertTrue(res["gate_w7_w8_sessions"])
        self.assertTrue(res["need_gate_natives"])
        self.assertFalse(res["gate_data_2"])
        self.assertFalse(res["gate_data_1_replica"])
        self.assertFalse(res["gate_workers_sqlite"])

    def test_station_src_subsystem_routing_skips_pion_build(self) -> None:
        cases = [
            ("station/src/replica/carry.ts", {"gate_data_1_replica"}),
            ("station/src/vault/secrets.ts", {"gate_workers_sqlite"}),
            ("station/src/usage/counter.ts", {"gate_workers_sqlite", "gate_data_2"}),
            ("station/src/jobs/dirsync.ts", {"gate_w7_w8_sessions"}),
            ("station/src/agents/claude.ts", {"gate_w8_sessions_1", "gate_w7_w8_sessions"}),
            ("station/src/sessions/actor.ts", {"gate_w8_sessions_1", "gate_w7_w8_sessions"}),
            ("station/src/sessions/footprint.ts", {"gate_workers_sqlite"}),
            ("station/src/store/said-state.ts", {"gate_workers_sqlite", "gate_data_1_replica", "gate_data_2"}),
            ("station/src/mesh/serve.ts", set(planner.ALL_GATE_KEYS)),
            ("station/src/store/schema.ts", set(planner.ALL_GATE_KEYS)),
        ]
        for path, expected in cases:
            res = planner.plan([path], self.gate_tests)
            self.assertFalse(res["run_pion_unit"], path)
            self.assertFalse(res["run_build_linux"], path)
            actual = {g for g in planner.ALL_GATE_KEYS if res[g]}
            self.assertEqual(actual, expected, path)

    def test_unrelated_file_alongside_targeted_test_does_not_widen(self) -> None:
        res = planner.plan(
            ["docs/operations.md", "client/core-ts/src/views/chats.ts", "station/test/read-tail.test.ts"],
            self.gate_tests,
        )
        self.assertFalse(res["run_pion_unit"])
        self.assertFalse(res["run_build_linux"])
        self.assertTrue(res["gate_data_2"])
        self.assertFalse(res["gate_data_1_replica"])
        self.assertFalse(res["gate_workers_sqlite"])
        self.assertFalse(res["gate_w8_sessions_1"])
        self.assertFalse(res["gate_w7_w8_sessions"])

    def test_planner_test_only_skips_all_downstream_vms(self) -> None:
        res = planner.plan(["pion/station/scripts/test_ci_plan_pion_station.py"], self.gate_tests)
        self.assertFalse(res["run_pion_unit"])
        self.assertFalse(res["run_build_linux"])
        self.assertFalse(res["any_gate"])

    def test_workflow_or_planner_edit_runs_everything(self) -> None:
        for p in (".github/workflows/pion-station.yml", "pion/station/scripts/ci_plan_pion_station.py"):
            res = planner.plan([p], self.gate_tests)
            self.assertTrue(all(res.values()), p)

    def test_every_trigger_station_src_path_enables_gates_without_pion_build(self) -> None:
        in_paths = False
        src_paths: list[str] = []
        for line in self.workflow_text.splitlines():
            if line.strip() == "paths:":
                in_paths = True
                continue
            if in_paths:
                if line.startswith("      - "):
                    p = line.strip()[2:].strip('"')
                    if p.startswith("station/src/"):
                        # Concrete sample for globs like `station/src/mesh/**` or `station/src/agents/mb-*.ts`
                        sample = p.replace("/**", "/sample.ts").replace("*", "sample")
                        src_paths.append(sample)
                elif line.strip() and not line.startswith("      "):
                    break
        self.assertGreaterEqual(len(src_paths), 80)
        for sample in src_paths:
            res = planner.plan([sample], self.gate_tests)
            self.assertFalse(res["run_pion_unit"], sample)
            self.assertFalse(res["run_build_linux"], sample)
            self.assertTrue(res["any_gate"], sample)


if __name__ == "__main__":
    unittest.main()
