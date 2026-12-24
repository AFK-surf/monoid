#!/usr/bin/env python3
"""Plan the TruffleHog scan range for `.github/workflows/security-checks.yml`.

Runs daily incremental scans (`--since-commit`) from the latest completed `main`
scheduled or manual run whose `Secret Scan` job and exact versioned TruffleHog
step succeeded. Falls back fail-closed to a full-history scan whenever
`FULL_HISTORY=true`, the TruffleHog version changed, the candidate SHA is not an
ancestor of `HEAD_SHA`, no matching green run exists in the bounded lookback,
or any GitHub API / validation error occurs. Skips scanning when the latest
matching green run already verified `HEAD_SHA` (avoiding the action's
`BASE == HEAD` error exit).

Environment variables:
  GH_TOKEN            GitHub token for read-only Actions API requests
  GH_REPO             Repository in `owner/repo` form
  HEAD_SHA            40-char lowercase hex commit SHA being scanned
  TRUFFLEHOG_VERSION  Pinned TruffleHog CLI version (e.g. `3.100.1`)
  FULL_HISTORY        `"true"` to force a full-history scan (else incremental)
  CURRENT_RUN_ID      Optional current workflow run ID to skip
  GITHUB_OUTPUT       Optional path to write `mode`, `base`, `head`, `reason`
  GITHUB_API_URL      Optional API base URL (default `https://api.github.com`)

Usage:
  python3 scripts/secret-scan-plan.py
  python3 scripts/secret-scan-plan.py --self-test
"""
from __future__ import annotations

from datetime import datetime, timezone
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from typing import Any, Callable
import urllib.error
import urllib.request

WORKFLOW_FILE = "security-checks.yml"
JOB_NAME = "Secret Scan"
STEP_PREFIX = "TruffleHog verified secret scan"
ALLOWED_EVENTS = frozenset({"schedule", "workflow_dispatch"})
RUNS_PER_PAGE = 30
JOBS_PER_PAGE = 30
MAX_RUNS_TO_CHECK = 15
REQUEST_TIMEOUT_S = 15.0

SHA_RE = re.compile(r"[0-9a-f]{40}")
REPO_RE = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
VERSION_RE = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?")
TRUFFLEHOG_USES_RE = re.compile(
    r"^trufflesecurity/trufflehog@([0-9a-f]{40})\s+#\s*v([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?)$"
)


def expected_step_name(version: str) -> str:
    return f"{STEP_PREFIX} ({version})"


def _parse_iso_epoch(raw: object) -> float | None:
    if not isinstance(raw, str) or not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except ValueError:
        return None


def _default_get_json(url: str, token: str, timeout: float = REQUEST_TIMEOUT_S) -> Any:
    req = urllib.request.Request(
        url,
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "X-GitHub-Api-Version": "2022-11-28",
        },
        method="GET",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.load(resp)


def _default_is_ancestor(candidate_sha: str, head_sha: str) -> bool:
    if not SHA_RE.fullmatch(candidate_sha) or not SHA_RE.fullmatch(head_sha):
        return False
    try:
        res = subprocess.run(
            ["git", "merge-base", "--is-ancestor", candidate_sha, head_sha],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return res.returncode == 0


def _result(mode: str, base: str, head: str, reason: str) -> dict[str, str]:
    for key, value in (("mode", mode), ("base", base), ("head", head), ("reason", reason)):
        if "\n" in value or "\r" in value:
            raise ValueError(f"Output {key} must be single-line")
    return {"mode": mode, "base": base, "head": head, "reason": reason}


def _full(reason: str) -> dict[str, str]:
    return _result("full", "", "", reason)


def _has_green_step(jobs: list[Any], target_step: str) -> bool:
    for job in jobs:
        if not isinstance(job, dict):
            continue
        if job.get("name") != JOB_NAME:
            continue
        if "status" in job and job.get("status") != "completed":
            continue
        if job.get("conclusion") != "success":
            continue
        steps = job.get("steps")
        if not isinstance(steps, list):
            continue
        for step in steps:
            if (
                isinstance(step, dict)
                and step.get("name") == target_step
                and step.get("conclusion") == "success"
            ):
                return True
    return False


def _order_runs(runs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    epochs = [_parse_iso_epoch(run.get("created_at")) for run in runs]
    if epochs and all(e is not None for e in epochs):
        paired = sorted(zip(epochs, runs), key=lambda item: -item[0])  # type: ignore[operator]
        return [run for _, run in paired]
    return runs


def plan_scan(
    env: dict[str, str],
    *,
    get_json_fn: Callable[[str, str], Any] = _default_get_json,
    is_ancestor_fn: Callable[[str, str], bool] = _default_is_ancestor,
    log: Callable[[str], None] = print,
) -> dict[str, str]:
    full_history = env.get("FULL_HISTORY", "").strip().lower()
    if full_history == "true":
        log("secret-scan-plan: FULL_HISTORY=true; running full-history scan")
        return _full("manual_full_history")

    token = env.get("GH_TOKEN", "").strip()
    if not token:
        log("secret-scan-plan: GH_TOKEN is missing; failing closed to full-history scan")
        return _full("missing_token")

    repo = env.get("GH_REPO", "").strip()
    if not REPO_RE.fullmatch(repo):
        log(f"secret-scan-plan: invalid GH_REPO {repo!r}; failing closed to full-history scan")
        return _full("invalid_repo")

    head_sha = env.get("HEAD_SHA", "").strip()
    if not SHA_RE.fullmatch(head_sha):
        log(f"secret-scan-plan: invalid HEAD_SHA {head_sha!r}; failing closed to full-history scan")
        return _full("invalid_head_sha")

    version = env.get("TRUFFLEHOG_VERSION", "").strip()
    if not VERSION_RE.fullmatch(version):
        log(f"secret-scan-plan: invalid TRUFFLEHOG_VERSION {version!r}; failing closed to full-history scan")
        return _full("invalid_trufflehog_version")

    raw_run_id = env.get("CURRENT_RUN_ID", "").strip()
    current_run_id: int | None = None
    if raw_run_id:
        if not raw_run_id.isascii() or not raw_run_id.isdigit():
            log(f"secret-scan-plan: invalid CURRENT_RUN_ID {raw_run_id!r}; failing closed to full-history scan")
            return _full("invalid_current_run_id")
        current_run_id = int(raw_run_id)

    api_url = env.get("GITHUB_API_URL", "https://api.github.com").strip().rstrip("/")
    runs_url = (
        f"{api_url}/repos/{repo}/actions/workflows/{WORKFLOW_FILE}/runs"
        f"?branch=main&status=completed&per_page={RUNS_PER_PAGE}"
    )
    try:
        runs_payload = get_json_fn(runs_url, token)
    except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError, RuntimeError) as exc:
        log(f"secret-scan-plan: failed to list workflow runs ({type(exc).__name__}: {exc}); failing closed to full")
        return _full("api_error_list_runs")

    if not isinstance(runs_payload, dict) or not isinstance(runs_payload.get("workflow_runs"), list):
        log("secret-scan-plan: malformed workflow runs payload; failing closed to full-history scan")
        return _full("invalid_runs_response")

    eligible: list[dict[str, Any]] = []
    for run in runs_payload["workflow_runs"]:
        if not isinstance(run, dict):
            continue
        run_id = run.get("id")
        if type(run_id) is not int:
            continue
        if current_run_id is not None and run_id == current_run_id:
            continue
        if run.get("head_branch") != "main":
            continue
        if run.get("event") not in ALLOWED_EVENTS:
            continue
        if "status" in run and run.get("status") != "completed":
            continue
        eligible.append(run)

    target_step = expected_step_name(version)
    checked = _order_runs(eligible)[:MAX_RUNS_TO_CHECK]
    for run in checked:
        run_id = run["id"]
        jobs_url = f"{api_url}/repos/{repo}/actions/runs/{run_id}/jobs?per_page={JOBS_PER_PAGE}"
        try:
            jobs_payload = get_json_fn(jobs_url, token)
        except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError, RuntimeError) as exc:
            log(
                f"secret-scan-plan: failed to list jobs for run {run_id} "
                f"({type(exc).__name__}: {exc}); failing closed to full"
            )
            return _full("api_error_list_jobs")

        if not isinstance(jobs_payload, dict) or not isinstance(jobs_payload.get("jobs"), list):
            log(f"secret-scan-plan: malformed jobs payload for run {run_id}; failing closed to full-history scan")
            return _full("invalid_jobs_response")

        if not _has_green_step(jobs_payload["jobs"], target_step):
            continue

        candidate_sha = run.get("head_sha")
        if not isinstance(candidate_sha, str) or not SHA_RE.fullmatch(candidate_sha):
            log(
                f"secret-scan-plan: run {run_id} has invalid head_sha {candidate_sha!r}; "
                "failing closed to full-history scan"
            )
            return _full("invalid_candidate_sha")

        if not is_ancestor_fn(candidate_sha, head_sha):
            log(
                f"secret-scan-plan: candidate {candidate_sha} from run {run_id} is not an ancestor "
                f"of {head_sha}; failing closed to full-history scan"
            )
            return _full("candidate_not_ancestor")

        if candidate_sha == head_sha:
            log(f"secret-scan-plan: run {run_id} already verified {head_sha} with {target_step}; skipping scan")
            return _result("skip", candidate_sha, candidate_sha, "already_verified")

        log(
            f"secret-scan-plan: incremental scan {candidate_sha}..{head_sha} "
            f"(from run {run_id}, {target_step})"
        )
        return _result("incremental", candidate_sha, head_sha, "since_last_green_scan")

    log(
        f"secret-scan-plan: no green {JOB_NAME!r} with step {target_step!r} in "
        f"{len(checked)} checked run(s); running full-history scan"
    )
    return _full("no_matching_green_scan")


def _write_github_output(path: str, result: dict[str, str]) -> None:
    with open(path, "a", encoding="utf-8") as fh:
        for key in ("mode", "base", "head", "reason"):
            fh.write(f"{key}={result[key]}\n")


def _strip_comment(raw: str) -> str:
    quote: str | None = None
    i = 0
    while i < len(raw):
        ch = raw[i]
        if quote:
            if quote == '"' and ch == "\\" and i + 1 < len(raw):
                i += 2
                continue
            if quote == "'" and ch == "'" and i + 1 < len(raw) and raw[i + 1] == "'":
                i += 2
                continue
            if ch == quote:
                quote = None
        else:
            if ch in ('"', "'"):
                quote = ch
            elif ch == "#" and (i == 0 or raw[i - 1].isspace()):
                return raw[:i].rstrip()
        i += 1
    return raw.rstrip()


def _unquote(value: str) -> str:
    v = value.strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in ('"', "'"):
        inner = v[1:-1]
        if v[0] == "'":
            return inner.replace("''", "'")
        return inner
    return v


def _parse_secret_scan_workflow(text: str) -> dict[str, Any]:
    lines = text.splitlines()
    parsed: dict[str, Any] = {
        "full_history": {},
        "secret_scan_timeout": None,
        "secret_scan_permissions": {},
        "secret_scan_env": {},
        "steps": [],
    }
    section = ""
    on_sub = ""
    in_inputs = False
    in_full_history = False
    job = ""
    job_sub = ""
    current_step: dict[str, Any] | None = None
    step_sub = ""

    for raw_line in lines:
        stripped = _strip_comment(raw_line)
        if not stripped.strip():
            continue
        indent = len(raw_line) - len(raw_line.lstrip(" "))

        if indent == 0:
            key = stripped.strip().rstrip(":")
            section = key if stripped.strip().endswith(":") else ""
            on_sub = ""
            in_inputs = False
            in_full_history = False
            job = ""
            job_sub = ""
            current_step = None
            step_sub = ""
            continue

        if section == "on":
            if indent == 2 and stripped.strip().endswith(":"):
                on_sub = stripped.strip().rstrip(":")
                in_inputs = False
                in_full_history = False
                continue
            if on_sub == "workflow_dispatch":
                if indent == 4:
                    in_inputs = stripped.strip() == "inputs:"
                    in_full_history = False
                    continue
                if in_inputs and indent == 6 and stripped.strip() == "full_history:":
                    in_full_history = True
                    continue
                if in_inputs and indent <= 6 and stripped.strip().endswith(":"):
                    in_full_history = False
                    continue
                if in_full_history and indent == 8 and ":" in stripped:
                    k, v = stripped.strip().split(":", 1)
                    parsed["full_history"][k.strip()] = _unquote(v)
            continue

        if section == "jobs":
            if indent == 2 and stripped.strip().endswith(":"):
                job = stripped.strip().rstrip(":")
                job_sub = ""
                current_step = None
                step_sub = ""
                continue
            if job != "secret-scan":
                continue
            if indent == 4:
                current_step = None
                step_sub = ""
                content = stripped.strip()
                if content.endswith(":"):
                    job_sub = content[:-1].strip()
                elif ":" in content:
                    k, v = content.split(":", 1)
                    job_sub = ""
                    if k.strip() == "timeout-minutes":
                        parsed["secret_scan_timeout"] = _unquote(v)
                continue
            if job_sub == "permissions" and indent == 6 and ":" in stripped:
                k, v = stripped.strip().split(":", 1)
                parsed["secret_scan_permissions"][k.strip()] = _unquote(v)
                continue
            if job_sub == "env" and indent == 6 and ":" in stripped:
                k, v = stripped.strip().split(":", 1)
                parsed["secret_scan_env"][k.strip()] = _unquote(v)
                continue
            if job_sub == "steps":
                if indent == 6 and raw_line.lstrip(" ").startswith("- "):
                    current_step = {"fields": {}, "with": {}, "env": {}, "uses_raw": ""}
                    parsed["steps"].append(current_step)
                    step_sub = ""
                    rest_raw = raw_line.lstrip(" ")[2:]
                    rest = _strip_comment(rest_raw)
                    if ":" in rest:
                        k, v = rest.split(":", 1)
                        k = k.strip()
                        current_step["fields"][k] = _unquote(v)
                        if k == "uses":
                            current_step["uses_raw"] = rest_raw.split(":", 1)[1].strip()
                    continue
                if current_step is None:
                    continue
                if indent == 8:
                    content = stripped.strip()
                    if content.endswith(":"):
                        step_sub = content[:-1].strip()
                    elif ":" in content:
                        step_sub = ""
                        k, v = content.split(":", 1)
                        k = k.strip()
                        current_step["fields"][k] = _unquote(v)
                        if k == "uses":
                            current_step["uses_raw"] = raw_line.strip().split(":", 1)[1].strip()
                    continue
                if indent == 10 and step_sub in ("with", "env") and ":" in stripped:
                    k, v = stripped.strip().split(":", 1)
                    current_step[step_sub][k.strip()] = _unquote(v)
    return parsed


def check_workflow_consistency(text: str) -> list[str]:
    """Validate that `security-checks.yml` stays in sync across all version and guard fields."""
    errors: list[str] = []
    wf = _parse_secret_scan_workflow(text)

    fh = wf["full_history"]
    if fh.get("type") != "boolean" or fh.get("default") != "false":
        errors.append(
            "workflow_dispatch.inputs.full_history must declare type: boolean and default: false"
        )

    if wf["secret_scan_timeout"] != "15":
        errors.append(f"secret-scan timeout-minutes must be 15, got {wf['secret_scan_timeout']!r}")

    perms = wf["secret_scan_permissions"]
    if perms.get("actions") != "read" or perms.get("contents") != "read":
        errors.append(
            f"secret-scan permissions must include actions: read and contents: read, got {perms!r}"
        )

    env_version = wf["secret_scan_env"].get("TRUFFLEHOG_VERSION", "")
    if not VERSION_RE.fullmatch(env_version):
        errors.append(f"secret-scan env.TRUFFLEHOG_VERSION is missing or invalid: {env_version!r}")

    steps: list[dict[str, Any]] = wf["steps"]
    checkout = next(
        (s for s in steps if s["fields"].get("uses", "").startswith("actions/checkout@")),
        None,
    )
    if checkout is None:
        errors.append("secret-scan is missing actions/checkout step")
    else:
        if checkout["with"].get("fetch-depth") != "0":
            errors.append("secret-scan checkout must keep fetch-depth: 0")
        if checkout["with"].get("persist-credentials") != "false":
            errors.append("secret-scan checkout must set persist-credentials: false")

    plan = next((s for s in steps if s["fields"].get("id") == "plan"), None)
    if plan is None:
        errors.append("secret-scan is missing id: plan step")
    else:
        if plan["fields"].get("run") != "python3 scripts/secret-scan-plan.py":
            errors.append("secret-scan plan step must run python3 scripts/secret-scan-plan.py")
        for key in (
            "GH_TOKEN",
            "GH_REPO",
            "HEAD_SHA",
            "TRUFFLEHOG_VERSION",
            "FULL_HISTORY",
            "CURRENT_RUN_ID",
        ):
            if not plan["env"].get(key):
                errors.append(f"secret-scan plan step is missing env.{key}")

    hog_steps = [s for s in steps if "trufflesecurity/trufflehog@" in s["fields"].get("uses", "")]
    if len(hog_steps) != 1:
        errors.append(f"expected exactly 1 trufflesecurity/trufflehog step, found {len(hog_steps)}")
        return errors

    hog = hog_steps[0]
    expected_name = f"{STEP_PREFIX} (${{{{ env.TRUFFLEHOG_VERSION }}}})"
    if hog["fields"].get("name") != expected_name:
        errors.append(
            f"TruffleHog step name must be {expected_name!r}, got {hog['fields'].get('name')!r}"
        )
    if hog["fields"].get("if") != "steps.plan.outputs.mode != 'skip'":
        errors.append(
            "TruffleHog step must set if: steps.plan.outputs.mode != 'skip', "
            f"got {hog['fields'].get('if')!r}"
        )

    uses_match = TRUFFLEHOG_USES_RE.fullmatch(hog["uses_raw"])
    if not uses_match:
        errors.append(
            f"TruffleHog uses line must be SHA-pinned with '# v<ver>' comment, got {hog['uses_raw']!r}"
        )
    else:
        pin_version = uses_match.group(2)
        if env_version and pin_version != env_version:
            errors.append(
                f"TruffleHog version mismatch: env.TRUFFLEHOG_VERSION={env_version!r} "
                f"vs uses comment v{pin_version}"
            )

    if hog["with"].get("version") != "${{ env.TRUFFLEHOG_VERSION }}":
        errors.append(
            "TruffleHog step with.version must be '${{ env.TRUFFLEHOG_VERSION }}', "
            f"got {hog['with'].get('version')!r}"
        )
    if hog["with"].get("base") != "${{ steps.plan.outputs.base }}":
        errors.append("TruffleHog step with.base must be '${{ steps.plan.outputs.base }}'")
    if hog["with"].get("head") != "${{ steps.plan.outputs.head }}":
        errors.append("TruffleHog step with.head must be '${{ steps.plan.outputs.head }}'")
    if hog["with"].get("extra_args") != "--results=verified":
        errors.append("TruffleHog step with.extra_args must be '--results=verified'")

    return errors


def self_test() -> int:
    ver = "3.100.1"
    head = "b" * 40
    cand = "a" * 40
    older = "9" * 40

    def env(**overrides: str) -> dict[str, str]:
        base = {
            "GH_TOKEN": "tok",
            "GH_REPO": "AFK-surf/monoid",
            "HEAD_SHA": head,
            "TRUFFLEHOG_VERSION": ver,
            "FULL_HISTORY": "false",
            "CURRENT_RUN_ID": "999",
        }
        base.update(overrides)
        return base

    def run_obj(
        run_id: int,
        sha: str,
        *,
        branch: str = "main",
        event: str = "schedule",
        conclusion: str = "failure",
        created_at: str | None = None,
    ) -> dict[str, Any]:
        item: dict[str, Any] = {
            "id": run_id,
            "head_sha": sha,
            "head_branch": branch,
            "event": event,
            "status": "completed",
            "conclusion": conclusion,
        }
        if created_at is not None:
            item["created_at"] = created_at
        return item

    def jobs_for(
        step_name: str,
        step_conclusion: str,
        *,
        job_conclusion: str = "success",
        extra_jobs: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        jobs: list[dict[str, Any]] = [
            {
                "name": "Secret Scan",
                "status": "completed",
                "conclusion": job_conclusion,
                "steps": [
                    {"name": "Run actions/checkout@v7", "conclusion": "success"},
                    {"name": "Plan secret scan range", "conclusion": "success"},
                    {"name": step_name, "conclusion": step_conclusion},
                ],
            }
        ]
        if extra_jobs:
            jobs.extend(extra_jobs)
        return {"jobs": jobs}

    # 1. FULL_HISTORY=true forces full scan without touching API or git.
    def fail_if_called(*_a: Any) -> Any:
        raise AssertionError("should not be called")

    assert plan_scan(
        env(FULL_HISTORY="true"),
        get_json_fn=fail_if_called,
        is_ancestor_fn=fail_if_called,
        log=lambda _m: None,
    ) == {"mode": "full", "base": "", "head": "", "reason": "manual_full_history"}

    # 2. Same-version green Secret Scan succeeds even when CodeQL and Trivy failed.
    def mock_ok(url: str, _tok: str) -> Any:
        if "/workflows/" in url:
            return {"workflow_runs": [run_obj(101, cand, conclusion="failure")]}
        assert "/runs/101/jobs" in url
        return jobs_for(
            expected_step_name(ver),
            "success",
            extra_jobs=[
                {"name": "CodeQL", "status": "completed", "conclusion": "failure"},
                {"name": "Filesystem Vulnerability Scan", "status": "completed", "conclusion": "cancelled"},
            ],
        )

    assert plan_scan(
        env(),
        get_json_fn=mock_ok,
        is_ancestor_fn=lambda c, h: (c, h) == (cand, head),
        log=lambda _m: None,
    ) == {"mode": "incremental", "base": cand, "head": head, "reason": "since_last_green_scan"}

    # 3. Skipped step does not stop lookback; walks back to the prior real green scan.
    seen_jobs: list[str] = []

    def mock_skip_then_green(url: str, _tok: str) -> Any:
        if "/workflows/" in url:
            return {
                "workflow_runs": [
                    run_obj(202, cand, created_at="2026-12-23T02:17:00Z"),
                    run_obj(201, older, created_at="2026-12-22T02:17:00Z"),
                ]
            }
        seen_jobs.append(url)
        if "/runs/202/jobs" in url:
            return jobs_for(expected_step_name(ver), "skipped", job_conclusion="success")
        if "/runs/201/jobs" in url:
            return jobs_for(expected_step_name(ver), "success", job_conclusion="success")
        raise AssertionError(url)

    assert plan_scan(
        env(),
        get_json_fn=mock_skip_then_green,
        is_ancestor_fn=lambda c, h: (c, h) == (older, head),
        log=lambda _m: None,
    ) == {"mode": "incremental", "base": older, "head": head, "reason": "since_last_green_scan"}
    assert len(seen_jobs) == 2, seen_jobs

    # 4. Version bump (old run 3.100.1, current 3.101.0) triggers full scan.
    def mock_old_version(url: str, _tok: str) -> Any:
        if "/workflows/" in url:
            return {"workflow_runs": [run_obj(301, cand)]}
        return jobs_for(expected_step_name("3.100.1"), "success")

    assert plan_scan(
        env(TRUFFLEHOG_VERSION="3.101.0"),
        get_json_fn=mock_old_version,
        is_ancestor_fn=fail_if_called,
        log=lambda _m: None,
    ) == {"mode": "full", "base": "", "head": "", "reason": "no_matching_green_scan"}

    # 4b. Prefix version does not match (3.100.1 vs 3.100.10).
    def mock_prefix_version(url: str, _tok: str) -> Any:
        if "/workflows/" in url:
            return {"workflow_runs": [run_obj(302, cand)]}
        return jobs_for(expected_step_name("3.100.10"), "success")

    assert plan_scan(
        env(TRUFFLEHOG_VERSION="3.100.1"),
        get_json_fn=mock_prefix_version,
        is_ancestor_fn=fail_if_called,
        log=lambda _m: None,
    ) == {"mode": "full", "base": "", "head": "", "reason": "no_matching_green_scan"}

    # 5. candidate_sha == HEAD_SHA returns skip (avoiding TruffleHog BASE == HEAD exit 1).
    def mock_same_sha(url: str, _tok: str) -> Any:
        if "/workflows/" in url:
            return {"workflow_runs": [run_obj(401, head, event="workflow_dispatch")]}
        return jobs_for(expected_step_name(ver), "success")

    assert plan_scan(
        env(),
        get_json_fn=mock_same_sha,
        is_ancestor_fn=lambda c, h: (c, h) == (head, head),
        log=lambda _m: None,
    ) == {"mode": "skip", "base": head, "head": head, "reason": "already_verified"}

    # 6. Non-ancestor candidate (history rewrite) fails closed to full.
    assert plan_scan(
        env(),
        get_json_fn=mock_ok,
        is_ancestor_fn=lambda _c, _h: False,
        log=lambda _m: None,
    ) == {"mode": "full", "base": "", "head": "", "reason": "candidate_not_ancestor"}

    # 7. API HTTP 500 on runs list and jobs list fail closed to full.
    def mock_500(_url: str, _tok: str) -> Any:
        raise urllib.error.HTTPError("https://api.github.com", 500, "Internal Server Error", {}, None)  # type: ignore[arg-type]

    assert plan_scan(
        env(),
        get_json_fn=mock_500,
        is_ancestor_fn=fail_if_called,
        log=lambda _m: None,
    ) == {"mode": "full", "base": "", "head": "", "reason": "api_error_list_runs"}

    def mock_jobs_500(url: str, _tok: str) -> Any:
        if "/workflows/" in url:
            return {"workflow_runs": [run_obj(501, cand)]}
        raise TimeoutError("timed out")

    assert plan_scan(
        env(),
        get_json_fn=mock_jobs_500,
        is_ancestor_fn=fail_if_called,
        log=lambda _m: None,
    ) == {"mode": "full", "base": "", "head": "", "reason": "api_error_list_jobs"}

    # 8. Skips CURRENT_RUN_ID, non-main branches, and non-schedule/dispatch events.
    checked_ids: list[int] = []

    def mock_filters(url: str, _tok: str) -> Any:
        if "/workflows/" in url:
            return {
                "workflow_runs": [
                    run_obj(999, "1" * 40),  # CURRENT_RUN_ID
                    run_obj(998, "2" * 40, branch="feature"),
                    run_obj(997, "3" * 40, event="push"),
                    run_obj(996, "4" * 40, event="pull_request"),
                    run_obj(995, cand, branch="main", event="workflow_dispatch"),
                ]
            }
        run_id = int(url.split("/runs/")[1].split("/")[0])
        checked_ids.append(run_id)
        return jobs_for(expected_step_name(ver), "success")

    assert plan_scan(
        env(CURRENT_RUN_ID="999"),
        get_json_fn=mock_filters,
        is_ancestor_fn=lambda c, h: (c, h) == (cand, head),
        log=lambda _m: None,
    ) == {"mode": "incremental", "base": cand, "head": head, "reason": "since_last_green_scan"}
    assert checked_ids == [995], checked_ids

    # 9. Bounds job API calls to MAX_RUNS_TO_CHECK (15).
    calls_16 = 0

    def mock_cap(url: str, _tok: str) -> Any:
        nonlocal calls_16
        if "/workflows/" in url:
            return {
                "workflow_runs": [run_obj(1000 + i, cand) for i in range(16)]
            }
        calls_16 += 1
        if calls_16 <= 15:
            return jobs_for(expected_step_name(ver), "skipped")
        return jobs_for(expected_step_name(ver), "success")

    assert plan_scan(
        env(),
        get_json_fn=mock_cap,
        is_ancestor_fn=fail_if_called,
        log=lambda _m: None,
    ) == {"mode": "full", "base": "", "head": "", "reason": "no_matching_green_scan"}
    assert calls_16 == MAX_RUNS_TO_CHECK, calls_16

    # 10. Invalid candidate SHA fails closed to full.
    def mock_bad_sha(url: str, _tok: str) -> Any:
        if "/workflows/" in url:
            return {"workflow_runs": [run_obj(601, "A" * 40)]}
        return jobs_for(expected_step_name(ver), "success")

    assert plan_scan(
        env(),
        get_json_fn=mock_bad_sha,
        is_ancestor_fn=fail_if_called,
        log=lambda _m: None,
    ) == {"mode": "full", "base": "", "head": "", "reason": "invalid_candidate_sha"}

    # 11. Out-of-order created_at sorts newest-first.
    def mock_unsorted(url: str, _tok: str) -> Any:
        if "/workflows/" in url:
            return {
                "workflow_runs": [
                    run_obj(701, older, created_at="2026-12-20T02:17:00Z"),
                    run_obj(702, cand, created_at="2026-12-23T02:17:00Z"),
                ]
            }
        return jobs_for(expected_step_name(ver), "success")

    assert plan_scan(
        env(),
        get_json_fn=mock_unsorted,
        is_ancestor_fn=lambda c, h: (c, h) == (cand, head),
        log=lambda _m: None,
    ) == {"mode": "incremental", "base": cand, "head": head, "reason": "since_last_green_scan"}

    # 12. Real local git merge-base --is-ancestor check + GITHUB_OUTPUT writer.
    with tempfile.TemporaryDirectory() as tmp:
        clean_env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": tmp,
            "GIT_AUTHOR_NAME": "test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
        }

        def git(*args: str) -> str:
            res = subprocess.run(
                ["git", "-C", tmp, *args],
                env=clean_env,
                capture_output=True,
                text=True,
                check=True,
            )
            return res.stdout.strip()

        git("init", "-b", "main")
        Path(tmp, "a.txt").write_text("a\n", encoding="utf-8")
        git("add", "a.txt")
        git("commit", "-m", "commit a")
        sha_a = git("rev-parse", "HEAD")

        Path(tmp, "b.txt").write_text("b\n", encoding="utf-8")
        git("add", "b.txt")
        git("commit", "-m", "commit b")
        sha_b = git("rev-parse", "HEAD")

        git("checkout", "--quiet", "-b", "side", sha_a)
        Path(tmp, "c.txt").write_text("c\n", encoding="utf-8")
        git("add", "c.txt")
        git("commit", "-m", "commit c")
        sha_c = git("rev-parse", "HEAD")

        old_cwd = os.getcwd()
        try:
            os.chdir(tmp)
            assert _default_is_ancestor(sha_a, sha_b) is True
            assert _default_is_ancestor(sha_b, sha_b) is True
            assert _default_is_ancestor(sha_b, sha_a) is False
            assert _default_is_ancestor(sha_c, sha_b) is False
        finally:
            os.chdir(old_cwd)

        out_file = Path(tmp, "github_output")
        _write_github_output(
            str(out_file),
            {"mode": "incremental", "base": sha_a, "head": sha_b, "reason": "since_last_green_scan"},
        )
        assert out_file.read_text(encoding="utf-8") == (
            f"mode=incremental\nbase={sha_a}\nhead={sha_b}\nreason=since_last_green_scan\n"
        )

    # 13. Workflow config consistency check against the real security-checks.yml and negative mutations.
    wf_path = Path(__file__).resolve().parent.parent / ".github" / "workflows" / WORKFLOW_FILE
    wf_text = wf_path.read_text(encoding="utf-8")
    real_errors = check_workflow_consistency(wf_text)
    assert real_errors == [], real_errors

    bad_pin = re.sub(r"# v[0-9]+\.[0-9]+\.[0-9]+", "# v3.99.0", wf_text, count=1)
    assert any("mismatch" in e for e in check_workflow_consistency(bad_pin)), "expected version mismatch error"

    bad_ver = wf_text.replace("version: ${{ env.TRUFFLEHOG_VERSION }}", "version: 3.99.0", 1)
    assert any("with.version" in e for e in check_workflow_consistency(bad_ver)), "expected with.version error"

    bad_name = wf_text.replace(
        "name: TruffleHog verified secret scan (${{ env.TRUFFLEHOG_VERSION }})",
        "name: TruffleHog verified secret scan (3.99.0)",
        1,
    )
    assert any("step name" in e for e in check_workflow_consistency(bad_name)), "expected step name error"

    bad_if = wf_text.replace("        if: steps.plan.outputs.mode != 'skip'\n", "", 1)
    assert any("mode != 'skip'" in e for e in check_workflow_consistency(bad_if)), "expected skip guard error"

    bad_perm = wf_text.replace(
        "    timeout-minutes: 15\n    permissions:\n      actions: read\n      contents: read\n    env:",
        "    timeout-minutes: 15\n    permissions:\n      contents: read\n    env:",
        1,
    )
    assert bad_perm != wf_text, "expected bad_perm mutation to apply"
    assert any("permissions" in e for e in check_workflow_consistency(bad_perm)), "expected permissions error"

    bad_timeout = wf_text.replace(
        "    timeout-minutes: 15\n    permissions:\n      actions: read\n      contents: read\n    env:",
        "    timeout-minutes: 5\n    permissions:\n      actions: read\n      contents: read\n    env:",
        1,
    )
    assert bad_timeout != wf_text, "expected bad_timeout mutation to apply"
    assert any("timeout-minutes" in e for e in check_workflow_consistency(bad_timeout)), "expected timeout error"

    print("secret-scan-plan: self-test passed")
    return 0


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if args == ["--self-test"]:
        return self_test()
    if args:
        print("usage: python3 scripts/secret-scan-plan.py [--self-test]", file=sys.stderr)
        return 2
    result = plan_scan(dict(os.environ))
    output_path = os.environ.get("GITHUB_OUTPUT", "").strip()
    if output_path:
        _write_github_output(output_path, result)
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
