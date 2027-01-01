#!/usr/bin/env python3
"""The client core's test snapshot (`pionc test --write-reach`) from the merge queue to the runs after it.

`pionc test --affected-from` runs only the tests that differ from a snapshot's. Main's cached snapshot is minutes behind
what landed, so a run tested other changes again beside its own. `pion-client-core-test` keeps each queue run's snapshot
as an artifact, and a pull request, a queue run or main takes the one of the nearest commit behind it. Main, where no
input changed since that commit, builds every test without running one (the queue cannot save main's caches) and saves
the snapshot as its own. The Mac and Linux jobs of the station's `host_sessions` (`pipeline.yml`) each keep and take their
own the same way, under a name that says all a snapshot does not: the platform, the compiler, the system and what the tests
read. So does `station-host-macos`, the Mac's job of the station's other packages.

A pull request's own green run of `pion-client-core-test` leaves its snapshot too, for one reader: the queue's run of that
same pull request, and only where all that can change a test's result is as it was (`inputs`). That run then tests what
the snapshot does not hold, which is nothing, and `--affected-from` neither compiles nor links a package with no test to
run: the same sources compiled in the run that left it. In doubt it tests as without it.

  ci_core_reach.py check [--filtered | --deps-untested] FILE [OUT]   exit 1 unless FILE is a verified snapshot and OUT, what the `pionc test`
                                that wrote it said, tells of no unrecovered failure and (for JSON output with
                                `isolated_reruns > 0`, where `pionc` reports `reach_snapshot.written == true`) FILE
                                keeps each recovered test's package while omitting the recovered test itself. With
                                `--filtered`, OUT is of a run beside it that a `--filter` narrowed (it writes no
                                snapshot and refuses any isolated rerun). Plain-text output also refuses any isolated
                                rerun. With `--deps-untested`, OUT may count packages the tested ones depend on and it
                                did not test (`deps_skipped`): of those the snapshot says nothing
  ci_core_reach.py take FILE [NAME]   put the queue's snapshot of the nearest commit at FILE, and the commits from this one to
                                that at FILE's name with `.commits` for its suffix; without one, or on any error, make no
                                FILE (the tests then take main's cached one). NAME is a station job's snapshot's
                                (`host-sessions-reach-`, `darwin-arm64-` or `linux-x64-`, and 64 hex, or
                                `station-host-macos-reach-darwin-arm64-` and 64 hex); without it, the client core's, of
                                this job's machine (CORE_ARCH: `arm64` or `x64`). Always exits 0.
  ci_core_reach.py inputs OUT   write to OUT all that can change what the client core's tests say here: the sources, the
                                compiler, the linker, SQLite, the scripts, the workflow, the environment and the machine's
                                image. Without all of it, no OUT. Always exits 0.
  ci_core_reach.py take-pr DIR INPUTS   in the merge queue: put at DIR what the green run of this pull request's head left
                                (`reach.json`, and `run`, its number), where its inputs are INPUTS; else say why not and
                                make no DIR. Always exits 0.
  ci_core_reach.py pick QUEUE MAIN   say which snapshot to test against: QUEUE (as `take` left it), or MAIN (its commit
                                in `commit` beside it) where that is of a nearer commit; nothing where neither is there
"""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
import shutil
import json
import os
import platform
import re
import shlex
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))

import ci_mq_artifact as mq  # noqa: E402

# (then the platform, as in the station's jobs' names below: a snapshot does not say which made it, and one of Linux never
# stands for a Mac's, nor one of x86_64 for arm64's. Then the pinned compiler)
NAME = "client-core-reach-"
UI_CHECK_NAME = re.compile(r"ui-check-reach-linux-x64-[0-9a-f]{40}")
UI_CHECK_TRACES = (
    "pion/app/e2e/traces/agent-reply.trace",
    "pion/app/e2e/traces/wide-send.trace",
)
UI_CHECK_TEXTREC = "pion/app/screens/text-mac.textrec"
UI_CHECK_EXTERNAL = (*UI_CHECK_TRACES, UI_CHECK_TEXTREC)
UI_CHECK_SF_FILES = (
    "sf/default.json",
    "sf/INVAR_TEST_FPS-60__INVAR_TEST_MOTION-judge.json",
    "sf/INVAR_TEST_FPS-120__INVAR_TEST_MOTION-judge.json",
)
UI_CHECK_BUNDLE_FILES = ("meta.json", "app16.json", "ui_other4.json", *UI_CHECK_SF_FILES)
APP_ASSETS_NATIVE = (
    "pion/app/packages/sfapp_assets_native/src/inter.gz",
    "pion/app/packages/sfapp_assets_native/src/share_400.gz",
    "pion/app/packages/sfapp_assets_native/src/share_600.gz",
)
APP_REPLAY_TRACES = (
    "pion/app/e2e/traces/*.trace",
    "pion/app/e2e/tapes/*.trace",
)
APP_SMOKE_NAME = re.compile(r"app-smoke-reach-linux-x64-[0-9a-f]{40}")
APP_SMOKE_FILES = ("meta.json", "sfapp/default.json")
APP_REALSIZE_NAME = re.compile(r"app-realsize-reach-linux-x64-[0-9a-f]{40}")
APP_REALSIZE_MAIN_FILES = (
    "realsize/default.json",
    "realsize/INVAR_TEST_FPS-60__INVAR_TEST_MOTION-judge.json",
    "realsize/INVAR_TEST_FPS-120__INVAR_TEST_MOTION-judge.json",
)
APP_REALSIZE_REPLAY_FILES = (
    "replay_flows/INVAR_TEST_FPS-60__INVAR_TEST_MOTION-judge.json",
    "replay_flows/INVAR_TEST_FPS-120__INVAR_TEST_MOTION-judge.json",
)
APP_REALSIZE_SNAPSHOTS = (*APP_REALSIZE_MAIN_FILES, *APP_REALSIZE_REPLAY_FILES)
APP_REALSIZE_FILES = ("meta.json", *APP_REALSIZE_SNAPSHOTS)
UI_MOTION_KNOWN_RED = "pion/app/scripts/ui-motion-known-red.json"
APP_SFPAGES_NAME = re.compile(r"app-sfpages-reach-linux-x64-[0-9a-f]{40}")
APP_SFPAGES_SNAPSHOTS = (
    "sfpages/default.json",
    "sfpages/INVAR_TEST_FPS-60__INVAR_TEST_MOTION-judge.json",
)
APP_SFPAGES_FILES = ("meta.json", *APP_SFPAGES_SNAPSHOTS)
APP_SFPAGES_120_NAME = re.compile(r"app-sfpages-120-reach-linux-x64-[0-9a-f]{40}")
APP_SFPAGES_120_SNAPSHOTS = (
    "sfpages/INVAR_TEST_FPS-120__INVAR_TEST_MOTION-judge.json",
)
APP_SFPAGES_120_FILES = ("meta.json", *APP_SFPAGES_120_SNAPSHOTS)
APP_PAGES_TEST_NAME = re.compile(r"app-pages-test-reach-linux-x64-[0-9a-f]{40}")
APP_PAGES_TEST_SNAPSHOTS = ("pages_test/default.json",)
APP_PAGES_TEST_FILES = ("meta.json", *APP_PAGES_TEST_SNAPSHOTS)
APP_PAGES_MOTION_NAME = re.compile(r"app-pages-motion-reach-linux-x64-[0-9a-f]{40}")
APP_PAGES_MOTION_SNAPSHOTS = (
    "pages_motion/INVAR_TEST_FPS-60__INVAR_TEST_MOTION-judge.json",
    "pages_motion/INVAR_TEST_FPS-120__INVAR_TEST_MOTION-judge.json",
)
APP_PAGES_MOTION_FILES = ("meta.json", *APP_PAGES_MOTION_SNAPSHOTS)
APP_UI_MOTION_1_2_NAME = re.compile(r"app-ui-motion-1-2-reach-linux-x64-[0-9a-f]{40}")
APP_UI_MOTION_1_2_SNAPSHOTS = (
    "ui_motion_1_2/INVAR_TEST_FPS-60__INVAR_TEST_MOTION-judge.json",
    "ui_motion_1_2/INVAR_TEST_FPS-120__INVAR_TEST_MOTION-judge.json",
)
APP_UI_MOTION_1_2_FILES = ("meta.json", *APP_UI_MOTION_1_2_SNAPSHOTS)
APP_UI_MOTION_2_2_NAME = re.compile(r"app-ui-motion-2-2-reach-linux-x64-[0-9a-f]{40}")
APP_UI_MOTION_2_2_SNAPSHOTS = (
    "ui_motion_2_2/INVAR_TEST_FPS-60__INVAR_TEST_MOTION-judge.json",
    "ui_motion_2_2/INVAR_TEST_FPS-120__INVAR_TEST_MOTION-judge.json",
)
APP_UI_MOTION_2_2_FILES = ("meta.json", *APP_UI_MOTION_2_2_SNAPSHOTS)
APP_REPLAY_FLOWS_NAME = re.compile(r"app-replay-flows-reach-linux-x64-[0-9a-f]{40}")
APP_REPLAY_FLOWS_SNAPSHOTS = (
    "replay_flows/default.json",
    "replay_flows/INVAR_TEST_FPS-60__INVAR_TEST_MOTION-judge.json",
    "replay_flows/INVAR_TEST_FPS-120__INVAR_TEST_MOTION-judge.json",
)
APP_REPLAY_FLOWS_FILES = ("meta.json", *APP_REPLAY_FLOWS_SNAPSHOTS)


@dataclass(frozen=True)
class ExternalRule:
    """External non-.pion files whose SHA-256 digests gate one or more bundle outputs.

    Entries in `paths` are either exact repo-relative file paths or single-directory globs
    ending with `/*.<ext>` (for example `pion/app/e2e/traces/*.trace`). When a rule fails:
    - if `snapshot_rel` and `strip_packages` are set, remove those packages from that snapshot;
    - if `drop_files` is set, omit those snapshot files from the prepared baseline directory.
    """
    paths: tuple[str, ...]
    note: str
    snapshot_rel: str | None = None
    strip_packages: tuple[str, ...] = ()
    drop_files: tuple[str, ...] = ()


@dataclass(frozen=True)
class BundleSpec:
    kind: str
    label: str
    name_re: re.Pattern[str]
    files: tuple[str, ...]
    rules: tuple[ExternalRule, ...]
    allow_main_push: bool = False
    workflow: str = mq.WORKFLOW_PATH

    @property
    def external_patterns(self) -> tuple[str, ...]:
        seen: dict[str, None] = {}
        for rule in self.rules:
            for pat in rule.paths:
                seen[pat] = None
        return tuple(seen)


UI_CHECK_SPEC = BundleSpec(
    kind="ui-check",
    label="ui-check",
    name_re=UI_CHECK_NAME,
    files=UI_CHECK_BUNDLE_FILES,
    rules=(
        ExternalRule(
            paths=UI_CHECK_TRACES,
            note="external trace digest changed or missing: stripped sfreplay, sf_smoke from app16.json baseline",
            snapshot_rel="app16.json",
            strip_packages=("sfreplay", "sf_smoke"),
        ),
        ExternalRule(
            paths=(UI_CHECK_TEXTREC,),
            note="external textrec digest changed or missing: stripped sfscreens from app16.json baseline",
            snapshot_rel="app16.json",
            strip_packages=("sfscreens",),
        ),
    ),
    allow_main_push=False,
)
APP_SMOKE_SPEC = BundleSpec(
    kind="app-smoke",
    label="app-smoke",
    name_re=APP_SMOKE_NAME,
    files=APP_SMOKE_FILES,
    rules=(
        ExternalRule(
            paths=(UI_CHECK_TEXTREC,),
            note="external textrec digest changed or missing: dropped sfapp/default.json baseline",
            drop_files=("sfapp/default.json",),
        ),
        ExternalRule(
            paths=APP_ASSETS_NATIVE,
            note="external sfapp_assets_native digest changed or missing: dropped sfapp/default.json baseline",
            drop_files=("sfapp/default.json",),
        ),
    ),
    allow_main_push=True,
)
APP_REALSIZE_SPEC = BundleSpec(
    kind="app-realsize",
    label="app-realsize",
    name_re=APP_REALSIZE_NAME,
    files=APP_REALSIZE_FILES,
    rules=(
        ExternalRule(
            paths=APP_ASSETS_NATIVE,
            note="external sfapp_assets_native digest changed or missing: dropped realsize and replay_flows baselines",
            drop_files=APP_REALSIZE_SNAPSHOTS,
        ),
        ExternalRule(
            paths=APP_REPLAY_TRACES,
            note="external e2e trace/tape digest changed, added, or missing: dropped replay_flows baselines",
            drop_files=APP_REALSIZE_REPLAY_FILES,
        ),
    ),
    allow_main_push=True,
)
APP_SFPAGES_SPEC = BundleSpec(
    kind="app-sfpages",
    label="app-sfpages",
    name_re=APP_SFPAGES_NAME,
    files=APP_SFPAGES_FILES,
    rules=(
        ExternalRule(
            paths=APP_ASSETS_NATIVE,
            note="external sfapp_assets_native digest changed or missing: dropped sfpages baselines",
            drop_files=APP_SFPAGES_SNAPSHOTS,
        ),
    ),
    allow_main_push=True,
)
APP_SFPAGES_120_SPEC = BundleSpec(
    kind="app-sfpages-120",
    label="app-sfpages-120",
    name_re=APP_SFPAGES_120_NAME,
    files=APP_SFPAGES_120_FILES,
    rules=(
        ExternalRule(
            paths=APP_ASSETS_NATIVE,
            note="external sfapp_assets_native digest changed or missing: dropped sfpages 120fps baseline",
            drop_files=APP_SFPAGES_120_SNAPSHOTS,
        ),
    ),
    allow_main_push=True,
)
APP_PAGES_TEST_SPEC = BundleSpec(
    kind="app-pages-test",
    label="app-pages-test",
    name_re=APP_PAGES_TEST_NAME,
    files=APP_PAGES_TEST_FILES,
    rules=(
        ExternalRule(
            paths=APP_ASSETS_NATIVE,
            note="external sfapp_assets_native digest changed or missing: dropped pages_test baseline",
            drop_files=APP_PAGES_TEST_SNAPSHOTS,
        ),
    ),
    allow_main_push=True,
)
APP_PAGES_MOTION_SPEC = BundleSpec(
    kind="app-pages-motion",
    label="app-pages-motion",
    name_re=APP_PAGES_MOTION_NAME,
    files=APP_PAGES_MOTION_FILES,
    rules=(
        ExternalRule(
            paths=APP_ASSETS_NATIVE,
            note="external sfapp_assets_native digest changed or missing: dropped pages_motion baselines",
            drop_files=APP_PAGES_MOTION_SNAPSHOTS,
        ),
    ),
    allow_main_push=True,
)
APP_UI_MOTION_1_2_SPEC = BundleSpec(
    kind="app-ui-motion-1-2",
    label="app-ui-motion-1-2",
    name_re=APP_UI_MOTION_1_2_NAME,
    files=APP_UI_MOTION_1_2_FILES,
    rules=(
        ExternalRule(
            paths=APP_ASSETS_NATIVE,
            note="external sfapp_assets_native digest changed or missing: dropped ui_motion_1_2 baselines",
            drop_files=APP_UI_MOTION_1_2_SNAPSHOTS,
        ),
        ExternalRule(
            paths=(UI_MOTION_KNOWN_RED,),
            note="external ui-motion-known-red.json digest changed or missing: dropped ui_motion_1_2 baselines",
            drop_files=APP_UI_MOTION_1_2_SNAPSHOTS,
        ),
    ),
    allow_main_push=True,
)
APP_UI_MOTION_2_2_SPEC = BundleSpec(
    kind="app-ui-motion-2-2",
    label="app-ui-motion-2-2",
    name_re=APP_UI_MOTION_2_2_NAME,
    files=APP_UI_MOTION_2_2_FILES,
    rules=(
        ExternalRule(
            paths=APP_ASSETS_NATIVE,
            note="external sfapp_assets_native digest changed or missing: dropped ui_motion_2_2 baselines",
            drop_files=APP_UI_MOTION_2_2_SNAPSHOTS,
        ),
        ExternalRule(
            paths=(UI_MOTION_KNOWN_RED,),
            note="external ui-motion-known-red.json digest changed or missing: dropped ui_motion_2_2 baselines",
            drop_files=APP_UI_MOTION_2_2_SNAPSHOTS,
        ),
    ),
    allow_main_push=True,
)
APP_REPLAY_FLOWS_SPEC = BundleSpec(
    kind="app-replay-flows",
    label="app-replay-flows",
    name_re=APP_REPLAY_FLOWS_NAME,
    files=APP_REPLAY_FLOWS_FILES,
    rules=(
        ExternalRule(
            paths=APP_ASSETS_NATIVE,
            note="external sfapp_assets_native digest changed or missing: dropped replay_flows baselines",
            drop_files=APP_REPLAY_FLOWS_SNAPSHOTS,
        ),
        ExternalRule(
            paths=APP_REPLAY_TRACES,
            note="external e2e trace/tape digest changed, added, or missing: dropped replay_flows baselines",
            drop_files=APP_REPLAY_FLOWS_SNAPSHOTS,
        ),
    ),
    allow_main_push=True,
)
BUNDLE_SPECS: dict[str, BundleSpec] = {
    spec.kind: spec for spec in (
        UI_CHECK_SPEC,
        APP_SMOKE_SPEC,
        APP_REALSIZE_SPEC,
        APP_SFPAGES_SPEC,
        APP_SFPAGES_120_SPEC,
        APP_PAGES_TEST_SPEC,
        APP_PAGES_MOTION_SPEC,
        APP_UI_MOTION_1_2_SPEC,
        APP_UI_MOTION_2_2_SPEC,
        APP_REPLAY_FLOWS_SPEC,
    )
}


def _spec_for_name(name: str) -> BundleSpec | None:
    for spec in BUNDLE_SPECS.values():
        if spec.name_re.fullmatch(name):
            return spec
    return None


HOST_NAME = re.compile(r"(?:host-sessions-reach-(?:darwin-arm64|linux-x64)|station-host-macos-reach-darwin-arm64)-[0-9a-f]{64}")
HOST_WORKFLOW = ".github/workflows/pipeline.yml"
TAKE_SECONDS = 12.0
MAX_BYTES = 64 << 20
COMMITS = 50

PR_NAME = "client-core-pr-reach"
PR_REACH, PR_INPUTS = "reach.json", "inputs.json"
# (some ten times what one is: a larger one is not worth the wait for it)
PR_ARCHIVE_BYTES = 8 << 20
# The pull request itself, as GitHub keeps it: its head now, every pull request ever opened from a branch of that name
# (closed ones too), and whether it was ever of another base.
PR_QUERY = """query($owner:String!,$name:String!,$number:Int!,$branch:String!){repository(owner:$owner,name:$name){
pullRequest(number:$number){headRefOid headRefName baseRefName isCrossRepository
timelineItems(first:1,itemTypes:[BASE_REF_CHANGED_EVENT,AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT]){filteredCount}}
pullRequests(first:1,headRefName:$branch){totalCount}}}"""
QUEUE_REF = re.compile(r"refs/heads/gh-readonly-queue/main/pr-([1-9][0-9]*)-[0-9a-f]{40}")
# (the branches of this repository that a fork's pull request is checked on: a fork's code, whoever pushed it)
FORK_BRANCH = "fork-pr-"
# All that `pion-client-core-test` reads of the repository to build and run the tests, whole: a file of these that no test
# reads costs a run of the tests, one left out could pass a test that would fail.
SOURCES = (".github/actions/linux-linker", ".github/actions/node", ".github/workflows/pion-ui.yml", ".node-version",
           "pion/app/TOOLCHAIN", "pion/app/TOOLCHAIN_SEED", "pion/app/scripts", "pion/base", "pion/client-core",
           "pion/plugin_registry", "pion/plugin_sdk", "pion/rules", "pion/station/packages/sqlite_ffi",
           "scripts/download-artifact.sh", "scripts/with-timeout.sh")
# What the runner says of the one run, job or process. Every other variable is an input.
RUN_ENV = re.compile(r"(?:GITHUB|RUNNER|ACTIONS|JOB)_.*|INVOCATION_ID|JOURNAL_STREAM|SYSTEMD_EXEC_PID|SHLVL|_")


REACH_SNAP_FORMATS = ("reach-snap-v1", "reach-snap-v2")


def _parse_snap(raw: bytes) -> dict:
    snap = json.loads(raw)
    if not isinstance(snap, dict) or snap.get("format") not in REACH_SNAP_FORMATS:
        raise ValueError("not a reach-snap-v1 or reach-snap-v2 snapshot")
    if snap.get("verified") is not True:
        raise ValueError("the snapshot is not verified")
    if not isinstance(snap.get("packages"), list) or not snap["packages"]:
        raise ValueError("the snapshot has no packages")
    return snap


def check(raw: bytes) -> None:
    _parse_snap(raw)


# All that `pionc test --json --timings` says of a run (`isolated_reruns` only where > 0; `reach_snapshot` from the
# pionc after 3ce68b25c3 on; `ISOLATED_TEST_KEYS` only on a test with `isolated_rerun: true`).
RESULT_KEYS = {"ok", "total", "passed", "failed", "isolated_reruns", "deps_skipped", "packages", "tests", "selection",
               "timings", "reach_snapshot"}
TEST_KEYS = {"pkg", "name", "ok", "isolated_rerun", "duration_us", "duration_ms"}
ISOLATED_TEST_KEYS = {"batch_fail", "batch_prior_tests", "batch_prior", "batch_error", "isolated_rerun_ms"}
BATCH_FAIL_KINDS = {"failed", "early_exit", "exit"}


class UnknownWords(ValueError):
    """pionc says what this script does not know: until it does, no snapshot is kept, and every run is slower."""


def _check_recovered_omitted(snap: dict, recovered: list[dict]) -> None:
    """Verify `snap` follows pion's `reach_snap_without` contract: every recovered test's package stays in
    `snap["packages"]` (even with `tests: []`), and no entry for that package still contains the test name."""
    pkgs = snap.get("packages") if isinstance(snap, dict) else None
    if not isinstance(pkgs, list) or not pkgs:
        raise ValueError("the snapshot has no packages")
    recovered_pairs: set[tuple[str, str]] = set()
    for t in recovered:
        pkg, name = t.get("pkg"), t.get("name")
        if not isinstance(pkg, str) or not pkg or not isinstance(name, str) or not name:
            raise ValueError(f"isolated rerun test lacks pkg/name: pkg={pkg!r}, name={name!r}")
        recovered_pairs.add((pkg, name))
    snap_pkgs: set[str] = set()
    for p in pkgs:
        if not isinstance(p, dict) or not isinstance(p.get("package"), str) or not isinstance(p.get("tests"), list):
            raise ValueError("snapshot package entry is malformed")
        pkg = p["package"]
        snap_pkgs.add(pkg)
        for st in p["tests"]:
            if not isinstance(st, dict) or not isinstance(st.get("name"), str):
                raise ValueError(f"snapshot test entry in {pkg!r} is malformed")
            if (pkg, st["name"]) in recovered_pairs:
                raise ValueError(f"snapshot still holds isolated rerun test {pkg}::{st['name']}")
    if missing := sorted({pkg for pkg, _ in recovered_pairs} - snap_pkgs):
        raise ValueError(f"snapshot lacks package(s) of isolated rerun tests: {', '.join(missing)}")


def _check_json(result: dict, filtered: bool, deps_untested: bool, snap: dict | None) -> None:
    tests = result.get("tests")
    if not isinstance(tests, list) or not all(isinstance(t, dict) for t in tests):
        raise UnknownWords("`tests` is not a list of tests")
    reruns = result.get("isolated_reruns", 0)
    if type(reruns) is not int or reruns < 0 or any(type(t.get("isolated_rerun", False)) is not bool for t in tests):
        raise ValueError("a test passed only when run again by itself")
    recovered = [t for t in tests if t.get("isolated_rerun") is True]
    allow_recovered = not filtered and snap is not None
    if reruns != len(recovered) or (reruns > 0 and not allow_recovered):
        raise ValueError("a test passed only when run again by itself")
    counts = [result.get(k) for k in ("total", "passed", "failed", "deps_skipped")]
    # (`deps_skipped` counts packages, not tests: each is beside the ones asked for, and in no snapshot of theirs)
    if (result.get("ok") is not True or any(type(n) is not int for n in counts)
            or counts[:3] != [len(tests), len(tests), 0] or not (counts[3] == 0 or deps_untested and counts[3] > 0)
            or any(t.get("ok") is not True for t in tests)):
        raise ValueError(f"not every test passed: ok, total, passed, failed, deps_skipped = {result.get('ok')}, {counts}")
    rs = result.get("reach_snapshot")
    if reruns > 0:
        if rs is None or not isinstance(rs, dict) or set(rs) != {"written"} or rs.get("written") is not True:
            raise ValueError("pionc did not write the snapshot")
    elif rs is not None and (not isinstance(rs, dict) or set(rs) != {"written"} or rs.get("written") is not True):
        raise ValueError("pionc did not write the snapshot")
    known = RESULT_KEYS
    if filtered:
        left_out = result.get("filtered_out")
        if type(left_out) is not int or left_out < 0:
            raise ValueError(f"not a run narrowed by a filter: filtered_out = {left_out!r}")
        known = RESULT_KEYS | {"filtered_out"}
    # (a word this script does not know may tell of a test run again, under another name;
    # keep this before snapshot inspection so newer pionc fields still emit the UnknownWords warning)
    unknown_tests: set[str] = set()
    for t in tests:
        is_rec = allow_recovered and t.get("isolated_rerun") is True
        allowed_test = TEST_KEYS | ISOLATED_TEST_KEYS if is_rec else TEST_KEYS
        unknown_tests.update(f"tests[].{k}" for k in set(t) - allowed_test)
        if is_rec and "batch_fail" in t:
            bf = t["batch_fail"]
            if not isinstance(bf, str) or bf not in BATCH_FAIL_KINDS:
                unknown_tests.add(f"tests[].batch_fail={bf!r}")
    if unknown := sorted(set(result) - known | unknown_tests):
        raise UnknownWords(f"unknown keys: {', '.join(unknown)}")
    if reruns > 0:
        assert snap is not None
        _check_recovered_omitted(snap, recovered)


def check_said(said: str, *, filtered: bool = False, deps_untested: bool = False, snap: dict | None = None) -> None:
    """Since pion f78ae264, `pionc test --write-reach` leaves any test that passed only in an isolated rerun out of
    the snapshot while keeping its package entry, so later `--affected-from` runs re-run it as `added`. For `--json`
    output with `isolated_reruns > 0`, allow keeping the snapshot only when `not filtered`, `snap` is provided,
    `reach_snapshot` is `{"written": true}`, all isolated-rerun fields are known, and `_check_recovered_omitted`
    proves every recovered `(pkg, name)` is absent from `snap` while its package stays present. Filtered runs, calls
    without `snap`, and plain-text output (`; 1 isolated rerun`) still refuse any isolated rerun."""
    results = [line for line in said.splitlines() if line.startswith(("test result: ", '{"ok":'))]
    if len(results) == 1 and results[0].startswith("{"):
        _check_json(json.loads(results[0]), filtered, deps_untested, snap)
        return
    if filtered or deps_untested or len(results) != 1 or not re.fullmatch(r"test result: ok\. [0-9]+ passed; 0 failed", results[0]):
        raise ValueError(f"not one result with every test passed the first time: {results}")


def join(parts: list[tuple[bytes, str]]) -> bytes:
    """The one snapshot of several `pionc test` runs, each of other packages of one workspace: `parts` is each run's
    snapshot and what it said. It holds what one run of all the packages would have written."""
    snaps = []
    for raw, said in parts:
        snap = _parse_snap(raw)
        check_said(said, snap=snap)
        snaps.append(snap)
    whole = {k: v for k, v in snaps[0].items() if k != "packages"}
    packages: dict[str, dict] = {}
    for snap in snaps:
        if {k: v for k, v in snap.items() if k != "packages"} != whole:
            raise ValueError("the snapshots are not of one kind")
        for package in snap["packages"]:
            if packages.setdefault(package["stable_id"], package) is not package:
                raise ValueError(f"two snapshots hold {package['stable_id']}")
    return json.dumps({**whole, "packages": list(packages.values())}, ensure_ascii=False, separators=(",", ":")).encode()


def _read(z: zipfile.ZipFile, entry: zipfile.ZipInfo) -> bytes:
    """What the archive holds as `entry`. `ZipFile.read` takes the size it names on trust and decompresses all there is
    before it cuts it to that size."""
    if entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
        raise ValueError(f"{entry.filename} is compressed in a way that is not taken: {entry.compress_type}")
    if entry.file_size > MAX_BYTES:
        raise ValueError(f"{entry.filename} is too large")
    with z.open(entry) as f:
        return f.read(entry.file_size + 1)


def _snapshot(archive: Path, digest: str) -> bytes:
    if digest != "sha256:" + hashlib.sha256(archive.read_bytes()).hexdigest():
        raise ValueError("the archive does not have its recorded digest")
    with zipfile.ZipFile(archive) as z:
        (entry,) = z.infolist()
        raw = _read(z, entry)
    check(raw)
    return raw


def inputs(env, home: Path) -> dict[str, dict[str, str]]:
    """All that can change what the tests say in this job, by kind and name; raises where one cannot be told."""
    objects = subprocess.run(["git", "rev-parse", *(f"HEAD:{path}" for path in SOURCES)],
                             check=True, capture_output=True, text=True, timeout=10).stdout.split()
    if len(objects) != len(SOURCES) or not all(re.fullmatch(r"[0-9a-f]{40}", o) for o in objects):
        raise ValueError(f"git names {objects} for {len(SOURCES)} paths")

    def digest(path: Path) -> str:
        return hashlib.sha256(path.read_bytes()).hexdigest()

    tools = {"cc": digest(Path(shlex.split(env["CC"])[0]))}
    # (the compiler, its backend, the runtime it links and the standard library it compiles. A path that names no compiler
    # is refused before what stands beside it is read: beside a wrong one may be the whole of the machine's `/lib`)
    pionc = Path(env["PIONC"])
    if not pionc.is_file():
        raise ValueError(f"no compiler at {pionc}")
    for part in ("bin", "lib", "share"):
        root = pionc.parent.parent / part
        files = {str(p.relative_to(root)): digest(p) for p in sorted(root.rglob("*")) if p.is_file()}
        if not files:
            raise ValueError(f"no file in {root}")
        tools[f"pionc {part}"] = hashlib.sha256(json.dumps(files).encode()).hexdigest()
    for name, directory in (("sqlite", ".cache/pion-core-sqlite"), ("linker", ".cache/pion-linux-linker")):
        # (either may be missing: the runner's own, of its image, is then used)
        for path in sorted(p for p in (home / directory).rglob("*") if p.is_file()):
            tools[f"{name} {path.relative_to(home / directory)}"] = digest(path)
    # (not the CPU's model or instruction set, weighed and left out: the runners of the pull request and of the queue are
    # seldom of one model, so none would be taken, and no test is to pass on one and fail on another)
    machine = {"image": env["ImageOS"], "image version": env["ImageVersion"], "kernel": platform.release(),
               "architecture": platform.machine(), "cpus": str(os.cpu_count())}
    if not all(machine.values()):
        raise ValueError(f"the machine does not say what it is: {machine}")
    # (digests: a value is never uploaded)
    environment = {k: hashlib.sha256(v.encode(errors="surrogateescape")).hexdigest() for k, v in env.items()
                   if not RUN_ENV.fullmatch(k)}
    return {"source": dict(zip(SOURCES, objects)), "tool": tools, "machine": machine, "environment": environment}


def differ(a: dict, b: dict) -> list[str]:
    """The names of what is not the same in two `inputs`."""
    return sorted(f"{kind} {name}" for kind in {*a, *b} for name in {*a.get(kind, {}), *b.get(kind, {})}
                  if a.get(kind, {}).get(name) != b.get(kind, {}).get(name))


class NotTaken(Exception):
    """Why the queue's run does not take the pull request's snapshot."""


def _is_pr_run(run: dict, repo: str, sha: str) -> bool:
    """A first run of `sha` by one pull request alone, from a branch of this repository, whose every job passed. One that
    was run again is not: what passed only the second time is not tested."""
    return (run["event"] == "pull_request" and run["head_sha"] == sha
            and (run["status"], run["conclusion"]) == ("completed", "success")
            and type(run.get("run_attempt")) is int and run["run_attempt"] == 1
            and str(run["path"]).split("@")[0] == mq.WORKFLOW_PATH
            and (run["head_repository"] or {}).get("full_name") == repo
            and bool(run["head_branch"]) and not run["head_branch"].lower().startswith(FORK_BRANCH)
            and len(run["pull_requests"]) == 1
            and all(pr["head"]["sha"] == sha and pr["base"]["ref"] == "main"
                    and pr["head"]["repo"]["id"] == pr["base"]["repo"]["id"] for pr in run["pull_requests"]))


def _gh_graphql(url: str, query: str, variables: dict, token: str, deadline: float) -> dict:
    left = deadline - time.monotonic()
    if left <= 0.5:
        raise TimeoutError("no time left to ask GitHub")
    req = urllib.request.Request(url, data=json.dumps({"query": query, "variables": variables}).encode(), method="POST",
                                 headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    with mq._make_opener().open(req, timeout=left) as resp:
        said = json.load(resp)
    if said.get("errors"):
        raise ValueError(f"GitHub's GraphQL: {said['errors']}")
    return said["data"]


def _check_pr(said: dict, number: int, sha: str, branch: str) -> None:
    """Raise unless the run can only have been of what the pull request shows. The run wrote its own inputs by its own
    workflow, and is found by its commit: run for another base, or for another pull request of the same branch, it may
    have had a workflow that this one's changes do not show."""
    pr = said["repository"]["pullRequest"]
    if (pr["headRefOid"], pr["headRefName"], pr["baseRefName"], pr["isCrossRepository"]) != (sha, branch, "main", False):
        raise NotTaken(f"#{number} is not of {branch} at {sha} into main")
    if (changed := pr["timelineItems"]["filteredCount"]) != 0:
        raise NotTaken(f"#{number} was of another base before ({changed} changes)")
    if (opened := said["repository"]["pullRequests"]["totalCount"]) != 1:
        raise NotTaken(f"{opened} pull requests were opened from {branch}, not #{number} alone")


def take_pr(dest: Path, here: dict, repo: str, ref: str, token: str, api: str, *,
            get=mq._gh_json, download=mq._gh_download, ask=_gh_graphql) -> int:
    """Return the run whose snapshot is now in `dest`. Which run that is, GitHub alone says, never what it left."""
    deadline = time.monotonic() + TAKE_SECONDS
    queued = QUEUE_REF.fullmatch(ref)
    if queued is None:
        raise NotTaken(f"{ref} is not the queue's branch of one pull request")
    number = int(queued[1])
    sha = get(api, f"/repos/{repo}/git/ref/pull/{number}/head", token, deadline)["object"]["sha"]
    listed = get(api, f"/repos/{repo}/actions/runs?head_sha={sha}&event=pull_request&per_page=100", token, deadline)["workflow_runs"]
    of = [run for run in listed if str(run["path"]).split("@")[0] == mq.WORKFLOW_PATH
          and any(pr["number"] == number for pr in run["pull_requests"])]
    if not of:
        raise NotTaken(f"no run of #{number}'s head {sha}")
    # (the newest speaks for the head: an older green one does not hide that it failed since)
    run = max(of, key=lambda run: run["id"])
    if not _is_pr_run(run, repo, sha):
        raise NotTaken(f"run {run['id']} of #{number} is not a first, green run of a branch of this repository "
                       f"({run['status']}, {run['conclusion']}, attempt {run.get('run_attempt')}, {run['head_branch']})")
    owner, _, name = repo.partition("/")
    _check_pr(ask(os.environ.get("GITHUB_GRAPHQL_URL", "https://api.github.com/graphql"), PR_QUERY,
                  {"owner": owner, "name": name, "number": number, "branch": run["head_branch"]}, token, deadline),
              number, sha, run["head_branch"])
    artifacts = [a for a in get(api, f"/repos/{repo}/actions/runs/{int(run['id'])}/artifacts?name={PR_NAME}&per_page=100",
                                token, deadline)["artifacts"]
                 if a["name"] == PR_NAME and a["expired"] is False
                 and (a["workflow_run"]["id"], a["workflow_run"]["head_sha"]) == (run["id"], sha)]
    if len(artifacts) != 1:
        raise NotTaken(f"run {run['id']} of #{number} left {len(artifacts)} snapshots")
    size = artifacts[0]["size_in_bytes"]
    if type(size) is not int or not 0 < size <= PR_ARCHIVE_BYTES:
        raise NotTaken(f"run {run['id']} of #{number} left a snapshot of {size} bytes")
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
        archive, made = Path(tmp, "reach.zip"), Path(tmp, "made")
        download(artifacts[0]["archive_download_url"], token, archive, deadline)
        if artifacts[0]["digest"] != "sha256:" + hashlib.sha256(archive.read_bytes()).hexdigest():
            raise ValueError("the archive does not have its recorded digest")
        with zipfile.ZipFile(archive) as z:
            entries = z.infolist()
            if sorted(e.filename for e in entries) != sorted((PR_REACH, PR_INPUTS)):
                raise ValueError("the archive holds other than a snapshot and its inputs")
            held = {e.filename: _read(z, e) for e in entries}
        raw, there = held[PR_REACH], json.loads(held[PR_INPUTS])
        check(raw)
        if there != here:
            raise NotTaken(f"run {run['id']} of #{number} tested with other inputs: {', '.join(differ(there, here)) or 'of another form'}")
        made.mkdir()
        (made / PR_REACH).write_bytes(raw)
        (made / "run").write_text(f"{run['id']}\n")
        # (whole or not at all: whoever sees it may read it)
        os.rename(made, dest)
    return run["id"]


def _is_queue_run(run: dict, repo: str, sha: str, workflow: str) -> bool:
    """The queue's own run of `sha`, not one that failed or was run again: a branch can upload any name, and what passed
    only the second time is not tested. It may still be running: the snapshot is there only once these tests passed, and
    if the rest fails, the queue drops every commit built on it."""
    return (type(run.get("run_attempt")) is int and run["run_attempt"] == 1 and run["event"] == "merge_group"
            and run["head_sha"] == sha
            and (run["status"], run["conclusion"]) in (("completed", "success"), ("in_progress", None), ("queued", None))
            and str(run["path"]).split("@")[0] == workflow
            and (run["head_repository"] or {}).get("full_name") == repo)


def _is_trusted_app_run(run: dict, repo: str, sha: str, workflow: str) -> bool:
    """A first run of `sha` on the merge queue or pushed to `main` (never a PR, fork, other workflow, retry, or
    failed run). It may still be running: app reach bundles are uploaded only after all tests pass and validate."""
    ev = run.get("event")
    trusted_event = ev == "merge_group" or (
        ev == "push" and type(run.get("head_branch")) is str and run["head_branch"] == "main"
    )
    return (type(run.get("run_attempt")) is int and run["run_attempt"] == 1
            and trusted_event
            and run["head_sha"] == sha
            and (run["status"], run["conclusion"]) in (("completed", "success"), ("in_progress", None), ("queued", None))
            and str(run["path"]).split("@")[0] == workflow
            and (run["head_repository"] or {}).get("full_name") == repo)


def take(dest: Path, repo: str, sha: str, made_on: str, token: str, api: str, *, host: str | None = None,
         get=mq._gh_json, download=mq._gh_download) -> tuple[int, str] | None:
    """Return the run whose snapshot is now at `dest`, and its commit: `sha`, or the nearest behind it. `host` names a
    station job's snapshot (`HOST_NAME`), taken in place of the client core's (whose name says `made_on`: the platform
    and the compiler's pin)."""
    deadline = time.monotonic() + TAKE_SECONDS
    # (both are in the name: a snapshot says nothing of the machine or the compiler that made it)
    name, workflow = (NAME + made_on, mq.WORKFLOW_PATH) if host is None else (host, HOST_WORKFLOW)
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
    if queue.exists():
        commits = queue.with_suffix(".commits")
        nearer = commits.read_text().split()[:-1] if commits.is_file() else []
        at = main.with_name("commit")
        return main if main.exists() and at.is_file() and at.read_text().strip() in nearer else queue
    return main if main.exists() else None


def evict_reachless_manifests(cache_dir: Path) -> int:
    """Remove multi-chunk library `objs-v2` unit manifests (`obj/<unit_key>.objs`) whose chunk set
    lacks any non-empty `ssa/<ckey>.reach` sidecar. This prevents pionc's `drv_reach_rebuild_pkg_no_qbe`
    from hitting `reach_mismatch` on legacy incrementally built `.reach`-less multi-unit packages
    (such as `sfbase`), letting pionc cleanly miss and emit `.objs` + `.reach` together.

    Only check library manifests (`p`-prefixed keys or keys with a matching `sig/<unit_key>.pionsig`
    sidecar). Multi-chunk test-object manifests (bare 64-bit hex `<okey>.objs`) store reach sidecars
    under `testbin/<okey>.reach`, never `ssa/<ckey>.reach`."""
    obj_dir = cache_dir / "obj"
    sig_dir = cache_dir / "sig"
    ssa_dir = cache_dir / "ssa"
    if not obj_dir.is_dir():
        return 0
    evicted = 0
    for mf in sorted(obj_dir.glob("*.objs")):
        if mf.is_symlink() or not mf.is_file():
            continue
        unit_key = mf.stem
        # Skip test-object manifests: their reach sidecars live under testbin/, never ssa/.
        if not unit_key.startswith("p") and not (sig_dir / f"{unit_key}.pionsig").is_file():
            continue
        # If a single-chunk fallback object exists for the same key, leave the manifest alone.
        if (obj_dir / f"{unit_key}.o").exists():
            continue
        try:
            lines = mf.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        if not lines:
            continue
        hcols = lines[0].split("\t")
        if len(hcols) != 3 or hcols[0] != "objs-v2" or hcols[1] != unit_key:
            continue
        ckeys: list[str] = []
        valid = True
        for line in lines[1:]:
            if not line:
                continue
            cols = line.split("\t")
            if len(cols) != 3 or not cols[0]:
                valid = False
                break
            ckeys.append(cols[0])
        if not valid or len(ckeys) <= 1:
            continue
        missing = False
        for ck in ckeys:
            rp = ssa_dir / f"{ck}.reach"
            try:
                if not rp.is_file() or rp.stat().st_size == 0:
                    missing = True
                    break
            except OSError:
                missing = True
                break
        if missing:
            try:
                mf.unlink()
                evicted += 1
            except OSError:
                continue
    return evicted


def _is_glob_pattern(pat: str) -> bool:
    return "*" in pat


def _match_glob_rel(rel: str, pat: str) -> bool:
    """Match a single-directory `<dir>/*.<ext>` glob against a normalized repo-relative path."""
    prefix, sep, suffix = pat.partition("/*")
    if not sep or "*" in prefix or "*" in suffix or not rel.startswith(prefix + "/"):
        return False
    name = rel[len(prefix) + 1:]
    return bool(name) and "/" not in name and name.endswith(suffix)


def _expand_external_digests(root: Path, patterns: tuple[str, ...]) -> dict[str, str]:
    """SHA-256 of every existing repo file matching `patterns` (exact paths or single-dir `<dir>/*.<ext>` globs)."""
    out: dict[str, str] = {}
    for pat in patterns:
        if _is_glob_pattern(pat):
            prefix, sep, suffix = pat.partition("/*")
            if not sep or "*" in prefix or "*" in suffix:
                raise ValueError(f"unsupported external glob pattern: {pat!r}")
            d = root / prefix
            if not d.is_dir():
                continue
            for p in sorted(d.iterdir()):
                if p.is_file() and p.name.endswith(suffix):
                    out[f"{prefix}/{p.name}"] = hashlib.sha256(p.read_bytes()).hexdigest()
        else:
            p = root / pat
            if p.is_file():
                out[pat] = hashlib.sha256(p.read_bytes()).hexdigest()
    return out


def _rule_matches(rule: ExternalRule, saved_ext: dict, curr_ext: dict) -> bool:
    for pat in rule.paths:
        if _is_glob_pattern(pat):
            saved_keys = {k for k in saved_ext if isinstance(k, str) and _match_glob_rel(k, pat)}
            curr_keys = {k for k in curr_ext if isinstance(k, str) and _match_glob_rel(k, pat)}
            if not curr_keys or saved_keys != curr_keys:
                return False
            if any(saved_ext.get(k) != curr_ext.get(k) for k in curr_keys):
                return False
        elif pat not in curr_ext or saved_ext.get(pat) != curr_ext.get(pat):
            return False
    return True


def bundle_external_digests(spec: BundleSpec, root: Path) -> dict[str, str]:
    """SHA-256 of every external non-.pion file read by `spec`'s tests."""
    return _expand_external_digests(root, spec.external_patterns)


def bundle_write_meta(spec: BundleSpec, bundle_dir: Path, root: Path) -> None:
    """Record external file digests for `spec` into bundle_dir/meta.json (atomic replace)."""
    meta = {"format": "reach-bundle-v1", "external": bundle_external_digests(spec, root)}
    tmp = bundle_dir / "meta.json.tmp"
    tmp.write_text(json.dumps(meta, sort_keys=True))
    os.replace(tmp, bundle_dir / "meta.json")


def bundle_check(spec: BundleSpec, bundle_dir: Path) -> dict:
    """Validate that a reach bundle matching `spec` holds meta.json and every verified snapshot."""
    meta_path = bundle_dir / "meta.json"
    meta = json.loads(meta_path.read_bytes())
    if not isinstance(meta, dict) or meta.get("format") != "reach-bundle-v1" or not isinstance(meta.get("external"), dict):
        raise ValueError("invalid reach-bundle-v1 meta.json")
    for rel in spec.files:
        if rel == "meta.json":
            continue
        p = bundle_dir / rel
        if not p.is_file():
            raise ValueError(f"missing bundle snapshot: {rel}")
        _parse_snap(p.read_bytes())
    return meta


def bundle_prepare_baseline(spec: BundleSpec, src_dir: Path, dst_dir: Path, root: Path) -> list[str]:
    """Copy verified reach snapshots for `spec` from `src_dir` into `dst_dir`, applying external-file rules."""
    notes: list[str] = []
    meta = bundle_check(spec, src_dir)
    saved_ext = meta.get("external", {})
    curr_ext = bundle_external_digests(spec, root)
    strip_by_rel: dict[str, set[str]] = {}
    dropped: set[str] = set()
    for rule in spec.rules:
        if _rule_matches(rule, saved_ext, curr_ext):
            continue
        notes.append(rule.note)
        if rule.snapshot_rel and rule.strip_packages:
            strip_by_rel.setdefault(rule.snapshot_rel, set()).update(rule.strip_packages)
        if rule.drop_files:
            dropped.update(rule.drop_files)
    if dst_dir.exists():
        shutil.rmtree(dst_dir)
    dst_dir.mkdir(parents=True, exist_ok=True)
    for rel in spec.files:
        if rel == "meta.json" or rel in dropped:
            continue
        raw = (src_dir / rel).read_bytes()
        strip = strip_by_rel.get(rel)
        if strip:
            snap = _parse_snap(raw)
            snap["packages"] = [p for p in snap["packages"] if p.get("package") not in strip]
            if not snap["packages"]:
                raise ValueError(f"{rel} had no package left after stripping external-input packages")
            raw = json.dumps(snap, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        target = dst_dir / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(raw)
    (dst_dir / "meta.json").write_bytes((src_dir / "meta.json").read_bytes())
    return notes


def ui_check_trace_digests(root: Path) -> dict[str, str]:
    """SHA-256 of every external non-.pion file read by pion-ui-check tests."""
    return bundle_external_digests(UI_CHECK_SPEC, root)


def ui_check_write_meta(bundle_dir: Path, root: Path) -> None:
    """Record external file digests into bundle_dir/meta.json (atomic replace)."""
    bundle_write_meta(UI_CHECK_SPEC, bundle_dir, root)


def ui_check_bundle_check(bundle_dir: Path) -> dict:
    """Validate that a ui-check reach bundle holds meta.json and every verified snapshot."""
    return bundle_check(UI_CHECK_SPEC, bundle_dir)


def ui_check_prepare_baseline(src_dir: Path, dst_dir: Path, root: Path) -> list[str]:
    """Copy verified ui-check reach snapshots from src_dir into dst_dir."""
    return bundle_prepare_baseline(UI_CHECK_SPEC, src_dir, dst_dir, root)


def _unpack_bundle(archive: Path, digest: str, dest: Path, *, spec: BundleSpec = UI_CHECK_SPEC) -> None:
    if digest != "sha256:" + hashlib.sha256(archive.read_bytes()).hexdigest():
        raise ValueError("the archive does not have its recorded digest")
    allow = set(spec.files)
    total = 0
    with zipfile.ZipFile(archive) as z:
        entries = z.infolist()
        names: set[str] = set()
        for entry in entries:
            name = entry.filename.replace("\\", "/")
            if name.startswith("/") or ".." in name.split("/") or name not in allow or name in names:
                raise ValueError(f"unexpected bundle entry: {entry.filename!r}")
            total += entry.file_size
            if total > MAX_BYTES:
                raise ValueError("bundle archive exceeds size limit")
            names.add(name)
        if names != allow:
            raise ValueError(f"bundle archive missing entries: {sorted(allow - names)}")
        for entry in entries:
            name = entry.filename.replace("\\", "/")
            raw = _read(z, entry)
            target = dest / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(raw)
    bundle_check(spec, dest)


def take_bundle(dest: Path, repo: str, sha: str, name: str, token: str, api: str, *,
                spec: BundleSpec | None = None,
                get=mq._gh_json, download=mq._gh_download) -> tuple[int, str] | None:
    """Fetch the newest matching trusted reach bundle artifact behind `sha`."""
    resolved = spec or _spec_for_name(name)
    if resolved is None:
        raise ValueError(f"unknown reach bundle name: {name!r}")
    is_trusted = _is_trusted_app_run if resolved.allow_main_push else _is_queue_run
    deadline = time.monotonic() + TAKE_SECONDS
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
            if not is_trusted(run, repo, at, resolved.workflow):
                continue
            dest.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
                archive, made, said = Path(tmp, "bundle.zip"), Path(tmp, "bundle"), Path(tmp, "commits")
                made.mkdir()
                download(artifact["archive_download_url"], token, archive, deadline)
                _unpack_bundle(archive, artifact["digest"], made, spec=resolved)
                said.write_text("".join(f"{c}\n" for c in commits))
                os.replace(said, dest.with_suffix(".commits"))
                if dest.exists():
                    shutil.rmtree(dest)
                os.rename(made, dest)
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
            snap = _parse_snap(Path(path).read_bytes())
            for out in said:
                check_said(Path(out).read_text(errors="replace"), **how, snap=snap)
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
    if command == "heal-manifests" and not said:
        evicted = evict_reachless_manifests(Path(path))
        print(f"[cas-heal] evicted {evicted} reach-less multi-chunk manifests")
        return 0
    if command == "ui-meta" and not said:
        ui_check_write_meta(Path(path), Path.cwd())
        return 0
    if command == "ui-check-bundle" and not said:
        try:
            ui_check_bundle_check(Path(path))
        except (OSError, ValueError) as e:
            print(f"ui-check reach bundle invalid: {type(e).__name__}: {e}", file=sys.stderr)
            return 1
        return 0
    if command == "ui-prepare" and len(said) == 1:
        try:
            for note in ui_check_prepare_baseline(Path(path), Path(said[0]), Path.cwd()):
                print(f"ui-check reach: {note}")
        except (OSError, ValueError) as e:
            print(f"ui-check reach: baseline ignored ({type(e).__name__}: {e})")
            return 1
        return 0
    if command == "bundle-meta" and len(said) == 1 and path in BUNDLE_SPECS:
        bundle_write_meta(BUNDLE_SPECS[path], Path(said[0]), Path.cwd())
        return 0
    if command == "bundle-check" and len(said) == 1 and path in BUNDLE_SPECS:
        spec = BUNDLE_SPECS[path]
        try:
            bundle_check(spec, Path(said[0]))
        except (OSError, ValueError) as e:
            print(f"{spec.label} reach bundle invalid: {type(e).__name__}: {e}", file=sys.stderr)
            return 1
        return 0
    if command == "bundle-prepare" and len(said) == 2 and path in BUNDLE_SPECS:
        spec = BUNDLE_SPECS[path]
        try:
            for note in bundle_prepare_baseline(spec, Path(said[0]), Path(said[1]), Path.cwd()):
                print(f"{spec.label} reach: {note}")
        except (OSError, ValueError) as e:
            print(f"{spec.label} reach: baseline ignored ({type(e).__name__}: {e})")
            return 1
        return 0
    if command == "take-bundle" and len(said) == 1 and (spec := _spec_for_name(said[0])) is not None:
        env = os.environ
        source = "trusted" if spec.allow_main_push else "merge queue's"
        try:
            took = take_bundle(Path(path), env["GITHUB_REPOSITORY"], _start(env["GITHUB_EVENT_NAME"], env["GITHUB_SHA"]),
                               said[0], env["GITHUB_TOKEN"], env.get("GITHUB_API_URL", "https://api.github.com"),
                               spec=spec)
        except Exception as e:
            print(f"{spec.label} reach: cannot take the {source} bundle ({type(e).__name__}: {e})")
            return 0
        if took is None:
            print(f"{spec.label} reach: no {source} bundle found in the last {COMMITS} commits")
        else:
            print(f"{spec.label} reach: bundle of run {took[0]}, which tested {took[1]}")
        return 0
    if command == "inputs" and not said:
        try:
            Path(path).unlink(missing_ok=True)
            here = inputs(os.environ, Path.home())
            Path(path).write_text(json.dumps(here, sort_keys=True))
        except Exception as e:  # (without them, no snapshot is kept or taken)
            print(f"client-core reach: cannot tell this job's inputs ({type(e).__name__}: {e})")
        return 0
    if command == "take-pr" and len(said) == 1:
        env = os.environ
        try:
            run = take_pr(Path(path), json.loads(Path(said[0]).read_bytes()), env["GITHUB_REPOSITORY"], env["GITHUB_REF"],
                          env["GITHUB_TOKEN"], env.get("GITHUB_API_URL", "https://api.github.com"))
        except NotTaken as e:
            print(f"client-core reach: the pull request's own snapshot is not used: {e}")
        except Exception as e:  # (without it, the tests run)
            print(f"client-core reach: the pull request's own snapshot is not used: {type(e).__name__}: {e}")
        else:
            print(f"client-core reach: snapshot of the pull request's own run {run}, whose inputs are this run's")
        return 0
    if command != "take" or len(said) > 1 or (said and not HOST_NAME.fullmatch(said[0])):
        raise SystemExit(__doc__)
    what = said[0].partition("-reach-")[0].replace("host-sessions", "host_sessions") if said else "client-core"
    env = os.environ
    try:
        made_on = "" if said else f"linux-{env['CORE_ARCH']}-{mq.read_toolchain_sha('pion/app/TOOLCHAIN')}"
        took = take(Path(path), env["GITHUB_REPOSITORY"], _start(env["GITHUB_EVENT_NAME"], env["GITHUB_SHA"]),
                    made_on, env["GITHUB_TOKEN"], env.get("GITHUB_API_URL", "https://api.github.com"),
                    host=said[0] if said else None)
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
