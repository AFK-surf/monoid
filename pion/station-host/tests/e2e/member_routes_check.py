#!/usr/bin/env python3
"""The Pion station's member door has each route the Node station's had (member-routes-by-node.json): the ones
member-route-matrix-parity.test.ts asks (`status`) and the ones it does not, by why (`not_asked`). Exits 1 naming what
is missing."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

from pion_routes import member_routes
from route_scan_common import blank_comments

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
LIST = HERE / "member-routes-by-node.json"
ROUTES = 382
# `pion_routes` does not read a match of the method and the path as one pair: these are looked for as they stand there.
PAIRS = REPO / "pion/station-host/host_sessions/src/member_move.pion"
IN_PAIRS = {
    "GET /move", "GET /moved", "GET /retire/preview", "POST /move", "POST /move/back", "POST /move/pause",
    "POST /move/resume", "POST /move/stop", "POST /retire", "POST /retire/again",
}


def in_pairs(route: str, pairs: str) -> bool:
    """Whether `pairs` (its comments blanked) matches the route as `("METHOD", "/path") =>`, however it is spaced."""
    method, path = route.split(" ")
    return re.search(rf'\(\s*"{re.escape(method)}"\s*,\s*"{re.escape(path)}"\s*\)\s*=>', pairs) is not None


def problems(listed: list[str], found: set[str], pairs: str) -> list[str]:
    out = []
    if len(listed) != ROUTES or len(set(listed)) != ROUTES:
        out.append(f"{len(listed)} routes listed, {len(set(listed))} of them different: the Node station had {ROUTES}")
    for route in ("POST /sessions/:p", "POST /threads/:p"):
        if route in listed:
            out.append(f"{route}: a keyed collection POST needs a new distinction in unseen_path")
    for route in sorted(IN_PAIRS & found):
        out.append(f"{route}: pion_routes finds it now, take it out of IN_PAIRS")
    for route in sorted(IN_PAIRS - set(listed)):
        out.append(f"{route}: in IN_PAIRS and not listed")
    for route in listed:
        if route in found or (route in IN_PAIRS and in_pairs(route, pairs)):
            continue
        out.append(f"{route}: the Pion station does not have it")
    return out


def main() -> int:
    node = json.loads(LIST.read_text())
    listed = [*node["status"], *(route for routes in node["not_asked"].values() for route in routes)]
    found = {r["canonical"] for r in member_routes(REPO)[0] if not r["is_501"]}
    wrong = problems(listed, found, blank_comments(PAIRS.read_text(), ts=False))
    if any(not why.strip() for why in node["not_asked"]):
        wrong.append("not_asked: routes with no reason why they are not asked")
    for line in wrong:
        print(line, file=sys.stderr)
    return 1 if wrong else 0


if __name__ == "__main__":
    sys.exit(main())
