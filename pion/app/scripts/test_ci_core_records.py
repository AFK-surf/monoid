#!/usr/bin/env python3
"""What a build of the client core's tests leaves in pionc's cache of what each object reaches (`.reach`), held to the
pinned pionc itself: a later run takes it, and one that is gone, of another object or broken never spares a test.

Needs `PIONC`. A workspace of three small packages in a cache of its own, no network.
"""
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import ci_core_tests  # noqa: E402

RAN = re.compile(r"^test result: (?:ok|FAILED)\. ([0-9]+) passed; ([0-9]+) failed", re.M)
GOOD, BAD = "x + 1", "x + 2"


class _Stream:
    def __init__(self, raw):
        self.buffer = raw

    def write(self, text: str) -> int:
        return self.buffer.write(text.encode())

    def flush(self) -> None:
        self.buffer.flush()


def _put(ws: Path, name: str, text: str) -> None:
    path = ws / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)


def _low(ws: Path, body: str) -> None:
    _put(ws, "packages/low/src/low.pion", f"pub fn next(x : Int) -> Int {{ {body} }}\n")


def _asked(ws: Path, cache: Path, *args: str):
    # Call `ci_core_tests.main` in-process to avoid re-importing `ci_plan_pion_ui` under `python3 -B` on every call;
    # pionc itself still runs as real subprocesses. Redirect both Python streams and OS fds 1/2 (unbuffered) to capture
    # direct `subprocess.run([pionc, ...])` output (`--no-run --write-reach`).
    keys = ("PION_CACHE_DIR", "PION_CAS_TRACE", "CORE_TEST_DEADLINE")
    saved_env = {k: os.environ.get(k) for k in keys}
    saved_sig = {s: signal.getsignal(s) for s in (signal.SIGTERM, signal.SIGINT)}
    saved_out, saved_err = sys.stdout, sys.stderr
    saved_fd1, saved_fd2 = os.dup(1), os.dup(2)
    with tempfile.TemporaryFile("w+b", buffering=0) as out_f, tempfile.TemporaryFile("w+b", buffering=0) as err_f:
        try:
            saved_out.flush()
            saved_err.flush()
            os.environ["PION_CACHE_DIR"] = str(cache)
            os.environ["PION_CAS_TRACE"] = "1"
            os.environ.pop("CORE_TEST_DEADLINE", None)
            os.dup2(out_f.fileno(), 1)
            os.dup2(err_f.fileno(), 2)
            sys.stdout = _Stream(out_f)
            sys.stderr = _Stream(err_f)
            try:
                code = ci_core_tests.main(["--release", *args, str(ws)])
            except SystemExit as e:
                code = e.code if isinstance(e.code, int) else 1
            sys.stdout.flush()
            sys.stderr.flush()
        finally:
            sys.stdout, sys.stderr = saved_out, saved_err
            os.dup2(saved_fd1, 1)
            os.dup2(saved_fd2, 2)
            os.close(saved_fd1)
            os.close(saved_fd2)
            for s, handler in saved_sig.items():
                signal.signal(s, handler)
            for k, val in saved_env.items():
                if val is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = val
        out_f.seek(0)
        err_f.seek(0)
        stdout = out_f.read().decode(errors="replace")
        stderr = err_f.read().decode(errors="replace")
    ran = [(int(ok), int(bad)) for ok, bad in RAN.findall(stdout)]
    return code, sum(ok for ok, _ in ran), sum(bad for _, bad in ran), stdout + stderr


def _records(cache: Path) -> dict[Path, bytes]:
    return {p.relative_to(cache): p.read_bytes() for p in cache.glob("*/*.reach")}


class RecordsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        directory = tempfile.TemporaryDirectory()
        cls.addClassCleanup(directory.cleanup)
        root = Path(directory.name)

        # Read-only templates built once with the real pinned pionc and copied per test for isolation.
        cls.tpl_good_ws = root / "good-ws"
        _put(cls.tpl_good_ws, "pion.toml", '[workspace]\nmembers = ["packages/low", "packages/mid", "packages/sync"]\n')
        for name, deps in (("low", ""), ("mid", 'low = { path = "../low" }\n'), ("sync", 'low = { path = "../low" }\nmid = { path = "../mid" }\n')):
            _put(cls.tpl_good_ws, f"packages/{name}/pion.toml", f'[package]\nname = "{name}"\nversion = "0.1.0"\n\n[dependencies]\n{deps}')
        _low(cls.tpl_good_ws, GOOD)
        _put(cls.tpl_good_ws, "packages/mid/src/mid.pion", 'import "low"\n\npub fn twice(x : Int) -> Int { low::next(low::next(x)) }\n')
        _put(cls.tpl_good_ws, "packages/mid/src/mid_test.pion", 'test "two on" { if twice(1) != 3 { panic("twice") } }\ntest "alone" { if 1 + 1 != 2 { panic("sum") } }\n')
        _put(cls.tpl_good_ws, "packages/sync/src/sync.pion", 'import "low"\nimport "mid"\n\npub fn thrice(x : Int) -> Int { low::next(mid::twice(x)) }\n')
        _put(cls.tpl_good_ws, "packages/sync/src/sync_test.pion", 'test "three on" { if thrice(1) != 4 { panic("thrice") } }\ntest "apart" { if 2 + 2 != 4 { panic("sum") } }\n')

        cls.tpl_good_built_cache = root / "good-built-cache"
        cls.tpl_good_built_cache.mkdir()
        code, _, _, said = _asked(cls.tpl_good_ws, cls.tpl_good_built_cache, "--no-run")
        if code != 0:
            raise AssertionError(said)
        cls.good_built_records = _records(cls.tpl_good_built_cache)

        cls.tpl_good_passed_cache = root / "good-passed-cache"
        shutil.copytree(cls.tpl_good_built_cache, cls.tpl_good_passed_cache)
        cls.tpl_good_base = root / "good-base.json"
        cls.good_passed = _asked(cls.tpl_good_ws, cls.tpl_good_passed_cache, "--write-reach", str(cls.tpl_good_base))
        if cls.good_passed[0] != 0:
            raise AssertionError(cls.good_passed[3])
        cls.good_records = _records(cls.tpl_good_passed_cache)

        cls.tpl_bad_ws = root / "bad-ws"
        shutil.copytree(cls.tpl_good_ws, cls.tpl_bad_ws)
        _low(cls.tpl_bad_ws, BAD)
        cls.tpl_bad_built_cache = root / "bad-built-cache"
        shutil.copytree(cls.tpl_good_passed_cache, cls.tpl_bad_built_cache)
        code, _, _, said = _asked(cls.tpl_bad_ws, cls.tpl_bad_built_cache, "--no-run")
        if code != 0:
            raise AssertionError(said)
        cls.bad_made = {name: raw for name, raw in _records(cls.tpl_bad_built_cache).items() if name not in cls.good_records}

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.dir = Path(directory.name)
        self.ws, self.cache, self.base = self.dir / "ws", self.dir / "cache", self.dir / "base.json"

    def use(self, ws: Path, cache: Path, base: Path | None = None, root: Path | None = None) -> None:
        target = self.dir if root is None else root
        self.ws, self.cache, self.base = target / "ws", target / "cache", target / "base.json"
        shutil.copytree(ws, self.ws)
        shutil.copytree(cache, self.cache)
        if base is not None:
            shutil.copy2(base, self.base)

    def low(self, body):
        _low(self.ws, body)

    def asked(self, *args):
        return _asked(self.ws, self.cache, *args)

    def records(self):
        return _records(self.cache)

    def forget_sums(self):
        # (what pionc made of the records last time, kept by the objects' keys: gone, it reads the records themselves)
        shutil.rmtree(self.cache / "reachfp", ignore_errors=True)

    def test_a_build_leaves_the_records_and_a_later_run_takes_them(self):
        self.assertTrue(self.good_built_records)
        code, ok, bad, said = self.good_passed
        self.assertEqual((code, ok, bad), (0, 4, 0), said)
        self.assertNotIn("REBUILD_REACH", said)
        self.assertIs(json.loads(self.tpl_good_base.read_text())["verified"], True)
        # (all of them spared only by a run that passed them)
        self.use(self.tpl_good_ws, self.tpl_good_passed_cache, self.tpl_good_base)
        code, ok, bad, said = self.asked("--affected-from", str(self.base))
        self.assertEqual((code, ok, bad), (0, 0, 0), said)

    def test_the_cache_packed_for_the_next_job_says_whose_records_it_has(self):
        self.use(self.tpl_good_ws, self.tpl_good_built_cache)
        mark, had = self.cache / ci_core_tests.RECORDS_OF, self.records()
        said = mark.read_text()
        packed = subprocess.run([os.environ["PIONC"], "cache", "pack-ci", "--drop-ssa", "--max-mb", "1024", "--git-dir", str(self.dir / "no-git")],
                                env={**os.environ, "PION_CACHE_DIR": str(self.cache)}, text=True, capture_output=True, timeout=60)
        self.assertEqual(packed.returncode, 0, packed.stdout + packed.stderr)
        self.assertEqual((mark.read_text(), self.records()), (said, had))
        # (so the next build makes its own beside its objects, in one pionc)
        self.low("x + 3")
        code, _, _, told = self.asked("--no-run")
        self.assertEqual((code, told.count("test build: ok")), (0, 1), told)
        self.assertNotIn("REBUILD_REACH", told)
        self.assertTrue(self.records().keys() - had.keys())

    def test_a_build_says_of_no_test_that_it_passed(self):
        # (starts from the `--no-run` template so `testres/` is empty)
        self.use(self.tpl_good_ws, self.tpl_good_built_cache)
        self.low(BAD)
        built = self.dir / "built.json"
        code, _, _, said = self.asked("--no-run", "--write-reach", str(built))
        self.assertEqual(code, 0, said)
        self.assertIs(json.loads(built.read_text())["verified"], False)
        self.assertEqual(list((self.cache / "testres").glob("*")), [])
        code, ok, bad, said = self.asked("--affected-from", str(built))
        self.assertEqual((code, ok, bad), (1, 2, 2), said)

    def broken_runs(self, spoil, root: Path | None = None):
        """The baseline passed; a build of sources that break two tests; its records spoiled; the run after it."""
        self.use(self.tpl_bad_ws, self.tpl_bad_built_cache, self.tpl_good_base, root=root)
        self.assertIs(json.loads(self.base.read_text())["verified"], True)
        self.assertTrue(self.bad_made)
        self.forget_sums()
        spoil(self.good_records, self.bad_made)
        code, ok, bad, said = self.asked("--affected-from", str(self.base))
        self.assertEqual((code, bad), (1, 2), said)
        return ok, said

    def test_records_gone_are_made_again(self):
        def spoil(_before, _made):
            for name in self.records():
                (self.cache / name).unlink()
        _, said = self.broken_runs(spoil)
        self.assertIn("REBUILD_REACH reason=reach_missing", said)

    def test_records_of_another_object_run_every_test(self):
        # (the worst there is: the former object's, by which nothing changed)
        def spoil(before, made):
            for name in made:
                (self.cache / name).write_bytes(next(raw for old, raw in before.items() if old.parent == name.parent))
        self.assertEqual(self.broken_runs(spoil)[0], 2)

    def test_records_that_cannot_be_read_run_every_test(self):
        for how, spoiled in (("cut", lambda raw: raw[:len(raw) // 2]), ("changed", lambda raw: raw[:-20] + b"0" * 20), ("empty", lambda raw: b"\n")):
            with self.subTest(how), tempfile.TemporaryDirectory() as sub:
                def spoil(_before, made):
                    for name, raw in made.items():
                        (self.cache / name).write_bytes(spoiled(raw))
                self.assertEqual(self.broken_runs(spoil, root=Path(sub))[0], 2)


if __name__ == "__main__":
    unittest.main()
