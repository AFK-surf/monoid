#!/usr/bin/env python3
"""The member door's routes and the two lists of them are the same. `member-routes-by-node.json` has the Node station's,
`member-routes-pion-only.json` the ones only the Pion station has; each route is under `status` (what it answers a
read-only member and a member, which member-route-matrix-parity.test.ts asks) or under `not_asked`, by why.

A route in the sources and in neither list fails, so a new one says what each role may do with it; so does a listed one
the sources no longer have. Exits 1 naming them.

  member_routes_check.py              check
  member_routes_check.py --self-test  the check's own test"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

from pion_routes import has_code, member_files, member_routes, member_words
from route_scan_common import blank_comments, read_text

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
NODE = HERE / "member-routes-by-node.json"
PION = HERE / "member-routes-pion-only.json"
NODE_ROUTES = 382
# Paths told apart on the way to a route, no route themselves.
ON_THE_WAY = {
    "/": "the door's own prefix taken off (`/admin/api`)",
    "/admin/api": "the door's own prefix",
    "/connects/:p/:p": "ConnectsDoor::take reads an action's name there: each action is a route of its own",
}
# Routes told by a segment alone, which nothing reads from the sources: where each stands.
PLUGINS = "pion/station-host/host_sessions/src/plugins_door.pion"
BY_HAND = {
    "GET /plugins/asks/:p/manifest": (PLUGINS, 'ask.method == "GET" && of_ask && bits[4] == "manifest"'),
    "POST /plugins/asks/:p/reject": (PLUGINS, 'ask.method == "POST" && of_ask && bits[4] == "reject"'),
}


def routes_of(doc: dict) -> list[str]:
    return [*doc["status"], *(route for routes in doc["not_asked"].values() for route in routes)]


def named_screen(route: str) -> str:
    """`/screens/desktop/…` is `/screens/:p/…` for one screen."""
    return route.replace(" /screens/desktop/", " /screens/:p/")


def problems(node: dict, pion: dict, routes: list[dict], unresolved: list[dict], words: list[dict], by_hand: set[str]) -> list[str]:
    out = []
    of_node, of_pion = routes_of(node), routes_of(pion)
    listed = {*of_node, *of_pion}
    if len(of_node) != NODE_ROUTES or len(set(of_node)) != NODE_ROUTES:
        out.append(f"{len(of_node)} routes listed in {NODE.name}, {len(set(of_node))} of them different: the Node station had {NODE_ROUTES}")
    for route in sorted({r for r in of_pion if of_pion.count(r) > 1 or r in set(of_node)}):
        out.append(f"{route}: listed twice")
    for route in ("POST /sessions/:p", "POST /threads/:p"):
        if route in listed:
            out.append(f"{route}: a keyed collection POST needs a new distinction in unseen_path")
    # A write a read-only member is let through says why.
    may = {r for r, by in pion["status"].items() if not r.startswith("GET ") and by["viewer"] != 403}
    for route in sorted(may ^ set(pion["viewer_may"])):
        out.append(f"{route}: `viewer_may` is for the writes a read-only member is not refused, each with why")

    for name, whys in ((NODE.name, node["not_asked"]), (PION.name, pion["not_asked"]), (f"{PION.name} viewer_may", {why: 0 for why in pion["viewer_may"].values()})):
        if any(not why.strip() for why in whys):
            out.append(f"{name}: routes with no reason given")

    paths = {r.split(" ")[1] for r in listed}
    found = {named_screen(r["canonical"]) for r in routes if r["named"] and not r["is_501"]} | by_hand
    new: dict[str, str] = {}
    for r in routes:
        route = named_screen(r["canonical"])
        if not r["is_501"] and (route not in listed if r["named"] else route.split(" ")[1] not in paths):
            new.setdefault(route, f"{r['file']}:{r['line']}")
    for w in [*({"method": None, **u} for u in unresolved), *words]:
        method, path = w["method"], named_screen(" " + w["path"]).strip()
        if path in ON_THE_WAY:
            continue
        if method is not None:
            found.add(f"{method} {path}")
        if path not in paths if method is None else f"{method} {path}" not in listed:
            new.setdefault(f"{method or 'a method of'} {path}", f"{w['file']}:{w['line']}")
    named = {r.split(" ")[-1] for r in new if not r.startswith("a method of ")}
    for route, at in sorted(new.items()):
        if route.startswith("a method of ") and route.split(" ")[-1] in named:
            continue
        out.append(f"{route}: a member route no list has ({at}). Put it in {PION.name} with what it answers each role")
    for route in sorted(listed - found):
        out.append(f"{route}: listed, and the Pion station does not have it")
    return out


def self_test() -> int:
    asked = {"viewer": 403, "member": 200}
    node = {"status": {f"GET /n{i}": asked for i in range(NODE_ROUTES)}, "not_asked": {}}
    pion = {"status": {"PUT /p": asked}, "not_asked": {}, "viewer_may": {}}

    def route(name: str, named: bool = True) -> dict:
        return {"canonical": name, "named": named, "is_501": False, "file": "f", "line": 1}

    def said(method: str | None, path: str) -> dict:
        return {"method": method, "path": path, "file": "f", "line": 1}

    all_routes = [route(r) for r in routes_of(node) + routes_of(pion)]
    cases = [
        ("both lists as the sources", pion, all_routes, [], [], None),
        ("a route no list has", pion, [*all_routes, route("POST /q")], [], [], "POST /q: a member route no list has"),
        ("a new method of a listed path", pion, [*all_routes, route("DELETE /p")], [], [], "DELETE /p: a member route"),
        ("a method nobody named of a listed path", pion, [*all_routes, route("PATCH /p", False)], [], [], None),
        ("a path whose method is not read", pion, all_routes, [{"path": "/q", "file": "f", "line": 1}], [], "a method of /q"),
        ("a pair the walker does not read", pion, all_routes, [], [said("GET", "/q")], "GET /q: a member route"),
        ("a path the walker does not read", pion, all_routes, [], [said(None, "/q")], "a method of /q"),
        ("a listed route that went", pion, all_routes[:-1], [], [], "PUT /p: listed, and"),
        ("one method gone of a path still told apart", {**pion, "status": {"GET /p": asked, "PUT /p": asked}}, [*all_routes[:-1], route("GET /p")], [{"path": "/p", "file": "f", "line": 1}], [said(None, "/p")], "PUT /p: listed, and"),
        ("a listed route the walker does not read", pion, all_routes[:-1], [], [said("PUT", "/p")], None),
        ("a write open to a viewer with no why", {**pion, "status": {"PUT /p": {"viewer": 200, "member": 200}}}, all_routes, [], [], "PUT /p: `viewer_may`"),
        ("routes not asked for no reason", {**pion, "status": {}, "not_asked": {" ": ["PUT /p"]}}, all_routes, [], [], f"{PION.name}: routes with no reason"),
        ("a why for a write a viewer is refused", {**pion, "viewer_may": {"PUT /p": "x"}}, all_routes, [], [], "PUT /p: `viewer_may`"),
    ]
    wrong = 0
    for name, of_pion, routes, unresolved, words, want in cases:
        got = problems(node, of_pion, routes, unresolved, words, set())
        if (got != [] if want is None else len(got) != 1 or not got[0].startswith(want)):
            print(f"{name}: {got}", file=sys.stderr)
            wrong = 1
    # Every function that may tell a member's routes apart is read, one given no ask by name too, and no other.
    tells = ' {\n  match (method, path) {\n    ("POST", "/unlisted") => Some(said(200,""))\n    _ => None\n  }\n}\n'
    for sig, want in (
        ("fn Plane::member_ask(self : Plane, frame : Frame) -> Unit", True),
        ("fn Plane::hub_member_open(self : Plane, id : Int64) -> Unit", True),
        ("fn PasswordsService::member_http_with(self : PasswordsService, method : String) -> Option[host_http::Reply]", True),
        ("fn MemberMove::hand_on(self : MemberMove) -> Option[host_http::Reply]", True),
        ("fn MemberCopies::run(self : MemberCopies, w : World) -> Unit", True),
        ("fn some_route(ask : host_mesh::MemberAsk) -> Bool", True),
        ("async fn Plane::member_ask(self : Plane, frame : Frame) -> Unit", True),
        ("pub async fn some_route(ask : host_mesh::MemberAsk) -> Bool", True),
        ("fn HubInbox::remember(self : HubInbox, id : String) -> Unit", False),
    ):
        got = [f"{w['method']} {w['path']}" for w in member_words([("f.pion", sig + tells)])]
        if got != (["POST /unlisted"] if want else []):
            print(f"{sig}: {got}", file=sys.stderr)
            wrong = 1
    if not has_code('if ask.method == "GET" &&\n    of_ask &&\n    bits[4] == "manifest" {', BY_HAND["GET /plugins/asks/:p/manifest"][1]):
        print("a condition the formatter folded is not found", file=sys.stderr)
        wrong = 1
    # A change to any source the check reads runs it.
    runs = re.findall(r"if touches '([^']+)'; then\n\s*step [^\n]*member_routes_check\.py\n", read_text(REPO / "scripts/check.sh"))
    for file, _ in member_files(REPO) if len(runs) == 1 else []:
        if not re.search(runs[0], file):
            print(f"{file}: read, and scripts/check.sh runs no check for it", file=sys.stderr)
            wrong = 1
    if len(runs) != 1:
        print("scripts/check.sh: not one trigger of this check", file=sys.stderr)
        wrong = 1
    return wrong


def main() -> int:
    routes, unresolved = member_routes(REPO)
    by_hand = {r for r, (file, words) in BY_HAND.items() if has_code(blank_comments(read_text(REPO / file), ts=False), words)}
    wrong = problems(json.loads(NODE.read_text()), json.loads(PION.read_text()), routes, unresolved, member_words(member_files(REPO)), by_hand)
    for line in wrong:
        print(line, file=sys.stderr)
    return 1 if wrong else 0


if __name__ == "__main__":
    sys.exit(self_test() if sys.argv[1:] == ["--self-test"] else main())
