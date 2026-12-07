#!/usr/bin/env python3
"""Interleaved same-machine comparison: pion/wasm_vm vs wasmi 0.45.

Usage: compare.py <bench.wasm> <wasm_vm_bench> <wasmi_ref> [rounds]
Each round runs every runner once (fuel on/off where it applies), in rotating order,
so load drift on the machine hits all of them alike. Per workload it reports the
median over rounds of each run's median, checks every checksum matches wasmi's, and
prints the speedup tables as Markdown.
"""
import math, statistics, subprocess, sys

REQUIRED = ['fib_rec', 'sieve_100k', 'sha256_64kb', 'json_filter_1k', 'sched_score_100', 'cold_instantiate']
wasm, vm, wasmi = sys.argv[1:4]
rounds = int(sys.argv[4]) if len(sys.argv) > 4 else 5
runs = {
    'wasm_vm (fuel)': [vm, wasm, 'fuel', '5'],
    'wasm_vm (no fuel)': [vm, wasm, 'nofuel', '5'],
    'wasmi (fuel)': [wasmi, wasm, 'fuel', '5'],
    'wasmi (no fuel)': [wasmi, wasm, 'nofuel', '5'],
}
order = list(runs)
res = {k: {} for k in runs}
sums = {k: {} for k in runs}
for r in range(rounds):
    rot = order[r % len(order):] + order[:r % len(order)]
    for k in rot:
        out = subprocess.run(runs[k], capture_output=True, text=True, check=True).stdout
        seen = {}
        for line in out.splitlines():
            name, med, _mn, cs = line.split('\t')
            seen[name] = seen.get(name, 0) + 1
            res[k].setdefault(name, []).append(float(med))
            sums[k].setdefault(name, set()).add(cs)
        # Every round of every runner reports each required workload exactly once.
        bad = {n: seen.get(n, 0) for n in REQUIRED if seen.get(n, 0) != 1}
        if bad:
            print(f'FAILED: {k} round {r + 1} reported {bad}', file=sys.stderr)
            sys.exit(1)
    print(f'round {r + 1}/{rounds} done', file=sys.stderr)

names = list(res['wasmi (fuel)'])
for k in runs:
    lacking = [n for n in REQUIRED if n not in res[k]]
    if lacking:
        print(f'FAILED: {k} lacks {lacking}', file=sys.stderr)
        sys.exit(1)
med = {k: {n: statistics.median(v) for n, v in res[k].items()} for k in runs}
ok = all(sums[k][n] == sums['wasmi (fuel)'][n] for k in runs for n in names if n in sums[k]) and all(len(sums[k][n]) == 1 for k in runs for n in sums[k])

def gm(xs):
    return math.exp(sum(math.log(x) for x in xs) / len(xs))

print('| workload | wasm_vm fuel (ms) | wasm_vm no-fuel (ms) | wasmi fuel (ms) | wasmi no-fuel (ms) | vs wasmi (fuel) | vs wasmi (no fuel) | checksum |')
print('|---|---:|---:|---:|---:|---:|---:|---|')
sw, sn = [], []
for n in names:
    a, b = med['wasm_vm (fuel)'][n], med['wasm_vm (no fuel)'][n]
    wf, wn = med['wasmi (fuel)'][n], med['wasmi (no fuel)'][n]
    # warm_instantiate (cached module) is extra: the geomeans cover the six workloads.
    if n != 'warm_instantiate':
        sw.append(wf / a); sn.append(wn / b)
    cs = next(iter(sums['wasmi (fuel)'][n]))
    same = all(sums[k][n] == {cs} for k in runs if n in sums[k])
    print(f'| {n} | {a:.3f} | {b:.3f} | {wf:.3f} | {wn:.3f} | {wf / a:.2f}x | {wn / b:.2f}x | `{cs}` {"same x4" if same else "MISMATCH"} |')
print(f'| **geomean (6 workloads)** | | | | | **{gm(sw):.2f}x** | **{gm(sn):.2f}x** | {"all equal" if ok else "MISMATCH"} |')
missing = [k for k in runs for n in names if n not in res[k]]
mixed = [f'{k}/{n}' for k in runs for n in names if len(sums[k].get(n, set())) > 1]
print(f'\nrounds: {rounds}; speedup = other time / wasm_vm time (>1 means wasm_vm is faster)')

if not ok or missing or mixed:
    print(f'FAILED: checksum mismatch={not ok} missing={missing} inconsistent={mixed}', file=sys.stderr)
    sys.exit(1)
