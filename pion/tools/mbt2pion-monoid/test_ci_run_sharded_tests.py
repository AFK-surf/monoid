#!/usr/bin/env python3
"""Self-tests for `ci_run_sharded_tests.py` and `check_upstream_test_inventory.py`
using the real pinned `pionc`.

Verifies:
1. Premature `_Exit(0)` + `panic` batch counterexample (Round-2 repro):
   batch [pass, _Exit(0), panic] MUST exit 1 with passed=1, unexpected_failed=2.
2. Zero-match `--include-file-substr` MUST exit 2 (never silent 0/0 green).
3. Missing package dir MUST exit 2.
4. Allowlist signature mismatch (wrong expected assertion line) MUST exit 1.
5. Exact allowlist signature match on [pass, panic] exits 0 with expected_upstream_red=1.
6. Allowlisted test that unexpectedly passes emits `::notice::`.
7. Geometric regression prefix counterexample (`346×8` allowlisted vs `346×80` actual,
   Round-3 repro): MUST exit 1 (`KNOWN-FAIL SIGNATURE MISMATCH`).
8. Target-gated non-native test file (`["wasm32"]`) sorted alphabetically BEFORE a
   failing native test file (Round-3 repro): MUST select the failing native test and
   exit 1 (NEVER shift onto the adjacent passing test).
9. `check_upstream_test_inventory.py` JS-only target drift counterexample (Round-3
   repro): expanding `reports_js_wbtest.mbt` in `stillfail/moon.pkg` from `["js"]`
   to `["js", "native"]` MUST exit 1.
10. `check_upstream_test_inventory.py` commented-out JS target counterexample (Round-4
   repro): commenting out `"reports_js_wbtest.mbt": [ "js" ]` with `//` in
   `stillfail/moon.pkg` MUST exit 1 (never read commented-out target rules).
"""
from __future__ import annotations
import json
import os
import shutil
import subprocess
import sys
import tempfile


SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.abspath(os.path.join(SCRIPT_DIR, "..", "..", ".."))
RUNNER = os.path.join(SCRIPT_DIR, "ci_run_sharded_tests.py")
INVENTORY = os.path.join(SCRIPT_DIR, "check_upstream_test_inventory.py")


def run_runner(args: list[str], env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, RUNNER] + args,
        capture_output=True,
        text=True,
        env=env,
    )


def main() -> int:
    env = os.environ.copy()
    with tempfile.TemporaryDirectory(prefix="test-sharded-runner-") as tmp:
        pkg = os.path.join(tmp, "pkg")
        os.makedirs(os.path.join(pkg, "src"))
        os.makedirs(os.path.join(pkg, "native"))
        open(os.path.join(pkg, "pion.toml"), "w").write(
            '[package]\nname = "shard_selftest"\nversion = "0.1.0"\n\n'
            '[link.linux]\nc_sources = ["native/early_exit.c"]\n\n'
            '[link.macos]\nc_sources = ["native/early_exit.c"]\n'
        )
        open(os.path.join(pkg, "native", "early_exit.c"), "w").write(
            "#include <unistd.h>\nvoid pion_selftest_exit0(void) { _exit(0); }\n"
        )
        open(os.path.join(pkg, "src", "a_suite_test.pion"), "w").write(
            'extern "C" fn c_exit0() -> Unit = "pion_selftest_exit0"\n\n'
            'test "case_pass" {\n'
            "  let x = 1 + 1\n"
            '  if x != 2 { panic("math broke") }\n'
            "}\n\n"
            'test "case_early_exit" {\n'
            "  c_exit0()\n"
            "}\n\n"
            'test "case_panic" {\n'
            '  panic("fail: expected_exact_needle_42")\n'
            "}\n"
        )
        open(os.path.join(pkg, "src", "b_clean_test.pion"), "w").write(
            'test "clean_pass" {\n'
            '  if 2 + 2 != 4 { panic("bad") }\n'
            "}\n\n"
            'test "clean_known_panic" {\n'
            '  panic("assertion failed at stories_coverage_wbtest.mbt:73: overlap by 346×80\\nsecond line")\n'
            "}\n"
        )

        # 1) Counterexample: [case_pass, case_early_exit (_exit(0)), case_panic] in one batch
        r1 = run_runner([pkg, "--shard", "1/1", "--include-file-substr", "a_suite", "--chunk-size", "8", "--jobs", "1"], env)
        if r1.returncode != 1 or "passed=1, expected_upstream_red=0, unexpected_failed=2" not in r1.stdout:
            sys.stderr.write(f"CASE 1 FAILED (rc={r1.returncode}):\n{r1.stdout}\n{r1.stderr}\n")
            return 1
        if "premature exit(0)" not in r1.stdout:
            sys.stderr.write(f"CASE 1 MISSING premature exit(0) diagnostic:\n{r1.stdout}\n")
            return 1
        print("PASS 1/10: premature _exit(0) + panic batch rejected (passed=1, unexpected_failed=2)")

        # 2) Zero-match filter -> exit 2
        r2 = run_runner([pkg, "--shard", "1/1", "--include-file-substr", "does_not_exist"], env)
        if r2.returncode != 2:
            sys.stderr.write(f"CASE 2 FAILED (expected rc=2, got {r2.returncode}):\n{r2.stdout}\n{r2.stderr}\n")
            return 1
        print("PASS 2/10: zero-match filter rejected (exit 2)")

        # 3) Missing package -> exit 2
        r3 = run_runner([os.path.join(tmp, "missing_pkg"), "--shard", "1/1"], env)
        if r3.returncode != 2:
            sys.stderr.write(f"CASE 3 FAILED (expected rc=2, got {r3.returncode}):\n{r3.stdout}\n{r3.stderr}\n")
            return 1
        print("PASS 3/10: missing package dir rejected (exit 2)")

        # 4) Allowlist with WRONG signature -> exit 1
        wrong_allow = os.path.join(tmp, "wrong_allow.json")
        json.dump(
            {"tests": {"clean_known_panic": {"expected_lines": ["different_reason", "second line"]}}},
            open(wrong_allow, "w"),
        )
        r4 = run_runner(
            [pkg, "--shard", "1/1", "--include-file-substr", "b_clean", "--known-fail-file", wrong_allow, "--jobs", "1"],
            env,
        )
        if r4.returncode != 1 or "KNOWN-FAIL SIGNATURE MISMATCH" not in r4.stdout:
            sys.stderr.write(f"CASE 4 FAILED (rc={r4.returncode}):\n{r4.stdout}\n{r4.stderr}\n")
            return 1
        print("PASS 4/10: allowlist failure-signature mismatch rejected (exit 1)")

        # 5) Allowlist with EXACT ordered lines -> exit 0, expected_upstream_red=1
        exact_allow = os.path.join(tmp, "exact_allow.json")
        json.dump(
            {
                "tests": {
                    "clean_known_panic": {
                        "expected_lines": [
                            "assertion failed at stories_coverage_wbtest.mbt:73: overlap by 346×80",
                            "second line",
                        ]
                    }
                }
            },
            open(exact_allow, "w"),
        )
        r5 = run_runner(
            [pkg, "--shard", "1/1", "--include-file-substr", "b_clean", "--known-fail-file", exact_allow, "--jobs", "1"],
            env,
        )
        if r5.returncode != 0 or "passed=1, expected_upstream_red=1, unexpected_failed=0" not in r5.stdout:
            sys.stderr.write(f"CASE 5 FAILED (rc={r5.returncode}):\n{r5.stdout}\n{r5.stderr}\n")
            return 1
        print("PASS 5/10: exact ordered-line allowlist signature accepted (passed=1, expected_upstream_red=1)")

        # 6) Allowlisted test that now passes -> emits ::notice::
        pass_allow = os.path.join(tmp, "pass_allow.json")
        json.dump(
            {
                "tests": {
                    "clean_pass": {"expected_lines": ["never"]},
                    "clean_known_panic": {
                        "expected_lines": [
                            "assertion failed at stories_coverage_wbtest.mbt:73: overlap by 346×80",
                            "second line",
                        ]
                    },
                }
            },
            open(pass_allow, "w"),
        )
        r6 = run_runner(
            [pkg, "--shard", "1/1", "--include-file-substr", "b_clean", "--known-fail-file", pass_allow, "--jobs", "1"],
            env,
        )
        if r6.returncode != 0 or "::notice::Known upstream-red test now PASSES" not in r6.stdout:
            sys.stderr.write(f"CASE 6 FAILED (rc={r6.returncode}):\n{r6.stdout}\n{r6.stderr}\n")
            return 1
        print("PASS 6/10: newly passing allowlisted test emits ::notice::")

        # 7) Geometric regression counterexample: `346×8` allowlisted vs `346×80` actual -> MUST exit 1
        prefix_allow = os.path.join(tmp, "prefix_allow.json")
        json.dump(
            {
                "tests": {
                    "clean_known_panic": {
                        "expected_lines": [
                            "assertion failed at stories_coverage_wbtest.mbt:73: overlap by 346×8",
                            "second line",
                        ]
                    }
                }
            },
            open(prefix_allow, "w"),
        )
        r7 = run_runner(
            [pkg, "--shard", "1/1", "--include-file-substr", "b_clean", "--known-fail-file", prefix_allow, "--jobs", "1"],
            env,
        )
        if r7.returncode != 1 or "KNOWN-FAIL SIGNATURE MISMATCH" not in r7.stdout:
            sys.stderr.write(f"CASE 7 FAILED (rc={r7.returncode}):\n{r7.stdout}\n{r7.stderr}\n")
            return 1
        print("PASS 7/10: geometric regression (346×8 allowlisted vs 346×80 actual) rejected (exit 1)")

        # 8) Target-gated non-native test file alphabetically BEFORE a failing native test file -> MUST exit 1
        tpkg = os.path.join(tmp, "target_pkg")
        os.makedirs(os.path.join(tpkg, "src"))
        open(os.path.join(tpkg, "pion.toml"), "w").write(
            '[package]\nname = "target_shift_selftest"\nversion = "0.1.0"\n\n'
            '[targets]\n"src/a_wasm_only_test.pion" = ["wasm32", "wasm"]\n'
        )
        open(os.path.join(tpkg, "src", "a_wasm_only_test.pion"), "w").write(
            'test "wasm_only_test" {\n  ()\n}\n'
        )
        open(os.path.join(tpkg, "src", "b_native_fail_test.pion"), "w").write(
            'test "native_fail" {\n  panic("must fail native")\n}\n'
        )
        open(os.path.join(tpkg, "src", "c_native_pass_test.pion"), "w").write(
            'test "native_pass" {\n  ()\n}\n'
        )
        r8 = run_runner(
            [tpkg, "--shard", "1/1", "--include-file-substr", "b_native_fail", "--jobs", "1"],
            env,
        )
        if r8.returncode != 1 or "passed=0, expected_upstream_red=0, unexpected_failed=1" not in r8.stdout:
            sys.stderr.write(f"CASE 8 FAILED (rc={r8.returncode}):\n{r8.stdout}\n{r8.stderr}\n")
            return 1
        print("PASS 8/10: wasm32-only file before native test preserves exact index via [targets]+testmeta (exit 1)")

        # 9) JS-only target drift counterexample: expanding reports_js_wbtest.mbt to ["js", "native"] -> MUST exit 1
        fake_repo = os.path.join(tmp, "fake_repo")
        for rel in (
            "pion/tools/mbt2pion-monoid/upstream_js_only_tests.json",
            "apps/mbui/src/core/moon.pkg",
            "apps/mbui/src/core/core_js_test.mbt",
            "apps/mbui/src/stillfail/moon.pkg",
            "apps/mbui/src/stillfail/reports_js_wbtest.mbt",
        ):
            dst = os.path.join(fake_repo, rel)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(os.path.join(REPO_ROOT, rel), dst)
        for d in ("libs/ui/src/controls", "pion/ui/packages", "pion/app/packages"):
            os.makedirs(os.path.join(fake_repo, d), exist_ok=True)
        mp_path = os.path.join(fake_repo, "apps/mbui/src/stillfail/moon.pkg")
        mp_txt = open(mp_path, encoding="utf-8").read()
        assert '"reports_js_wbtest.mbt": [ "js" ]' in mp_txt
        open(mp_path, "w", encoding="utf-8").write(
            mp_txt.replace('"reports_js_wbtest.mbt": [ "js" ]', '"reports_js_wbtest.mbt": [ "js", "native" ]')
        )
        r9 = subprocess.run(
            [sys.executable, INVENTORY, "--repo-root", fake_repo],
            capture_output=True,
            text=True,
            env=env,
        )
        if r9.returncode != 1 or "JS-only exemption invalid for apps/mbui/src/stillfail/reports_js_wbtest.mbt" not in r9.stderr:
            sys.stderr.write(f"CASE 9 FAILED (rc={r9.returncode}):\n{r9.stdout}\n{r9.stderr}\n")
            return 1
        print("PASS 9/10: expanding JS-only moon.pkg target to ['js', 'native'] rejected (exit 1)")

        # 10) Commented-out JS target counterexample: `// "reports_js_wbtest.mbt": [ "js" ],` -> MUST exit 1
        open(mp_path, "w", encoding="utf-8").write(
            mp_txt.replace('"reports_js_wbtest.mbt": [ "js" ]', '// "reports_js_wbtest.mbt": [ "js" ]')
        )
        r10 = subprocess.run(
            [sys.executable, INVENTORY, "--repo-root", fake_repo],
            capture_output=True,
            text=True,
            env=env,
        )
        if r10.returncode != 1 or "JS-only exemption invalid for apps/mbui/src/stillfail/reports_js_wbtest.mbt" not in r10.stderr:
            sys.stderr.write(f"CASE 10 FAILED (rc={r10.returncode}):\n{r10.stdout}\n{r10.stderr}\n")
            return 1
        print("PASS 10/10: commenting out JS-only moon.pkg target with // rejected (exit 1)")

    print("OK: all 10 ci_run_sharded_tests.py + inventory self-tests passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
