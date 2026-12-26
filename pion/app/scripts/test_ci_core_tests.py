#!/usr/bin/env python3
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import ci_core_tests  # noqa: E402

# A pionc that says what it was asked and does as `plan.json` says of its part: `rest`, `last` or, asked neither, `whole`,
# `noted` where that one is asked for a snapshot too
PIONC = '''#!/usr/bin/env python3
import json, os, subprocess, sys, time
from pathlib import Path
here = Path(__file__).parent
args = sys.argv[1:]
part = "rest" if "--exclude" in args else "last" if "--package" in args else "noted" if "--write-reach" in args else "whole"
plan = json.loads((here / "plan.json").read_text()).get(part, {})
def of(name):
    return args[args.index(name) + 1] if name in args else None
base = of("--affected-from")
(here / f"{part}.asked").write_text(json.dumps({
    "args": args, "nice": os.nice(0), "base": base and Path(base).read_text(),
    "others": sorted(p.name for p in here.glob("*.asked")) + sorted(p.name for p in here.glob("*.ended"))}))
for line in plan.get("err", ["[cas] pkg=store MISS key=p1", "[cas] pkg=sync MISS key=p2"]):
    print(line, file=sys.stderr, flush=True)
if plan.get("hang"):
    # (in a process group of its own, as pionc gives some of its children, and writing into the cache all the while)
    child = subprocess.Popen([sys.executable, "-c", "import signal, sys, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); "
                              "[(open(sys.argv[1], 'a').write('x'), time.sleep(0.01)) for _ in iter(int, 1)]", str(here / f"{part}.written")],
                             preexec_fn=os.setpgrp)
    while not (here / f"{part}.written").exists():
        time.sleep(0.01)
    (here / f"{part}.pids").write_text(f"{os.getpid()} {child.pid}")
    time.sleep(600)
while plan.get("after") and not (here / plan["after"]).exists():
    time.sleep(0.01)
print(plan.get("said", "test result: ok. 3 passed; 0 failed"), flush=True)
if of("--write-reach") and not plan.get("refuses"):
    Path(of("--write-reach")).write_text(json.dumps(plan.get("reach", {
        "format": "reach-snap-v1", "hash_mode": "noline-v1", "verified": True,
        "packages": [{"package": part, "stable_id": f"packages/{part}"}]})))
if part == "noted":
    (Path(os.environ["PION_CACHE_DIR"]) / "testbin" / "made.reach").touch()
(here / f"{part}.ended").touch()
sys.exit(plan.get("code", 0))
'''

# The script by a clock that stands at 1000, goes on by $TOOK as a build it waits for without a limit ends, and is at the time
# it waits until as soon as the build it waits for hangs: how busy the machine is decides nothing.
CLOCKED = f'''
import os, sys, time, types
from pathlib import Path
sys.path.insert(0, {str(HERE)!r})
import ci_core_tests as c
here, now, wait = Path(os.environ["PIONC"]).parent, [1000.0], c.Run.wait
c.time = types.SimpleNamespace(time=lambda: now[0], monotonic=time.monotonic, sleep=time.sleep)
def waited(run, until=None):
    if until is None:
        code = wait(run)
        now[0] += float(os.environ["TOOK"])
        return code
    (here / "until").write_text(str(until))
    hangs = here / "noted.pids"
    while run.proc.poll() is None:
        if hangs.exists() and len(hangs.read_text().split()) == 2:
            now[0] = until
            break
        time.sleep(0.01)
    return wait(run, until)
c.Run.wait = waited
sys.exit(c.main(sys.argv[1:]))
'''


class CoreTestsTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.dir = Path(directory.name)
        self.pionc = self.dir / "pionc"
        self.pionc.write_text(PIONC)
        self.pionc.chmod(0o755)
        self.reach = self.dir / "out" / "reach.json"
        self.reach.parent.mkdir()
        self.reach.write_text("a former run's")
        self.cache = self.dir / "cache"
        (self.cache / "testbin").mkdir(parents=True)

    def start(self, *args, deadline=None, took=0, **plan):
        """`deadline`: seconds from now, by a clock of the test's own (`CLOCKED`), of which a plain build takes `took`."""
        for old in (*self.dir.glob("*.asked"), *self.dir.glob("*.ended")):
            old.unlink()
        (self.dir / "plan.json").write_text(json.dumps(plan))
        env = {**os.environ, "PIONC": str(self.pionc), "PION_CACHE_DIR": str(self.cache)}
        env.pop("CORE_TEST_DEADLINE", None)
        script = [str(HERE / "ci_core_tests.py")]
        if deadline is not None:
            env.update(CORE_TEST_DEADLINE=f"@{1000 + deadline}", TOOK=str(took))
            script = ["-c", CLOCKED]
        return subprocess.Popen([sys.executable, "-B", *script, *args], text=True, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    def run_with(self, *args, **plan):
        proc = self.start(*args, **plan)
        out, err = proc.communicate(timeout=60)
        return proc.returncode, out, err

    def asked(self, part):
        return json.loads((self.dir / f"{part}.asked").read_text())

    def test_the_two_run_beside_each_other_and_leave_one_snapshot(self):
        base = self.dir / "base.json"
        base.write_text("the baseline")
        # (the first ends only once the second has: they run at once)
        code, out, err = self.run_with("--release", "--affected-from", str(base), "--write-reach", str(self.reach), "ws",
                                       rest={"after": "last.ended"})
        self.assertEqual(code, 0, err)
        rest, last = self.asked("rest"), self.asked("last")
        self.assertEqual(rest["args"][:3], ["test", "--exclude", "sync"])
        self.assertEqual(last["args"][:3], ["test", "--package", "sync"])
        for asked in (rest, last):
            self.assertEqual(asked["args"][-2:], ["--release", "ws"])
            self.assertEqual(asked["base"], "the baseline")
        self.assertEqual(rest["args"][rest["args"].index("--affected-from") + 1],
                         last["args"][last["args"].index("--affected-from") + 1])
        self.assertEqual(rest["others"], [])
        self.assertEqual(last["others"], ["rest.asked"])
        self.assertGreater(rest["nice"], last["nice"])
        self.assertEqual(out.count("test result: ok. 3 passed; 0 failed"), 2)
        self.assertIn("[cas] pkg=store MISS", err)
        snap = json.loads(self.reach.read_text())
        self.assertEqual([p["package"] for p in snap["packages"]], ["rest", "last"])
        self.assertEqual(os.listdir(self.reach.parent), ["reach.json"])

    def test_says_how_many_tests_the_baseline_spared(self):
        base = self.dir / "pr-reach" / "reach.json"
        base.parent.mkdir()
        base.write_text("{}")
        asked = ("--affected-from", str(base), "--write-reach", str(self.reach), "ws")
        plan = {part: {"said": f"test result: ok. {ran} passed; 0 failed", "reach": {
            "format": "reach-snap-v1", "verified": True, "packages": [
                {"package": part, "stable_id": part, "tests": [{"name": str(i)} for i in range(held)]}]}}
                for part, ran, held in (("rest", 0, 20), ("last", 3, 100))}
        self.assertIn("client-core tests: 3 run, 117 not run again, as they passed in an earlier run\n", self.run_with(*asked, **plan)[1])
        base.with_name("run").write_text("71\n")
        self.assertIn("client-core tests: 3 run, 117 not run again, as they passed in the pull request's own run 71\n",
                      self.run_with(*asked, **plan)[1])
        # What cannot be counted is said, and fails nothing: every test passed.
        base.with_name("run").write_bytes(b"\xff")
        code, out, _ = self.run_with(*asked, **plan)
        self.assertEqual(code, 0)
        self.assertIn("client-core tests: not counted: UnicodeDecodeError: ", out)
        self.assertTrue(self.reach.exists())
        # Without a baseline none was spared.
        self.assertNotIn("not run again", self.run_with("--write-reach", str(self.reach), "ws", **plan)[1])

    def test_asks_for_no_snapshot_unless_told(self):
        self.assertEqual(self.run_with("ws")[0], 0)
        for part in ("rest", "last"):
            self.assertNotIn("--write-reach", self.asked(part)["args"])
            self.assertNotIn("--affected-from", self.asked(part)["args"])

    def test_the_second_is_run_where_the_first_never_says_it_is_ready(self):
        late = "::warning title=client-core tests ran one after the other::"
        code, out, _ = self.run_with("ws", rest={"err": []})
        self.assertEqual(code, 0)
        self.assertIn("rest.ended", self.asked("last")["others"])
        self.assertIn(late, out)
        # (said as it is with no test to run; a run that failed before it got there says its own failure alone)
        for rest in ({"err": ["[cas] pkg=sync HIT key=p2"], "said": "test result: ok. 0 passed; 0 failed"}, {"err": [], "code": 1}):
            with self.subTest(rest):
                self.assertNotIn(late, self.run_with("ws", rest=rest)[1])

    def test_a_failure_of_either_fails_and_the_other_ends(self):
        for part, other in (("rest", "last"), ("last", "rest")):
            with self.subTest(part):
                code, out, _ = self.run_with("--write-reach", str(self.reach), "ws", **{
                    part: {"code": 1, "said": "test result: FAILED. 2 passed; 1 failed"}, other: {"after": f"{part}.ended"}})
                self.assertEqual(code, 1)
                self.assertIn("test result: FAILED. 2 passed; 1 failed", out)
                self.assertIn("test result: ok. 3 passed; 0 failed", out)
                self.assertEqual(out.count("::error::"), 1)
                self.assertTrue((self.dir / f"{other}.ended").exists())
                self.assertFalse(self.reach.exists())

    def test_a_test_that_passed_only_by_itself_leaves_no_snapshot(self):
        for part in ("rest", "last"):
            with self.subTest(part):
                code, out, _ = self.run_with("--write-reach", str(self.reach), "ws", **{
                    part: {"said": "test result: ok. 3 passed; 0 failed; 1 isolated rerun"}})
                self.assertEqual(code, 0)
                self.assertIn("::warning title=client-core reach snapshot not made::", out)
                self.assertEqual(os.listdir(self.reach.parent), [])

    def test_a_workspace_without_the_package_fails(self):
        # (as pionc refuses either option then: it says so, runs nothing and writes no snapshot)
        refused = {"err": ["error: no package `sync` in workspace pion/client-core"], "said": "", "code": 1, "refuses": True}
        code, out, err = self.run_with("--write-reach", str(self.reach), "ws", rest=refused, last=refused)
        self.assertEqual(code, 1)
        self.assertEqual(out.count("::error::"), 2)
        self.assertIn("no package `sync`", err)
        self.assertFalse(self.reach.exists())

    def test_the_package_run_apart_is_one_of_the_core(self):
        manifest = HERE.parents[1] / "client-core" / "packages" / ci_core_tests.LAST / "pion.toml"
        self.assertIn(f'name = "{ci_core_tests.LAST}"\n', manifest.read_text())

    NOT_MADE = "::warning title=client-core reach records not made::"

    def records(self, of=None):
        """The cache holds records, made by this pionc or by `of`."""
        (self.cache / "testbin" / "old.reach").touch()
        (self.cache / ci_core_tests.RECORDS_OF).write_text((of or ci_core_tests._identity(str(self.pionc))) + "\n")

    def order(self):
        """Which builds were run, the last one's word of those before it."""
        return sorted((p.stem for p in self.dir.glob("*.asked")), key=lambda part: len(self.asked(part)["others"]))

    def gone(self, pids):
        # (killed: gone, or a zombie whoever took it in has not read yet)
        for pid in pids:
            try:
                state = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0]
            except (FileNotFoundError, ProcessLookupError):
                continue
            if state != "Z":
                return False
        return True

    def test_a_build_leaves_the_records_too_where_the_cache_has_them(self):
        self.records()
        code, out, _ = self.run_with("--no-run", "ws")
        self.assertEqual((code, self.order()), (0, ["noted"]))
        args = self.asked("noted")["args"]
        # (the snapshot is asked for what it leaves in the cache alone: gone as the build ends, never a baseline)
        self.assertEqual([args[:2], args[3:]], [["test", "--write-reach"], ["--no-run", "ws"]])
        self.assertFalse(Path(args[2]).parent.exists())
        self.assertEqual(self.reach.read_text(), "a former run's")
        self.assertNotIn("::warning", out)

    def test_without_records_of_this_pionc_the_plain_build_goes_first(self):
        def none():
            (self.cache / ci_core_tests.RECORDS_OF).unlink(missing_ok=True)

        def swept():
            self.records()
            for record in (self.cache / "testbin").glob("*.reach"):
                record.unlink()
        for what, before in (("none", none), ("another pionc's", lambda: self.records(of="0" * 64)), ("swept", swept)):
            with self.subTest(what):
                before()
                self.assertEqual(self.run_with("--no-run", "ws")[0], 0)
                self.assertEqual(self.order(), ["whole", "noted"])
                self.assertEqual(self.asked("whole")["args"], ["test", "--no-run", "ws"])
                # (and the next build finds them)
                self.assertEqual(self.run_with("--no-run", "ws")[0], 0)
                self.assertEqual(self.order(), ["noted"])

    def test_records_that_cannot_be_made_fail_no_build(self):
        for kept, order in ((True, ["noted", "whole"]), (False, ["whole", "noted"])):
            with self.subTest(kept=kept):
                (self.cache / ci_core_tests.RECORDS_OF).unlink(missing_ok=True)
                if kept:
                    self.records()
                code, out, _ = self.run_with("--no-run", "ws", noted={"code": 5})
                self.assertEqual((code, self.order()), (0, order))
                self.assertIn(self.NOT_MADE, out)
                self.assertIn("failed (5)", out)
                self.assertEqual((self.cache / ci_core_tests.RECORDS_OF).exists(), kept)
                self.assertNotIn("::error", out)

    def test_a_build_that_fails_is_the_plain_ones(self):
        self.records()
        code, out, _ = self.run_with("--no-run", "ws", noted={"code": 5, "said": "first"}, whole={"code": 3, "said": "second"})
        self.assertEqual((code, self.order()), (3, ["noted", "whole"]))
        self.assertLess(out.index("first"), out.index("second"))
        # (nothing to make records of)
        (self.cache / ci_core_tests.RECORDS_OF).unlink()
        self.assertEqual(self.run_with("--no-run", "ws", whole={"code": 3})[0], 3)
        self.assertEqual(self.order(), ["whole"])

    def test_records_out_of_their_time_are_stopped_whole(self):
        # (just time enough to begin; what is left as they are stopped is the plain build's 60 s and the stop's 4, or the 15
        # s the rest of CI's step takes)
        for kept, deadline, until in ((True, 124, 60), (False, 25, 10)):
            with self.subTest(kept=kept):
                (self.cache / ci_core_tests.RECORDS_OF).unlink(missing_ok=True)
                if kept:
                    self.records()
                code, out, _ = self.run_with("--no-run", "ws", deadline=deadline, noted={"hang": True})
                self.assertEqual(code, 0)
                self.assertEqual(float((self.dir / "until").read_text()), 1000 + until)
                self.assertIn("ran out of its time", out)
                self.assertEqual((self.cache / ci_core_tests.RECORDS_OF).exists(), kept)
                self.assertTrue((self.dir / "whole.ended").exists())
                # (as it ends no process of theirs is left, so none writes into the cache that is packed next)
                self.assertTrue(self.gone((self.dir / "noted.pids").read_text().split()))
                if kept:
                    # (stopped before the plain build began)
                    self.assertGreaterEqual((self.dir / "whole.asked").stat().st_mtime, (self.dir / "noted.written").stat().st_mtime)
                for left in ("noted.pids", "noted.written"):
                    (self.dir / left).unlink()

    def test_with_too_little_time_the_plain_build_alone_is_run(self):
        self.records()
        self.assertEqual(self.run_with("--no-run", "ws", deadline=123)[0], 0)
        self.assertEqual(self.order(), ["whole"])
        (self.cache / ci_core_tests.RECORDS_OF).unlink()
        self.assertEqual(self.run_with("--no-run", "ws", deadline=24)[0], 0)
        self.assertEqual(self.order(), ["whole"])

    def test_a_plain_build_that_ends_just_in_time_is_followed_by_nothing(self):
        # (its records would be stopped at once, and the step cut for the time that takes)
        for took, order in ((148, ["whole"]), (126, ["whole"]), (125, ["whole", "noted"])):
            with self.subTest(left=150 - took):
                (self.cache / ci_core_tests.RECORDS_OF).unlink(missing_ok=True)
                code, out, _ = self.run_with("--no-run", "ws", deadline=150, took=took)
                self.assertEqual((code, self.order()), (0, order))
                self.assertNotIn(self.NOT_MADE, out)

    def test_stopped_it_leaves_no_process(self):
        for how in (signal.SIGTERM, signal.SIGINT):
            with self.subTest(how):
                proc = self.start("ws", rest={"hang": True}, last={"hang": True})
                files = [self.dir / "rest.pids", self.dir / "last.pids"]
                deadline = time.monotonic() + 30
                while not all(f.exists() and len(f.read_text().split()) == 2 for f in files):
                    self.assertLess(time.monotonic(), deadline)
                    time.sleep(0.01)
                proc.send_signal(how)
                proc.communicate(timeout=30)
                self.assertEqual(proc.returncode, 128 + how)
                self.assertTrue(self.gone([p for f in files for p in f.read_text().split()]))
                for f in [*files, *self.dir.glob("*.written")]:
                    f.unlink()

    def test_told_to_stop_a_build_leaves_no_process(self):
        for kept, pids in ((True, "noted.pids"), (False, "noted.pids"), (False, "whole.pids")):
            with self.subTest(kept=kept, of=pids):
                (self.cache / ci_core_tests.RECORDS_OF).unlink(missing_ok=True)
                if kept:
                    self.records()
                proc = self.start("--no-run", "ws", **{pids.split(".")[0]: {"hang": True}})
                file, deadline = self.dir / pids, time.monotonic() + 30
                while not (file.exists() and len(file.read_text().split()) == 2):
                    self.assertLess(time.monotonic(), deadline)
                    time.sleep(0.01)
                proc.send_signal(signal.SIGTERM)
                proc.communicate(timeout=30)
                self.assertEqual(proc.returncode, 128 + signal.SIGTERM)
                self.assertTrue(self.gone(file.read_text().split()))
                for f in [file, *self.dir.glob("*.written")]:
                    f.unlink()


if __name__ == "__main__":
    unittest.main()
