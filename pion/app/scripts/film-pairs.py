#!/usr/bin/env python3
"""Draws each fixture with two builds of sffilm and compares the pictures byte by byte.

  python3 pion/app/scripts/film-pairs.py --before <sffilm> --after <sffilm> --out <dir> [--size phone=390x844 ...] FIXTURE...

A build is what `film.sh --build-only` makes; the pictures go to <dir>/{before,after}/<fixture>.<size>.png.
A size named `phone...` is drawn as a phone, any other as a desktop. sffilm refuses a picture of a page still on its way.

It passes only where every picture was drawn, each pair is the same, and no two fixtures drew the same picture at one
size: two that did say nothing of what tells them apart (the page did not open, or it differs past the window's foot).
Draw those in a taller window, or leave one out.
"""

import argparse
import concurrent.futures
import hashlib
import os
import pathlib
import subprocess
import sys

SIZES = ["phone=390x844", "desk=1280x800"]


def draw(film: str, fixture: str, name: str, size: str, out: pathlib.Path) -> str:
    out.parent.mkdir(parents=True, exist_ok=True)
    out.unlink(missing_ok=True)
    env = {k: v for k, v in os.environ.items() if k not in ("STILLFAIL_FILM", "STILLFAIL_FILM_DRIVE")}
    env.update(
        STILLFAIL_PICTURE=str(out),
        STILLFAIL_FIXTURE=fixture,
        INVAR_WIN=size,
        STILLFAIL_FILM_PLATFORM="2" if name.startswith("phone") else "0",
    )
    try:
        ran = subprocess.run([film], env=env, capture_output=True, text=True, errors="replace", timeout=120)
    except subprocess.TimeoutExpired:
        return "took over 120 s"
    if ran.returncode == 0 and out.exists():
        return ""
    said = (ran.stderr + ran.stdout).strip().splitlines()
    return said[-1] if said else f"exit {ran.returncode}"


def compare(before: str, after: str, out: pathlib.Path, sizes: list[tuple[str, str]], fixtures: list[str], jobs: int) -> list[str]:
    """What keeps the comparison from passing, a line each."""
    sides = {"before": before, "after": after}
    asks = [(side, f, name, size) for f in fixtures for name, size in sizes for side in sides]
    path = lambda side, f, name: out / side / f"{f}.{name}.png"
    with concurrent.futures.ThreadPoolExecutor(jobs) as pool:
        said = list(pool.map(lambda a: draw(sides[a[0]], a[1], a[2], a[3], path(a[0], a[1], a[2])), asks))
    faults = [f"not drawn: {f}.{name} {side}: {why}" for (side, f, name, _), why in zip(asks, said) if why]
    for name, _ in sizes:
        same: dict[str, list[str]] = {}
        pairs = 0
        for f in fixtures:
            both = [path(side, f, name) for side in sides]
            if not all(p.exists() for p in both):
                continue
            was, now = (hashlib.sha256(p.read_bytes()).hexdigest() for p in both)
            pairs += 1
            same.setdefault(now, []).append(f)
            if was != now:
                faults.append(f"differs: {f}.{name}")
        print(f"{name}: {pairs} pairs, {len(same)} pictures unlike each other")
        faults += [f"one picture for {len(fs)} fixtures at {name}: {' '.join(fs)}" for fs in same.values() if len(fs) > 1]
    return faults


def main(argv: list[str]) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--before", required=True)
    p.add_argument("--after", required=True)
    p.add_argument("--out", required=True, type=pathlib.Path)
    p.add_argument("--size", action="append", help=f"name=WxH, again for each (default {' '.join(SIZES)})")
    p.add_argument("--jobs", type=int, default=4)
    p.add_argument("fixtures", nargs="+")
    a = p.parse_args(argv)
    sizes = [(s.split("=", 1)[0], s.split("=", 1)[1]) for s in a.size or SIZES]
    faults = compare(a.before, a.after, a.out, sizes, list(dict.fromkeys(a.fixtures)), a.jobs)
    print("\n".join(faults) if faults else "passed")
    return 1 if faults else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
