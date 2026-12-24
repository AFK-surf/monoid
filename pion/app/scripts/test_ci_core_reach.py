#!/usr/bin/env python3
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))

import ci_core_reach  # noqa: E402

REPO, SHA = "example/app", "a" * 40
GOOD = {"format": "reach-snap-v1", "verified": True, "packages": [{"package": "sync"}]}
BAD = (b"", b"[]", b"{}", *(json.dumps({**GOOD, **change}).encode()
                          for change in ({"format": "v0"}, {"verified": False}, {"packages": []}, {"packages": {}})))


def archive(*files):
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        for i, raw in enumerate(files):
            z.writestr(f"reach{i}.json", raw)
    return out.getvalue()


class CoreReachTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.dest = Path(directory.name, "reach", "reach.json")
        self.dest.parent.mkdir()
        self.dest.write_text("main's own")
        self.zip = archive(json.dumps(GOOD))
        self.artifact = {"name": f"client-core-reach-{SHA}", "expired": False, "workflow_run": {"id": 7},
                         "archive_download_url": "https://example.com/zip"}
        self.run_ = {"id": 7, "event": "merge_group", "status": "completed", "conclusion": "success", "head_sha": SHA,
                     "path": ".github/workflows/pion-ui.yml", "head_repository": {"full_name": REPO}}

    def take(self, **artifact):
        listed = {"digest": "sha256:" + hashlib.sha256(self.zip).hexdigest(), **self.artifact, **artifact}

        def get(api, path, token, deadline):
            return self.run_ if path == f"/repos/{REPO}/actions/runs/7" else {"artifacts": [listed]}

        return ci_core_reach.take(self.dest, REPO, SHA, "token", "https://api.example.com", get=get,
                                  download=lambda url, token, out, deadline: out.write_bytes(self.zip))

    def assert_kept(self):
        self.assertEqual(self.dest.read_text(), "main's own")
        self.assertEqual(os.listdir(self.dest.parent), ["reach.json"])

    def test_takes_the_queue_snapshot_of_this_commit(self):
        self.assertEqual(self.take(), 7)
        self.assertEqual(json.loads(self.dest.read_text()), GOOD)
        self.assertEqual(os.listdir(self.dest.parent), ["reach.json"])

    def test_takes_nothing_from_another_run(self):
        good = self.run_
        for change in ({"event": "pull_request"}, {"event": "push"}, {"status": "in_progress"}, {"conclusion": "failure"},
                       {"head_sha": "b" * 40}, {"path": ".github/workflows/other.yml"},
                       {"head_repository": {"full_name": "fork/app"}}):
            with self.subTest(change):
                self.run_ = {**good, **change}
                self.assertIsNone(self.take())
                self.assert_kept()
        self.run_ = good
        for change in ({"expired": True}, {"name": "client-core-reach-other"}):
            with self.subTest(change):
                self.assertIsNone(self.take(**change))
                self.assert_kept()

    def test_a_bad_archive_leaves_the_baseline(self):
        with self.assertRaises(ValueError):
            self.take(digest="sha256:" + "0" * 64)
        self.assert_kept()
        for files in ((), (json.dumps(GOOD),) * 2, *((raw,) for raw in BAD)):
            with self.subTest(files):
                self.zip = archive(*files)
                with self.assertRaises(ValueError):
                    self.take()
                self.assert_kept()

    def test_take_never_fails_the_job(self):
        env = {"GITHUB_REPOSITORY": REPO, "GITHUB_SHA": SHA, "GITHUB_TOKEN": "token"}
        for how in ({"side_effect": TimeoutError("late")}, {"side_effect": KeyError("digest")}, {"return_value": None}):
            with self.subTest(how), mock.patch.dict(os.environ, env), mock.patch.object(ci_core_reach, "take", **how), \
                    contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(ci_core_reach.main(["take", str(self.dest)]), 0)
        with mock.patch.dict(os.environ, clear=True), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(ci_core_reach.main(["take", str(self.dest)]), 0)

    def test_check(self):
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(ci_core_reach.main(["check", str(self.dest.with_name("missing"))]), 1)
            for raw in BAD:
                self.dest.write_bytes(raw)
                self.assertEqual(ci_core_reach.main(["check", str(self.dest)]), 1, raw)
        self.dest.write_text(json.dumps(GOOD))
        self.assertEqual(ci_core_reach.main(["check", str(self.dest)]), 0)


if __name__ == "__main__":
    unittest.main()
