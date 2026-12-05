"""Fully-qualified symbol, struct-field and call-edge index for Pion sources.

Every call resolves strictly by `(package, fn_name)` or `(receiver_pkg, "ReceiverType::method")`. Unqualified short
names are never matched across unrelated packages or types."""

from __future__ import annotations

import collections
import re

from .common import PionFn, blank_comments, match_close, pion_functions
from .pion_cond import _split_top

_STRUCT_RE = re.compile(r"^(?:pub(?:\([a-z]+\))?\s+)?struct\s+([A-Z]\w*)\s*\{", re.M)
_FIELD_RE = re.compile(r"^\s*(?:pub(?:\([a-z]+\))?\s+)?(?:mut\s+)?([a-z_]\w*)\s*:\s*([^\n,=]+)", re.M)
CALL_RE = re.compile(r"(?<![\w:])(?:([a-z_]\w*)::([a-z_]\w*)|([a-z_]\w*(?:\.[a-z_]\w*)*)\.([a-z_]\w*)|([a-z_]\w*))\s*\(")
JOB_CTOR_RE = re.compile(r"\b(?:([a-z_]\w*)::)?([A-Z]\w*)::\{")
_CALL_SKIP = frozenset({
    "if", "match", "for", "while", "return", "let", "fn", "Some", "None", "Ok", "Err",
    "said", "reply", "said_json", "no", "json_error", "refuse", "lock_said",
    "len", "length", "split", "slice", "starts_with", "ends_with", "contains",
    "index_of", "replace", "push", "to_string", "unwrap_or", "is_some", "is_none",
    "tr", "set", "get", "remove",
})


def pkg_of(file_rel: str) -> str:
    if "/src/" in file_rel:
        return file_rel.split("/src/", 1)[0].rsplit("/", 1)[-1]
    return file_rel.rsplit("/", 1)[0] if "/" in file_rel else file_rel


def unwrap_type(raw_type: str, default_pkg: str) -> tuple[str, str] | None:
    t = raw_type.strip()
    while t.startswith("Option[") and t.endswith("]"):
        t = t[7:-1].strip()
    m = re.match(r"^(?:([a-z_]\w*)::)?([A-Z]\w*)\b", t)
    if not m:
        return None
    return (m.group(1) or default_pkg, m.group(2))


def call_args(text: str, open_paren: int) -> str:
    end = match_close(text, open_paren)
    return text[open_paren + 1:end - 1]


def expr_at(text: str, at: int) -> str:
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


def match_head(st: str) -> bool:
    return bool(re.match(r"(?:let\s+(?:mut\s+)?[\w()\s,]+(?::[^=]+)?=\s*)?match\s+", st))


def open_brace(s: str, start: int) -> int:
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


def returns_or_continues(block: str) -> bool:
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


def find_top(s: str, tok: str, start: int) -> int:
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


def split_top_if(head: str) -> tuple[str, str | None]:
    k = find_top(head, " if ", 0)
    return (head, None) if k < 0 else (head[:k], head[k + 4:])


def match_arms(body: str) -> list[tuple[str, str | None, str, int]]:
    out = []
    i, n = 0, len(body)
    while i < n:
        while i < n and body[i] in " \t\r\n":
            i += 1
        if i >= n:
            break
        arrow = find_top(body, "=>", i)
        if arrow < 0:
            break
        pat, guard = split_top_if(body[i:arrow])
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


def loose(needle: str) -> re.Pattern[str]:
    toks = re.findall(r'"(?:\\.|[^"\\])*"|\w+|[^\w\s]', needle)
    return re.compile(r"\s*".join(re.escape(t) for t in toks))


class PionIndex:
    def __init__(self, files: list[tuple[str, str]]) -> None:
        self.by_qname: dict[tuple[str, str], list[PionFn]] = collections.defaultdict(list)
        self.by_file: dict[str, list[PionFn]] = {}
        self.pkg_of_file: dict[str, str] = {}
        self.fn_returns: dict[tuple[str, str], tuple[str, str]] = {}
        self.struct_fields: dict[tuple[str, str], dict[str, tuple[str, str]]] = {}
        self.predicates_by_pkg: dict[str, dict[str, tuple[list[str], str]]] = collections.defaultdict(dict)
        self._vtypes_cache: dict[int, dict[str, tuple[str, str]]] = {}

        for f, raw in files:
            pkg = pkg_of(f)
            self.pkg_of_file[f] = pkg
            clean = blank_comments(raw, ts=False)
            for sm in _STRUCT_RE.finditer(clean):
                sname = sm.group(1)
                body = clean[sm.end():match_close(clean, sm.end() - 1) - 1]
                fmap = self.struct_fields.setdefault((pkg, sname), {})
                for fm in _FIELD_RE.finditer(body):
                    t = unwrap_type(fm.group(2), pkg)
                    if t is not None:
                        fmap[fm.group(1)] = t
            fns = pion_functions(f, raw)
            self.by_file[f] = fns
            for fn in fns:
                self.by_qname[(pkg, fn.name)].append(fn)
                rm = re.search(r"->\s*(.+)$", fn.sig.strip())
                if rm:
                    rt = unwrap_type(rm.group(1), pkg)
                    if rt is not None:
                        self.fn_returns[(pkg, fn.name)] = rt
                    if rm.group(1).strip() == "Bool":
                        body = fn.body.strip()
                        if len([ln for ln in body.splitlines() if ln.strip()]) == 1:
                            params = re.findall(r"(\w+)\s*:", fn.sig[fn.sig.index("("):])
                            self.predicates_by_pkg[pkg][fn.short] = (params, body)

    def param_types(self, fn: PionFn) -> dict[str, tuple[str, str]]:
        """Parameter & `self` types for `fn` (block-scoped locals are updated statement-by-statement in `_Walker`)."""
        cached = self._vtypes_cache.get(id(fn))
        if cached is not None:
            return dict(cached)
        pkg = self.pkg_of_file[fn.file]
        out: dict[str, tuple[str, str]] = {}
        if "::" in fn.name:
            out["self"] = (pkg, fn.name.split("::", 1)[0])
        pstart = fn.sig.find("(")
        pend = match_close(fn.sig, pstart) if pstart >= 0 else -1
        if pstart >= 0 and pend > pstart:
            for part in _split_top(fn.sig[pstart + 1:pend - 1], ","):
                pm = re.match(r"\s*([a-z_]\w*)\s*:\s*([^=]+)", part)
                if pm:
                    t = unwrap_type(pm.group(2), pkg)
                    if t is not None:
                        out[pm.group(1)] = t
        self._vtypes_cache[id(fn)] = out
        return dict(out)

    def update_vtypes_for_stmt(self, pkg: str, stmt: str, vtypes: dict[str, tuple[str, str]]) -> dict[str, tuple[str, str]]:
        """Return updated `vtypes` after a single top-level `let` binding statement (never mutating caller's dict)."""
        st = stmt.lstrip()
        lm = re.match(r"let\s+(?:mut\s+)?([a-z_]\w*)\s*(?::\s*([^=\n]+))?=\s*(.+)", st, re.S)
        if not lm:
            return vtypes
        var, ann, rhs = lm.group(1), lm.group(2), lm.group(3).strip()
        inferred: tuple[str, str] | None = None
        if ann:
            inferred = unwrap_type(ann, pkg)
        if inferred is None:
            tm = re.match(r"(?:([a-z_]\w*)::)?([A-Z]\w*)::(?:new\(|new\b|\{)", rhs)
            if tm:
                inferred = (tm.group(1) or pkg, tm.group(2))
        if inferred is None:
            cm = re.match(r"(?:([a-z_]\w*)::)?([a-z_]\w*)\(", rhs)
            if cm:
                inferred = self.fn_returns.get((cm.group(1) or pkg, cm.group(2)))
        if inferred is None:
            return vtypes
        nxt = dict(vtypes)
        nxt[var] = inferred
        return nxt

    def var_types(self, fn: PionFn) -> dict[str, tuple[str, str]]:
        """Parameter types plus top-level let bindings (used for synthetic fixture call-graph in-degree)."""
        pkg = self.pkg_of_file[fn.file]
        out = self.param_types(fn)
        for lm in re.finditer(r"^\s*let\s+(?:mut\s+)?([a-z_]\w*)\s*(?::\s*([^=\n]+))?=\s*([^\n;]+)", fn.body, re.M):
            out = self.update_vtypes_for_stmt(pkg, lm.group(0), out)
        return out

    def resolve_expr_type(self, expr: str, vtypes: dict[str, tuple[str, str]]) -> tuple[str, str] | None:
        parts = expr.split(".")
        cur = vtypes.get(parts[0])
        for fld in parts[1:]:
            if cur is None:
                return None
            cur = self.struct_fields.get(cur, {}).get(fld)
        return cur

    def resolve_call(self, pkg: str, vtypes: dict[str, tuple[str, str]], m: re.Match[str]) -> tuple[str, str] | None:
        qpkg, qfn, recv, meth, bare = m.group(1), m.group(2), m.group(3), m.group(4), m.group(5)
        if qpkg and qfn:
            key = (qpkg, qfn)
            return key if key in self.by_qname else None
        if recv and meth:
            if meth in _CALL_SKIP:
                return None
            rt = self.resolve_expr_type(recv, vtypes)
            if rt is None:
                return None
            key = (rt[0], f"{rt[1]}::{meth}")
            return key if key in self.by_qname else None
        if bare:
            if bare in _CALL_SKIP:
                return None
            key = (pkg, bare)
            return key if key in self.by_qname else None
        return None
