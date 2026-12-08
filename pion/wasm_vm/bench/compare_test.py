#!/usr/bin/env python3
"""Unit tests for bench/compare.py's speed gate + real runner checksum verification.

Usage:
  python3 compare_test.py                          # synthetic compare.py unit tests only
  python3 compare_test.py <wasm_vm_bench> <bench.wasm>  # + real runner checksum check vs expected.txt
"""
import os, stat, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
COMPARE = os.path.join(HERE, 'compare.py')
NAMES = [
    'fib_rec',
    'sieve_100k',
    'sha256_64kb',
    'json_filter_1k',
    'sched_score_100',
    'cold_instantiate',
    'warm_instantiate',
]
DEFAULT_SUMS = {n: f'{i + 1:016x}' for i, n in enumerate(NAMES)}


def times(scale=1.0, fuel_only=None):
    fuel_only = fuel_only or {}
    return {
        'fuel': {n: 10.0 * scale * fuel_only.get(n, 1.0) for n in NAMES},
        'nofuel': {n: 10.0 * scale for n in NAMES},
    }


class CompareGateTest(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.td.cleanup()

    def runner(self, name, table, sums=None, skip=None, fail=False, mode=None):
        sums = {**DEFAULT_SUMS, **(sums or {})}
        skip = set(skip or [])
        path = os.path.join(self.td.name, name)
        with open(path, 'w') as f:
            f.write('#!/usr/bin/env python3\nimport sys\nnan = float("nan")\ninf = float("inf")\n')
            if fail:
                f.write('print("boom", file=sys.stderr)\nsys.exit(3)\n')
            else:
                if mode is not None:
                    f.write(f'if len(sys.argv) < 5 or sys.argv[4] != {mode!r}:\n')
                    f.write(f'    print(f"bad mode {{sys.argv}}", file=sys.stderr); sys.exit(4)\n')
                f.write(f'table = {table!r}\nsums = {sums!r}\nskip = {skip!r}\n')
                f.write('side = sys.argv[2]\n')
                f.write('for n, v in table[side].items():\n')
                f.write('    if n not in skip:\n')
                f.write('        print(f"{n}\\t{v:.4f}\\t{v:.4f}\\t{sums[n]}")\n')
        os.chmod(path, os.stat(path).st_mode | stat.S_IXUSR)
        return path

    def compare(self, vm, wasmi, *extra):
        cp = subprocess.run(
            [sys.executable, COMPARE, 'dummy.wasm', vm, wasmi, '1', *extra],
            capture_output=True,
            text=True,
        )
        return cp.returncode, cp.stdout, cp.stderr

    def test_equal_speed_passes(self):
        code, out, err = self.compare(self.runner('vm', times()), self.runner('wasmi', times()))
        self.assertEqual(code, 0, err)
        self.assertIn('**1.00x**', out)
        self.assertIn('speed gate: pass', err)

    def test_hundred_times_slower_fails(self):
        code, _out, err = self.compare(self.runner('vm', times(100.0)), self.runner('wasmi', times()))
        self.assertEqual(code, 2, err)
        for n in NAMES[:6]:
            self.assertIn(f'{n} (fuel): 0.01x < 0.48x', err)
            self.assertIn(f'{n} (no fuel): 0.01x < 0.48x', err)
        self.assertIn('geomean (fuel): 0.01x < 0.65x', err)
        self.assertIn('geomean (no fuel): 0.01x < 0.65x', err)

    def test_one_slow_workload_on_one_side_fails(self):
        code, _out, err = self.compare(
            self.runner('vm', times(fuel_only={'cold_instantiate': 1 / 0.40})),
            self.runner('wasmi', times()),
        )
        self.assertEqual(code, 2, err)
        self.assertIn('cold_instantiate (fuel): 0.40x < 0.48x', err)
        self.assertNotIn('(no fuel)', err)
        self.assertNotIn('geomean (', err)

    def test_low_geomean_fails_with_every_workload_above_the_floor(self):
        code, _out, err = self.compare(self.runner('vm', times(1 / 0.55)), self.runner('wasmi', times()))
        self.assertEqual(code, 2, err)
        self.assertIn('geomean (fuel): 0.55x < 0.65x', err)
        self.assertNotIn('< 0.48x', err)

    def test_slow_extra_workload_is_not_gated(self):
        code, _out, err = self.compare(
            self.runner('vm', times(fuel_only={'warm_instantiate': 100.0})),
            self.runner('wasmi', times()),
        )
        self.assertEqual(code, 0, err)

    def test_thresholds_are_flags(self):
        slow = self.runner('vm', times(100.0))
        wasmi = self.runner('wasmi', times())
        self.assertEqual(self.compare(slow, wasmi, '--min-geomean', '0', '--min-case', '0')[0], 0)
        code, _out, err = self.compare(
            self.runner('vm2', times(1 / 0.9)),
            wasmi,
            '--min-geomean',
            '0.95',
            '--min-case',
            '0.92',
        )
        self.assertEqual(code, 2, err)
        self.assertIn('fib_rec (fuel): 0.90x < 0.92x', err)
        self.assertIn('geomean (no fuel): 0.90x < 0.95x', err)

    def test_checksum_mismatch_fails_before_the_gate(self):
        code, _out, err = self.compare(
            self.runner('vm', times(), sums={'sha256_64kb': 'ffffffffffffffff'}),
            self.runner('wasmi', times()),
        )
        self.assertEqual(code, 1, err)
        self.assertIn('sha256_64kb', err)

    def test_missing_workload_fails(self):
        code, _out, err = self.compare(
            self.runner('vm', times(), skip=['cold_instantiate']),
            self.runner('wasmi', times()),
        )
        self.assertEqual(code, 1, err)
        self.assertIn("'cold_instantiate': 0", err)

    def test_runner_failure_fails(self):
        code, _out, err = self.compare(self.runner('vm', times(), fail=True), self.runner('wasmi', times()))
        self.assertEqual(code, 1, err)
        self.assertIn('exited 3', err)

    def test_compilation_mode_reaches_wasmi(self):
        vm = self.runner('vm', times())
        code, out, err = self.compare(vm, self.runner('wasmi', times(), mode='eager'), '--wasmi-compilation', 'eager')
        self.assertEqual(code, 0, err)
        self.assertIn('wasmi compilation: eager', out)
        # Default is lazy-translation, so an eager-only stub fails without the flag.
        self.assertEqual(self.compare(vm, self.runner('wasmi2', times(), mode='eager'))[0], 1)

    def test_samples_flag_validation(self):
        vm = self.runner('vm', times())
        wasmi = self.runner('wasmi', times())
        self.assertEqual(self.compare(vm, wasmi, '--samples', '0')[0], 1)
        code, _out, err = self.compare(vm, wasmi, '--samples', '3')
        self.assertEqual(code, 0, err)

    def test_invalid_timings_and_thresholds_rejected(self):
        wasmi = self.runner('wasmi', times())
        for bad_val in (float('nan'), float('inf'), 0.0, -1.0):
            bad_table = times()
            bad_table['fuel']['fib_rec'] = bad_val
            bad_vm = self.runner(f'vm_bad_{str(bad_val)}', bad_table)
            code, _out, err = self.compare(bad_vm, wasmi)
            self.assertEqual(code, 1, err)
            self.assertIn('non-finite or non-positive', err)
        good_vm = self.runner('vm_good', times())
        for flag in ('--min-geomean', '--min-case'):
            for bad in ('nan', 'inf', '-0.1'):
                code, _out, _err = self.compare(good_vm, wasmi, flag, bad)
                self.assertEqual(code, 1)


def check_real_runner(vm, wasm):
    """One sample of every workload, fuel on and off: checksums as in `expected.txt` (wasmi's)."""
    want = dict(line.split('\t') for line in open(os.path.join(HERE, 'expected.txt')).read().splitlines() if line.strip())
    ok = True
    for fuel in ('fuel', 'nofuel'):
        out = subprocess.run([vm, wasm, fuel, '1'], capture_output=True, text=True, check=True).stdout
        got = {line.split('\t')[0]: line.split('\t')[3] for line in out.splitlines() if line.strip()}
        if got != want:
            print(f'FAILED: {vm} {fuel}: checksums {got} != expected.txt {want}', file=sys.stderr)
            ok = False
    if ok:
        print(f'real runner: {len(want)} workloads, fuel on and off, checksums equal expected.txt', file=sys.stderr)
    return ok


if __name__ == '__main__':
    real = sys.argv[1:3]
    result = unittest.main(argv=[sys.argv[0]], exit=False).result
    ok = result.wasSuccessful()
    if len(real) == 2:
        ok = check_real_runner(*real) and ok
    sys.exit(0 if ok else 1)
