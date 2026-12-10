"""`--self-test` for Part B's layers of evidence (evidence.py) and `--loc` (loc.py): a run that is not this tree's,
a wrong digest, a skip, a `partial` entry or a suite only named never becomes `real_binary_verified`; a ledger's
`ported_new` the manifest calls `partial` is counted; the line count is the rule's."""

from __future__ import annotations

import os
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from . import evidence, loc

SUITE = "pion/station-host/tests/e2e/blackbox-http-demo.test.ts"
H = "a" * 64
B = "b" * 64


def _check(cond: bool, what: str, failures: list[str]) -> None:
    if not cond:
        failures.append(what)


def _run(**over: Any) -> dict[str, Any]:
    run: dict[str, Any] = {
        "schema": evidence.RESULTS_SCHEMA, "git_sha": "c0ffee", "git_dirty": False, "manifest_sha256": H,
        "station_binary_sha256": B,
        "results": [{"suite": SUITE, "ok": True, "passed": ["bb: one", "bb: two"], "failed": [], "skipped": 0,
                     "skippedNames": [], "cancelled": 0}],
    }
    run.update(over)
    return run


def fixtures(failures: list[str]) -> int:
    entries = [
        {"ts_file": "station/test/full.test.ts", "suite_file": SUITE, "status": "ported_new", "test_names": ["bb: one", "bb: two"],
         "node_cases": {"bb: one": ["a", "b"]}},
        {"ts_file": "station/test/part.test.ts", "suite_file": SUITE, "status": "partial", "test_names": ["bb: one"], "missing_assertions": ["x"]},
        {"ts_file": "station/test/gone.test.ts", "suite_file": "pion/station-host/tests/e2e/blackbox-http-gone.test.ts",
         "status": "ported_new", "test_names": ["bb: g"]},
    ]
    v = lambda run, **kw: evidence.verify_blackbox_results(  # noqa: E731
        run, head=kw.get("head", "c0ffee"), manifest_digest=kw.get("manifest", H), binary_digest=kw.get("binary", B), entries=entries)

    ok = v(_run())
    _check(ok["accepted"] and ok["verified"] == ["station/test/full.test.ts"] and ok["cases_verified"] == 2 and ok["node_cases_verified"] == 2,
           f"a run of this tree, manifest and binary verifies its ported_new entry: {ok}", failures)
    _check(ok["not_verified"].get("station/test/part.test.ts") == "manifest says partial",
           f"a partial entry is never verified, however its cases pass: {ok}", failures)
    _check("not in the run" in ok["not_verified"].get("station/test/gone.test.ts", ""),
           f"a suite the run did not run (only named) is not verified: {ok}", failures)
    for label, got in (
        ("stale tree", v(_run(), head="beef")),
        ("dirty tree", v(_run(git_dirty=True))),
        ("dirty unknown", v(_run(git_dirty=None))),
        ("other manifest", v(_run(), manifest="c" * 64)),
        ("wrong binary digest", v(_run(), binary="d" * 64)),
        ("unreadable binary", v(_run(), binary=None)),
        ("no digest", v(_run(station_binary_sha256=None))),
        ("old schema", v({k: x for k, x in _run().items() if k != "schema"})),
    ):
        _check(not got["accepted"] and got["verified"] == [] and got["refused"], f"{label} refuses the whole run: {got}", failures)
    skipped = _run(results=[{"suite": SUITE, "ok": False, "passed": ["bb: one"], "failed": [], "skipped": 1, "skippedNames": ["bb: two"], "cancelled": 0}])
    _check(v(skipped)["verified"] == [], "a skipped cited case is never verified", failures)
    lying = _run(results=[{"suite": SUITE, "ok": True, "passed": ["bb: one", "bb: two"], "failed": [], "skipped": 0, "skippedNames": ["bb: two"], "cancelled": 0}])
    _check(v(lying)["verified"] == [], "a case both passed and skipped is never verified", failures)
    failed = _run(results=[{"suite": SUITE, "ok": False, "passed": ["bb: one", "bb: two"], "failed": ["bb: three"], "skipped": 0, "cancelled": 0}])
    _check(v(failed)["verified"] == [], "a suite with a failed case verifies nothing", failures)
    short = _run(results=[{"suite": SUITE, "ok": True, "passed": ["bb: one"], "failed": [], "skipped": 0, "cancelled": 0}])
    _check(v(short)["verified"] == [], "an entry whose every cited case did not pass is not verified", failures)
    # A Node test file cited by two suite files: verified once both ran and passed, never on one half.
    TWO = "pion/station-host/tests/e2e/blackbox-http-demo-two.test.ts"
    entries.append({"ts_file": "station/test/full.test.ts", "suite_file": TWO, "status": "ported_new", "test_names": ["bb: three"]})
    halves = _run(results=[*_run()["results"], {"suite": TWO, "ok": True, "passed": ["bb: three"], "failed": [], "skipped": 0, "cancelled": 0}])
    _check(v(halves)["verified"] == ["station/test/full.test.ts"] and v(halves)["cases_verified"] == 3,
           f"a Node test file split over two suites is verified once both pass: {v(halves)}", failures)
    _check(v(_run())["verified"] == [] and "not in the run" in v(_run())["not_verified"]["station/test/full.test.ts"],
           f"one half of a split Node test file verifies nothing: {v(_run())}", failures)
    entries.pop()
    n = 18

    # Layers: a ledger's ported_new the manifest calls partial is counted, listed and partial.
    rep_b = {"tests": [
        {"path": "station/test/full.test.ts", "sub_status": "covered_in_pion_e2e", "ledger_layers": {"base_status": "ported_new", "unit_refs": 2}},
        {"path": "station/test/part.test.ts", "sub_status": "covered_in_pion_e2e",
         "ledger_layers": {"base_status": "ported_new", "unit_refs": 1, "manifest_conflict": True}},
        {"path": "station/test/unit.test.ts", "sub_status": "needs_pion_port", "ledger_layers": {"base_status": "ported_new", "unit_refs": 1}},
        {"path": "station/test/none.test.ts", "sub_status": "needs_pion_port", "ledger_layers": {"base_status": "ported_new", "unit_refs": 0}},
    ]}
    lay = evidence.layers(rep_b, entries)
    _check(lay["unit_ported"] == 3 and lay["unit_ported_without_blackbox"] == 1
           and lay["manifest_partial_vs_ledger_ported_new"] == {"count": 1, "of_partial": 1, "tests": ["station/test/part.test.ts"]}
           and lay["missing_assertions"] == 1 and lay["static_binary_mentions"]["covered_in_pion_e2e"] == 2,
           f"layers count unit_ported, the manifest and conflicts apart: {lay}", failures)
    _check(rep_b["tests"][3]["evidence"]["unit_ported"] is False, "a ported_new ledger citing no Pion test is not unit_ported", failures)
    n += 2

    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        (tmp / "station" / "test").mkdir(parents=True)
        (tmp / "station" / "test" / "full.test.ts").write_text('test("a", () => {});\ntest("b", () => {});\n', encoding="utf-8")
        errs = evidence.validate_node_cases(tmp, [
            {**entries[0], "node_cases": {"bb: one": ["a", "c"], "bb: nope": ["a"]}},
        ])
        _check(any("'c'" in e for e in errs) and any("bb: nope" in e for e in errs) and len(errs) == 2,
               f"node_cases names only cited cases and declared Node cases: {errs}", failures)
        _check(evidence.validate_node_cases(tmp, [entries[0]]) == [], "valid node_cases pass", failures)
        n += 2

        # node_internal: only on ported_new, each item's assertion and why said, its pion_refs real Pion tests.
        (tmp / "pion" / "pkg" / "src").mkdir(parents=True)
        (tmp / "pion" / "pkg" / "src" / "plan_test.pion").write_text('test "the read uses its index" { () }\n', encoding="utf-8")
        (tmp / "pion" / "pkg" / "src" / "plan.pion").write_text('fn f() -> Unit { () }\n', encoding="utf-8")
        good = {"assertion": "EXPLAIN QUERY PLAN uses an index", "why": "a query plan is Node's own SQL",
                "pion_refs": ["pion/pkg/src/plan_test.pion::the read uses its index"]}
        ok_entry = {**entries[0], "node_internal": [good]}
        _check(evidence.validate_node_internal(tmp, [ok_entry]) == [], "a node_internal citing a real Pion test passes", failures)
        bad = evidence.validate_node_internal(tmp, [
            {**entries[1], "node_internal": [good]},
            {**entries[0], "node_internal": []},
            {**entries[0], "node_internal": [{**good, "pion_refs": []}]},
            {**entries[0], "node_internal": [{**good, "why": " "}]},
            {**entries[0], "node_internal": [{**good, "pion_refs": ["pion/pkg/src/plan_test.pion::no such test"]}]},
            {**entries[0], "node_internal": [{**good, "pion_refs": ["pion/pkg/src/missing_test.pion::x"]}]},
            {**entries[0], "node_internal": [{**good, "pion_refs": ["pion/pkg/src/plan.pion::x"]}]},
            {**entries[0], "node_internal": [{**good, "pion_refs": ["station/test/full.test.ts::a"]}]},
            {**entries[0], "node_internal": [{**good, "pion_refs": ["pion/pkg/src/plan_test.pion"]}]},
        ])
        for want in ("only for a ported_new", "non-empty list", "needs pion_refs", "non-empty why", "declares no test 'no such test'",
                     "missing_test.pion does not exist", "plan.pion does not exist or is no test source", "not a Pion test", "must name file::test"):
            _check(any(want in e for e in bad), f"node_internal refuses ({want}): {bad}", failures)
        lay2 = evidence.layers({"tests": []}, [ok_entry, entries[1], entries[2]])
        _check(lay2["ported_new_split"] == {"pure_blackbox": 1, "blackbox_plus_node_internal": 1} and lay2["node_internal_assertions"] == 1,
               f"ported_new is counted pure_blackbox and blackbox_plus_node_internal apart: {lay2}", failures)
        n += 11

        # --loc: tracked files only, .pion/.ts only, prod vs test, the three groups apart, > 800-line prod files.
        files = {
            "station/src/a.ts": "x\n" * 801, "station/src/a.test.ts": "t\n" * 3, "station/test/b.test.ts": "t\n" * 4,
            "station/src/notes.md": "m\n" * 9, "pion/station/packages/p/src/p.pion": "p\n" * 5 + "last",
            "pion/station/packages/p/src/p_test.pion": "t\n" * 2, "pion/station-main/packages/q/src/q.pion": "q\n" * 7,
            "pion/station-host/host_x/src/x.pion": "h\n" * 900, "pion/station-host/tests/e2e/y.test.ts": "e\n" * 6,
            "pion/station-host/tests/helper.mjs": "z\n" * 5,
        }
        for rel_p, body in files.items():
            fp = tmp / rel_p
            fp.parent.mkdir(parents=True, exist_ok=True)
            fp.write_text(body, encoding="utf-8")
        (tmp / "pion" / "station-main" / "untracked.pion").write_text("u\n" * 50, encoding="utf-8")
        clean_env = {k: v for k, v in os.environ.items() if k not in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES")}
        subprocess.run(["git", "init", "-q", str(tmp)], check=True, env=clean_env)
        subprocess.run(["git", "-C", str(tmp), "add", *files.keys()], check=True, env=clean_env)
        rep = loc.loc_report(tmp)["groups"]
        _check(rep["node_only"]["prod"] == {"files": 1, "lines": 801} and rep["node_only"]["test"] == {"files": 2, "lines": 7}
               and rep["node_only"]["big_prod"]["files"] == 1 and rep["node_only"]["big_prod"]["pct_of_prod_files"] == 100.0,
               f"--loc node_only: station/src prod, tests apart, > 800 listed: {rep['node_only']}", failures)
        _check(rep["shared"]["prod"] == {"files": 1, "lines": 6} and rep["shared"]["test"] == {"files": 1, "lines": 2},
               f"--loc shared is pion/station alone, a last line without newline counted: {rep['shared']}", failures)
        _check(rep["pion_only"]["prod"] == {"files": 2, "lines": 907} and rep["pion_only"]["test"] == {"files": 1, "lines": 6}
               and [x["file"] for x in rep["pion_only"]["big_prod_files"]] == ["pion/station-host/host_x/src/x.pion"],
               f"--loc pion_only: tracked .pion/.ts only (no .md, .mjs, untracked): {rep['pion_only']}", failures)
        n += 3
    return n


def goldens(repo: Path, report: dict[str, Any], failures: list[str]) -> int:
    ev = report["part_b_station_tests"]["evidence"]
    entries = evidence.manifest_entries(repo)
    rows = {r["path"]: r for r in report["part_b_station_tests"]["tests"]}
    want = sorted({evidence._ts_path(e) for e in entries if e.get("status") == "partial"
                  and (rows.get(evidence._ts_path(e), {}).get("ledger_layers") or {}).get("base_status") == "ported_new"})
    _check(ev["manifest_partial_vs_ledger_ported_new"]["tests"] == want,
           f"every manifest partial over a ledger's ported_new is counted: {ev['manifest_partial_vs_ledger_ported_new']} vs {want}", failures)
    _check(all(rows[t]["burndown_bucket"] == "partial" for t in want if t in rows), "conflicted tests are partial in the burndown", failures)
    _check(ev["node_cases_errors"] == [], f"blackbox-suites.json node_cases: {ev['node_cases_errors']}", failures)
    _check(ev["node_internal_errors"] == [], f"blackbox-suites.json node_internal: {ev['node_internal_errors']}", failures)
    return 4


