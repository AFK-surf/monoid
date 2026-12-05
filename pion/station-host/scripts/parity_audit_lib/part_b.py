"""Part B: every `station/test/*.test.ts`, and whether the Pion station is what it runs.

`ALREADY_COVERED_ON_PION` takes evidence that the test itself runs a real Pion binary: it resolves one (a function that
reads `STILLFAIL_MB_STATION_BIN` for the Pion station, or `STILLFAIL_PION_READER`/the built `stillfail-pion` for the
Pion reader; resolvers found by reading `station/test/*.ts` and `station/src/read/mb-reader.ts`, transitively) and hands
that binary to something that starts it (`spawn(binary, …)`, `new MbProcess(binary!, …)`), or points the reader's own
`STILLFAIL_PION_READER` at one (a reader-run test that also imports Node business modules beyond `READER_SIDE` is
`RUNS_PION_READER_ONLY`: its Node logic is still not shown on Pion); or a restored black-box suite of the same name runs on the Pion station
(`pion/station-host/tests/e2e`). A binary's name in a string (`"natives/stillfail-station-pion"`), a comment, or an
import of Node's `read`/`store` is never evidence."""

from __future__ import annotations

import collections
import re
from pathlib import Path
from typing import Any

from .common import blank_comments, read_text, walk_files

_NOT_LAUNCH = re.compile(r"^(?:assert\w*|ok|equal|notEqual|strictEqual|deepEqual|notStrictEqual|existsSync|statSync|String|skip|log|warn|error|basename|dirname|join|resolve|t\.skip|JSON\.stringify)$")


def binary_resolvers(repo: Path) -> dict[str, str]:
    """Function name -> "station" or "reader", for functions that give a Pion binary's path."""
    texts: list[str] = []
    for p in walk_files(repo / "station" / "test", (".ts",)):
        if not p.name.endswith(".test.ts"):
            texts.append(blank_comments(read_text(p), ts=True))
    mb = repo / "station" / "src" / "read" / "mb-reader.ts"
    if mb.is_file():
        texts.append(blank_comments(read_text(mb), ts=True))
    bodies: dict[str, str] = {}
    for t in texts:
        for m in re.finditer(r"export\s+(?:async\s+)?function\s+(\w+)\s*\(", t):
            b = t.find("{", t.find(")", m.end()))
            e = t.find("\nexport ", b)
            bodies[m.group(1)] = t[b:e if e > 0 else len(t)]
    out: dict[str, str] = {}
    for name, body in bodies.items():
        if "STILLFAIL_MB_STATION_BIN" in body:
            out[name] = "station"
        elif "STILLFAIL_PION_READER" in body or "stillfail-pion" in body:
            out[name] = "reader"
    changed = True
    while changed:
        changed = False
        for name, body in bodies.items():
            if name in out:
                continue
            for r, kind in list(out.items()):
                if re.search(r"\b" + re.escape(r) + r"\(", body):
                    out[name] = kind
                    changed = True
                    break
    return out


def launch_evidence(txt: str, resolvers: dict[str, str]) -> tuple[str | None, str]:
    """("station" | "reader" | None, why): whether this test's own code starts a real Pion binary."""
    if "STILLFAIL_MB_STATION_BIN" not in txt and "STILLFAIL_PION_READER" not in txt and not any(r + "(" in txt for r in resolvers):
        return None, ""
    clean = blank_comments(txt, ts=True)
    bins: dict[str, str] = {}
    for m in re.finditer(r"\b(?:const|let)\s+(\w+)\s*(?::[^=]+)?=\s*(?:await\s+)?(\w+)\(", clean):
        if m.group(2) in resolvers:
            bins[m.group(1)] = resolvers[m.group(2)]
    for m in re.finditer(r"\b(?:const|let)\s+(\w+)\s*(?::[^=]+)?=\s*process\.env\.(STILLFAIL_MB_STATION_BIN|STILLFAIL_PION_READER)\b", clean):
        bins[m.group(1)] = "station" if m.group(2) == "STILLFAIL_MB_STATION_BIN" else "reader"
    best: tuple[str | None, str] = (None, "")
    for var, kind in sorted(bins.items(), key=lambda kv: kv[1] != "station"):
        for cm in re.finditer(r"(?:\bnew\s+)?([\w.]+)\(\s*" + re.escape(var) + r"!?\s*[,)]", clean):
            fn = cm.group(1).rsplit(".", 1)[-1]
            if _NOT_LAUNCH.match(fn) or fn in resolvers:
                continue
            return kind, f"{cm.group(1)}({var}, …) runs the {'Pion station' if kind == 'station' else 'Pion reader'} binary"
    if re.search(r"\bSTILLFAIL_PION_READER\s*:\s*\w", clean):
        best = ("reader", "points STILLFAIL_PION_READER at a real stillfail-pion binary")
    return best


def _src_imports(txt: str) -> list[str]:
    imports = re.findall(r"""from\s+["']([^"']+)["']""", txt)
    return sorted({imp.split("../src/")[1].split("/")[0] for imp in imports if "../src/" in imp})


def _test_type(name: str, txt: str, imports: list[str], launches: str | None) -> str:
    uses_http = "api" in imports or "fetch(" in txt or "createServer" in txt
    uses_spawn = bool(re.search(r"\b(?:spawn|spawnSync|execFile|execFileSync|fork)\(", txt))
    if launches == "station":
        return "already_runs_pion"
    if any(k in name for k in ("legacy", "compat", "oldest", "node-only", "station-pion-sync", "src-sync-calls", "main-thread-waits")):
        return "legacy_compat"
    if name.startswith("mb-") or launches == "reader":
        return "mb_actor"
    if uses_spawn and any(k in name for k in ("e2e", "handover", "restart", "launcher")):
        return "e2e_process"
    if uses_http and ("api" in imports or "/admin" in txt or "routes/" in txt):
        return "http_api"
    if "sessions" in imports or "agents" in imports:
        return "hub_session"
    if "DatabaseSync" in txt or "openStore" in txt or "store" in imports or "read" in imports:
        return "sqlite_store_reader"
    return "pure_unit"


# What a test may import of Node's and still be a test of the Pion reader it starts: the reader's Node side, the store it
# reads, and the platform glue. Anything more is Node business logic the Pion station has not been shown to carry.
READER_SIDE = frozenset({"read", "store", "ops", "platform"})
NODE_ONLY_NAMES = ("heap", "cpu-profile", "main-thread-waits", "src-sync-calls", "station-pion-sync", "node-only", "services-layer")


def classify(name: str, txt: str, resolvers: dict[str, str], e2e: dict[str, str]) -> dict[str, Any]:
    imports = _src_imports(txt)
    launches, why = launch_evidence(txt, resolvers)
    test_type = _test_type(name, txt, imports, launches)
    # (a suite of pion/station-host/tests/e2e that says it is this test's, by naming it: a shared file name alone says
    # nothing, `passwords.test.ts` there is not this one)
    match = next((f for f in sorted(e2e) if f"station/test/{name}" in e2e[f]), None)
    if launches == "station":
        status, sub, crit = "ALREADY_COVERED_ON_PION", "already_runs_pion_bin", why
    elif launches == "reader" and set(imports) <= READER_SIDE:
        status, sub, crit = "ALREADY_COVERED_ON_PION", "runs_pion_reader_bin", why
    elif launches == "reader":
        status, sub, crit = "RUNS_PION_READER_ONLY", "reader_bin_with_node_logic", (
            f"{why}, but also tests Node's [{', '.join(sorted(set(imports) - READER_SIDE))}]: that logic still needs the Pion station")
    elif match is not None:
        status, sub, crit = "ALREADY_COVERED_ON_PION", "covered_in_pion_e2e", f"restored black-box suite pion/station-host/tests/e2e/{match} runs on the Pion station"
    elif any(k in name for k in NODE_ONLY_NAMES) or (set(imports) <= {"ops"} and re.search(r"\b(?:v8|cpuProfile|heapSnapshot)\b", txt)):
        status, sub, crit = "NODE_ONLY", "node_only_runtime", "tests a Node/V8-only invariant (main-thread sync calls, V8 heap/CPU, Effect layers, or the TS-Pion sync guard)"
    elif test_type in ("http_api", "e2e_process"):
        status, sub, crit = "NEEDS_HARNESS_OR_PORT", "harness_adaptable_to_pion", "black-box HTTP/process test that could target stillfail-station-pion by adapting its harness"
    else:
        status, sub, crit = "NEEDS_HARNESS_OR_PORT", "needs_pion_port", f"in-process TypeScript test ({test_type}) importing [{', '.join(imports) or 'none'}]: its assertions need porting to Pion tests"
    return {"path": f"station/test/{name}", "imports": imports, "test_type": test_type, "pion_status": status, "sub_status": sub, "criterion": crit}


def audit_station_tests(repo: Path) -> dict[str, Any]:
    resolvers = binary_resolvers(repo)
    e2e_dir = repo / "pion" / "station-host" / "tests" / "e2e"
    e2e = {p.name: read_text(p) for p in walk_files(e2e_dir, (".test.ts",))}
    tests = sorted((repo / "station" / "test").glob("*.test.ts"), key=lambda p: p.name)
    rows = [classify(p.name, read_text(p), resolvers, e2e) for p in tests]
    return {
        "total_tests": len(rows),
        "binary_resolvers": dict(sorted(resolvers.items())),
        "by_test_type": dict(sorted(collections.Counter(r["test_type"] for r in rows).items())),
        "by_pion_status": dict(sorted(collections.Counter(r["pion_status"] for r in rows).items())),
        "by_sub_status": dict(sorted(collections.Counter(r["sub_status"] for r in rows).items())),
        "pion_host_e2e_count": len(e2e),
        "tests": rows,
    }


def test_row(report_b: dict[str, Any], name: str) -> dict[str, Any] | None:
    for r in report_b["tests"]:
        if r["path"].endswith("/" + name):
            return r
    return None

