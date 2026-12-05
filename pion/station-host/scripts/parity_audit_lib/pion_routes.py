"""Every HTTP route the Pion station answers, door by door, read from its dispatch code.

Registered doors: `routes.add/pattern("M", "/p", …)`, `routes.get/post/put/delete("/p", …)`, `routes.prefix[_any]` in
any production file. `/admin-api/…` is the local admin door (Node has none: its loopback refuses the admin API),
`/parts/…` the launcher's, anything else the agents', status and loopback doors.

Member door (`stillfail/admin/1`): traced strictly from the true member-door entry points (`Plane::member_ask` in
`host_mesh/src/member.pion` and the `members_in.try_take()` loop in `host_sessions/src/actor.pion`), never by
treating arbitrary helpers accepting `MemberAsk` or `Viewer` as independent roots. Statements are walked in order so
front-door refusals dominate downstream helpers while narrow refusals preserve wildcard siblings; calls resolve by
fully-qualified `(package, fn_or_Type::method)` only, never by unqualified short name across unrelated modules."""

from __future__ import annotations

import collections
import re
from pathlib import Path
from typing import Any

from .common import PionFn, blank_comments, blank_strings, line_of, match_close, pion_functions, pion_prod_files, read_text, rel
from .pion_calls import CALL_RE, JOB_CTOR_RE, PionIndex, call_args
from .pion_cond import Cons, Scope, _split_top, _strip_parens, and_all, cons_of, is_excluded, resolve_path, split_segs
from .regex_paths import canonical

# Async job/queue hop where `Grant(Member(...))` is dispatched by the wait pool to `VaultRuns::run` (which then calls
# `self.door.member(...)` -> `VaultDoor::member_with` -> `VaultDoor::route_with` -> `plain_route`). Verified against
# the caller's code and invoked at that branch; never bypasses `VaultRuns::run`.
MOUNTS: list[dict[str, Any]] = [
    {
        "fn": "VaultRuns::run",
        "pkg": "host_sessions",
        "file": "pion/station-host/host_sessions/src/vault_mcp.pion",
        "prefix": "/vault",
        "methods": None,
        "strip": "",
        "trigger": "Grant(Member(",
        "evidence": ("pion/station-host/host_sessions/src/members.pion", ['if path.starts_with("/vault/")', "path.slice(6,path.length())"]),
    },
]

_ANSWERING = re.compile(r"->\s*(?:Option\[)*\s*(?:host_http::Reply|\(Int,\s*String\)|Route|SettingsResult|Unit)(?!\w)")
_MEMBER_SIG = re.compile(r"\bMemberAsk\b|\bViewer\b")
_REFUSAL = re.compile(
    r"^\s*(?:return\s+)?(?:None|Some\(\s*None\s*\)|(?:Some\(\s*)*(?:said|said_json|no|json_error|refuse|lock_said)\(\s*4\d\d"
    r"|(?:Some\(\s*)*host_http::Reply::\{\s*status\s*:\s*4\d\d|(?:Some\(\s*)*\(\s*4\d\d\s*,|Route::(?:Not|Missing|Refuse)\b)"
)
_DIRECT_ANSWER = re.compile(r"\b(?:reply|said|answer|answer_headers|stream|pool\.submit|Ok|Some|Route::)\s*\(")
_QUEUE_PUT_RE = re.compile(r"\bqueue\.put\s*\(")

_REG = re.compile(r'\broutes\.(add|pattern|get|post|put|delete|prefix|prefix_any)\(\s*(?:"([A-Z]+)"\s*,\s*)?"([^"]+)"')
PION_DOORS = {"Agents": "agents", "Admin": "loopback", "LocalStatus": "status_socket"}

_REAL_MESH_ENTRY = "pion/station-host/host_mesh/src/member.pion"
_REAL_HUB_ENTRY = "pion/station-host/host_mesh/src/hub_member.pion"
_REAL_ACTOR_ENTRY = "pion/station-host/host_sessions/src/actor.pion"


def _route(door: str, method: str, path: str, file: str, line: int, how: str, stub: bool) -> dict[str, Any]:
    return {"door": door, "method": method, "path": path, "canonical": canonical(method, path), "file": file, "line": line, "how": how, "is_501": stub}


# ---------------------------------------------------------------------------------------------------------------------
# Registrations
# ---------------------------------------------------------------------------------------------------------------------

def _wiring(files: list[tuple[str, str]]) -> tuple[dict[str, set[str]], dict[str, set[str]]]:
    fn_doors: dict[str, set[str]] = collections.defaultdict(set)
    common: dict[str, set[str]] = collections.defaultdict(set)
    for f, raw in files:
        if "host_http::serve_routes(" not in raw or "host_http::Door::" not in raw:
            continue
        clean = blank_comments(raw, ts=False)
        for lm in re.finditer(r"for\s+i\s+in\s+0\.\.<(\d+)\s*\{", clean):
            loop = clean[lm.end() - 1:match_close(clean, lm.end() - 1)]
            if "serve_routes(" not in loop:
                continue
            n = int(lm.group(1))
            dm = re.search(r"let\s*\(\s*fd\s*,\s*door\s*\)\s*=\s*(.+)", loop)
            doors = re.findall(r"host_http::Door::(\w+)", dm.group(1)) if dm else []
            if len(doors) != n:
                raise SystemExit(f"parity_audit: {f} serves {n} doors but names {doors}")
            for im in re.finditer(r"(?m)^[ \t]*if\s+(.+?)\s*\{\s*$", loop):
                cond = im.group(1)
                if not re.search(r"\bi\s*==", cond):
                    continue
                b = im.end() - 1
                block = loop[b:match_close(loop, b)]
                which = set()
                for i in range(n):
                    expr = re.sub(r"\bi\s*==\s*(\d+)", lambda x: "True" if int(x.group(1)) == i else "False", cond)
                    expr = re.sub(r"\b(?!True\b|False\b)[a-z_]\w*\b", "True", expr).replace("&&", " and ").replace("||", " or ").replace("!", " not ")
                    try:
                        if eval(expr, {"__builtins__": {}}):  # noqa: S307
                            which.add(PION_DOORS.get(doors[i], doors[i]))
                    except SyntaxError:
                        which |= {PION_DOORS.get(d, d) for d in doors}
                for cm in re.finditer(r"(?:\b[\w]+::)?(\w+)\([^()]*\broutes\b", block):
                    fn_doors[cm.group(1)] |= which
    for f, raw in files:
        if "pub fn serve_routes(" not in raw:
            continue
        clean = blank_comments(raw, ts=False)
        fm = re.search(r"pub fn serve_routes\(", clean)
        b = clean.index("{", match_close(clean, fm.end() - 1))
        body = clean[b:match_close(clean, b)]
        mm = re.search(r"match\s+door\s*\{", body)
        arms_txt = body[mm.start():match_close(body, mm.end() - 1)] if mm else ""
        for r in _REG.finditer(body):
            if arms_txt and mm.start() <= r.start() < mm.start() + len(arms_txt):
                arm = re.findall(r"(\w+)\s*=>[^\n]*$", body[:r.end()].rsplit("\n", 1)[-1] + body[r.end():].split("\n", 1)[0])
                for d in arm:
                    common[r.group(3)].add(PION_DOORS.get(d, d))
            else:
                common[r.group(3)] |= set(PION_DOORS.values())
    return fn_doors, common


def registered_routes(repo: Path) -> list[dict[str, Any]]:
    files = [(rel(repo, p), read_text(p)) for p in pion_prod_files(repo)]
    fn_doors, common = _wiring(files)
    calls: dict[str, set[str]] = collections.defaultdict(set)
    reg_fns: dict[str, list[tuple[str, PionFn]]] = collections.defaultdict(list)
    for f, raw in files:
        if "routes" not in raw:
            continue
        for fn in pion_functions(f, raw):
            if "routes" not in fn.sig:
                continue
            reg_fns[fn.short].append((f, fn))
            for cm in re.finditer(r"(?:\b[\w]+::|\.)?(\w+)\([^()]*\broutes\b", fn.body):
                calls[fn.short].add(cm.group(1))
    changed = True
    while changed:
        changed = False
        for caller, callees in calls.items():
            for c in callees:
                if fn_doors.get(caller) and not fn_doors[caller] <= fn_doors[c]:
                    fn_doors[c] |= fn_doors[caller]
                    changed = True
    out: list[dict[str, Any]] = []
    for name in sorted(reg_fns):
        for f, fn in reg_fns[name]:
            for m in _REG.finditer(fn.body):
                kind, meth, path = m.group(1), m.group(2), m.group(3)
                at = m.start()
                call = fn.body[at:match_close(fn.body, fn.body.index("(", at))]
                stub = bool(re.search(r"\b501\b", call))
                methods = [meth] if meth else ["*"] if kind.startswith("prefix") else [kind.upper()] if kind in ("get", "post", "put", "delete") else ["POST"]
                local_admin = path.startswith("/admin-api/") or path == "/admin-api"
                doors = ["local_admin"] if local_admin else ["parts"] if path.startswith("/parts/") else sorted(common.get(path) if name == "serve_routes" else fn_doors.get(name, set())) or ["unwired"]
                shown = path[len("/admin-api"):] if local_admin else path
                paths = [shown, shown.rstrip("/") + "/*"] if kind.startswith("prefix") else [shown]
                for door in doors:
                    for mm in methods:
                        for pp in paths:
                            out.append(_route(door, mm, pp, f, line_of(fn.text, fn.body_at + at), "registered", stub))
    return out


# ---------------------------------------------------------------------------------------------------------------------
# The member door's dispatch walker
# ---------------------------------------------------------------------------------------------------------------------

def _scope_of(fn: PionFn, predicates: dict[str, tuple[list[str], str]], prefix: str) -> Scope:
    sc = Scope(predicates=predicates, path_prefix=prefix)
    body = fn.body
    for m in re.finditer(r"\blet\s+(?:mut\s+)?(\w+)\s*=\s*(?:[\w.]+)\.split\(\s*\"/\"\s*\)", body):
        sc.parts[m.group(1)] = 1
    for m in re.finditer(r"\blet\s+(\w+)\s*=\s*split_ascii\(\s*\w+\s*,\s*47\s*\)", body):
        sc.parts[m.group(1)] = 1
    for m in re.finditer(r"\bfor\s+(\w+)\s+in\s+[\w.]+\.split\(\s*\"/\"\s*\)\s*\{\s*if\s+\1\s*!=\s*\"\"\s*\{\s*(\w+)\.push\(\s*\1\s*\)", body):
        sc.parts[m.group(2)] = 0
    if "parts : Array[String]" in fn.sig and "parts" not in sc.parts:
        sc.parts["parts"] = 1
    for m in re.finditer(r"\blet\s+(\w+)\s*=\s*(\w+)\[(\d+)\]\s*$", body, re.M):
        if m.group(2) in sc.parts:
            sc.aliases[m.group(1)] = (m.group(2), int(m.group(3)))
    for m in re.finditer(r"\blet\s+(\w+)\s*=\s*(\w+)\.length\(\)\s*$", body, re.M):
        sc.lengths[m.group(1)] = m.group(2)
    for m in re.finditer(r"\blet\s+(\w+)\s*=\s*if\s+(.+?)\s*\{[^{}]*\}\s*else\s*\{\s*\"\"\s*\}", body):
        sc.cond_vars[m.group(1)] = m.group(2)
    return sc


def _delegation_adjust(args: str, ctx: list[Cons], cur_prefix: str, cur_strip: str) -> tuple[str, str, bool]:
    """Infer path prefix or strip transformation from a call's arguments (never hardcoded route names).
    Returns `(prefix, strip, reset_rel_path)`."""
    strip = cur_strip
    prefix = cur_prefix
    reset = False
    am = re.search(r'"(/[a-z0-9/_-]+)"\s*\+\s*(?:path|api|route|rest)\b', args)
    if am:
        strip = am.group(1)
        reset = True
    sm = re.search(r"\b(?:path|api|route|rest)\.slice\(\s*(\d+)\s*,", args)
    if sm:
        n = int(sm.group(1))
        for c in ctx:
            if c.prefix:
                joined = "/" + "/".join(c.prefix)
                if len(joined) == n or len(joined) + 1 == n:
                    prefix = joined
                    reset = True
                    break
    return prefix, strip, reset


def _apply_early_return(ctx: list[Cons], cond: str, scope: Scope) -> list[Cons]:
    """Update `ctx` after an early-return `if cond { return ... }` without DNF blowup:
    narrow directly on single-conjunction or positive-constraint negations, and attach non-opaque positive guards to
    `excluded` so unconditional refusals dominate downstream helpers while narrow refusals preserve wildcard siblings."""
    pos = cons_of(cond, scope)
    neg = cons_of(cond, scope, neg=True)
    if not neg:
        return []
    ex = tuple(p for p in pos if not p.opaque)
    if len(neg) == 1 and not neg[0].opaque:
        out = and_all(ctx, neg)
    elif len(neg) <= 4 and all(
        not nc.opaque and (
            nc.path is not None or nc.prefix or nc.suffix or nc.segs or nc.length is not None
            or (nc.methods is not None and len(nc.methods) <= 3)
        )
        for nc in neg
    ) and len(ctx) * len(neg) <= 64:
        out = and_all(ctx, neg)
    else:
        out = ctx
    return [c.with_excluded(ex) for c in out] if ex else out


class _Walker:
    def __init__(self, idx: PionIndex, fn: PionFn, scope: Scope, strip: str,
                 emit, emit_unk, delegate, deliver_queue, counts,
                 mounts_by_trigger: dict[str, dict[str, Any]],
                 stack: frozenset[tuple[str, str]]) -> None:
        self.idx = idx
        self.pkg = idx.pkg_of_file[fn.file]
        self.fn = fn
        self.scope = scope
        self.strip = strip
        self.emit = emit
        self.emit_unk = emit_unk
        self.delegate = delegate
        self.deliver_queue = deliver_queue
        self.counts = counts
        self.mounts_by_trigger = mounts_by_trigger
        self.stack = stack
        self._has_member_note = "MemberNote::Asked" in fn.body

    def statements(self, text: str):
        i, n = 0, len(text)
        while i < n:
            while i < n and text[i] in " \t\r\n;":
                i += 1
            if i >= n:
                break
            j, depth = i, 0
            while j < n:
                ch = text[j]
                if ch == '"':
                    j += 1
                    while j < n and text[j] != '"':
                        j += 2 if text[j] == "\\" else 1
                elif ch in "([{":
                    depth += 1
                elif ch in ")]}":
                    depth -= 1
                elif ch in "\n;" and depth <= 0:
                    rest = text[j:].lstrip()
                    if not rest.startswith("else") and not rest.startswith("|"):
                        break
                j += 1
            yield i, j
            i = j + 1

    def walk(self, text: str, base: int, ctx: list[Cons], vtypes: dict[str, tuple[str, str]]) -> list[Cons]:
        local_vt = dict(vtypes)
        for s, e in self.statements(text):
            if not ctx:
                return ctx
            stmt = text[s:e]
            st = stmt.lstrip()
            if st.startswith("if "):
                ctx = self.if_chain(stmt, base + s, ctx, local_vt)
            elif _match_head(st):
                ctx = self.match_stmt(stmt, base + s, ctx, local_vt)
            else:
                self._trace_calls(stmt, base + s, ctx, local_vt)
                local_vt = self.idx.update_vtypes_for_stmt(self.pkg, stmt, local_vt)
        return ctx

    def _trace_calls(self, text: str, at: int, ctx: list[Cons], vtypes: dict[str, tuple[str, str]]) -> int:
        """Follow direct fully-qualified calls, async job constructors (`JobType::{...}` -> `JobType::run`),
        verified mounts, and `MemberNote::Asked` queue edges on string-stripped code tokens."""
        code = blank_strings(text)
        emitted = 0
        if self._has_member_note and _QUEUE_PUT_RE.search(code):
            self.deliver_queue(ctx)
        for trig, m in self.mounts_by_trigger.items():
            if trig in code:
                emitted += self.delegate((m["pkg"], m["fn"]), ctx, m["prefix"], m["strip"], True, m["methods"], self.stack)
        for jm in JOB_CTOR_RE.finditer(code):
            jpkg = jm.group(1) or self.pkg
            jkey = (jpkg, f"{jm.group(2)}::run")
            if jkey in self.idx.by_qname and jkey not in self.stack:
                emitted += self.delegate(jkey, ctx, self.scope.path_prefix, self.strip, False, None, self.stack)
        for cm in CALL_RE.finditer(code):
            qpkg, qfn, recv, meth, bare = cm.group(1), cm.group(2), cm.group(3), cm.group(4), cm.group(5)
            key = self.idx.resolve_call(self.pkg, vtypes, cm)
            if key in self.stack:
                continue
            args = call_args(text, cm.end() - 1)
            if not re.search(r"\b(?:ask|path|api|route|rest|parts|method|viewer|call|m)\b", blank_strings(args)):
                continue
            if key is None:
                cname = f"{qpkg}::{qfn}" if qpkg else (f"{recv}.{meth}" if recv else (bare or ""))
                # Ignore known non-dispatch helpers/constructors/methods on primitive or std types.
                if bare and bare in ("path_of", "host_http", "reply", "said", "said_json", "no", "json_error", "refuse", "lock_said", "answered_now", "member_refused", "reads_posted", "unseen", "own_mark", "url_decode", "split_ascii", "hub_route_path", "member_path_allowed", "member_batch_read", "decides_request"):
                    continue
                if recv and (recv in ("path", "api", "route", "rest", "ask", "self.members", "queue", "door", "frame", "stream", "parts", "pool", "self.pool") or meth in ("answer", "answer_headers", "stream", "more", "told", "submit", "put", "try_take", "try_send", "send", "member_reply", "member_once", "member_gone", "hub_reset", "hub_result", "hub_send_frame", "read_only", "manages", "token", "json", "open", "gone", "tell", "changed")):
                    continue
                if qpkg in ("base_codec", "http", "sql_db", "host_http", "host_mesh", "host_upkeep", "host_connects", "host_runtime", "station_common", "station_mesh", "station_ops", "station_sys", "crypto", "json"):
                    continue
                if not cname:
                    continue
                # Fail-closed: an unresolvable handler call taking routing args is recorded in `unresolved`.
                paths = [self._finish_path(p) for c in ctx for one in split_segs(c) for p in [resolve_path(one)] if p is not None]
                self.emit_unk(self.fn, at + cm.start(), paths[0] if paths else "*", f"unresolved call {cname}")
                continue
            prefix, strip, reset = _delegation_adjust(args, ctx, self.scope.path_prefix, self.strip)
            emitted += self.delegate(key, ctx, prefix, strip, reset, None, self.stack)
        return emitted

    def if_chain(self, stmt: str, at: int, ctx: list[Cons], vtypes: dict[str, tuple[str, str]]) -> list[Cons]:
        pos = 0
        rem = ctx
        conds: list[str] = []
        last_block = ""
        while True:
            m = re.match(r"\s*(?:else\s+)?if\s+", stmt[pos:])
            if not m:
                break
            cstart = pos + m.end()
            brace = _open_brace(stmt, cstart)
            if brace < 0:
                return ctx
            cond = stmt[cstart:brace]
            end = match_close(stmt, brace)
            block = stmt[brace + 1:end - 1]
            last_block = block
            if cond.lstrip().startswith("let "):
                self._trace_calls(cond, at + cstart, rem, vtypes)
                child_vt = dict(vtypes)
                lm = re.match(r"\s*let\s+Some\(\s*([a-z_]\w*)\s*\)\s*=\s*([a-z_]\w*)", cond)
                if lm and lm.group(2) in vtypes:
                    child_vt[lm.group(1)] = vtypes[lm.group(2)]
                self.walk(block, at + brace + 1, rem, child_vt)
                pos = end
                if not re.match(r"\s*else\b", stmt[pos:]):
                    break
                continue
            self._trace_calls(cond, at + cstart, rem, vtypes)
            branch = and_all(rem, cons_of(cond, self.scope))
            self.branch(branch, block, at + brace + 1, "if", dict(vtypes))
            rem = _apply_early_return(rem, cond, self.scope)
            conds.append(cond)
            pos = end
            em = re.match(r"\s*else\s*\{", stmt[pos:])
            if em:
                b2 = pos + em.end() - 1
                self.branch(rem, stmt[b2 + 1:match_close(stmt, b2) - 1], at + b2 + 1, "else", dict(vtypes))
                return ctx
            if not re.match(r"\s*else\s+if\b", stmt[pos:]):
                break
        if len(conds) == 1 and _returns_or_continues(last_block):
            return rem
        return ctx

    def match_stmt(self, stmt: str, at: int, ctx: list[Cons], vtypes: dict[str, tuple[str, str]]) -> list[Cons]:
        mm = re.search(r"\bmatch\s+", stmt)
        brace = _open_brace(stmt, mm.end())
        if brace < 0:
            return ctx
        subject = stmt[mm.end():brace].strip()
        self._trace_calls(subject, at + mm.end(), ctx, vtypes)
        body_end = match_close(stmt, brace)
        arms = _arms(stmt[brace + 1:body_end - 1])
        binding = bool(re.match(r"\s*let\b", stmt))
        kept: list[Cons] = []
        taken: list[Cons] = []
        for pat, guard, arm_body, off in arms:
            if pat.strip() == "_":
                if binding and _returns_or_continues(arm_body):
                    continue
                rest = [c.with_excluded(tuple(t for t in taken if not t.opaque)) for c in ctx] if taken else ctx
                self.branch(rest, arm_body, at + brace + 1 + off, "match_default", dict(vtypes))
                continue
            pc = self.pattern_cons(subject, pat)
            if pc is None:
                self.walk(arm_body, at + brace + 1 + off, ctx, dict(vtypes))
                continue
            branch = and_all(ctx, pc)
            if guard:
                branch = and_all(branch, cons_of(guard, self.scope))
            taken.extend(branch)
            if binding:
                if not _returns_or_continues(arm_body):
                    kept.extend(branch)
                self.branch(branch, arm_body, at + brace + 1 + off, "match_binding", dict(vtypes))
            else:
                self.branch(branch, arm_body, at + brace + 1 + off, "match", dict(vtypes))
        if binding and kept and any(p.strip() == "_" and _returns_or_continues(b) for p, _, b, _ in arms):
            return kept
        return ctx

    def pattern_cons(self, subject: str, pat: str) -> list[Cons] | None:
        subs = [x.strip() for x in _split_top(_strip_parens(subject), ",")]
        out: list[Cons] = []
        for alt in _split_top(pat, "|"):
            alt = alt.strip()
            vals = [x.strip() for x in _split_top(_strip_parens(alt), ",")]
            if len(vals) != len(subs):
                return None
            expr = []
            for sub, val in zip(subs, vals):
                if val == "_":
                    continue
                if re.fullmatch(r"-?\d+", val) or re.fullmatch(r'"(?:\\.|[^"\\])*"', val):
                    expr.append(f"{sub} == {val}")
                else:
                    return None
            out.extend(cons_of(" && ".join(expr) if expr else "true", self.scope))
        return out

    def refuses(self, block: str) -> bool:
        stmts = list(self.statements(block))
        if not stmts:
            return False
        last = block[stmts[-1][0]:stmts[-1][1]].strip()
        if not _REFUSAL.match(last):
            return False
        return all(_REFUSAL.match(_expr_at(block, m.start())) for m in re.finditer(r"\breturn\b", block))

    def _finish_path(self, path: str) -> str:
        if self.strip and (path == self.strip or path.startswith(self.strip + "/")):
            path = path[len(self.strip):] or "/"
        if self.scope.path_prefix and not (path == self.scope.path_prefix or path.startswith(self.scope.path_prefix + "/")):
            path = (self.scope.path_prefix + (path if path.startswith("/") else "/" + path)).rstrip("/") or "/"
        return path

    def emit_only(self, ctx: list[Cons], at: int, how: str) -> None:
        for c in ctx:
            if c.methods is None or len(c.methods) > 3:
                continue
            for one in split_segs(c):
                path = resolve_path(one)
                if path is None:
                    continue
                path = self._finish_path(path)
                for m in sorted(c.methods):
                    probe = Cons(methods=frozenset({m}), path=path if ":p" not in path else None,
                                 prefix=one.prefix, suffix=one.suffix, length=one.length,
                                 min_length=one.min_length, segs=one.segs, excluded=one.excluded)
                    if is_excluded(probe):
                        continue
                    self.emit(m, path, self.fn, at, how, False)

    def branch(self, ctx: list[Cons], block: str, at: int, how: str, vtypes: dict[str, tuple[str, str]]) -> None:
        if not ctx:
            return
        refusal = self.refuses(block)
        stub = bool(re.search(r"\b501\b", blank_strings(block)))
        before_r, before_u = self.counts()
        end = self.walk(block, at, ctx, vtypes) if not refusal else ctx
        after_r, after_u = self.counts()
        delegated = after_r - before_r
        new_unk = after_u - before_u
        if not refusal:
            has_answer = bool(_DIRECT_ANSWER.search(blank_strings(block)))
            for c in ctx:
                for one in split_segs(c):
                    path = resolve_path(one)
                    if path is None:
                        continue
                    path = self._finish_path(path)
                    methods = one.methods
                    if methods is None:
                        if delegated > 0 or new_unk > 0:
                            continue
                        self.emit(None, path, self.fn, at, how, stub)
                        continue
                    if new_unk > 0 and delegated == 0 and not has_answer:
                        continue
                    for m in sorted(methods):
                        probe = Cons(methods=frozenset({m}), path=path if ":p" not in path else None,
                                     prefix=one.prefix, suffix=one.suffix, length=one.length,
                                     min_length=one.min_length, segs=one.segs, excluded=one.excluded)
                        if is_excluded(probe):
                            continue
                        self.emit(m, path, self.fn, at, how, stub)
        if end != ctx and not refusal:
            stmts = list(self.statements(block))
            last = block[stmts[-1][0]:stmts[-1][1]].lstrip() if stmts else ""
            if last and not _match_head(last) and not last.startswith("if "):
                self.emit_only(end, at + len(block), how + "_fallthrough")


def _expr_at(text: str, at: int) -> str:
    depth, i = 0, at
    while i < len(text):
        ch = text[i]
        if ch == '"':
            i += 1
            while i < len(text) and text[i] != '"':
                i += 2 if text[i] == "\\" else 1
        elif ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
            if depth < 0:
                break
        elif ch in "\n;" and depth <= 0:
            break
        i += 1
    return text[at:i]


def _match_head(st: str) -> bool:
    return bool(re.match(r"(?:let\s+(?:mut\s+)?[\w()\s,]+(?::[^=]+)?=\s*)?match\s+", st))


def _open_brace(s: str, start: int) -> int:
    depth, i = 0, start
    while i < len(s):
        ch = s[i]
        if ch == '"':
            i += 1
            while i < len(s) and s[i] != '"':
                i += 2 if s[i] == "\\" else 1
        elif ch in "([":
            depth += 1
        elif ch in ")]":
            depth -= 1
        elif ch == "{" and depth == 0:
            if s[i - 2:i] == "::":
                i = match_close(s, i)
                continue
            return i
        i += 1
    return -1


def _returns_or_continues(block: str) -> bool:
    text = block.strip()
    starts = [0]
    depth, i = 0, 0
    while i < len(text):
        ch = text[i]
        if ch == '"':
            i += 1
            while i < len(text) and text[i] != '"':
                i += 2 if text[i] == "\\" else 1
        elif ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
        elif ch in "\n;" and depth <= 0:
            starts.append(i + 1)
        i += 1
    last = next((text[k:].lstrip() for k in reversed(starts) if text[k:].strip()), "")
    return last.startswith("return") or last == "continue" or last.startswith("continue ")


def _arms(body: str) -> list[tuple[str, str | None, str, int]]:
    out = []
    i, n = 0, len(body)
    while i < n:
        while i < n and body[i] in " \t\r\n":
            i += 1
        if i >= n:
            break
        arrow = _find_top(body, "=>", i)
        if arrow < 0:
            break
        pat, guard = _split_top_if(body[i:arrow])
        j = arrow + 2
        while j < n and body[j] in " \t":
            j += 1
        if j < n and body[j] == "{":
            end = match_close(body, j)
            arm, off = body[j + 1:end - 1], j + 1
            i = end
        else:
            k, depth = j, 0
            while k < n:
                ch = body[k]
                if ch == '"':
                    k += 1
                    while k < n and body[k] != '"':
                        k += 2 if body[k] == "\\" else 1
                elif ch in "([{":
                    depth += 1
                elif ch in ")]}":
                    depth -= 1
                elif ch in "\n;" and depth <= 0:
                    break
                k += 1
            arm, off = body[j:k], j
            i = k + 1
        out.append((pat.strip(), guard, arm, off))
    return out


def _find_top(s: str, tok: str, start: int) -> int:
    depth, i = 0, start
    while i < len(s):
        ch = s[i]
        if ch == '"':
            i += 1
            while i < len(s) and s[i] != '"':
                i += 2 if s[i] == "\\" else 1
        elif ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
        elif depth == 0 and s.startswith(tok, i):
            return i
        i += 1
    return -1


def _split_top_if(head: str) -> tuple[str, str | None]:
    k = _find_top(head, " if ", 0)
    return (head, None) if k < 0 else (head[:k], head[k + 4:])


def _loose(needle: str) -> re.Pattern[str]:
    toks = re.findall(r'"(?:\\.|[^"\\])*"|\w+|[^\w\s]', needle)
    return re.compile(r"\s*".join(re.escape(t) for t in toks))


def member_routes(repo: Path) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    for m in MOUNTS:
        ev_file, needles = m["evidence"]
        ev = read_text(repo / ev_file) if (repo / ev_file).is_file() else ""
        for needle in needles:
            if not _loose(needle).search(ev):
                raise SystemExit(f"parity_audit: mount {m['fn']} is not where {ev_file} hands it (missing {needle!r})")
    return member_routes_of([(rel(repo, p), read_text(p)) for p in pion_prod_files(repo)], MOUNTS)


def _actor_member_loop(fn: PionFn) -> tuple[str, int] | None:
    """Locate the `while true { ... members_in.try_take() ... }` block inside the sessions actor."""
    pos = fn.body.find("members_in.try_take()")
    if pos < 0:
        return None
    wpos = fn.body.rfind("while true", 0, pos)
    if wpos < 0:
        return None
    brace = fn.body.find("{", wpos)
    if brace < 0:
        return None
    end = match_close(fn.body, brace)
    return fn.body[brace + 1:end - 1], brace + 1


def member_routes_of(files: list[tuple[str, str]], mounts: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """The member door's routes traced strictly from its true top-level ingress entry points."""
    idx = PionIndex(files)
    routes: list[dict[str, Any]] = []
    unresolved: list[dict[str, Any]] = []
    mounts_by_trigger = {m["trigger"]: m for m in mounts if "trigger" in m}
    delivered_actor_ctxs: set[tuple[Cons, ...]] = set()

    def emit(method: str | None, path: str, fn: PionFn, at: int, how: str, stub: bool) -> None:
        line = line_of(fn.text, fn.body_at + at)
        if method is None:
            unresolved.append({"file": fn.file, "line": line, "fn": fn.name, "path": path, "why": "no method named"})
            return
        routes.append(_route("member", method, path, fn.file, line, how, stub))

    def emit_unk(fn: PionFn, at: int, path: str, why: str) -> None:
        unresolved.append({"file": fn.file, "line": line_of(fn.text, fn.body_at + at), "fn": fn.name, "path": path, "why": why})

    def walk_fn(fn: PionFn, ctx: list[Cons], prefix: str, strip: str, stack: frozenset[tuple[str, str]],
                body_override: tuple[str, int] | None = None,
                vtypes_override: dict[str, tuple[str, str]] | None = None) -> int:
        pkg = idx.pkg_of_file[fn.file]
        key = (pkg, fn.name)
        if key in stack:
            return 0
        next_stack = stack | {key}
        before = len(routes)
        preds = idx.predicates_by_pkg.get(pkg, {})
        scope = _scope_of(fn, preds, prefix)
        vtypes = dict(vtypes_override) if vtypes_override is not None else idx.param_types(fn)
        walker = _Walker(idx, fn, scope, strip, emit, emit_unk, delegate, deliver_queue,
                         lambda: (len(routes), len(unresolved)), mounts_by_trigger, next_stack)
        text, base = body_override if body_override is not None else (fn.body, 0)
        end = walker.walk(text, base, ctx, vtypes)
        stmts = list(walker.statements(text))
        last = text[stmts[-1][0]:stmts[-1][1]].lstrip() if stmts else ""
        if end != ctx and not _match_head(last) and not last.startswith("if "):
            walker.emit_only(end, base + len(text), "fallthrough")
        return len(routes) - before

    def deliver_queue(ctx: list[Cons]) -> None:
        """Follow the real `MemberNote::Asked` queue edge from mesh/hub ingress into the sessions actor loop."""
        sig = tuple(ctx)
        if not sig or sig in delivered_actor_ctxs:
            return
        delivered_actor_ctxs.add(sig)
        for fn in idx.by_file.get(_REAL_ACTOR_ENTRY, []):
            loop = _actor_member_loop(fn)
            if loop is None:
                continue
            pkg = idx.pkg_of_file[fn.file]
            vt = idx.param_types(fn)
            pre = fn.body[:loop[1]]
            for lm in re.finditer(r"^\s*let\s+(?:mut\s+)?([a-z_]\w*)\s*(?::\s*([^=\n]+))?=\s*([^\n;]+)", pre, re.M):
                vt = idx.update_vtypes_for_stmt(pkg, lm.group(0), vt)
            walk_fn(fn, ctx, "", "", frozenset(), body_override=loop, vtypes_override=vt)

    def delegate(key: tuple[str, str], ctx: list[Cons], prefix: str, strip: str, reset_rel: bool,
                 fixed_methods: frozenset[str] | None, stack: frozenset[tuple[str, str]]) -> int:
        if key in stack or key not in idx.by_qname:
            return 0
        if reset_rel:
            sub_ctx = [Cons(methods=fixed_methods or c.methods, excluded=c.excluded) for c in ctx]
        else:
            sub_ctx = [Cons(methods=fixed_methods, excluded=c.excluded) for c in ctx] if fixed_methods else ctx
        total = 0
        for callee in idx.by_qname[key]:
            total += walk_fn(callee, sub_ctx, prefix, strip, stack)
        return total

    # True top-level ingress entry points: ONLY `Plane::member_ask` and `Plane::hub_use_body` when mesh/hub ingress
    # files are present (the sessions actor is reached strictly through their `MemberNote::Asked` queue edges).
    # In synthetic fixtures without those files, ONLY in-degree-0 answering functions taking MemberAsk/Viewer are roots.
    file_set = set(idx.by_file)
    real_mode = bool({_REAL_MESH_ENTRY, _REAL_HUB_ENTRY} & file_set)
    if real_mode:
        for qkey in (("host_mesh", "Plane::member_ask"), ("host_mesh", "Plane::hub_use_body")):
            for fn in idx.by_qname.get(qkey, []):
                walk_fn(fn, [Cons()], "", "", frozenset())
    else:
        called: set[tuple[str, str]] = set()
        for f, fns in idx.by_file.items():
            pkg = idx.pkg_of_file[f]
            for fn in fns:
                vt = idx.var_types(fn)
                for cm in CALL_RE.finditer(blank_strings(fn.body)):
                    tgt = idx.resolve_call(pkg, vt, cm)
                    if tgt is not None:
                        called.add(tgt)
        for f in sorted(idx.by_file):
            pkg = idx.pkg_of_file[f]
            for fn in idx.by_file[f]:
                if (pkg, fn.name) in called:
                    continue
                if _MEMBER_SIG.search(fn.sig) and _ANSWERING.search(fn.sig):
                    walk_fn(fn, [Cons()], "", "", frozenset())

    return routes, unresolved


def extract_pion_routes(repo: Path) -> dict[str, Any]:
    reg = registered_routes(repo)
    mem, unresolved = member_routes(repo)
    return {"registered": reg, "member": mem, "unresolved": unresolved}
