"""`--self-test`: the audit's own regression checks, so the ruler cannot quietly start lying.

Fixtures (synthetic sources fed to the same extractors) pin each rule against a false "covered": a prefix-served
method with no handler, a method a Pion file only sends, a test that only names a Pion binary, a JSON schema's quoted
keys, a regex alternation, member dispatch idioms. Goldens on this repository pin the cases the audit once got wrong,
each stated with the condition it holds under (checked by a plain search independent of the extractor), so a real fix
in the station updates the golden by itself rather than failing it."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from . import mcp, node_routes, part_b, pion_routes, rpcs
from .common import pion_prod_files, read_text, rel, walk_files
from .part_c import route_status
from .regex_paths import expand
from .report import format_summary


def _check(cond: bool, what: str, failures: list[str]) -> None:
    if not cond:
        failures.append(what)


def fixtures(failures: list[str]) -> int:
    n = 0

    # Regex routes: an alternation is a route each; the trailing `(?:\/.*)?` is dropped.
    got = expand(r"^\/*sessions\/+([^/]+)\/+(stop|cancel-retry|retry|reassign|evict|warm|compact|clear|settings)(?:\/.*)?$")
    _check(len(got) == 9 and "/sessions/:p/cancel-retry" in got, f"alternation expands to 9 routes, got {got}", failures)
    got = expand(r"^\/*threads\/+([^/]+)\/+(read|hidden|muted|title|keep|dismissed|closed-card)(?:\/.*)?$")
    _check(len(got) == 7 and "/threads/:p/closed-card" in got, f"alternation expands to 7 routes, got {got}", failures)
    n += 2

    # Part D: a prefix serve covers nothing by itself; a client's request literal is never a handler.
    pion = rpcs.pion_served([
        ("pion/station-host/host_upkeep/src/share.pion", 'fn start(plane : P) -> Unit { let _ = plane.serve(["share."],base_codec::json_obj([]),h,0L) }\n'
         'fn serve(r : Req) -> Unit {\n  match r.method {\n    "share.status" => status(r)\n    _ => r.answer(Err("unknown"))\n  }\n}\n'),
        ("pion/station-host/host_sessions/src/member_rigs.pion", 'fn ask_log(p : P) -> Unit { let rpc = base_codec::json_obj([("method", base_codec::json_str("rig.log"))]) ; p.ask(rpc) }\n'),
    ])
    node = rpcs.node_served([("station/src/share/index.ts", 'switch (method) { case "share.status": return 1; case "share.slotClaim": return 2; }\n'),
                             ("station/src/rig/module.ts", 'switch (r.method) { case "rig.log": return 3; }\n')])
    res = {x["method"]: x["status"] for x in rpcs.compare(node, pion, [], set())["rpcs"]}
    _check(res.get("share.status") == "covered", f"share.status with an arm is covered, got {res}", failures)
    _check(res.get("share.slotClaim") == "missing", f"share.slotClaim behind a bare share. prefix is missing, got {res}", failures)
    _check(res.get("rig.log") == "missing", f"rig.log only sent (json_str) is missing, got {res}", failures)
    n += 3

    # Part E: JSON-quoted schema keys.
    tools = mcp.node_tools_of([("station/src/tools/x.ts", 'export const X = {\n  name: "chat_post",\n  inputSchema: {\n    "type": "object",\n    "properties": {\n'
                                '      "to": { "type": "string", "description": "a {brace} in words" },\n      "text": { "type": "string" },\n'
                                '      "card": { "type": "object", "properties": { "inner": { "type": "string" } } }\n    }\n  }\n};\n'
                                'export const Y = { name: "plain", inputSchema: { type: "object", properties: { a: { type: "string" }, b: {} } } };\n')])
    by = {t["name"]: t["params"] for t in tools}
    _check(by.get("chat_post") == ["card", "text", "to"], f"quoted JSON schema keys are read, got {by}", failures)
    _check(by.get("plain") == ["a", "b"], f"bare schema keys are read, got {by}", failures)
    n += 2

    # Part B: naming a binary or importing the reader is not running it; resolving and spawning it is.
    res_b = {"mbStationBinary": "station", "pionBinary": "reader"}
    _check(part_b.launch_evidence('import { read } from "../src/read/pool.ts";\nconst names = ["natives/stillfail-station-pion", "stillfail-pion"];\n', res_b)[0] is None,
           "a test that only names stillfail-station-pion runs nothing", failures)
    _check(part_b.launch_evidence('const binary = mbStationBinary();\nif (binary !== null) assert.ok(existsSync(binary));\n', res_b)[0] is None,
           "a test that only checks the binary exists runs nothing", failures)
    _check(part_b.launch_evidence('const binary = mbStationBinary();\nconst child = spawn(binary!, ["run"]);\n', res_b)[0] == "station",
           "a test that spawns the resolved Pion station runs it", failures)
    n += 3

    # Part C, Pion side: the member door's idioms, and a refusal-only branch never a route.
    src = '''fn member_route(ask : host_mesh::MemberAsk, path : String) -> host_http::Reply {
  let parts = path.split("/")
  let n = parts.length()
  let key = if n >= 3 && parts[1] == "sessions" { parts[2] } else { "" }
  if ask.method == "GET" && path == "/copies/settings" { return reply(200, "{}") }
  match (ask.method,n) {
    ("POST",4) if key != "" && parts[3] == "archive" => reply(200,"{}")
    ("GET",4) if key != "" && parts[3] == "uses" => said(404,"no")
    _ => said(404, "this station does not serve it")
  }
}
fn drive(ask : host_mesh::MemberAsk, path : String) -> Option[host_http::Reply] {
  let action = match (ask.method,path) {
    ("GET","/drive") => "get"
    ("POST","/drive/zip") | ("POST","/drive/stage") => "zip"
    _ => return Some(said(404,"no"))
  }
  Some(reply(200, action))
}
fn profile(ask : host_mesh::MemberAsk, path : String) -> Option[host_http::Reply] {
  if ask.method != "POST" || !path.starts_with("/profiles/") { return None }
  let parts = path.split("/")
  if parts.length() != 4 { return None }
  let action = parts[3]
  if action != "check" && action != "quota" { return None }
  match action {
    "check" => Some(said(501, "not yet"))
    _ => Some(reply(200, "{}"))
  }
}
'''
    routes, _ = pion_routes.member_routes_of([("pion/station-host/host_sessions/src/fixture.pion", src)], [])
    got_c = {r["canonical"]: r["is_501"] for r in routes}
    want = {"GET /copies/settings": False, "POST /sessions/:p/archive": False, "GET /drive": False, "POST /drive/zip": False,
            "POST /drive/stage": False, "POST /profiles/:p/check": True, "POST /profiles/:p/quota": False}
    for k, v in want.items():
        _check(k in got_c and got_c[k] == v, f"member fixture route {k} (501={v}), got {sorted(got_c)}", failures)
    _check("GET /sessions/:p/uses" not in got_c, "a branch that only refuses is no route", failures)
    _check(not any(k.startswith("GET /profiles") for k in got_c), "a method guard holds after it (no GET under POST-only)", failures)
    n += len(want) + 2
    return n


def goldens(repo: Path, report: dict[str, Any], failures: list[str]) -> int:
    a, b, c, d, e, f = (report[k] for k in ("part_a_station_src", "part_b_station_tests", "part_c_http_routes", "part_d_peer_and_hub_rpcs", "part_e_mcp_tools", "part_f_stubs_and_501"))
    n = 0
    # E: the 23 tools whose JSON schemas once read as having no parameters.
    for name in ("chat_post", "chat_state", "session_send", "slack_api", "chat_read", "station_use", "login"):
        row = mcp.tool_row(e, name)
        _check(row is not None and len(row["params"]) > 0, f"{name} has its parameters read, got {row and row['params']}", failures)
        n += 1
    cp = mcp.tool_row(e, "chat_post")
    _check(cp is not None and {"to", "text", "kind", "card"} <= set(cp["params"]), "chat_post's schema reads to/text/kind/card", failures)
    _check(e["tools_without_properties"] == [], f"every Node tool's schema has properties read: {e['tools_without_properties']}", failures)
    n += 2

    # C: a vault route no Pion vault code answers is missing (by a plain search of host_vault, apart from the parser).
    vault_txt = "\n".join(read_text(p) for p in walk_files(repo / "pion" / "station-host" / "host_vault" / "src", (".pion",)) if not p.name.endswith("_test.pion"))
    if '"/uses"' not in vault_txt and '"uses"' not in vault_txt:
        _check(route_status(c, "GET", "/vault/uses") == "missing", f"GET /vault/uses is missing, got {route_status(c, 'GET', '/vault/uses')}", failures)
        n += 1
    for meth, path in (("POST", "/sessions/:p/stop"), ("POST", "/sessions/:p/cancel-retry"), ("PUT", "/threads/:p/closed-card"), ("PUT", "/threads/:p/dismissed")):
        _check(route_status(c, meth, path) is not None, f"Node route {meth} {path} is extracted (alternation expanded)", failures)
        n += 1
    _check(not any(re.search(r"[(|)\[\]]", x["path"]) for x in c["routes"]), "no Node route keeps regex syntax in its path", failures)
    door_set = {x["door"] for x in c["routes"]}
    _check({"member", "agents", "loopback", "status_socket"} <= door_set, f"every door is read, got {door_set}", failures)
    for want in (("agents", "POST", "/jobs/notify"), ("agents", "POST", "/jobs/screen"), ("agents", "*", "/mcp"), ("member", "GET", "/mesh/leaf")):
        _check(route_status(c, want[1], want[2], want[0]) is not None, f"Node {want} is extracted", failures)
    n += 6
    for x in c["routes"]:
        for h in x["pion_handlers"] + x["local_admin_handlers"]:
            p = repo / h["file"]
            ok = p.is_file() and h["line"] <= len(read_text(p).splitlines())
            if not ok:
                failures.append(f"route {x['canonical']} cites {h['file']}:{h['line']}, which is not a line of a file")
    n += 1
    listeners = set(node_routes.listener_files(repo))
    unclassified = sorted(listeners - set(node_routes.DOORS) - set(node_routes.NOT_ROUTED))
    _check(not unclassified, f"every Node listener file is a door or says why not: {unclassified}", failures)
    n += 1

    # D: a request covered only where Pion dispatches it; the client file that sends rig.log is never its evidence.
    log = next((x for x in d["rpcs"] if x["method"] == "rig.log"), None)
    _check(log is not None and "pion/station-host/host_sessions/src/member_rigs.pion" not in log["pion_handlers"],
           f"rig.log's evidence is never the member_rigs.pion request it sends: {log}", failures)
    if log is not None and log["status"] == "covered":
        for h in log["pion_handlers"]:
            _check(re.search(r'(?:==\s*"rig\.log"|"rig\.log"\s*(?:=>|\|))', read_text(repo / h)) is not None, f"rig.log handler {h} dispatches on it", failures)
    for m in ("fs.list", "fs.read", "fs.stat", "fs.write", "runtime.probe", "decision.ask", "stats.index", "topic.open", "topic.patch", "space.create", "space.members"):
        _check(any(x["method"] == m for x in d["rpcs"]), f"station protocol method {m} is audited, not filtered", failures)
    n += 13
    pion_txt = {rel(repo, p): read_text(p) for p in pion_prod_files(repo)}
    for x in d["rpcs"]:
        if x["status"] == "covered" and x["kind"] not in ("hub_frame_out",):
            q = re.escape(x["method"])
            if not any(re.search(r'(?:==\s*"' + q + r'"|"' + q + r'"\s*(?:=>|\|)|serve\(|SERVED)', pion_txt.get(h, "")) for h in x["pion_handlers"]):
                failures.append(f"rpc {x['method']} covered without a dispatch in {x['pion_handlers']}")
    n += 1

    # B: the tests that once passed for Pion's by naming it.
    for name in ("hub-codex-bad-request.test.ts", "station-bundle.test.ts", "w10-0-station-pion-guards.test.ts"):
        row = part_b.test_row(b, name)
        _check(row is not None and row["sub_status"] not in ("already_runs_pion_bin", "runs_pion_reader_bin", "covered_in_pion_e2e"),
               f"{name} is not covered on Pion, got {row and row['sub_status']}", failures)
        n += 1
    for row in b["tests"]:
        if row["pion_status"] == "ALREADY_COVERED_ON_PION" and set(row["imports"]) <= {"read", "store"} and row["sub_status"] != "runs_pion_reader_bin" and row["sub_status"] != "already_runs_pion_bin" and row["sub_status"] != "covered_in_pion_e2e":
            failures.append(f"{row['path']} covered on Pion by importing Node's read/store alone")
    n += 1

    # A: a module with routes, requests or tools not carried is never covered.
    flagged = {x["path"].split("/")[2] for x in a["files"] if x["not_carried"] and x["path"].count("/") >= 3}
    for x in a["files"]:
        if x["status"] == "covered" and x["subdir"] in flagged:
            failures.append(f"{x['path']} covered while its module has items not carried")
    for sub, chk in a["map_check"].items():
        for cp in chk["present"]:
            _check((repo / cp).exists(), f"counterpart {cp} of {sub} exists", failures)
    n += 2

    # F: all three Pion roots scanned; the known dirsync stub in pion/station/packages is found.
    _check(f["scanned_roots"] == ["pion/station-host", "pion/station-main/packages", "pion/station/packages"], "Part F scans all three Pion roots", failures)
    stub_lines = [(rel(repo, p), i) for p in pion_prod_files(repo, ("pion/station/packages",)) for i, ln in enumerate(read_text(p).splitlines(), 1) if "not implemented" in ln and not ln.strip().startswith("//")]
    for fl in stub_lines:
        _check(any((x["file"], x["line"]) == fl for x in f["findings"]), f"Part F finds the stub at {fl[0]}:{fl[1]}", failures)
    n += 2

    # Sums and serialization.
    _check(sum(a["status_counts"].values()) == a["total_files"] == len(a["files"]), "Part A sums", failures)
    _check(sum(b["by_pion_status"].values()) == b["total_tests"] == len(b["tests"]), "Part B sums", failures)
    _check(c["covered_count"] + c["stub_501_count"] + c["missing_count"] == c["total_node_routes"] == len(c["routes"]), "Part C sums", failures)
    _check(d["covered_count"] + d["missing_count"] == d["total_node_rpcs"] == len(d["rpcs"]), "Part D sums", failures)
    _check(sum(e[f"{k}_count"] for k in ("covered", "params_ignored", "stubbed", "exposed_not_dispatched", "missing")) == e["total_node_tools"], "Part E sums", failures)
    _check(f["total_findings"] == len(f["findings"]), "Part F sums", failures)
    _check(json.dumps(report, sort_keys=True) == json.dumps(json.loads(json.dumps(report)), sort_keys=True), "report round-trips as JSON", failures)
    _check("## A." in format_summary(report) and "## F." in format_summary(report), "summary renders", failures)
    n += 8
    return n


def run_self_test(repo: Path, report: dict[str, Any]) -> int:
    failures: list[str] = []
    n = fixtures(failures) + goldens(repo, report, failures)
    if failures:
        print("parity_audit self-test FAILED:")
        for x in failures:
            print("  - " + x)
        return 1
    c = report["part_c_http_routes"]
    print(f"parity_audit self-test ok ({n} checks): src={report['part_a_station_src']['total_files']} tests={report['part_b_station_tests']['total_tests']} "
          f"routes={c['total_node_routes']} rpcs={report['part_d_peer_and_hub_rpcs']['total_node_rpcs']} "
          f"mcp={report['part_e_mcp_tools']['total_node_tools']} stubs={report['part_f_stubs_and_501']['total_findings']}")
    return 0
