#!/usr/bin/env python3
import contextlib
import hashlib
import io
import json
import os
import re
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


MAC = "host-sessions-reach-darwin-arm64-" + "1" * 64
PIPELINE = ".github/workflows/pipeline.yml"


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

    def test_join(self):
        ok = "test result: ok. 2 passed; 0 failed\n"

        def snap(*ids, **change):
            return json.dumps({**GOOD, "packages": [{"stable_id": i} for i in ids], **change}).encode()

        self.assertEqual(json.loads(ci_core_reach.join([(snap("a", "b"), ok), (snap("sync"), ok)])),
                         {**GOOD, "packages": [{"stable_id": "a"}, {"stable_id": "b"}, {"stable_id": "sync"}]})
        rerun = ok.replace("failed", "failed; 1 isolated rerun")
        for parts in ([(snap("a"), rerun), (snap("sync"), ok)], [(snap("a"), ok), (snap("sync"), rerun)],
                      [(snap("a"), ok), (snap("sync"), "")], [(snap("a"), ok), (snap("a", "sync"), ok)],
                      [(snap("a"), ok), (snap("sync", hash_mode="other"), ok)],
                      *([(snap("a"), ok), (raw, ok)] for raw in BAD), *([(raw, ok), (snap("sync"), ok)] for raw in BAD)):
            with self.subTest(parts), self.assertRaises(ValueError):
                ci_core_reach.join(parts)


    def take_mac(self, name=MAC, sha=SHA, **run):
        """`take` with the Mac's name, over what GitHub lists under that very name."""
        def get(api, path, token, deadline):
            self.asked.append(path)
            if "/actions/artifacts?name=" in path:
                asked = path.partition("?name=")[2].partition("&")[0]
                return {"artifacts": [{"digest": "sha256:" + hashlib.sha256(self.zip).hexdigest(), **a}
                                      for a in self.artifacts if a["name"] == asked]}
            if path.startswith(f"/repos/{REPO}/commits?sha={sha}&"):
                return [{"sha": c, "parents": [{"sha": p} for p in ps]} for c, ps in self.parents.items()]
            return {**self.runs[int(path.removeprefix(f"/repos/{REPO}/actions/runs/"))], **run}

        return ci_core_reach.take(self.dest, REPO, sha, "", "token", "https://api.example.com", host=name, get=get,
                                  download=lambda url, token, out, deadline: out.write_bytes(self.zip))

    def left_mac(self, run, sha, name=MAC, **change):
        self.left(run, sha, **{"path": PIPELINE, **change})
        self.artifacts[-1]["name"] = name

    def test_the_mac_takes_the_nearest_commits_own(self):
        self.left_mac(5, OLDER)
        self.left_mac(6, OLD)
        self.left_mac(8, SIDE)
        self.assertEqual(self.take_mac(), (6, OLD))
        self.assert_took(SHA, OLD)
        self.runs[6].update(status="completed", conclusion="failure")
        self.assertEqual(self.take_mac(), (5, OLDER))
        self.assert_took(SHA, OLD, OLDER)

    def test_the_mac_never_takes_another_platforms_or_compilers(self):
        # The client core's (Linux) of this very commit, alone: nothing, and it is never asked for.
        self.assertIsNone(self.take_mac())
        self.assertFalse([path for path in self.asked if "client-core-reach-" in path])
        # A Mac's with another compiler, SDK or files, and one a workflow other than the pipeline left.
        self.left_mac(8, SHA, name="host-sessions-reach-darwin-arm64-" + "2" * 64)
        self.left_mac(9, SHA, name="host-sessions-reach-linux-x64-" + "1" * 64)
        self.left_mac(10, SHA, path=".github/workflows/pion-ui.yml")
        self.assertIsNone(self.take_mac())
        self.assert_kept()
        # Nor does the client core take a Mac's.
        self.artifacts = [a for a in self.artifacts if a["workflow_run"]["id"] == 8]
        self.artifacts[0]["name"] = MAC
        self.assertIsNone(self.take())
        self.assert_kept()
        for name in ("", "client-core-reach-" + PIN, "host-sessions-reach-linux-arm64-" + "1" * 64, MAC[:-1], MAC + "1", MAC + "\n"):
            with self.subTest(name), self.assertRaises(SystemExit):
                ci_core_reach.main(["take", str(self.dest), name])

    def test_linux_takes_its_own_and_never_a_macs(self):
        linux = MAC.replace("darwin-arm64", "linux-x64")
        self.left_mac(8, SHA)
        self.assertIsNone(self.take_mac(linux))
        self.assert_kept()
        self.left_mac(6, OLD, name=linux)
        self.assertEqual(self.take_mac(linux), (6, OLD))
        self.assert_took(SHA, OLD)
        # (the Mac's is of a nearer commit, and is the Mac's still)
        self.assertEqual(self.take_mac(), (8, SHA))
        for name in (linux, MAC):
            with self.subTest(name), mock.patch.dict(os.environ, {}, clear=True):
                self.assertEqual(ci_core_reach.main(["take", str(self.dest), name]), 0)

    def test_the_macs_other_packages_take_their_own_alone(self):
        unit = MAC.replace("host-sessions", "station-host-macos")
        self.left_mac(8, SHA)
        self.assertIsNone(self.take_mac(unit))
        self.assert_kept()
        self.left_mac(6, OLD, name=unit)
        self.assertEqual(self.take_mac(unit), (6, OLD))
        self.assert_took(SHA, OLD)
        # (host_sessions' is of a nearer commit, and is host_sessions' still)
        self.assertEqual(self.take_mac(), (8, SHA))
        printed = io.StringIO()
        with mock.patch.dict(os.environ, {}, clear=True), contextlib.redirect_stdout(printed):
            self.assertEqual(ci_core_reach.main(["take", str(self.dest), unit]), 0)
        self.assertRegex(printed.getvalue(), "^station-host-macos reach: cannot take ")
        for name in (unit.replace("darwin-arm64", "linux-x64"), unit[:-1], unit + "1", unit + "\n", "x" + unit):
            with self.subTest(name), self.assertRaises(SystemExit):
                ci_core_reach.main(["take", str(self.dest), name])

    def test_the_mac_takes_nothing_from_another_run(self):
        self.artifacts.clear()
        self.left_mac(7, SHA)
        for change in ({"event": "pull_request"}, {"event": "push"}, {"event": "workflow_dispatch"}, {"conclusion": "failure"},
                       {"conclusion": "cancelled"}, {"conclusion": None}, {"status": "in_progress"}, {"head_sha": OLD},
                       {"head_repository": {"full_name": "fork/app"}}, {"head_repository": None},
                       {"run_attempt": 2}, {"run_attempt": 0}, {"run_attempt": True}, {"run_attempt": "1"}, {"run_attempt": None}):
            with self.subTest(change):
                self.assertIsNone(self.take_mac(**change))
                self.assert_kept()
        self.artifacts.clear()
        self.left_mac(8, SIDE)
        self.left_mac(9, "e" * 40)
        self.assertIsNone(self.take_mac())
        self.assert_kept()

    def test_check_reads_the_json_line(self):
        self.dest.write_text(json.dumps(GOOD))
        out = self.dest.with_name("said")
        # Trimmed from real hosted macos-26 outputs of run 51716276476 (main `--affected-from` run and `--filter` guards).
        good = {
            "ok": True, "total": 1, "passed": 1, "failed": 0, "deps_skipped": 0, "packages": ["host_sessions"],
            "tests": [{"pkg": "host_sessions",
                       "name": "renewals of a Codex login left as its app-server goes are told once, under way or not yet taken",
                       "ok": True, "duration_us": 392, "duration_ms": 0}],
            "timings": {"build_ms": 34697, "run_ms": 159, "tests_us": 392,
                        "packages": [{"package": "host_sessions", "tests": 1, "tests_us": 392}]},
            "selection": {"mode": "affected", "rules": "affected-v1", "hash_mode": "noline-v1",
                          "baseline": "/Users/runner/work/_temp/queue-reach.json",
                          "packages": [{"package": "host_sessions", "fallback_reason": None, "candidates": 5006,
                                        "selected": 1, "skipped": 5005, "reasons": {"changed": 0, "added": 1, "fallback": 0}}]},
        }
        guards = {
            "ok": True, "total": 2, "passed": 2, "failed": 0, "deps_skipped": 0, "packages": ["host_sessions"],
            "tests": [
                {"pkg": "host_sessions", "name": "pty_descendant_pids finds grandchild process on linux and darwin and leaves no orphans",
                 "ok": True, "duration_us": 8484, "duration_ms": 8},
                {"pkg": "host_sessions", "name": "B7 F-19: real machine_stats_json populates swapUsedBytes per platform contract in host_json_of",
                 "ok": True, "duration_us": 308, "duration_ms": 0},
            ],
            "timings": {"build_ms": 1829, "run_ms": 314, "tests_us": 8792,
                        "packages": [{"package": "host_sessions", "tests": 2, "tests_us": 8792}]},
            "filtered_out": 5004,
        }

        def said(base=good, **change):
            return json.dumps({**base, **change}, separators=(",", ":"))

        def check(text, *flags):
            out.write_text(text)
            printed = io.StringIO()
            with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(printed):
                return ci_core_reach.main(["check", *flags, str(self.dest), str(out)]), printed.getvalue()

        one = good["tests"][0]
        self.assertEqual(check(f"building\n{said()}\n"), (0, ""))
        self.assertEqual(check(said(total=0, passed=0, tests=[])), (0, ""))
        self.assertEqual(check(said(isolated_reruns=0, tests=[{**one, "isolated_rerun": False}],
                                    reach_snapshot={"written": True})), (0, ""))
        for text in (said(ok=False), said(failed=1), said(passed=0), said(deps_skipped=1), said(isolated_reruns=1),
                     said(isolated_reruns=False), said(tests=[{**one, "isolated_rerun": True}]),
                     said(tests=[{**one, "isolated_rerun": 0}]), said(tests=[{**one, "ok": False}]),
                     said(tests=[one, one]), said(total=None), said(total=True, passed=True, tests=[one]),
                     said(reach_snapshot={"written": False, "error": "disk full"}),
                     said(reach_snapshot={"written": 1}), said(reach_snapshot={"written": True, "extra": 1}),
                     said()[:-1], f"{said()}\n{said()}\n", f"{said()}\ntest result: ok. 1 passed; 0 failed\n"):
            with self.subTest(text):
                self.assertEqual(check(text), (1, ""))
        # What it does not know may tell of a test run again: no snapshot, and a warning that names it.
        # In particular, the main run never filters tests out (`filtered_out` is rejected without `--filtered`).
        for text, names in ((said(retried=0), "retried"), (said(tests=[{**one, "attempts": 1}]), "tests[].attempts"),
                            (said(filtered_out=0), "filtered_out"), (said(guards), "filtered_out"),
                            (said(tests={}, total=0, passed=0), "tests"), (said(tests=[1, 2]), "tests"), (said(tests=None), "tests"),
                            ('{"ok":true}', "tests")):
            with self.subTest(text):
                code, printed = check(text)
                self.assertEqual(code, 1)
                self.assertRegex(printed, r"^::warning title=.*" + re.escape(names))

        # `--filtered` is for a narrowed run beside the snapshot's (the 18 Darwin guards): it requires a non-negative
        # int `filtered_out` while still refusing reruns, text-only output, and unknown keys.
        self.assertEqual(check(said(guards), "--filtered"), (0, ""))
        self.assertEqual(check(said(guards, filtered_out=0, isolated_reruns=0), "--filtered"), (0, ""))
        for text in (said(good), said(guards, filtered_out=-1), said(guards, filtered_out=True),
                     said(guards, filtered_out=False), said(guards, filtered_out="5004"), said(guards, filtered_out=None),
                     said(guards, isolated_reruns=1),
                     said(guards, tests=[guards["tests"][0], {**guards["tests"][1], "isolated_rerun": True}]),
                     "test result: ok. 18 passed; 0 failed\n"):
            with self.subTest(("filtered", text)):
                self.assertEqual(check(text, "--filtered"), (1, ""))
        for text, names in ((said(guards, retried=0), "retried"),
                            (said(guards, tests=[guards["tests"][0], {**guards["tests"][1], "attempts": 1}]), "tests[].attempts")):
            with self.subTest(("filtered-unknown", text)):
                code, printed = check(text, "--filtered")
                self.assertEqual(code, 1)
                self.assertRegex(printed, r"^::warning title=.*" + re.escape(names))

        # `--deps-untested` is for a run of a workspace's packages (`station-host-macos`): it counts the packages they
        # depend on that it did not test, and nothing else is let through with them.
        for skipped in (0, 105):
            self.assertEqual(check(said(deps_skipped=skipped), "--deps-untested"), (0, ""))
        self.assertEqual(check(said(deps_skipped=105)), (1, ""))
        self.assertEqual(check(said(guards, deps_skipped=105), "--filtered"), (1, ""))
        for change in ({"deps_skipped": -1}, {"deps_skipped": True}, {"deps_skipped": "105"}, {"deps_skipped": None},
                       {"ok": False}, {"failed": 1}, {"passed": 0}, {"isolated_reruns": 1},
                       {"tests": [{**one, "isolated_rerun": True}]}, {"tests": [{**one, "ok": False}]}):
            with self.subTest(("deps-untested", change)):
                self.assertEqual(check(said(**{"deps_skipped": 105, **change}), "--deps-untested"), (1, ""))
        self.assertEqual(check("test result: ok. 1 passed; 0 failed\n", "--deps-untested"), (1, ""))
        self.assertEqual(check(said(filtered_out=0, deps_skipped=105), "--deps-untested")[0], 1)
        for flags in (["--filtered"], ["--deps-untested"]):
            with self.assertRaises(SystemExit):
                ci_core_reach.main(["check", *flags, str(self.dest)])

    def test_picks_the_nearer_snapshot(self):
        queue, main = self.dest.with_name("queue.json"), self.dest
        commits, at = queue.with_suffix(".commits"), main.with_name("commit")
        pick = ci_core_reach.pick
        self.assertEqual(pick(queue, main), main)
        # The commits come before the snapshot: without it they say nothing.
        commits.write_text(f"{SHA}\n{OLD}\n")
        at.write_text(f"{SHA}\n")
        self.assertEqual(pick(queue, main), main)
        self.assertIsNone(pick(queue, main.with_name("missing")))
        queue.write_text("{}")
        self.assertEqual(pick(queue, main.with_name("missing")), queue)
        self.assertEqual(pick(queue, main), main)
        # Main's of the same commit, one behind it, one unknown, and one that says none.
        for text in (OLD, OLDER, SIDE, "", "\n"):
            at.write_text(text)
            self.assertEqual(pick(queue, main), queue, text)
        at.unlink()
        self.assertEqual(pick(queue, main), queue)
        commits.write_text("")
        at.write_text("")
        self.assertEqual(pick(queue, main), queue)


if __name__ == "__main__":
    unittest.main()
