#!/usr/bin/env python3
"""The client core's test snapshot (`pionc test --write-reach`) from the merge queue to main.

The merge queue tests the very commit that main then gets, but it cannot save main's caches, so main builds the same
tests again to save them. `pion-client-core-test` keeps the queue's snapshot as an artifact named by the commit, and
main takes it as its baseline: pionc builds everything and runs only tests whose fingerprint the snapshot does not hold.

  ci_core_reach.py check FILE   exit 1 unless FILE is a verified snapshot
  ci_core_reach.py take FILE    put the snapshot of the queue's run of GITHUB_SHA at FILE; without one, or on any
                                error, leave FILE (main's own baseline) as it is. Always exits 0.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))

import ci_mq_artifact as mq  # noqa: E402

NAME = "client-core-reach-"
TAKE_SECONDS = 12.0
MAX_BYTES = 64 << 20


def check(raw: bytes) -> None:
    snap = json.loads(raw)
    if not isinstance(snap, dict) or snap.get("format") != "reach-snap-v1":
        raise ValueError("not a reach-snap-v1 snapshot")
    if snap.get("verified") is not True:
        raise ValueError("the snapshot is not verified")
    if not isinstance(snap.get("packages"), list) or not snap["packages"]:
        raise ValueError("the snapshot has no packages")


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


def take(dest: Path, repo: str, sha: str, token: str, api: str, *, get=mq._gh_json, download=mq._gh_download) -> int | None:
    """Return the run whose snapshot is now at `dest`."""
    deadline = time.monotonic() + TAKE_SECONDS
    name = NAME + sha
    listed = get(api, f"/repos/{repo}/actions/artifacts?name={name}&per_page=10", token, deadline)
    for artifact in listed["artifacts"]:
        if artifact["name"] != name or artifact["expired"] is not False:
            continue
        run = get(api, f"/repos/{repo}/actions/runs/{int(artifact['workflow_run']['id'])}", token, deadline)
        # Only the queue's own run that passed whole: a branch can upload any name.
        if not mq._is_valid_mg_run(run, repo) or run["head_sha"] != sha:
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
            archive, part = Path(tmp, "reach.zip"), Path(tmp, "reach.json")
            download(artifact["archive_download_url"], token, archive, deadline)
            part.write_bytes(_snapshot(archive, artifact["digest"]))
            os.replace(part, dest)
        return run["id"]
    return None


def main(argv: list[str]) -> int:
    command, path = argv
    if command == "check":
        try:
            check(Path(path).read_bytes())
        except (OSError, ValueError) as e:
            print(f"client-core reach: {e}", file=sys.stderr)
            return 1
        return 0
    if command != "take":
        raise SystemExit(__doc__)
    env = os.environ
    try:
        run = take(Path(path), env["GITHUB_REPOSITORY"], env["GITHUB_SHA"], env["GITHUB_TOKEN"],
                   env.get("GITHUB_API_URL", "https://api.github.com"))
    except Exception as e:  # (without it, main tests against its own baseline)
        print(f"client-core reach: cannot take the merge queue's snapshot ({type(e).__name__}: {e})")
        return 0
    if run is None:
        print("client-core reach: the merge queue left no snapshot of this commit")
    else:
        print(f"client-core reach: baseline from merge queue run {run}, which tested this commit")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
