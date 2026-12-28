"""Extract member-door routes from Pion station-host sources for read-lane equivalence verification."""

from __future__ import annotations

import collections
import re
from pathlib import Path
from typing import Any

from pion_cond import Cons, Scope, _split_top, _strip_parens, and_all, cons_of, resolve_path, split_segs
from route_scan_common import (
    PARAM,
    PionFn,
    blank_comments,
    canonical,
    line_of,
    match_close,
    pion_functions,
    pion_prod_files,
    read_text,
    rel,
)

# --- screen_mounts ---
SESSIONS = "pion/station-host/host_sessions/src/"
CONNECTS = "pion/station-host/host_connects/src/"

SCREEN_MEMBER = (SESSIONS + "members.pion", [
    'bits[1] == "screens"', "MemberScreens(MemberScreens::{connects,ask,path,data:owner.data})",
])
SCREEN_POOL = (SESSIONS + "pool.pion", ["Some(MemberScreens(job)) => job.run(w, stop_tok)"])
SCREEN_REPLY = (SESSIONS + "member_screens.pion", ["let rep = self.read(w,stop)", "self.ask.answer(rep.status"])
SIM_CALL = (SESSIONS + "member_screens.pion", [
    "host_connects::simulator_screen_id(parts[2]).is_some()", "self.connects.simulator_member_request(w,stop,words,ask)",
])
SIM_ASKED = (CONNECTS + "simulator_screens.pion", [
    "self.simulator_screen_request(w,stop,words,ask.method,ask.path,ask.body,ask.viewer.read_only(),by,ask.came_us())",
])

BROWSER_MEMBER = (SESSIONS + "members.pion", [
    'if ask.method == "POST" && (path == "/screens/browser" || host_connects::is_browser_screen_action(path))',
    "BrowserScreenAsked(BrowserScreenAsked::{connects:live,ask,path})",
])
BROWSER_ACTOR = [
    (SESSIONS + "pool.pion", ["Some(BrowserScreenAsked(job)) => job.run()"]),
    (SESSIONS + "browser_call.pion", ["self.connects.open_browser_screen(self.path,", "self.ask.answer(reply.status"]),
    (CONNECTS + "chrome_user_tabs.pion", ["self.submit_browser_screen(path,raw,", "BrowserCmd::BrowserScreenRequest(path,raw,done)"]),
    (CONNECTS + "browser_actor.pion", ["browser_user_action(w,proc_scope,browser.chrome,path,doc)"]),
]
BROWSER_ACTION = (CONNECTS + "chrome_user_actions.pion", [
    'parts.length() == 4 && parts[1] == "screens"', "if !is_browser_screen_action(path)",
    "let action = parts[3]", "host.apply_user(w,s,tab,action,address)",
])

SCREEN_MOUNTS = [
    {"fn": "MemberScreens::read", "file": SESSIONS + "member_screens.pion", "prefix": "", "strip": "", "methods": None,
     "evidence": SCREEN_MEMBER, "chain": [SCREEN_POOL, SCREEN_REPLY]},
    {"fn": "ConnectsHandle::simulator_screen_request", "file": CONNECTS + "simulator_screens.pion", "prefix": "", "strip": "",
     "methods": None, "route_prefix": ("screens",), "evidence": SCREEN_MEMBER, "chain": [SCREEN_POOL, SCREEN_REPLY, SIM_CALL, SIM_ASKED]},
    {"fn": "simulator_actions", "file": CONNECTS + "simulator_screens.pion", "prefix": "", "strip": "", "methods": None,
     "segments": (("screens",), 3, "verb"), "evidence": SCREEN_MEMBER, "chain": [SCREEN_POOL, SCREEN_REPLY, SIM_CALL, SIM_ASKED,
         (CONNECTS + "simulator_screens.pion", ['let verb = parts[3]', 'if parts.length() != 4',
             "simulator_actions(w,stop,device,self.simulators,words,method,verb,args,recording,asked_at)"])],
    },
    {"fn": "ConnectsHandle::desktop_screen_route", "file": CONNECTS + "screen_routes.pion", "prefix": "", "strip": "", "methods": None,
     "evidence": (SESSIONS + "members.pion", ["if let Some(response) = connects.desktop_screen_route(", "return Some(response)"])},
    {"fn": "browser_user_action", "file": CONNECTS + "chrome_user_actions.pion", "prefix": "", "strip": "", "methods": frozenset({"POST"}),
     "evidence": BROWSER_MEMBER, "chain": BROWSER_ACTOR},
    {"fn": "ChromeHost::apply_user", "file": CONNECTS + "chrome_user_actions.pion", "prefix": "", "strip": "", "methods": frozenset({"POST"}),
     "segments": (("screens",), 3, "action"), "evidence": BROWSER_MEMBER, "chain": [*BROWSER_ACTOR, BROWSER_ACTION],
    },
    {"fn": "update_user_tab", "file": CONNECTS + "chrome_user_actions.pion", "prefix": "", "strip": "", "methods": frozenset({"POST"}),
     "segments": (("screens",), 3, "action"), "evidence": BROWSER_MEMBER, "chain": [*BROWSER_ACTOR, BROWSER_ACTION,
         (CONNECTS + "chrome_user_actions.pion", ["with_chrome_tab(w,p.ws,p.stop,active.target,", "update_user_tab(conn,wake,sid,active,action,address)",
             "self.put_user(updated)"])],
    },
    {"fn": "machine_login_browser_id", "file": SESSIONS + "machine_login_page.pion", "prefix": "", "strip": "", "methods": None,
     "evidence": (SESSIONS + "profiles_member.pion", [
         "if let Some(id) = machine_login_browser_id(ask.method,path)", "return Some(self.machine_login_page(w,id,ask))"]),
     "chain": [(SESSIONS + "machine_login_page.pion", ["fn ProfileDoor::machine_login_page", "self.later(OpenLoginPage(connects,page,"])],
    },
]


# --- pion member_routes ---
# A dispatcher reached with a path its caller cut, or a method its caller fixed: where it is read from, and what in the
# caller says so (every string must be in the caller's file, else the audit stops: a mount never stands unchecked).
MOUNTS: list[dict[str, Any]] = [
    {
        "fn": "VaultDoor::route_with",
        "file": "pion/station-host/host_vault/src/member_routes.pion",
        "prefix": "/vault",
        "methods": None,
        "strip": "",
        "evidence": ("pion/station-host/host_sessions/src/members.pion", ['if path.starts_with("/vault/")', "path.slice(6,path.length())"]),
    },
    {
        "fn": "route_read",
        "file": "pion/station/packages/reader_serve/src/proto.pion",
        "prefix": "",
        "methods": frozenset({"GET"}),
        "strip": "/admin/api",
        "evidence": ("pion/station-host/host_sessions/src/members.pion", ['_ if ask.method == "GET" || (ask.method == "POST" && path.starts_with("/changed/")) =>', "read_later(owner,ask,LaneAsked::Route(path,query,changed)"]),
        "chain": [("pion/station-host/host_sessions/src/member_reads.pion", ['reader_serve::route_read("/admin/api" + path'])],
    },
    {
        "fn": "presets_route",
        "file": "pion/station-host/host_sessions/src/presets_routes.pion",
        "prefix": "",
        "methods": None,
        "strip": "",
        "evidence": ("pion/station-host/host_sessions/src/members.pion", ['if path == "/presets" || path.starts_with("/presets/")', "presets_route(at,owner.data,ask.method,path"]),
    },
    {
        "fn": "projects_route",
        "file": "pion/station-host/host_sessions/src/projects_routes.pion",
        "prefix": "",
        "methods": None,
        "strip": "",
        "evidence": ("pion/station-host/host_sessions/src/members.pion", ['(path.starts_with("/threads/") && path.ends_with("/classification"))', "projects_route(db,remoting.events,at.home,ws,ask.method,path"]),
    },
    {
        "fn": "changed_read",
        "file": "pion/station/packages/reader_serve/src/proto.pion",
        "prefix": "",
        "methods": frozenset({"POST"}),
        "strip": "/admin/api",
        "evidence": ("pion/station-host/host_sessions/src/members.pion", ['let changed = if ask.method == "POST" { Some(ask.body) } else { None }', "read_later(owner,ask,LaneAsked::Route(path,query,changed)"]),
        "chain": [("pion/station-host/host_sessions/src/member_reads.pion", ['reader_serve::changed_read("/admin/api" + path'])],
    },
    {
        "fn": "site_signin_member_action",
        "file": "pion/station-host/host_sessions/src/site_signin_member.pion",
        "prefix": "",
        "methods": frozenset({"POST"}),
        "strip": "",
        "segments": (("browser", "sign-ins"), 4, "action"),
        "evidence": ("pion/station-host/host_sessions/src/members.pion", [
            'if path.starts_with("/browser/sign-ins/")', "site_signin_member(w,db,owner,pool,connects,ask,path)"]),
        "chain": [("pion/station-host/host_sessions/src/site_signin_member.pion", [
            'if ask.method != "POST" || parts.length() != 5',
            "db,owner,id,parts[4],ask.viewer.email,ask.viewer.workspace,"])],
    },
    {
        "fn": "DevicePairActor::route",
        "file": "pion/station-host/host_sessions/src/device_pairing.pion",
        "prefix": "",
        "methods": frozenset({"POST"}),
        "strip": "",
        "segments": (("devices", "pair"), 3, "op"),
        "evidence": ("pion/station-host/host_sessions/src/members.pion", [
            'if ask.method == "POST" && path.starts_with("/devices/pair/")',
            "remoting.device_pair_route(s,owner.stop,ask,path.slice(14,path.length()))"]),
        "chain": [
            ("pion/station-host/host_sessions/src/device_pair_routes.pion", ["desk.submit(op,ask)"]),
            ("pion/station-host/host_sessions/src/device_pairing.pion", [
                "actor.route(workers,op,ask)", "ask.answer(response.status"]),
        ],
    },
    {
        "fn": "plain_route",
        "file": "pion/station-host/host_vault/src/plain_routes.pion",
        "prefix": "/vault",
        "methods": None,
        "strip": "",
        "evidence": ("pion/station-host/host_vault/src/member_routes.pion", ['if rest == "/plain" || rest == "/plain/item" || rest == "/plain/lasts"', "plain_route(db, m, name, method, rest,"]),
        "chain": [("pion/station-host/host_sessions/src/members.pion", ['if path.starts_with("/vault/")', "path.slice(6,path.length())"])],
    },
    {
        "fn": "mcp_servers_route",
        "file": "pion/station-host/host_sessions/src/managed_mcp_door.pion",
        "prefix": "",
        "methods": None,
        "strip": "",
        "evidence": ("pion/station-host/host_sessions/src/members.pion", ["mcp_servers_route(w,owner.data,m.managed,viewer.manages(),ask.method,path,ask.body,viewer.email,mcp_told=fn() -> Unit { overview_changed(owner) })"]),
    },
    {
        "fn": "hub_move_inner",
        "file": "pion/station-host/host_sessions/src/hub_connect_move.pion",
        "prefix": "",
        "methods": frozenset({"POST"}),
        "strip": "",
        "segments": (("connects", PARAM, "hub"), 4, "stage"),
        "evidence": ("pion/station-host/host_sessions/src/connects_calls.pion", [
            '("POST",4) if parts[0] == "connects" && parts[2] == "hub"', "hub_move(w,self,asker,seg(parts[1]),parts[3],input)"]),
        "chain": [("pion/station-host/host_sessions/src/hub_connect_move.pion", ["hub_move_inner(w, job, asker, ws, id, stage, input)"])],
    },
    *SCREEN_MOUNTS,
]

_ANSWERING = re.compile(r"->\s*(?:Option\[)*\s*(?:host_http::Reply|\(Int,\s*String\)|Route|SettingsRouted|Unit)(?!\w)")
_MEMBER_SIG = re.compile(r"\bMemberAsk\b|\bViewer\b")
_MEMBER_NAME = re.compile(r"^Member\w+::\w+$|(?:^|_|::)members?(?:_|$)")


def _member_dispatcher(fn: PionFn) -> bool:
    """Whether a function may tell a member's routes apart: given the ask or its viewer, or named a member's (the ask in
    its `self`) and answering. The walker and `member_words` both read these, so none is read by one alone."""
    return bool(_MEMBER_SIG.search(fn.sig) or _MEMBER_NAME.search(fn.name) and _ANSWERING.search(fn.sig))


# Note: `Some(None)` in `Option[Option[Reply]]` dispatchers means async-accepted (answered later), never a refusal.
_REFUSAL = re.compile(
    r"^\s*(?:return\s+)?(?:None|(?:Some\(\s*)*(?:said|said_json|no|json_error|refuse|lock_said|screen_admin_error|coded|generic)\(\s*4\d\d"
    r"|(?:Some\(\s*)*(?:no_route\(|said_coded\(\s*[^,()]+,\s*4\d\d)"
    r"|(?:Some\(\s*)*host_http::Reply::\{\s*status\s*:\s*4\d\d|(?:Some\(\s*)*\(\s*4\d\d\s*,|Route::(?:Not|Missing|Refuse)\b)"
)
# What `!= "GET"` leaves holds every method nobody named: no member route is served by these two.
UNNAMED = frozenset({"HEAD", "PATCH"})
_PATH_TOLD = re.compile(r'\b(?:path|api|route)\s*==\s*"/|\bmatch\s*\([^(){}]*\bmethod\s*,\s*(?:[a-z_]+\.)*path\s*\)')
_INLINE_ASK = re.compile(r"^[ \t]*if\s+(ask\.method\s*==\s*\"[A-Z]+\"\s*&&\s*.*?(?:ask\.path|path_of\(ask\)).*?)\s*\{\s*$", re.M)


def _route(door: str, method: str, path: str, file: str, line: int, how: str, stub: bool, named: bool = True) -> dict[str, Any]:
    """`named`: whether the sources name the method, not only a guard that lets it by (`path == "/drive"` handed on
    whole after another route's `method == "GET"` returned)."""
    return {"named": named, "door": door, "method": method, "path": path, "canonical": canonical(method, path), "file": file, "line": line, "how": how, "is_501": stub}

def _scope_of(fn: PionFn, predicates: dict[str, tuple[list[str], str]], prefix: str) -> Scope:
    sc = Scope(predicates=predicates, path_prefix=prefix)
    body = fn.body
    for m in re.finditer(r"\blet\s+(?:mut\s+)?(\w+)\s*=\s*(?:[\w.]+)\.split\(\s*\"/\"\s*\)", body):
        sc.parts[m.group(1)] = 1
    for m in re.finditer(r"\blet\s+(\w+)\s*=\s*split_ascii\(\s*\w+\s*,\s*47\s*\)", body):
        sc.parts[m.group(1)] = 1
    for m in re.finditer(r"\bfor\s+(\w+)\s+in\s+[\w.]+\.split\(\s*\"/\"\s*\)\s*\{\s*if\s+\1\s*!=\s*\"\"\s*\{\s*(\w+)\.push\(\s*\1\s*\)", body):
        sc.parts[m.group(2)] = 0
    # (a parameter named `parts` is the caller's raw split: `personal_thread_mark(method, parts)`)
    if "parts : Array[String]" in fn.sig and "parts" not in sc.parts:
        sc.parts["parts"] = 1
    for m in re.finditer(r"\blet\s+(\w+)\s*=\s*(\w+)\[(\d+)\]\s*$", body, re.M):
        if m.group(2) in sc.parts:
            sc.aliases[m.group(1)] = (m.group(2), int(m.group(3)))
    for m in re.finditer(r"\blet\s+(\w+)\s*=\s*(\w+)\.length\(\)\s*$", body, re.M):
        sc.lengths[m.group(1)] = m.group(2)
    for m in re.finditer(r"\blet\s+(\w+)\s*=\s*if\s+(.+?)\s*\{[^{}]*\}\s*else\s*\{\s*\"\"\s*\}", body):
        sc.cond_vars[m.group(1)] = m.group(2)
    for m in re.finditer(r"^[ \t]*let\s+(\w+)\s*=\s*(.+)$", body, re.M):
        var, rhs = m.group(1), m.group(2).strip()
        if var in sc.parts or var in sc.aliases or var in sc.lengths or var in sc.cond_vars:
            continue
        if rhs.startswith(("if ", "match ")) or "{" in rhs:
            continue
        # Join continuation lines for multi-line boolean expressions ending in `||` / `&&`.
        end = m.end()
        while rhs.endswith(("||", "&&")) and end < len(body):
            nl = body.find("\n", end + 1)
            nxt = body[end + 1:nl if nl >= 0 else len(body)].strip()
            rhs = rhs + " " + nxt
            end = nl if nl >= 0 else len(body)
        if re.search(r"==|!=|&&|\|\|", rhs):
            sc.bool_vars[var] = rhs
    # (a member's read given what a POST body says it holds: with none given it is the GET)
    if re.search(r"\bchanged~?\s*:\s*Option\[String\]", fn.sig):
        sc.method_atoms["changed.is_none()"] = "GET"
    return sc


def _predicates(fns: list[PionFn]) -> dict[str, tuple[list[str], str]]:
    """Boolean helpers whose body is one expression: inlined where a condition calls them."""
    out: dict[str, tuple[list[str], str]] = {}
    for fn in fns:
        if not re.search(r"->\s*Bool\s*$", fn.sig.strip()):
            continue
        body = fn.body.strip()
        if "\n" in body.strip() and len([ln for ln in body.splitlines() if ln.strip()]) > 1:
            continue
        params = re.findall(r"(\w+)\s*:", fn.sig[fn.sig.index("("):])
        out[fn.short] = (params, body)
    return out


class _Walker:
    def __init__(self, fn: PionFn, scope: Scope, strip: str, emit, callee_methods, bodies, action_segment: int | None = None) -> None:
        self.fn = fn
        self.scope = scope
        self.strip = strip
        self.emit = emit
        self.callee_methods = callee_methods
        self.bodies = bodies
        self.action_segment = action_segment

    def route_path(self, constraint: Cons) -> str | None:
        if self.action_segment is not None and self.action_segment not in constraint.seg_map():
            return None
        path = resolve_path(constraint)
        if path is not None and self.strip and (path == self.strip or path.startswith(self.strip + "/")):
            return path[len(self.strip):] or "/"
        return path

    def statements(self, text: str):
        """Top-level statements of a block: (start, end) offsets, a statement ending at a newline at depth 0."""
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

    def walk(self, text: str, base: int, ctx: list[Cons]) -> list[Cons]:
        """Walks a block's statements; what holds at its end (its early returns ruled out)."""
        for s, e in self.statements(text):
            if not ctx:
                return ctx
            stmt = text[s:e]
            st = stmt.lstrip()
            if st.startswith("if "):
                ctx = self.if_chain(stmt, base + s, ctx)
            elif re.match(r"let\s+(?:mut\s+)?\w+(?:\s*:[^=]+)?\s*=\s*if\s+", st):
                k = stmt.index("if ")
                ctx = self.if_chain(stmt[k:], base + s + k, ctx)
            elif _match_head(st):
                ctx = self.match_stmt(stmt, base + s, ctx)
        return ctx

    def if_chain(self, stmt: str, at: int, ctx: list[Cons]) -> list[Cons]:
        pos = 0
        conds: list[str] = []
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
            branch = and_all(ctx, cons_of(cond, self.scope))
            self.branch(branch, block, at + brace + 1, "if")
            conds.append(cond)
            pos = end
            em = re.match(r"\s*else\s*\{", stmt[pos:])
            if em:
                b2 = pos + em.end() - 1
                rest = ctx
                for c in conds:
                    rest = and_all(rest, cons_of(c, self.scope, neg=True))
                self.branch(rest, stmt[b2 + 1:match_close(stmt, b2) - 1], at + b2 + 1, "else")
                return ctx
            if not re.match(r"\s*else\s+if\b", stmt[pos:]):
                break
        # An early return: what follows holds only where none of the conditions did.
        if len(conds) == 1 and _returns(block):
            return and_all(ctx, cons_of(conds[0], self.scope, neg=True))
        return ctx

    def match_stmt(self, stmt: str, at: int, ctx: list[Cons]) -> list[Cons]:
        mm = re.search(r"\bmatch\s+", stmt)
        brace = _open_brace(stmt, mm.end())
        if brace < 0:
            return ctx
        subject = stmt[mm.end():brace].strip()
        body_end = match_close(stmt, brace)
        arms = _arms(stmt[brace + 1:body_end - 1])
        binding = bool(re.match(r"\s*let\b", stmt))
        kept: list[Cons] = []
        taken: list[Cons] = []
        for pat, guard, arm_body, off in arms:
            if pat.strip() == "_":
                if binding and _returns(arm_body):
                    continue
                rest = [c for c in ctx if not any(t.and_(c) == c for t in taken)] if taken else ctx
                self.branch(rest, arm_body, at + brace + 1 + off, "match_default")
                continue
            pc = self.pattern_cons(subject, pat)
            if pc is None:
                continue
            branch = and_all(ctx, pc)
            if guard:
                branch = and_all(branch, cons_of(guard, self.scope))
            taken.extend(pc)
            if binding:
                if not _returns(arm_body):
                    kept.extend(branch)
                self.branch(branch, arm_body, at + brace + 1 + off, "match_binding")
            else:
                self.branch(branch, arm_body, at + brace + 1 + off, "match")
        if binding and kept and any(p.strip() == "_" and _returns(b) for p, _, b, _ in arms):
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
                if re.fullmatch(r"-?\d+", val):
                    expr.append(f"{sub} == {val}")
                elif re.fullmatch(r'"(?:\\.|[^"\\])*"', val):
                    expr.append(f"{sub} == {val}")
                else:
                    return None
            out.extend(cons_of(" && ".join(expr) if expr else "true", self.scope))
        return out

    def tells_paths(self, block: str) -> bool:
        """Whether a block, or the `…_route` it calls, tells paths apart: the methods found there are not this path's."""
        if _PATH_TOLD.search(block):
            return True
        return any(_PATH_TOLD.search(body) for c in re.findall(r"\b(\w+_route)\(", block) for body in self.bodies(c))

    def refuses(self, block: str) -> bool:
        """Whether every way out of a block is a refusal (None, a 4xx, `Route::Not`): its last statement and each
        `return` in it, however many lines it spans."""
        stmts = list(self.statements(block))
        if not stmts:
            return False
        last = block[stmts[-1][0]:stmts[-1][1]].strip()
        if not _REFUSAL.match(last):
            return False
        return all(_REFUSAL.match(_expr_at(block, m.start())) for m in re.finditer(r"\breturn\b", block))

    def emit_only(self, ctx: list[Cons], at: int, how: str) -> None:
        for c in ctx:
            # (a method named by a guard's `!= "A" && != "B"`, never the rest of all methods `!= "GET"` leaves)
            if c.methods is None or len(c.methods) > 3:
                continue
            for one in split_segs(c):
                path = self.route_path(one)
                if path is None:
                    continue
                for m in sorted(c.methods):
                    self.emit(m, path, self.fn, at, how, False, not UNNAMED <= c.methods)

    def branch(self, ctx: list[Cons], block: str, at: int, how: str) -> None:
        if not ctx:
            return
        refusal = self.refuses(block)
        stub = bool(re.search(r"\b501\b", block))
        if not refusal:
            for c in ctx:
                for one in split_segs(c):
                    path = self.route_path(one)
                    if path is None:
                        continue
                    methods = one.methods
                    if methods is None:
                        methods = self.callee_methods(block)
                    if methods is None:
                        self.emit(None, path, self.fn, at, how, stub)
                        continue
                    named = not UNNAMED <= methods and (one.methods is not None or not self.tells_paths(block))
                    for m in sorted(methods):
                        self.emit(m, path, self.fn, at, how, stub, named)
        end = self.walk(block, at, ctx)
        # What reaches the block's end past its own guards is answered there (`if path == "/station-marks" { if method
        # != "GET" { return 405 } … }`).
        if end != ctx and not refusal:
            stmts = list(self.statements(block))
            last = block[stmts[-1][0]:stmts[-1][1]].lstrip() if stmts else ""
            if last and not _match_head(last) and not last.startswith("if "):
                self.emit_only(end, at + len(block), how + "_fallthrough")


def _expr_at(text: str, at: int) -> str:
    """The statement starting at `at`, to its newline at bracket depth 0 (a `return Some(` spanning lines whole)."""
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
    """The `{` opening the block after a condition starting at `start` (not one inside its own parentheses)."""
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
            # `Struct::{…}` or `fn(…) {` inside the condition are not its block.
            if s[i - 2:i] == "::":
                i = match_close(s, i)
                continue
            return i
        i += 1
    return -1


def _returns(block: str) -> bool:
    """Whether a block's last statement (however many lines it spans) is a `return`."""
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
    return last.startswith("return")


_ARM_END_RE = re.compile(r'"[^"\\]*(?:\\.[^"\\]*)*(?:"|\\?$)|[()\[\]{}\n;]', re.S)
_FIND_TOP_PAT: dict[str, re.Pattern[str]] = {}


def _arms(body: str) -> list[tuple[str, str | None, str, int]]:
    """A match's arms: (pattern, guard, body, offset of body)."""
    if "=>" not in body:
        return []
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
        head = body[i:arrow]
        gm = _split_top_if(head)
        pat, guard = gm
        j = arrow + 2
        while j < n and body[j] in " \t":
            j += 1
        if j < n and body[j] == "{":
            end = match_close(body, j)
            arm, off = body[j + 1:end - 1], j + 1
            i = end
        else:
            k, depth = n, 0
            for m in _ARM_END_RE.finditer(body, j):
                s = m.start()
                ch = body[s]
                if ch == '"':
                    continue
                if ch in "([{":
                    depth += 1
                elif ch in ")]}":
                    depth -= 1
                elif depth <= 0:
                    k = s
                    break
            arm, off = body[j:k], j
            i = k + 1
        out.append((pat.strip(), guard, arm, off))
    return out


def _find_top(s: str, tok: str, start: int) -> int:
    if tok not in s:
        return -1
    pat = _FIND_TOP_PAT.get(tok)
    if pat is None:
        pat = re.compile(r'"[^"\\]*(?:\\.[^"\\]*)*(?:"|\\?$)|[()\[\]{}]|' + re.escape(tok), re.S)
        _FIND_TOP_PAT[tok] = pat
    depth = 0
    for m in pat.finditer(s, start):
        pos = m.start()
        ch = s[pos]
        if ch == '"':
            continue
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
        elif depth == 0:
            return pos
    return -1


def _split_top_if(head: str) -> tuple[str, str | None]:
    k = _find_top(head, " if ", 0)
    if k < 0:
        return head, None
    return head[:k], head[k + 4:]


def _loose(needle: str) -> re.Pattern[str]:
    """`needle` as code whatever its spacing (`pionc fmt` may space `slice(6,path.length())` out): its tokens in order,
    any whitespace between them, strings as written."""
    toks = re.findall(r'"(?:\\.|[^"\\])*"|\w+|[^\w\s]', needle)
    return re.compile(r"\s*".join(re.escape(t) for t in toks))


def member_files(repo: Path) -> list[tuple[str, str]]:
    """The sources that may answer a member: the host's own packages and the reader's routes (the station's libraries
    know no member's ask). `scripts/check.sh` runs the routes' check for these: its self-test holds the two alike."""
    roots = [rel(repo, p / "src") for p in sorted((repo / "pion/station-host").glob("host_*"))]
    return [(rel(repo, p), read_text(p)) for p in pion_prod_files(repo, (*roots, "pion/station/packages/reader_serve"))]


def has_code(text: str, needle: str) -> bool:
    """Whether `text` (its comments blanked) has `needle`, whatever the formatter does to its spacing and lines."""
    return bool(_loose(needle).search(text))


def member_routes(repo: Path) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    for m in MOUNTS:
        for ev_file, needles in (m["evidence"], *m.get("chain", [])):
            ev = blank_comments(read_text(repo / ev_file), ts=False) if (repo / ev_file).is_file() else ""
            for needle in needles:
                if not has_code(ev, needle):
                    raise SystemExit(f"read_lane_routes: mount {m['fn']} is not where {ev_file} hands it (missing {needle!r})")
    return member_routes_of(member_files(repo), MOUNTS)


def member_routes_of(files: list[tuple[str, str]], mounts: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """The member door's routes in these Pion sources (what the self-test feeds its fixtures to)."""
    all_fns: list[PionFn] = []
    by_file: dict[str, list[PionFn]] = {}
    for f, raw in files:
        fns = pion_functions(f, raw)
        by_file[f] = fns
        all_fns.extend(fns)
    by_short: dict[str, list[PionFn]] = {}
    for fn in all_fns:
        by_short.setdefault(fn.short, []).append(fn)

    routes: list[dict[str, Any]] = []
    unresolved: list[dict[str, Any]] = []

    def callee_methods(block: str) -> frozenset[str] | None:
        for cm in re.finditer(r"(?:\.|\b)(\w+_route)\(", block):
            got: set[str] = set()
            for fn in by_short.get(cm.group(1), []):
                # (one that tells paths apart itself is walked as a dispatcher of its own, its routes its own)
                if re.search(r'\b(?:path|api|route)\s*[!=]=\s*"/', fn.body):
                    continue
                got |= set(re.findall(r'\bmethod\s*[!=]=\s*"([A-Z]+)"', fn.body))
            if got:
                return frozenset(got)
        return None

    def bodies(short: str) -> list[str]:
        return [fn.body for fn in by_short.get(short, [])]

    def emitter(door_fn_strip: str):
        def emit(method, path, fn: PionFn, at: int, how: str, stub: bool, named: bool = True) -> None:
            line = line_of(fn.text, fn.body_at + at)
            if method is None:
                unresolved.append({"file": fn.file, "line": line, "fn": fn.name, "path": path, "why": "no method named"})
                return
            routes.append(_route("member", method, path, fn.file, line, how, stub, named))
        return emit

    mounted = {(m["file"], m["fn"]): m for m in mounts}
    # A member's ask answered in place in a loop of its own (the sessions actor's `/events`, `/batch`).
    for f in sorted(by_file):
        fns = by_file[f]
        if not fns or "ask.method" not in fns[0]._clean:
            continue
        clean = fns[0]._clean
        for im in _INLINE_ASK.finditer(clean):
            for c in cons_of(im.group(1), Scope()):
                path = resolve_path(c)
                if path is not None and c.methods is not None and len(c.methods) <= 3:
                    for meth in sorted(c.methods):
                        routes.append(_route("member", meth, path, f, line_of(clean, im.start()), "inline_ask", False))
    guarded = _guarded_calls(by_file)
    for f in sorted(by_file):
        fns = by_file[f]
        preds = _predicates(fns)
        for fn in fns:
            mount = mounted.get((f, fn.name))
            if mount is None and not (_member_dispatcher(fn) and _ANSWERING.search(fn.sig)):
                continue
            scope = _scope_of(fn, preds, mount["prefix"] if mount else "")
            methods = mount["methods"] if mount else None
            action_segment = None
            if mount and "segments" in mount:
                prefix, length, arg = mount["segments"]
                action_segment = length - 1
                scope.parts["__mount_parts"] = 0
                scope.aliases[arg] = ("__mount_parts", action_segment)
                ctx = [Cons(methods=methods, prefix=prefix, length=length)]
            else:
                ctx = [Cons(methods=methods, prefix=mount.get("route_prefix", ()) if mount else ())]
            guard = guarded.get(fn.short)
            if guard is not None and re.search(r"\b(?:path|api|route)\b", guard):
                ctx = and_all(ctx, cons_of(guard, Scope(path_prefix=scope.path_prefix))) or ctx
            walker = _Walker(fn, scope, mount["strip"] if mount else "", emitter(""), callee_methods, bodies, action_segment)
            end = walker.walk(fn.body, 0, ctx)
            # What reaches the function's end past every guard is answered there (`personal_records`: GET and PUT of
            # `/stars` once the method was checked): a route when its path and method are both named by then.
            stmts = list(walker.statements(fn.body))
            last = fn.body[stmts[-1][0]:stmts[-1][1]].lstrip() if stmts else ""
            if end != ctx and not _match_head(last) and not last.startswith("if "):
                walker.emit_only(end, len(fn.body), "fallthrough")
    return routes, unresolved


_GUARD_IF = re.compile(r"^[ \t]*(?:let \w+ = )?if\s+(.+?)\s*\{", re.M)
_GUARD_COND = re.compile(r'\b(?:path|api|route)\s*==\s*"/|\.starts_with\(\s*"/')
_CALLED = re.compile(r"(?:\.|(?<![\w:]))(\w+)\(")


_SAID_PAIR = re.compile(r'\(\s*"([A-Z]+)"\s*,\s*"(/[^"]*)"\s*\)\s*(?==>|if\b|\||&&|$)', re.M)
_SAID_PATH = re.compile(r'\b(?:path|api|route|rest)\s*==\s*"(/[^"]*)"')


def member_words(files: list[tuple[str, str]]) -> list[dict[str, Any]]:
    """Every path written out where a function given a member's ask (or a mounted one) tells paths apart, whatever its
    shape: `method` as well where the two stand as a pair, else None. What the walker reads no route from is here still."""
    mounted = {(m["file"], m["fn"]): m for m in MOUNTS}
    out: list[dict[str, Any]] = []
    for file, raw in files:
        for fn in pion_functions(file, raw):
            mount = mounted.get((file, fn.name))
            if mount is None and not _member_dispatcher(fn):
                continue
            strip, prefix = (mount["strip"], mount["prefix"]) if mount else ("", "")
            said = [(m.start(), m.group(1), m.group(2)) for m in _SAID_PAIR.finditer(fn.body)]
            said += [(m.start(), None, m.group(1)) for m in _SAID_PATH.finditer(fn.body)]
            for at, method, path in said:
                whole = canonical("", prefix + path.removeprefix(strip)).strip()
                out.append({"method": method, "path": whole, "file": file, "line": line_of(fn.text, fn.body_at + at)})
    return out


def _guarded_calls(by_file: dict[str, list[PionFn]]) -> dict[str, str]:
    """For each function a guarded block hands the member's ask (`if path == "/rigs" || path.starts_with("/rigs/") {
    return rig_route(…) }`), the path guard of the innermost such block, of the first one where several hand it there."""
    out: dict[str, tuple[str, int, str]] = {}
    for f in sorted(by_file):
        fns = by_file[f]
        if not fns:
            continue
        clean = fns[0]._clean
        if '"/' not in clean:
            continue
        for m in _GUARD_IF.finditer(clean):
            cond = m.group(1)
            if '"/' not in cond or not _GUARD_COND.search(cond):
                continue
            brace = m.end() - 1
            block = clean[brace:min(match_close(clean, brace), brace + 600)]
            for c in _CALLED.finditer(block):
                at = brace + c.start()
                if c.group(1) not in out or out[c.group(1)][1] == at and f == out[c.group(1)][2]:
                    out[c.group(1)] = (cond, at, f)
    return {name: cond for name, (cond, _, _) in out.items()}

