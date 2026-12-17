"""Part E: every MCP tool the Node station offers its agents, its parameters, against the Pion station's.

A Node tool is an object with `name: "x"` and an `inputSchema` (a literal or a constant of the file); its parameters are
the top-level keys of the schema's `properties`, whether written `properties: {` or as JSON (`"properties": {`, keys
quoted). On the Pion side a tool is exposed where `tools/list` lists it (`mcp_visible_decls` and the `is_*_tool`
predicates it calls), hidden on purpose where the catalog hides it (`hidden_tools`, `is_hidden_*_tool`), and dispatched
only where the `tools/call` arm, or a dispatcher it hands the call's name to, answers it (a match arm, an `if name ==`
or `if is_x_tool(name)` branch that returns); `tools/list`'s predicates are never taken for dispatch. A parameter is
taken up where that tool's own handler, or a function it calls (three calls deep), names it as a string; one named only
elsewhere among the handlers (an actor the arguments are sent to) is `params_unproven`, never covered; one named nowhere
is `params_ignored`."""

from __future__ import annotations

import functools
import re
from pathlib import Path
from typing import Any

from .common import PionFn, blank_comments, match_close, pion_functions, read_text, rel, ts_prod_files, walk_files
from .pion_routes import _arms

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


@functools.lru_cache(maxsize=2048)
def _parse_node_tools_file(source: str, raw: str) -> tuple[tuple[str, str, tuple[str, ...], bool], ...]:
    if "inputSchema" not in raw:
        return ()
    text = blank_comments(raw, ts=True)
    consts = {m.group(1): m.end() - 1 for m in re.finditer(r"\bconst\s+([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*\{", text)}
    out: list[tuple[str, str, tuple[str, ...], bool]] = []
    for m in _TOOL_NAME.finditer(text):
        name = m.group(1)
        span = _object_at(text, m.start(1))
        if span is None:
            continue
        obj = text[span[0]:span[1]]
        sm = re.search(r"\binputSchema\s*:\s*", obj)
        if not sm:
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
        out.append((name, source, tuple(params) if params is not None else (), params is not None))
    return tuple(out)


def node_tools_of(files: list[tuple[str, str]]) -> list[dict[str, Any]]:
    tools: dict[str, dict[str, Any]] = {}
    for source, raw in files:
        for name, src, params, has_props in _parse_node_tools_file(source, raw):
            if name not in tools:
                tools[name] = {"name": name, "source": src, "params": list(params), "schema_has_properties": has_props}
    return sorted(tools.values(), key=lambda t: t["name"])


_PRED_CALL = re.compile(r"\b(is_\w+_tool)\(\s*[\w.]*\s*\)")
_NAME_EQ = re.compile(r'\b\w*name\w*\s*==\s*"([a-z0-9_]+)"')


def _pred_names(fns: dict[str, PionFn], name: str) -> set[str]:
    fn = fns.get(name)
    return set(re.findall(r'"([a-z0-9_]+)"', fn.body)) if fn else set()


def _dispatch_arms(text: str, fns: dict[str, PionFn]) -> dict[str, list[str]]:
    """Tool name -> the bodies that handle it in a `tools/call` dispatcher's text: a match arm on the name, an `if name
    == "x" {…}` branch that answers (returns), or an `if is_x_tool(name) {…}` branch that answers for each of the
    predicate's names. A test that only sets something aside (`if call_name == "session_send" { flag = true }`) is no
    dispatch."""
    out: dict[str, list[str]] = {}
    for mm in re.finditer(r"\bmatch\s+(\w*name\w*)\s*\{", text):
        b = mm.end() - 1
        for pat, _guard, body, _off in _arms(text[b + 1:match_close(text, b) - 1]):
            for n in re.findall(r'"([a-z0-9_]+)"', pat):
                out.setdefault(n, []).append(body)
    for im in re.finditer(r"(?m)^[ \t]*(?:\}\s*else\s+)?if\s+(.+?)\s*\{\s*$", text):
        cond = im.group(1)
        b = im.end() - 1
        while text[b] != "{":
            b -= 1
        body = text[b + 1:match_close(text, b) - 1]
        if "return" not in body:
            continue
        names = set(_NAME_EQ.findall(cond))
        for pc in _PRED_CALL.finditer(cond):
            names |= _pred_names(fns, pc.group(1))
        for n in names:
            out.setdefault(n, []).append(body)
    return out


def _pion_mcp_sides(repo: Path) -> dict[str, Any]:
    hs = repo / "pion" / "station-host" / "host_sessions" / "src"
    mcp_files = [(rel(repo, p), read_text(p)) for p in walk_files(hs, (".pion",)) if not p.name.endswith("_test.pion") and "mcp" in p.name]
    tools_texts = [read_text(p) for p in walk_files(repo / "pion" / "station-main" / "packages" / "station_tools" / "src", (".pion",))]
    return pion_mcp_sides_of(mcp_files, tools_texts)


def pion_mcp_sides_of(mcp_files: list[tuple[str, str]], tools_texts: list[str]) -> dict[str, Any]:
    """What the Pion MCP files list, hide and dispatch (the self-test feeds its fixtures here)."""
    fns: dict[str, PionFn] = {}
    for f, raw in mcp_files:
        for fn in pion_functions(f, raw):
            fns.setdefault(fn.short, fn)
    # Exposed: what `tools/list` lists (`mcp_visible_decls`, the names it compares and the `is_*_tool` predicates it
    # calls); hidden: what the catalog hides on purpose (station_tools `hidden_tools`, `is_hidden_*_tool`).
    exposed: set[str] = set()
    vis = fns.get("mcp_visible_decls")
    if vis is not None:
        exposed |= set(re.findall(r'"([a-z0-9_]+)"', vis.body))
        for pc in _PRED_CALL.finditer(vis.body):
            exposed |= _pred_names(fns, pc.group(1))
    hidden: set[str] = set()
    for name, fn in fns.items():
        if name.startswith("is_hidden_") and name.endswith("_tool"):
            hidden |= _pred_names(fns, name)
    for t in tools_texts:
        hm = re.search(r"fn hidden_tools\(\)[^{]*\{([^}]*)\}", t)
        if hm:
            hidden |= set(re.findall(r'"([a-z0-9_]+)"', hm.group(1)))
    # Dispatched: the `tools/call` arm of `mcp`, and the dispatchers it hands the call's name to.
    arms: dict[str, list[str]] = {}
    main = fns.get("mcp")
    if main is not None:
        cm = re.search(r'"tools/call"\s*=>', main.body)
        if cm:
            start = main.body.find("{", cm.end())
            call_txt = main.body[cm.end():match_close(main.body, start)]
            texts = [call_txt]
            seen_disp: set[str] = {"mcp"}
            work: list[tuple[str, str]] = [(call_txt, "call_name")]
            while work:
                cur_txt, cur_var = work.pop(0)
                for c in re.finditer(r"\b(\w+)\(", cur_txt):
                    fn_name = c.group(1)
                    if fn_name in seen_disp or fn_name not in fns:
                        continue
                    cargs = _split_args(cur_txt[c.end():match_close(cur_txt, c.end() - 1) - 1])
                    idx = next((i for i, a in enumerate(cargs) if a.strip() == cur_var), -1)
                    if idx < 0:
                        continue
                    seen_disp.add(fn_name)
                    fn_obj = fns[fn_name]
                    texts.append(fn_obj.body)
                    fparams = _fn_typed_params(fn_obj.sig)
                    if idx < len(fparams):
                        work.append((fn_obj.body, fparams[idx][0]))
            for t in texts:
                for n, bodies in _dispatch_arms(t, fns).items():
                    arms.setdefault(n, []).extend(bodies)
    return {"exposed": exposed, "hidden": hidden, "arms": arms}


_NOISE_CALLS = frozenset({
    "run", "new", "get", "set", "remove", "contains", "keys", "values", "push", "pop",
    "length", "is_empty", "is_none", "is_some", "unwrap", "unwrap_or", "clone", "copy",
    "trim", "slice", "split", "join", "replace", "starts_with", "ends_with",
    "to_string", "to_json", "to_json_value", "to_int", "to_int64", "to_double",
    "send", "try_send", "recv", "recv_timeout", "close", "stop", "lock", "unlock",
    "load", "store", "first", "all", "exec", "tx", "ok", "err", "json", "text", "str",
})


def _pkg_of(relp: str) -> str:
    parts = Path(relp).parts
    if "src" in parts:
        i = parts.index("src")
        if i > 0:
            return parts[i - 1]
    return ""


_STRUCT_DEF_RE = re.compile(r"(?m)^(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Z]\w*)\s*\{")
_STRUCT_FIELD_RE = re.compile(r"(?m)^\s*(?:pub\s+)?(?:mut\s+)?([a-z_]\w*)\s*:\s*(?:Option\[)?(?:[a-z_]\w*::)?([A-Z]\w*)")
_ENUM_DEF_RE = re.compile(r"(?m)^(?:pub(?:\([^)]*\))?\s+)?enum\s+[A-Z]\w*\s*\{")
_ENUM_VAR_RE = re.compile(r"(?m)^\s*([A-Z]\w*)\(([^)\n]+)\)")
_CONST_ARR_RE = re.compile(r"(?m)^(?:pub\s+)?let\s+([A-Z_][A-Z0-9_]*)\s*(?::[^=\n]+)?=\s*\[")
_POOL_ARM_RE = re.compile(r"(?m)^\s*Some\((\w+)\(([^)]*)\)\)\s*=>\s*(.+)$")
_MATCH_RE = re.compile(r"\bmatch\s+([^{]+)\{")
_MATCH_VAR_RE = re.compile(r"(?:(\w+)::)?([A-Z]\w*)\s*\(")
_CODEC_FIELD_RE = re.compile(r'json_(?:obj_)?get\(\s*\w+\s*,\s*"([A-Za-z0-9_]+)"\s*\)')
_PARAM_TY_RE = re.compile(r"^(?:mut\s+)?([a-z_]\w*)\s*:\s*([^=]+)")


def _fn_typed_params(sig: str) -> list[tuple[str, str]]:
    """Return `(param_name, type_short)` pairs from `fn.sig`, splitting only at top-level commas."""
    lpar = sig.find("(")
    if lpar < 0:
        return []
    rpar = match_close(sig, lpar) - 1
    if rpar <= lpar:
        return []
    out: list[tuple[str, str]] = []
    for part in _split_args(sig[lpar + 1:rpar]):
        m = _PARAM_TY_RE.match(part)
        if not m:
            continue
        raw_ty = m.group(2).strip().split("[", 1)[0].strip()
        tshort = raw_ty.split("::")[-1]
        out.append((m.group(1), tshort))
    return out


@functools.lru_cache(maxsize=2048)
def _parse_handler_file(
    relp: str, raw: str
) -> tuple[
    tuple[tuple[str, str, str], ...],
    tuple[tuple[str, tuple[str, ...]], ...],
    tuple[tuple[str, str], ...],
    tuple[tuple[str, str, str, str, tuple[tuple[str, str], ...]], ...],
    tuple[tuple[str, str, str], ...],
    tuple[tuple[str, str, str, str], ...],
]:
    sf: list[tuple[str, str, str]] = []
    if "struct " in raw:
        for sm in _STRUCT_DEF_RE.finditer(raw):
            sname = sm.group(1)
            sb = sm.end() - 1
            sbody = raw[sb + 1:match_close(raw, sb) - 1]
            for fm in _STRUCT_FIELD_RE.finditer(sbody):
                sf.append((sname, fm.group(1), fm.group(2)))
    ev: list[tuple[str, tuple[str, ...]]] = []
    if "enum " in raw:
        for em in _ENUM_DEF_RE.finditer(raw):
            eb = em.end() - 1
            ebody = raw[eb + 1:match_close(raw, eb) - 1]
            for vm in _ENUM_VAR_RE.finditer(ebody):
                vtypes = tuple(part.strip().split("::")[-1].split("[", 1)[0] for part in vm.group(2).split(","))
                ev.append((vm.group(1), vtypes))
    ca: list[tuple[str, str]] = []
    if "[" in raw:
        for cm in _CONST_ARR_RE.finditer(raw):
            cb = cm.end() - 1
            ca.append((cm.group(1), raw[cb:match_close(raw, cb)]))
    fns: list[tuple[str, str, str, str, tuple[tuple[str, str], ...]]] = []
    for fn in pion_functions(relp, raw):
        owner = fn.name.split("::", 1)[0] if "::" in fn.name else ""
        tparams = tuple(_fn_typed_params(fn.sig))
        fns.append((owner, fn.name, fn.short, fn.body, tparams))
    pa: list[tuple[str, str, str]] = []
    if Path(relp).name == "pool.pion":
        for m in _POOL_ARM_RE.finditer(raw):
            pa.append((m.group(1), m.group(2).strip(), m.group(3)))
    aa: list[tuple[str, str, str, str]] = []
    if "match " in raw:
        for m in _MATCH_RE.finditer(raw):
            b = m.end() - 1
            end = match_close(raw, b)
            for pat, _guard, body, _off in _arms(raw[b + 1:end - 1]):
                for vm in _MATCH_VAR_RE.finditer(pat):
                    enum_n, var_n = vm.group(1) or "", vm.group(2)
                    if var_n in ("Some", "Ok", "Err"):
                        continue
                    aa.append((enum_n, var_n, pat, body))
    return (tuple(sf), tuple(ev), tuple(ca), tuple(fns), tuple(pa), tuple(aa))


@functools.lru_cache(maxsize=256)
def _parse_codec_fields_file(relp: str, raw: str) -> tuple[tuple[str, frozenset[str]], ...]:
    out: list[tuple[str, frozenset[str]]] = []
    for fn in pion_functions(relp, raw):
        if fn.name.endswith("::_from_json_at"):
            tname = fn.name.split("::", 1)[0]
            out.append((tname, frozenset(_CODEC_FIELD_RE.findall(fn.body))))
    return tuple(out)


_HANDLER_DIRS = (
    "pion/station-host/host_sessions/src", "pion/station-host/host_vault/src", "pion/station-host/host_passwords/src",
    "pion/station-host/host_connects/src", "pion/station-host/host_devices/src", "pion/station-host/host_upkeep/src",
    "pion/station-host/host_mesh/src", "pion/station-main/packages/station_jobs/src", "pion/station-main/packages/station_tools/src",
    "pion/station/packages/sessions_remote/src",
)
_CODEC_DIRS = (
    "pion/station-host/host_connects/proto",
    "pion/station-host/host_devices/proto",
    "pion/station-host/host_sessions/src",
)
_BASE_HANDLER_CACHE: dict[Path, tuple[list[tuple[str, str, tuple[Any, ...]]], dict[str, set[str]], dict[str, Any], list[str], dict[str, int]]] = {}


def _build_handler_index(
    file_records: list[tuple[str, str, tuple[Any, ...]]],
    codec_fields: dict[str, set[str]],
    overrides: dict[str, str] | None = None,
) -> tuple[dict[str, Any], list[str]]:
    free_by_pkg: dict[tuple[str, str], list[tuple[str, str, str, str, list[tuple[str, str]]]]] = {}
    meth_by_pkg: dict[tuple[str, str], list[tuple[str, str, str, str, list[tuple[str, str]]]]] = {}
    meth_global: dict[str, list[tuple[str, str, str, str, list[tuple[str, str]]]]] = {}
    qidx: dict[str, tuple[str, str, str, list[tuple[str, str]]]] = {}
    struct_fields: dict[tuple[str, str], str] = {}
    enum_variants: dict[str, list[str]] = {}
    const_arrays: dict[str, str] = {}
    pool_arms: dict[str, tuple[str, str]] = {}
    actor_arms: dict[tuple[str, str], list[tuple[str, str, str]]] = {}
    file_bodies: list[str] = []
    ov = overrides or {}
    for relp, pkg, parsed in file_records:
        if relp in ov:
            parsed = _parse_handler_file(relp, ov[relp])
        sf, ev, ca, fns, pa, aa = parsed
        for sname, fname, ftype in sf:
            struct_fields[(sname, fname)] = ftype
        for vname, vtypes in ev:
            enum_variants[vname] = list(vtypes)
        for cname, cbody in ca:
            const_arrays[cname] = cbody
        fb: list[str] = []
        for owner, fname, fshort, fbody, tparams_t in fns:
            tparams = list(tparams_t)
            entry = (pkg, owner, fname, fbody, tparams)
            qidx[fname] = (pkg, owner, fbody, tparams)
            fb.append(fbody)
            if fshort not in _NOISE_CALLS:
                if owner:
                    meth_by_pkg.setdefault((pkg, fshort), []).append(entry)
                    meth_global.setdefault(fshort, []).append(entry)
                else:
                    free_by_pkg.setdefault((pkg, fshort), []).append(entry)
        file_bodies.append("\n".join(fb))
        for arm_name, bind, rhs in pa:
            pool_arms[arm_name] = (bind, rhs)
        for enum_n, var_n, pat, body in aa:
            actor_arms.setdefault((enum_n, var_n), []).append((pkg, pat, body))
            if enum_n:
                actor_arms.setdefault(("", var_n), []).append((pkg, pat, body))
    hidx = {
        "free_by_pkg": free_by_pkg, "meth_by_pkg": meth_by_pkg, "meth_global": meth_global,
        "qidx": qidx, "struct_fields": struct_fields, "enum_variants": enum_variants,
        "const_arrays": const_arrays, "pool_arms": pool_arms, "actor_arms": actor_arms,
        "codec_fields": codec_fields, "everywhere": "\n".join(b for b in file_bodies if b),
    }
    return hidx, file_bodies


def _patch_handler_index(
    file_records: list[tuple[str, str, tuple[Any, ...]]],
    base_hidx: dict[str, Any],
    base_file_bodies: list[str],
    relp_to_idx: dict[str, int],
    overrides: dict[str, str],
) -> dict[str, Any]:
    ov_idxs = {relp_to_idx[r]: _parse_handler_file(r, txt) for r, txt in overrides.items() if r in relp_to_idx}
    if not ov_idxs:
        return base_hidx

    dirty_sf: set[tuple[str, str]] = set()
    dirty_ev: set[str] = set()
    dirty_ca: set[str] = set()
    dirty_qidx: set[str] = set()
    dirty_free: set[tuple[str, str]] = set()
    dirty_meth_pkg: set[tuple[str, str]] = set()
    dirty_meth_glob: set[str] = set()
    dirty_pa: set[str] = set()
    dirty_aa: set[tuple[str, str]] = set()

    for idx, new_parsed in ov_idxs.items():
        _, pkg, old_parsed = file_records[idx]
        for parsed in (old_parsed, new_parsed):
            sf, ev, ca, fns, pa, aa = parsed
            for sname, fname, _ in sf:
                dirty_sf.add((sname, fname))
            for vname, _ in ev:
                dirty_ev.add(vname)
            for cname, _ in ca:
                dirty_ca.add(cname)
            for owner, fname, fshort, _, _ in fns:
                dirty_qidx.add(fname)
                if fshort not in _NOISE_CALLS:
                    if owner:
                        dirty_meth_pkg.add((pkg, fshort))
                        dirty_meth_glob.add(fshort)
                    else:
                        dirty_free.add((pkg, fshort))
            for arm_name, _, _ in pa:
                dirty_pa.add(arm_name)
            for enum_n, var_n, _, _ in aa:
                dirty_aa.add((enum_n, var_n))
                if enum_n:
                    dirty_aa.add(("", var_n))

    free_by_pkg = dict(base_hidx["free_by_pkg"])
    meth_by_pkg = dict(base_hidx["meth_by_pkg"])
    meth_global = dict(base_hidx["meth_global"])
    qidx = dict(base_hidx["qidx"])
    struct_fields = dict(base_hidx["struct_fields"])
    enum_variants = dict(base_hidx["enum_variants"])
    const_arrays = dict(base_hidx["const_arrays"])
    pool_arms = dict(base_hidx["pool_arms"])
    actor_arms = dict(base_hidx["actor_arms"])

    for k in dirty_sf:
        struct_fields.pop(k, None)
    for k in dirty_ev:
        enum_variants.pop(k, None)
    for k in dirty_ca:
        const_arrays.pop(k, None)
    for k in dirty_qidx:
        qidx.pop(k, None)
    for k in dirty_free:
        free_by_pkg.pop(k, None)
    for k in dirty_meth_pkg:
        meth_by_pkg.pop(k, None)
    for k in dirty_meth_glob:
        meth_global.pop(k, None)
    for k in dirty_pa:
        pool_arms.pop(k, None)
    for k in dirty_aa:
        actor_arms.pop(k, None)

    for idx, (_relp, pkg, base_parsed) in enumerate(file_records):
        parsed = ov_idxs.get(idx, base_parsed)
        sf, ev, ca, fns, pa, aa = parsed
        if dirty_sf:
            for sname, fname, ftype in sf:
                if (sname, fname) in dirty_sf:
                    struct_fields[(sname, fname)] = ftype
        if dirty_ev:
            for vname, vtypes in ev:
                if vname in dirty_ev:
                    enum_variants[vname] = list(vtypes)
        if dirty_ca:
            for cname, cbody in ca:
                if cname in dirty_ca:
                    const_arrays[cname] = cbody
        if dirty_qidx or dirty_free or dirty_meth_pkg or dirty_meth_glob:
            for owner, fname, fshort, fbody, tparams_t in fns:
                need_q = fname in dirty_qidx
                need_m = bool(owner) and fshort not in _NOISE_CALLS and ((pkg, fshort) in dirty_meth_pkg or fshort in dirty_meth_glob)
                need_f = (not owner) and fshort not in _NOISE_CALLS and ((pkg, fshort) in dirty_free)
                if not (need_q or need_m or need_f):
                    continue
                tparams = list(tparams_t)
                if need_q:
                    qidx[fname] = (pkg, owner, fbody, tparams)
                if need_m:
                    entry = (pkg, owner, fname, fbody, tparams)
                    if (pkg, fshort) in dirty_meth_pkg:
                        meth_by_pkg.setdefault((pkg, fshort), []).append(entry)
                    if fshort in dirty_meth_glob:
                        meth_global.setdefault(fshort, []).append(entry)
                if need_f:
                    free_by_pkg.setdefault((pkg, fshort), []).append((pkg, owner, fname, fbody, tparams))
        if dirty_pa:
            for arm_name, bind, rhs in pa:
                if arm_name in dirty_pa:
                    pool_arms[arm_name] = (bind, rhs)
        if dirty_aa:
            for enum_n, var_n, pat, body in aa:
                if (enum_n, var_n) in dirty_aa:
                    actor_arms.setdefault((enum_n, var_n), []).append((pkg, pat, body))
                if enum_n and ("", var_n) in dirty_aa:
                    actor_arms.setdefault(("", var_n), []).append((pkg, pat, body))

    file_bodies = list(base_file_bodies)
    for idx, new_parsed in ov_idxs.items():
        file_bodies[idx] = "\n".join(fbody for _, _, _, fbody, _ in new_parsed[3])

    return {
        "free_by_pkg": free_by_pkg, "meth_by_pkg": meth_by_pkg, "meth_global": meth_global,
        "qidx": qidx, "struct_fields": struct_fields, "enum_variants": enum_variants,
        "const_arrays": const_arrays, "pool_arms": pool_arms, "actor_arms": actor_arms,
        "codec_fields": base_hidx["codec_fields"], "everywhere": "\n".join(b for b in file_bodies if b),
    }


def _handler_index(repo: Path, overrides: dict[str, str] | None = None) -> dict[str, Any]:
    cached = _BASE_HANDLER_CACHE.get(repo)
    if cached is None:
        file_records: list[tuple[str, str, tuple[Any, ...]]] = []
        for d in _HANDLER_DIRS:
            for p in walk_files(repo / d, (".pion",)):
                if p.name.endswith("_test.pion") or "schema" in p.name:
                    continue
                relp = rel(repo, p)
                file_records.append((relp, _pkg_of(relp), _parse_handler_file(relp, read_text(p))))
        codec_fields: dict[str, set[str]] = {}
        for d in _CODEC_DIRS:
            base = repo / d
            if not base.exists():
                continue
            for p in walk_files(base, (".pion",)):
                if not p.name.endswith("_codec_gen.pion"):
                    continue
                for tname, fset in _parse_codec_fields_file(rel(repo, p), read_text(p)):
                    codec_fields[tname] = set(fset)
        base_hidx, file_bodies = _build_handler_index(file_records, codec_fields)
        relp_to_idx = {relp: i for i, (relp, _, _) in enumerate(file_records)}
        cached = (file_records, codec_fields, base_hidx, file_bodies, relp_to_idx)
        _BASE_HANDLER_CACHE[repo] = cached
    if not overrides:
        return cached[2]
    return _patch_handler_index(cached[0], cached[2], cached[3], cached[4], overrides)


@functools.lru_cache(maxsize=1024)
def _station_tool_branch(body: str, tool_name: str) -> str:
    """Extract only the branch of `StationTool::run` that handles `tool_name` (plus prelude bindings it uses)."""
    first_if = re.search(r"(?m)^[ \t]*if\s+", body)
    prelude = body[:first_if.start()] if first_if else ""
    out: list[str] = []
    for m in re.finditer(r"(?m)^[ \t]*if\s+(.+?)\s*\{", body):
        cond = m.group(1)
        b = m.end() - 1
        end = match_close(body, b)
        branch = body[b + 1:end - 1]
        if f'"{tool_name}"' in cond:
            out.append(branch)
    chosen = "\n".join(out) if out else "\n".join(body.splitlines()[-15:])
    kept_prelude = []
    for ln in prelude.splitlines():
        lm = re.match(r"^\s*let\s+(?:mut\s+)?([a-z_]\w*)\b", ln)
        if lm and re.search(rf"\b{re.escape(lm.group(1))}\b", chosen):
            kept_prelude.append(ln)
    return ("\n".join(kept_prelude) + "\n" + chosen) if kept_prelude else chosen


@functools.lru_cache(maxsize=1024)
def _match_tool_arm(body: str, tool_name: str) -> str:
    """Extract match arms inside `body` whose pattern names `tool_name` (plus prelude bindings they use)."""
    out: list[str] = []
    first_match = -1
    for mm in _MATCH_RE.finditer(body):
        b = mm.end() - 1
        for pat, _guard, arm_body, _off in _arms(body[b + 1:match_close(body, b) - 1]):
            if f'"{tool_name}"' in pat:
                if first_match < 0:
                    first_match = mm.start()
                out.append(arm_body)
    if not out:
        return ""
    chosen = "\n".join(out)
    prelude = body[:first_match] if first_match > 0 else ""
    kept = []
    for ln in prelude.splitlines():
        lm = re.match(r"^\s*let\s+(?:mut\s+)?([a-z_]\w*)\b", ln)
        if lm and re.search(rf"\b{re.escape(lm.group(1))}\b", chosen):
            kept.append(ln)
    return ("\n".join(kept) + "\n" + chosen) if kept else chosen


@functools.lru_cache(maxsize=1024)
def _slice_remote_tool_k(body: str, tool_name: str) -> str:
    """Slice `RemoteCtx::tool_k` so `station_file` does not inherit `station_task`-only branches (and vice versa)."""
    if tool_name == "station_task":
        return body
    # Strip `if tool == "station_task" { ... }` blocks when auditing non-station_task tools.
    out: list[str] = []
    i = 0
    for m in re.finditer(r'\bif\s+tool\s*==\s*"station_task"\s*\{', body):
        if m.start() < i:
            continue
        out.append(body[i:m.start()])
        i = match_close(body, m.end() - 1)
    out.append(body[i:])
    return "".join(out)


def _split_args(arg_src: str) -> list[str]:
    """Split a top-level comma-separated argument or array list, respecting nested brackets and strings."""
    parts: list[str] = []
    depth = 0
    in_str = False
    esc = False
    start = 0
    for i, ch in enumerate(arg_src):
        if in_str:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth = max(0, depth - 1)
        elif ch == "," and depth == 0:
            s = arg_src[start:i].strip()
            if s:
                parts.append(s)
            start = i + 1
    tail = arg_src[start:].strip()
    if tail:
        parts.append(tail)
    return parts


_WIRE_CODECS = frozenset({"json_stringify", "json_parse", "json_obj"})
_EMPTY_EXC: frozenset[str] = frozenset()


def _merge_taint(dst: dict[str, frozenset[str]], var: str, exc: frozenset[str]) -> bool:
    """Merge tainted `var` with excluded top-level keys `exc` into `dst` (lattice join = intersection)."""
    prev = dst.get(var)
    if prev is None:
        dst[var] = exc
        return True
    nxt = prev & exc
    if nxt != prev:
        dst[var] = nxt
        return True
    return False


def _top_stmts(block: str) -> list[str]:
    """Split a Pion block (with or without outer `{}`) into top-level statements."""
    s = block.strip()
    if s.startswith("{") and s.endswith("}") and match_close(s, 0) == len(s):
        s = s[1:-1].strip()
    stmts: list[str] = []
    depth, in_str, esc, start = 0, False, False, 0
    for i, ch in enumerate(s):
        if in_str:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth = max(0, depth - 1)
        elif ch in "\n;" and depth == 0:
            part = s[start:i].strip()
            if part and not part.startswith("//"):
                stmts.append(part)
            start = i + 1
    tail = s[start:].strip()
    if tail and not tail.startswith("//"):
        stmts.append(tail)
    return stmts


def _tail_expr(block: str) -> str:
    """Return the final top-level statement/expression inside a Pion block."""
    stmts = _top_stmts(block)
    last = stmts[-1] if stmts else ""
    if last.startswith("return "):
        last = last[7:].strip()
    return last


def _strip_outer_parens(s: str) -> str:
    s = s.strip()
    while s.startswith("(") and s.endswith(")") and match_close(s, 0) == len(s):
        s = s[1:-1].strip()
    return s


def _parse_literal_key_filter(cond: str, op: str, sep: str, key_exprs: set[str]) -> frozenset[str] | None:
    """Strictly parse `<key> != "<lit>" [&& ...]` or `<key> == "<lit>" [|| ...]`; return None (fail-closed) on anything else."""
    c = _strip_outer_parens(cond)
    if not c:
        return None
    lits: set[str] = set()
    for part in c.split(sep):
        p = _strip_outer_parens(part)
        m1 = re.fullmatch(rf'(.+?)\s*{re.escape(op)}\s*"([A-Za-z0-9_]+)"', p)
        m2 = re.fullmatch(rf'"([A-Za-z0-9_]+)"\s*{re.escape(op)}\s*(.+?)', p)
        if m1 and m1.group(1).strip() in key_exprs:
            lits.add(m1.group(2))
        elif m2 and m2.group(2).strip() in key_exprs:
            lits.add(m2.group(1))
        else:
            return None
    return frozenset(lits) if lits else None


def _match_push_stmt(stmt: str, item_exprs: set[str]) -> str | None:
    """If `stmt` is strictly `dst.push(<item>)` for `<item> in item_exprs`, return `dst`, else None."""
    m = re.fullmatch(r"([a-z_]\w*)\.push\(\s*(.+?)\s*\)", stmt.strip())
    if m and re.sub(r"\s+", "", m.group(2)) in item_exprs:
        return m.group(1)
    return None


def _copy_loop_target(lbody: str, item_expr: str, key_exprs: set[str]) -> tuple[str, frozenset[str]] | None:
    """Strictly verify a field-array copy loop body (fail-closed).

    Allows ONLY:
    - optional leading `let (k, v) = <item_expr>` destructuring
    - followed by EITHER:
      (a) unconditional `dst.push(<item>)` -> excluded = empty
      (b) `if <key> != "<lit1>" [&& <key> != "<lit2>" ...] { dst.push(<item>) }` (no else) -> excluded = {lit1, ...}
      (c) `if <key> == "<lit1>" [|| <key> == "<lit2>" ...] { continue }` followed by `dst.push(<item>)` -> excluded = {lit1, ...}
    Any other condition, function call, `break`, `return`, `else`, or extra statement returns None (fail-closed).
    """
    stmts = _top_stmts(lbody)
    if not stmts:
        return None
    item_norm = re.sub(r"\s+", "", item_expr)
    item_exprs = {item_norm}
    keys = set(key_exprs)
    # Optional leading tuple destructuring: `let (k, v) = <item_expr>`
    dm = re.fullmatch(r"let\s+\(\s*([a-z_]\w*)\s*,\s*([a-z_]\w*)\s*\)\s*=\s*(.+)", stmts[0])
    if dm and re.sub(r"\s+", "", dm.group(3)) == item_norm:
        keys.add(dm.group(1))
        item_exprs.add(f"({dm.group(1)},{dm.group(2)})")
        stmts = stmts[1:]
    if not stmts:
        return None
    # (a) Unconditional `dst.push(<item>)`
    if len(stmts) == 1:
        dst = _match_push_stmt(stmts[0], item_exprs)
        if dst is not None:
            return dst, _EMPTY_EXC
        # (b) `if <key != lit && ...> { dst.push(<item>) }` (no `else`)
        im = re.match(r"^if\s+([^{]+)\{", stmts[0])
        if im and match_close(stmts[0], im.end() - 1) == len(stmts[0]):
            exc = _parse_literal_key_filter(im.group(1), "!=", "&&", keys)
            if exc is None:
                return None
            inner = _top_stmts(stmts[0][im.end() - 1:])
            if len(inner) == 1:
                dst = _match_push_stmt(inner[0], item_exprs)
                if dst is not None:
                    return dst, exc
        return None
    # (c) `if <key == lit || ...> { continue }` followed by `dst.push(<item>)`
    if len(stmts) == 2:
        im = re.match(r"^if\s+([^{]+)\{", stmts[0])
        if im and match_close(stmts[0], im.end() - 1) == len(stmts[0]):
            exc = _parse_literal_key_filter(im.group(1), "==", "||", keys)
            if exc is None:
                return None
            inner = _top_stmts(stmts[0][im.end() - 1:])
            if inner == ["continue"]:
                dst = _match_push_stmt(stmts[1], item_exprs)
                if dst is not None:
                    return dst, exc
    return None


def _fn_returns_taint(
    fn_body: str,
    seed_ivars: dict[str, frozenset[str]],
    free_by_pkg: dict[tuple[str, str], list[tuple[str, str, str, str, list[tuple[str, str]]]]] | None,
    pkg: str,
    depth: int,
) -> frozenset[str] | None:
    """Return excluded-key set if `fn_body` preserves `seed_ivars` into its returned value, else None."""
    if not seed_ivars:
        return None
    ivars, _, _ = _propagate_ivars(fn_body, seed_ivars, {}, free_by_pkg, pkg, depth)
    tail = _tail_expr(fn_body)
    return _expr_taint(tail, ivars, free_by_pkg, pkg, depth) if tail else None


_IDENT_RE = re.compile(r"[a-z_]\w*")
_NAMED_ARG_RE = re.compile(r"^([a-z_]\w*)\s*=(?!=)\s*(.+)$", re.S)
_STRUCT_LIT_RE = re.compile(r"(?:[a-z_]\w*::)?[A-Z]\w*::\{")
_MATCH_HEAD_RE = re.compile(r"^match\s+([^{]+)\{")
_CALL_HEAD_RE = re.compile(r"^(?:([a-z_]\w*)::)?([a-z_]\w*)\(")
_OK_OBJ_PAT_RE = re.compile(r"^(?:[a-z_]\w*::)*(?:Ok|Obj)\(\s*([a-z_]\w*)\s*\)$")
_LET_BIND_RE = re.compile(r"\blet\s+(?:mut\s+)?([a-z_]\w*)\s*(?::[^=\n]+)?=\s*")
_MATCH_SINGLE_LINE_RE = re.compile(r"^match\s+[^{]+\{\s*$")
_FROM_JSON_RE = re.compile(r"\b([A-Z]\w*)::from_json(?:_value)?\(")
_OBJ_BIND_RE = re.compile(r"\bObj\(\s*([a-z_]\w*)\s*\)")
_OK_BIND_RE = re.compile(r"\bOk\(\s*([a-z_]\w*)\s*\)")
_FOR_IN_RE = re.compile(r"\bfor\s+([a-z_]\w*)\s+in\s+([a-z_]\w*)\s*\{")
_FOR_RANGE_RE = re.compile(r"\bfor\s+([a-z_]\w*)\s+in\s+0\s*\.\.<\s*([a-z_]\w*)\.length\(\)\s*\{")
_PKG_CALL_RE = re.compile(r"\b([a-z_]\w*)::([a-z_]\w*)\(")
_LET_TYPED_RE = re.compile(r"\blet\s+(?:mut\s+)?([a-z_]\w*)\s*:\s*(?:Option\[)?(?:[a-z_]\w*::)?([A-Z]\w*)")
_ARM_PAT_RE = re.compile(r"\b([A-Z]\w*)\(([^)\n]+)\)\s*=>")
_METH_CALL_RE = re.compile(r"(?:\b(self)\.([a-z_]\w*)|\b([a-z_]\w*))\.([a-z_]\w*)\(")
_FREE_CALL_RE = re.compile(r"(?<![.\w:])([a-z_]\w*)\(")
_SUBMIT_VAR_RE = re.compile(r"\.submit\(\s*(?:Job::)?([A-Z]\w*)\(")
_SUBMIT_IDENT_RE = re.compile(r"\.submit\(\s*([a-z_]\w*)\s*\)")
_GRANT_SUB_RE = re.compile(r"\b(List|Run|Ask|Mutate|Cancel|Browse|Reask)\(")
_PW_SUB_RE = re.compile(r"\b(PwAsk|PwRun|PwList|PwCancel)\(")
_ACTOR_SEND_RE = re.compile(r"\.(?:try_)?send\(\s*([A-Z]\w*)::([A-Z]\w*)\(")
_REMOTE_TOOL_RE = re.compile(r"\.remote\.tool\(")
_RNODE_SF_RE = re.compile(r'\brnode_k\(\s*"stationFile"\s*,\s*\[')
_PEER_TOOL_RE = re.compile(r"\bpeer_tool\(")
_FIELD_ACCESS_RE = re.compile(r"\b([A-Za-z_]\w*)\.(?=([A-Za-z0-9_]+)\b)")
_STR_LIT_RE = re.compile(r'"([A-Za-z0-9_]+)"')
_STR_START_RE = re.compile(r'^"([A-Za-z0-9_]+)"')
_CLOSURE_RE = re.compile(r"\blet\s+([a-z_]\w*)\s*=\s*fn\(\s*([a-z_]\w*)\s*:\s*String\s*\)[^{]*\{")
_LET_ARR_RE = re.compile(r"\blet\s+([a-z_]\w*)\s*=\s*\[")
_FOR_ARR_RE = re.compile(r"\bfor\s+([a-z_]\w*)\s+in\s+(?:(\[)|([A-Za-z_]\w*))\s*")
_PAT_VAR_CALL_RE = re.compile(r"\b([A-Z]\w*)\s*\(")
_HEADLESS_STUB_1 = re.compile(r'\btext_result\(\s*"[^"]*unavailable on headless[^"]*"\s*,\s*true\s*\)')
_HEADLESS_STUB_2 = re.compile(
    r'\blet\s+_\s*=\s*args\s+text_result\(\s*"This station is not a Mac; macOS Helper permissions do not apply\."\s*,\s*false\s*\)'
)


def _expr_taint(
    expr: str,
    ivars: dict[str, frozenset[str]],
    free_by_pkg: dict[tuple[str, str], list[tuple[str, str, str, str, list[tuple[str, str]]]]] | None = None,
    pkg: str = "",
    depth: int = 0,
) -> frozenset[str] | None:
    """Return excluded top-level keys (`frozenset[str]`) when `expr` preserves tainted input, else `None`."""
    if not ivars:
        return None
    s = expr.strip()
    if s in ivars:
        return ivars[s]
    # 1. `match <scrut> { ... }`: inspect actual arm return expressions (never header-only allowlists).
    if s.startswith("match"):
        mm = _MATCH_HEAD_RE.match(s)
        if mm:
            brace = mm.end() - 1
            end = match_close(s, brace)
            if end == len(s):
                scrut = mm.group(1).strip()
                scrut_exc = _expr_taint(scrut, ivars, free_by_pkg, pkg, depth)
                joined: frozenset[str] | None = None
                for pat, _guard, arm_body, _off in _arms(s[brace + 1:end - 1]):
                    arm_ivars = dict(ivars)
                    if scrut_exc is not None:
                        bm = _OK_OBJ_PAT_RE.match(pat.strip())
                        if bm and bm.group(1) != "_":
                            arm_ivars[bm.group(1)] = scrut_exc
                    if any(kw in arm_body for kw in ("let ", "for ", "match ")):
                        arm_ivars, _, _ = _propagate_ivars(arm_body, arm_ivars, {}, free_by_pkg, pkg, depth)
                    tail = _tail_expr(arm_body)
                    arm_exc = _expr_taint(tail, arm_ivars, free_by_pkg, pkg, depth) if tail else None
                    if arm_exc is not None:
                        joined = arm_exc if joined is None else (joined & arm_exc)
                return joined
    # 2. Function call `fn(a0, a1, ...)` spanning the entire expression.
    if "(" in s and s.endswith(")"):
        cm = _CALL_HEAD_RE.match(s)
        if cm and match_close(s, cm.end() - 1) == len(s):
            cpkg, cname = cm.group(1) or pkg, cm.group(2)
            cargs = _split_args(s[cm.end():len(s) - 1])
            # Primitive 1-arg wire codecs (`json_stringify`, `json_parse`, `json_obj`): never matches compound literals.
            if cname in _WIRE_CODECS:
                return _expr_taint(cargs[0], ivars, free_by_pkg, pkg, depth) if len(cargs) == 1 else None
            # Application helpers: inspect the actual function body (bounded recursion, zero hardcoded helper names).
            if free_by_pkg is not None and depth < 2 and cargs:
                tainted_pos: list[tuple[int, frozenset[str]]] = []
                for i, a in enumerate(cargs):
                    a_exc = _expr_taint(a, ivars, free_by_pkg, pkg, depth)
                    if a_exc is not None:
                        tainted_pos.append((i, a_exc))
                if tainted_pos:
                    for entry in free_by_pkg.get((cpkg, cname), []):
                        tparams = entry[4]
                        fseeds = {tparams[i][0]: exc for i, exc in tainted_pos if i < len(tparams)}
                        ret_exc = _fn_returns_taint(entry[3], fseeds, free_by_pkg, entry[0], depth + 1)
                        if ret_exc is not None:
                            return ret_exc
    return None


@functools.lru_cache(maxsize=4096)
def _scan_body_propagate(
    body: str,
) -> tuple[
    tuple[tuple[str, tuple[tuple[str, str | None], ...]], ...],
    tuple[tuple[str, str, str, str], ...],
    tuple[tuple[str, tuple[str, ...], str, str, tuple[str, ...]], ...],
    tuple[tuple[str, str, frozenset[str]], ...],
]:
    let_structs: list[tuple[str, tuple[tuple[str, str | None], ...]]] = []
    let_normals: list[tuple[str, str, str, str]] = []
    for lm in _LET_BIND_RE.finditer(body):
        lhs = lm.group(1)
        rhs_start = lm.end()
        sm = _STRUCT_LIT_RE.match(body, rhs_start)
        if sm:
            b = sm.end() - 1
            sbody = body[b + 1:match_close(body, b) - 1]
            fields: list[tuple[str, str | None]] = []
            for fpair in _split_args(sbody):
                if ":" in fpair:
                    fk, fv = fpair.split(":", 1)
                    fk = fk.strip()
                    if _IDENT_RE.fullmatch(fk):
                        fields.append((fk, fv))
                elif _IDENT_RE.fullmatch(fpair):
                    fields.append((fpair, None))
            if fields:
                let_structs.append((lhs, tuple(fields)))
            continue
        nl = body.find("\n", rhs_start)
        rhs = body[rhs_start:] if nl < 0 else body[rhs_start:nl]
        if _MATCH_SINGLE_LINE_RE.match(rhs.strip()):
            mb = body.find("{", rhs_start)
            if mb >= 0:
                rhs = body[rhs_start:match_close(body, mb)]
        fj_ty, fj_arg = "", ""
        if "from_json" in rhs:
            cm = _FROM_JSON_RE.search(rhs)
            if cm:
                call_idx = rhs_start + cm.end() - 1
                fj_ty = cm.group(1)
                fj_arg = body[call_idx + 1:match_close(body, call_idx) - 1]
        let_normals.append((lhs, rhs, fj_ty, fj_arg))

    match_items: list[tuple[str, tuple[str, ...], str, str, tuple[str, ...]]] = []
    for mm in _MATCH_RE.finditer(body):
        scrut = mm.group(1).strip()
        mb = mm.end() - 1
        mbody = body[mb + 1:match_close(body, mb) - 1]
        obj_vars = tuple(_OBJ_BIND_RE.findall(mbody))
        fj_ty, fj_arg, ok_vars = "", "", ()
        if "from_json" in scrut:
            cm = _FROM_JSON_RE.search(scrut)
            if cm:
                call_idx = mm.start(1) + cm.end() - 1
                fj_ty = cm.group(1)
                fj_arg = body[call_idx + 1:match_close(body, call_idx) - 1]
                ok_vars = tuple(_OK_BIND_RE.findall(mbody))
        if obj_vars or fj_ty:
            match_items.append((scrut, obj_vars, fj_ty, fj_arg, ok_vars))

    for_loops: list[tuple[str, str, frozenset[str]]] = []
    if "for " in body:
        for fm in _FOR_IN_RE.finditer(body):
            el, src = fm.group(1), fm.group(2)
            lb = fm.end() - 1
            lbody = body[lb + 1:match_close(body, lb) - 1]
            res = _copy_loop_target(lbody, el, {f"{el}.0"})
            if res is not None:
                for_loops.append((src, res[0], res[1]))
        for fm in _FOR_RANGE_RE.finditer(body):
            idx_v, src = fm.group(1), fm.group(2)
            lb = fm.end() - 1
            lbody = body[lb + 1:match_close(body, lb) - 1]
            item = f"{src}[{idx_v}]"
            res = _copy_loop_target(lbody, item, {f"{item}.0"})
            if res is not None:
                for_loops.append((src, res[0], res[1]))
    return tuple(let_structs), tuple(let_normals), tuple(match_items), tuple(for_loops)


def _propagate_ivars(
    body: str,
    seed_ivars: dict[str, frozenset[str]],
    codec_fields: dict[str, set[str]],
    free_by_pkg: dict[tuple[str, str], list[tuple[str, str, str, str, list[tuple[str, str]]]]] | None = None,
    pkg: str = "",
    depth: int = 0,
) -> tuple[dict[str, frozenset[str]], dict[str, dict[str, frozenset[str]]], dict[str, tuple[str, frozenset[str]]]]:
    """Intraprocedural taint closure inside one function body starting strictly from `seed_ivars`.

    Returns `(ivars, struct_tainted_fields, decoded_vars)` where:
    - `ivars`: `{var_or_field: excluded_keys}` derived from `seed_ivars`
    - `struct_tainted_fields`: `{var_name: {field_name: excluded_keys}}` for struct literals carrying tainted input
    - `decoded_vars`: `{var_name: (CodecType, excluded_keys)}` for `CodecType::from_json(tainted)` bindings
    """
    ivars: dict[str, frozenset[str]] = dict(seed_ivars)
    struct_tainted: dict[str, dict[str, frozenset[str]]] = {}
    decoded_vars: dict[str, tuple[str, frozenset[str]]] = {}
    if not ivars:
        return ivars, struct_tainted, decoded_vars

    # Expand `x.f` seeds into `struct_tainted[x][f]` so forwarding `x` preserves tainted fields and excluded keys.
    for iv, exc in list(ivars.items()):
        if "." in iv:
            base, fld = iv.split(".", 1)
            _merge_taint(struct_tainted.setdefault(base, {}), fld, exc)

    let_structs, let_normals, match_items, for_loops = _scan_body_propagate(body)
    for _ in range(4):
        changed = False
        for lhs, fields in let_structs:
            for fk, fv in fields:
                fexc = _expr_taint(fv, ivars, free_by_pkg, pkg, depth) if fv is not None else ivars.get(fk)
                if fexc is not None:
                    if _merge_taint(struct_tainted.setdefault(lhs, {}), fk, fexc):
                        changed = True
                    if _merge_taint(ivars, f"{lhs}.{fk}", fexc):
                        changed = True
        for lhs, rhs, fj_ty, fj_arg in let_normals:
            if fj_ty and fj_ty in codec_fields:
                cexc = _expr_taint(fj_arg, ivars, free_by_pkg, pkg, depth)
                if cexc is not None and decoded_vars.get(lhs) != (fj_ty, cexc):
                    decoded_vars[lhs] = (fj_ty, cexc)
                    changed = True
            rexc = _expr_taint(rhs, ivars, free_by_pkg, pkg, depth)
            if rexc is not None and _merge_taint(ivars, lhs, rexc):
                changed = True
        for scrut, obj_vars, fj_ty, fj_arg, ok_vars in match_items:
            if obj_vars and scrut in ivars:
                sexc = ivars[scrut]
                for ov in obj_vars:
                    if _merge_taint(ivars, ov, sexc):
                        changed = True
            if fj_ty and fj_ty in codec_fields:
                cexc = _expr_taint(fj_arg, ivars, free_by_pkg, pkg, depth)
                if cexc is not None:
                    for ov in ok_vars:
                        if decoded_vars.get(ov) != (fj_ty, cexc):
                            decoded_vars[ov] = (fj_ty, cexc)
                            changed = True
        for src, dst, loop_exc in for_loops:
            if src in ivars and _merge_taint(ivars, dst, ivars[src] | loop_exc):
                changed = True
        if not changed:
            break
    return ivars, struct_tainted, decoded_vars


def _struct_literal_tainted_fields(
    expr: str,
    ivars: dict[str, frozenset[str]],
    stainted: dict[str, dict[str, frozenset[str]]],
    free_by_pkg: dict[tuple[str, str], list[tuple[str, str, str, str, list[tuple[str, str]]]]] | None = None,
    pkg: str = "",
) -> dict[str, frozenset[str]]:
    """Extract `{field_name: excluded_keys}` from a struct literal `Type::{ f: expr, ... }` or a variable in `stainted`."""
    if not ivars and not stainted:
        return {}
    s = expr.strip()
    if s in stainted:
        return dict(stainted[s])
    if "::{" not in s or not ivars:
        return {}
    sm = _STRUCT_LIT_RE.search(s)
    if not sm:
        return {}
    b = sm.end() - 1
    sbody = s[b + 1:match_close(s, b) - 1]
    out: dict[str, frozenset[str]] = {}
    for fpair in _split_args(sbody):
        if ":" in fpair:
            fk, fv = fpair.split(":", 1)
            fk = fk.strip()
            if _IDENT_RE.fullmatch(fk):
                fexc = _expr_taint(fv, ivars, free_by_pkg, pkg)
                if fexc is not None:
                    _merge_taint(out, fk, fexc)
        elif _IDENT_RE.fullmatch(fpair) and fpair in ivars:
            _merge_taint(out, fpair, ivars[fpair])
    return out


def _bind_call_taints(
    tparams: list[tuple[str, str]],
    call_args: tuple[str, ...] | list[str],
    is_method: bool,
    recv_name: str,
    caller_ivars: dict[str, frozenset[str]],
    caller_struct_tainted: dict[str, dict[str, frozenset[str]]],
    caller_decoded: dict[str, tuple[str, frozenset[str]]],
    free_by_pkg: dict[tuple[str, str], list[tuple[str, str, str, str, list[tuple[str, str]]]]] | None = None,
    pkg: str = "",
) -> tuple[dict[str, frozenset[str]], dict[str, tuple[str, frozenset[str]]]]:
    """Map tainted actual arguments at a call site to the callee's formal parameter names."""
    if not caller_ivars and not caller_struct_tainted and not caller_decoded:
        return {}, {}
    seeds: dict[str, frozenset[str]] = {}
    dec_seeds: dict[str, tuple[str, frozenset[str]]] = {}
    formals = tparams[1:] if (is_method and tparams and tparams[0][0] == "self") else tparams
    # If calling a method on a receiver whose struct fields are tainted (e.g. `call.run()`), propagate `self.<field>`.
    if is_method and recv_name:
        for fld, fexc in caller_struct_tainted.get(recv_name, {}).items():
            _merge_taint(seeds, f"self.{fld}", fexc)
        if recv_name in caller_ivars:
            _merge_taint(seeds, "self", caller_ivars[recv_name])
    pos = 0
    for arg in call_args:
        # Handle named arguments `param=expr` (not `==`).
        nm = _NAMED_ARG_RE.match(arg) if "=" in arg else None
        if nm:
            fname, fexpr = nm.group(1), nm.group(2).strip()
            aexc = _expr_taint(fexpr, caller_ivars, free_by_pkg, pkg)
            if aexc is not None:
                _merge_taint(seeds, fname, aexc)
            for fld, fexc in _struct_literal_tainted_fields(fexpr, caller_ivars, caller_struct_tainted, free_by_pkg, pkg).items():
                _merge_taint(seeds, f"{fname}.{fld}", fexc)
            if fexpr in caller_decoded:
                dec_seeds[fname] = caller_decoded[fexpr]
            continue
        if pos < len(formals):
            fname = formals[pos][0]
            aexc = _expr_taint(arg, caller_ivars, free_by_pkg, pkg)
            if aexc is not None:
                _merge_taint(seeds, fname, aexc)
            for fld, fexc in _struct_literal_tainted_fields(arg, caller_ivars, caller_struct_tainted, free_by_pkg, pkg).items():
                _merge_taint(seeds, f"{fname}.{fld}", fexc)
            if caller_decoded:
                sarg = arg.strip()
                if sarg in caller_decoded:
                    dec_seeds[fname] = caller_decoded[sarg]
        pos += 1
    return seeds, dec_seeds


def _pat_typed_bindings(pat: str, enum_variants: dict[str, list[str]]) -> list[tuple[str, str]]:
    """Infer `(var_name, type_short)` pairs from an enum match pattern `Variant(a, b, ...)`."""
    out: list[tuple[str, str]] = []
    for pm in _PAT_VAR_CALL_RE.finditer(pat):
        vtypes = enum_variants.get(pm.group(1), [])
        if not vtypes:
            continue
        pargs = _split_args(pat[pm.end():match_close(pat, pm.end() - 1) - 1])
        for vname, vtype in zip(pargs, vtypes):
            vname = vname.strip()
            if _IDENT_RE.fullmatch(vname) and vname != "_":
                out.append((vname, vtype))
    return out


def _bind_variant_taints(
    pat: str,
    var_n: str,
    ctor_args: tuple[str, ...] | list[str],
    caller_ivars: dict[str, frozenset[str]],
    caller_struct_tainted: dict[str, dict[str, frozenset[str]]],
    free_by_pkg: dict[tuple[str, str], list[tuple[str, str, str, str, list[tuple[str, str]]]]] | None = None,
    pkg: str = "",
) -> dict[str, frozenset[str]]:
    """Map tainted constructor args of `Variant(a0, a1, ...)` to pattern bindings `Variant(p0, p1, ...)`."""
    if not caller_ivars and not caller_struct_tainted:
        return {}
    seeds: dict[str, frozenset[str]] = {}
    pm = re.search(rf"\b{re.escape(var_n)}\s*\(", pat)
    if not pm:
        return seeds
    end = match_close(pat, pm.end() - 1)
    pvars = _split_args(pat[pm.end():end - 1])
    for a, pv in zip(ctor_args, pvars):
        pv = pv.strip()
        if not _IDENT_RE.fullmatch(pv) or pv == "_":
            continue
        aexc = _expr_taint(a, caller_ivars, free_by_pkg, pkg)
        if aexc is not None:
            _merge_taint(seeds, pv, aexc)
            for fld, fexc in caller_struct_tainted.get(a.strip(), {}).items():
                _merge_taint(seeds, f"{pv}.{fld}", fexc)
    return seeds


@functools.lru_cache(maxsize=4096)
def _scan_body_calls(t: str) -> tuple[Any, ...]:
    has_dot = "." in t
    has_paren = "(" in t
    field_accesses = frozenset(_FIELD_ACCESS_RE.findall(t)) if has_dot else frozenset()
    pkg_calls = (
        tuple(
            (cm.group(1), cm.group(2), tuple(_split_args(t[cm.end():match_close(t, cm.end() - 1) - 1])))
            for cm in _PKG_CALL_RE.finditer(t)
            if cm.group(2) not in _NOISE_CALLS
        )
        if has_paren and "::" in t
        else ()
    )
    let_types = tuple((lm.group(1), lm.group(2)) for lm in _LET_TYPED_RE.finditer(t)) if "let " in t else ()
    arm_pats = (
        tuple(
            (pm.group(1), tuple(x.strip() for x in pm.group(2).split(",")))
            for pm in _ARM_PAT_RE.finditer(t)
        )
        if "=>" in t
        else ()
    )
    meth_calls = (
        tuple(
            (
                cm.group(1) == "self",
                cm.group(2) if cm.group(1) == "self" else cm.group(3),
                cm.group(4),
                tuple(_split_args(t[cm.end():match_close(t, cm.end() - 1) - 1])),
            )
            for cm in _METH_CALL_RE.finditer(t)
            if cm.group(4) not in _NOISE_CALLS
        )
        if has_dot and has_paren
        else ()
    )
    free_calls = (
        tuple(
            (cm.group(1), tuple(_split_args(t[cm.end():match_close(t, cm.end() - 1) - 1])))
            for cm in _FREE_CALL_RE.finditer(t)
            if cm.group(1) not in _NOISE_CALLS
        )
        if has_paren
        else ()
    )
    submitted_list: list[tuple[str, tuple[str, ...]]] = []
    if ".submit(" in t:
        for m in _SUBMIT_VAR_RE.finditer(t):
            submitted_list.append((m.group(1), tuple(_split_args(t[m.end():match_close(t, m.end() - 1) - 1]))))
        for m in _SUBMIT_IDENT_RE.finditer(t):
            bm = re.search(rf"\blet\s+{re.escape(m.group(1))}\s*=\s*(?:Job::)?([A-Z]\w*)\(", t)
            if bm:
                submitted_list.append((bm.group(1), tuple(_split_args(t[bm.end():match_close(t, bm.end() - 1) - 1]))))
    submitted = tuple(submitted_list)
    grant_subs = (
        tuple((sm.group(1), tuple(_split_args(t[sm.end():match_close(t, sm.end() - 1) - 1]))) for sm in _GRANT_SUB_RE.finditer(t))
        if any(v == "Grant" for v, _ in submitted)
        else ()
    )
    pw_subs = (
        tuple((sm.group(1), tuple(_split_args(t[sm.end():match_close(t, sm.end() - 1) - 1]))) for sm in _PW_SUB_RE.finditer(t))
        if any(v == "Password" for v, _ in submitted)
        else ()
    )
    actor_sends = (
        tuple(
            (am.group(1), am.group(2), tuple(_split_args(t[am.end():match_close(t, am.end() - 1) - 1])))
            for am in _ACTOR_SEND_RE.finditer(t)
        )
        if "send(" in t
        else ()
    )
    remote_tools = (
        tuple(tuple(_split_args(t[rm.end():match_close(t, rm.end() - 1) - 1])) for rm in _REMOTE_TOOL_RE.finditer(t))
        if ".remote.tool(" in t
        else ()
    )
    rnode_sfs = (
        tuple(tuple(_split_args(t[fm.end():match_close(t, fm.end() - 1) - 1])) for fm in _RNODE_SF_RE.finditer(t))
        if '"stationFile"' in t
        else ()
    )
    peer_tools = (
        tuple(tuple(_split_args(t[pm.end():match_close(t, pm.end() - 1) - 1])) for pm in _PEER_TOOL_RE.finditer(t))
        if "peer_tool(" in t
        else ()
    )
    return (
        field_accesses, pkg_calls, let_types, arm_pats, meth_calls, free_calls,
        submitted, grant_subs, pw_subs, actor_sends, remote_tools, rnode_sfs, peer_tools,
    )


def _reach(
    tool_name: str,
    bodies: list[str],
    hidx: dict[str, Any],
    depth: int = 8,
    most: int = 800_000,
) -> tuple[str, set[str]]:
    """Interprocedural actual-to-formal taint worklist for `tool_name` (seeded ONLY at top-level MCP entrypoints)."""
    free_by_pkg = hidx["free_by_pkg"]
    meth_by_pkg = hidx["meth_by_pkg"]
    meth_global = hidx["meth_global"]
    qidx = hidx["qidx"]
    struct_fields = hidx.get("struct_fields", {})
    enum_variants = hidx.get("enum_variants", {})
    pool_arms = hidx["pool_arms"]
    actor_arms = hidx["actor_arms"]
    codec_fields = hidx["codec_fields"]
    const_arrays = hidx.get("const_arrays")

    # Map node_key -> (seen_seeds, seen_decoded_map) so new taint (or fewer excluded keys) re-queues the node.
    seen_taints: dict[str, tuple[dict[str, frozenset[str]], dict[str, tuple[str, frozenset[str]]]]] = {}
    out = list(bodies)
    proven_params: set[str] = set()

    # Worklist entries: (key, pkg, owner, body, tparams, seed_ivars, seed_decoded)
    entry_seeds: dict[str, frozenset[str]] = {"coerced": _EMPTY_EXC, "args": _EMPTY_EXC}
    frontier: list[tuple[str, str, str, str, list[tuple[str, str]], dict[str, frozenset[str]], dict[str, tuple[str, frozenset[str]]]]] = [
        (f"entry#{i}", "host_sessions", "", b, [], dict(entry_seeds), {}) for i, b in enumerate(bodies)
    ]

    def enqueue(
        key: str,
        pkg: str,
        owner: str,
        body: str,
        tparams: list[tuple[str, str]],
        seeds: dict[str, frozenset[str]],
        dec_seeds: dict[str, tuple[str, frozenset[str]]],
        nxt: list[tuple[str, str, str, str, list[tuple[str, str]], dict[str, frozenset[str]], dict[str, tuple[str, frozenset[str]]]]],
    ) -> None:
        prev = seen_taints.get(key)
        if prev is not None:
            if not seeds and not dec_seeds:
                return
            prev_s, prev_d = prev
            s_changed = False
            for k, exc in seeds.items():
                old_exc = prev_s.get(k)
                if old_exc is None or (old_exc & exc) != old_exc:
                    s_changed = True
                    break
            d_changed = False
            for k, (ty, exc) in dec_seeds.items():
                old = prev_d.get(k)
                if old is None or (old[0] == ty and (old[1] & exc) != old[1]):
                    d_changed = True
                    break
            if not s_changed and not d_changed:
                return
            merged_s = dict(prev_s)
            if s_changed:
                for k, exc in seeds.items():
                    _merge_taint(merged_s, k, exc)
            merged_d = dict(prev_d)
            if d_changed:
                for k, (ty, exc) in dec_seeds.items():
                    old = merged_d.get(k)
                    if old is None:
                        merged_d[k] = (ty, exc)
                    elif old[0] == ty and (old[1] & exc) != old[1]:
                        merged_d[k] = (ty, old[1] & exc)
            seen_taints[key] = (merged_s, merged_d)
            nxt.append((key, pkg, owner, body, tparams, merged_s, merged_d))
            return
        seen_taints[key] = (dict(seeds), dict(dec_seeds))
        out.append(body)
        nxt.append((key, pkg, owner, body, tparams, dict(seeds), dict(dec_seeds)))

    def enqueue_qname(
        qname: str,
        seeds: dict[str, frozenset[str]],
        dec_seeds: dict[str, tuple[str, frozenset[str]]],
        nxt: list[tuple[str, str, str, str, list[tuple[str, str]], dict[str, frozenset[str]], dict[str, tuple[str, frozenset[str]]]]],
        body_override: str | None = None,
        key_suffix: str = "",
    ) -> None:
        info = qidx.get(qname)
        if info is None:
            return
        pkg, owner, body, tparams = info
        enqueue(f"{qname}{key_suffix}", pkg, owner, body_override if body_override is not None else body, tparams, seeds, dec_seeds, nxt)

    for _ in range(depth):
        nxt: list[tuple[str, str, str, str, list[tuple[str, str]], dict[str, frozenset[str]], dict[str, tuple[str, frozenset[str]]]]] = []
        for _key, pkg, owner, t, tparams, seed_ivars, seed_decoded in frontier:
            ivars, stainted, dec_vars = _propagate_ivars(t, seed_ivars, codec_fields, free_by_pkg, pkg)
            for k, v in seed_decoded.items():
                dec_vars.setdefault(k, v)
            (
                field_accesses, pkg_calls, let_types, arm_pats, meth_calls, free_calls,
                submitted, grant_subs, pw_subs, actor_sends, remote_tools, rnode_sfs, peer_tools,
            ) = _scan_body_calls(t)

            # Record proven input reads & receiver-bound codecgen field accesses in this node (honoring excluded_keys).
            if ivars:
                proven_params.update(_reads_from_inputs(t, ivars, const_arrays))
            for pname, (ptype, pexc) in dec_vars.items():
                for p in codec_fields.get(ptype, ()):
                    if p not in pexc and (pname, p) in field_accesses:
                        proven_params.add(p)

            # 1a. Package-qualified calls `other_pkg::fn(args...)`.
            for cpkg, cname, cargs in pkg_calls:
                for entry in free_by_pkg.get((cpkg, cname), ()):
                    cs, cd = _bind_call_taints(entry[4], cargs, False, "", ivars, stainted, dec_vars, free_by_pkg, pkg)
                    enqueue(f"{entry[0]}::{entry[2]}", entry[0], entry[1], entry[3], entry[4], cs, cd, nxt)

            # 1b. Method calls `self.field.method(args...)` or `recv.method(args...)`.
            if meth_calls:
                local_types: dict[str, str] = dict(tparams)
                for lvar, lty in let_types:
                    local_types[lvar] = lty
                for vname, raw_vars in arm_pats:
                    vtypes = enum_variants.get(vname, ())
                    if vtypes:
                        for vn, vt in zip(raw_vars, vtypes):
                            if _IDENT_RE.fullmatch(vn) and vn != "_":
                                local_types[vn] = vt
                for is_self_field, recv, mname, cargs in meth_calls:
                    if not is_self_field and recv == "self" and owner:
                        qn = f"{owner}::{mname}"
                        info = qidx.get(qn)
                        if info is not None:
                            cs, cd = _bind_call_taints(info[3], cargs, True, "self", ivars, stainted, dec_vars, free_by_pkg, pkg)
                            enqueue_qname(qn, cs, cd, nxt)
                        continue
                    rtype = ""
                    if is_self_field and owner:
                        rtype = struct_fields.get((owner, recv), "")
                    elif not is_self_field:
                        rtype = local_types.get(recv, "")
                    recv_key = f"self.{recv}" if is_self_field else recv
                    if rtype and f"{rtype}::{mname}" in qidx:
                        info = qidx[f"{rtype}::{mname}"]
                        cs, cd = _bind_call_taints(info[3], cargs, True, recv_key, ivars, stainted, dec_vars, free_by_pkg, pkg)
                        enqueue_qname(f"{rtype}::{mname}", cs, cd, nxt)
                        continue
                    same_pkg = meth_by_pkg.get((pkg, mname), ())
                    if same_pkg:
                        for entry in same_pkg:
                            cs, cd = _bind_call_taints(entry[4], cargs, True, recv_key, ivars, stainted, dec_vars, free_by_pkg, pkg)
                            enqueue(f"{entry[0]}::{entry[2]}", entry[0], entry[1], entry[3], entry[4], cs, cd, nxt)
                    elif ivars and any(_expr_taint(a, ivars, free_by_pkg, pkg) is not None for a in cargs):
                        for entry in meth_global.get(mname, ()):
                            cs, cd = _bind_call_taints(entry[4], cargs, True, recv_key, ivars, stainted, dec_vars, free_by_pkg, pkg)
                            enqueue(f"{entry[0]}::{entry[2]}", entry[0], entry[1], entry[3], entry[4], cs, cd, nxt)

            # 1c. Unqualified free calls `fn(args...)` within the same package ONLY.
            for cname, cargs in free_calls:
                for entry in free_by_pkg.get((pkg, cname), ()):
                    cs, cd = _bind_call_taints(entry[4], cargs, False, "", ivars, stainted, dec_vars, free_by_pkg, pkg)
                    enqueue(f"{entry[0]}::{entry[2]}", entry[0], entry[1], entry[3], entry[4], cs, cd, nxt)

            # 2. WaitPool `.submit(Variant(a0, ...))` or `.submit(ident)` with `let ident = Variant(a0, ...)`.
            for var, vargs in submitted:
                if var == "Tool" and "StationTool::run" in qidx:
                    t_seeds: dict[str, frozenset[str]] = {}
                    if vargs:
                        cname_arg = vargs[0].strip()
                        for fld, fexc in stainted.get(cname_arg, {}).items():
                            _merge_taint(t_seeds, f"self.{fld}", fexc)
                        if cname_arg in ivars:
                            _merge_taint(t_seeds, "self.args", ivars[cname_arg])
                    enqueue_qname("StationTool::run", t_seeds, {}, nxt, _station_tool_branch(qidx["StationTool::run"][2], tool_name), f":{tool_name}")
                elif var == "Grant" and "VaultRuns::run" in qidx:
                    for sub, sub_args in grant_subs:
                        for i, (apkg, apat, ab) in enumerate(actor_arms.get(("", sub), ())):
                            specific = _match_tool_arm(ab, tool_name) if sub == "Mutate" else ab
                            if specific:
                                p_seeds = _bind_variant_taints(apat, sub, sub_args, ivars, stainted, free_by_pkg, pkg)
                                pt = _pat_typed_bindings(apat, enum_variants)
                                enqueue(f"VaultRuns::{sub}:{tool_name}#{i}", apkg, "VaultRuns", specific, pt, p_seeds, {}, nxt)
                elif var == "Password" and "PasswordJob::run" in qidx:
                    for sub, sub_args in pw_subs:
                        for i, (apkg, apat, ab) in enumerate(actor_arms.get(("", sub), ())):
                            p_seeds = _bind_variant_taints(apat, sub, sub_args, ivars, stainted, free_by_pkg, pkg)
                            pt = _pat_typed_bindings(apat, enum_variants)
                            enqueue(f"PasswordJob::{sub}#{i}", apkg, "PasswordJob", ab, pt, p_seeds, {}, nxt)
                else:
                    j_seeds: dict[str, frozenset[str]] = {}
                    tainted_flds: dict[str, frozenset[str]] = {}
                    if vargs:
                        a0 = vargs[0].strip()
                        tainted_flds = _struct_literal_tainted_fields(a0, ivars, stainted, free_by_pkg, pkg)
                        for fld, fexc in tainted_flds.items():
                            _merge_taint(j_seeds, f"self.{fld}", fexc)
                        a0_exc = _expr_taint(a0, ivars, free_by_pkg, pkg)
                        if a0_exc is not None:
                            _merge_taint(j_seeds, "self", a0_exc)
                    for cand in (f"{var}::run", f"{var}Job::run"):
                        if cand in qidx:
                            enqueue_qname(cand, j_seeds, {}, nxt)
                    arm_info = pool_arms.get(var)
                    if arm_info:
                        pvar, arm = arm_info
                        arm_seeds: dict[str, frozenset[str]] = {}
                        if pvar and _IDENT_RE.fullmatch(pvar):
                            for fld, fexc in tainted_flds.items():
                                _merge_taint(arm_seeds, f"{pvar}.{fld}", fexc)
                            if vargs:
                                v0_exc = _expr_taint(vargs[0], ivars, free_by_pkg, pkg)
                                if v0_exc is not None:
                                    _merge_taint(arm_seeds, pvar, v0_exc)
                        enqueue(f"pool::{var}", "host_sessions", "", arm, [], arm_seeds, {}, nxt)

            # 3. Actor channel `.send(Enum::Variant(a0, ...))` / `.try_send(Enum::Variant(a0, ...))`.
            for enum_n, var_n, cargs in actor_sends:
                for i, (apkg, apat, ab) in enumerate(actor_arms.get((enum_n, var_n)) or actor_arms.get(("", var_n), ())):
                    p_seeds = _bind_variant_taints(apat, var_n, cargs, ivars, stainted, free_by_pkg, pkg)
                    pt = _pat_typed_bindings(apat, enum_variants)
                    enqueue(f"actor::{enum_n}::{var_n}#{i}", apkg, "", ab, pt, p_seeds, {}, nxt)

            # 4. `h.remote.tool(session, tool, args, ...)` -> per-tool slice of `RemoteCtx::tool_k` (tainted ONLY if `args` arg is tainted).
            if remote_tools and "RemoteCtx::tool_k" in qidx:
                info = qidx["RemoteCtx::tool_k"]
                sliced = _slice_remote_tool_k(info[2], tool_name)
                for rargs in remote_tools:
                    rs: dict[str, frozenset[str]] = {}
                    for a in rargs:
                        aexc = _expr_taint(a, ivars, free_by_pkg, pkg)
                        if aexc is not None:
                            _merge_taint(rs, "args", aexc)
                    enqueue_qname("RemoteCtx::tool_k", rs, {}, nxt, sliced, f":{tool_name}")

            # 5. `self.rnode_k("stationFile", [station, req_obj, args_expr, root], ...)` -> `Remoting::station_file`.
            if tool_name == "station_file" and rnode_sfs and "Remoting::station_file" in qidx:
                for elems in rnode_sfs:
                    sf_seeds: dict[str, frozenset[str]] = {}
                    if len(elems) > 1:
                        e1 = _expr_taint(elems[1], ivars, free_by_pkg, pkg)
                        if e1 is not None:
                            sf_seeds["request"] = e1
                    if len(elems) > 2:
                        e2 = _expr_taint(elems[2], ivars, free_by_pkg, pkg)
                        if e2 is not None:
                            sf_seeds["args"] = e2
                    enqueue_qname("Remoting::station_file", sf_seeds, {}, nxt)

            # 6. `peer_tool(...)` -> only the branch for `tool_name` with real actual-to-formal taint.
            if peer_tools and "peer_tool" in qidx:
                info = qidx["peer_tool"]
                specific = _match_tool_arm(info[2], tool_name)
                if specific:
                    for pargs in peer_tools:
                        ps, pd = _bind_call_taints(info[3], pargs, False, "", ivars, stainted, dec_vars, free_by_pkg, pkg)
                        enqueue_qname("peer_tool", ps, pd, nxt, specific, f":{tool_name}")

        frontier = nxt
        if not frontier or sum(len(x) for x in out) > most:
            break

    return "\n".join(out), proven_params


# Explicit read-only JSON/param reader functions (never wildcards like `*_field` and never writers like `with_field` / `json_obj_set`).
_EXPLICIT_READERS = frozenset({
    "field", "field_of", "prop", "json_get", "json_obj_get",
    "json_str_field", "json_int_field", "json_int64_field", "json_bool_field",
    "json_num_field", "json_arr_field", "json_str_arr_field", "json_obj_field",
    "str_field", "bool_field", "int_field", "num_field", "obj_field", "arr_field",
    "opt_field", "opt_str", "opt_int", "opt_bool", "req_str",
    "jstr", "jstr_arr", "arr", "number_arg", "tree_number", "project_change_tags",
    "text_of",
})
_CALL_IDENT_RE = re.compile(r"(?:[a-z_]\w*::)?(?:[a-z_]\w*\.)?([a-z_]\w*)\s*\(")


def _split_first_arg(arg_src: str) -> tuple[str, str]:
    """Split a call's argument list into `(first_arg, rest)` at the top-level comma."""
    parts = _split_args(arg_src)
    if not parts:
        return "", ""
    first = parts[0]
    idx = arg_src.find(first) + len(first)
    comma = arg_src.find(",", idx)
    return first, (arg_src[comma + 1:].strip() if comma >= 0 else "")


@functools.lru_cache(maxsize=4096)
def _scan_body_reads(
    body: str,
) -> tuple[
    tuple[tuple[str, tuple[str, ...]], ...],
    tuple[tuple[tuple[str, ...], tuple[str, ...]], ...],
    dict[str, tuple[str, ...]],
    tuple[tuple[tuple[str, ...] | None, str, tuple[str, ...]], ...],
]:
    direct: list[tuple[str, tuple[str, ...]]] = []
    for m in _CALL_IDENT_RE.finditer(body):
        if m.group(1) not in _EXPLICIT_READERS:
            continue
        end = match_close(body, m.end() - 1)
        obj_expr, rest = _split_first_arg(body[m.end():end - 1])
        km = _STR_START_RE.match(rest)
        if km:
            direct.append((obj_expr, (km.group(1),)))
        elif len(rest) < 200:
            qs = tuple(_STR_LIT_RE.findall(rest))
            if qs:
                direct.append((obj_expr, qs))

    closures: list[tuple[tuple[str, ...], tuple[str, ...]]] = []
    if "fn(" in body:
        for cm in _CLOSURE_RE.finditer(body):
            cname, kparam = cm.group(1), cm.group(2)
            cbody = body[cm.end() - 1:match_close(body, cm.end() - 1)]
            kpat = re.compile(rf"^{re.escape(kparam)}\b")
            objs: list[str] = []
            for rm in _CALL_IDENT_RE.finditer(cbody):
                if rm.group(1) not in _EXPLICIT_READERS:
                    continue
                rend = match_close(cbody, rm.end() - 1)
                obj_expr, rest = _split_first_arg(cbody[rm.end():rend - 1])
                if kpat.match(rest):
                    objs.append(obj_expr)
            if objs:
                called_keys = tuple(re.findall(rf'\b{re.escape(cname)}\(\s*"([A-Za-z0-9_]+)"\s*\)', body))
                if called_keys:
                    closures.append((tuple(objs), called_keys))

    local_arrs: dict[str, tuple[str, ...]] = {}
    for_reads: list[tuple[tuple[str, ...] | None, str, tuple[str, ...]]] = []
    if "for " in body:
        for am in _LET_ARR_RE.finditer(body):
            ab = am.end() - 1
            local_arrs[am.group(1)] = tuple(_STR_LIT_RE.findall(body[ab:match_close(body, ab)]))
        for fm in _FOR_ARR_RE.finditer(body):
            kvar = fm.group(1)
            if fm.group(2) == "[":
                arr_end = match_close(body, fm.start(2))
                inline_keys: tuple[str, ...] | None = tuple(_STR_LIT_RE.findall(body[fm.start(2):arr_end]))
                arr_name = ""
                brace = body.find("{", arr_end)
            else:
                inline_keys = None
                arr_name = fm.group(3)
                brace = body.find("{", fm.end())
            if brace < 0:
                continue
            lbody = body[brace:match_close(body, brace)]
            kpat = re.compile(rf"^{re.escape(kvar)}\b")
            objs = []
            for rm in _CALL_IDENT_RE.finditer(lbody):
                if rm.group(1) not in _EXPLICIT_READERS:
                    continue
                rend = match_close(lbody, rm.end() - 1)
                obj_expr, rest = _split_first_arg(lbody[rm.end():rend - 1])
                if kpat.match(rest):
                    objs.append(obj_expr)
            if objs:
                for_reads.append((inline_keys, arr_name, tuple(objs)))
    return tuple(direct), tuple(closures), local_arrs, tuple(for_reads)


def _reads_from_inputs(body: str, ivars: dict[str, frozenset[str]] | set[str], const_arrays: dict[str, str] | None = None) -> set[str]:
    """Return parameter names genuinely read from `ivars` via `_EXPLICIT_READERS` in `body` (skipping excluded keys)."""
    if not ivars:
        return set()
    is_map = isinstance(ivars, dict)
    found: set[str] = set()
    direct, closures, local_arrs, for_reads = _scan_body_reads(body)
    for obj_expr, keys in direct:
        if obj_expr in ivars:
            exc = ivars[obj_expr] if is_map else _EMPTY_EXC
            for k in keys:
                if k not in exc:
                    found.add(k)
    for objs, called_keys in closures:
        for obj_expr in objs:
            if obj_expr in ivars:
                exc = ivars[obj_expr] if is_map else _EMPTY_EXC
                for p in called_keys:
                    if p not in exc:
                        found.add(p)
                break
    for inline_keys, arr_name, objs in for_reads:
        if inline_keys is not None:
            arr_keys = inline_keys
        elif arr_name in local_arrs:
            arr_keys = local_arrs[arr_name]
        elif const_arrays and arr_name in const_arrays:
            arr_keys = tuple(_STR_LIT_RE.findall(const_arrays[arr_name]))
        else:
            continue
        if not arr_keys:
            continue
        for obj_expr in objs:
            if obj_expr in ivars:
                exc = ivars[obj_expr] if is_map else _EMPTY_EXC
                for p in arr_keys:
                    if p not in exc:
                        found.add(p)
                break
    return found


def _headless_stub(handler: str) -> bool:
    """Recognize the legacy hard-coded replies in the reachable dispatcher."""
    if "unavailable on headless" in handler and _HEADLESS_STUB_1.search(handler):
        return True
    # The old permissions handler discarded its arguments and never checked the OS.
    if "This station is not a Mac; macOS Helper permissions do not apply." in handler:
        return bool(_HEADLESS_STUB_2.search(handler))
    return False


_NODE_TOOLS_CACHE: dict[Path, list[dict[str, Any]]] = {}
_PION_SIDES_CACHE: dict[Path, dict[str, Any]] = {}


def audit_mcp_tools(repo: Path, overrides: dict[str, str] | None = None, only_tools: set[str] | None = None) -> dict[str, Any]:
    node = _NODE_TOOLS_CACHE.get(repo)
    if node is None:
        node = node_tools_of([(rel(repo, p), read_text(p)) for p in ts_prod_files(repo, "station/src")])
        _NODE_TOOLS_CACHE[repo] = node
    if only_tools is not None:
        node = [t for t in node if t["name"] in only_tools]
    side = _PION_SIDES_CACHE.get(repo)
    if side is None:
        side = _pion_mcp_sides(repo)
        _PION_SIDES_CACHE[repo] = side
    hidx = _handler_index(repo, overrides=overrides)
    everywhere = hidx["everywhere"]
    rows: list[dict[str, Any]] = []
    for t in node:
        name = t["name"]
        bodies = side["arms"].get(name, [])
        is_exposed = name in side["exposed"]
        is_hidden = name in side["hidden"]
        is_dispatched = bool(bodies)
        handler, proven_set = _reach(name, bodies, hidx) if bodies else ("", set())

        def proven(p: str) -> bool:
            return p in proven_set

        # (named in the tool's own handler chain; else only somewhere else among the handlers, e.g. read by an actor the
        # arguments are sent to: not proven taken up, kept apart from what no handler names at all)
        elsewhere = [p for p in t["params"] if not proven(p) and f'"{p}"' in everywhere]
        ignored = [p for p in t["params"] if not proven(p) and f'"{p}"' not in everywhere]
        if not is_dispatched:
            status = "exposed_not_dispatched" if is_exposed else "missing"
        elif not is_exposed and not is_hidden:
            status = "dispatched_not_exposed"
        elif _headless_stub(handler):
            status = "stubbed"
        elif ignored:
            status = "params_ignored"
        elif elsewhere:
            status = "params_unproven"
        else:
            status = "covered"
        rows.append({**t, "exposed_in_mcp_list": is_exposed, "hidden_on_purpose": is_hidden, "dispatched_in_mcp_call": is_dispatched,
                     "param_scan": "handler_and_its_calls", "ignored_params": ignored, "params_named_only_elsewhere": elsewhere, "status": status})
    counts = {s: sum(1 for r in rows if r["status"] == s) for s in STATUSES}
    return {
        "total_node_tools": len(rows),
        "total_node_params": sum(len(r["params"]) for r in rows),
        "tools_without_properties": sorted(r["name"] for r in rows if not r["schema_has_properties"]),
        "hidden_on_purpose": sorted(r["name"] for r in rows if r["hidden_on_purpose"]),
        **{f"{k}_count": v for k, v in counts.items()},
        "tools": rows,
    }


STATUSES = ("covered", "params_unproven", "params_ignored", "stubbed", "dispatched_not_exposed", "exposed_not_dispatched", "missing")


def tool_row(report_e: dict[str, Any], name: str) -> dict[str, Any] | None:
    for r in report_e["tools"]:
        if r["name"] == name:
            return r
    return None
