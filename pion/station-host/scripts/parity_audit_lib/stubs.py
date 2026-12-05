"""Part F: what in the Pion station's production code answers without doing the work.

Scanned: every non-test `.pion` of `pion/station-host`, `pion/station-main/packages` and `pion/station/packages`.
Found: a 501; a 503 that is not a busy, starting or stopping station's (those are backpressure, told to try again); a
refusal saying something is not supported yet or not implemented; the known headless and lending stubs; and constant
empty answers: a function whose whole body is an empty object, list or `{}`/`[]` text, and the fields a view always
leaves empty (`sharing`, `xshare`, `gpus`, `viewers`, `controlledBy`, `views`)."""

from __future__ import annotations

import bisect
import collections
import re
from pathlib import Path
from typing import Any

from .common import blank_comments, pion_prod_files, read_text, rel

LINE_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("http_501", re.compile(r"\b501\b")),
    ("not_implemented", re.compile(r"not (?:yet )?implemented", re.I)),
    ("not_supported_yet", re.compile(r"(?:not (?:yet )?supported|unsupported)\b.*\byet\b|\byet\b.*(?:not supported|unsupported)", re.I)),
    ("not_lent", re.compile(r"\bnot lent\b", re.I)),
    ("does_not_check", re.compile(r"does not check", re.I)),
    ("headless_unavailable", re.compile(r"unavailable on headless", re.I)),
]
# A 503 whose words say a part is not there at all is a stub; one telling a busy, starting or stopping station's
# client to come back, an index still being made (`…_PENDING`), or an error passed on is backpressure, not a stub.
HTTP_503_STUB = re.compile(r'\b503\b.*"[^"]*(?:unavailable|not available|not supported|unsupported|not implemented|headless|not yet)[^"]*"', re.I)
UNSUPPORTED_KEY = re.compile(r'"station\.[\w.]*(?:Unsupported|NotYet|notYet)\w*"')
STATUS_TABLE = re.compile(r'^\d{3}\s*=>\s*"[A-Z][\w ]*"$')  # (HTTP's reason phrases, `501 => "Not Implemented"`)
CATALOG = re.compile(r"/i18n_catalog\.pion$")
UNSUPPORTED_REPLY = re.compile(r"(?:not supported|unsupported)", re.I)
REPLY_STATUS = re.compile(r"\b(?:404|405|409|501|503)\b")
EMPTY_FIELD = re.compile(r'\("(?:sharing|xshare|gpus|viewers|controlledBy|views)",\s*base_codec::json_(?:obj|arr)\(\[\]\)\)')
EMPTY_LITERAL = re.compile(r'parts_json_ok\(base_codec::json_(?:obj\(\[\]\)|bool\(false\))\)|"not shared"')
# A function answering JSON or text whose whole body is an empty object, list or `{}`/`[]` text.
EMPTY_FN = re.compile(
    r'^[ \t]*(?:pub\s+)?fn\s+([\w:]+)[^\n{]*->\s*(?:Result\[|Option\[)?\s*(?:base_codec::Json|String|host_http::Reply|\(Int,\s*String\))[^\n{]*\{\s*'
    r'((?:return\s+)?(?:Ok\(|Some\()?\s*(?:base_codec::json_(?:obj|arr)\(\[\]\)|"\{\}"|"\[\]"|\w*json_ok\(base_codec::json_(?:obj|arr)\(\[\]\)\))\s*\)?)\s*\}',
    re.M,
)


def audit_stubs(repo: Path) -> dict[str, Any]:
    findings: list[dict[str, Any]] = []
    seen: set[tuple[str, int, str]] = set()

    def add(f: str, line: int, kind: str, snippet: str) -> None:
        if (f, line, kind) in seen:
            return
        seen.add((f, line, kind))
        findings.append({"file": f, "line": line, "kind": kind, "snippet": snippet[:180]})

    line_kinds: list[tuple[str, re.Pattern[str]]] = [*LINE_PATTERNS, ("http_503_stub", HTTP_503_STUB), ("unsupported_words", UNSUPPORTED_KEY)]
    # (a word each pattern cannot match without, looked for first: the scan is a second, not five)
    needles = {"http_501": "501", "not_implemented": "implemented", "not_supported_yet": "yet", "not_lent": "lent",
               "does_not_check": "does not check", "headless_unavailable": "headless", "http_503_stub": "503",
               "unsupported_words": "station."}
    for p in pion_prod_files(repo):
        f = rel(repo, p)
        if CATALOG.search(f):
            continue  # (the words a stub says are found where code says them, by key)
        raw = read_text(p)
        clean = blank_comments(raw, ts=False)
        lines = raw.splitlines()
        starts = [0]
        for ln in lines:
            starts.append(starts[-1] + len(ln) + 1)

        def line_at(off: int) -> int:
            return bisect.bisect_right(starts, off)

        low = clean.lower()
        hits: set[tuple[int, str]] = set()
        for kind, pat in line_kinds:
            if needles[kind] not in low:
                continue
            for m in pat.finditer(clean):
                hits.add((line_at(m.start()), kind))
        for m in UNSUPPORTED_REPLY.finditer(clean) if "support" in low else ():
            idx = line_at(m.start())
            if REPLY_STATUS.search(lines[idx - 1]):
                hits.add((idx, "unsupported_reply"))
        empties = "([])" in clean
        for m in EMPTY_FIELD.finditer(clean) if empties else ():
            hits.add((line_at(m.start()), "hardcoded_empty_stub"))
        for m in EMPTY_LITERAL.finditer(clean) if (empties or "not shared" in clean) else ():
            hits.add((line_at(m.start()), "hardcoded_empty_stub"))
        for idx, kind in sorted(hits):
            st = lines[idx - 1].strip()
            if STATUS_TABLE.match(st):
                continue
            add(f, idx, kind, st)
        for m in EMPTY_FN.finditer(clean) if (empties or '"{}"' in clean or '"[]"' in clean) else ():
            add(f, line_at(m.start()), "hardcoded_empty_fn", f"fn {m.group(1)}: {m.group(2).strip()}")
    findings.sort(key=lambda x: (x["file"], x["line"], x["kind"]))
    return {
        "scanned_roots": ["pion/station-host", "pion/station-main/packages", "pion/station/packages"],
        "total_findings": len(findings),
        "by_kind": dict(sorted(collections.Counter(x["kind"] for x in findings).items())),
        "by_root": dict(sorted(collections.Counter("/".join(x["file"].split("/")[:2]) for x in findings).items())),
        "findings": findings,
    }
