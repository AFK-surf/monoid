#!/usr/bin/env python3
"""Cancel stale `merge_group` workflow runs that can no longer merge.

Triggered by `.github/workflows/mq-cancel-stale.yml` when a required gate
workflow fails/times out on a `merge_group` commit, when a new `merge_group`
requests checks (`checks_requested`), or when `main` advances.

Safety invariants (fail-safe):
- Never cancel any non-`merge_group` run (`push`, `pull_request`, `schedule`,
  `workflow_dispatch`), never cancel the triggering run, never cancel
  `mq-cancel-stale.yml` itself, and on `merge_group` triggers never
  absence-cancel the triggering `TRIGGER_HEAD_SHA`.
- Only cancel a `merge_group` run when:
  (A) its `head_sha` matches a failed/timed-out triggering `merge_group` run
      whose required gate job (`gate`, `pion-ui-gate`, `pion-station-gate`, or
      `pion-station-main-gate`) itself completed with `failure`, `cancelled`,
      or `timed_out` (preventing non-gate jobs like `check-side-core` from
      cancelling healthy siblings), or
  (B) its `head_sha` is absent from the live `main` merge queue (and is not the
      protected `merge_group` trigger SHA) AND the run is at least 25 seconds
      old (grace period against enqueue GraphQL races; young unlisted runs are
      rechecked once after waiting up to the remaining grace period when
      wall-clock budget allows).
- If the GraphQL merge-queue query errors, returns `mergeQueue: null`, is
  truncated (`hasNextPage: true`), or contains an entry with a missing/invalid
  `headCommit.oid` that is neither `QUEUED` (no group yet) nor `UNMERGEABLE`
  (its group cannot merge), absence-based cancellation is disabled
  (`live_shas = None`).
- Bounded to a 30-second wall-clock budget; transient API errors warn and
  exit 0 so infrastructure blips do not create red-workflow noise.
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

TARGET_WORKFLOWS = (
    "pipeline.yml",
    "pion-station.yml",
    "pion-station-main.yml",
    "pion-ui.yml",
)
GATE_JOB_BY_WORKFLOW = {
    ".github/workflows/pipeline.yml": "gate",
    ".github/workflows/pion-ui.yml": "pion-ui-gate",
    ".github/workflows/pion-station.yml": "pion-station-gate",
    ".github/workflows/pion-station-main.yml": "pion-station-main-gate",
}
SELF_WORKFLOW_PATH = ".github/workflows/mq-cancel-stale.yml"
ACTIVE_STATUSES = frozenset({"queued", "in_progress", "waiting", "pending", "requested"})
FAIL_CONCLUSIONS = frozenset({"failure", "timed_out"})
GATE_FAIL_CONCLUSIONS = frozenset({"failure", "cancelled", "timed_out"})
GRACE_SECONDS = 25.0
BUDGET_SECONDS = 30.0
SHA_RE = re.compile(r"[0-9a-fA-F]{40}")

MERGE_QUEUE_QUERY = """
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    mergeQueue(branch: "main") {
      entries(first: 50) {
        pageInfo {
          hasNextPage
        }
        nodes {
          state
          headCommit {
            oid
          }
        }
      }
    }
  }
}
""".strip()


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


def _api_headers(token: str) -> dict[str, str]:
    return {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "X-GitHub-Api-Version": "2022-11-28",
    }


def _default_graphql(graphql_url: str, token: str, query: str, variables: dict, timeout: float) -> dict:
    body = json.dumps({"query": query, "variables": variables}).encode("utf-8")
    headers = _api_headers(token)
    headers["Content-Type"] = "application/json"
    req = urllib.request.Request(graphql_url, data=body, headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=max(1.0, timeout)) as resp:
        return json.load(resp)


def _default_list_runs(api_url: str, repo: str, workflow: str, token: str, timeout: float) -> list[dict]:
    url = f"{api_url}/repos/{repo}/actions/workflows/{workflow}/runs?event=merge_group&per_page=30"
    req = urllib.request.Request(url, headers=_api_headers(token), method="GET")
    with urllib.request.urlopen(req, timeout=max(1.0, timeout)) as resp:
        payload = json.load(resp)
    runs = payload.get("workflow_runs")
    if not isinstance(runs, list):
        raise ValueError("workflow_runs missing from GitHub API response")
    return runs


def _default_list_run_jobs(
    api_url: str,
    repo: str,
    run_id: int,
    token: str,
    page: int,
    timeout: float,
) -> list[dict]:
    url = f"{api_url}/repos/{repo}/actions/runs/{run_id}/jobs?per_page=100&page={page}"
    req = urllib.request.Request(url, headers=_api_headers(token), method="GET")
    with urllib.request.urlopen(req, timeout=max(1.0, timeout)) as resp:
        payload = json.load(resp)
    jobs = payload.get("jobs")
    if not isinstance(jobs, list):
        raise ValueError("jobs missing from GitHub API response")
    return jobs


def _default_cancel_run(api_url: str, repo: str, run_id: int, token: str, timeout: float) -> int:
    url = f"{api_url}/repos/{repo}/actions/runs/{run_id}/cancel"
    req = urllib.request.Request(url, data=b"", headers=_api_headers(token), method="POST")
    try:
        with urllib.request.urlopen(req, timeout=max(1.0, timeout)) as resp:
            return int(getattr(resp, "status", 202))
    except urllib.error.HTTPError as err:
        if err.code in (404, 409):
            return int(err.code)
        raise


def fetch_live_merge_queue_shas(
    graphql_url: str,
    owner: str,
    name: str,
    token: str,
    *,
    timeout: float,
    graphql_fn=None,
    log=None,
) -> set[str] | None:
    """Return active merge-queue head commit SHAs, or None when uncertain/truncated."""
    _log = log or (lambda msg: print(f"mq-cancel-stale: {msg}", file=sys.stderr, flush=True))
    call_graphql = graphql_fn or _default_graphql
    try:
        payload = call_graphql(graphql_url, token, MERGE_QUEUE_QUERY, {"owner": owner, "name": name}, timeout)
    except Exception as exc:
        _log(f"warning: mergeQueue GraphQL query failed ({type(exc).__name__}: {exc}); disabling absence cancellation")
        return None
    if not isinstance(payload, dict):
        _log("warning: mergeQueue GraphQL response is not a dict; disabling absence cancellation")
        return None
    if payload.get("errors"):
        _log(f"warning: mergeQueue GraphQL returned errors: {payload['errors']}; disabling absence cancellation")
        return None
    data = payload.get("data")
    repo_obj = data.get("repository") if isinstance(data, dict) else None
    mq = repo_obj.get("mergeQueue") if isinstance(repo_obj, dict) else None
    if not isinstance(mq, dict):
        _log("warning: mergeQueue is null or missing; disabling absence cancellation")
        return None
    entries = mq.get("entries")
    if not isinstance(entries, dict):
        _log("warning: mergeQueue.entries missing; disabling absence cancellation")
        return None
    page_info = entries.get("pageInfo")
    if not isinstance(page_info, dict) or page_info.get("hasNextPage") is not False:
        _log("warning: mergeQueue entries truncated (hasNextPage != false); disabling absence cancellation")
        return None
    nodes = entries.get("nodes")
    if not isinstance(nodes, list):
        _log("warning: mergeQueue.entries.nodes missing; disabling absence cancellation")
        return None
    shas: set[str] = set()
    for node in nodes:
        if not isinstance(node, dict):
            _log("warning: non-dict mergeQueue entry node; disabling absence cancellation")
            return None
        state = node.get("state")
        hc = node.get("headCommit")
        oid = hc.get("oid") if isinstance(hc, dict) else None
        if isinstance(oid, str) and SHA_RE.fullmatch(oid):
            shas.add(oid.lower())
        elif state not in ("QUEUED", "UNMERGEABLE"):
            _log(f"warning: active mergeQueue entry (state={state!r}) missing valid headCommit.oid; disabling absence cancellation")
            return None
    return shas


def verify_trigger_gate_failed(
    api_url: str,
    repo: str,
    trigger_run_id: int | None,
    trigger_workflow_path: str,
    token: str,
    *,
    deadline: float,
    monotonic_fn,
    list_run_jobs_fn=None,
    log=None,
) -> bool:
    """Confirm the triggering workflow's required gate job itself failed/cancelled/timed out."""
    _log = log or (lambda msg: print(f"mq-cancel-stale: {msg}", file=sys.stderr, flush=True))
    wf_path = trigger_workflow_path.split("@")[0].strip()
    expected_gate = GATE_JOB_BY_WORKFLOW.get(wf_path)
    if not expected_gate or trigger_run_id is None:
        _log(f"warning: cannot map trigger workflow path {wf_path!r} (run_id={trigger_run_id}) to gate job; disabling sibling cancellation")
        return False

    get_run_jobs = list_run_jobs_fn or _default_list_run_jobs
    page = 1
    while True:
        rem = deadline - monotonic_fn()
        if rem <= 0:
            _log("warning: wall-clock budget exhausted while verifying trigger gate job; disabling sibling cancellation")
            return False
        try:
            jobs = get_run_jobs(api_url, repo, trigger_run_id, token, page, min(10.0, rem))
        except Exception as exc:
            _log(f"warning: failed to fetch jobs for trigger run {trigger_run_id} page {page} ({type(exc).__name__}: {exc}); disabling sibling cancellation")
            return False

        for job in jobs:
            if not isinstance(job, dict) or job.get("name") != expected_gate:
                continue
            status = job.get("status")
            conclusion = job.get("conclusion")
            if status == "completed" and conclusion in GATE_FAIL_CONCLUSIONS:
                return True
            _log(f"trigger run {trigger_run_id} gate job {expected_gate!r} status={status!r} conclusion={conclusion!r}; not cancelling siblings")
            return False

        if len(jobs) < 100:
            _log(f"trigger run {trigger_run_id} has no {expected_gate!r} job; not cancelling siblings")
            return False
        page += 1


def cancel_stale_runs(
    *,
    env: dict[str, str] | None = None,
    now_epoch: float | None = None,
    monotonic_fn=None,
    sleep_fn=None,
    graphql_fn=None,
    list_runs_fn=None,
    list_run_jobs_fn=None,
    cancel_run_fn=None,
    log=None,
) -> dict[str, object]:
    """Scan required gate workflows and cancel stale merge_group runs within budget."""
    _log = log or (lambda msg: print(f"mq-cancel-stale: {msg}", file=sys.stderr, flush=True))
    environ = os.environ if env is None else env
    mono = monotonic_fn or time.monotonic
    start_mono = mono()
    deadline = start_mono + BUDGET_SECONDS
    wall_now = time.time() if now_epoch is None else now_epoch

    token = (environ.get("GH_TOKEN") or environ.get("GITHUB_TOKEN") or "").strip()
    repo = (environ.get("GITHUB_REPOSITORY") or "").strip()
    api_url = (environ.get("GITHUB_API_URL") or "https://api.github.com").strip().rstrip("/")
    graphql_url = (environ.get("GITHUB_GRAPHQL_URL") or f"{api_url}/graphql").strip()
    event_name = (environ.get("EVENT_NAME") or "").strip()
    trigger_conclusion = (environ.get("TRIGGER_CONCLUSION") or "").strip()
    trigger_head_sha = (environ.get("TRIGGER_HEAD_SHA") or "").strip()
    trigger_run_id_raw = (environ.get("TRIGGER_RUN_ID") or "").strip()
    trigger_workflow_path = (environ.get("TRIGGER_WORKFLOW_PATH") or "").strip()

    trigger_run_id: int | None = None
    if trigger_run_id_raw:
        try:
            trigger_run_id = int(trigger_run_id_raw)
        except ValueError:
            trigger_run_id = None

    result: dict[str, object] = {
        "cancelled": [],
        "already_finished": [],
        "live_shas": None,
        "failed_sha": None,
        "protected_sha": None,
        "budget_exceeded": False,
    }

    if not token or "/" not in repo:
        _log("warning: missing GH_TOKEN or valid GITHUB_REPOSITORY; skipping")
        return result

    owner, name = repo.split("/", 1)

    protected_sha: str | None = None
    if event_name == "merge_group" and SHA_RE.fullmatch(trigger_head_sha):
        protected_sha = trigger_head_sha.lower()
    result["protected_sha"] = protected_sha

    failed_sha: str | None = None
    if (
        event_name == "workflow_run"
        and trigger_conclusion in FAIL_CONCLUSIONS
        and SHA_RE.fullmatch(trigger_head_sha)
    ):
        if verify_trigger_gate_failed(
            api_url,
            repo,
            trigger_run_id,
            trigger_workflow_path,
            token,
            deadline=deadline,
            monotonic_fn=mono,
            list_run_jobs_fn=list_run_jobs_fn,
            log=_log,
        ):
            failed_sha = trigger_head_sha.lower()
    result["failed_sha"] = failed_sha

    rem = deadline - mono()
    if rem <= 0:
        _log("warning: wall-clock budget exhausted before mergeQueue query")
        result["budget_exceeded"] = True
        return result

    live_shas = fetch_live_merge_queue_shas(
        graphql_url,
        owner,
        name,
        token,
        timeout=min(10.0, rem),
        graphql_fn=graphql_fn,
        log=_log,
    )
    result["live_shas"] = live_shas

    if failed_sha is None and live_shas is None:
        _log("no failed_sha and no live_shas available; nothing safe to cancel")
        return result

    get_runs = list_runs_fn or _default_list_runs
    do_cancel = cancel_run_fn or _default_cancel_run
    cancelled: list[int] = []
    already_finished: list[int] = []
    young_unlisted: list[tuple[str, int, str, float]] = []

    def _cancel_candidate(workflow: str, run_id: int, head_sha: str, reason: str, rem_budget: float) -> None:
        try:
            status_code = do_cancel(api_url, repo, run_id, token, min(10.0, rem_budget))
        except Exception as exc:
            _log(f"warning: failed to cancel run {run_id} ({workflow}, {reason}): {type(exc).__name__}: {exc}")
            return

        if status_code in (404, 409):
            already_finished.append(run_id)
            _log(f"run {run_id} ({workflow}, {head_sha[:12]}, {reason}) already finished (HTTP {status_code})")
        else:
            cancelled.append(run_id)
            _log(f"cancelled run {run_id} ({workflow}, {head_sha[:12]}, {reason}, HTTP {status_code})")

    for workflow in TARGET_WORKFLOWS:
        rem = deadline - mono()
        if rem <= 0:
            _log("warning: 30s wall-clock budget exceeded; stopping scan")
            result["budget_exceeded"] = True
            break
        try:
            runs = get_runs(api_url, repo, workflow, token, min(10.0, rem))
        except Exception as exc:
            _log(f"warning: failed to list runs for {workflow} ({type(exc).__name__}: {exc}); skipping workflow")
            continue

        for run in runs:
            rem = deadline - mono()
            if rem <= 0:
                _log("warning: 30s wall-clock budget exceeded; stopping cancellations")
                result["budget_exceeded"] = True
                break
            if not isinstance(run, dict):
                continue
            if run.get("event") != "merge_group":
                continue
            if run.get("status") not in ACTIVE_STATUSES:
                continue
            run_id = run.get("id")
            if not isinstance(run_id, int) or isinstance(run_id, bool):
                continue
            if trigger_run_id is not None and run_id == trigger_run_id:
                continue
            run_path = str(run.get("path") or "").split("@")[0]
            if run_path == SELF_WORKFLOW_PATH:
                continue
            head_sha_raw = run.get("head_sha")
            if not isinstance(head_sha_raw, str) or not SHA_RE.fullmatch(head_sha_raw):
                continue
            head_sha = head_sha_raw.lower()

            reason: str | None = None
            if failed_sha is not None and head_sha == failed_sha:
                reason = "failed-sibling"
            elif live_shas is not None and head_sha not in live_shas and head_sha != protected_sha:
                created_epoch = _parse_iso_epoch(run.get("created_at"))
                if created_epoch is not None:
                    age_s = wall_now - created_epoch
                    if age_s >= GRACE_SECONDS:
                        reason = "absent-from-merge-queue"
                    elif age_s >= 0.0:
                        young_unlisted.append((workflow, run_id, head_sha, created_epoch))

            if reason is None:
                continue

            _cancel_candidate(workflow, run_id, head_sha, reason, rem)

        if result["budget_exceeded"]:
            break

    if young_unlisted and not result["budget_exceeded"]:
        rem = deadline - mono()
        eligible_needs = [
            max(0.0, GRACE_SECONDS - (wall_now - ce))
            for _wf, _rid, _sha, ce in young_unlisted
            if max(0.0, GRACE_SECONDS - (wall_now - ce)) <= rem - 4.0
        ]
        if eligible_needs:
            wait_s = min(GRACE_SECONDS, max(eligible_needs))
            (sleep_fn or time.sleep)(wait_s)
            wall_now = (wall_now + wait_s) if now_epoch is not None else time.time()
            rem = deadline - mono()
            if rem <= 0:
                _log("warning: 30s wall-clock budget exceeded after grace wait; skipping recheck")
                result["budget_exceeded"] = True
            else:
                recheck_live_shas = fetch_live_merge_queue_shas(
                    graphql_url,
                    owner,
                    name,
                    token,
                    timeout=min(10.0, rem),
                    graphql_fn=graphql_fn,
                    log=_log,
                )
                if recheck_live_shas is not None:
                    result["live_shas"] = recheck_live_shas
                    for workflow, run_id, head_sha, created_epoch in young_unlisted:
                        rem = deadline - mono()
                        if rem <= 0:
                            _log("warning: 30s wall-clock budget exceeded; stopping recheck cancellations")
                            result["budget_exceeded"] = True
                            break
                        if head_sha in recheck_live_shas or head_sha == protected_sha:
                            continue
                        if (wall_now - created_epoch) < GRACE_SECONDS:
                            continue
                        _cancel_candidate(workflow, run_id, head_sha, "absent-from-merge-queue", rem)

    result["cancelled"] = cancelled
    result["already_finished"] = already_finished
    return result


def main() -> int:
    try:
        cancel_stale_runs()
    except Exception as exc:
        print(f"mq-cancel-stale: warning: unexpected error ({type(exc).__name__}: {exc})", file=sys.stderr, flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
