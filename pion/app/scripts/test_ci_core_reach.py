#!/usr/bin/env python3
import base64
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))

import ci_core_reach  # noqa: E402

REPO, PIN = "example/app", "f" * 40
SHA, OLD, OLDER, SIDE = "a" * 40, "b" * 40, "c" * 40, "d" * 40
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
        # (SHA merged SIDE: the queue tested that commit too, but it is not what SHA was built on)
        self.parents = {SHA: [OLD, SIDE], SIDE: [OLDER], OLD: [OLDER], OLDER: []}
        self.runs = {}
        self.artifacts = []
        self.before = {}
        self.pins = {}
        self.asked = []
        self.left(7, SHA)

    def left(self, run, sha, **change):
        self.runs[run] = {"id": run, "run_attempt": 1, "event": "merge_group", "status": "completed",
                          "conclusion": "success", "head_sha": sha,
                          "path": ".github/workflows/pion-ui.yml", "head_repository": {"full_name": REPO}, **change}
        self.artifacts.append({"name": f"client-core-reach-{PIN}", "expired": False,
                               "workflow_run": {"id": run, "head_sha": sha}, "archive_download_url": "https://example.com/zip"})

    def take(self, sha=SHA, **artifact):
        listed = [{"digest": "sha256:" + hashlib.sha256(self.zip).hexdigest(), **a, **artifact} for a in self.artifacts]

        def get(api, path, token, deadline):
            self.asked.append(path)
            if path.startswith(f"/repos/{REPO}/contents/pion/app/TOOLCHAIN?ref="):
                return {"content": base64.b64encode((self.pins.get(path[-40:], PIN) + "\n").encode()).decode() + "\n"}
            if (at := path.partition("?name=client-core-reach-")[2][:40]) in self.parents:
                return {"artifacts": [{"digest": "sha256:" + hashlib.sha256(self.zip).hexdigest(), **a, **artifact}
                                      for a in self.before.get(at, [])]}
            if path.startswith(f"/repos/{REPO}/actions/artifacts?name=client-core-reach-{PIN}&"):
                return {"artifacts": listed}
            if path.startswith(f"/repos/{REPO}/commits?sha={sha}&"):
                return [{"sha": c, "parents": [{"sha": p} for p in ps]} for c, ps in self.parents.items()]
            return self.runs[int(path.removeprefix(f"/repos/{REPO}/actions/runs/"))]

        return ci_core_reach.take(self.dest, REPO, sha, PIN, "token", "https://api.example.com", get=get,
                                  download=lambda url, token, out, deadline: out.write_bytes(self.zip))

    def assert_kept(self):
        self.assertEqual(self.dest.read_text(), "main's own")
        self.assertEqual(os.listdir(self.dest.parent), ["reach.json"])

    def assert_took(self, *commits):
        self.assertEqual(json.loads(self.dest.read_text()), GOOD)
        self.assertEqual(self.dest.with_suffix(".commits").read_text().split(), list(commits))
        self.assertEqual(sorted(os.listdir(self.dest.parent)), ["reach.commits", "reach.json"])

    def test_takes_the_nearest_commits_snapshot(self):
        self.left(5, OLDER)
        self.left(6, OLD)
        self.left(8, SIDE)
        self.assertEqual(self.take(), (7, SHA))
        self.assert_took(SHA)
        del self.artifacts[0]
        self.assertEqual(self.take(), (6, OLD))
        self.assert_took(SHA, OLD)
        # An artifact that names no run hides none after it.
        self.artifacts.insert(0, {**self.artifacts[0], "workflow_run": None})
        self.assertEqual(self.take(), (6, OLD))
        # A run still going has passed these tests already; one that failed is passed over.
        for status in ("in_progress", "queued"):
            self.runs[6].update(status=status, conclusion=None)
            self.assertEqual(self.take(), (6, OLD))
        self.runs[6].update(status="completed", conclusion="failure")
        self.assertEqual(self.take(), (5, OLDER))
        self.assert_took(SHA, OLD, OLDER)

    def test_takes_one_of_the_name_before_until_there_is_one_of_this(self):
        def before(run, sha):
            self.left(run, sha)
            self.before[sha] = [{**self.artifacts.pop(), "name": f"client-core-reach-{sha}"}]

        before(5, OLDER)
        before(6, OLD)
        # (one of this name anywhere: none of the other is asked for)
        self.assertEqual(self.take(), (7, SHA))
        self.artifacts[0]["workflow_run"]["head_sha"] = "e" * 40
        self.dest.write_text("main's own")
        self.dest.with_suffix(".commits").unlink()
        self.asked.clear()
        self.assertIsNone(self.take())
        self.assertEqual(len(self.asked), 2)
        self.assert_kept()
        self.artifacts.clear()
        self.assertEqual(self.take(), (6, OLD))
        self.assert_took(SHA, OLD)
        # Another compiler's, a run's that failed, was run again or is no queue's, and one said of another commit.
        self.pins[OLD] = "0" * 40
        self.assertEqual(self.take(), (5, OLDER))
        self.pins.clear()
        for change in ({"conclusion": "failure"}, {"run_attempt": 2}, {"event": "pull_request"}, {"head_repository": None}):
            good = self.runs[6]
            self.runs[6] = {**good, **change}
            self.assertEqual(self.take(), (5, OLDER), change)
            self.runs[6] = good
        self.before[OLD][0]["workflow_run"] = {"id": 6, "head_sha": SHA}
        self.assertEqual(self.take(), (5, OLDER))
        self.before[OLD][0]["workflow_run"] = None
        self.assertEqual(self.take(), (5, OLDER))
        with mock.patch.object(ci_core_reach, "COMMITS_BEFORE", 2):
            self.assertIsNone(self.take())

    def test_never_takes_one_that_is_not_behind(self):
        self.artifacts.clear()
        self.left(8, SIDE)
        self.assertIsNone(self.take())
        self.left(9, "e" * 40)
        self.assertIsNone(self.take())
        self.parents = {OLD: []}
        self.left(6, OLD)
        self.assertIsNone(self.take())
        self.assert_kept()

    def test_takes_nothing_from_another_run(self):
        good = self.runs[7]
        for change in ({"event": "pull_request"}, {"event": "push"}, {"conclusion": "failure"}, {"conclusion": "cancelled"},
                       {"conclusion": None}, {"status": "in_progress"},
                       {"head_sha": OLD}, {"path": ".github/workflows/other.yml"},
                       {"head_repository": {"full_name": "fork/app"}}, {"head_repository": None}, {"run_attempt": 2}, {"run_attempt": 0},
                       {"run_attempt": True}, {"run_attempt": None}):
            with self.subTest(change):
                self.runs[7] = {**good, **change}
                self.assertIsNone(self.take())
                self.assert_kept()
        self.runs[7] = {k: v for k, v in good.items() if k != "run_attempt"}
        self.assertIsNone(self.take())
        self.assert_kept()
        self.runs[7] = good
        for change in ({"expired": True}, {"name": "client-core-reach-" + "0" * 40}):
            with self.subTest(change):
                self.assertIsNone(self.take(**change))
                self.assert_kept()

    def test_a_pull_request_looks_from_the_main_it_merges_into(self):
        with tempfile.TemporaryDirectory() as repo:
            def git(*args):
                return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *args], cwd=repo,
                                      check=True, capture_output=True, text=True).stdout.strip()

            git("init", "-q", "-b", "main")
            git("commit", "-q", "--allow-empty", "-m", "root")
            git("checkout", "-q", "-b", "pr")
            git("commit", "-q", "--allow-empty", "-m", "its own")
            git("checkout", "-q", "main")
            git("commit", "-q", "--allow-empty", "-m", "landed")
            base = git("rev-parse", "HEAD")
            git("merge", "-q", "--no-ff", "-m", f"merge\n\nparent {SHA}", "pr")
            head = git("rev-parse", "HEAD")
            # (as actions/checkout leaves it: git itself then knows no parent of HEAD)
            Path(repo, ".git", "shallow").write_text(head + "\n")
            with contextlib.chdir(repo):
                self.assertEqual(ci_core_reach._start("pull_request", head), base)
                self.assertEqual(ci_core_reach._start("merge_group", head), head)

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
        env = {"GITHUB_REPOSITORY": REPO, "GITHUB_SHA": SHA, "GITHUB_TOKEN": "token", "GITHUB_EVENT_NAME": "push"}
        for how in ({"side_effect": TimeoutError("late")}, {"side_effect": KeyError("digest")}, {"return_value": None}, {"return_value": (7, SHA)}):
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

    def test_check_refuses_a_test_that_passed_only_by_itself(self):
        self.dest.write_text(json.dumps(GOOD))
        out = self.dest.with_name("said")
        ok = "test result: ok. 9810 passed; 0 failed"
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(ci_core_reach.main(["check", str(self.dest), str(out)]), 1)
            for said in ("", f"{ok}; 1 isolated rerun\n", f"{ok}; 3 isolated reruns\n", f"{ok}; 2 filtered out\n",
                         f"{ok}\n{ok}\n", "test result: FAILED. 9 passed; 1 failed\n"):
                out.write_text(said)
                self.assertEqual(ci_core_reach.main(["check", str(self.dest), str(out)]), 1, said)
        out.write_text(f"test sync::a ... ok\n{ok}\n")
        self.assertEqual(ci_core_reach.main(["check", str(self.dest), str(out)]), 0)


if __name__ == "__main__":
    unittest.main()
