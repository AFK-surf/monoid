"""`--self-test` for the kept list of gaps (gaps.py): a gap not listed fails, one closed but listed fails, and this
repository's gaps are its list's."""

from __future__ import annotations

import copy
from pathlib import Path
from typing import Any

from . import gaps


def _check(cond: bool, what: str, failures: list[str]) -> None:
    if not cond:
        failures.append(what)


def _report() -> dict[str, Any]:
    return {
        "part_a_station_src": {"files": [{"path": "station/src/a.ts", "status": "covered"}, {"path": "station/src/b.ts", "status": "partial_or_stub"},
                                         {"path": "station/src/c.ts", "status": "node_only_bootstrap"}]},
        "part_b_station_tests": {"tests": [{"path": "station/test/x.test.ts", "burndown_bucket": "ported_new", "evidence": {"blackbox": "ported_new"}},
                                           {"path": "station/test/y.test.ts", "burndown_bucket": "unmapped"}]},
        "part_c_http_routes": {"routes": [{"canonical": "GET /a", "door": "member", "status": "covered"}]},
        "part_d_peer_and_hub_rpcs": {"rpcs": [{"kind": "peer_rpc", "method": "a.b", "status": "covered"},
                                              {"kind": "hub_frame_in", "method": "client.wake", "status": "other_role"}]},
        "part_e_mcp_tools": {"tools": [{"name": "chat_post", "status": "covered", "ignored_params": []}]},
        "part_f_stubs_and_501": {"findings": [{"file": "pion/x.pion", "kind": "http_501", "line": 3, "snippet": 'said(501,  "no")', "tier": "stub"},
                                              {"file": "pion/y.pion", "kind": "http_503_stub", "line": 9, "snippet": "x", "tier": "runtime_guard"}]},
    }


def fixtures(failures: list[str]) -> int:
    rep = _report()
    now = gaps.gap_items(rep)
    _check(now == {"A": ["station/src/b.ts"], "B": ["unmapped station/test/y.test.ts"], "M": [], "C": [], "D": [], "E": [], "F": ['pion/x.pion http_501 said(501, "no")']},
           f"gaps are named one by one, a runtime guard and another role's frames none: {now}", failures)
    kept = {p: {i: "since the list began" for i in now[p]} for p in gaps.PARTS}
    _check(gaps.check_gaps(now, kept) == [], "the gaps of a tree are its list's", failures)
    worse = copy.deepcopy(rep)
    worse["part_c_http_routes"]["routes"].append({"canonical": "GET /pool/hosts", "door": "member", "status": "missing"})
    worse["part_b_station_tests"]["tests"].append({"path": "station/test/share-pool.test.ts", "burndown_bucket": "unmapped"})
    worse["part_f_stubs_and_501"]["findings"][0]["line"] = 40
    errs = gaps.check_gaps(gaps.gap_items(worse), kept)
    _check(len(errs) == 2 and any("GET /pool/hosts (member): missing" in e for e in errs) and any("unmapped station/test/share-pool.test.ts" in e for e in errs),
           f"a new missing route and a new unmapped test fail, a finding moved to another line does not: {errs}", failures)
    worse["part_e_mcp_tools"]["tools"][0]["ignored_params"] = ["thread"]
    _check(any("chat_post ignores thread" in e for e in gaps.check_gaps(gaps.gap_items(worse), kept)), "a tool's ignored parameter is a gap", failures)
    down = copy.deepcopy(rep)
    down["part_b_station_tests"]["tests"][0].update(burndown_bucket="partial", evidence={"blackbox": "partial"})
    derrs = gaps.check_gaps(gaps.gap_items(down), kept)
    _check(len(derrs) == 2 and any("part B: new gap 'partial station/test/x.test.ts'" in e for e in derrs)
           and any("part M: new gap 'station/test/x.test.ts'" in e for e in derrs),
           f"a test stepping down to partial, in the burndown and in the black-box manifest, is a new gap each: {derrs}", failures)
    closed = copy.deepcopy(rep)
    closed["part_a_station_src"]["files"][1]["status"] = "covered"
    _check(gaps.check_gaps(gaps.gap_items(closed), kept) == ["part A: 'station/src/b.ts' is closed: take it out of " + gaps.BASELINE_REL],
           "a gap closed but still listed fails until it is taken out", failures)
    unsaid = {**kept, "A": {"station/src/b.ts": " "}}
    _check(any("says not where it came from" in e for e in gaps.check_gaps(now, unsaid)), "a listed gap says where it came from", failures)
    _check(gaps.check_gaps(now, {"A": {}}) != [], "a list missing a part is refused", failures)
    return 8


def goldens(repo: Path, report: dict[str, Any], failures: list[str]) -> int:
    errs = gaps.check_gaps(gaps.gap_items(report), gaps.read_baseline(repo))
    _check(errs == [], "the parity gaps are the kept list's (" + gaps.BASELINE_REL + "): " + "; ".join(errs), failures)
    return 1
