#!/usr/bin/env python3
"""The client core's tests, `sync`'s beside the other packages'.

One `pionc test` of the workspace starts no test until every package's are compiled, and `sync`'s, three quarters of
them all, are checked on one CPU for some 25 s with the others idle. So one pionc tests every package but `sync` and a
second one `sync`, started once the first has compiled what `sync` needs. The first gives way to the second, which ends
last.

  ci_core_tests.py [--write-reach FILE] ARG...   run `$PIONC test ARG...` so; a failure of either is this one's, the
                                other still run to its end

Both read one copy of the `--affected-from` snapshot. FILE is the two's snapshots in one, made only where both passed
and `ci_core_reach.join` takes them. With `--no-run` there is no test to run beside the check: one pionc does it all.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))

import ci_core_reach  # noqa: E402

LAST = "sync"
# pionc's word, as PION_CAS_TRACE asks, that every package `sync` needs is compiled
READY = re.compile(rb"\[cas\] pkg=" + LAST.encode() + rb" (HIT|MISS)\b")
NICE = 10
STOP_SECONDS = 3.0


def _take(args: list[str], name: str) -> str | None:
    """The value of option `name`, taken out of `args`."""
    if name not in args:
        return None
    i = args.index(name)
    if i + 1 == len(args):
        raise SystemExit(f"ci_core_tests: {name} needs a value")
    value = args[i + 1]
    del args[i:i + 2]
    return value


class Run:
    """One pionc: its lines said as they come, its output kept, its processes a group of their own."""

    said_lock = threading.Lock()

    def __init__(self, command: list[str], env: dict[str, str], *, nice: int = 0):
        self.ready = threading.Event()
        self.said_ready = False
        self.said: list[bytes] = []
        self.proc = subprocess.Popen((["nice", "-n", str(nice)] if nice else []) + command, env=env,
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
        self.pumps = [threading.Thread(target=self._pump, args=(self.proc.stdout, sys.stdout.buffer, True)),
                      threading.Thread(target=self._pump, args=(self.proc.stderr, sys.stderr.buffer, False))]
        try:
            for pump in self.pumps:
                pump.start()
        except BaseException:
            _stop([self])
            raise

    def _pump(self, source, out, keep: bool) -> None:
        for line in source:
            if keep:
                self.said.append(line)
            elif READY.match(line):
                self.said_ready = True
                self.ready.set()
            with Run.said_lock:
                out.write(line)
                out.flush()
        if not keep:
            # (ended without saying so: nothing to wait for)
            self.ready.set()

    def wait(self) -> int:
        code = self.proc.wait()
        for pump in self.pumps:
            pump.join()
        return code

    def output(self) -> str:
        return b"".join(self.said).decode(errors="replace")

    def signal(self, how: int) -> None:
        try:
            os.killpg(self.proc.pid, how)
        except ProcessLookupError:
            pass


def _stop(runs: list[Run]) -> None:
    for run in runs:
        run.signal(signal.SIGTERM)
    # (one time for all: with-timeout.sh gives this script 5 s to do it)
    end = time.monotonic() + STOP_SECONDS
    for run in runs:
        try:
            run.proc.wait(max(0.0, end - time.monotonic()))
        except subprocess.TimeoutExpired:
            pass
    # (its own children too, which may outlive it)
    for run in runs:
        run.signal(signal.SIGKILL)


def _tally(joined: bytes, said: list[str], baseline: Path) -> str:
    """How many tests ran, and how many the baseline spared, by whose run where it says (`ci_core_reach.py take-pr`)."""
    ran = sum(int(n) for out in said for n in re.findall(r"^test result: ok\. ([0-9]+) passed; 0 failed$", out, re.M))
    held = sum(len(package.get("tests", [])) for package in json.loads(joined)["packages"])
    run = baseline.with_name("run")
    by = f"the pull request's own run {run.read_text().strip()}" if run.is_file() else "an earlier run"
    return f"client-core tests: {ran} run, {max(0, held - ran)} not run again, as they passed in {by}"


def test(pionc: str, args: list[str], reach_out: Path | None, tmp: Path) -> int:
    env = {**os.environ, "PION_CAS_TRACE": "1"}
    baseline = _take(args, "--affected-from")
    if baseline is not None:
        # (a copy: neither can then read another snapshot than the other, whatever is put at that path meanwhile)
        shutil.copyfile(baseline, tmp / "baseline.json")
        args = ["--affected-from", str(tmp / "baseline.json"), *args]
    reaches = [tmp / "rest.json", tmp / "last.json"]

    def command(i: int, which: str) -> list[str]:
        # (pionc refuses either option where the workspace has no such package)
        return [pionc, "test", which, LAST, *(["--write-reach", str(reaches[i])] if reach_out else []), *args]

    runs: list[Run] = []
    # (a signal inside Popen or Run.__init__ must not unwind before the child's group is in `runs`, or _stop misses it
    # and shutdown hangs joining a started pump thread; a second signal while stopping is ignored so _stop runs once)
    defer_stop = False
    stopped_by: int | None = None

    def stopped(how: int, _frame) -> None:
        nonlocal stopped_by
        if stopped_by is not None:
            return
        stopped_by = how
        if not defer_stop:
            raise SystemExit(128 + how)

    def start(command: list[str], *, nice: int = 0) -> None:
        nonlocal defer_stop
        defer_stop = True
        try:
            runs.append(Run(command, env, nice=nice))
        finally:
            defer_stop = False
        if stopped_by is not None:
            raise SystemExit(128 + stopped_by)

    for how in (signal.SIGTERM, signal.SIGINT):
        signal.signal(how, stopped)
    try:
        start(command(0, "--exclude"), nice=NICE)
        runs[0].ready.wait()
        start(command(1, "--package"))
        codes = [run.wait() for run in runs]
    except BaseException:
        # (told to stop again while stopping: once is enough)
        for how in (signal.SIGTERM, signal.SIGINT):
            signal.signal(how, signal.SIG_IGN)
        _stop(runs)
        raise
    for which, code in zip((f"every package but {LAST}", LAST), codes):
        if code:
            print(f"::error::pion/client-core's tests of {which} failed ({code})", flush=True)
    if not codes[0] and not runs[0].said_ready:
        # (pionc says it with no test selected too: its words changed, or no other package needs `sync` any more)
        print(f"::warning title=client-core tests ran one after the other::pionc ended the tests of every package but {LAST} "
              f"without saying that it had compiled {LAST} ([cas] pkg={LAST} HIT|MISS), which {LAST}'s own wait for", flush=True)
    if any(codes):
        return 1
    if reach_out:
        try:
            joined = ci_core_reach.join([(r.read_bytes(), run.output()) for r, run in zip(reaches, runs)])
        except (OSError, ValueError) as e:
            # (every test passed: only later runs do without this snapshot)
            print(f"::warning title=client-core reach snapshot not made::{e}", flush=True)
        else:
            part = reach_out.with_suffix(".part")
            part.write_bytes(joined)
            os.replace(part, reach_out)
            if baseline is not None:
                try:
                    told = _tally(joined, [run.output() for run in runs], Path(baseline))
                except Exception as e:
                    # (every test passed, and this only counts them)
                    told = f"client-core tests: not counted: {type(e).__name__}: {e}"
                print(told, flush=True)
    return 0


def main(argv: list[str]) -> int:
    args = list(argv)
    pionc = os.environ["PIONC"]
    if "--no-run" in args:
        return subprocess.run([pionc, "test", *args]).returncode
    out = _take(args, "--write-reach")
    if out is not None:
        Path(out).unlink(missing_ok=True)
    with tempfile.TemporaryDirectory(prefix="core-tests.") as tmp:
        return test(pionc, args, Path(out) if out is not None else None, Path(tmp))


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
