#!/usr/bin/env python3
"""The client core's test snapshot (`pionc test --write-reach`) from the merge queue to the runs after it.

`pionc test --affected-from` runs only the tests that differ from a snapshot's. Main's cached snapshot is minutes behind
what landed, so a run tested other changes again beside its own. `pion-client-core-test` keeps each queue run's snapshot
as an artifact, and a pull request, a queue run or main takes the one of the nearest commit behind it. Main, where no
input changed since that commit, builds every test without running one (the queue cannot save main's caches) and saves
the snapshot as its own. The Mac and Linux jobs of the station's `host_sessions` (`pipeline.yml`) each keep and take their
own the same way, under a name that says all a snapshot does not: the platform, the compiler, the system and what the tests
read. So does `station-host-macos`, the Mac's job of the station's other packages.

  ci_core_reach.py check [--filtered | --deps-untested] FILE [OUT]   exit 1 unless FILE is a verified snapshot and OUT, what the `pionc test`
                                that wrote it said, tells of no test that passed only when run again by itself. With
                                `--filtered`, OUT is of a run beside it that a `--filter` narrowed: the one that wrote a
                                snapshot leaves no test out. With `--deps-untested`, OUT may count packages the tested
                                ones depend on and it did not test (`deps_skipped`): of those the snapshot says nothing
  ci_core_reach.py take FILE [NAME]   put the queue's snapshot of the nearest commit at FILE, and the commits from this one to
                                that at FILE's name with `.commits` for its suffix; without one, or on any error, make no
                                FILE (the tests then take main's cached one). NAME is a station job's snapshot's
                                (`host-sessions-reach-`, `darwin-arm64-` or `linux-x64-`, and 64 hex, or
                                `station-host-macos-reach-darwin-arm64-` and 64 hex); without it, the client core's. Always
                                exits 0.
  ci_core_reach.py pick QUEUE MAIN   say which snapshot to test against: QUEUE (as `take` left it), or MAIN (its commit
                                in `commit` beside it) where that is of a nearer commit; nothing where neither is there
"""
from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))

import ci_mq_artifact as mq  # noqa: E402

NAME = "client-core-reach-"
# (the platform is in the name: a snapshot does not say which made it, and one of Linux never stands for a Mac's)
HOST_NAME = re.compile(r"(?:host-sessions-reach-(?:darwin-arm64|linux-x64)|station-host-macos-reach-darwin-arm64)-[0-9a-f]{64}")
HOST_WORKFLOW = ".github/workflows/pipeline.yml"
TAKE_SECONDS = 12.0
MAX_BYTES = 64 << 20
COMMITS = 50


def check(raw: bytes) -> None:
    snap = json.loads(raw)
    if not isinstance(snap, dict) or snap.get("format") != "reach-snap-v1":
        raise ValueError("not a reach-snap-v1 snapshot")
    if snap.get("verified") is not True:
        raise ValueError("the snapshot is not verified")
    if not isinstance(snap.get("packages"), list) or not snap["packages"]:
        raise ValueError("the snapshot has no packages")


# All that `pionc test --json --timings` says of a run whose every test passed the first time (`isolated_reruns` only
# where it is none; `reach_snapshot` from the pionc after 3ce68b25c3 on).
RESULT_KEYS = {"ok", "total", "passed", "failed", "isolated_reruns", "deps_skipped", "packages", "tests", "selection",
               "timings", "reach_snapshot"}
TEST_KEYS = {"pkg", "name", "ok", "isolated_rerun", "duration_us", "duration_ms"}


class UnknownWords(ValueError):
    """pionc says what this script does not know: until it does, no snapshot is kept, and every run is slower."""


def _check_json(result: dict, filtered: bool, deps_untested: bool) -> None:
    tests = result.get("tests")
    if not isinstance(tests, list) or not all(isinstance(t, dict) for t in tests):
        raise UnknownWords("`tests` is not a list of tests")
    reruns = result.get("isolated_reruns", 0)
    if type(reruns) is not int or reruns != 0 or any(t.get("isolated_rerun", False) is not False for t in tests):
        raise ValueError("a test passed only when run again by itself")
    counts = [result.get(k) for k in ("total", "passed", "failed", "deps_skipped")]
    # (`deps_skipped` counts packages, not tests: each is beside the ones asked for, and in no snapshot of theirs)
    if (result.get("ok") is not True or any(type(n) is not int for n in counts)
            or counts[:3] != [len(tests), len(tests), 0] or not (counts[3] == 0 or deps_untested and counts[3] > 0)
            or any(t.get("ok") is not True for t in tests)):
        raise ValueError(f"not every test passed: ok, total, passed, failed, deps_skipped = {result.get('ok')}, {counts}")
    rs = result.get("reach_snapshot")
    if rs is not None and (not isinstance(rs, dict) or set(rs) != {"written"} or rs.get("written") is not True):
        raise ValueError("pionc did not write the snapshot")
    known = RESULT_KEYS
    if filtered:
        left_out = result.get("filtered_out")
        if type(left_out) is not int or left_out < 0:
            raise ValueError(f"not a run narrowed by a filter: filtered_out = {left_out!r}")
        known = RESULT_KEYS | {"filtered_out"}
    # (a word this script does not know may tell of a test run again, under another name)
    if unknown := sorted(set(result) - known | {f"tests[].{k}" for t in tests for k in set(t) - TEST_KEYS}):
        raise UnknownWords(f"unknown keys: {', '.join(unknown)}")


def check_said(said: str, *, filtered: bool = False, deps_untested: bool = False) -> None:
    """pionc runs a test that failed among others once more by itself, and passes it if it passes then. Its snapshot
    holds that test as passed and says nothing of it: only the last line does (`; 1 isolated rerun`), or with `--json`
    that line's `isolated_reruns`."""
    results = [line for line in said.splitlines() if line.startswith(("test result: ", '{"ok":'))]
    if len(results) == 1 and results[0].startswith("{"):
        _check_json(json.loads(results[0]), filtered, deps_untested)
        return
    if filtered or deps_untested or len(results) != 1 or not re.fullmatch(r"test result: ok\. [0-9]+ passed; 0 failed", results[0]):
        raise ValueError(f"not one result with every test passed the first time: {results}")


def join(parts: list[tuple[bytes, str]]) -> bytes:
    """The one snapshot of several `pionc test` runs, each of other packages of one workspace: `parts` is each run's
    snapshot and what it said. It holds what one run of all the packages would have written."""
    snaps = []
    for raw, said in parts:
        check(raw)
        check_said(said)
        snaps.append(json.loads(raw))
    whole = {k: v for k, v in snaps[0].items() if k != "packages"}
    packages: dict[str, dict] = {}
    for snap in snaps:
        if {k: v for k, v in snap.items() if k != "packages"} != whole:
            raise ValueError("the snapshots are not of one kind")
        for package in snap["packages"]:
            if packages.setdefault(package["stable_id"], package) is not package:
                raise ValueError(f"two snapshots hold {package['stable_id']}")
    return json.dumps({**whole, "packages": list(packages.values())}, ensure_ascii=False, separators=(",", ":")).encode()


def _snapshot(archive: Path, digest: str) -> bytes:
    if digest != "sha256:" + hashlib.sha256(archive.read_bytes()).hexdigest():
        raise ValueError("the archive does not have its recorded digest")
    with zipfile.ZipFile(archive) as z:
        (entry,) = z.infolist()
        if entry.file_size > MAX_BYTES:
            raise ValueError("the snapshot is too large")
        raw = z.read(entry)
    check(raw)
    return raw


def _is_queue_run(run: dict, repo: str, sha: str, workflow: str) -> bool:
    """The queue's own run of `sha`, not one that failed or was run again: a branch can upload any name, and what passed
    only the second time is not tested. It may still be running: the snapshot is there only once these tests passed, and
    if the rest fails, the queue drops every commit built on it."""
    return (type(run.get("run_attempt")) is int and run["run_attempt"] == 1 and run["event"] == "merge_group"
            and run["head_sha"] == sha
            and (run["status"], run["conclusion"]) in (("completed", "success"), ("in_progress", None), ("queued", None))
            and str(run["path"]).split("@")[0] == workflow
            and (run["head_repository"] or {}).get("full_name") == repo)


def take(dest: Path, repo: str, sha: str, pin: str, token: str, api: str, *, host: str | None = None,
         get=mq._gh_json, download=mq._gh_download) -> tuple[int, str] | None:
    """Return the run whose snapshot is now at `dest`, and its commit: `sha`, or the nearest behind it. `host` names a
    station job's snapshot (`HOST_NAME`), taken in place of the client core's (whose name says `pin`)."""
    deadline = time.monotonic() + TAKE_SECONDS
    # (the pin is in the name: a snapshot says nothing of the compiler that made it)
    name, workflow = (NAME + pin, mq.WORKFLOW_PATH) if host is None else (host, HOST_WORKFLOW)
    listed = get(api, f"/repos/{repo}/actions/artifacts?name={name}&per_page=100", token, deadline)
    of: dict[str, list[dict]] = {}
    for artifact in listed["artifacts"]:
        if artifact["name"] == name and artifact["expired"] is False and artifact["workflow_run"]:
            of.setdefault(artifact["workflow_run"]["head_sha"], []).append(artifact)
    behind = {c["sha"]: c for c in get(api, f"/repos/{repo}/commits?sha={sha}&per_page={COMMITS}", token, deadline)}
    commits: list[str] = []
    at: str | None = sha
    while at in behind:
        commits.append(at)
        for artifact in of.get(at, ()):
            run = get(api, f"/repos/{repo}/actions/runs/{int(artifact['workflow_run']['id'])}", token, deadline)
            if not _is_queue_run(run, repo, at, workflow):
                continue
            dest.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
                archive, part, said = Path(tmp, "reach.zip"), Path(tmp, "reach.json"), Path(tmp, "commits")
                download(artifact["archive_download_url"], token, archive, deadline)
                part.write_bytes(_snapshot(archive, artifact["digest"]))
                said.write_text("".join(f"{c}\n" for c in commits))
                # (the snapshot last: whoever sees it has its commits)
                os.replace(said, dest.with_suffix(".commits"))
                os.replace(part, dest)
            return run["id"], at
        at = next((p["sha"] for p in behind[at]["parents"]), None)
    return None


def pick(queue: Path, main: Path) -> Path | None:
    """The nearer of the two snapshots. Whether the queue's is there is asked once: it may come at any time, its commits
    before it. Main's is nearer only where its commit is said, and is one of those before the queue's."""
    if queue.is_file():
        nearer = queue.with_suffix(".commits").read_text().split()[:-1]
        at = main.with_name("commit")
        return main if main.is_file() and at.is_file() and at.read_text().strip() in nearer else queue
    return main if main.is_file() else None


def _start(event: str, sha: str) -> str:
    """The commit to look from: a pull request's is the main it is merged into, its merge's first parent."""
    if event != "pull_request":
        return sha
    # (`git rev-parse HEAD^` knows no parent in a shallow checkout; the commit itself still names them)
    raw = subprocess.run(["git", "cat-file", "commit", sha], check=True, capture_output=True, text=True, timeout=5).stdout
    return re.findall(r"^parent ([0-9a-f]{40})$", raw.split("\n\n", 1)[0], re.M)[0]


def main(argv: list[str]) -> int:
    how: dict[str, bool] = {}
    if argv[:1] == ["check"] and argv[1:2] in (["--filtered"], ["--deps-untested"]):
        if len(argv) != 4:
            raise SystemExit(__doc__)
        how = {argv[1][2:].replace("-", "_"): True}
        command, path, said = "check", argv[2], [argv[3]]
    elif len(argv) >= 2:
        command, path, *said = argv
    else:
        raise SystemExit(__doc__)
    if command == "check" and len(said) < 2:
        try:
            check(Path(path).read_bytes())
            for out in said:
                check_said(Path(out).read_text(errors="replace"), **how)
        except UnknownWords as e:
            print(f"::warning title=No test snapshot is kept until ci_core_reach.py knows what pionc says::{e}")
            return 1
        except (OSError, ValueError) as e:
            print(f"reach: {type(e).__name__}: {e}", file=sys.stderr)
            return 1
        return 0
    if command == "pick" and len(said) == 1:
        picked = pick(Path(path), Path(said[0]))
        if picked is not None:
            print(picked)
        return 0
    if command != "take" or len(said) > 1 or (said and not HOST_NAME.fullmatch(said[0])):
        raise SystemExit(__doc__)
    what = said[0].partition("-reach-")[0].replace("host-sessions", "host_sessions") if said else "client-core"
    env = os.environ
    try:
        took = take(Path(path), env["GITHUB_REPOSITORY"], _start(env["GITHUB_EVENT_NAME"], env["GITHUB_SHA"]),
                    "" if said else mq.read_toolchain_sha("pion/app/TOOLCHAIN"), env["GITHUB_TOKEN"],
                    env.get("GITHUB_API_URL", "https://api.github.com"), host=said[0] if said else None)
    except Exception as e:  # (without it, the tests take main's cached one)
        print(f"{what} reach: cannot take the merge queue's snapshot ({type(e).__name__}: {e})")
        return 0
    if took is None:
        print(f"{what} reach: the merge queue left no snapshot of the last {COMMITS} commits")
    else:
        print(f"{what} reach: snapshot of merge queue run {took[0]}, which tested {took[1]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
