#!/usr/bin/env python3
"""Audit 100% upstream MoonBit test inventory coverage in `pion/ui` + `pion/app`.

Enumerates every `test "..."` across `apps/mbui/src/**/*.mbt` and
`libs/ui/src/controls/**/*.mbt` by `(mapped_pion_pkgs, test_name, multiplicity)`,
validates that EVERY file in `upstream_js_only_tests.json` is STILL declared
exclusively JS-only (`targets: { "<file>": [ "js" ] }`) in its package's
`moon.pkg`, and fails loudly if ANY native-applicable upstream test is missing
from `pion/ui/packages/*` or `pion/app/packages/*`.
"""
from __future__ import annotations
import argparse
import collections
import json
import os
import re
import sys


TEST_RE = re.compile(r'^test\s+"((?:\\.|[^"\\])*)"\s*\{', re.M)
TARGETS_BLOCK_RE = re.compile(r'\btargets\s*:\s*\{([^}]*)\}', re.S)
TARGET_ENTRY_RE = re.compile(r'"([^"]+)"\s*:\s*\[([^\]]*)\]')
SRC_TO_PION_PKGS = {
    "libs/ui/src/controls": ("pion/ui/packages/sf", "pion/ui/packages/sf_test"),
    "apps/mbui/src/core": ("pion/app/packages/core",),
    "apps/mbui/src/sfapp": ("pion/app/packages/sfapp",),
    "apps/mbui/src/sfapp/settings": ("pion/app/packages/settings",),
    "apps/mbui/src/sfapp_pages_test": ("pion/app/packages/sfapp_pages_test",),
    "apps/mbui/src/sfapp_realsize": ("pion/app/packages/sfapp_realsize",),
    "apps/mbui/src/sfbase": ("pion/app/packages/sfbase",),
    "apps/mbui/src/sfcore": ("pion/app/packages/sfcore",),
    "apps/mbui/src/sfdesk": ("pion/app/packages/sfdesk",),
    "apps/mbui/src/sffixture": ("pion/app/packages/sffixture",),
    "apps/mbui/src/sfgraphic": ("pion/app/packages/sfgraphic",),
    "apps/mbui/src/sfpages": ("pion/app/packages/sfpages",),
    "apps/mbui/src/sfreplay": ("pion/app/packages/sfreplay",),
    "apps/mbui/src/sfreplay/flows": ("pion/app/packages/sfreplay_flows",),
    "apps/mbui/src/sfstorybook": ("pion/app/packages/sfstorybook",),
    "apps/mbui/src/stillfail": ("pion/app/packages/stillfail",),
}


def extract_tests(path: str) -> list[str]:
    text = open(path, encoding="utf-8").read()
    out: list[str] = []
    for m in TEST_RE.finditer(text):
        raw = m.group(1)
        try:
            out.append(json.loads(f'"{raw}"'))
        except Exception:
            out.append(raw)
    return out


def strip_moon_comments(text: str) -> str:
    """Strip `//` line comments and `/* ... */` block comments outside string literals."""
    out: list[str] = []
    i = 0
    n = len(text)
    in_str = False
    while i < n:
        ch = text[i]
        if in_str:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(text[i + 1])
                i += 2
                continue
            if ch == '"':
                in_str = False
            i += 1
        else:
            if ch == '"':
                in_str = True
                out.append(ch)
                i += 1
            elif ch == "/" and i + 1 < n and text[i + 1] == "/":
                i += 2
                while i < n and text[i] != "\n":
                    i += 1
            elif ch == "/" and i + 1 < n and text[i + 1] == "*":
                i += 2
                while i + 1 < n and not (text[i] == "*" and text[i + 1] == "/"):
                    i += 1
                i = i + 2 if i + 1 < n else n
            else:
                out.append(ch)
                i += 1
    return "".join(out)


def parse_moon_pkg_targets(moon_pkg_path: str) -> dict[str, list[str]]:
    if not os.path.isfile(moon_pkg_path):
        return {}
    text = strip_moon_comments(open(moon_pkg_path, encoding="utf-8").read())
    m = TARGETS_BLOCK_RE.search(text)
    if not m:
        return {}
    out: dict[str, list[str]] = {}
    for em in TARGET_ENTRY_RE.finditer(m.group(1)):
        fn = em.group(1)
        tlist = re.findall(r'"([^"]+)"', em.group(2))
        out[fn] = tlist
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo-root", default=None, help="Override repository root (used by self-tests)")
    args = ap.parse_args()

    script_dir = os.path.dirname(os.path.abspath(__file__))
    repo_root = os.path.abspath(args.repo_root) if args.repo_root else os.path.abspath(os.path.join(script_dir, "..", "..", ".."))
    js_manifest_path = os.path.join(repo_root, "pion/tools/mbt2pion-monoid/upstream_js_only_tests.json")
    js_manifest = json.load(open(js_manifest_path, encoding="utf-8"))
    js_allowed = collections.Counter(
        (entry["source_file"], entry["name"]) for entry in js_manifest["tests"]
    )

    errors: list[str] = []

    # Verify every exempted JS-only file is STILL declared strictly `["js"]` in its `moon.pkg`.
    js_source_files = sorted({entry["source_file"] for entry in js_manifest["tests"]})
    for rel_file in js_source_files:
        pkg_dir = os.path.dirname(rel_file)
        fn = os.path.basename(rel_file)
        moon_pkg = os.path.join(repo_root, pkg_dir, "moon.pkg")
        targets_map = parse_moon_pkg_targets(moon_pkg)
        declared = targets_map.get(fn)
        if declared != ["js"]:
            errors.append(
                f"JS-only exemption invalid for {rel_file}: {pkg_dir}/moon.pkg declares targets={declared!r} "
                f"(expected strictly ['js']); migrate its tests to Pion or update manifest"
            )

    upstream_total = 0
    upstream_js_seen: collections.Counter[tuple[str, str]] = collections.Counter()
    upstream_native_by_target: dict[tuple[str, ...], collections.Counter[str]] = collections.defaultdict(
        collections.Counter
    )
    unmapped_dirs: dict[str, int] = {}

    for root_rel in ("apps/mbui/src", "libs/ui/src/controls"):
        root_abs = os.path.join(repo_root, root_rel)
        for dp, _, fns in os.walk(root_abs):
            rel_dir = os.path.relpath(dp, repo_root).replace(os.sep, "/")
            for fn in sorted(fns):
                if not fn.endswith(".mbt"):
                    continue
                rel_file = f"{rel_dir}/{fn}"
                names = extract_tests(os.path.join(dp, fn))
                if not names:
                    continue
                upstream_total += len(names)
                pion_pkgs = SRC_TO_PION_PKGS.get(rel_dir)
                if not pion_pkgs:
                    unmapped_dirs[rel_dir] = unmapped_dirs.get(rel_dir, 0) + len(names)
                    continue
                for name in names:
                    key = (rel_file, name)
                    if upstream_js_seen[key] < js_allowed[key]:
                        upstream_js_seen[key] += 1
                    else:
                        upstream_native_by_target[pion_pkgs][name] += 1

    for d, cnt in sorted(unmapped_dirs.items()):
        errors.append(f"unmapped upstream directory with {cnt} test(s): {d}")
    for key, cnt in sorted(js_allowed.items()):
        if upstream_js_seen[key] != cnt:
            errors.append(
                f"stale JS-only manifest entry {key}: expected {cnt} occurrence(s), found {upstream_js_seen[key]}"
            )

    pion_by_pkg: dict[str, collections.Counter[str]] = collections.defaultdict(collections.Counter)
    pion_total_all = 0
    for root_rel in ("pion/ui/packages", "pion/app/packages"):
        root_abs = os.path.join(repo_root, root_rel)
        for pkg in sorted(os.listdir(root_abs)):
            src_dir = os.path.join(root_abs, pkg, "src")
            if not os.path.isdir(src_dir):
                continue
            pkg_rel = f"{root_rel}/{pkg}"
            for fn in sorted(os.listdir(src_dir)):
                if not fn.endswith(".pion"):
                    continue
                names = extract_tests(os.path.join(src_dir, fn))
                pion_total_all += len(names)
                for name in names:
                    pion_by_pkg[pkg_rel][name] += 1

    native_total = 0
    native_matched = 0
    for target_pkgs, expected_counts in sorted(upstream_native_by_target.items()):
        actual_counts: collections.Counter[str] = collections.Counter()
        for pkg_rel in target_pkgs:
            actual_counts.update(pion_by_pkg.get(pkg_rel, collections.Counter()))
        label = "+".join(target_pkgs)
        for name, exp_n in sorted(expected_counts.items()):
            native_total += exp_n
            got_n = actual_counts.get(name, 0)
            if got_n < exp_n:
                errors.append(f"MISSING in {label}: {name!r} (upstream={exp_n}, pion={got_n})")
            else:
                native_matched += exp_n

    if errors:
        sys.stderr.write(f"FAIL: upstream test inventory audit found {len(errors)} gap(s):\n")
        for e in errors[:30]:
            sys.stderr.write(f"  - {e}\n")
        if len(errors) > 30:
            sys.stderr.write(f"  ... (+{len(errors) - 30} more)\n")
        return 1

    print(
        f"OK: upstream test inventory audit passed — "
        f"upstream={upstream_total} (native={native_matched}/{native_total} [100.0%], "
        f"js_only_audited={sum(upstream_js_seen.values())}), "
        f"total_pion_tests={pion_total_all}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
