"""Part B's three layers of evidence for a `station/test/*.test.ts`, never folded into one another.

- `unit_ported`: a `test_coverage_*.json` ledger says `ported_new`/`covered_existing` and cites Pion tests for it (unit
  or integration tests in the Pion workspaces; they never start `stillfail-station-pion`).
- `blackbox`: `pion/station-host/e2e/blackbox-suites.json` names a black-box suite that runs it against the real binary,
  `ported_new` (every assertion) or `partial` (its `missing_assertions` still missing). A ledger's `ported_new` the
  manifest calls `partial` is a conflict, counted and listed, and the test is `partial` in the burndown.
- `real_binary_verified`: only from a `run-node-http-blackbox.mjs --json` run handed in with `--blackbox-results`:
  the run's tree is this one (`git_sha` = HEAD, `git_dirty` false), its manifest is this one (SHA-256), its binary's
  SHA-256 is the binary's now (`--binary`, else the path the run names), and every case the manifest cites for a
  `ported_new` entry passed, not skipped, in a suite with no failure, skip or cancel. Nothing else counts: no
  results, stale or dirty results, a wrong digest, a skip, a `partial` entry, or a suite only named in a file's head.

A Node test file may be cited by several entries, one a suite file (each cited case runs and passes in its own entry's
suite), all of one status: it is verified only once every one of them is.

A manifest entry's optional `node_cases` maps a cited case to the Node test cases (`test("…")` names in its `ts_file`)
it stands for; each name must be cited and declared there.

A `ported_new` entry's optional `node_internal` lists the Node test's assertions on Node's in-process implementation
alone, which no run of the binary can observe (an `EXPLAIN QUERY PLAN`, a SQLite authorizer, an in-process TestClock or
mock, a structured log field): each `{assertion, why, pion_refs}`, its `pion_refs` (`file::test`) naming Pion tests that
exist and declare that test. What the binary shows (an HTTP status, header or body, the store or a file as written, a
process, an SSE, WebSocket or MCP exchange) is never `node_internal`: untested, the entry stays `partial`. Part B counts
`ported_new` as `pure_blackbox` and `blackbox_plus_node_internal` apart, and every `node_internal` assertion."""

from __future__ import annotations

import hashlib
import json
import posixpath
import re
import subprocess
from pathlib import Path
from typing import Any

from .common import read_text
from .part_b import BLACKBOX_MANIFEST_REL, TEST_SOURCE_EXTS, _find_declared_test_names, _parse_pion_ref

RESULTS_SCHEMA = "stillfail-blackbox-results/1"
_HEX64 = re.compile(r"^[0-9a-f]{64}$")


def sha256_file(path: Path) -> str | None:
    try:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return None


def git_head(repo: Path) -> str | None:
    try:
        return subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return None


def manifest_entries(repo: Path) -> list[dict[str, Any]]:
    p = repo / BLACKBOX_MANIFEST_REL
    if not p.is_file():
        return []
    try:
        data = json.loads(read_text(p))
    except json.JSONDecodeError:
        return []
    raw = data if isinstance(data, list) else (data.get("suites") or data.get("entries") or []) if isinstance(data, dict) else []
    return [e for e in raw if isinstance(e, dict)]


def _ts_path(e: dict[str, Any]) -> str:
    ts = str(e.get("ts_file") or "").strip()
    return ts if ts.startswith("station/test/") else f"station/test/{ts}"


def _cited(e: dict[str, Any]) -> list[str]:
    out: list[str] = []
    if isinstance(e.get("suite_name"), str) and e["suite_name"].strip():
        out.append(e["suite_name"].strip())
    for n in e.get("test_names") or []:
        if isinstance(n, str) and n.strip() and n.strip() not in out:
            out.append(n.strip())
    return out


def validate_node_cases(repo: Path, entries: list[dict[str, Any]]) -> list[str]:
    errors: list[str] = []
    for e in entries:
        nc = e.get("node_cases")
        if nc is None:
            continue
        ts = _ts_path(e)
        if not isinstance(nc, dict):
            errors.append(f"{ts}: node_cases must map a cited case to a list of Node case names")
            continue
        node_file = repo / ts
        declared = _find_declared_test_names(read_text(node_file), is_ts=True) if node_file.is_file() else set()
        cited = set(_cited(e))
        for case, names in nc.items():
            if case not in cited:
                errors.append(f"{ts}: node_cases names {case!r}, which the entry does not cite")
            if not isinstance(names, list) or not names or not all(isinstance(x, str) and x for x in names):
                errors.append(f"{ts}: node_cases[{case!r}] must be a non-empty list of names")
                continue
            for x in names:
                if x not in declared:
                    errors.append(f"{ts}: node_cases[{case!r}] names {x!r}, which {ts} does not declare")
    return errors


def validate_node_internal(repo: Path, entries: list[dict[str, Any]]) -> list[str]:
    errors: list[str] = []
    for e in entries:
        ni = e.get("node_internal")
        if ni is None:
            continue
        ts = _ts_path(e)
        if e.get("status") != "ported_new":
            errors.append(f"{ts}: node_internal is only for a ported_new entry (a partial one lists what is missing)")
        if not isinstance(ni, list) or not ni:
            errors.append(f"{ts}: node_internal must be a non-empty list")
            continue
        for i, item in enumerate(ni):
            where = f"{ts}: node_internal[{i}]"
            if not isinstance(item, dict):
                errors.append(f"{where} must be an object")
                continue
            for k in ("assertion", "why"):
                if not isinstance(item.get(k), str) or not item[k].strip():
                    errors.append(f"{where} needs a non-empty {k}")
            refs = item.get("pion_refs")
            if not isinstance(refs, list) or not refs:
                errors.append(f"{where} needs pion_refs naming the Pion tests of that implementation")
                continue
            for ref in refs:
                f, t = _parse_pion_ref(ref)
                if not f or not t:
                    errors.append(f"{where}: pion_ref {ref!r} must name file::test")
                    continue
                if ".." in Path(f).parts or f.startswith("/") or not f.startswith("pion/"):
                    errors.append(f"{where}: pion_ref {f} is not a Pion test under pion/")
                    continue
                target = repo / posixpath.normpath(f)
                test_named = target.name.endswith(("_test.pion", ".test.ts", ".test.mjs")) or any(
                    d in ("tests", "test", "e2e", "integration") for d in Path(f).parts[:-1])
                if not target.is_file() or target.suffix not in TEST_SOURCE_EXTS or not test_named:
                    errors.append(f"{where}: pion_ref file {f} does not exist or is no test source")
                    continue
                if t not in _find_declared_test_names(read_text(target), is_ts=target.suffix in (".ts", ".mjs", ".js")):
                    errors.append(f"{where}: {f} declares no test {t!r}")
    return errors


def verify_blackbox_results(
    results: Any,
    *,
    head: str | None,
    manifest_digest: str | None,
    binary_digest: str | None,
    entries: list[dict[str, Any]],
) -> dict[str, Any]:
    """Which Node tests the run proves on the real binary (pure: the caller reads the tree, the files and digests)."""
    refused: list[str] = []
    if not isinstance(results, dict) or results.get("schema") != RESULTS_SCHEMA:
        refused.append(f"not a {RESULTS_SCHEMA} run (run-node-http-blackbox.mjs --json)")
        return {"accepted": False, "refused": refused, "verified": [], "cases_verified": 0, "node_cases_verified": 0, "not_verified": {}}
    if not head or results.get("git_sha") != head:
        refused.append(f"run of tree {results.get('git_sha')!r}, not this one ({head!r})")
    if results.get("git_dirty") is not False:
        refused.append("run of a tree with uncommitted changes")
    if not manifest_digest or results.get("manifest_sha256") != manifest_digest:
        refused.append("run against another blackbox-suites.json")
    got = results.get("station_binary_sha256")
    if not isinstance(got, str) or not _HEX64.match(got):
        refused.append("run names no SHA-256 of its binary")
    elif binary_digest is None:
        refused.append("the binary the run names cannot be read to check its SHA-256")
    elif got != binary_digest:
        refused.append(f"binary SHA-256 {got[:12]}… is not the binary's now ({binary_digest[:12]}…)")
    if refused:
        return {"accepted": False, "refused": refused, "verified": [], "cases_verified": 0, "node_cases_verified": 0, "not_verified": {}}

    by_suite: dict[str, dict[str, Any]] = {}
    for r in results.get("results") or []:
        if isinstance(r, dict):
            by_suite[posixpath.normpath(str(r.get("suite") or "").replace("\\", "/"))] = r
    verified: dict[str, tuple[int, int]] = {}
    not_verified: dict[str, str] = {}
    for e in entries:
        ts = _ts_path(e)
        if e.get("status") != "ported_new":
            not_verified[ts] = "manifest says partial"
            continue
        sf = posixpath.normpath(str(e.get("suite_file") or "").strip())
        r = by_suite.get(sf)
        if r is None:
            not_verified[ts] = f"{sf} was not in the run"
            continue
        if not r.get("ok") or r.get("failed") or r.get("skipped") or r.get("cancelled"):
            not_verified[ts] = f"{sf} failed, skipped or was cancelled in the run"
            continue
        passed = {str(x).strip() for x in r.get("passed") or []}
        skipped = {str(x).strip() for x in r.get("skippedNames") or []}
        names = _cited(e)
        short = [n for n in names if n not in passed or n in skipped]
        if not names or short:
            not_verified[ts] = f"cited cases did not pass: {short}"
            continue
        c, nc = verified.get(ts, (0, 0))
        verified[ts] = (c + len(names), nc + sum(len(v) for v in (e.get("node_cases") or {}).values() if isinstance(v, list)))
    whole = {ts: v for ts, v in verified.items() if ts not in not_verified}
    return {
        "accepted": True,
        "refused": [],
        "verified": sorted(whole),
        "cases_verified": sum(v[0] for v in whole.values()),
        "node_cases_verified": sum(v[1] for v in whole.values()),
        "not_verified": dict(sorted(not_verified.items())),
    }


def layers(report_b: dict[str, Any], entries: list[dict[str, Any]]) -> dict[str, Any]:
    groups: dict[str, list[dict[str, Any]]] = {}
    for e in entries:
        groups.setdefault(_ts_path(e), []).append(e)
    mstatus = {ts: es[0].get("status") for ts, es in groups.items()}
    unit = conflicts = 0
    conflict_list: list[str] = []
    unit_only = 0
    for r in report_b["tests"]:
        ll = r.get("ledger_layers") or {}
        is_unit = ll.get("base_status") in ("ported_new", "covered_existing") and ll.get("unit_refs", 0) > 0
        r["evidence"] = {"unit_ported": is_unit, "blackbox": mstatus.get(r["path"]), "manifest_conflict": bool(ll.get("manifest_conflict"))}
        unit += is_unit
        if ll.get("manifest_conflict"):
            conflicts += 1
            conflict_list.append(r["path"])
        if is_unit and r["path"] not in mstatus:
            unit_only += 1
    partial = [ts for ts, s in mstatus.items() if s == "partial"]
    ported = [ts for ts, s in mstatus.items() if s == "ported_new"]
    with_internal = [ts for ts in ported if any(e.get("node_internal") for e in groups[ts])]
    return {
        "ported_new_split": {"pure_blackbox": len(ported) - len(with_internal), "blackbox_plus_node_internal": len(with_internal)},
        "node_internal_assertions": sum(len(e.get("node_internal") or []) for ts in with_internal for e in groups[ts]),
        "unit_ported": unit,
        "unit_ported_without_blackbox": unit_only,
        "blackbox_manifest": {"suites": len(entries), "ported_new": len(ported), "partial": len(partial)},
        "manifest_partial_vs_ledger_ported_new": {"count": conflicts, "of_partial": len(partial), "tests": sorted(conflict_list)},
        "missing_assertions": sum(len({m for e in groups[ts] for m in e.get("missing_assertions") or []}) for ts in partial),
        "static_binary_mentions": {k: sum(r.get("sub_status") == k for r in report_b["tests"]) for k in ("already_runs_pion_bin", "covered_in_pion_e2e")},
    }


def evidence_report(repo: Path, report_b: dict[str, Any], results_path: str | None = None, binary: str | None = None) -> dict[str, Any]:
    entries = manifest_entries(repo)
    out = layers(report_b, entries)
    out["node_cases_errors"] = validate_node_cases(repo, entries)
    out["node_internal_errors"] = validate_node_internal(repo, entries)
    if results_path is None:
        out["real_binary_verified"] = {"count": 0, "why": "no --blackbox-results given: nothing is verified on the real binary"}
        return out
    try:
        results = json.loads(Path(results_path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        results = None
        out["real_binary_verified"] = {"count": 0, "accepted": False, "refused": [f"cannot read {results_path}: {exc}"]}
        return out
    bin_path = binary or (results.get("binary") if isinstance(results, dict) else None)
    v = verify_blackbox_results(
        results,
        head=git_head(repo),
        manifest_digest=sha256_file(repo / BLACKBOX_MANIFEST_REL),
        binary_digest=sha256_file(Path(bin_path)) if bin_path else None,
        entries=entries,
    )
    v["count"] = len(v["verified"])
    out["real_binary_verified"] = v
    for r in report_b["tests"]:
        r.setdefault("evidence", {})["real_binary_verified"] = r["path"] in v["verified"]
    return out
