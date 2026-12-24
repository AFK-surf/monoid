#!/usr/bin/env python3
"""The client core's test snapshot (`pionc test --write-reach`) from the merge queue to the runs after it.

`pionc test --affected-from` runs only the tests that differ from a snapshot's. Main's cached snapshot is minutes behind
what landed, so a run tested other changes again beside its own. `pion-client-core-test` keeps each queue run's snapshot
as an artifact, and a pull request, a queue run or main takes the one of the nearest commit behind it. Main, where no
input changed since that commit, builds every test without running one (the queue cannot save main's caches) and saves
the snapshot as its own.

  ci_core_reach.py check FILE [OUT]   exit 1 unless FILE is a verified snapshot and OUT, what the `pionc test` that
                                wrote it said, tells of no test that passed only when run again by itself
  ci_core_reach.py take FILE    put the queue's snapshot of the nearest commit at FILE, and the commits from this one to
                                that at FILE's name with `.commits` for its suffix; without one, or on any error, make no
                                FILE (the tests then take main's cached one). Always exits 0.
"""
from __future__ import annotations

import base64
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
TAKE_SECONDS = 12.0
MAX_BYTES = 64 << 20
COMMITS = 50
# How many commits are asked for a snapshot of the name used before (NAME and the commit, which says no compiler). Only
# while no snapshot of the name used now is kept: drop this and `_named_before` once the queue has left its first.
COMMITS_BEFORE = 12


def check(raw: bytes) -> None:
    snap = json.loads(raw)
    if not isinstance(snap, dict) or snap.get("format") != "reach-snap-v1":
        raise ValueError("not a reach-snap-v1 snapshot")
    if snap.get("verified") is not True:
        raise ValueError("the snapshot is not verified")
    if not isinstance(snap.get("packages"), list) or not snap["packages"]:
        raise ValueError("the snapshot has no packages")


def check_said(said: str) -> None:
    """pionc runs a test that failed among others once more by itself, and passes it if it passes then. Its snapshot
    holds that test as passed and says nothing of it: only the last line does (`; 1 isolated rerun`)."""
    results = [line for line in said.splitlines() if line.startswith("test result: ")]
    if len(results) != 1 or not re.fullmatch(r"test result: ok\. [0-9]+ passed; 0 failed", results[0]):
        raise ValueError(f"not one result with every test passed the first time: {results}")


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


def _is_queue_run(run: dict, repo: str, sha: str) -> bool:
    """The queue's own run of `sha`, not one that failed or was run again: a branch can upload any name, and what passed
    only the second time is not tested. It may still be running: the snapshot is there only once these tests passed, and
    if the rest fails, the queue drops every commit built on it."""
    return (type(run.get("run_attempt")) is int and run["run_attempt"] == 1 and run["event"] == "merge_group"
            and run["head_sha"] == sha
            and (run["status"], run["conclusion"]) in (("completed", "success"), ("in_progress", None), ("queued", None))
            and str(run["path"]).split("@")[0] == mq.WORKFLOW_PATH
            and (run["head_repository"] or {}).get("full_name") == repo)


def _named_before(repo: str, sha: str, pin: str, token: str, api: str, deadline: float, get) -> list[dict]:
    """The snapshots of `sha` under the name used before, where `sha` has this compiler."""
    listed = get(api, f"/repos/{repo}/actions/artifacts?name={NAME}{sha}&per_page=100", token, deadline)
    found = [a for a in listed["artifacts"] if a["name"] == NAME + sha and a["expired"] is False
             and (a["workflow_run"] or {}).get("head_sha") == sha]
    if not found:
        return []
    kept = get(api, f"/repos/{repo}/contents/pion/app/TOOLCHAIN?ref={sha}", token, deadline)
    return found if base64.b64decode(kept["content"]).decode().strip() == pin else []


def take(dest: Path, repo: str, sha: str, pin: str, token: str, api: str, *,
         get=mq._gh_json, download=mq._gh_download) -> tuple[int, str] | None:
    """Return the run whose snapshot is now at `dest`, and its commit: `sha`, or the nearest behind it."""
    deadline = time.monotonic() + TAKE_SECONDS
    # (the pin is in the name: a snapshot says nothing of the compiler that made it)
    name = NAME + pin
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
        found = of.get(at, [])
        if not of and len(commits) <= COMMITS_BEFORE:
            found = _named_before(repo, at, pin, token, api, deadline, get)
        for artifact in found:
            run = get(api, f"/repos/{repo}/actions/runs/{int(artifact['workflow_run']['id'])}", token, deadline)
            if not _is_queue_run(run, repo, at):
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


def _start(event: str, sha: str) -> str:
    """The commit to look from: a pull request's is the main it is merged into, its merge's first parent."""
    if event != "pull_request":
        return sha
    # (`git rev-parse HEAD^` knows no parent in a shallow checkout; the commit itself still names them)
    raw = subprocess.run(["git", "cat-file", "commit", sha], check=True, capture_output=True, text=True, timeout=5).stdout
    return re.findall(r"^parent ([0-9a-f]{40})$", raw.split("\n\n", 1)[0], re.M)[0]


def main(argv: list[str]) -> int:
    command, path, *said = argv
    if command == "check" and len(said) < 2:
        try:
            check(Path(path).read_bytes())
            for out in said:
                check_said(Path(out).read_text(errors="replace"))
        except (OSError, ValueError) as e:
            print(f"client-core reach: {e}", file=sys.stderr)
            return 1
        return 0
    if command != "take" or said:
        raise SystemExit(__doc__)
    env = os.environ
    try:
        took = take(Path(path), env["GITHUB_REPOSITORY"], _start(env["GITHUB_EVENT_NAME"], env["GITHUB_SHA"]),
                    mq.read_toolchain_sha("pion/app/TOOLCHAIN"), env["GITHUB_TOKEN"],
                    env.get("GITHUB_API_URL", "https://api.github.com"))
    except Exception as e:  # (without it, the tests take main's cached one)
        print(f"client-core reach: cannot take the merge queue's snapshot ({type(e).__name__}: {e})")
        return 0
    if took is None:
        print(f"client-core reach: the merge queue left no snapshot of the last {COMMITS} commits")
    else:
        print(f"client-core reach: snapshot of merge queue run {took[0]}, which tested {took[1]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
