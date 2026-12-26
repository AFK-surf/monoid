#!/usr/bin/env python3
"""The client core's tests, `sync`'s beside the other packages'.

One `pionc test` of the workspace starts no test until every package's are compiled, and `sync`'s, three quarters of
them all, are checked on one CPU for some 25 s with the others idle. So one pionc tests every package but `sync` and a
second one `sync`, started once the first has compiled what `sync` needs. The first gives way to the second, which ends
last.

  ci_core_tests.py [--write-reach FILE] ARG...   run `$PIONC test ARG...` so; a failure of either is this one's, the
                                other still run to its end

Both read one copy of the `--affected-from` snapshot. FILE is the two's snapshots in one, made only where both passed
and `ci_core_reach.join` takes them. With `--no-run` there is no test to run beside the check: one pionc does it all,
and leaves in the cache what each object it made reaches, where there is time for it (`build`).
"""
from __future__ import annotations

import contextlib
import hashlib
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
from typing import Iterator

sys.path.insert(0, str(Path(__file__).resolve().parent))

import ci_core_reach  # noqa: E402

LAST = "sync"
# pionc's word, as PION_CAS_TRACE asks, that every package `sync` needs is compiled
READY = re.compile(rb"\[cas\] pkg=" + LAST.encode() + rb" (HIT|MISS)\b")
NICE = 10
# A stop's: so long for TERM, then so long for KILL
STOP_SECONDS, KILL_SECONDS = 3.0, 1.0
# What `build` leaves the plain build after it tried to make the records too. Main's took 40, 45 and 46 s on CI's slowest
# CPU (EPYC 7763) and 30 to 43 s on the others (13 runs, 2026-12-25), and 60 is a third more than the slowest. They began
# 141 to 152 s before CORE_TEST_DEADLINE, which itself leaves the 14 s that packing and saving the cache need.
BUILD_SECONDS = 60
# What records made after the plain build leave of the time. with-timeout.sh cuts CI's whole step, which has the background
# checks' ends to read and the tests' 3,600 files to remove once this script ended: 0.3 to 0.62 s in main's 15 runs of
# 2026-12-25. With the 4 s of a stop that is 4.6 s, and the rest is for a slower machine than those: a build that passed is
# never to fail for records. They are begun only with LEAST_SECONDS for them: with less they would only be stopped again.
TAIL_SECONDS = 15
LEAST_SECONDS = 10
# Which pionc made the `.reach` records of the cache. (a dotfile of the cache is saved and restored with it, and neither
# pionc's sweep nor `pack-ci` removes one)
RECORDS_OF = ".core-records"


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
        for pump in self.pumps:
            pump.start()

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

    def wait(self, until: float | None = None) -> int:
        """Its exit code; `subprocess.TimeoutExpired` where it still runs at `until`, a time of the clock."""
        code = self.proc.wait(None if until is None else max(0.0, until - time.time()))
        for pump in self.pumps:
            pump.join()
        return code

    def output(self) -> str:
        return b"".join(self.said).decode(errors="replace")

    def left(self) -> list[int]:
        """Its processes still there. (all of its session: pionc gives some of its children process groups of their own)"""
        found = []
        for stat in Path("/proc").glob("[0-9]*/stat"):
            try:
                state, _, _, session = stat.read_text().rsplit(")", 1)[1].split()[:4]
            except (OSError, IndexError, ValueError):
                continue
            if session == str(self.proc.pid) and state not in "ZX":
                found.append(int(stat.parent.name))
        return found

    def signal(self, how: int) -> None:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(self.proc.pid, how)
        for pid in self.left():
            with contextlib.suppress(ProcessLookupError):
                os.kill(pid, how)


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
    # (its own children too, which may outlive it; asked again for one begun meanwhile)
    end = time.monotonic() + KILL_SECONDS
    for run in runs:
        run.signal(signal.SIGKILL)
        while run.left() and time.monotonic() < end:
            time.sleep(0.01)
            run.signal(signal.SIGKILL)
        # (and what it had said is said before anything after it)
        with contextlib.suppress(subprocess.TimeoutExpired):
            run.proc.wait(max(0.0, end - time.monotonic()))
        for pump in run.pumps:
            pump.join(max(0.0, end - time.monotonic()))


@contextlib.contextmanager
def _stopping(runs: list[Run]) -> Iterator[None]:
    """However this script ends, told to stop too, none of `runs` is left."""
    def stopped(how: int, _frame) -> None:
        raise SystemExit(128 + how)

    for how in (signal.SIGTERM, signal.SIGINT):
        signal.signal(how, stopped)
    try:
        yield
    except BaseException:
        # (told to stop again while stopping: once is enough)
        for how in (signal.SIGTERM, signal.SIGINT):
            signal.signal(how, signal.SIG_IGN)
        _stop(runs)
        raise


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

    with _stopping(runs):
        runs.append(Run(command(0, "--exclude"), env, nice=NICE))
        runs[0].ready.wait()
        runs.append(Run(command(1, "--package"), env))
        codes = [run.wait() for run in runs]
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
        _records_made(pionc)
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


def _cache() -> Path:
    return Path(os.environ.get("PION_CACHE_DIR") or Path.home() / ".cache/pion/cas")


def _identity(pionc: str) -> str:
    return hashlib.sha256(Path(pionc).read_bytes()).hexdigest()


def _records_kept(pionc: str) -> bool:
    """Whether the cache holds records this very pionc made. (another's are of keys this one never asks for)"""
    try:
        made_by = (_cache() / RECORDS_OF).read_text().strip()
        return made_by == _identity(pionc) and any((_cache() / "testbin").glob("*.reach"))
    except (OSError, ValueError):
        return False


def _records_made(pionc: str) -> None:
    # (not said: the next build makes them apart again, and fails nothing)
    with contextlib.suppress(OSError):
        part = _cache() / (RECORDS_OF + ".part")
        part.write_text(_identity(pionc) + "\n")
        os.replace(part, _cache() / RECORDS_OF)


def build(pionc: str, args: list[str], tmp: Path, deadline: float | None) -> int:
    """Everything built and nothing run: the exit code is a build's that was asked for no more.

    pionc writes what an object reaches (its `.reach` in the cache, named by the object's own key and refused under
    another) only where a snapshot is asked for: without them a later run that takes this cache makes them all again
    before it can choose its tests, 14 to 23 s of `pion-client-core-test`. The snapshot itself is let go of: no test ran,
    so none may be spared by it (pionc says `"verified": false` in it too).

    Asked for as it builds, they cost 2 to 6 s. Asked of a second pionc they cost as much as the build, which checks
    `sync` again. So the build itself is asked for them where the cache has the others'; it ends early enough for the
    plain build to be run whole after it, and where it fails or is out of time that one is run and says how this ends.
    A cache without records would have it make everything's: the plain build goes first there, and a second pionc makes
    what it can in the time left. `deadline` is this script's own, which leaves the time to pack and save the cache."""
    runs: list[Run] = []

    def plain() -> int:
        run = Run([pionc, "test", *args], dict(os.environ))
        runs.append(run)
        code = run.wait()
        runs.remove(run)
        return code

    def with_records(until: float | None) -> bool:
        """The build asked for the records too; stopped at `until`. What it wrote till then is whole and stays."""
        begun = time.time()
        run = Run([pionc, "test", "--write-reach", str(tmp / "not-run.json"), *args], dict(os.environ))
        runs.append(run)
        try:
            code = run.wait(until)
        except subprocess.TimeoutExpired:
            _stop([run])
            runs.remove(run)
            why = "ran out of its time"
        else:
            # (ended or stopped, so no longer one to stop. Not in a `finally`: told to stop meanwhile, `_stopping` stops it)
            runs.remove(run)
            if code == 0:
                _records_made(pionc)
                return True
            why = f"failed ({code})"
        print(f"::warning title=client-core reach records not made::the build that also writes what each object reaches {why} "
              f"after {time.time() - begun:.0f} s", flush=True)
        return False

    with _stopping(runs):
        if _records_kept(pionc):
            until = None if deadline is None else deadline - BUILD_SECONDS - STOP_SECONDS - KILL_SECONDS
            # (begun only with as much time for it as it leaves: a build that cannot end only takes the plain one's time)
            if (until is None or until - time.time() >= BUILD_SECONDS) and with_records(until):
                return 0
            return plain()
        code = plain()
        until = None if deadline is None else deadline - TAIL_SECONDS
        if code == 0 and (until is None or until - time.time() >= LEAST_SECONDS):
            with_records(until)
        return code


def _deadline() -> float | None:
    """`CORE_TEST_DEADLINE` (`@` and seconds since the epoch), at which with-timeout.sh stops this script."""
    said = os.environ.get("CORE_TEST_DEADLINE", "")
    return float(said[1:]) if re.fullmatch(r"@[0-9]+", said) else None


def main(argv: list[str]) -> int:
    args = list(argv)
    pionc = os.environ["PIONC"]
    if "--no-run" in args:
        with tempfile.TemporaryDirectory(prefix="core-tests.") as tmp:
            if "--write-reach" in args:
                return subprocess.run([pionc, "test", *args]).returncode
            return build(pionc, args, Path(tmp), _deadline())
    out = _take(args, "--write-reach")
    if out is not None:
        Path(out).unlink(missing_ok=True)
    with tempfile.TemporaryDirectory(prefix="core-tests.") as tmp:
        return test(pionc, args, Path(out) if out is not None else None, Path(tmp))


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
