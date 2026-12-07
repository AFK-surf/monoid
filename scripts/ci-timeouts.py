#!/usr/bin/env python3
# Every job of every workflow (.github/workflows/*.yml) that runs on a runner says how long it may take, and that is 5
# minutes at most (2026-10-31, as asked: the aim is 3; 10 since 2026-10-22). Pion workflows in PION_WORKFLOWS are
# capped at PION_LIMIT = 3 minutes AND capped on total declared runner slots in MAX_PION_WORKFLOW_SLOTS (with dynamic
# matrices bounded in DYNAMIC_SLOTS) so teams stay under 3 minutes by speeding up builds/tests rather than splitting
# more VMs that saturate org runner queues.
#
# A job stuck on something (a flow waiting on what never comes, a simulator, a lock) fails within 5 minutes instead of
# holding its PR for 10, or for GitHub's default of 6 hours. A job that needs longer is to be made faster, not given
# longer (2026-10-22: mbui-ios hung 25 minutes on a PR). Only those in LONGER may exceed 5, up to their listed limits:
# runs of the day's or by hand, which hold no push back, and two not yet made faster. A job whose own runs differ says
# `${{ github.event_name == 'push' && A || B }}`: A for a push (5 at most), B for the others (its LONGER); or
# `!= 'schedule'`: A for all but the day's run (a push's, the merge queue's). A job that calls a workflow (`uses:`) is
# that workflow's jobs, checked there. Prints each violation and fails.
import glob, json, os, re, sys, tempfile

LIMIT = 5
PION_LIMIT = 3
PION_WORKFLOWS = frozenset({
    "pion-station.yml",
    "pion-station-main.yml",
    "pion-ui.yml",
    "pion-updater.yml",
    "pion-tui.yml",
    "pion-plugin-sdk.yml",
    "pion-plugin-registry.yml",
    "pion-wasm-vm.yml",
})
# Explicit upper bound for every dynamic matrix (`fromJSON(...)`) inside PION_WORKFLOWS.
# Any dynamic matrix job in a Pion workflow not listed here fails CI so slot caps cannot be bypassed.
DYNAMIC_SLOTS = {
    ("pion-station.yml", "gate-natives"): 2,          # mesh, other
    ("pion-station-main.yml", "station-host-portable"): 2,  # linux-x64, linux-arm64
}
# Hard ceiling on total runner slots (static jobs + static matrix entries + DYNAMIC_SLOTS bounds) per Pion workflow.
# Numbers may only fall: optimize or consolidate within 3 minutes instead of splitting more VMs.
MAX_PION_WORKFLOW_SLOTS = {
    "pion-plugin-registry.yml": 1,
    "pion-plugin-sdk.yml": 1,
    "pion-tui.yml": 1,
    "pion-wasm-vm.yml": 1,
    "pion-updater.yml": 3,
    "pion-station.yml": 10,       # 8 static + 2 dynamic (gate-natives)
    "pion-station-main.yml": 21,  # 19 static + 2 dynamic (station-host-portable)
    "pion-ui.yml": 19,            # 15 Linux work (ui-motion 4->3) + 1 branch plan + 3 Windows
}
# (workflow, job): minutes. prebuild's Windows shell (cold builds around
# 540 s, repeatedly cancelled at 10 minutes across three branches on 2026-11-20; 15 minutes approved by the user), and
# TestFlight's release (330-550 s), still to be made faster; the stable Windows app's, from a later commit's cached build
# when the day before's main has none (2026-11-11: 3m44s, monoid's pack after it) and
# its Android app's with monoid's after it (2026-11-11: cut at 5); the stable station's three platforms, built and signed
# on a shared Mac (2026-11-13: cut at 5 twice on mini1-2, 3m48s on mini1-3); the stable Mac app's, its build and notary with no warm build
# (2026-11-12: 4m59s; 2026-11-13: cut at 5); the side run's station part, its simulators one at a time; the iOS app's of
# a run by hand or the day's, the Linux packages' too, and the Mac and Windows apps' builds of a run by hand, compiling
# what main's store has none of whole (2026-11-13: cut at 5 after mbui moved), and Windows on ARM64's app as the x64
# one's (its builds of a run by hand, its beta's and stable's: a store of its own, with none of its units at first)
LONGER = {
    ("preview.yml", "windows"): 10,
    ("preview.yml", "windows-arm64"): 10,
    ("preview.yml", "ios"): 10,
    ("pipeline.yml", "desktop-build"): 10,
    ("pipeline.yml", "desktop-win"): 10,
    ("pipeline.yml", "desktop-win-arm64"): 10,
    ("preview.yml", "linux"): 10,
    ("prebuild.yml", "build"): 15,
    # Background cache warmer (daily schedule, manual dispatch, and main lockfile/toolchain pushes; blocks no PR/merge).
    ("native-cargo-cache.yml", "warm"): 10,
    ("rules.yml", "tools"): 10,
    ("prebuild.yml", "again"): 10,
    ("mbui-testflight.yml", "release"): 10,
    ("side.yml", "side"): 10,
    ("side.yml", "side-mac"): 10,
    ("stable.yml", "desktop-win"): 10,
    ("stable.yml", "desktop-win-arm64"): 10,
    ("stable.yml", "android"): 10,
    ("stable.yml", "desktop-build"): 10,
    ("stable.yml", "desktop"): 10,
}


def job_declared_slots(lines: list[str]) -> tuple[int, bool]:
    """Return `(slots, has_dynamic_matrix)` for a single job block (1 if no static matrix)."""
    in_strategy = False
    in_matrix = False
    has_dynamic = False
    axis_indent = None
    cur_axis = None
    item_indent = None
    base_axes: dict[str, int] = {}
    include_count = 0
    for raw in lines:
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(raw) - len(raw.lstrip(" "))
        if indent <= 4:
            key_only = stripped.split("#", 1)[0].strip()
            in_strategy = key_only == "strategy:"
            in_matrix = False
            cur_axis = None
            axis_indent = None
            item_indent = None
            continue
        if not in_strategy:
            continue
        if indent <= 6:
            key_only = stripped.split("#", 1)[0].strip()
            if key_only.startswith("matrix:"):
                rest = key_only[len("matrix:"):].strip()
                if "${{" in rest:
                    has_dynamic = True
                    in_matrix = False
                else:
                    in_matrix = True
            else:
                in_matrix = False
            cur_axis = None
            axis_indent = None
            item_indent = None
            continue
        if not in_matrix:
            continue
        if axis_indent is None:
            axis_indent = indent
        if cur_axis is not None and indent >= axis_indent and stripped.startswith("- "):
            if item_indent is None:
                item_indent = indent
            if indent == item_indent:
                if cur_axis == "include":
                    include_count += 1
                else:
                    base_axes[cur_axis] = base_axes.get(cur_axis, 0) + 1
            continue
        if indent == axis_indent:
            cur_axis = None
            item_indent = None
            m = re.match(r"^([A-Za-z0-9_-]+):\s*(.*)$", stripped)
            if not m:
                continue
            key, val = m.group(1), m.group(2).strip()
            if "#" in val and not val.startswith("["):
                val = val.split("#", 1)[0].strip()
            elif val.startswith("[") and "]" in val:
                val = val[: val.rfind("]") + 1].strip()
            if key == "exclude":
                continue
            if "${{" in val:
                has_dynamic = True
                continue
            if key == "include":
                cur_axis = "include"
                if val.startswith("[") and val.endswith("]"):
                    try:
                        parsed = json.loads(val)
                        if isinstance(parsed, list):
                            include_count += len(parsed)
                    except Exception:
                        pass
                    cur_axis = None
                continue
            if val.startswith("[") and val.endswith("]"):
                try:
                    parsed = json.loads(val)
                    if isinstance(parsed, list) and parsed:
                        base_axes[key] = len(parsed)
                except Exception:
                    items = [x for x in val[1:-1].split(",") if x.strip()]
                    if items:
                        base_axes[key] = len(items)
            elif not val:
                cur_axis = key
                base_axes.setdefault(key, 0)
    product = 1
    has_base = False
    for cnt in base_axes.values():
        if cnt > 0:
            product *= cnt
            has_base = True
    if has_base:
        return product, has_dynamic
    if include_count > 0:
        return include_count, has_dynamic
    return 1, has_dynamic


def check_workflow_file(path: str, root_dir: str) -> list[str]:
    bad: list[str] = []
    name = os.path.relpath(path, root_dir)
    wf = os.path.basename(path)
    jobs, job, in_jobs = [], None, False
    with open(path, encoding="utf-8") as fh:
        for n, line in enumerate(fh, 1):
            # (a job's or a step's minutes are whole: GitHub's runner takes a step's 3.8, 3.5, 3.4 or 3.2 as 3, cutting it
            # up to 48 s early (preview.yml's ios 43924444930, 2026-11-16). A step that must end to the second runs its
            # command under scripts/with-timeout.sh)
            m = re.match(r"^\s*timeout-minutes:\s*(.+?)\s*$", line)
            if m and re.search(r"\d\.\d", m.group(1)):
                bad.append(f"{name}:{n}: timeout-minutes {m.group(1)}: whole minutes only (scripts/with-timeout.sh for seconds)")
            if re.match(r"^jobs:\s*$", line):
                in_jobs = True
                continue
            if in_jobs and re.match(r"^\S", line):
                in_jobs = False
            if not in_jobs:
                continue
            m = re.match(r"^  ([A-Za-z0-9_-]+):\s*(#.*)?$", line)
            if m:
                job = {"name": m.group(1), "timeout": None, "runs": False, "lines": []}
                jobs.append(job)
                continue
            if job is None:
                continue
            job["lines"].append(line)
            m = re.match(r"^    timeout-minutes:\s*(.+?)\s*$", line)
            if m:
                job["timeout"] = m.group(1)
            if re.match(r"^    runs-on:", line):
                job["runs"] = True
    if wf.startswith("pion-") and wf not in PION_WORKFLOWS:
        bad.append(f"{name}: new pion-* workflow must be registered in PION_WORKFLOWS and MAX_PION_WORKFLOW_SLOTS")
    total_slots = 0
    for j in jobs:
        if not j["runs"]:
            continue
        static_slots, has_dynamic = job_declared_slots(j["lines"])
        if wf in PION_WORKFLOWS:
            if has_dynamic:
                dyn_cap = DYNAMIC_SLOTS.get((wf, j["name"]))
                if dyn_cap is None:
                    bad.append(
                        f"{name}: {j['name']}: dynamic matrix must declare its upper bound in DYNAMIC_SLOTS"
                    )
                else:
                    total_slots += max(static_slots, dyn_cap)
            else:
                total_slots += static_slots
        t = j["timeout"]
        base_limit = PION_LIMIT if wf in PION_WORKFLOWS else LIMIT
        most = LONGER.get((wf, j["name"]), base_limit)
        m = re.match(r"^\$\{\{ *github\.event_name *(?:== *'push'|!= *'schedule') *&& *(\d+) *\|\| *(\d+) *\}\}$", t or "")
        if t is None:
            bad.append(f"{name}: {j['name']}: no timeout-minutes")
        elif m:
            if int(m.group(1)) > base_limit or int(m.group(2)) > most:
                bad.append(f"{name}: {j['name']}: timeout-minutes {t} (a push's at most {base_limit}, the others' {most})")
        elif not t.isdigit() or int(t) > most:
            bad.append(f"{name}: {j['name']}: timeout-minutes {t} (at most {most})")
    if wf in PION_WORKFLOWS:
        cap = MAX_PION_WORKFLOW_SLOTS.get(wf)
        if cap is None:
            bad.append(f"{name}: missing MAX_PION_WORKFLOW_SLOTS entry for {wf}")
        elif total_slots > cap:
            bad.append(
                f"{name}: {total_slots} declared runner slots exceeds MAX_PION_WORKFLOW_SLOTS cap {cap} "
                f"(optimize or consolidate within {PION_LIMIT}m instead of splitting more VMs)"
            )
    return bad


def self_test() -> int:
    assert PION_LIMIT == 3, f"expected PION_LIMIT == 3, got {PION_LIMIT}"
    with tempfile.TemporaryDirectory(prefix="ci-timeouts-selftest-") as tmp:
        wf_dir = os.path.join(tmp, ".github", "workflows")
        os.makedirs(wf_dir, exist_ok=True)

        # 1. Static matrix exceeding cap must fail.
        over = os.path.join(wf_dir, "pion-tui.yml")
        with open(over, "w", encoding="utf-8") as fh:
            fh.write(
                "jobs:\n"
                "  a:\n"
                "    runs-on: ubuntu-24.04\n"
                "    timeout-minutes: 3\n"
                "    strategy:\n"
                "      matrix:\n"
                '        shard: ["1/2", "2/2"]\n'
            )
        errs = check_workflow_file(over, tmp)
        assert any("exceeds MAX_PION_WORKFLOW_SLOTS cap 1" in e for e in errs), errs

        # 2. Unregistered pion-*.yml workflow must fail.
        extra = os.path.join(wf_dir, "pion-extra.yml")
        with open(extra, "w", encoding="utf-8") as fh:
            fh.write("jobs:\n  a:\n    runs-on: ubuntu-24.04\n    timeout-minutes: 3\n")
        errs = check_workflow_file(extra, tmp)
        assert any("must be registered in PION_WORKFLOWS" in e for e in errs), errs

        # 3. Undeclared dynamic matrix inside PION_WORKFLOWS must fail (no bypass via fromJSON).
        dyn = os.path.join(wf_dir, "pion-wasm-vm.yml")
        with open(dyn, "w", encoding="utf-8") as fh:
            fh.write(
                "jobs:\n"
                "  sneaky:\n"
                "    runs-on: ubuntu-24.04\n"
                "    timeout-minutes: 3\n"
                "    strategy:\n"
                "      matrix:\n"
                "        shard: ${{ fromJSON(needs.plan.outputs.shards) }}\n"
            )
        errs = check_workflow_file(dyn, tmp)
        assert any("dynamic matrix must declare its upper bound in DYNAMIC_SLOTS" in e for e in errs), errs

        # 4. Declared dynamic matrix counts its DYNAMIC_SLOTS bound against MAX_PION_WORKFLOW_SLOTS.
        dyn_ok = os.path.join(wf_dir, "pion-station.yml")
        with open(dyn_ok, "w", encoding="utf-8") as fh:
            fh.write(
                "jobs:\n"
                "  gate-natives:\n"
                "    runs-on: ubuntu-24.04\n"
                "    timeout-minutes: 3\n"
                "    strategy:\n"
                "      matrix: ${{ fromJSON(needs.pion-unit.outputs.gate_natives_matrix) }}\n"
            )
        assert check_workflow_file(dyn_ok, tmp) == []

        # 5. Block-sequence include matrix counts exact entries.
        slots, is_dyn = job_declared_slots([
            "    strategy:\n",
            "      matrix:\n",
            "        include:\n",
            "          - shard: a\n",
            "            mode: x\n",
            "          - shard: b\n",
        ])
        assert (slots, is_dyn) == (2, False), (slots, is_dyn)
    return 0


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if args == ["--self-test"]:
        return self_test()
    root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
    bad: list[str] = []
    for path in sorted(glob.glob(os.path.join(root, ".github/workflows/*.yml"))):
        bad.extend(check_workflow_file(path, root))
    for b in bad:
        print(b)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
