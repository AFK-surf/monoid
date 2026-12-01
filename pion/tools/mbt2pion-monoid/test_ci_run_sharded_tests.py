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
        print("PASS 1/16: premature _exit(0) + panic batch rejected (passed=1, unexpected_failed=2)")

        # 2) Zero-match filter -> exit 2
        r2 = run_runner([pkg, "--shard", "1/1", "--include-file-substr", "does_not_exist"], env)
        if r2.returncode != 2:
            sys.stderr.write(f"CASE 2 FAILED (expected rc=2, got {r2.returncode}):\n{r2.stdout}\n{r2.stderr}\n")
            return 1
        print("PASS 2/16: zero-match filter rejected (exit 2)")

        # 3) Missing package -> exit 2
        r3 = run_runner([os.path.join(tmp, "missing_pkg"), "--shard", "1/1"], env)
        if r3.returncode != 2:
            sys.stderr.write(f"CASE 3 FAILED (expected rc=2, got {r3.returncode}):\n{r3.stdout}\n{r3.stderr}\n")
            return 1
        print("PASS 3/16: missing package dir rejected (exit 2)")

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
        print("PASS 4/16: allowlist failure-signature mismatch rejected (exit 1)")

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
        print("PASS 5/16: exact ordered-line allowlist signature accepted (passed=1, expected_upstream_red=1)")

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
        print("PASS 6/16: newly passing allowlisted test emits ::notice::")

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
        print("PASS 7/16: geometric regression (346×8 allowlisted vs 346×80 actual) rejected (exit 1)")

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
        print("PASS 8/16: wasm32-only file before native test preserves exact index via [targets]+testmeta (exit 1)")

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
        print("PASS 9/16: expanding JS-only moon.pkg target to ['js', 'native'] rejected (exit 1)")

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
        print("PASS 10/16: commenting out JS-only moon.pkg target with // rejected (exit 1)")

        # 11) --warn-upstream-drift warns (exit 0) on a genuinely drifted upstream .mbt file while strict mode rejects it (exit 1)
        import hashlib
        open(mp_path, "w", encoding="utf-8").write(mp_txt)
        for stamp_rel in (
            "pion/tools/mbt2pion-monoid/sf_generated.sha256",
            "pion/tools/mbt2pion-monoid/app_generated.sha256",
        ):
            st_p = os.path.join(fake_repo, stamp_rel)
            os.makedirs(os.path.dirname(st_p), exist_ok=True)
            open(st_p, "w", encoding="utf-8").write("# test stamp\n")
        drifted_mbt = os.path.join(fake_repo, "apps/mbui/src/sfapp/new_upstream_wbtest.mbt")
        os.makedirs(os.path.dirname(drifted_mbt), exist_ok=True)
        open(drifted_mbt, "w", encoding="utf-8").write('test "brand new upstream mbui test" {\n  ()\n}\n')
        r11_strict = subprocess.run(
            [sys.executable, INVENTORY, "--repo-root", fake_repo],
            capture_output=True,
            text=True,
            env=env,
        )
        r11_warn = subprocess.run(
            [sys.executable, INVENTORY, "--repo-root", fake_repo, "--warn-upstream-drift"],
            capture_output=True,
            text=True,
            env=env,
        )
        if r11_strict.returncode != 1 or r11_warn.returncode != 0 or "::warning title=Upstream test inventory drift::" not in r11_warn.stdout:
            sys.stderr.write(
                f"CASE 11 FAILED (strict={r11_strict.returncode}, warn={r11_warn.returncode}):\n"
                f"STRICT: {r11_strict.stdout}\n{r11_strict.stderr}\n"
                f"WARN: {r11_warn.stdout}\n{r11_warn.stderr}\n"
            )
            return 1
        print("PASS 11/16: --warn-upstream-drift warns (exit 0) on drifted upstream .mbt while strict mode rejects (exit 1)")

        # 12) --warn-upstream-drift MUST still hard-fail (exit 1) if a SYNCED upstream .mbt file's test is missing from Pion
        synced_mbt = os.path.join(fake_repo, "apps/mbui/src/sfapp/synced_wbtest.mbt")
        synced_body = b'test "must exist in pion" {\n  ()\n}\n'
        open(synced_mbt, "wb").write(synced_body)
        synced_sha = hashlib.sha256(synced_body).hexdigest()
        app_stamp = os.path.join(fake_repo, "pion/tools/mbt2pion-monoid/app_generated.sha256")
        open(app_stamp, "w", encoding="utf-8").write(
            f"# test stamp\nin {synced_sha} apps/mbui/src/sfapp/synced_wbtest.mbt\n"
        )
        r12 = subprocess.run(
            [sys.executable, INVENTORY, "--repo-root", fake_repo, "--warn-upstream-drift"],
            capture_output=True,
            text=True,
            env=env,
        )
        if r12.returncode != 1 or "synced_upstream=1" not in r12.stderr:
            sys.stderr.write(f"CASE 12 FAILED (rc={r12.returncode}):\n{r12.stdout}\n{r12.stderr}\n")
            return 1
        print("PASS 12/16: --warn-upstream-drift still hard-fails (exit 1) when a synced file's test is missing from Pion")

        # 13) Synced file in unmapped upstream dir MUST hard-fail (exit 1); drifted unmapped dir warns & counts in denominator
        os.remove(synced_mbt)
        os.remove(drifted_mbt)
        unmapped_mbt = os.path.join(fake_repo, "apps/mbui/src/sfscreens/unmapped_wbtest.mbt")
        os.makedirs(os.path.dirname(unmapped_mbt), exist_ok=True)
        unmapped_body = b'test "unmapped dir test" {\n  ()\n}\n'
        open(unmapped_mbt, "wb").write(unmapped_body)
        unmapped_sha = hashlib.sha256(unmapped_body).hexdigest()
        open(app_stamp, "w", encoding="utf-8").write("# empty stamp\n")
        r13_drift = subprocess.run(
            [sys.executable, INVENTORY, "--repo-root", fake_repo, "--warn-upstream-drift"],
            capture_output=True,
            text=True,
            env=env,
        )
        open(app_stamp, "w", encoding="utf-8").write(
            f"# synced unmapped\nin {unmapped_sha} apps/mbui/src/sfscreens/unmapped_wbtest.mbt\n"
        )
        r13_synced = subprocess.run(
            [sys.executable, INVENTORY, "--repo-root", fake_repo, "--warn-upstream-drift"],
            capture_output=True,
            text=True,
            env=env,
        )
        if (
            r13_drift.returncode != 0
            or "native=0/1 [0.00%]" not in r13_drift.stdout
            or "::warning title=Upstream test inventory drift::unmapped drifted upstream directory" not in r13_drift.stdout
            or r13_synced.returncode != 1
            or "unmapped upstream directory with 1 synced test(s): apps/mbui/src/sfscreens" not in r13_synced.stderr
        ):
            sys.stderr.write(
                f"CASE 13 FAILED (drift={r13_drift.returncode}, synced={r13_synced.returncode}):\n"
                f"DRIFT: {r13_drift.stdout}\n{r13_drift.stderr}\n"
                f"SYNCED: {r13_synced.stdout}\n{r13_synced.stderr}\n"
            )
            return 1
        print("PASS 13/16: synced unmapped dir hard-fails (exit 1); drifted unmapped dir warns and counts in denominator")

        # 14) Synced `in_manual` file missing Pion test MUST hard-fail (exit 1) under --warn-upstream-drift
        os.remove(unmapped_mbt)
        manual_mbt = os.path.join(fake_repo, "apps/mbui/src/core/native.mbt")
        manual_body = b'test "manual file test" {\n  ()\n}\n'
        open(manual_mbt, "wb").write(manual_body)
        manual_sha = hashlib.sha256(manual_body).hexdigest()
        open(app_stamp, "w", encoding="utf-8").write(
            f"# synced in_manual\nin_manual {manual_sha} apps/mbui/src/core/native.mbt\n"
        )
        r14 = subprocess.run(
            [sys.executable, INVENTORY, "--repo-root", fake_repo, "--warn-upstream-drift"],
            capture_output=True,
            text=True,
            env=env,
        )
        if r14.returncode != 1 or "synced_upstream=1" not in r14.stderr:
            sys.stderr.write(f"CASE 14 FAILED (rc={r14.returncode}):\n{r14.stdout}\n{r14.stderr}\n")
            return 1
        print("PASS 14/16: synced in_manual file missing Pion test hard-fails (exit 1) under --warn-upstream-drift")

        # 15) Malformed non-hex 64-char digest in stamp file MUST hard-fail (exit 1)
        open(app_stamp, "w", encoding="utf-8").write(
            f"# bad digest\nin {'x' * 64} apps/mbui/src/core/native.mbt\n"
        )
        r15 = subprocess.run(
            [sys.executable, INVENTORY, "--repo-root", fake_repo, "--warn-upstream-drift"],
            capture_output=True,
            text=True,
            env=env,
        )
        if r15.returncode != 1 or "malformed in entry" not in r15.stderr:
            sys.stderr.write(f"CASE 15 FAILED (rc={r15.returncode}):\n{r15.stdout}\n{r15.stderr}\n")
            return 1
        print("PASS 15/16: malformed 64-char non-hex stamp digest rejected (exit 1)")

        # 16) Known-fail tests are isolated into 1-test chunks so normal passing batches never re-run
        sys.path.insert(0, SCRIPT_DIR)
        import ci_run_sharded_tests as runner_mod
        sample_tests = [(i, f"t{i}") for i in range(6)]
        chunks = runner_mod.build_chunks(sample_tests, 4, {"t1": {"expected_lines": ["x"]}, "t4": {"expected_lines": ["y"]}})
        if chunks != [[(0, "t0"), (2, "t2"), (3, "t3"), (5, "t5")], [(1, "t1")], [(4, "t4")]]:
            sys.stderr.write(f"CASE 16 FAILED: unexpected chunks={chunks}\n")
            return 1
        print("PASS 16/16: known-fail tests isolated into 1-test chunks without splitting normal batches")

    print("OK: all 16 ci_run_sharded_tests.py + inventory self-tests passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
