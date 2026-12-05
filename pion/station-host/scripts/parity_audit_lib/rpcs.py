"""Part D: every request between stations (and hub frame) the Node station serves, against the Pion station's.

A method counts as served only where code dispatches on it: a `case "x.y":` or a `method === "x.y"` test in Node; a
match arm `"x.y" =>` (or `| "x.y"`), a `method == "x.y"` test, or an exact name in a `PlaneInbox::serve([...])` list in
Pion. A string in a request a station sends (`json_str("rig.log")`, `{ method: "rig.log" }`) is a client's and never
counts. A served prefix (`serve(["share."])`) only says where requests go: each `share.*` method is covered by an arm or
test of its own, never by the prefix (`prefix_served_without_handler` lists what such a prefix lets in unanswered).

Hub frames (mesh/hub-protocol.ts `type: "…"`) are inbound where Node dispatches on them and outbound where it only
builds them: an inbound one needs a Pion dispatch, an outbound one a Pion hub file (`hub*.pion`) that writes it. A frame
the Node station neither writes (`type: "…"` in a hub file of its own) nor dispatches on nor takes as the answer to one
it writes (`sleep.ok` to `sleep.req`, by the type less its last part) is another role's (a waker's `wake.pending`, a
client's `client.stations`): listed apart as `other_role`, never missing nor covered. A
dispatch that only turns a method into an enum variant (`CommaStep::CmftDispatch`) counts only where some code matches
on that variant (`parsed_not_consumed` lists those that none does)."""

from __future__ import annotations

import collections
import re
from pathlib import Path
from typing import Any, Iterable

from .common import blank_comments, match_close, pion_prod_files, read_text, rel, ts_prod_files

_NAME = r"[a-z][A-Za-z0-9_-]*\.[A-Za-z0-9_.-]*[A-Za-z0-9_]"
_RPC_LITERAL = r"[a-z][A-Za-z0-9_.-]*[A-Za-z0-9_]"
_TS_SERVED = re.compile(r'(?:\bcase\s+"(' + _NAME + r')"\s*:|\b(?:\w+\??\.)?(method|type|kind|op)\s*[!=]==\s*"(' + _NAME + r')")')
_TS_BUS_ON = re.compile(r'\bbus\.on\(\s*(?:"(' + _RPC_LITERAL + r'\.?)"|\[([^\]]*)\]|([A-Z][A-Z0-9_]*))\s*,')
_TS_CONST_STR = re.compile(r'\b(?:export\s+)?const\s+([A-Z][A-Z0-9_]*)\s*(?::\s*string\s*)?=\s*"(' + _RPC_LITERAL + r'\.?)"')
_TS_IMPORT_RE = re.compile(r'import\s*\{([^}]+)\}\s*from\s*["\'](\.[^"\']+)["\']')
_PION_ARM = re.compile(r'"(' + _NAME + r')"\s*(?:=>|\|(?!\|))|(?<!\|)\|\s*"(' + _NAME + r')"\s*(?:=>|\|(?!\|))')
_PION_EQ = re.compile(r'\b(?:\w+\.)*(?:\w*(?:method|kind|op|type|name)|m)(?:\(\))?\s*==\s*"(' + _NAME + r')"')
_PION_WORD_EQ = re.compile(r'\b(?:\w+\.)?(?:method|req\.method\(\))\s*==\s*"([a-z][a-z0-9_-]*)"')
_BUS_ON = re.compile(r'\bbus\.on\(\s*"(' + _RPC_LITERAL + r'\.?)"')
# A hub frame's type, dotted or not, dispatched on in a hub file.
_HUB_ARM = re.compile(r'"([a-z][a-z.]*)"\s*(?:=>|\|(?!\|))|(?<!\|)\|\s*"([a-z][a-z.]*)"\s*(?:=>|\|(?!\|))|==\s*"([a-z][a-z.]*)"')
_DOTTED = re.compile(r'"[a-z][A-Za-z0-9_-]*\.[A-Za-z0-9_.-]*"')
_SERVE = re.compile(r"\.serve\(\s*(\[[^\]]*\]|[A-Za-z_]\w*(?:\(\))?)")

# Slack's and Feishu's adapters test their platforms' own API methods (`chat.postMessage`): not requests between
# stations, so those files are not read. Group's and Comma's surfaces are still.fail's own protocols and are.
PLATFORM_FILES = re.compile(r"^station/src/(slack|feishu)/|^station/src/tools/slack[^/]*\.ts$|^station/src/api/routes/(slack|feishu)\.ts$")
# A Slack Web API method tested elsewhere (a connect rewriting what it sends) is the platform's, kept apart by kind.
SLACK_API = re.compile(r"^(?:assistant|auth|apps|bots|bookmarks|chat|conversations|dnd|emoji|files|oauth|pins|reactions|search|team|usergroups|users|views)\.[a-z]+[A-Z]\w*$|^auth\.(?:revoke|test)$")
# Dotted strings that are file names, versions or hosts, not methods.
NOT_METHOD = re.compile(r"^(?:e\.g|i\.e|v\d|node\.|[a-z]+\.(?:ts|js|mjs|json|md|txt|sock|db|pion|toml|pem|zst|tar|png|jpg|html|css|com|dev|io|fail)$)")

HUB_PROTOCOL = "station/src/mesh/hub-protocol.ts"


NON_RPC_KINDS = frozenset({"lock_chain_event", "sessions_program", "platform_api"})


def _kind_of(source: str, name: str, field: str | None = None) -> str:
    if re.match(r"^station/src/(?:sessions|agents|jobs)/mb-[\w-]+\.ts$", source):
        return "sessions_program"  # (internal Node<->Pion sessions program bridge, not a peer/hub RPC)
    if field == "kind" and source.startswith("station/src/cloud/"):
        return "lock_chain_event"  # (lock-chain entry .kind discriminator, not a peer/hub RPC)
    if SLACK_API.match(name):
        return "platform_api"
    if source.startswith("station/src/group/"):
        return "group_protocol"
    if source.startswith("station/src/comma/"):
        return "comma_protocol"
    if source.startswith("station/src/device/"):
        return "device_bridge"
    if source.startswith("station/src/mesh/hub-"):
        return "hub_protocol"
    return "peer_rpc"


def _resolve_ts_import(source: str, rel_spec: str) -> str:
    base = source.rsplit("/", 1)[0] if "/" in source else ""
    parts = [p for p in (base + "/" + rel_spec).split("/") if p and p != "."]
    stack: list[str] = []
    for p in parts:
        if p == "..":
            if stack:
                stack.pop()
        else:
            stack.append(p)
    joined = "/".join(stack)
    return joined if joined.endswith(".ts") else joined + ".ts"


def node_served(files: Iterable[tuple[str, str]]) -> dict[str, dict[str, Any]]:
    file_list = list(files)
    # File-scoped string constants + explicit relative imports (never merged across unrelated files in a directory).
    file_consts: dict[str, dict[str, str]] = {}
    cleaned: list[tuple[str, str]] = []
    for source, raw in file_list:
        if PLATFORM_FILES.search(source):
            continue
        text = blank_comments(raw, ts=True)
        cleaned.append((source, text))
        cmap: dict[str, str] = {}
        for cm in _TS_CONST_STR.finditer(text):
            cmap[cm.group(1)] = cm.group(2)
        file_consts[source] = cmap

    out: dict[str, dict[str, Any]] = {}

    def record(source: str, name: str, field: str | None) -> None:
        if not name or name.endswith(".") or NOT_METHOD.search(name):
            return
        kind = _kind_of(source, name, field)
        row = out.setdefault(name, {"method": name, "kind": kind, "sources": []})
        if row["kind"] in NON_RPC_KINDS and kind not in NON_RPC_KINDS:
            row["kind"] = kind
        if source not in row["sources"]:
            row["sources"].append(source)

    for source, text in cleaned:
        imported_consts: dict[str, str] = {}
        for im in _TS_IMPORT_RE.finditer(text):
            target = _resolve_ts_import(source, im.group(2))
            tconsts = file_consts.get(target, {})
            for spec in im.group(1).split(","):
                toks = spec.strip().split()
                if not toks or toks[0] == "type":
                    continue
                if len(toks) == 3 and toks[1] == "as":
                    orig, local = toks[0], toks[2]
                else:
                    orig = local = toks[0]
                if orig in tconsts:
                    imported_consts[local] = tconsts[orig]
        local_consts = file_consts.get(source, {})
        for m in _TS_SERVED.finditer(text):
            record(source, m.group(1) or m.group(3), m.group(2))
        if "bus.on(" in text:
            for m in _TS_BUS_ON.finditer(text):
                lit, arr, ident = m.group(1), m.group(2), m.group(3)
                if lit:
                    record(source, lit, None)
                elif arr:
                    for item in re.findall(r'"(' + _RPC_LITERAL + r'\.?)"', arr):
                        record(source, item, None)
                elif ident:
                    val = local_consts.get(ident) or imported_consts.get(ident)
                    if val:
                        record(source, val, None)
    return out


def _array_names(clean: str, ref: str, pkg_clean: str = "") -> list[tuple[str, str | None]] | None:
    """The `(name, via_const)` pairs of the array a `serve(...)` argument is: a literal, a
    `let NAME : Array[String] = [...]`, or a function whose body explicitly pushes literals/arrays or returns an array
    literal (never discarded strings like `let _ = "..."`)."""
    if ref.startswith("["):
        return [(s, None) for s in re.findall(r'"([^"]+)"', ref)]
    name = ref.rstrip("()")
    for src in (clean, pkg_clean):
        if not src:
            continue
        m = re.search(r"\blet\s+" + re.escape(name) + r"\b[^=]*=\s*(\[[^\]]*\])", src)
        if m:
            return [(s, name) for s in re.findall(r'"([^"]+)"', m.group(1))]
    for src in (clean, pkg_clean):
        if not src:
            continue
        m = re.search(r"\bfn\s+" + re.escape(name) + r"\s*\(\s*\)\s*->\s*Array\[String\]\s*\{", src)
        if not m:
            continue
        depth, i = 1, m.end()
        while i < len(src) and depth > 0:
            if src[i] == "{":
                depth += 1
            elif src[i] == "}":
                depth -= 1
            i += 1
        body = src[m.end():i - 1]
        out: list[tuple[str, str | None]] = []
        # 1. Direct returned array literal `[...]` (when no `.push` loop is used).
        stripped = body.strip()
        ret_m = re.search(r"(?:^|\n)\s*(?:return\s+)?(\[[^\]]*\])\s*$", stripped)
        if ret_m:
            for s in re.findall(r'"([^"]+)"', ret_m.group(1)):
                out.append((s, None))
            return out
        # 2. Returned variable name (`methods` or `return methods`): only collect pushes into THAT variable.
        var_m = re.search(r"(?:^|\n)\s*(?:return\s+)?([A-Za-z_]\w*)\s*$", stripped)
        if not var_m:
            return []
        ret_var = var_m.group(1)
        # Explicit `<ret_var>.push("...")` literals.
        for pm in re.finditer(r"\b" + re.escape(ret_var) + r'\.push\(\s*"([^"]+)"\s*\)', body):
            out.append((pm.group(1), None))
        # `for <v> in <IDENT> { <ret_var>.push(<v>) }` array-constant loops.
        for fm in re.finditer(
            r"\bfor\s+(\w+)\s+in\s+([A-Z][A-Z0-9_]*)\s*\{[^{}]*\b" + re.escape(ret_var) + r"\.push\(\s*\1\s*\)",
            body,
        ):
            ident = fm.group(2)
            sub = _array_names(clean, ident, pkg_clean)
            if sub:
                out.extend((s, ident) for s, _ in sub)
        return out
    return None


def _const_dispatched_from_file(clean: str, const_name: str, pkg_fns: list[tuple[str, str]]) -> bool:
    """Whether `clean` (the file calling `serve(...)`) dispatches `const_name` directly or calls a same-package
    function whose body checks `const_name.contains(...)`. Fail-closed when no function in the package dispatches it."""
    if re.search(r"\b" + re.escape(const_name) + r"\.contains\(", clean):
        return True
    dispatchers = [short for short, body in pkg_fns if re.search(r"\b" + re.escape(const_name) + r"\.contains\(", body)]
    if not dispatchers:
        return False
    return any(re.search(r"(?:\b|\.)" + re.escape(fn_short) + r"\s*\(", clean) for fn_short in dispatchers)


_HUB_FILE = re.compile(r"(?:^|/)hub[a-z_]*\.pion$")
_VARIANT = re.compile(r"\s*(?:\{\s*)?(?:return\s+)?(?:Ok\(|Some\()?\s*(?:\w+::)?([A-Z]\w*)::([A-Z]\w*)\b")


def _taken(exact: dict[str, list[str]], parsed: list[tuple[str, str, str]], method: str, f: str, clean: str, at: int) -> None:
    """A dispatch of `method` in `f`: kept, and when all it does is make an enum variant (an `=>` arm's or an
    `if … {` branch's first word), noted so the variant's consumer can be looked for."""
    exact[method].append(f)
    after = clean[at:at + 240]
    brace = re.match(r"[^{\n]*\{", after) if not after.lstrip().startswith(("=>", "|")) else None
    body = after[brace.end():] if brace else after.lstrip().lstrip("=>").lstrip("|")
    vm = _VARIANT.match(body)
    if vm and vm.group(1) not in ("base_codec", "Json", "String"):
        parsed.append((method, f, vm.group(2)))


def pion_served(files: Iterable[tuple[str, str]]) -> dict[str, Any]:
    exact: dict[str, list[str]] = collections.defaultdict(list)
    listed: dict[str, list[str]] = collections.defaultdict(list)
    registered: dict[str, list[str]] = collections.defaultdict(list)
    prefixes: list[tuple[str, str]] = []
    hub_literals: dict[str, list[str]] = collections.defaultdict(list)
    hub_dispatch: dict[str, list[str]] = collections.defaultdict(list)
    parsed: list[tuple[str, str, str]] = []  # (method, file, enum variant it is only turned into)
    texts = list(files)
    by_pkg_parts: dict[str, list[str]] = collections.defaultdict(list)
    by_pkg_fns: dict[str, list[tuple[str, str]]] = collections.defaultdict(list)
    for f, raw in texts:
        pkg = f.split("/src/")[0]
        if ": Array[String]" in raw:
            by_pkg_parts[pkg].append(raw)
        if ".contains(" in raw:
            c_raw = blank_comments(raw, ts=False)
            for fm in re.finditer(r"^(?:pub(?:\([a-z]+\))?\s+)?fn\s+(?:[A-Za-z_]\w*::)?([A-Za-z_]\w*)\s*\(", c_raw, re.M):
                brace = c_raw.find("{", fm.end())
                if brace < 0:
                    continue
                depth, k = 1, brace + 1
                while k < len(c_raw) and depth > 0:
                    if c_raw[k] == "{":
                        depth += 1
                    elif c_raw[k] == "}":
                        depth -= 1
                    k += 1
                by_pkg_fns[pkg].append((fm.group(1), c_raw[brace + 1:k - 1]))
    by_pkg = {k: blank_comments("\n".join(v), ts=False) for k, v in by_pkg_parts.items()}
    for f, raw in texts:
        if not _DOTTED.search(raw) and not _HUB_FILE.search(f):
            continue
        clean = blank_comments(raw, ts=False)
        for m in _PION_ARM.finditer(clean):
            _taken(exact, parsed, m.group(1) or m.group(2), f, clean, m.end())
        for m in _PION_EQ.finditer(clean):
            _taken(exact, parsed, m.group(1), f, clean, m.end())
        for m in _PION_WORD_EQ.finditer(clean):
            exact[m.group(1)].append(f)
        for m in _BUS_ON.finditer(clean):
            n = m.group(1)
            if n.endswith("."):
                prefixes.append((n, f))
            else:
                exact[n].append(f)
                registered[n].append(f)
        for m in _SERVE.finditer(clean):
            pkg = f.split("/src/")[0]
            names = _array_names(clean, m.group(1), by_pkg.get(pkg, ""))
            if names is None:
                continue
            for n, via_const in names:
                if n.endswith("."):
                    prefixes.append((n, f))
                else:
                    registered[n].append(f)
                    if via_const and not _const_dispatched_from_file(clean, via_const, by_pkg_fns.get(pkg, [])):
                        continue
                    listed[n].append(f)
        if _HUB_FILE.search(f):
            for lit in re.findall(r'"([a-z][a-z.]*[a-z])"', clean):
                hub_literals[lit].append(f)
            for m in _HUB_ARM.finditer(clean):
                hub_dispatch[m.group(1) or m.group(2) or m.group(3)].append(f)
    # A method a library only turns into an enum variant (`if method == "cmft.dispatch" { return
    # CommaStep::CmftDispatch(…) }`) is served only where something matches on that variant.
    unconsumed: dict[str, list[str]] = collections.defaultdict(list)
    for method, f, variant in parsed:
        consumer = re.compile(r"\b" + re.escape(variant) + r"\b(?:\s*\([^()]*\))?\s*(?:=>|\|(?!\|))")
        if not any(consumer.search(raw) for g, raw in texts if variant in raw):
            if f in exact.get(method, []):
                exact[method] = [x for x in exact[method] if x != f]
            unconsumed[method].append(f"{f} ({variant})")
    return {
        "unconsumed": {k: sorted(set(v)) for k, v in unconsumed.items()},
        "exact": {k: sorted(set(v)) for k, v in exact.items()},
        "listed": {k: sorted(set(v)) for k, v in listed.items()},
        "registered": {k: sorted(set(v)) for k, v in registered.items()},
        "prefixes": sorted(set(prefixes)),
        "hub_literals": {k: sorted(set(v)) for k, v in hub_literals.items()},
        "hub_dispatch": {k: sorted(set(v)) for k, v in hub_dispatch.items()},
    }


def hub_frames(raw: str) -> list[str]:
    return sorted(set(re.findall(r'\btype:\s*"([a-z][a-z.]*)"', blank_comments(raw, ts=True))))


def _base(frame: str) -> str:
    return frame.rsplit(".", 1)[0]


def station_role(frame: str, written: set[str], inbound: set[str]) -> bool:
    """Whether the Node station sends, dispatches on, or is answered with `frame` (hub-client.ts)."""
    if frame in written or frame in inbound:
        return True
    return any(_base(frame) in (w, _base(w)) for w in written if "." in frame)


_MESH_BUILTINS = frozenset({
    "pion/station-host/host_mesh/src/peer_rpc_serve.pion",
    "pion/station-main/packages/station_mesh/src/sync.pion",
})


def compare(node: dict[str, dict[str, Any]], pion: dict[str, Any], frames: list[str], hub_inbound: set[str],
            hub_written: set[str] | None = None) -> dict[str, Any]:
    rows: list[dict[str, Any]] = []
    reg = pion.get("registered", {})
    for name in sorted(node):
        r = node[name]
        if name in frames:
            continue
        if r["kind"] in NON_RPC_KINDS:
            rows.append({**r, "status": "non_rpc", "pion_handlers": [], "prefix_served_by": [], "parsed_not_consumed": []})
            continue
        handlers = sorted(set(pion["exact"].get(name, []) + pion["listed"].get(name, [])))
        via = sorted({f for p, f in pion["prefixes"] if name.startswith(p)})
        if r["kind"] == "peer_rpc":
            covered = bool(handlers) and (bool(reg.get(name)) or bool(via) or any(h in _MESH_BUILTINS for h in handlers))
        else:
            covered = bool(handlers)
        rows.append({**r, "status": "covered" if covered else "missing", "pion_handlers": handlers, "prefix_served_by": via,
                     "parsed_not_consumed": pion.get("unconsumed", {}).get(name, [])})
    for name in frames:
        inbound = name in hub_inbound
        if hub_written is not None and not station_role(name, hub_written, hub_inbound):
            rows.append({"method": name, "kind": "hub_frame_other_role", "sources": [HUB_PROTOCOL], "status": "other_role",
                         "pion_handlers": [], "prefix_served_by": [], "parsed_not_consumed": []})
            continue
        if inbound:
            handlers = pion["hub_dispatch"].get(name, [])
        else:
            handlers = pion["hub_literals"].get(name, [])
        rows.append({
            "method": name, "kind": "hub_frame_in" if inbound else "hub_frame_out", "sources": [HUB_PROTOCOL],
            "status": "covered" if handlers else "missing", "pion_handlers": sorted(set(handlers)), "prefix_served_by": [], "parsed_not_consumed": [],
        })
    rows.sort(key=lambda x: (x["kind"], x["method"]))
    missing = [x for x in rows if x["status"] == "missing"]
    other = [x for x in rows if x["status"] == "other_role"]
    non_rpc = [x for x in rows if x["status"] == "non_rpc"]
    unhandled_prefix = sorted({x["method"] for x in missing if x["prefix_served_by"]})
    real_rows = [x for x in rows if x["status"] not in ("other_role", "non_rpc")]
    return {
        "total_node_rpcs": len(real_rows),
        "covered_count": len(real_rows) - len(missing),
        "other_role": [x["method"] for x in other],
        "non_rpc": [{"method": x["method"], "kind": x["kind"], "sources": x["sources"]} for x in non_rpc],
        "missing_count": len(missing),
        "by_kind": {k: {"total": sum(1 for x in real_rows if x["kind"] == k), "missing": sum(1 for x in missing if x["kind"] == k)} for k in sorted({x["kind"] for x in real_rows})},
        "prefix_served_without_handler": unhandled_prefix,
        "rpcs": rows,
    }


_REMOTE_TARGET = "pion/station/packages/sessions_remote/src/remote_target.pion"


def _forwards_otherwise_to_handle(raw: str) -> bool:
    """Whether `raw` registers `bus.otherwise(...)` whose callback calls `this.answer(...)`, and `answer(...)` calls
    `call("handle", ...)`."""
    text = blank_comments(raw, ts=True)
    ow = re.search(r"\bbus\.otherwise\s*\(", text)
    if not ow:
        return False
    ow_body = text[ow.end() - 1:match_close(text, ow.end() - 1, ts=True)]
    if not re.search(r"\bthis\.answer\s*\(", ow_body):
        return False
    ans = re.search(r"(?:^|\n)[ \t]*(?:(?:private|public|protected)\s+)?(?:async\s+)?answer\s*\(", text)
    if not ans:
        return False
    brace = text.find("{", match_close(text, ans.end() - 1, ts=True))
    if brace < 0:
        return False
    ans_body = text[brace:match_close(text, brace, ts=True)]
    return bool(re.search(r"""\bcall\(\s*["']handle["']""", ans_body))


def _add_node_fallback_rpcs(repo: Path, node_files: list[tuple[str, str]], node: dict[str, dict[str, Any]]) -> None:
    """Node's `station/src/jobs/remote.ts` installs `this.bus.otherwise(...)` and forwards unhandled peer RPCs via
    `this.answer(...)` -> `call("handle", ...)` to `#remote` (`sessions_remote/src/remote_target.pion`). Extract the
    dispatched dotted RPC methods from that target program into the Node universe instead of hardcoding a list."""
    fallback_sources = [src for src, raw in node_files if "bus.otherwise(" in raw and _forwards_otherwise_to_handle(raw)]
    if not fallback_sources:
        return
    target = repo / _REMOTE_TARGET
    if not target.is_file():
        return
    clean = blank_comments(read_text(target), ts=False)
    methods: set[str] = set()
    for m in _PION_ARM.finditer(clean):
        methods.add(m.group(1) or m.group(2))
    for m in _PION_EQ.finditer(clean):
        methods.add(m.group(1))
    for name in sorted(methods):
        if NOT_METHOD.search(name):
            continue
        row = node.setdefault(name, {"method": name, "kind": "peer_rpc", "sources": []})
        if row["kind"] in NON_RPC_KINDS:
            row["kind"] = "peer_rpc"
        for src in fallback_sources:
            if src not in row["sources"]:
                row["sources"].append(src)


def audit_rpcs(repo: Path) -> dict[str, Any]:
    node_files = [(rel(repo, p), read_text(p)) for p in ts_prod_files(repo, "station/src")]
    node = node_served(node_files)
    _add_node_fallback_rpcs(repo, node_files, node)
    hp = repo / HUB_PROTOCOL
    frames = hub_frames(read_text(hp)) if hp.is_file() else []
    inbound: set[str] = set()
    written: set[str] = set()
    for source, raw in node_files:
        if source.startswith("station/src/mesh/hub-") and source != HUB_PROTOCOL:
            text = blank_comments(raw, ts=True)
            written |= set(re.findall(r'\btype:\s*"([a-z][a-z.]*)"', text))
            inbound |= set(re.findall(r'\bcase\s+"([a-z][a-z.]*)"\s*:', text))
            inbound |= set(re.findall(r'\.type\s*===\s*"([a-z][a-z.]*)"', text))
    pion = pion_served((rel(repo, p), read_text(p)) for p in pion_prod_files(repo))
    return compare(node, pion, frames, inbound & set(frames), written & set(frames))
