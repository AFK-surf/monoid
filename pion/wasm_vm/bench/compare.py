#!/usr/bin/env python3
"""Interleaved same-machine comparison: pion/wasm_vm vs wasmi 1.x, with a speed gate.

Usage: compare.py <bench.wasm> <wasm_vm_bench> <wasmi_ref> [rounds]
                  [--min-geomean X] [--min-case Y] [--wasmi-compilation eager|lazy-translation]

Each round runs every runner once (fuel on/off where it applies), in rotating order,
so load drift on the machine hits all of them alike. Per workload it reports the
median over rounds of each run's median, checks every checksum matches wasmi's, and
prints the speedup tables as Markdown.

The gate (`bench/README.md`'s pass marks by default) is judged with fuel on and with
fuel off alike: every one of the six workloads must reach `--min-case` and their
geometric mean `--min-geomean` (speedup = wasmi time / wasm_vm time). Exit status:
0 all pass, 1 a runner failed or a checksum differs, 2 the speed gate failed (each
violation printed). `--min-geomean 0 --min-case 0` reports without gating.
"""
import argparse, math, statistics, subprocess, sys

REQUIRED = ['fib_rec', 'sieve_100k', 'sha256_64kb', 'json_filter_1k', 'sched_score_100', 'cold_instantiate']
# Reported beside the six, outside the geometric means and the gate.
EXTRA = ['warm_instantiate']
MIN_GEOMEAN = 0.85
MIN_CASE = 0.65
SIDES = ['fuel', 'no fuel']


def parse_args(argv):
    p = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    p.add_argument('wasm')
    p.add_argument('vm')
    p.add_argument('wasmi')
    p.add_argument('rounds', nargs='?', type=int, default=5)
    p.add_argument('--min-geomean', type=float, default=MIN_GEOMEAN)
    p.add_argument('--min-case', type=float, default=MIN_CASE)
    p.add_argument('--wasmi-compilation', choices=['eager', 'lazy-translation'], default='eager')
    return p.parse_args(argv)


def gm(xs):
    return math.exp(sum(math.log(x) for x in xs) / len(xs))


def run_rounds(runs, rounds):
    """Runs every runner `rounds` times, interleaved; returns (times, checksums) or exits 1."""
    order = list(runs)
    res = {k: {} for k in runs}
    sums = {k: {} for k in runs}
    for r in range(rounds):
        rot = order[r % len(order):] + order[:r % len(order)]
        for k in rot:
            proc = subprocess.run(runs[k], capture_output=True, text=True)
            if proc.returncode != 0:
                print(f'FAILED: {k} round {r + 1} exited {proc.returncode}: {proc.stderr.strip()[-400:]}', file=sys.stderr)
                sys.exit(1)
            seen = {}
            for line in proc.stdout.splitlines():
                name, med, _mn, cs = line.split('\t')
                seen[name] = seen.get(name, 0) + 1
                res[k].setdefault(name, []).append(float(med))
                sums[k].setdefault(name, set()).add(cs)
            # Every round of every runner reports each workload exactly once.
            bad = {n: seen.get(n, 0) for n in REQUIRED + EXTRA if seen.get(n, 0) != 1}
            if bad:
                print(f'FAILED: {k} round {r + 1} reported {bad}', file=sys.stderr)
                sys.exit(1)
        print(f'round {r + 1}/{rounds} done', file=sys.stderr)
    return res, sums


def speedups(med):
    """{side: {workload: wasmi time / wasm_vm time}} over the six workloads and the extra ones."""
    return {side: {n: med[f'wasmi ({side})'][n] / med[f'wasm_vm ({side})'][n] for n in REQUIRED + EXTRA} for side in SIDES}


def gate(sp, min_geomean, min_case):
    """Violations of the speed gate (empty when it passes)."""
    out = []
    for side in SIDES:
        for n in REQUIRED:
            if sp[side][n] < min_case:
                out.append(f'{n} ({side}): {sp[side][n]:.2f}x < {min_case:.2f}x')
        g = gm([sp[side][n] for n in REQUIRED])
        if g < min_geomean:
            out.append(f'geomean ({side}): {g:.2f}x < {min_geomean:.2f}x')
    return out


def main(argv=None):
    a = parse_args(sys.argv[1:] if argv is None else argv)
    runs = {
        'wasm_vm (fuel)': [a.vm, a.wasm, 'fuel', '5'],
        'wasm_vm (no fuel)': [a.vm, a.wasm, 'nofuel', '5'],
        'wasmi (fuel)': [a.wasmi, a.wasm, 'fuel', '5', a.wasmi_compilation],
        'wasmi (no fuel)': [a.wasmi, a.wasm, 'nofuel', '5', a.wasmi_compilation],
    }
    res, sums = run_rounds(runs, a.rounds)
    med = {k: {n: statistics.median(v) for n, v in res[k].items()} for k in runs}
    names = REQUIRED + EXTRA
    sp = speedups(med)
    print(f'wasmi compilation: {a.wasmi_compilation}')
    print('| workload | wasm_vm fuel (ms) | wasm_vm no-fuel (ms) | wasmi fuel (ms) | wasmi no-fuel (ms) | vs wasmi (fuel) | vs wasmi (no fuel) | checksum |')
    print('|---|---:|---:|---:|---:|---:|---:|---|')
    mixed = []
    for n in names:
        cs = next(iter(sums['wasmi (fuel)'][n]))
        same = all(sums[k][n] == {cs} for k in runs)
        if not same:
            mixed.append(n)
        print(f'| {n} | {med["wasm_vm (fuel)"][n]:.3f} | {med["wasm_vm (no fuel)"][n]:.3f} | {med["wasmi (fuel)"][n]:.3f} | '
              f'{med["wasmi (no fuel)"][n]:.3f} | {sp["fuel"][n]:.2f}x | {sp["no fuel"][n]:.2f}x | `{cs}` {"same x4" if same else "MISMATCH"} |')
    g = {side: gm([sp[side][n] for n in REQUIRED]) for side in SIDES}
    print(f'| **geomean (6 workloads)** | | | | | **{g["fuel"]:.2f}x** | **{g["no fuel"]:.2f}x** | {"all equal" if not mixed else "MISMATCH"} |')
    print(f'\nrounds: {a.rounds}; speedup = wasmi time / wasm_vm time (>1 means wasm_vm is faster)')
    if mixed:
        print(f'FAILED: checksum mismatch or inconsistent across rounds: {mixed}', file=sys.stderr)
        return 1
    bad = gate(sp, a.min_geomean, a.min_case)
    if bad:
        print(f'FAILED: speed gate (geomean >= {a.min_geomean:.2f}x, each workload >= {a.min_case:.2f}x, fuel on and off):', file=sys.stderr)
        for v in bad:
            print(f'  {v}', file=sys.stderr)
        return 2
    print(f'speed gate: pass (geomean >= {a.min_geomean:.2f}x, each workload >= {a.min_case:.2f}x, fuel on and off)', file=sys.stderr)
    return 0


if __name__ == '__main__':
    sys.exit(main())
