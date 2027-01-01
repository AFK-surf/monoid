#!/usr/bin/env python3
import contextlib
import hashlib
import io
import json
import os
import re
import shutil
import struct
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import tracemalloc
import unittest
from unittest import mock
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))

import ci_core_reach  # noqa: E402

REPO, PIN = "example/app", "f" * 40
MADE_ON = "linux-arm64-" + PIN
SHA, OLD, OLDER, SIDE = "a" * 40, "b" * 40, "c" * 40, "d" * 40
GOOD = {"format": "reach-snap-v1", "verified": True, "packages": [{"package": "sync"}]}
BAD = (b"", b"[]", b"{}", *(json.dumps({**GOOD, **change}).encode()
                          for change in ({"format": "v0"}, {"format": "reach-snap-v3"}, {"format": None}, {"verified": False}, {"packages": []}, {"packages": {}})))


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
        self.artifacts.append({"name": f"client-core-reach-{MADE_ON}", "expired": False,
                               "workflow_run": {"id": run, "head_sha": sha}, "archive_download_url": "https://example.com/zip"})

    def take(self, sha=SHA, **artifact):
        listed = [{"digest": "sha256:" + hashlib.sha256(self.zip).hexdigest(), **a, **artifact} for a in self.artifacts]

        def get(api, path, token, deadline):
            if path.startswith(f"/repos/{REPO}/actions/artifacts?name=client-core-reach-{MADE_ON}&"):
                return {"artifacts": listed}
            if path.startswith(f"/repos/{REPO}/commits?sha={sha}&"):
                return [{"sha": c, "parents": [{"sha": p} for p in ps]} for c, ps in self.parents.items()]
            return self.runs[int(path.removeprefix(f"/repos/{REPO}/actions/runs/"))]

        return ci_core_reach.take(self.dest, REPO, sha, MADE_ON, "token", "https://api.example.com", get=get,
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
        # (another compiler's, another machine's, and one from before the name said the machine)
        for change in ({"expired": True}, {"name": "client-core-reach-linux-arm64-" + "0" * 40},
                       {"name": f"client-core-reach-linux-x64-{PIN}"}, {"name": f"client-core-reach-{PIN}"}):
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
        env = {"GITHUB_REPOSITORY": REPO, "GITHUB_SHA": SHA, "GITHUB_TOKEN": "token", "GITHUB_EVENT_NAME": "push",
               "CORE_ARCH": "arm64"}
        pin = ci_core_reach.mq.read_toolchain_sha("pion/app/TOOLCHAIN")
        for how in ({"side_effect": TimeoutError("late")}, {"side_effect": KeyError("digest")}, {"return_value": None}, {"return_value": (7, SHA)}):
            for machine in ("arm64", "x64"):
                with self.subTest(how, machine=machine), mock.patch.dict(os.environ, {**env, "CORE_ARCH": machine}), \
                        mock.patch.object(ci_core_reach, "take", **how) as take, contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(ci_core_reach.main(["take", str(self.dest)]), 0)
                    # It asks for its own machine's, of the compiler the app is pinned to.
                    self.assertEqual(take.call_args.args[:4], (self.dest, REPO, SHA, f"linux-{machine}-{pin}"))
        # A job that does not say its machine takes none: it never asks for a name another machine may have left.
        with mock.patch.dict(os.environ, env), mock.patch.object(ci_core_reach, "take") as take, \
                contextlib.redirect_stdout(io.StringIO()) as said:
            del os.environ["CORE_ARCH"]
            self.assertEqual(ci_core_reach.main(["take", str(self.dest)]), 0)
        take.assert_not_called()
        self.assertIn("KeyError: 'CORE_ARCH'", said.getvalue())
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
        good_v2 = {
            "format": "reach-snap-v2",
            "hash_mode": "noline-v1",
            "verified": True,
            "packages": [{"package": "host_sessions", "stable_id": "host_sessions", "pure_inits_fp": "a" * 64, "tests": []}],
        }
        self.dest.write_text(json.dumps(good_v2))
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
        v2_a = json.dumps({
            "format": "reach-snap-v2",
            "verified": True,
            "packages": [{"stable_id": "a", "pure_inits_fp": "1" * 64}],
        }).encode()
        v2_b = json.dumps({
            "format": "reach-snap-v2",
            "verified": True,
            "packages": [{"stable_id": "b", "pure_inits_fp": "2" * 64}],
        }).encode()
        self.assertEqual(
            json.loads(ci_core_reach.join([(v2_a, ok), (v2_b, ok)])),
            {
                "format": "reach-snap-v2",
                "verified": True,
                "packages": [
                    {"stable_id": "a", "pure_inits_fp": "1" * 64},
                    {"stable_id": "b", "pure_inits_fp": "2" * 64},
                ],
            },
        )
        with self.assertRaises(ValueError):
            ci_core_reach.join([(snap("a"), ok), (v2_b, ok)])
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
        for name in ("", "client-core-reach-" + MADE_ON, "host-sessions-reach-linux-arm64-" + "1" * 64, MAC[:-1], MAC + "1", MAC + "\n"):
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

    def test_check_accepts_recovered_isolated_reruns_omitted_from_snapshot(self):
        out = self.dest.with_name("said")

        def run_check(snap, text, *flags):
            self.dest.write_text(json.dumps(snap))
            out.write_text(text)
            printed = io.StringIO()
            with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(printed):
                return ci_core_reach.main(["check", *flags, str(self.dest), str(out)]), printed.getvalue()

        def make_snap(*packages):
            return {"format": "reach-snap-v1", "verified": True, "packages": list(packages)}

        def make_result(tests, *, reruns=None, deps_skipped=0, reach_snapshot={"written": True}, **extra):
            body = {
                "ok": True,
                "total": len(tests),
                "passed": len(tests),
                "failed": 0,
                "deps_skipped": deps_skipped,
                "packages": sorted({t["pkg"] for t in tests if isinstance(t.get("pkg"), str)}),
                "tests": tests,
                **extra,
            }
            if reruns is not None:
                body["isolated_reruns"] = reruns
            if reach_snapshot is not None:
                body["reach_snapshot"] = reach_snapshot
            return json.dumps(body, separators=(",", ":"))

        clean_a = {"pkg": "host_sessions", "name": "clean_a", "ok": True, "duration_us": 100, "duration_ms": 0}
        clean_b = {"pkg": "host_sessions", "name": "clean_b", "ok": True, "isolated_rerun": False, "duration_us": 200, "duration_ms": 0}
        rec_full = {
            "pkg": "host_sessions",
            "name": "flaky_a",
            "ok": True,
            "isolated_rerun": True,
            "batch_fail": "failed",
            "batch_prior_tests": 2,
            "batch_prior": ["clean_a", "clean_b"],
            "batch_error": "pion panic at a.pion:1: boom",
            "isolated_rerun_ms": 42,
            "duration_us": 42000,
            "duration_ms": 42,
        }
        snap_omitted = make_snap({"package": "host_sessions", "stable_id": "hs", "tests": [{"name": "clean_a"}, {"name": "clean_b"}]})

        # Positive: all three batch_fail kinds and full/minimal isolated metadata.
        for kind in ("failed", "early_exit", "exit"):
            with self.subTest(batch_fail=kind):
                rec = {**rec_full, "batch_fail": kind}
                self.assertEqual(run_check(snap_omitted, make_result([clean_a, clean_b, rec], reruns=1)), (0, ""))
        rec_minimal = {"pkg": "host_sessions", "name": "flaky_a", "ok": True, "isolated_rerun": True}
        self.assertEqual(run_check(snap_omitted, make_result([clean_a, rec_minimal], reruns=1)), (0, ""))

        # Positive: multiple recovered tests, including a package whose sole test was omitted (`tests: []`).
        rec_sole = {
            "pkg": "solo",
            "name": "only_test",
            "ok": True,
            "isolated_rerun": True,
            "batch_fail": "early_exit",
            "isolated_rerun_ms": 5,
        }
        snap_multi = make_snap(
            {"package": "host_sessions", "stable_id": "hs", "tests": [{"name": "clean_a"}]},
            {"package": "solo", "stable_id": "solo", "tests": []},
        )
        self.assertEqual(run_check(snap_multi, make_result([clean_a, rec_full, rec_sole], reruns=2)), (0, ""))

        # Positive: duplicate package names both omit the recovered test.
        snap_dup_omitted = make_snap(
            {"package": "host_sessions", "stable_id": "hs-1", "tests": [{"name": "clean_a"}]},
            {"package": "host_sessions", "stable_id": "hs-2", "tests": [{"name": "other"}]},
        )
        self.assertEqual(run_check(snap_dup_omitted, make_result([clean_a, rec_full], reruns=1)), (0, ""))

        # Positive: `--deps-untested` with recovered test omitted.
        self.assertEqual(
            run_check(snap_omitted, make_result([clean_a, rec_full], reruns=1, deps_skipped=105), "--deps-untested"),
            (0, ""),
        )

        # Positive: `join` allows recovered tests when each part omits its own (including `tests: []` and duplicate package names).
        part1_snap = json.dumps(make_snap(
            {"package": "solo", "stable_id": "solo", "tests": []},
            {"package": "dup", "stable_id": "dup-1", "tests": [{"name": "ok_1"}]},
            {"package": "dup", "stable_id": "dup-2", "tests": [{"name": "ok_2"}]},
        )).encode()
        part1_said = make_result([
            rec_sole,
            {"pkg": "dup", "name": "flaky_dup", "ok": True, "isolated_rerun": True, "batch_fail": "failed"},
            {"pkg": "dup", "name": "ok_1", "ok": True},
        ], reruns=2)
        part2_snap = json.dumps(make_snap(
            {"package": "sync", "stable_id": "sync", "tests": [{"name": "s1"}]},
        )).encode()
        part2_said = make_result([{"pkg": "sync", "name": "s1", "ok": True}], reruns=0)
        joined = json.loads(ci_core_reach.join([(part1_snap, part1_said), (part2_snap, part2_said)]))
        self.assertEqual([p["stable_id"] for p in joined["packages"]], ["solo", "dup-1", "dup-2", "sync"])

        # Negative 1: snapshot still contains recovered (pkg, name), including duplicate-package case where only one omitted it.
        snap_still_has = make_snap({"package": "host_sessions", "stable_id": "hs", "tests": [{"name": "clean_a"}, {"name": "flaky_a"}]})
        snap_dup_one_has = make_snap(
            {"package": "host_sessions", "stable_id": "hs-1", "tests": [{"name": "clean_a"}]},
            {"package": "host_sessions", "stable_id": "hs-2", "tests": [{"name": "flaky_a"}]},
        )
        for bad_snap in (snap_still_has, snap_dup_one_has):
            with self.subTest(still_has=bad_snap):
                self.assertEqual(run_check(bad_snap, make_result([clean_a, rec_full], reruns=1)), (1, ""))

        # Negative 2: reach_snapshot missing (`None`) or not `{"written": True}`.
        for bad_rs in (None, {"written": False}, {"written": False, "error": "disk full"}, {"written": 1}, {"written": True, "extra": 1}):
            with self.subTest(reach_snapshot=bad_rs):
                self.assertEqual(run_check(snap_omitted, make_result([clean_a, rec_full], reruns=1, reach_snapshot=bad_rs)), (1, ""))

        # Negative 3: isolated_reruns count mismatch or non-int/non-bool values.
        for bad_text in (
            make_result([clean_a, rec_full], reruns=2),
            make_result([clean_a, rec_full], reruns=0),
            make_result([clean_a, rec_full], reruns=None),
            make_result([clean_a], reruns=1),
            make_result([clean_a, rec_full], reruns=-1),
            make_result([clean_a, rec_full], reruns=True),
            make_result([clean_a, {**clean_a, "name": "flaky_a", "isolated_rerun": 1}], reruns=1),
            make_result([clean_a, {**clean_a, "name": "flaky_a", "isolated_rerun": 0}], reruns=0),
            make_result([clean_a, {**clean_a, "name": "flaky_a", "isolated_rerun": None}], reruns=0),
            make_result([clean_a, {**clean_a, "name": "flaky_a", "isolated_rerun": "true"}], reruns=1),
        ):
            with self.subTest(bad_count=bad_text):
                self.assertEqual(run_check(snap_omitted, bad_text), (1, ""))

        # Negative 4: recovered test lacks pkg/name, has non-str/empty pkg/name, or pkg is absent from snap["packages"].
        for bad_rec in (
            {k: v for k, v in rec_full.items() if k != "pkg"},
            {**rec_full, "pkg": ""},
            {**rec_full, "pkg": 123},
            {**rec_full, "pkg": None},
            {**rec_full, "pkg": "missing_pkg"},
            {k: v for k, v in rec_full.items() if k != "name"},
            {**rec_full, "name": ""},
            {**rec_full, "name": 123},
            {**rec_full, "name": None},
        ):
            with self.subTest(bad_rec=bad_rec):
                self.assertEqual(run_check(snap_omitted, make_result([clean_a, bad_rec], reruns=1)), (1, ""))

        # Negative 5: snap["packages"] entries malformed when reruns > 0.
        for bad_pkgs in (
            [{"package": "host_sessions"}],
            [{"package": "host_sessions", "tests": {}}],
            [{"package": "host_sessions", "tests": None}],
            [{"package": "host_sessions", "tests": ["clean_a"]}],
            [{"package": "host_sessions", "tests": [{"other": "clean_a"}]}],
            [{"package": "host_sessions", "tests": [{"name": 123}]}],
            [{"tests": []}],
            [{"package": 123, "tests": []}],
            ["not-a-dict"],
        ):
            with self.subTest(bad_pkgs=bad_pkgs):
                self.assertEqual(run_check(make_snap(*bad_pkgs), make_result([clean_a, rec_full], reruns=1)), (1, ""))
        for bad_direct_snap in ({}, {"packages": []}, "not-a-dict"):
            with self.subTest(bad_direct_snap=bad_direct_snap), self.assertRaises(ValueError):
                ci_core_reach.check_said(make_result([clean_a, rec_full], reruns=1), snap=bad_direct_snap)

        # Negative 6: `--filtered` refuses isolated reruns even when snapshot omits the test.
        self.assertEqual(
            run_check(snap_omitted, make_result([clean_a, rec_full], reruns=1, filtered_out=5), "--filtered"),
            (1, ""),
        )
        self.assertEqual(
            run_check(snap_omitted, make_result([clean_a, rec_full], reruns=0, filtered_out=5), "--filtered"),
            (1, ""),
        )

        # Negative 7: direct `check_said(said)` without `snap` refuses isolated reruns.
        with self.assertRaises(ValueError):
            ci_core_reach.check_said(make_result([clean_a, rec_full], reruns=1))
        with self.assertRaises(ValueError):
            ci_core_reach.check_said(make_result([clean_a, rec_full], reruns=0))

        # Negative 8: plain text `; 1 isolated rerun` is still refused even with `snap`.
        self.assertEqual(run_check(snap_omitted, "test result: ok. 1 passed; 0 failed; 1 isolated rerun\n"), (1, ""))
        with self.assertRaises(ValueError):
            ci_core_reach.check_said("test result: ok. 1 passed; 0 failed; 1 isolated rerun\n", snap=snap_omitted)

        # Negative 9: `join` refuses when either part's snapshot still holds that part's recovered test.
        part1_bad_snap = json.dumps(make_snap(
            {"package": "solo", "stable_id": "solo", "tests": [{"name": "only_test"}]},
            {"package": "dup", "stable_id": "dup-1", "tests": [{"name": "ok_1"}]},
        )).encode()
        part2_bad_snap = json.dumps(make_snap(
            {"package": "sync", "stable_id": "sync", "tests": [{"name": "s_flaky"}]},
        )).encode()
        part2_rec_said = make_result([{"pkg": "sync", "name": "s_flaky", "ok": True, "isolated_rerun": True}], reruns=1)
        for bad_parts in ([(part1_bad_snap, part1_said), (part2_snap, part2_said)], [(part2_snap, part2_said), (part2_bad_snap, part2_rec_said)]):
            with self.subTest(bad_join=len(bad_parts)), self.assertRaises(ValueError):
                ci_core_reach.join(bad_parts)

        # UnknownWords 1: non-recovered test carrying any isolated-only key fails with warning.
        for key, val in (("batch_fail", "failed"), ("batch_prior_tests", 1), ("batch_prior", ["x"]),
                         ("batch_error", "err"), ("isolated_rerun_ms", 1)):
            for base_t in (clean_a, clean_b):
                with self.subTest(normal_key=key, has_flag="isolated_rerun" in base_t):
                    code, printed = run_check(snap_omitted, make_result([{**base_t, key: val}], reruns=0))
                    self.assertEqual(code, 1)
                    self.assertRegex(printed, r"^::warning title=No test snapshot is kept until ci_core_reach\.py knows what pionc says::.*tests\[\]\." + re.escape(key))
                    code, printed = run_check(snap_omitted, make_result([{**base_t, key: val}, rec_full], reruns=1))
                    self.assertEqual(code, 1)
                    self.assertRegex(printed, r"^::warning title=No test snapshot is kept until ci_core_reach\.py knows what pionc says::.*tests\[\]\." + re.escape(key))
                    code, printed = run_check(snap_omitted, make_result([{**base_t, key: val}], reruns=0, filtered_out=3), "--filtered")
                    self.assertEqual(code, 1)
                    self.assertRegex(printed, r"^::warning title=No test snapshot is kept until ci_core_reach\.py knows what pionc says::.*tests\[\]\." + re.escape(key))

        # UnknownWords 2: recovered test carrying unknown key or unknown batch_fail value fails with warning
        # even when snapshot still contains the recovered test (UnknownWords precedes snapshot inspection).
        code, printed = run_check(snap_still_has, make_result([clean_a, {**rec_full, "attempts": 2}], reruns=1))
        self.assertEqual(code, 1)
        self.assertRegex(printed, r"^::warning title=No test snapshot is kept until ci_core_reach\.py knows what pionc says::.*tests\[\]\.attempts")
        for bad_bf in ("timeout", "", 123, None, []):
            with self.subTest(bad_batch_fail=bad_bf):
                code, printed = run_check(snap_still_has, make_result([clean_a, {**rec_full, "batch_fail": bad_bf}], reruns=1))
                self.assertEqual(code, 1)
                self.assertRegex(printed, r"^::warning title=No test snapshot is kept until ci_core_reach\.py knows what pionc says::.*tests\[\]\.batch_fail=")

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


PR, REF = 41, f"refs/heads/gh-readonly-queue/main/pr-41-{OLD}"
HERE = {"source": {"pion/client-core": "1" * 40, "pion/app/scripts": "2" * 40, ".github/workflows/pion-ui.yml": "3" * 40},
        "tool": {"pionc": "4" * 64}, "machine": {"image version": "1.2"}, "environment": {"LANG": "5" * 64}}


class PullRequestReachTest(unittest.TestCase):
    """What the queue's run of a pull request takes of that pull request's own."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.dir = Path(directory.name)
        self.dest = self.dir / "pr-reach"
        self.head = SHA
        self.run = self.a_run(7)
        self.runs = [self.run]
        self.zip = self.record()
        self.artifacts = [self.an_artifact(7)]
        self.pr = {"headRefOid": SHA, "headRefName": "fix/a", "baseRefName": "main", "isCrossRepository": False,
                   "timelineItems": {"filteredCount": 0}}
        self.opened = {"fix/a": 1}

    def a_run(self, run, number=PR, sha=SHA, **change):
        return {"id": run, "run_attempt": 1, "event": "pull_request", "status": "completed", "conclusion": "success",
                "head_sha": sha, "head_branch": "fix/a", "path": ".github/workflows/pion-ui.yml",
                "head_repository": {"full_name": REPO}, "pull_requests": [self.a_pr(number, sha)], **change}

    @staticmethod
    def a_pr(number=PR, sha=SHA, head_repo=1, base="main"):
        return {"number": number, "head": {"sha": sha, "repo": {"id": head_repo}}, "base": {"ref": base, "repo": {"id": 1}}}

    @staticmethod
    def an_artifact(run, sha=SHA, **change):
        return {"name": "client-core-pr-reach", "expired": False, "workflow_run": {"id": run, "head_sha": sha},
                "archive_download_url": "https://example.com/zip", "size_in_bytes": 900, **change}

    @staticmethod
    def record(reach=GOOD, inputs=HERE, **more):
        out = io.BytesIO()
        with zipfile.ZipFile(out, "w") as z:
            for name, what in {"reach.json": reach, "inputs.json": inputs, **more}.items():
                z.writestr(name, what if isinstance(what, bytes) else json.dumps(what))
        return out.getvalue()

    def take(self, ref=REF, here=HERE):
        def get(api, path, token, deadline):
            if path == f"/repos/{REPO}/git/ref/pull/{PR}/head":
                return {"object": {"sha": self.head}}
            if path == f"/repos/{REPO}/actions/runs?head_sha={self.head}&event=pull_request&per_page=100":
                return {"workflow_runs": self.runs}
            run = re.fullmatch(rf"/repos/{REPO}/actions/runs/([0-9]+)/artifacts\?name=client-core-pr-reach&per_page=100", path)[1]
            digest = "sha256:" + hashlib.sha256(self.zip).hexdigest()
            return {"artifacts": [{"digest": digest, **a} for a in self.artifacts if a["workflow_run"]["id"] == int(run) or a.get("stray")]}

        def ask(url, query, variables, token, deadline):
            self.assertEqual((variables["owner"], variables["name"], variables["number"]), (*REPO.split("/"), PR))
            return {"repository": {"pullRequest": self.pr, "pullRequests": {"totalCount": self.opened[variables["branch"]]}}}

        self.downloads = 0

        def download(url, token, out, deadline):
            self.downloads += 1
            out.write_bytes(self.zip)

        return ci_core_reach.take_pr(self.dest, here, REPO, ref, "token", "https://api.example.com", get=get, download=download,
                                     ask=ask)

    def refused(self, why="", error=ci_core_reach.NotTaken, **how):
        with self.assertRaisesRegex(error, why):
            self.take(**how)
        self.assertEqual(os.listdir(self.dir), [])

    def test_takes_it_where_all_is_the_same(self):
        self.assertEqual(self.take(), 7)
        self.assertEqual(json.loads((self.dest / "reach.json").read_text()), GOOD)
        self.assertEqual((self.dest / "run").read_text(), "7\n")
        self.assertEqual(os.listdir(self.dir), ["pr-reach"])

    def test_refuses_it_where_any_input_differs(self):
        for kind, name in (("source", "pion/client-core"), ("source", "pion/app/scripts"), ("source", ".github/workflows/pion-ui.yml"),
                           ("tool", "pionc"), ("machine", "image version"), ("environment", "LANG")):
            with self.subTest(name):
                self.refused(f"other inputs: {kind} {name}$", here={**HERE, kind: {**HERE[kind], name: "other"}})
                self.refused(f"other inputs: {kind} {name}$", here={**HERE, kind: {k: v for k, v in HERE[kind].items() if k != name}})
        self.refused("other inputs: tool sqlite", here={**HERE, "tool": {**HERE["tool"], "sqlite": "6"}})
        for inputs in ({}, [], None):
            with self.subTest(inputs):
                self.zip = self.record(inputs=inputs)
                self.refused(error=Exception)

    def test_refuses_another_pull_requests(self):
        # (of the same commit too, and whichever is newer)
        other = self.a_run(8, number=42)
        self.artifacts = [self.an_artifact(8)]
        self.runs = [other]
        self.refused("no run of #41's head")
        self.runs = [self.run, other]
        self.refused("run 7 of #41 left 0 snapshots")
        self.runs = [{**self.run, "pull_requests": []}]
        self.refused("no run of #41's head")
        self.runs = [self.run]
        self.artifacts = [self.an_artifact(8, stray=True), self.an_artifact(7, sha=OLD, stray=True)]
        self.refused("left 0 snapshots")
        self.artifacts = [self.an_artifact(7)] * 2
        self.refused("left 2 snapshots")
        self.artifacts = [self.an_artifact(7, name="client-core-pr-reach-2")]
        self.refused("left 0 snapshots")

    def test_refuses_a_run_that_may_have_been_of_another_base_or_pull_request(self):
        # (what the run tested by, its workflow, is told by the run alone: this pull request's changes must be all of it)
        for change, why in (({"timelineItems": {"filteredCount": 1}}, "was of another base before"),
                            ({"baseRefName": "release/1"}, "is not of fix/a at .* into main"),
                            ({"headRefName": "fix/b"}, "is not of fix/a"), ({"headRefOid": OLD}, "is not of fix/a"),
                            ({"isCrossRepository": True}, "is not of fix/a")):
            with self.subTest(change):
                was, self.pr = self.pr, {**self.pr, **change}
                self.refused(why)
                self.pr = was
        for opened in (0, 2):
            with self.subTest(opened=opened):
                self.opened = {"fix/a": opened}
                self.refused(f"{opened} pull requests were opened from fix/a")
        self.opened = {"fix/a": 1}
        self.runs = [{**self.run, "pull_requests": [self.a_pr(), self.a_pr(number=42)]}]
        self.refused("is not a first, green run")
        self.runs = [self.run]
        for gone in ("pullRequest", "pullRequests"):
            with self.subTest(gone=gone), mock.patch.object(ci_core_reach, "_check_pr", side_effect=lambda said, *of, check=ci_core_reach._check_pr:
                                                            check({"repository": {**said["repository"], gone: None}}, *of)):
                self.refused(error=TypeError)

    def test_asks_github_by_graphql_and_takes_no_answer_with_an_error(self):
        for said, error in (({"data": {"a": 1}}, None), ({"data": {"a": 1}, "errors": [{"message": "no"}]}, ValueError), ({}, KeyError)):
            with self.subTest(said):
                opener = mock.MagicMock()
                opener.open.return_value.__enter__.return_value = io.BytesIO(json.dumps(said).encode())
                with mock.patch.object(ci_core_reach.mq, "_make_opener", return_value=opener), \
                        self.assertRaises(error) if error else contextlib.nullcontext():
                    self.assertEqual(ci_core_reach._gh_graphql("https://api.example.com/graphql", "q", {"n": 1}, "t", time.monotonic() + 9), {"a": 1})
                (request,), how = opener.open.call_args
                self.assertEqual((request.get_method(), json.loads(request.data)), ("POST", {"query": "q", "variables": {"n": 1}}))
                self.assertLessEqual(how["timeout"], 9)
        with self.assertRaises(TimeoutError):
            ci_core_reach._gh_graphql("https://api.example.com/graphql", "q", {}, "t", time.monotonic())

    def test_refuses_a_run_whose_parts_name_different_things(self):
        # (one branch may have two pull requests: this one's number beside another's head says nothing of this one's)
        for change in ({"pull_requests": [self.a_pr(sha=OLD), self.a_pr(number=42)]}, {"head_sha": OLD}):
            with self.subTest(change):
                self.runs = [{**self.run, **change}]
                self.refused("is not a first, green run")

    def test_refuses_what_an_earlier_head_left(self):
        self.head = OLD
        self.refused("is not a first, green run")
        self.runs = []
        self.refused(f"no run of #41's head {OLD}")

    def test_refuses_a_forks(self):
        for change in ({"head_repository": {"full_name": "fork/app"}}, {"head_repository": None}, {"head_branch": "fork-pr-41"},
                       {"head_branch": "Fork-PR-41"}, {"head_branch": None}, {"head_branch": ""},
                       {"pull_requests": [self.a_pr(head_repo=2)]}):
            with self.subTest(change):
                self.runs = [{**self.run, **change}]
                self.refused("is not a first, green run")

    def test_refuses_a_run_that_is_not_green_the_first_time(self):
        for change in ({"conclusion": "failure"}, {"conclusion": "cancelled"}, {"conclusion": "timed_out"}, {"conclusion": "skipped"},
                       {"conclusion": None}, {"status": "in_progress", "conclusion": None}, {"run_attempt": 2}, {"run_attempt": None},
                       {"run_attempt": True}, {"event": "merge_group"}, {"pull_requests": [self.a_pr(base="release/1")]},
                       {"pull_requests": [self.a_pr(sha=OLD)]}):
            with self.subTest(change):
                self.runs = [{**self.run, **change}]
                self.refused("is not a first, green run")
        self.runs = [{**self.run, "path": ".github/workflows/other.yml"}]
        self.refused("no run of")
        # An older green run of the head does not hide a newer one that is not.
        for order in (1, -1):
            self.runs = [self.run, self.a_run(9, conclusion="failure")][::order]
            self.refused("run 9 of #41 is not")

    def test_refuses_a_damaged_one(self):
        self.artifacts = [self.an_artifact(7, digest="sha256:" + "0" * 64)]
        self.refused("recorded digest", ValueError)
        self.artifacts = [self.an_artifact(7, expired=True)]
        self.refused("left 0 snapshots")
        self.artifacts = [self.an_artifact(7)]
        for raw in BAD:
            with self.subTest(raw):
                self.zip = self.record(reach=raw)
                self.refused(error=ValueError)
        for made in (b"", archive(), archive(json.dumps(GOOD)), self.record(more=b"1"), self.record()[:-30]):
            with self.subTest(len(made)):
                self.zip = made
                self.refused(error=Exception)
        with mock.patch.object(ci_core_reach, "MAX_BYTES", 10):
            self.zip = self.record()
            self.refused("too large", ValueError)

    def test_downloads_none_that_is_too_large(self):
        for size in (ci_core_reach.PR_ARCHIVE_BYTES + 1, 0, None, "9"):
            with self.subTest(size):
                self.artifacts = [self.an_artifact(7, size_in_bytes=size)]
                self.refused(f"left a snapshot of {size} bytes")
                self.assertEqual(self.downloads, 0)

    def test_decompresses_no_more_than_the_size_it_names(self):
        out, large = io.BytesIO(), 0x01234567
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("reach.json", b"0" * large)
            z.writestr("inputs.json", json.dumps(HERE))
        # (its size as each of the archive's two headers of it names it, made 10)
        size = struct.pack("<I", large)
        self.assertEqual(out.getvalue().count(size), 2)
        self.zip = out.getvalue().replace(size, struct.pack("<I", 10))
        tracemalloc.start()
        self.addCleanup(tracemalloc.stop)
        self.refused(error=Exception)
        self.assertLess(tracemalloc.get_traced_memory()[1], 4 << 20)
        # The queue's own snapshot is read the same way.
        one = io.BytesIO()
        with zipfile.ZipFile(one, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("reach.json", b"0" * large)
        path = self.dir / "queue.zip"
        path.write_bytes(one.getvalue().replace(size, struct.pack("<I", 10)))
        tracemalloc.reset_peak()
        with self.assertRaises(Exception):
            ci_core_reach._snapshot(path, "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest())
        self.assertLess(tracemalloc.get_traced_memory()[1], 4 << 20)

    def test_refuses_another_compression(self):
        for how, taken in ((zipfile.ZIP_STORED, True), (zipfile.ZIP_DEFLATED, True), (zipfile.ZIP_BZIP2, False), (zipfile.ZIP_LZMA, False)):
            with self.subTest(how):
                out = io.BytesIO()
                with zipfile.ZipFile(out, "w", how) as z:
                    z.writestr("reach.json", json.dumps(GOOD))
                    z.writestr("inputs.json", json.dumps(HERE))
                self.zip = out.getvalue()
                if taken:
                    self.assertEqual(self.take(), 7)
                    shutil.rmtree(self.dest)
                else:
                    self.refused("compressed in a way", ValueError)

    def test_refuses_a_ref_that_is_no_queue_branch_of_one(self):
        for ref in ("refs/heads/main", "refs/pull/41/merge", f"refs/heads/gh-readonly-queue/release/pr-41-{OLD}",
                    "refs/heads/gh-readonly-queue/main/pr-41", REF + "\n", f"refs/heads/x/gh-readonly-queue/main/pr-41-{OLD}"):
            with self.subTest(ref):
                self.refused("is not the queue's branch", ref=ref)

    def test_never_fails_the_job(self):
        here = self.dir / "here.json"
        here.write_text(json.dumps(HERE))
        env = {"GITHUB_REPOSITORY": REPO, "GITHUB_REF": REF, "GITHUB_TOKEN": "token"}

        def said(inputs, env, **how):
            out = io.StringIO()
            with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(ci_core_reach, "take_pr", **how), \
                    contextlib.redirect_stdout(out):
                self.assertEqual(ci_core_reach.main(["take-pr", str(self.dest), str(inputs)]), 0)
            self.assertEqual(out.getvalue().count("\n"), 1)
            return out.getvalue()

        self.assertIn("the pull request's own run 7, whose inputs are this run's", said(here, env, return_value=7))
        for how in (ci_core_reach.NotTaken("why"), TimeoutError("why"), KeyError("why")):
            self.assertRegex(said(here, env, side_effect=how), "is not used: .*why")
        self.assertIn("FileNotFoundError", said(self.dir / "missing", env, return_value=7))
        self.assertIn("KeyError", said(here, {}, return_value=7))


class InputsTest(unittest.TestCase):
    """What is told of a job: everything that can change a test's result, each by itself."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.dir = Path(directory.name)
        self.repo, self.home = self.dir / "repo", self.dir / "home"
        for path in ci_core_reach.SOURCES:
            # (each a directory of one file but those that are files)
            at = self.repo / path
            at = at if "." in at.name[1:] or "TOOLCHAIN" in at.name or at.name == ".node-version" else at / "f"
            self.write(at, "as it was")
        self.write(self.repo / "README.md", "read by no test")
        self.git("init", "-q", "-b", "main")
        self.commit()
        for tool in ("tc/bin/pionc", "tc/bin/qbe", "tc/lib/libpionrt.a", "tc/lib/libpionrt_simd.a", "tc/share/pion/runtime/pion_simd.c", "tc/share/pion/std/json/src/json.pion", "bin/cc", ".cache/pion-core-sqlite/libsqlite3.so.0", ".cache/pion-linux-linker/mold-v2/bin/mold"):
            self.write(self.home / tool, "as it was")
        self.env = {"PIONC": str(self.home / "tc/bin/pionc"), "CC": str(self.home / "bin/cc"), "ImageOS": "ubuntu24", "ImageVersion": "1.2",
                    "LANG": "C", "SECRET": "hunter2", "GITHUB_RUN_ID": "1", "RUNNER_NAME": "a", "JOB_END": "1", "PATH": os.environ["PATH"]}

    @staticmethod
    def write(path, text):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def git(self, *args):
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", *args],
                       cwd=self.repo, check=True, capture_output=True)

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "-q", "--allow-empty", "-m", "x")

    def told(self, **env):
        was = os.getcwd()
        os.chdir(self.repo)
        try:
            return ci_core_reach.inputs({k: v for k, v in {**self.env, **env}.items() if v is not None}, self.home)
        finally:
            os.chdir(was)

    def test_each_source_tool_and_setting_is_told_by_itself(self):
        was = self.told()
        self.assertEqual(ci_core_reach.differ(was, self.told()), [])
        for path in ci_core_reach.SOURCES:
            with self.subTest(path):
                at = self.repo / path
                at = at if at.is_file() else at / "f"
                self.write(at, "changed")
                self.commit()
                self.assertEqual(ci_core_reach.differ(was, self.told()), [f"source {path}"])
                self.write(at, "as it was")
                self.commit()
        self.write(self.repo / "README.md", "changed")
        self.commit()
        self.assertEqual(self.told(), was)
        for tool, name in (("tc/bin/pionc", "pionc bin"), ("tc/bin/qbe", "pionc bin"), ("tc/lib/libpionrt.a", "pionc lib"),
                           ("tc/lib/libpionrt_simd.a", "pionc lib"), ("tc/share/pion/runtime/pion_simd.c", "pionc share"),
                           ("tc/share/pion/std/json/src/json.pion", "pionc share"), ("bin/cc", "cc"), (".cache/pion-core-sqlite/libsqlite3.so.0", "sqlite libsqlite3.so.0"),
                           (".cache/pion-linux-linker/mold-v2/bin/mold", "linker mold-v2/bin/mold")):
            with self.subTest(tool):
                self.write(self.home / tool, "changed")
                self.assertEqual(ci_core_reach.differ(was, self.told()), [f"tool {name}"])
                if ".cache" in tool or "simd" in tool:
                    (self.home / tool).unlink()
                    self.assertEqual(ci_core_reach.differ(was, self.told()), [f"tool {name}"])
                self.write(self.home / tool, "as it was")
        for env, name in (({"LANG": "D"}, "environment LANG"), ({"LANG": None}, "environment LANG"), ({"NEW": ""}, "environment NEW")):
            self.assertEqual(ci_core_reach.differ(was, self.told(**env)), [name])
        self.assertIn("machine image version", ci_core_reach.differ(was, self.told(ImageVersion="1.3")))
        for name, change in (("release", "machine kernel"), ("machine", "machine architecture")):
            with mock.patch.object(ci_core_reach.platform, name, return_value="other"):
                self.assertEqual(ci_core_reach.differ(was, self.told()), [change])
        with mock.patch.object(ci_core_reach.os, "cpu_count", return_value=1024):
            self.assertEqual(ci_core_reach.differ(was, self.told()), ["machine cpus"])

    def test_what_names_the_one_run_is_left_out_and_no_value_is_told(self):
        self.assertEqual(self.told(), self.told(GITHUB_RUN_ID="2", RUNNER_NAME="b", JOB_END="2", GITHUB_TOKEN="t", INVOCATION_ID="1"))
        self.assertNotIn("hunter2", json.dumps(self.told()))

    def test_tells_nothing_where_one_cannot_be_told(self):
        # (beside the missing compiler stand its backend and its library, which are not to pass for it)
        with self.assertRaisesRegex(ValueError, "no compiler at"):
            self.told(PIONC=str(self.home / "tc/bin/missing"))
        for env in ({"PIONC": None}, {"CC": None}, {"ImageVersion": None}, {"ImageOS": ""}):
            with self.subTest(env), self.assertRaises(Exception):
                self.told(**env)
        for part in ("lib", "share"):
            os.rename(self.home / "tc" / part, self.home / part)
            with self.subTest(part), self.assertRaisesRegex(ValueError, "no file in"):
                self.told()
            os.rename(self.home / part, self.home / "tc" / part)
        (self.repo / "scripts/with-timeout.sh").unlink()
        self.commit()
        with self.assertRaises(Exception):
            self.told()
        out = self.dir / "inputs.json"
        out.write_text("an earlier step's")
        with mock.patch.object(ci_core_reach, "inputs", side_effect=KeyError("CC")), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(ci_core_reach.main(["inputs", str(out)]), 0)
        self.assertFalse(out.exists())


class UiCheckBundleTests(unittest.TestCase):
    def _snap(self, pkg: str, tests: list[str], *, verified: bool = True) -> bytes:
        return json.dumps({
            "format": "reach-snap-v1",
            "hash_mode": "noline-v1",
            "verified": verified,
            "packages": [{
                "package": pkg,
                "stable_id": f"packages/{pkg}",
                "env_fp": "e" * 64,
                "tests": [{"name": n, "fp": "a" * 64} for n in tests],
            }],
        }).encode("utf-8")

    def _app16_snap(self, *, verified: bool = True) -> bytes:
        return json.dumps({
            "format": "reach-snap-v1",
            "hash_mode": "noline-v1",
            "verified": verified,
            "packages": [
                {"package": "core", "stable_id": "packages/core", "env_fp": "1" * 64, "tests": [{"name": "c0", "fp": "b" * 64}]},
                {"package": "sfreplay", "stable_id": "packages/sfreplay", "env_fp": "2" * 64, "tests": [{"name": "r0", "fp": "c" * 64}]},
                {"package": "sf_smoke", "stable_id": "packages/sf_smoke", "env_fp": "3" * 64, "tests": [{"name": "m0", "fp": "d" * 64}]},
                {"package": "sfscreens", "stable_id": "packages/sfscreens", "env_fp": "4" * 64, "tests": [{"name": "sc0", "fp": "f" * 64}]},
            ],
        }).encode("utf-8")

    def _make_bundle(self, bundle_dir: Path, repo_root: Path, *, verified: bool = True) -> None:
        (bundle_dir / "sf").mkdir(parents=True, exist_ok=True)
        for rel in ci_core_reach.UI_CHECK_EXTERNAL:
            p = repo_root / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(f"ext:{rel}\n")
        (bundle_dir / "app16.json").write_bytes(self._app16_snap(verified=verified))
        (bundle_dir / "ui_other4.json").write_bytes(self._snap("sf_test", ["t0"], verified=verified))
        for sf_rel in ci_core_reach.UI_CHECK_SF_FILES:
            (bundle_dir / sf_rel).write_bytes(self._snap("sf", ["s0"], verified=verified))
        ci_core_reach.ui_check_write_meta(bundle_dir, repo_root)

    def _zip_dir(self, src: Path, dst_zip: Path, extra: tuple[str, bytes] | None = None) -> str:
        with zipfile.ZipFile(dst_zip, "w", zipfile.ZIP_DEFLATED) as z:
            for rel in ci_core_reach.UI_CHECK_BUNDLE_FILES:
                z.writestr(rel, (src / rel).read_bytes())
            if extra is not None:
                z.writestr(extra[0], extra[1])
        return "sha256:" + hashlib.sha256(dst_zip.read_bytes()).hexdigest()

    def test_bundle_roundtrip_and_trace_invalidation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            src = Path(tmp) / "src"
            dst = Path(tmp) / "dst"
            self._make_bundle(src, root)
            notes = ci_core_reach.ui_check_prepare_baseline(src, dst, root)
            self.assertEqual(notes, [])
            app_pkgs = [p["package"] for p in json.loads((dst / "app16.json").read_bytes())["packages"]]
            self.assertEqual(app_pkgs, ["core", "sfreplay", "sf_smoke", "sfscreens"])

            # Mutating either external trace file must strip both sfreplay and its dependent sf_smoke.
            (root / ci_core_reach.UI_CHECK_TRACES[0]).write_text("changed trace\n")
            notes2 = ci_core_reach.ui_check_prepare_baseline(src, dst, root)
            self.assertTrue(any("sfreplay" in n and "sf_smoke" in n for n in notes2))
            app_pkgs2 = [p["package"] for p in json.loads((dst / "app16.json").read_bytes())["packages"]]
            self.assertEqual(app_pkgs2, ["core", "sfscreens"])

            # Mutating text-mac.textrec must strip sfscreens while keeping unrelated packages.
            (root / ci_core_reach.UI_CHECK_TRACES[0]).write_text(f"ext:{ci_core_reach.UI_CHECK_TRACES[0]}\n")
            (root / ci_core_reach.UI_CHECK_TEXTREC).write_text("changed textrec\n")
            notes3 = ci_core_reach.ui_check_prepare_baseline(src, dst, root)
            self.assertTrue(any("sfscreens" in n for n in notes3))
            app_pkgs3 = [p["package"] for p in json.loads((dst / "app16.json").read_bytes())["packages"]]
            self.assertEqual(app_pkgs3, ["core", "sfreplay", "sf_smoke"])

            # Missing all external digests in meta.json strips sfreplay, sf_smoke, and sfscreens.
            (root / ci_core_reach.UI_CHECK_TEXTREC).write_text(f"ext:{ci_core_reach.UI_CHECK_TEXTREC}\n")
            (src / "meta.json").write_text(json.dumps({"format": "reach-bundle-v1", "external": {}}))
            notes4 = ci_core_reach.ui_check_prepare_baseline(src, dst, root)
            self.assertTrue(any("sfreplay" in n and "sf_smoke" in n for n in notes4))
            self.assertTrue(any("sfscreens" in n for n in notes4))
            app_pkgs4 = [p["package"] for p in json.loads((dst / "app16.json").read_bytes())["packages"]]
            self.assertEqual(app_pkgs4, ["core"])

    def test_bundle_rejects_unverified_missing_and_traversal(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            src = Path(tmp) / "src"
            self._make_bundle(src, root, verified=False)
            with self.assertRaisesRegex(ValueError, "not verified"):
                ci_core_reach.ui_check_bundle_check(src)

            src_ok = Path(tmp) / "src_ok"
            self._make_bundle(src_ok, root, verified=True)
            bad_zip = Path(tmp) / "bad.zip"
            digest = self._zip_dir(src_ok, bad_zip, extra=("../escape.json", b"{}"))
            out = Path(tmp) / "out"
            out.mkdir()
            with self.assertRaisesRegex(ValueError, "unexpected bundle entry"):
                ci_core_reach._unpack_bundle(bad_zip, digest, out)

            good_zip = Path(tmp) / "good.zip"
            good_digest = self._zip_dir(src_ok, good_zip)
            out_ok = Path(tmp) / "out_ok"
            out_ok.mkdir()
            ci_core_reach._unpack_bundle(good_zip, good_digest, out_ok)
            ci_core_reach.ui_check_bundle_check(out_ok)

    def test_pick_works_on_bundle_directories(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            q = Path(tmp) / "queue"
            m = Path(tmp) / "main" / "bundle"
            q.mkdir(parents=True)
            m.mkdir(parents=True)
            q.with_suffix(".commits").write_text("c3\nc2\nc1\n")
            m.with_name("commit").write_text("c2\n")
            self.assertEqual(ci_core_reach.pick(q, m), m)
            m.with_name("commit").write_text("c0\n")
            self.assertEqual(ci_core_reach.pick(q, m), q)


class EvictReachlessManifestsTests(unittest.TestCase):
    def _write_manifest(self, obj_dir: Path, unit_key: str, ckeys: list[str]) -> Path:
        obj_dir.mkdir(parents=True, exist_ok=True)
        body = "".join(f"{ck}\t128\t{'a' * 64}\n" for ck in ckeys)
        hdr = f"objs-v2\t{unit_key}\t{'b' * 64}\n"
        mf = obj_dir / f"{unit_key}.objs"
        mf.write_text(hdr + body, encoding="utf-8")
        return mf

    def test_evicts_only_reachless_multi_chunk_manifests(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cas = Path(tmp) / "cas"
            obj_dir = cas / "obj"
            sig_dir = cas / "sig"
            ssa_dir = cas / "ssa"
            sig_dir.mkdir(parents=True)
            ssa_dir.mkdir(parents=True)

            # Complete multi-chunk manifest (all .reach non-empty) -> kept.
            m_ok = self._write_manifest(obj_dir, "p_ok", ["c_ok1", "c_ok2"])
            (ssa_dir / "c_ok1.reach").write_text("reach-v1\n")
            (ssa_dir / "c_ok2.reach").write_text("reach-v1\n")

            # Missing one .reach -> evicted.
            m_miss = self._write_manifest(obj_dir, "p_miss", ["c_m1", "c_m2"])
            (ssa_dir / "c_m1.reach").write_text("reach-v1\n")

            # Empty (0-byte) .reach -> evicted.
            m_empty = self._write_manifest(obj_dir, "p_empty", ["c_e1", "c_e2"])
            (ssa_dir / "c_e1.reach").write_text("reach-v1\n")
            (ssa_dir / "c_e2.reach").write_bytes(b"")

            # Single-chunk manifest missing .reach -> kept.
            m_single = self._write_manifest(obj_dir, "p_single", ["c_s1"])

            # Multi-chunk manifest with same-key fallback single .o -> kept.
            m_fb = self._write_manifest(obj_dir, "p_fb", ["c_f1", "c_f2"])
            (obj_dir / "p_fb.o").write_bytes(b"x" * 128)

            # Malformed / wrong unit_key header -> ignored.
            m_bad = obj_dir / "p_bad.objs"
            m_bad.write_text(f"objs-v2\tother_key\t{'b' * 64}\nc1\t128\t{'a' * 64}\nc2\t128\t{'a' * 64}\n")

            # Bare 64-bit hex multi-chunk test-object manifest (no p prefix, no .pionsig, no ssa/*.reach) -> kept.
            m_test = self._write_manifest(obj_dir, "92952176387dac5b", ["c_t1", "c_t2"])

            # Non-p-prefixed library manifest with sig/<key>.pionsig and missing ssa/*.reach -> evicted.
            m_sig_miss = self._write_manifest(obj_dir, "deadbeef01234567", ["c_sm1", "c_sm2"])
            (sig_dir / "deadbeef01234567.pionsig").write_bytes(b"sig")

            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = ci_core_reach.main(["heal-manifests", str(cas)])
            self.assertEqual(rc, 0)
            self.assertIn("[cas-heal] evicted 3 reach-less multi-chunk manifests", buf.getvalue())
            self.assertTrue(m_ok.exists())
            self.assertFalse(m_miss.exists())
            self.assertFalse(m_empty.exists())
            self.assertTrue(m_single.exists())
            self.assertTrue(m_fb.exists())
            self.assertTrue(m_bad.exists())
            self.assertTrue(m_test.exists())
            self.assertFalse(m_sig_miss.exists())

    def test_missing_cas_dir_is_noop(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(ci_core_reach.evict_reachless_manifests(Path(tmp) / "absent"), 0)



class AppReachBundleTests(unittest.TestCase):
    def _snap(self, pkg: str, tests: list[str], *, verified: bool = True) -> bytes:
        return json.dumps({
            "format": "reach-snap-v1",
            "hash_mode": "noline-v1",
            "verified": verified,
            "packages": [{
                "package": pkg,
                "stable_id": f"packages/{pkg}",
                "env_fp": "e" * 64,
                "tests": [{"name": n, "fp": "a" * 64} for n in tests],
            }],
        }).encode("utf-8")

    def _populate_external(self, root: Path, *, traces: tuple[str, ...] = ("a.trace", "b.trace"), tapes: tuple[str, ...] = ("t1.trace",)) -> None:
        for rel in (ci_core_reach.UI_CHECK_TEXTREC, *ci_core_reach.APP_ASSETS_NATIVE):
            p = root / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(f"ext:{rel}\n")
        for name in traces:
            p = root / "pion/app/e2e/traces" / name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(f"trace:{name}\n")
        for name in tapes:
            p = root / "pion/app/e2e/tapes" / name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(f"tape:{name}\n")

    def _make_bundle(self, spec: ci_core_reach.BundleSpec, bundle_dir: Path, root: Path, *, verified: bool = True) -> None:
        for rel in spec.files:
            if rel == "meta.json":
                continue
            target = bundle_dir / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            pkg = "sfapp_realsize" if "realsize/" in rel else ("sfreplay_flows" if "replay_flows/" in rel else "sfapp")
            target.write_bytes(self._snap(pkg, ["t0"], verified=verified))
        ci_core_reach.bundle_write_meta(spec, bundle_dir, root)

    def _zip_bundle(self, spec: ci_core_reach.BundleSpec, src: Path, dst_zip: Path) -> str:
        with zipfile.ZipFile(dst_zip, "w", zipfile.ZIP_DEFLATED) as z:
            for rel in spec.files:
                z.writestr(rel, (src / rel).read_bytes())
        return "sha256:" + hashlib.sha256(dst_zip.read_bytes()).hexdigest()

    def test_trusted_app_run_matrix(self) -> None:
        base = {
            "id": 99,
            "run_attempt": 1,
            "event": "merge_group",
            "head_branch": "gh-readonly-queue/main/pr-1-abc",
            "status": "completed",
            "conclusion": "success",
            "head_sha": SHA,
            "path": ".github/workflows/pion-ui.yml",
            "head_repository": {"full_name": REPO},
        }
        # merge_group and push:main accepted (including in_progress / queued).
        for run in (
            base,
            {**base, "status": "in_progress", "conclusion": None},
            {**base, "status": "queued", "conclusion": None},
            {**base, "event": "push", "head_branch": "main"},
            {**base, "event": "push", "head_branch": "main", "status": "in_progress", "conclusion": None},
            {**base, "event": "push", "head_branch": "main", "status": "queued", "conclusion": None},
        ):
            with self.subTest(accept=(run["event"], run["head_branch"], run["status"])):
                self.assertTrue(ci_core_reach._is_trusted_app_run(run, REPO, SHA, ci_core_reach.mq.WORKFLOW_PATH))

        # ui-check stays strict merge_group-only.
        self.assertFalse(ci_core_reach._is_queue_run({**base, "event": "push", "head_branch": "main"}, REPO, SHA, ci_core_reach.mq.WORKFLOW_PATH))

        # pull_request, non-main push, workflow_dispatch, schedule, retry, fork, wrong sha, wrong workflow, failure rejected.
        for change in (
            {"event": "pull_request", "head_branch": "feat/x"},
            {"event": "push", "head_branch": "feat/x"},
            {"event": "push", "head_branch": "main-backup"},
            {"event": "push", "head_branch": None},
            {"event": "push", "head_branch": 123},
            {"event": "workflow_dispatch", "head_branch": "main"},
            {"event": "schedule", "head_branch": "main"},
            {"run_attempt": 2},
            {"run_attempt": True},
            {"head_repository": {"full_name": "fork/app"}},
            {"head_repository": None},
            {"head_sha": OLD},
            {"path": ".github/workflows/other.yml"},
            {"status": "completed", "conclusion": "failure"},
            {"status": "completed", "conclusion": "cancelled"},
        ):
            with self.subTest(reject=change):
                self.assertFalse(ci_core_reach._is_trusted_app_run({**base, **change}, REPO, SHA, ci_core_reach.mq.WORKFLOW_PATH))

    def test_take_bundle_accepts_push_main_for_app_but_not_ui_check(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            src = Path(tmp) / "src"
            dest = Path(tmp) / "dest"
            self._populate_external(root)
            self._make_bundle(ci_core_reach.APP_SMOKE_SPEC, src, root)
            zpath = Path(tmp) / "smoke.zip"
            digest = self._zip_bundle(ci_core_reach.APP_SMOKE_SPEC, src, zpath)
            raw_zip = zpath.read_bytes()
            name = f"app-smoke-reach-linux-x64-{PIN}"
            runs = {
                10: {
                    "id": 10, "run_attempt": 1, "event": "push", "head_branch": "main",
                    "status": "completed", "conclusion": "success", "head_sha": SHA,
                    "path": ".github/workflows/pion-ui.yml", "head_repository": {"full_name": REPO},
                },
            }
            artifacts = [{"name": name, "expired": False, "digest": digest,
                          "workflow_run": {"id": 10, "head_sha": SHA},
                          "archive_download_url": "https://example.com/smoke.zip"}]

            def get(api, path, token, deadline):
                if "/actions/artifacts?" in path:
                    return {"artifacts": artifacts}
                if "/commits?" in path:
                    return [{"sha": SHA, "parents": []}]
                return runs[int(path.rsplit("/", 1)[-1])]

            took = ci_core_reach.take_bundle(
                dest, REPO, SHA, name, "tok", "https://api.example.com",
                get=get, download=lambda url, tok, out, dl: out.write_bytes(raw_zip),
            )
            self.assertEqual(took, (10, SHA))
            ci_core_reach.bundle_check(ci_core_reach.APP_SMOKE_SPEC, dest)

            # Same push:main run must be rejected for ui-check.
            ui_name = f"ui-check-reach-linux-x64-{PIN}"
            artifacts[0]["name"] = ui_name
            ui_dest = Path(tmp) / "ui-dest"
            self.assertIsNone(ci_core_reach.take_bundle(
                ui_dest, REPO, SHA, ui_name, "tok", "https://api.example.com",
                get=get, download=lambda url, tok, out, dl: out.write_bytes(raw_zip),
            ))
            self.assertFalse(ui_dest.exists())

    def test_app_smoke_prepare_drops_snapshot_on_external_change(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            src = Path(tmp) / "src"
            dst = Path(tmp) / "dst"
            self._populate_external(root)
            self._make_bundle(ci_core_reach.APP_SMOKE_SPEC, src, root)

            self.assertEqual(ci_core_reach.bundle_prepare_baseline(ci_core_reach.APP_SMOKE_SPEC, src, dst, root), [])
            self.assertTrue((dst / "sfapp/default.json").is_file())

            # Mutating text-mac.textrec drops sfapp/default.json.
            textrec = root / ci_core_reach.UI_CHECK_TEXTREC
            textrec.write_text("changed textrec\n")
            notes = ci_core_reach.bundle_prepare_baseline(ci_core_reach.APP_SMOKE_SPEC, src, dst, root)
            self.assertTrue(any("textrec" in n for n in notes))
            self.assertFalse((dst / "sfapp/default.json").exists())

            # Restoring textrec and mutating sfapp_assets_native drops sfapp/default.json.
            textrec.write_text(f"ext:{ci_core_reach.UI_CHECK_TEXTREC}\n")
            asset = root / ci_core_reach.APP_ASSETS_NATIVE[0]
            asset.write_text("changed font\n")
            notes2 = ci_core_reach.bundle_prepare_baseline(ci_core_reach.APP_SMOKE_SPEC, src, dst, root)
            self.assertTrue(any("sfapp_assets_native" in n for n in notes2))
            self.assertFalse((dst / "sfapp/default.json").exists())

            # Missing asset also drops sfapp/default.json.
            asset.unlink()
            notes3 = ci_core_reach.bundle_prepare_baseline(ci_core_reach.APP_SMOKE_SPEC, src, dst, root)
            self.assertTrue(any("sfapp_assets_native" in n for n in notes3))
            self.assertFalse((dst / "sfapp/default.json").exists())

    def test_app_realsize_prepare_isolates_trace_and_asset_invalidations(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            src = Path(tmp) / "src"
            dst = Path(tmp) / "dst"
            self._populate_external(root)
            self._make_bundle(ci_core_reach.APP_REALSIZE_SPEC, src, root)

            self.assertEqual(ci_core_reach.bundle_prepare_baseline(ci_core_reach.APP_REALSIZE_SPEC, src, dst, root), [])
            for rel in ci_core_reach.APP_REALSIZE_SNAPSHOTS:
                self.assertTrue((dst / rel).is_file(), rel)

            # Mutating a trace drops only replay_flows/*; realsize/* remains intact.
            tr = root / "pion/app/e2e/traces/a.trace"
            tr.write_text("mutated trace\n")
            notes = ci_core_reach.bundle_prepare_baseline(ci_core_reach.APP_REALSIZE_SPEC, src, dst, root)
            self.assertTrue(any("trace/tape" in n for n in notes))
            for rel in ci_core_reach.APP_REALSIZE_MAIN_FILES:
                self.assertTrue((dst / rel).is_file(), rel)
            for rel in ci_core_reach.APP_REALSIZE_REPLAY_FILES:
                self.assertFalse((dst / rel).exists(), rel)

            # Adding a new tape file also drops replay_flows/* while keeping realsize/*.
            tr.write_text("trace:a.trace\n")
            extra_tape = root / "pion/app/e2e/tapes/new-tape.trace"
            extra_tape.write_text("new\n")
            notes_add = ci_core_reach.bundle_prepare_baseline(ci_core_reach.APP_REALSIZE_SPEC, src, dst, root)
            self.assertTrue(any("trace/tape" in n for n in notes_add))
            for rel in ci_core_reach.APP_REALSIZE_MAIN_FILES:
                self.assertTrue((dst / rel).is_file(), rel)
            for rel in ci_core_reach.APP_REALSIZE_REPLAY_FILES:
                self.assertFalse((dst / rel).exists(), rel)

            # Deleting an existing trace file also drops replay_flows/*.
            extra_tape.unlink()
            tr.unlink()
            notes_del = ci_core_reach.bundle_prepare_baseline(ci_core_reach.APP_REALSIZE_SPEC, src, dst, root)
            self.assertTrue(any("trace/tape" in n for n in notes_del))
            for rel in ci_core_reach.APP_REALSIZE_REPLAY_FILES:
                self.assertFalse((dst / rel).exists(), rel)

            # Mutating sfapp_assets_native drops both realsize/* and replay_flows/*.
            tr.write_text("trace:a.trace\n")
            (root / ci_core_reach.APP_ASSETS_NATIVE[1]).write_text("changed font\n")
            notes_asset = ci_core_reach.bundle_prepare_baseline(ci_core_reach.APP_REALSIZE_SPEC, src, dst, root)
            self.assertTrue(any("sfapp_assets_native" in n for n in notes_asset))
            for rel in ci_core_reach.APP_REALSIZE_SNAPSHOTS:
                self.assertFalse((dst / rel).exists(), rel)


    def test_stage1b_bundle_specs_and_shard_isolation(self) -> None:
        cases = (
            (ci_core_reach.APP_SFPAGES_SPEC, "app-sfpages-reach-linux-x64-", "sfpages"),
            (ci_core_reach.APP_SFPAGES_120_SPEC, "app-sfpages-120-reach-linux-x64-", "sfpages"),
            (ci_core_reach.APP_PAGES_TEST_SPEC, "app-pages-test-reach-linux-x64-", "pages_test"),
            (ci_core_reach.APP_PAGES_MOTION_SPEC, "app-pages-motion-reach-linux-x64-", "pages_motion"),
            (ci_core_reach.APP_UI_MOTION_1_2_SPEC, "app-ui-motion-1-2-reach-linux-x64-", "ui_motion_1_2"),
            (ci_core_reach.APP_UI_MOTION_2_2_SPEC, "app-ui-motion-2-2-reach-linux-x64-", "ui_motion_2_2"),
            (ci_core_reach.APP_REPLAY_FLOWS_SPEC, "app-replay-flows-reach-linux-x64-", "replay_flows"),
        )
        # Ensure all 6 specs resolve uniquely by artifact name and allow push:main.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            self._populate_external(root)
            kr = root / ci_core_reach.UI_MOTION_KNOWN_RED
            kr.parent.mkdir(parents=True, exist_ok=True)
            kr.write_text('{"tests": {}}\n')

            for spec, prefix, sub in cases:
                with self.subTest(spec=spec.kind):
                    self.assertTrue(spec.allow_main_push)
                    self.assertIs(ci_core_reach._spec_for_name(prefix + PIN), spec)
                    src = Path(tmp) / f"src-{spec.kind}"
                    dst = Path(tmp) / f"dst-{spec.kind}"
                    self._make_bundle(spec, src, root)
                    self.assertEqual(ci_core_reach.bundle_prepare_baseline(spec, src, dst, root), [])
                    for rel in spec.files:
                        self.assertTrue((dst / rel).is_file(), rel)
                        if rel != "meta.json":
                            self.assertTrue(rel.startswith(sub + "/"), rel)

                    # Corrupt meta.json fails open (bundle_check raises ValueError).
                    bad_src = Path(tmp) / f"bad-{spec.kind}"
                    shutil.copytree(src, bad_src)
                    (bad_src / "meta.json").write_text("not json")
                    with self.assertRaises(ValueError):
                        ci_core_reach.bundle_check(spec, bad_src)

                    # Mismatched shard archive fails _unpack_bundle (ui-motion 1/2 vs 2/2).
                    if spec is ci_core_reach.APP_UI_MOTION_1_2_SPEC:
                        zpath = Path(tmp) / "um12.zip"
                        digest = self._zip_bundle(spec, src, zpath)
                        with self.assertRaises(ValueError):
                            ci_core_reach._unpack_bundle(
                                zpath, digest, Path(tmp) / "wrong-shard",
                                spec=ci_core_reach.APP_UI_MOTION_2_2_SPEC,
                            )

                    # push:main accepted; schedule rejected.
                    zpath = Path(tmp) / f"{spec.kind}.zip"
                    digest = self._zip_bundle(spec, src, zpath)
                    raw_zip = zpath.read_bytes()
                    name = prefix + PIN
                    run_state = {"event": "push", "head_branch": "main"}

                    def get(api, path, token, deadline, _name=name, _digest=digest, _rs=run_state):
                        if "/actions/artifacts?" in path:
                            return {"artifacts": [{"name": _name, "expired": False, "digest": _digest,
                                                   "workflow_run": {"id": 21, "head_sha": SHA},
                                                   "archive_download_url": "https://example.com/b.zip"}]}
                        if "/commits?" in path:
                            return [{"sha": SHA, "parents": []}]
                        return {
                            "id": 21, "run_attempt": 1, "event": _rs["event"], "head_branch": _rs["head_branch"],
                            "status": "completed", "conclusion": "success", "head_sha": SHA,
                            "path": ".github/workflows/pion-ui.yml", "head_repository": {"full_name": REPO},
                        }

                    took = ci_core_reach.take_bundle(
                        Path(tmp) / f"take-main-{spec.kind}", REPO, SHA, name, "tok", "https://api.example.com",
                        get=get, download=lambda url, tok, out, dl, _rz=raw_zip: out.write_bytes(_rz),
                    )
                    self.assertEqual(took, (21, SHA))
                    run_state["event"] = "schedule"
                    self.assertIsNone(ci_core_reach.take_bundle(
                        Path(tmp) / f"take-sched-{spec.kind}", REPO, SHA, name, "tok", "https://api.example.com",
                        get=get, download=lambda url, tok, out, dl, _rz=raw_zip: out.write_bytes(_rz),
                    ))

    def test_stage1b_external_invalidation_drops_baselines(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            self._populate_external(root)
            kr = root / ci_core_reach.UI_MOTION_KNOWN_RED
            kr.parent.mkdir(parents=True, exist_ok=True)
            kr.write_text('{"tests": {}}\n')

            # Mutating ui-motion-known-red.json drops ui_motion_1_2 and ui_motion_2_2 snapshots.
            for spec in (ci_core_reach.APP_UI_MOTION_1_2_SPEC, ci_core_reach.APP_UI_MOTION_2_2_SPEC):
                src = Path(tmp) / f"src-kr-{spec.kind}"
                dst = Path(tmp) / f"dst-kr-{spec.kind}"
                self._make_bundle(spec, src, root)
                kr.write_text('{"tests": {"x": {"expected_lines": ["boom"]}}}\n')
                notes = ci_core_reach.bundle_prepare_baseline(spec, src, dst, root)
                self.assertTrue(any("ui-motion-known-red.json" in n for n in notes))
                for rel in spec.files:
                    if rel != "meta.json":
                        self.assertFalse((dst / rel).exists(), rel)
                kr.write_text('{"tests": {}}\n')

            # Mutating / adding / deleting e2e trace/tape drops all replay_flows snapshots.
            rf_spec = ci_core_reach.APP_REPLAY_FLOWS_SPEC
            rf_src = Path(tmp) / "src-rf"
            rf_dst = Path(tmp) / "dst-rf"
            self._make_bundle(rf_spec, rf_src, root)
            trace = root / "pion/app/e2e/traces/a.trace"
            trace.write_text("changed trace\n")
            notes = ci_core_reach.bundle_prepare_baseline(rf_spec, rf_src, rf_dst, root)
            self.assertTrue(any("trace/tape" in n for n in notes))
            for rel in ci_core_reach.APP_REPLAY_FLOWS_SNAPSHOTS:
                self.assertFalse((rf_dst / rel).exists(), rel)

            trace.write_text("trace:a.trace\n")
            extra_tape = root / "pion/app/e2e/tapes/extra.trace"
            extra_tape.write_text("new tape\n")
            notes2 = ci_core_reach.bundle_prepare_baseline(rf_spec, rf_src, rf_dst, root)
            self.assertTrue(any("trace/tape" in n for n in notes2))
            for rel in ci_core_reach.APP_REPLAY_FLOWS_SNAPSHOTS:
                self.assertFalse((rf_dst / rel).exists(), rel)
            extra_tape.unlink()

            # Mutating sfapp_assets_native drops baselines across all 6 Stage 1b specs.
            asset = root / ci_core_reach.APP_ASSETS_NATIVE[2]
            for spec in (
                ci_core_reach.APP_SFPAGES_SPEC,
                ci_core_reach.APP_PAGES_TEST_SPEC,
                ci_core_reach.APP_PAGES_MOTION_SPEC,
                ci_core_reach.APP_UI_MOTION_1_2_SPEC,
                ci_core_reach.APP_UI_MOTION_2_2_SPEC,
                ci_core_reach.APP_REPLAY_FLOWS_SPEC,
            ):
                asset.write_text("orig\n")
                src = Path(tmp) / f"src-as-{spec.kind}"
                dst = Path(tmp) / f"dst-as-{spec.kind}"
                self._make_bundle(spec, src, root)
                asset.write_text("mutated\n")
                notes_as = ci_core_reach.bundle_prepare_baseline(spec, src, dst, root)
                self.assertTrue(any("sfapp_assets_native" in n for n in notes_as), spec.kind)
                for rel in spec.files:
                    if rel != "meta.json":
                        self.assertFalse((dst / rel).exists(), f"{spec.kind}: {rel}")


if __name__ == "__main__":
    unittest.main()
