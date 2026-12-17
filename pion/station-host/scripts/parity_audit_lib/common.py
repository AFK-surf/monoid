"""Shared helpers: deterministic file walks, comment/string-aware scanning, and function splitting."""

from __future__ import annotations

import os
import re
from pathlib import Path

_TEXT_CACHE: dict[Path, tuple[int, int, str]] = {}


def find_repo_root(explicit: str | None, here: Path) -> Path:
    if explicit:
        return Path(explicit).resolve()
    for p in [here, *here.parents]:
        if (p / "station" / "src").is_dir() and (p / "pion" / "station-host").is_dir():
            return p
    raise SystemExit("Cannot locate monoid repository root; pass --repo <path>")


def read_text(path: Path) -> str:
    p = os.fspath(path)
    st = os.stat(p)
    mtime_ns, size = st.st_mtime_ns, st.st_size
    got = _TEXT_CACHE.get(path)
    if got is not None and got[0] == mtime_ns and got[1] == size:
        return got[2]
    with open(p, "rb") as f:
        t = f.read().decode("utf-8", "replace")
    _TEXT_CACHE[path] = (mtime_ns, size, t)
    return t


def walk_files(base: Path, exts: tuple[str, ...], skip_dirs: tuple[str, ...] = ()) -> list[Path]:
    """Every file under `base` ending in one of `exts`, directories and files both sorted (byte order), so the result is
    the same on every file system whatever order it lists a directory in."""
    if not base.is_dir():
        return []
    skip = frozenset(skip_dirs) if skip_dirs else None
    out: list[str] = []
    stack = [os.fspath(base)]
    while stack:
        cur = stack.pop()
        try:
            with os.scandir(cur) as it:
                for entry in it:
                    name = entry.name
                    if entry.is_dir(follow_symlinks=False):
                        if not name.startswith(".") and (skip is None or name not in skip):
                            stack.append(entry.path)
                    elif name.endswith(exts):
                        out.append(entry.path)
        except OSError:
            continue
    out.sort()
    return [Path(p) for p in out]


def rel(repo: Path, p: Path) -> str:
    root = str(repo).rstrip("/") + "/"
    s = str(p)
    return s[len(root):] if s.startswith(root) else p.relative_to(repo).as_posix()


# ---------------------------------------------------------------------------------------------------------------------
# Pion production sources (the three workspaces a station links)
# ---------------------------------------------------------------------------------------------------------------------

PION_ROOTS = ("pion/station-host", "pion/station-main/packages", "pion/station/packages")


def is_pion_test(rel_path: str) -> bool:
    name = rel_path.rsplit("/", 1)[-1]
    return (
        name.endswith("_test.pion")
        or "/tests/" in rel_path
        or "/integration/" in rel_path
        or "/scripts/" in rel_path
        or "/proto/" in rel_path
        or "/.pion-cache/" in rel_path
    )


def pion_prod_files(repo: Path, roots: tuple[str, ...] = PION_ROOTS) -> list[Path]:
    out: list[Path] = []
    for r in roots:
        for p in walk_files(repo / r, (".pion",), skip_dirs=(".pion-cache",)):
            if not is_pion_test(rel(repo, p)):
                out.append(p)
    return out


def ts_prod_files(repo: Path, base: str) -> list[Path]:
    return [p for p in walk_files(repo / base, (".ts",)) if not p.name.endswith(".test.ts") and not p.name.endswith(".d.ts")]


# ---------------------------------------------------------------------------------------------------------------------
# Comment and string aware scanning
# ---------------------------------------------------------------------------------------------------------------------

_TS_TOKENS = re.compile(r'"[^"\\\n]*(?:\\.[^"\\\n]*)*"|\'[^\'\\\n]*(?:\\.[^\'\\\n]*)*\'|`[^`\\]*(?:\\.[^`\\]*)*`|//[^\n]*|/\*[\s\S]*?\*/|/')
_PION_TOKENS = re.compile(r'"[^"\\\n]*(?:\\.[^"\\\n]*)*"|#\|[^\n]*|//[^\n]*')
_BLANK_CACHE: dict[tuple[str, bool], str] = {}


_PION_STR_OR_RAW = re.compile(r'"[^"\\\n]*(?:\\.[^"\\\n]*)*"|#\|[^\n]*')


def blank_pion_multiline_strings(text: str) -> str:
    """Replace Pion `#|...` raw string slices (at any column outside `"..."`) with spaces, preserving offsets and newlines."""
    if "#|" not in text:
        return text
    return _PION_STR_OR_RAW.sub(lambda m: m.group(0) if m.group(0)[0] == '"' else (" " * len(m.group(0))), text)


def _blank_str_sub(m: re.Match[str]) -> str:
    s = m.group(0)
    return ('"' + " " * (len(s) - 2) + '"') if s[0] == '"' else (" " * len(s))


def blank_strings(text: str) -> str:
    """Replace Pion string literals (double-quoted and `#|...` raw strings at any column) with spaces, preserving
    offsets and newlines."""
    if '"' not in text and "#|" not in text:
        return text
    return _PION_STR_OR_RAW.sub(_blank_str_sub, text)


def _pion_blank(m: re.Match[str]) -> str:
    t = m.group(0)
    return t if t[0] in ('"', "#") else " " * len(t)


_BLOCK_COMMENT_NL = re.compile(r"[^\n]")
_REGEX_CTX_WORD = re.compile(r"([A-Za-z_]+)$")
_MC_PION = {
    "{": re.compile(r'[{}]|"[^"\\]*(?:\\.[^"\\]*)*(?:"|\\?$)', re.S),
    "(": re.compile(r'[()]|"[^"\\]*(?:\\.[^"\\]*)*(?:"|\\?$)', re.S),
    "[": re.compile(r'[\[\]]|"[^"\\]*(?:\\.[^"\\]*)*(?:"|\\?$)', re.S),
}
_MC_TS = {
    "{": re.compile(r'''[{}]|/|"[^"\\]*(?:\\.[^"\\]*)*(?:"|\\?$)|'[^'\\]*(?:\\.[^'\\]*)*(?:'|\\?$)|`[^`\\]*(?:\\.[^`\\]*)*(?:`|\\?$)''', re.S),
    "(": re.compile(r'''[()]|/|"[^"\\]*(?:\\.[^"\\]*)*(?:"|\\?$)|'[^'\\]*(?:\\.[^'\\]*)*(?:'|\\?$)|`[^`\\]*(?:\\.[^`\\]*)*(?:`|\\?$)''', re.S),
    "[": re.compile(r'''[\[\]]|/|"[^"\\]*(?:\\.[^"\\]*)*(?:"|\\?$)|'[^'\\]*(?:\\.[^'\\]*)*(?:'|\\?$)|`[^`\\]*(?:\\.[^`\\]*)*(?:`|\\?$)''', re.S),
}
_MC_PAIRS = {"{": "}", "(": ")", "[": "]"}


def blank_comments(text: str, ts: bool) -> str:
    """`text` with every comment's characters (not its newlines) replaced by spaces, strings and regex literals kept, so
    offsets and line numbers stay the same while a `//` inside a string or `\\/*` inside a regex is not a comment."""
    key = (text, ts)
    got = _BLANK_CACHE.get(key)
    if got is not None:
        return got
    if not ts:
        out = _PION_TOKENS.sub(_pion_blank, text) if "//" in text else text
        _BLANK_CACHE[key] = out
        return out
    if "//" not in text and "/*" not in text:
        _BLANK_CACHE[key] = text
        return text
    tok = _TS_TOKENS
    parts: list[str] = []
    pos = 0
    n = len(text)
    while True:
        m = tok.search(text, pos)
        if m is None:
            break
        t = m.group(0)
        if t.startswith("//") or t.startswith("/*"):
            parts.append(text[pos:m.start()])
            parts.append(" " * len(t) if t[1] == "/" else _BLOCK_COMMENT_NL.sub(" ", t))
            pos = m.end()
            continue
        if t == "/":
            if ts and _regex_context(text, m.start()):
                j = _regex_end(text, m.start())
                if j > 0:
                    parts.append(text[pos:j])
                    pos = j
                    continue
            parts.append(text[pos:m.end()])
            pos = m.end()
            continue
        parts.append(text[pos:m.end()])
        pos = m.end()
    parts.append(text[pos:n])
    out = "".join(parts)
    _BLANK_CACHE[key] = out
    return out


def _regex_context(text: str, at: int) -> bool:
    k = at - 1
    while k >= 0 and text[k] in " \t\r\n":
        k -= 1
    if k < 0:
        return True
    if text[k] in "(,=:[!&|?{};+-*%<>~^":
        return True
    word = _REGEX_CTX_WORD.search(text[max(0, k - 8):k + 1])
    return bool(word and word.group(1) in ("return", "typeof", "case", "of", "in", "void"))


def _regex_end(text: str, at: int) -> int:
    i = at + 1
    in_class = False
    while i < len(text):
        c = text[i]
        if c == "\\":
            i += 2
            continue
        if c == "\n":
            return -1
        if in_class:
            if c == "]":
                in_class = False
        elif c == "[":
            in_class = True
        elif c == "/":
            return i + 1
        i += 1
    return -1


def match_close(text: str, open_at: int, ts: bool = False) -> int:
    """Index just past the bracket closing the one at `open_at` (`{`, `(` or `[`), skipping strings; len(text) when the
    text ends first. Comments must already be blanked."""
    opener = text[open_at]
    closer = _MC_PAIRS[opener]
    depth = 0
    if not ts:
        for m in _MC_PION[opener].finditer(text, open_at):
            c = text[m.start()]
            if c == opener:
                depth += 1
            elif c == closer:
                depth -= 1
                if depth == 0:
                    return m.end()
        return len(text)
    pat = _MC_TS[opener]
    pos = open_at
    while True:
        m = pat.search(text, pos)
        if m is None:
            return len(text)
        s = m.start()
        c = text[s]
        if c == opener:
            depth += 1
            pos = m.end()
        elif c == closer:
            depth -= 1
            if depth == 0:
                return m.end()
            pos = m.end()
        elif c == "/":
            if s > open_at and _regex_context(text, s):
                j = _regex_end(text, s)
                if j > 0:
                    pos = j
                    continue
            pos = m.end()
        else:
            pos = m.end()


def line_of(text: str, offset: int) -> int:
    return text.count("\n", 0, offset) + 1


# ---------------------------------------------------------------------------------------------------------------------
# Pion functions
# ---------------------------------------------------------------------------------------------------------------------

PION_FN_RE = re.compile(r"^(?:pub(?:\([a-z]+\))?\s+)?fn\s+([A-Za-z_][\w]*(?:::[A-Za-z_]\w*)?)\s*(?:\[[^\]]*\])?\s*\(", re.M)


class PionFn:
    """A Pion function: its name and signature, its body read only when asked (comments blanked)."""

    __slots__ = ("file", "name", "sig", "text", "_clean", "_brace", "_body")

    def __init__(self, file: str, name: str, sig: str, text: str, clean: str, brace: int) -> None:
        self.file = file
        self.name = name
        self.sig = sig
        self.text = text
        self._clean = clean
        self._brace = brace
        self._body: str | None = None

    @property
    def short(self) -> str:
        return self.name.split("::")[-1]

    @property
    def body_at(self) -> int:
        return self._brace + 1

    @property
    def body(self) -> str:
        if self._body is None:
            self._body = self._clean[self._brace + 1:match_close(self._clean, self._brace) - 1]
        return self._body


_FN_CACHE: dict[str, tuple[str, list[PionFn]]] = {}


def pion_functions(file_rel: str, text: str) -> list[PionFn]:
    got = _FN_CACHE.get(file_rel)
    if got is not None and got[0] is text:
        return got[1]
    clean = blank_comments(text, ts=False)
    out: list[PionFn] = []
    for m in PION_FN_RE.finditer(clean):
        paren = m.end() - 1
        after = match_close(clean, paren)
        brace = clean.find("{", after)
        if brace < 0:
            continue
        out.append(PionFn(file_rel, m.group(1), clean[m.start():brace], text, clean, brace))
    _FN_CACHE[file_rel] = (text, out)
    return out


def ts_function_body(text: str, name: str) -> str | None:
    """The body of the TypeScript function `name` (a declaration, `export`ed or not), comments blanked."""
    clean = blank_comments(text, ts=True)
    m = re.search(r"(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+" + re.escape(name) + r"\s*(?:<[^>]*>)?\s*\(", clean)
    if not m:
        return None
    paren = m.end() - 1
    after = match_close(clean, paren, ts=True)
    brace = clean.find("{", after)
    if brace < 0:
        return None
    return clean[brace + 1:match_close(clean, brace, ts=True) - 1]
