#!/usr/bin/env python3
"""Sharded Pion package test runner with optional known-upstream-red allowlist.

Discovers all `test "..."` cases in `<pkg_dir>/src/*.pion` in the exact sorted-file
order that `pionc test` compiles into its native test binary, builds the test binary
once via `pionc test --release --filter __pion_ci_build_only__`, locates the built
test binary by mtime in `$PION_CACHE_DIR/testbin` (default `~/.cache/pion/cas/testbin`),
and runs shard `<k>/<N>` (1-indexed) by exact test index (`-2 __DONE__ <idx...>`).

Any failure outside `--known-fail-file` exits 1 loudly; any allowlisted test that now
passes emits a `::notice::` so the allowlist can be tightened.
"""
import argparse
import concurrent.futures
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time


TEST_RE = re.compile(r'^test\s+"((?:\\.|[^"\\])*)"\s*\{', re.M)


def discover_tests(pkg_dir: str) -> list[tuple[int, str, str]]:
    out: list[tuple[int, str, str]] = []
    idx = 0
    for path in sorted(glob.glob(os.path.join(pkg_dir, "src", "*.pion"))):
        fn = os.path.basename(path)
        text = open(path, encoding="utf-8").read()
        for m in TEST_RE.finditer(text):
            raw = m.group(1)
            try:
                name = json.loads(f'"{raw}"')
            except Exception:
                name = raw
            out.append((idx, fn, name))
            idx += 1
    return out


def load_known_fails(path: str | None) -> set[str]:
    if not path:
        return set()
    res: set[str] = set()
    for line in open(path, encoding="utf-8"):
        line = line.strip()
        if line and not line.startswith("#"):
            res.add(line)
    return res


def build_and_find_testbin(pionc: str, pkg_dir: str, tmp_dir: str, fallback_filter: str) -> str:
    """Link `<pkg_dir>`'s testbin into an isolated `testbin/` dir while sharing CAS `obj`/`sig`/`ccver`."""
    cas_dir = os.environ.get("PION_CACHE_DIR") or os.path.expanduser("~/.cache/pion/cas")
    os.makedirs(cas_dir, exist_ok=True)
    iso_cas = os.path.join(tmp_dir, "cas")
    tb_dir = os.path.join(iso_cas, "testbin")
    os.makedirs(tb_dir, exist_ok=True)
    for sub in ("obj", "sig", "ccver", "ssa", "bin", "pins"):
        real_sub = os.path.join(cas_dir, sub)
        os.makedirs(real_sub, exist_ok=True)
        os.symlink(real_sub, os.path.join(iso_cas, sub))
    env = os.environ.copy()
    env["PION_CACHE_DIR"] = iso_cas
    r = subprocess.run(
        [pionc, "test", "--release", "--filter", "__pion_ci_build_only_no_match__", pkg_dir],
        capture_output=True,
        text=True,
        env=env,
    )
    if r.returncode != 0:
        sys.stderr.write(f"FAIL: pionc test build failed for {pkg_dir}:\n{r.stdout}\n{r.stderr}\n")
        sys.exit(2)
    bins = [
        p
        for p in glob.glob(os.path.join(tb_dir, "*"))
        if os.path.isfile(p) and os.access(p, os.X_OK)
    ]
    if not bins:
        # `pionc test` skipped linking when 0 tests matched; link once using a real test name.
        subprocess.run(
            [pionc, "test", "--release", "--filter", fallback_filter, pkg_dir],
            capture_output=True,
            text=True,
            env=env,
        )
        bins = [
            p
            for p in glob.glob(os.path.join(tb_dir, "*"))
            if os.path.isfile(p) and os.access(p, os.X_OK)
        ]
    if len(bins) != 1:
        sys.stderr.write(f"FAIL: expected 1 compiled testbin in {tb_dir}, found {len(bins)}: {bins}\n")
        sys.exit(2)
    return bins[0]


def run_chunk(testbin: str, chunk: list[tuple[int, str]], chunk_size: int) -> list[tuple[str, bool, str]]:
    sentinel = "__PION_SHARD_DONE__"
    if len(chunk) > 1:
        cmd = [testbin, "-2", sentinel] + [str(idx) for idx, _ in chunk]
        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode == 0 and sentinel in r.stdout:
            return [(name, True, "") for _, name in chunk]
    # Isolate individual test results on chunk failure (or single-test chunk)
    out: list[tuple[str, bool, str]] = []
    for idx, name in chunk:
        r2 = subprocess.run([testbin, "-2", sentinel, str(idx)], capture_output=True, text=True)
        if r2.returncode == 0 and sentinel in r2.stdout:
            out.append((name, True, ""))
        else:
            detail = (r2.stderr + "\n" + r2.stdout).strip()[-800:]
            out.append((name, False, detail))
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("pkg_dir")
    ap.add_argument("--shard", required=True, help="1-indexed k/N (e.g. 1/4)")
    ap.add_argument("--include-file-substr", action="append", default=[])
    ap.add_argument("--exclude-file-substr", action="append", default=[])
    ap.add_argument("--known-fail-file", default=None)
    ap.add_argument("--chunk-size", type=int, default=8)
    ap.add_argument("--jobs", type=int, default=max(1, min(os.cpu_count() or 4, 4)))
    args = ap.parse_args()

    k_s, n_s = args.shard.split("/")
    k, n = int(k_s), int(n_s)
    assert 1 <= k <= n, f"invalid shard {args.shard}"

    pionc = os.environ.get("PIONC", "pionc")
    all_tests = discover_tests(args.pkg_dir)
    if not all_tests:
        print(f"No tests found in {args.pkg_dir}")
        return 0

    selected: list[tuple[int, str]] = []
    for idx, fn, name in all_tests:
        if args.include_file_substr and not any(s in fn for s in args.include_file_substr):
            continue
        if args.exclude_file_substr and any(s in fn for s in args.exclude_file_substr):
            continue
        selected.append((idx, name))

    shard_tests = [pair for i, pair in enumerate(selected) if (i % n) == (k - 1)]
    known_fails = load_known_fails(args.known_fail_file)
    print(
        f"Shard {k}/{n} for {args.pkg_dir}: {len(shard_tests)}/{len(selected)} tests "
        f"(total pkg tests={len(all_tests)}, jobs={args.jobs}, chunk={args.chunk_size}, known_fails={len(known_fails)})",
        flush=True,
    )
    if not shard_tests:
        return 0

    t0 = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="pion-shard-") as tmp_dir:
        testbin = build_and_find_testbin(pionc, args.pkg_dir, tmp_dir, all_tests[0][2])
        chunks = [shard_tests[i : i + args.chunk_size] for i in range(0, len(shard_tests), args.chunk_size)]
        results: list[tuple[str, bool, str]] = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs) as ex:
            for batch in ex.map(lambda c: run_chunk(testbin, c, args.chunk_size), chunks):
                results.extend(batch)
    elapsed = time.monotonic() - t0

    passed = 0
    expected_failed = 0
    unexpected_failed: list[tuple[str, str]] = []
    unexpected_passed: list[str] = []
    for name, ok, detail in results:
        if ok:
            passed += 1
            if name in known_fails:
                unexpected_passed.append(name)
        else:
            if name in known_fails:
                expected_failed += 1
            else:
                unexpected_failed.append((name, detail))

    print(
        f"Shard {k}/{n} done in {elapsed:.1f}s: "
        f"passed={passed}, expected_upstream_red={expected_failed}, unexpected_failed={len(unexpected_failed)}",
        flush=True,
    )
    for name in unexpected_passed:
        print(f"::notice::Known upstream-red test now PASSES (remove from allowlist): {name}", flush=True)
    for name, detail in unexpected_failed:
        print(f"::error::FAIL: {name}\n{detail}", flush=True)
    return 1 if unexpected_failed else 0


if __name__ == "__main__":
    sys.exit(main())
