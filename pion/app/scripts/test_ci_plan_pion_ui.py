#!/usr/bin/env python3
"""Unit tests for `pion/app/scripts/ci_plan_pion_ui.py`."""
from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ci_plan_pion_ui import ALL_KEYS, plan_paths

PLANNER_SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ci_plan_pion_ui.py")
REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
WORKFLOW_PATH = os.path.join(REPO_ROOT, ".github", "workflows", "pion-ui.yml")


def load_workflow_push_paths() -> list[str]:
    workflow_paths: list[str] = []
    in_paths = False
    with open(WORKFLOW_PATH, encoding="utf-8") as fh:
        for line in fh:
            if line.strip() == "paths:":
                in_paths = True
                continue
            if in_paths:
                stripped = line.strip()
                if not stripped or stripped.startswith("#"):
                    continue
                if stripped.startswith("- "):
                    workflow_paths.append(stripped[2:].strip().strip('"').strip("'"))
                else:
                    break
    return workflow_paths


def path_matches_glob(path: str, pattern: str) -> bool:
    if pattern.endswith("/**"):
        prefix = pattern[:-3]
        return path.startswith(prefix + "/")
    regex = "^" + re.escape(pattern).replace(r"\*\*", ".*").replace(r"\*", "[^/]*") + "$"
    return re.match(regex, path) is not None


def workflow_triggers_for(path: str, patterns: list[str]) -> bool:
    return any(path_matches_glob(path, pat) for pat in patterns)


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

    def test_sched_runs_client_core_test_alone(self) -> None:
        for p in ("pion/sched/packages/sched_core/src/decide.pion", "pion/sched/vectors/conformance.json"):
            res = plan_paths([p])
            self.assertEqual(res, {k: k == "client_core_test" for k in ALL_KEYS})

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
        patterns = load_workflow_push_paths()
        for p in (
            "cloud/src/auth.ts",
            "cloud/src/login.ts",
            "cloud/src/index.ts",
            "cloud/src/api.ts",
            "cloud/src/account.ts",
            "cloud/src/password.ts",
            "cloud/src/push.ts",
            "cloud/src/directory/types.ts",
            "station/src/api/oldest.ts",
        ):
            self.assertTrue(workflow_triggers_for(p, patterns), msg=f"outer push.paths missed {p}")
            res = plan_paths([p])
            expected = {k: (k == "client_core_contract") for k in ALL_KEYS}
            self.assertEqual(res, expected, msg=p)

        # client/core-ts/src/station/oldest.ts is both under client/core-ts/src/** (parity) and a contract source.
        self.assertTrue(workflow_triggers_for("client/core-ts/src/station/oldest.ts", patterns))
        oldest_res = plan_paths(["client/core-ts/src/station/oldest.ts"])
        self.assertTrue(oldest_res["client_core_contract"])
        self.assertTrue(oldest_res["client_core_test"])
        self.assertFalse(oldest_res["ui_suites"])

    def test_direct_and_transitive_core_ts_and_i18n_inputs_run_client_core_test(self) -> None:
        patterns = load_workflow_push_paths()
        core_ts_inputs = (
            "client/core-ts/src/db/schema.ts",
            "client/core-ts/src/db/kept-cache.ts",
            "client/core-ts/src/math-font.ts",
            "client/core-ts/src/mermaid-widths.ts",
            "client/core-ts/src/features.ts",
            "client/core-ts/src/picture-relay.ts",
            "client/core-ts/src/util.ts",
            "client/core-ts/src/titles.ts",
            "client/core-ts/src/whitespace.ts",
            "client/core-ts/src/work.ts",
            "client/core-ts/src/lang.zh.json",
            "client/core-ts/src/lang.en.json",
            "client/i18n/brand.ts",
            "client/i18n/catalog/zh/station.json",
        )
        for p in core_ts_inputs:
            self.assertTrue(workflow_triggers_for(p, patterns), msg=f"outer push.paths missed {p}")
            res = plan_paths([p])
            expected = {k: (k == "client_core_test") for k in ALL_KEYS}
            self.assertEqual(res, expected, msg=p)

        # station/usage-part.ts triggers both client_core_test and client_core_contract (under client/core-ts/src/station/).
        self.assertTrue(workflow_triggers_for("client/core-ts/src/station/usage-part.ts", patterns))
        usage_res = plan_paths(["client/core-ts/src/station/usage-part.ts"])
        self.assertTrue(usage_res["client_core_test"])
        self.assertTrue(usage_res["client_core_contract"])
        self.assertFalse(usage_res["ui_suites"])

        # Mixed UI + direct/transitive core-ts pushes must run both ui_suites and client_core_test.
        for p in (
            "client/core-ts/src/math-font.ts",
            "client/core-ts/src/mermaid-widths.ts",
            "client/core-ts/src/titles.ts",
            "client/core-ts/src/whitespace.ts",
            "client/core-ts/src/work.ts",
        ):
            mixed = plan_paths(["pion/app/web/app.js", p])
            self.assertTrue(mixed["ui_suites"], msg=p)
            self.assertTrue(mixed["client_core_test"], msg=p)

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

    def test_android_only_paths_run_host_gate_without_ui_or_windows(self) -> None:
        for p in (
            "pion/app/android/apk.lock",
            "pion/app/android/apk.json",
            "pion/app/android/app/src/main/java/dev/mbui/CoreHost.java",
            "pion/app/android/app/src/main/AndroidManifest.xml",
        ):
            res = plan_paths([p])
            self.assertEqual(res, {k: (k == "host") for k in ALL_KEYS}, msg=p)

        res_script = plan_paths(["pion/app/scripts/check-android-java.py"])
        self.assertEqual(res_script, {k: (k in ("ui_check", "host")) for k in ALL_KEYS})

        res_test = plan_paths(["pion/app/scripts/test_check_android_java.py"])
        self.assertEqual(res_test, {k: (k == "ui_check") for k in ALL_KEYS})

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
        self.assertTrue(os.path.isfile(WORKFLOW_PATH), f"missing {WORKFLOW_PATH}")
        workflow_paths = load_workflow_push_paths()
        self.assertGreaterEqual(len(workflow_paths), 18, f"parsed too few paths: {workflow_paths}")
        for pat in workflow_paths:
            sample = pat.replace("/**", "/sample.pion")
            res = plan_paths([sample])
            self.assertTrue(any(res.values()), msg=f"uncovered workflow trigger path: {pat} (sample={sample})")
        for required in (
            "cloud/src/account.ts",
            "cloud/src/password.ts",
            "cloud/src/push.ts",
            "client/core-ts/src/**",
            "client/i18n/**",
        ):
            self.assertIn(required, workflow_paths, msg=f"missing trigger path in pion-ui.yml: {required}")

    def test_real_git_diff_rename_and_non_ascii_with_nul(self) -> None:
        """`git diff --no-renames --name-only -z` + `--nul` must catch renamed contract files and non-ASCII paths."""
        with tempfile.TemporaryDirectory(prefix="pion-ui-plan-git-") as tmp:
            def git(*args: str) -> bytes:
                return subprocess.check_output(["git", *args], cwd=tmp)

            git("init", "-q")
            git("config", "user.email", "test@example.com")
            git("config", "user.name", "Test")
            os.makedirs(os.path.join(tmp, "cloud", "src"), exist_ok=True)
            with open(os.path.join(tmp, "cloud", "src", "auth.ts"), "w", encoding="utf-8") as f:
                f.write("export const validSecret = /^[a-z]+$/;\n")
            git("add", ".")
            git("commit", "-q", "-m", "base")
            base_sha = git("rev-parse", "HEAD").decode().strip()

            # Rename cloud/src/auth.ts -> docs/moved.ts AND add non-ASCII pion/app/界面.pion
            os.makedirs(os.path.join(tmp, "docs"), exist_ok=True)
            git("mv", "cloud/src/auth.ts", "docs/moved.ts")
            os.makedirs(os.path.join(tmp, "pion", "app"), exist_ok=True)
            with open(os.path.join(tmp, "pion", "app", "界面.pion"), "w", encoding="utf-8") as f:
                f.write("fn main() {}\n")
            git("add", ".")
            git("commit", "-q", "-m", "rename and non-ascii")

            raw_diff = git("diff", "--no-renames", "--name-only", "-z", base_sha, "HEAD")
            proc = subprocess.run(
                [sys.executable, PLANNER_SCRIPT, "--nul"],
                input=raw_diff,
                capture_output=True,
                check=True,
            )
            parsed = dict(line.split("=", 1) for line in proc.stdout.decode("utf-8").splitlines() if "=" in line)
            self.assertEqual(parsed["client_core_contract"], "true", f"rename missed contract: {parsed}")
            self.assertEqual(parsed["ui_check"], "true", f"non-ASCII path missed ui_check: {parsed}")
            self.assertEqual(parsed["ui_suites"], "true", f"non-ASCII path missed ui_suites: {parsed}")
            self.assertEqual(parsed["client_core_test"], "false", f"unexpected client_core_test: {parsed}")

    def test_ci_timeouts_enforces_pion_workflow_vm_slot_caps(self) -> None:
        """scripts/ci-timeouts.py keeps PION_LIMIT=3 and rejects Pion workflows exceeding MAX_PION_WORKFLOW_SLOTS."""
        import importlib.util

        script_path = os.path.join(REPO_ROOT, "scripts", "ci-timeouts.py")
        spec = importlib.util.spec_from_file_location("ci_timeouts", script_path)
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        self.assertEqual(mod.PION_LIMIT, 3)
        self.assertEqual(mod.check_workflow_file(WORKFLOW_PATH, REPO_ROOT), [])

        with tempfile.TemporaryDirectory(prefix="ci-timeouts-test-") as tmp:
            wf_dir = os.path.join(tmp, ".github", "workflows")
            os.makedirs(wf_dir, exist_ok=True)
            # Over-cap pion-tui.yml (2 slots > cap 1) must fail.
            over_path = os.path.join(wf_dir, "pion-tui.yml")
            with open(over_path, "w", encoding="utf-8") as fh:
                fh.write(
                    "jobs:\n"
                    "  a:\n"
                    "    runs-on: ubuntu-24.04\n"
                    "    timeout-minutes: 3\n"
                    "    strategy:\n"
                    "      matrix:\n"
                    '        shard: ["1/2", "2/2"]\n'
                )
            errs = mod.check_workflow_file(over_path, tmp)
            self.assertTrue(any("exceeds MAX_PION_WORKFLOW_SLOTS cap 1" in e for e in errs), errs)

            # Unlisted pion-*.yml workflow must fail registration check.
            unlisted_path = os.path.join(wf_dir, "pion-extra.yml")
            with open(unlisted_path, "w", encoding="utf-8") as fh:
                fh.write(
                    "jobs:\n"
                    "  a:\n"
                    "    runs-on: ubuntu-24.04\n"
                    "    timeout-minutes: 3\n"
                )
            errs2 = mod.check_workflow_file(unlisted_path, tmp)
            self.assertTrue(any("must be registered in PION_WORKFLOWS" in e for e in errs2), errs2)

            # Block-sequence include matrix counts exact entries.
            inc_slots = mod.job_static_slots([
                "    strategy:\n",
                "      matrix:\n",
                "        include:\n",
                "          - shard: a\n",
                "            mode: x\n",
                "          - shard: b\n",
            ])
            self.assertEqual(inc_slots, 2)


if __name__ == "__main__":
    unittest.main()
