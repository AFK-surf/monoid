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

# A pionc that says what it was asked and does as `plan.json` says of its part: `rest`, `last` or, asked neither, `whole`
PIONC = '''#!/usr/bin/env python3
import json, os, subprocess, sys, time
from pathlib import Path
here = Path(__file__).parent
args = sys.argv[1:]
part = "rest" if "--exclude" in args else "last" if "--package" in args else "whole"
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
    child = subprocess.Popen([sys.executable, "-c", "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(600)"])
    (here / f"{part}.pids").write_text(f"{os.getpid()} {child.pid}")
    time.sleep(600)
while plan.get("after") and not (here / plan["after"]).exists():
    time.sleep(0.01)
print(plan.get("said", "test result: ok. 3 passed; 0 failed"), flush=True)
if of("--write-reach") and not plan.get("refuses"):
    Path(of("--write-reach")).write_text(json.dumps(plan.get("reach", {
        "format": "reach-snap-v1", "hash_mode": "noline-v1", "verified": True,
        "packages": [{"package": part, "stable_id": f"packages/{part}"}]})))
(here / f"{part}.ended").touch()
sys.exit(plan.get("code", 0))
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

    def start(self, *args, **plan):
        for old in (*self.dir.glob("*.asked"), *self.dir.glob("*.ended")):
            old.unlink()
        (self.dir / "plan.json").write_text(json.dumps(plan))
        return subprocess.Popen([sys.executable, "-B", str(HERE / "ci_core_tests.py"), *args], text=True,
                                env={**os.environ, "PIONC": str(self.pionc)}, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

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

    def test_no_run_is_one_pionc(self):
        self.assertEqual(self.run_with("--no-run", "ws", whole={"code": 3})[0], 3)
        self.assertEqual(self.asked("whole")["args"], ["test", "--no-run", "ws"])
        self.assertFalse((self.dir / "rest.asked").exists())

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
                for pid in [int(p) for f in files for p in f.read_text().split()]:
                    # (killed: gone, or a zombie whoever took it in has not read yet)
                    while Path(f"/proc/{pid}/stat").exists() and \
                            Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] != "Z":
                        self.assertLess(time.monotonic(), deadline, pid)
                        time.sleep(0.01)
                for f in files:
                    f.unlink()

    def test_stopped_while_starting_leaves_no_process(self):
        driver = (
            "import faulthandler, os, pathlib, signal, subprocess, sys, threading, time\n"
            "faulthandler.register(signal.SIGUSR1, all_threads=True)\n"
            "sys.path.insert(0, sys.argv[1])\n"
            "import ci_core_tests\n"
            "how, stage = int(sys.argv[2]), sys.argv[3]\n"
            "pid_files = [pathlib.Path(sys.argv[4]), pathlib.Path(sys.argv[5])]\n"
            "fired = pathlib.Path(sys.argv[6])\n"
            "trace_fd = os.open(sys.argv[7], os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)\n"
            "t0 = time.monotonic()\n"
            "def mark(msg):\n"
            "    os.write(trace_fd, f'{time.monotonic() - t0:.3f}s {msg}\\n'.encode())\n"
            "orig_signal = signal.signal\n"
            "def wrap_signal(sig, handler):\n"
            "    if sig in (signal.SIGTERM, signal.SIGINT) and callable(handler):\n"
            "        def logged(s, f):\n"
            "            mark(f'stopped({s})')\n"
            "            return handler(s, f)\n"
            "        return orig_signal(sig, logged)\n"
            "    return orig_signal(sig, handler)\n"
            "signal.signal = wrap_signal\n"
            "orig_stop = ci_core_tests._stop\n"
            "def stop(runs):\n"
            "    mark(f'_stop.enter runs={len(runs)}')\n"
            "    orig_stop(runs)\n"
            "    mark('_stop.exit')\n"
            "ci_core_tests._stop = stop\n"
            "def fire():\n"
            "    mark('fire.enter')\n"
            "    deadline = time.monotonic() + 15\n"
            "    while not all(f.exists() and len(f.read_text().split()) == 2 for f in pid_files):\n"
            "        assert time.monotonic() < deadline, (\n"
            "            f'fire deadline: rest={pid_files[0].exists()} last={pid_files[1].exists()}')\n"
            "        time.sleep(0.01)\n"
            "    mark('fire.pids_ready')\n"
            "    fired.touch()\n"
            "    os.kill(os.getpid(), how)\n"
            "    mark('fire.after_kill')\n"
            "orig_popen = subprocess.Popen\n"
            "def popen(*args, **kwargs):\n"
            "    p = orig_popen(*args, **kwargs)\n"
            "    if stage == 'inside_popen' and args and '--package' in args[0]:\n"
            "        fire()\n"
            "    return p\n"
            "orig_start = threading.Thread.start\n"
            "in_last = False\n"
            "sent = False\n"
            "def start(self):\n"
            "    global sent\n"
            "    orig_start(self)\n"
            "    if stage == 'after_first_pump' and in_last and not sent:\n"
            "        sent = True\n"
            "        fire()\n"
            "orig_init = ci_core_tests.Run.__init__\n"
            "def init(self, command, env, *, nice=0):\n"
            "    global in_last\n"
            "    was = in_last\n"
            "    in_last = '--package' in command\n"
            "    mark(f'run.enter last={in_last} nice={nice}')\n"
            "    try:\n"
            "        orig_init(self, command, env, nice=nice)\n"
            "    finally:\n"
            "        mark(f'run.exit last={in_last}')\n"
            "        in_last = was\n"
            "subprocess.Popen = popen\n"
            "threading.Thread.start = start\n"
            "ci_core_tests.Run.__init__ = init\n"
            "mark('main.enter')\n"
            "rc = ci_core_tests.main(['ws'])\n"
            "mark(f'main.exit({rc})')\n"
            "raise SystemExit(rc)\n"
        )
        # (inherit SIG_IGN for SIGINT, matching CI's background shell)
        def ignore_sigint():
            signal.signal(signal.SIGINT, signal.SIG_IGN)

        def decode(data):
            return data.decode(errors="replace") if isinstance(data, bytes) else (data or "")

        for stage in ("inside_popen", "after_first_pump"):
            for how in (signal.SIGTERM, signal.SIGINT):
                with self.subTest(stage=stage, how=how):
                    (self.dir / "plan.json").write_text(json.dumps({"rest": {"hang": True}, "last": {"hang": True}}))
                    files = [self.dir / "rest.pids", self.dir / "last.pids"]
                    fired = self.dir / "fired"
                    trace = self.dir / "trace"
                    for p in (*files, fired, trace):
                        p.unlink(missing_ok=True)
                    proc = subprocess.Popen(
                        [sys.executable, "-B", "-c", driver, str(HERE), str(int(how)), stage,
                         str(files[0]), str(files[1]), str(fired), str(trace)],
                        text=True, env={**os.environ, "PIONC": str(self.pionc)},
                        stdout=subprocess.PIPE, stderr=subprocess.PIPE, preexec_fn=ignore_sigint,
                    )
                    try:
                        timeout_msg = None
                        try:
                            # (matches test_stopped_it_leaves_no_process; fire() waits up to 15 s before stopping)
                            _, err = proc.communicate(timeout=30)
                        except subprocess.TimeoutExpired as exc:
                            try:
                                if proc.poll() is None:
                                    proc.send_signal(signal.SIGUSR1)
                                    time.sleep(0.2)
                            except ProcessLookupError:
                                pass
                            ps_pids = [str(proc.pid)]
                            pid_info = {}
                            for f in files:
                                text = f.read_text().strip() if f.exists() else "<missing>"
                                pid_info[f.name] = text
                                ps_pids.extend(p for p in text.split() if p.isdigit())
                            ps = subprocess.run(
                                ["ps", "-o", "pid,ppid,pgid,sid,stat,ni,comm", "-p", ",".join(ps_pids)],
                                capture_output=True, text=True,
                            )
                            for f in files:
                                if f.exists():
                                    for p in f.read_text().split():
                                        try:
                                            os.kill(int(p), signal.SIGKILL)
                                        except (ProcessLookupError, ValueError):
                                            pass
                            if proc.poll() is None:
                                try:
                                    os.kill(proc.pid, signal.SIGKILL)
                                except ProcessLookupError:
                                    pass
                            try:
                                out2, err2 = proc.communicate(timeout=5)
                            except subprocess.TimeoutExpired:
                                out2, err2 = "", ""
                            timeout_msg = (
                                f"timed out: fired={fired.exists()} pids={pid_info}\n"
                                f"trace:\n{trace.read_text() if trace.exists() else '<missing>'}\n"
                                f"ps:\n{ps.stdout}{ps.stderr}\n"
                                f"stdout:\n{decode(exc.stdout)}{decode(out2)}\n"
                                f"stderr:\n{decode(exc.stderr)}{decode(err2)}"
                            )
                        if timeout_msg is not None:
                            self.fail(timeout_msg)
                        diag = f"trace:\n{trace.read_text() if trace.exists() else '<missing>'}\nstderr:\n{err}"
                        self.assertTrue(fired.exists(), diag)
                        self.assertEqual(proc.returncode, 128 + how, diag)
                        deadline = time.monotonic() + 10
                        for pid in [int(p) for f in files for p in f.read_text().split()]:
                            while Path(f"/proc/{pid}/stat").exists() and \
                                    Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] != "Z":
                                self.assertLess(time.monotonic(), deadline, f"pid={pid}\n{diag}")
                                time.sleep(0.01)
                    finally:
                        for f in files:
                            if f.exists():
                                for p in f.read_text().split():
                                    try:
                                        os.kill(int(p), signal.SIGKILL)
                                    except (ProcessLookupError, ValueError):
                                        pass
                                f.unlink()
                        fired.unlink(missing_ok=True)
                        trace.unlink(missing_ok=True)
                        if proc.poll() is None:
                            try:
                                os.kill(proc.pid, signal.SIGKILL)
                            except ProcessLookupError:
                                pass
                            proc.wait()
                        proc.stdout.close()
                        proc.stderr.close()


if __name__ == "__main__":
    unittest.main()
