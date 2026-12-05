#!/usr/bin/env python3
"""Unit tests for `pion/app/scripts/ci_plan_pion_ui.py`."""
from __future__ import annotations

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ci_plan_pion_ui import ALL_KEYS, plan_paths


class PlanPionUiTest(unittest.TestCase):
    def test_force_all(self) -> None:
        self.assertEqual(plan_paths([], force_all=True), {k: True for k in ALL_KEYS})

    def test_unrelated_station_branch_skips_everything(self) -> None:
        res = plan_paths([
            "pion/station-host/host_mesh/src/member.pion",
            "station/src/hub.ts",
            ".github/workflows/pion-station-main.yml",
        ])
        self.assertEqual(res, {k: False for k in ALL_KEYS})

    def test_client_core_skips_ui_suites_and_ui_win(self) -> None:
        for p in (
            "pion/client-core/packages/sync/src/client.pion",
            "pion/base/packages/wire/src/lib.pion",
            "pion/rules/packages/lock/src/lib.pion",
        ):
            res = plan_paths([p])
            self.assertEqual(
                res,
                {
                    "ui_check": True,
                    "ui_suites": False,
                    "host": True,
                    "host_win": True,
                    "ui_win": False,
                    "client_core_test": True,
                    "client_core_contract": True,
                },
                msg=p,
            )

    def test_pure_ui_app_skips_client_core_jobs(self) -> None:
        for p in (
            "pion/ui/packages/sf/src/button.pion",
            "pion/app/packages/sfapp/src/home.pion",
        ):
            res = plan_paths([p])
            self.assertEqual(
                res,
                {
                    "ui_check": True,
                    "ui_suites": True,
                    "host": True,
                    "host_win": True,
                    "ui_win": True,
                    "client_core_test": False,
                    "client_core_contract": False,
                },
                msg=p,
            )

    def test_sf_assets_data_also_runs_client_core_test(self) -> None:
        res = plan_paths(["pion/ui/packages/sf_assets_data/src/math_glyphs.pion"])
        self.assertTrue(res["ui_suites"])
        self.assertTrue(res["client_core_test"])
        self.assertFalse(res["client_core_contract"])

    def test_contract_only_paths(self) -> None:
        for p in (
            "cloud/src/auth.ts",
            "cloud/src/login.ts",
            "cloud/src/index.ts",
            "cloud/src/api.ts",
            "cloud/src/directory/types.ts",
            "station/src/api/oldest.ts",
            "client/core-ts/src/station/oldest.ts",
        ):
            res = plan_paths([p])
            expected = {k: (k == "client_core_contract") for k in ALL_KEYS}
            self.assertEqual(res, expected, msg=p)

    def test_schema_only_runs_client_core_test(self) -> None:
        res = plan_paths(["client/core-ts/src/db/schema.ts"])
        expected = {k: (k == "client_core_test") for k in ALL_KEYS}
        self.assertEqual(res, expected)

    def test_hermes_host_runs_hosts_and_contract_not_ui_suites(self) -> None:
        res = plan_paths(["client/hermes-host/core_api.h"])
        self.assertEqual(
            res,
            {
                "ui_check": True,
                "ui_suites": False,
                "host": True,
                "host_win": True,
                "ui_win": True,
                "client_core_test": False,
                "client_core_contract": True,
            },
        )

    def test_win_warm_and_ps1(self) -> None:
        res_ps1 = plan_paths(["bin/stillfail.ps1"])
        self.assertEqual(res_ps1, {k: (k == "ui_check") for k in ALL_KEYS})

        res_test = plan_paths([".github/test_win_warm.py"])
        self.assertEqual(res_test, {k: (k == "ui_check") for k in ALL_KEYS})

        res_warm = plan_paths([".github/win-warm.py"])
        self.assertEqual(
            res_warm,
            {
                "ui_check": True,
                "ui_suites": False,
                "host": False,
                "host_win": True,
                "ui_win": True,
                "client_core_test": False,
                "client_core_contract": False,
            },
        )

    def test_toolchain_and_workflow_trigger_all(self) -> None:
        for p in (
            ".github/workflows/pion-ui.yml",
            "pion/app/TOOLCHAIN",
            "pion/app/TOOLCHAIN_SEED",
            "pion/app/scripts/check-toolchain.sh",
            "pion/app/scripts/ci_build_pion_toolchain.sh",
            "pion/app/scripts/ci_plan_pion_ui.py",
        ):
            self.assertEqual(plan_paths([p]), {k: True for k in ALL_KEYS}, msg=p)

    def test_mixed_app_and_core_ts_parity_input(self) -> None:
        res = plan_paths(["pion/app/packages/sfapp/src/home.pion", "client/core-ts/src/features.ts"])
        self.assertTrue(res["ui_suites"])
        self.assertTrue(res["client_core_test"])
        self.assertFalse(res["client_core_contract"])

    def test_every_workflow_push_path_is_covered(self) -> None:
        """Every path in `.github/workflows/pion-ui.yml` `on.push.paths` must enable at least one job."""
        repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
        wf_path = os.path.join(repo_root, ".github", "workflows", "pion-ui.yml")
        self.assertTrue(os.path.isfile(wf_path), f"missing {wf_path}")
        workflow_paths: list[str] = []
        in_paths = False
        for line in open(wf_path, encoding="utf-8"):
            if line.strip() == "paths:":
                in_paths = True
                continue
            if in_paths:
                stripped = line.strip()
                if not stripped or stripped.startswith("#"):
                    continue
                if stripped.startswith("- "):
                    pat = stripped[2:].strip().strip('"').strip("'")
                    workflow_paths.append(pat)
                else:
                    break
        self.assertGreaterEqual(len(workflow_paths), 15, f"parsed too few paths: {workflow_paths}")
        for pat in workflow_paths:
            sample = pat.replace("/**", "/sample.pion")
            res = plan_paths([sample])
            self.assertTrue(any(res.values()), msg=f"uncovered workflow trigger path: {pat} (sample={sample})")


if __name__ == "__main__":
    unittest.main()
