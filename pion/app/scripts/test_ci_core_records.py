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
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import ci_core_tests  # noqa: E402

RAN = re.compile(r"^test result: (?:ok|FAILED)\. ([0-9]+) passed; ([0-9]+) failed", re.M)
GOOD, BAD = "x + 1", "x + 2"


class RecordsTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.dir = Path(directory.name)
        self.ws, self.cache, self.base = self.dir / "ws", self.dir / "cache", self.dir / "base.json"
        self.put("pion.toml", '[workspace]\nmembers = ["packages/low", "packages/mid", "packages/sync"]\n')
        for name, deps in (("low", ""), ("mid", 'low = { path = "../low" }\n'), ("sync", 'low = { path = "../low" }\nmid = { path = "../mid" }\n')):
            self.put(f"packages/{name}/pion.toml", f'[package]\nname = "{name}"\nversion = "0.1.0"\n\n[dependencies]\n{deps}')
        self.low(GOOD)
        self.put("packages/mid/src/mid.pion", 'import "low"\n\npub fn twice(x : Int) -> Int { low::next(low::next(x)) }\n')
        self.put("packages/mid/src/mid_test.pion", 'test "two on" { if twice(1) != 3 { panic("twice") } }\ntest "alone" { if 1 + 1 != 2 { panic("sum") } }\n')
        self.put("packages/sync/src/sync.pion", 'import "low"\nimport "mid"\n\npub fn thrice(x : Int) -> Int { low::next(mid::twice(x)) }\n')
        self.put("packages/sync/src/sync_test.pion", 'test "three on" { if thrice(1) != 4 { panic("thrice") } }\ntest "apart" { if 2 + 2 != 4 { panic("sum") } }\n')

    def put(self, name, text):
        path = self.ws / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def low(self, body):
        self.put("packages/low/src/low.pion", f"pub fn next(x : Int) -> Int {{ {body} }}\n")

    def asked(self, *args):
        env = {**os.environ, "PION_CACHE_DIR": str(self.cache), "PION_CAS_TRACE": "1"}
        env.pop("CORE_TEST_DEADLINE", None)
        done = subprocess.run([sys.executable, "-B", str(HERE / "ci_core_tests.py"), "--release", *args, str(self.ws)],
                              env=env, text=True, capture_output=True, timeout=120)
        ran = [(int(ok), int(bad)) for ok, bad in RAN.findall(done.stdout)]
        return done.returncode, sum(ok for ok, _ in ran), sum(bad for _, bad in ran), done.stdout + done.stderr

    def build(self):
        code, _, _, said = self.asked("--no-run")
        self.assertEqual(code, 0, said)

    def records(self):
        return {p.relative_to(self.cache): p.read_bytes() for p in self.cache.glob("*/*.reach")}

    def forget_sums(self):
        # (what pionc made of the records last time, kept by the objects' keys: gone, it reads the records themselves)
        shutil.rmtree(self.cache / "reachfp", ignore_errors=True)

    def passed_before(self):
        """The tests passed on the good sources, and left the baseline."""
        code, ok, bad, said = self.asked("--write-reach", str(self.base))
        self.assertEqual((code, ok, bad), (0, 4, 0), said)
        self.assertIs(json.loads(self.base.read_text())["verified"], True)

    def test_a_build_leaves_the_records_and_a_later_run_takes_them(self):
        self.build()
        self.assertTrue(self.records())
        code, ok, bad, said = self.asked("--write-reach", str(self.base))
        self.assertEqual((code, ok, bad), (0, 4, 0), said)
        self.assertNotIn("REBUILD_REACH", said)
        # (all of them spared only by a run that passed them)
        code, ok, bad, said = self.asked("--affected-from", str(self.base))
        self.assertEqual((code, ok, bad), (0, 0, 0), said)

    def test_the_cache_packed_for_the_next_job_says_whose_records_it_has(self):
        self.build()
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
        self.low(BAD)
        built = self.dir / "built.json"
        code, _, _, said = self.asked("--no-run", "--write-reach", str(built))
        self.assertEqual(code, 0, said)
        self.assertIs(json.loads(built.read_text())["verified"], False)
        self.assertEqual(list((self.cache / "testres").glob("*")), [])
        code, ok, bad, said = self.asked("--affected-from", str(built))
        self.assertEqual((code, ok, bad), (1, 2, 2), said)

    def broken_runs(self, spoil):
        """The baseline passed; a build of sources that break two tests; its records spoiled; the run after it."""
        self.passed_before()
        before = self.records()
        self.low(BAD)
        self.build()
        made = {name: raw for name, raw in self.records().items() if name not in before}
        self.assertTrue(made)
        self.forget_sums()
        spoil(before, made)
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
            with self.subTest(how):
                shutil.rmtree(self.cache, ignore_errors=True)
                self.base.unlink(missing_ok=True)
                self.low(GOOD)

                def spoil(_before, made):
                    for name, raw in made.items():
                        (self.cache / name).write_bytes(spoiled(raw))
                self.assertEqual(self.broken_runs(spoil)[0], 2)


if __name__ == "__main__":
    unittest.main()
