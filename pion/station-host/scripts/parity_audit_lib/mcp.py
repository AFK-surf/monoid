"""Part E: every MCP tool the Node station offers its agents, its parameters, against the Pion station's.

A Node tool is an object with `name: "x"` and an `inputSchema` (a literal or a constant of the file); its parameters are
the top-level keys of the schema's `properties`, whether written `properties: {` or as JSON (`"properties": {`, keys
quoted). On the Pion side a tool is exposed where `tools/list` lists it (`mcp_visible_decls` and the `is_*_tool`
helpers) and dispatched where `tools/call` matches on its name; a parameter is taken up where a Pion handler names it
(`"param"`; a string's presence, so a lower bound on what is ignored)."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from .common import blank_comments, match_close, read_text, rel, ts_prod_files, walk_files

_TOOL_NAME = re.compile(r'(?:^|[{,\s])name\s*:\s*"([a-z][a-z0-9_]*)"')
_PROPS = re.compile(r'(?:^|[{,\s])"?properties"?\s*:\s*\{')
_KEY = re.compile(r'\s*(?:"([A-Za-z0-9_]+)"|([A-Za-z_][A-Za-z0-9_]*))\s*:')


def _object_at(text: str, at: int) -> tuple[int, int] | None:
    j = at
    while j > 0:
        j = text.rfind("{", 0, j)
        if j < 0:
            return None
        end = match_close(text, j, ts=True)
        if end > at:
            return j, end
    return None


def _top_keys(obj: str) -> list[str]:
    """The keys of an object literal's own level (`obj` without its braces)."""
    keys: list[str] = []
    depth, i, n = 0, 0, len(obj)
    expect_key = True
    while i < n:
        c = obj[i]
        if c in "\"'`" and not (expect_key and depth == 0 and c == '"'):
            q = c
            i += 1
            while i < n and obj[i] != q:
                i += 2 if obj[i] == "\\" else 1
            i += 1
            continue
        if depth == 0 and expect_key:
            m = _KEY.match(obj, i)
            if m:
                keys.append(m.group(1) or m.group(2))
                i = m.end()
                expect_key = False
                continue
            if c == "." and obj.startswith("...", i):
                expect_key = False
        if c in "{[(":
            depth += 1
        elif c in "}])":
            depth -= 1
        elif c == "," and depth == 0:
            expect_key = True
        i += 1
    return keys


def schema_params(schema: str) -> list[str] | None:
    """The top-level `properties` keys of a schema object's text (with its braces); None when it names no properties."""
    depth = 0
    for m in _PROPS.finditer(schema):
        # (the schema's own `properties`, not one of a nested object's)
        depth = schema[: m.start()].count("{") - schema[: m.start()].count("}")
        if depth != 1:
            continue
        brace = m.end() - 1
        return sorted(set(_top_keys(schema[brace + 1:match_close(schema, brace, ts=True) - 1])))
    return None


def node_tools_of(files: list[tuple[str, str]]) -> list[dict[str, Any]]:
    tools: dict[str, dict[str, Any]] = {}
    for source, raw in files:
        if "inputSchema" not in raw:
            continue
        text = blank_comments(raw, ts=True)
        consts = {m.group(1): m.end() - 1 for m in re.finditer(r"\bconst\s+([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*\{", text)}
        for m in _TOOL_NAME.finditer(text):
            name = m.group(1)
            span = _object_at(text, m.start(1))
            if span is None:
                continue
            obj = text[span[0]:span[1]]
            sm = re.search(r"\binputSchema\s*:\s*", obj)
            if not sm or name in tools:
                continue
            at = sm.end()
            if obj[at:at + 1] == "{":
                schema = obj[at:match_close(obj, at, ts=True)]
            else:
                im = re.match(r"([A-Za-z_]\w*)", obj[at:])
                if not im or im.group(1) not in consts:
                    continue
                b = consts[im.group(1)]
                schema = text[b:match_close(text, b, ts=True)]
            params = schema_params(schema)
            tools[name] = {"name": name, "source": source, "params": params or [], "schema_has_properties": params is not None}
    return sorted(tools.values(), key=lambda t: t["name"])


def _pion_mcp_sides(repo: Path) -> tuple[set[str], set[str], str]:
    hs = repo / "pion" / "station-host" / "host_sessions" / "src"
    mcp_files = [p for p in walk_files(hs, (".pion",)) if not p.name.endswith("_test.pion") and "mcp" in p.name]
    texts = {p.name: blank_comments(read_text(p), ts=False) for p in mcp_files}
    exposed: set[str] = set()
    main = texts.get("mcp.pion", "")
    vm = re.search(r"fn mcp_visible_decls\(", main)
    if vm:
        b = main.index("{", main.index(")", vm.end()))
        exposed |= set(re.findall(r'"([a-z0-9_]+)"', main[b:match_close(main, b)]))
    for t in texts.values():
        for hm in re.finditer(r"fn is_(?:password|devices|connects)_tool\(", t):
            b = t.index("{", hm.end())
            exposed |= set(re.findall(r'"([a-z0-9_]+)"', t[b:match_close(t, b)]))
    dispatched: set[str] = {"station_tool"}
    for t in texts.values():
        for mm in re.finditer(r"\bmatch\s+(\w*name\w*)\s*\{", t):
            b = mm.end() - 1
            block = t[b:match_close(t, b)]
            for am in re.finditer(r'(?m)^\s*((?:"[a-z0-9_]+"\s*\|\s*)*"[a-z0-9_]+")\s*(?:if\b[^\n]*?)?=>', block):
                dispatched |= set(re.findall(r'"([a-z0-9_]+)"', am.group(1)))
        dispatched |= set(re.findall(r'\b\w*name\w*\s*==\s*"([a-z0-9_]+)"', t))
    handler_dirs = [
        "pion/station-host/host_sessions/src", "pion/station-host/host_vault/src", "pion/station-host/host_passwords/src",
        "pion/station-host/host_connects/src", "pion/station-host/host_devices/src", "pion/station-host/host_upkeep/src",
        "pion/station-host/host_mesh/src", "pion/station-main/packages/station_jobs/src", "pion/station-main/packages/station_tools/src",
    ]
    chunks: list[str] = []
    for d in handler_dirs:
        for p in walk_files(repo / d, (".pion",)):
            if p.name.endswith("_test.pion") or "schema" in p.name:
                continue
            chunks.append(blank_comments(read_text(p), ts=False))
    return exposed, dispatched, "\n".join(chunks)


HEADLESS = ("screen", "computer", "permissions")


def audit_mcp_tools(repo: Path) -> dict[str, Any]:
    node = node_tools_of([(rel(repo, p), read_text(p)) for p in ts_prod_files(repo, "station/src")])
    exposed, dispatched, handler_txt = _pion_mcp_sides(repo)
    rows: list[dict[str, Any]] = []
    for t in node:
        is_exposed = t["name"] in exposed
        is_dispatched = t["name"] in dispatched
        ignored = [p for p in t["params"] if f'"{p}"' not in handler_txt]
        if not is_dispatched:
            status = "exposed_not_dispatched" if is_exposed else "missing"
        elif t["name"] in HEADLESS:
            status = "stubbed"
        elif ignored:
            status = "params_ignored"
        else:
            status = "covered"
        rows.append({**t, "exposed_in_mcp_list": is_exposed, "dispatched_in_mcp_call": is_dispatched, "ignored_params": ignored, "status": status})
    counts = {s: sum(1 for r in rows if r["status"] == s) for s in ("covered", "params_ignored", "stubbed", "exposed_not_dispatched", "missing")}
    return {
        "total_node_tools": len(rows),
        "total_node_params": sum(len(r["params"]) for r in rows),
        "tools_without_properties": sorted(r["name"] for r in rows if not r["schema_has_properties"]),
        **{f"{k}_count": v for k, v in counts.items()},
        "tools": rows,
    }


def tool_row(report_e: dict[str, Any], name: str) -> dict[str, Any] | None:
    for r in report_e["tools"]:
        if r["name"] == name:
            return r
    return None
