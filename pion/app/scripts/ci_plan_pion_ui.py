#!/usr/bin/env python3
"""Path-based planner for `.github/workflows/pion-ui.yml`.

Given newline-separated changed repo-relative paths on stdin (or `--all` for
`workflow_dispatch`, `workflow_call`, or git diff errors), emits `key=true|false`
lines for `GITHUB_OUTPUT`; `--main` plans a push to `main` (below):

  ui_check             pion-ui-check (static gates incl. the three-way shell contract, pionc check, pion/ui + core app
                       tests + sf motion, wasm32)
  ui_suites            9 pure-UI/app Linux test/build jobs (no pion/client-core, base or rules; the plugins' protocol and
                       registry, which settings links, are theirs)
  host                 pion-app-host-build (Linux sffilm + stillfail_host + stillfail_host_ts + stillfail_host_dual link +
                       Android arm64)
  host_win             pion-app-host-windows + pion-app-host-windows-arm64 (stillfail_host + x64 TS UI link + the
                       dual-core switch's and host's C)
  ui_win               pion-app-ui-windows-arm64 (STILLFAIL_CORE=ts ARM64 UI link; no client-core/base/rules, the plugins'
                       protocol and registry as ui_suites)
  client_core_test     pion-client-core-test (pion/client-core, pion/rules, pion/sched + what sched_plugin links, schema/perf/math-font parity)
  client_core_contract pion-client-core-contract (live contract against cloud/src and station/src; both cores fed one station)
  fullstack            pion-app-sfapp-smoke's full-stack step (`pion/fullstack`: the app over the real core
                       over the station's own store and reads), run where any of them changes

Fail-open: `--all` sets every output to `true`. On branch pushes, any change to
the workflow file or shared Pion toolchain bootstrap scripts also sets all
outputs to `true`.

A push to `main` (`--main`) runs a group only where it may end otherwise than it last did: it diffs the commit
against the last push of `main` this workflow ran (`baseline`: only a run cancelled before any job of it began, as
the next push replaces one waiting, is passed over) and keeps a group's last result only where that run's every job of the group
(each matrix entry, and each step of it the group gates) passed there and nothing the group reads changed since. A
group that run skipped, failed, was cancelled in or ran in part runs again: what it showed was never seen, so no
result is carried past a run that did not show it. Main maps what changed as a branch does and also by
`MAIN_INPUTS` (what the jobs read that a branch's plan leaves out); what that maps to no group but a job's sparse
checkout holds runs that job's groups. A change to this workflow or the toolchain, a repeated attempt (this run's or the
baseline's), HEAD other than GITHUB_SHA, and anything this cannot read or finds missing (the API, a field, git, a
deadline) run everything. Each group's reason is logged. `vars.PION_UI_MAIN_PLAN`: `off` skips this (all run),
`shadow` logs it and runs all.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.request

ALL_KEYS = (
    "ui_check",
    "ui_suites",
    "host",
    "host_win",
    "ui_win",
    "client_core_test",
    "client_core_contract",
    "fullstack",
)

ALL_TRIGGER_EXACT = frozenset({
    ".github/workflows/pion-ui.yml",
    "pion/app/TOOLCHAIN",
    "pion/app/TOOLCHAIN_SEED",
    "pion/app/scripts/check-toolchain.sh",
    "pion/app/scripts/ci_build_pion_toolchain.sh",
    "pion/app/scripts/ci_plan_pion_ui.py",
})

SCHED_INPUTS = ("pion/sched/",)

# (the plugins' registry and protocol: the client core's sync links them, so the app, its hosts and the core's tests
# do too, as pion/sched's sched_plugin does)
CLIENT_CORE_PREFIXES = (
    "pion/client-core/",
    "pion/base/",
    "pion/rules/",
    "pion/plugin_registry/packages/plugin_registry/",
    "pion/plugin_sdk/packages/plugin_proto/",
)

# (the app's recorded sessions: `pion/client-core/test/sfreplay-audit.test.mjs` replays them through both cores)
APP_RECORDINGS = (
    "pion/app/e2e/traces/",
    "pion/app/e2e/tapes/",
)

# (the full-stack test (`pion/fullstack`) and the station's store and reads it runs the app over)
FULLSTACK_PREFIXES = (
    "pion/fullstack/",
    "pion/station/packages/",
    "pion/station-main/packages/station_store/",
    "pion/station-main/packages/station_ops/",
    "pion/station-main/packages/station_common/",
    "pion/station-main/packages/station_sys/",
)

# (what of them the app's settings links itself, whatever the core: a plugin ask's card works out what a plugin may do)
APP_PLUGIN_PREFIXES = (
    "pion/plugin_registry/packages/plugin_registry/",
    "pion/plugin_sdk/packages/plugin_proto/",
)

CONTRACT_PREFIXES = (
    "cloud/src/",
    "station/src/api/",
    "client/core-ts/src/station/",
    # (the TypeScript core's own database layer, which writes and reads the account databases the cross-core test
    # opens: `pion/client-core/test/ts-account-db.mjs`)
    "client/core-ts/src/db/",
    # (the TypeScript core whole, its tests' station and what it reads beside it: both cores fed one station in
    # `pion/client-core/test/parity-stateful.test.mjs`)
    "client/core-ts/src/",
    "client/i18n/",
    "shared/",
    "rules/js/",
)

CONTRACT_EXACT = frozenset({
    "client/core-ts/test/station-fixture.ts",
    "client/core-ts/test/helpers.ts",
    "client/core-ts/test/views-rig.ts",
    "client/core-ts/package.json",
    "client/core-ts/pnpm-lock.yaml",
    "station/src/agents/runtime.ts",
    "station/src/read/runtime-view.ts",
    "station/test/fixtures/vault-vectors.json",
    "pion/station-host/host_sessions/src/runtime_compat.pion",
    "pion/station-host/host_sessions/src/plugins_door.pion",
    "pion/station-host/host_plugins/src/install.pion",
    "pion/station-host/host_plugins/src/asks.pion",
    "client/core-ts/src/titles.ts",
    "client/core-ts/src/util.ts",
    "client/core-ts/src/whitespace.ts",
    "client/core-ts/src/work.ts",
    # (the TypeScript core's plugin module request, pinned beside the Pion core's)
    "client/core-ts/src/views/plugin-module.ts",
})


# What a push to main also holds each group to: inputs its jobs read that a branch's plan leaves out (a branch's
# workflow paths do not trigger on all of them either; main's diff since its last run takes them in), each a prefix
# (ending "/") or a file. Found by test_ci_plan_pion_ui.py's reading of each job: the files it names, the actions it
# uses and the Pion packages it builds, with what they depend on.
MAIN_INPUTS: tuple[tuple[tuple[str, ...], tuple[str, ...]], ...] = (
    # (what the app's UI links itself whatever the core: its words and their JSON, and their workspaces' manifests)
    (("pion/client-core/packages/i18n/", "pion/client-core/packages/words/", "pion/base/packages/base_codec/",
      "pion/client-core/pion.toml", "pion/client-core/pion.lock", "pion/base/pion.toml", "pion/base/pion.lock"),
     ("ui_suites", "ui_win")),
    # (the manifests of the plugins' workspaces, which their packages above take their dependencies from)
    (("pion/plugin_registry/pion.toml", "pion/plugin_registry/pion.lock", "pion/plugin_sdk/pion.toml",
      "pion/plugin_sdk/pion.lock"),
     ("ui_check", "ui_suites", "host", "host_win", "ui_win", "client_core_test", "client_core_contract", "fullstack")),
    # (the full-stack journeys: run by the sharded runner, over the UI's workspace)
    (("pion/app/scripts/ci_run_sharded_tests.py", "pion/ui/pion.toml", "pion/ui/pion.lock"), ("fullstack",)),
    (("pion/station/pion.toml", "pion/station/pion.lock"), ("client_core_test", "client_core_contract", "fullstack")),
    (("pion/station-main/pion.toml", "pion/station-main/pion.lock"), ("fullstack",)),
    # (the Node of every job that builds the app or runs the cores' node tests, and scripts/native.ts, which
    # link-stillfail.sh fetches libghostty-vt with and the web build ghostty-vt.wasm)
    ((".node-version", ".github/actions/node/", "scripts/native.ts"),
     ("ui_suites", "host", "host_win", "ui_win", "client_core_test", "client_core_contract")),
    # (pion-ui-check's test of this planner reads native.ts's shell)
    (("scripts/native.ts",), ("ui_check",)),
    ((".github/ensure-win-unzip.sh",), ("host_win", "ui_win")),
    ((".github/actions/ensure-sqlite-dev/",), ("fullstack",)),
    (("scripts/with-timeout.sh",), ("client_core_test",)),
    # (the Windows host's git checkouts cache, pruned before it is saved)
    (("pion/app/scripts/prune_pion_git_cache.py",), ("host_win",)),
    # (the contract's own action, what its pnpm-workspace.yaml links, and what the live contract reads beside the API)
    ((".github/actions/setup/", "client/core-ts/pnpm-workspace.yaml", "client/core-ts/no-cssom/",
      "client/core-ts/no-default-font/", "station/src/mesh/serve.ts",
      "pion/station-host/host_sessions/src/scheduling_door.pion"),
     ("client_core_contract",)),
    # (the native shell the live contract links, `scripts/native.ts`'s `shell` part, made of these: native.ts reads
    # them by git whatever the checkout holds)
    (("client/shell/", "libs/mesh-transport/", "client/Cargo.toml", "client/Cargo.lock", "vendor/"),
     ("client_core_contract",)),
)


def plan_paths(paths: list[str], force_all: bool = False, main: bool = False) -> dict[str, bool]:
    if force_all:
        return {k: True for k in ALL_KEYS}

    out = {k: False for k in ALL_KEYS}
    for p in paths:
        # (a name as git gives it, never stripped: a space or line break in it is part of another file's name)
        if not p:
            continue

        if main:
            for inputs, groups in MAIN_INPUTS:
                if any(p.startswith(i) if i.endswith("/") else p == i for i in inputs):
                    for k in groups:
                        out[k] = True
            if p.startswith("pion/app/packages/") and p.endswith(".pion"):
                # (the app's sources: `sfreplay-audit` counts the topics they subscribe to, coverage-ledger.mjs)
                out["client_core_contract"] = True

        if p in ALL_TRIGGER_EXACT:
            return {k: True for k in ALL_KEYS}

        if p.startswith("pion/ui/packages/sf_assets_data/"):
            out["ui_check"] = True
            out["ui_suites"] = True
            out["host"] = True
            out["host_win"] = True
            out["ui_win"] = True
            out["client_core_test"] = True
        elif p.startswith("pion/app/android/"):
            out["host"] = True
        elif p == "pion/app/scripts/check-android-java.py":
            out["ui_check"] = True
            out["host"] = True
        elif p == "pion/app/scripts/test_check_android_java.py":
            out["ui_check"] = True
        elif p in (
            "pion/app/scripts/prune_pion_git_cache.py",
            "pion/app/scripts/test_prune_pion_git_cache.py",
        ):
            out["ui_check"] = True
        elif p in (
            "pion/app/scripts/ui-motion-weights.json",
            "pion/app/scripts/pages-motion-weights.json",
            "pion/app/scripts/replay-motion-weights.json",
        ):
            out["ui_check"] = True
            out["ui_suites"] = True
        elif p.startswith(("pion/ui/", "pion/app/")):
            # (the Wasm VM mini-programs run on is pion-packages' `wasm_vm`, pinned by pion/app's pion.toml and
            # pion.lock; pion/wasm_vm, its spec runner, benches and fixtures, is pion-wasm-vm.yml's alone)
            out["ui_check"] = True
            out["ui_suites"] = True
            out["host"] = True
            out["host_win"] = True
            out["ui_win"] = True
            if p.startswith(APP_RECORDINGS):
                # (the app's recordings, which `sfreplay-audit` replays through both cores in the contract job)
                out["client_core_contract"] = True
        elif p.startswith("pion/client-core/test/"):
            out["client_core_test"] = True
            out["client_core_contract"] = True
            if p == "pion/client-core/test/shell-contract-parity.test.mjs":
                out["ui_check"] = True
        elif p.startswith("pion/station/packages/sqlite_ffi/"):
            # (linked by parity_cli/sqlite_shell in client_core_test/client_core_contract and by pion/fullstack, not the app or hosts)
            out["client_core_test"] = True
            out["client_core_contract"] = True
        elif p.startswith(CLIENT_CORE_PREFIXES):
            out["ui_check"] = True
            out["host"] = True
            out["host_win"] = True
            out["client_core_test"] = True
            out["client_core_contract"] = True
            if p.startswith(APP_PLUGIN_PREFIXES):
                out["ui_suites"] = True
                out["ui_win"] = True
        elif p.startswith(SCHED_INPUTS) or p == "pion/plugin_sdk/examples/sched_vn_affinity/manifest.json":
            # (the scheduler's own workspace, and what its sched_plugin links and loads beside pion/wasm_vm, above:
            # no UI, host or contract depends on them)
            out["client_core_test"] = True
        elif p.startswith("client/hermes-host/"):
            out["ui_check"] = True
            out["host"] = True
            out["host_win"] = True
            out["ui_win"] = True
            out["client_core_contract"] = True
        elif p == "bin/stillfail.ps1" or p == ".github/test_win_warm.py":
            out["ui_check"] = True
        elif p == ".github/win-warm.py":
            out["ui_check"] = True
            out["host_win"] = True
            out["ui_win"] = True
        elif p.startswith(".github/actions/apt/"):
            out["host"] = True
        elif p.startswith(".github/actions/node/"):
            out["client_core_test"] = True
            out["client_core_contract"] = True
        elif p.startswith("client/shell/src/") or p == "client/core-ts/src/hosts/bridge.ts":
            # (the shell's ops and the TypeScript core's calls of them: pion-ui-check's three-way shell contract,
            # `pion/client-core/test/shell-contract-parity.test.mjs`, beside net_ops.pion's own core changes above)
            out["ui_check"] = True
            if p.startswith("client/core-ts/src/"):
                out["client_core_test"] = True
        elif p == "scripts/native.ts":
            out["client_core_contract"] = True
        elif p.startswith(("client/core-ts/src/", "client/i18n/")):
            out["client_core_test"] = True

        if (
            p.startswith(("pion/ui/packages/", "pion/app/packages/"))
            or p in ("pion/app/pion.toml", "pion/app/pion.lock")
            or (p.startswith(CLIENT_CORE_PREFIXES) and not p.startswith("pion/client-core/test/"))
            or p.startswith(FULLSTACK_PREFIXES)
        ):
            out["fullstack"] = True

        if p == ".node-version":
            out["client_core_test"] = True
            out["client_core_contract"] = True
        elif p.startswith(CONTRACT_PREFIXES) or p in CONTRACT_EXACT:
            out["client_core_contract"] = True

    return out


# --- A push to main ---------------------------------------------------------------------------------------------------

WORKFLOW = ".github/workflows/pion-ui.yml"
# (runs looked through for the last that was given its jobs: one a newer push cancelled while it waited never was)
MAIN_RUNS_LOOKED_AT = 5
MAIN_DEADLINE_S = 45.0

SMOKE_UI_STEPS = (
    "Run stillfail (20) + sfstorybook (32, 0 upstream-red sig gate)",
    "Run sfapp smoke + core UI craftsmanship suites (1/1)",
)
SMOKE_FULLSTACK_STEPS = (
    "Run ./.github/actions/ensure-sqlite-dev",
    "Run sffullstack (the whole stack's journeys)",
)

# Each group: the job runs GitHub names (each matrix entry its own) that must all have passed for a run to show it
# passed, each with the steps of it the group alone gates (pion-app-sfapp-smoke runs for two groups, each its own
# steps). Held to pion-ui.yml's `if:`s, matrices and steps by test_ci_plan_pion_ui.py.
GROUP_RUNS: dict[str, dict[str, tuple[str, ...]]] = {
    "ui_check": {"pion-ui-check": ()},
    "ui_suites": {
        "pion-app-sfpages": (),
        "pion-app-web-build": (),
        "pion-app-pages-test": (),
        "pion-app-sfapp-smoke": SMOKE_UI_STEPS,
        "pion-app-ui-motion (1/3)": (),
        "pion-app-ui-motion (2/3)": (),
        "pion-app-ui-motion (3/3)": (),
        "pion-app-pages-motion": (),
        "pion-app-replay-motion": (),
        "pion-app-realsize": (),
        "pion-app-replay-flows": (),
    },
    "host": {"pion-app-host-build": ()},
    "host_win": {"pion-app-host-windows": (), "pion-app-host-windows-arm64": ()},
    "ui_win": {"pion-app-ui-windows-arm64": ()},
    "client_core_test": {"pion-client-core-test": ()},
    "client_core_contract": {"pion-client-core-contract": ()},
    "fullstack": {"pion-app-sfapp-smoke": SMOKE_FULLSTACK_STEPS},
}


def job_of(run_name: str) -> str:
    """The workflow's job id of a run GitHub names (`pion-app-ui-motion (2/3)`: `pion-app-ui-motion`)."""
    return run_name.split(" (", 1)[0]


def checkouts(text: str) -> dict[str, list[str]]:
    """Each job's sparse-checkout entries: the `sparse-checkout: |` block of its checkout step, as written (held to
    PyYAML's reading of pion-ui.yml by test_ci_plan_pion_ui.py)."""
    out: dict[str, list[str]] = {}
    job = None
    block = None
    for line in text.split("\n"):
        m = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if m:
            job, block = m.group(1), None
            continue
        if block is not None:
            if line.startswith("            ") or not line.strip():
                e = line.strip()
                if e and not e.startswith("#"):
                    block.append(e.rstrip("/"))
                continue
            block = None
        if job and re.match(r"^          sparse-checkout:\s*\|\s*$", line):
            if job in out:
                raise ValueError(f"{job}: two sparse checkouts")
            block = out[job] = []
    return out


def visible(path: str, sparse: list[str] | None) -> bool:
    """Whether a cone-mode sparse checkout of these entries (actions/checkout's) holds the path: what is under an
    entry, and the files beside each directory on the way to one (the root's too). None: a whole checkout."""
    if sparse is None:
        return True
    d = path.rsplit("/", 1)[0] if "/" in path else ""
    for e in sparse:
        if path == e or path.startswith(e + "/"):
            return True
        parts = e.split("/")
        if d in ("/".join(parts[:i]) for i in range(len(parts))):
            return True
    return False


def group_evidence(api_jobs: list[dict]) -> dict[str, str | None]:
    """For each group: None where the run's every job of it (each matrix entry, each step of it the group gates)
    shows it passed, else why not. Anything missing is not a pass."""
    by_name: dict[str, list[dict]] = {}
    for a in api_jobs:
        by_name.setdefault(str(a.get("name")), []).append(a)
    out: dict[str, str | None] = {}
    for g in ALL_KEYS:
        why = None
        for run, gated in GROUP_RUNS[g].items():
            found = by_name.get(run, [])
            if len(found) != 1:
                why = f"{run}: {len(found)} jobs of that name"
                break
            a = found[0]
            steps = a.get("steps")
            if a.get("status") != "completed" or a.get("conclusion") != "success":
                why = f"{run}: {a.get('conclusion') or a.get('status')}"
            elif not isinstance(steps, list) or not steps:
                why = f"{run}: no steps listed"
            elif any(not isinstance(st, dict) or st.get("conclusion") not in ("success", "skipped") for st in steps):
                why = f"{run}: a step did not pass"
            else:
                for sname in gated:
                    hits = [st for st in steps if st.get("name") == sname]
                    if len(hits) != 1 or hits[0].get("conclusion") != "success":
                        why = f"{run}: step {sname!r} " + (str(hits[0].get("conclusion")) if len(hits) == 1 else "not found once")
                        break
            if why:
                break
        out[g] = why
    return out


def plan_main(paths: list[str], sparse: dict[str, list[str] | None],
              evidence: dict[str, str | None]) -> tuple[dict[str, bool], dict[str, str]]:
    """A push to main: what changed since the baseline run, what that run showed passing, and what no rule maps but a
    job's checkout holds (that job's groups run)."""
    for p in paths:
        if p in ALL_TRIGGER_EXACT:
            return {k: True for k in ALL_KEYS}, {k: f"changed {ascii(p)}" for k in ALL_KEYS}
    groups_of: dict[str, set[str]] = {}
    for g, runs in GROUP_RUNS.items():
        for run in runs:
            groups_of.setdefault(job_of(run), set()).add(g)
    out = {k: False for k in ALL_KEYS}
    why: dict[str, str] = {}
    for p in paths:
        if not p:
            continue
        mapped = plan_paths([p], main=True)
        for k, v in mapped.items():
            if v and not out[k]:
                out[k], why[k] = True, f"changed {ascii(p)}"
        if not any(mapped.values()):
            for job, groups in groups_of.items():
                if visible(p, sparse.get(job)):
                    for k in sorted(groups):
                        if not out[k]:
                            out[k], why[k] = True, f"{job}'s checkout holds {ascii(p)}, which no rule maps"
    for k in ALL_KEYS:
        if not out[k]:
            if evidence.get(k, "no evidence"):
                out[k], why[k] = True, f"not shown passing in the baseline: {evidence.get(k, 'no evidence')}"
            else:
                why[k] = "passed in the baseline, nothing it reads changed"
    return out, why


def _gh(api: str, path: str, token: str, deadline: float) -> dict:
    left = deadline - time.monotonic()
    if left <= 1:
        raise TimeoutError("planning deadline")
    req = urllib.request.Request(api + path, headers={
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "X-GitHub-Api-Version": "2022-11-28",
    })
    with urllib.request.urlopen(req, timeout=min(15.0, left)) as r:
        return json.load(r)


def _git(*args: str) -> bytes:
    return subprocess.run(["git", *args], check=True, capture_output=True, timeout=30).stdout


def choose_baseline(runs: list[dict], jobs_of, repo: str, run_id: int, run_number: int) -> tuple[dict | None, list[dict], list[str]]:
    """The newest earlier push of main this workflow ran that was given its jobs, with them; and those passed over.
    Only a run cancelled with no job begun (one a newer push replaced while it waited) is passed over: any other
    run is the baseline, whatever it shows (a run that failed as it started shows nothing passed, so all run). A run
    the listing says too little of to tell whether it is one raises (all run), never lets an older one stand."""
    passed: list[str] = []
    cands = []
    for r in runs:
        if not isinstance(r.get("run_number"), int) or not isinstance(r.get("id"), int):
            raise ValueError(f"a run of no number or id: {r.get('id')!r}")
        if r["id"] == run_id or r["run_number"] >= run_number:
            continue
        missing = [k for k in ("event", "head_branch", "path", "status", "conclusion", "head_sha") if not r.get(k)]
        if not (r.get("head_repository") or {}).get("full_name"):
            missing.append("head_repository")
        if missing:
            raise ValueError(f"run {r['id']} says no {', '.join(missing)}")
        if (r["event"] != "push" or r["head_branch"] != "main" or r["path"].split("@")[0] != WORKFLOW
                or r["head_repository"]["full_name"] != repo):
            continue
        if r["status"] != "completed":
            raise ValueError(f"run {r['id']} is {r['status']!r}")
        cands.append(r)
    cands.sort(key=lambda r: r["run_number"], reverse=True)
    for r in cands[:MAIN_RUNS_LOOKED_AT]:
        api_jobs = jobs_of(r["id"])
        if r["conclusion"] == "cancelled" and not any(a.get("steps") or a.get("started_at") for a in api_jobs):
            passed.append(f"run {r['id']}: cancelled before any job began")
            continue
        return r, api_jobs, passed
    return None, [], passed


def main_push(workflow_path: str, log) -> dict[str, bool]:
    """Plans this push to main (the environment GitHub gives a job, git at HEAD with main's history), else all."""
    deadline = time.monotonic() + MAIN_DEADLINE_S
    env = os.environ
    all_true = {k: True for k in ALL_KEYS}
    if env.get("GITHUB_RUN_ATTEMPT") != "1":
        log(f"attempt {env.get('GITHUB_RUN_ATTEMPT')!r} of this run: all")
        return all_true
    head = _git("rev-parse", "HEAD").decode().strip()
    if head != env.get("GITHUB_SHA"):
        log(f"HEAD {head} is not GITHUB_SHA {env.get('GITHUB_SHA')!r}: all")
        return all_true
    with open(workflow_path, encoding="utf-8") as f:
        sparse: dict[str, list[str] | None] = dict(checkouts(f.read()))
    repo, token = env["GITHUB_REPOSITORY"], env["GITHUB_TOKEN"]
    api = env.get("GITHUB_API_URL", "https://api.github.com")
    run_id, run_number = int(env["GITHUB_RUN_ID"]), int(env["GITHUB_RUN_NUMBER"])
    listing = _gh(api, f"/repos/{repo}/actions/workflows/pion-ui.yml/runs?branch=main&event=push"
                  f"&exclude_pull_requests=true&per_page=20", token, deadline)

    def jobs_of(rid: int) -> list[dict]:
        got = _gh(api, f"/repos/{repo}/actions/runs/{rid}/jobs?filter=latest&per_page=100", token, deadline)
        jobs = got.get("jobs")
        if not isinstance(jobs, list) or got.get("total_count") != len(jobs):
            raise ValueError(f"run {rid}: its jobs are not listed whole")
        return jobs

    base, api_jobs, passed = choose_baseline(listing.get("workflow_runs") or [], jobs_of, repo, run_id, run_number)
    for x in passed:
        log(f"passed over {x}")
    if base is None:
        log("no earlier run of main given its jobs: all")
        return all_true
    sha = str(base.get("head_sha") or "")
    log(f"baseline: run {base['id']} (#{base['run_number']}, attempt {base.get('run_attempt')!r}, "
        f"{base.get('conclusion')!r}) at {sha!r}")
    if not re.fullmatch(r"[0-9a-f]{40}", sha) or sha == head:
        log("baseline's commit is not an earlier one: all")
        return all_true
    try:
        _git("merge-base", "--is-ancestor", sha, "HEAD")
    except subprocess.CalledProcessError:
        log("baseline's commit is not an ancestor of this one: all")
        return all_true
    raw = _git("diff", "--no-renames", "--name-only", "-z", sha, "HEAD")
    paths = [x.decode("utf-8", errors="surrogateescape") for x in raw.split(b"\0") if x]
    log(f"{len(paths)} files changed since the baseline")
    if base.get("run_attempt") != 1:
        evidence = {k: f"baseline run attempt {base.get('run_attempt')!r}" for k in ALL_KEYS}
    else:
        evidence = group_evidence(api_jobs)
    out, why = plan_main(paths, sparse, evidence)
    for k in ALL_KEYS:
        log(f"{k}: {'run' if out[k] else 'skip'} ({why[k]})")
    return out


def read_paths_from_stream(nul: bool) -> list[str]:
    if nul:
        raw = sys.stdin.buffer.read()
        return [part.decode("utf-8", errors="surrogateescape") for part in raw.split(b"\0") if part]
    return sys.stdin.read().splitlines()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true", help="Enable all jobs (fail-open / main / dispatch / call)")
    ap.add_argument("--nul", action="store_true", help="Read NUL-delimited paths from stdin (git diff --no-renames --name-only -z)")
    ap.add_argument("--main", action="store_true", help="Plan a push to main against its last run (GitHub's job environment)")
    ap.add_argument("--shadow", action="store_true", help="With --main: log the plan, run everything")
    ap.add_argument("--workflow", default=WORKFLOW)
    args = ap.parse_args(argv)

    if args.main:
        def log(msg: str) -> None:
            print(msg, file=sys.stderr, flush=True)
        try:
            res = main_push(args.workflow, log)
        except Exception as e:  # (nothing it could not read may skip a check: everything runs)
            log(f"main plan failed ({type(e).__name__}: {e}): all")
            res = {k: True for k in ALL_KEYS}
        if args.shadow:
            log("shadow: " + " ".join(f"{k}={'true' if res[k] else 'false'}" for k in ALL_KEYS) + "; running all")
            res = {k: True for k in ALL_KEYS}
        for k in ALL_KEYS:
            print(f"{k}={'true' if res[k] else 'false'}")
        return 0

    paths = [] if args.all else read_paths_from_stream(args.nul)
    res = plan_paths(paths, force_all=args.all)
    for k in ALL_KEYS:
        print(f"{k}={'true' if res[k] else 'false'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
