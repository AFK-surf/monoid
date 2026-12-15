#!/usr/bin/env python3
"""Unit tests for `scripts/mq-cancel-stale.py`."""
from __future__ import annotations

import importlib.util
from pathlib import Path
import unittest

SCRIPT_PATH = Path(__file__).resolve().parent / "mq-cancel-stale.py"
_SPEC = importlib.util.spec_from_file_location("mq_cancel_stale", SCRIPT_PATH)
assert _SPEC and _SPEC.loader
mod = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(mod)

NOW_EPOCH = 1797267600.0  # 2026-12-14T17:00:00Z
SHA_LIVE = "1" * 40
SHA_STALE = "2" * 40
SHA_FAILED = "3" * 40


def _iso_ago(seconds: float) -> str:
    from datetime import datetime, timezone

    dt = datetime.fromtimestamp(NOW_EPOCH - seconds, tz=timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def _env(**overrides: str) -> dict[str, str]:
    base = {
        "GH_TOKEN": "test-token",
        "GITHUB_REPOSITORY": "AFK-surf/monoid",
        "GITHUB_API_URL": "https://api.github.com",
        "GITHUB_GRAPHQL_URL": "https://api.github.com/graphql",
        "EVENT_NAME": "push",
        "TRIGGER_RUN_ID": "",
        "TRIGGER_HEAD_SHA": "",
        "TRIGGER_CONCLUSION": "",
        "TRIGGER_WORKFLOW_PATH": "",
    }
    base.update(overrides)
    return base


def _mq_response(
    shas: list[str],
    *,
    has_next_page: bool = False,
    extra_nodes: list[dict] | None = None,
) -> dict:
    nodes = [{"state": "AWAITING_CHECKS", "headCommit": {"oid": sha}} for sha in shas]
    if extra_nodes:
        nodes.extend(extra_nodes)
    return {
        "data": {
            "repository": {
                "mergeQueue": {
                    "entries": {
                        "pageInfo": {"hasNextPage": has_next_page},
                        "nodes": nodes,
                    }
                }
            }
        }
    }


def _run(
    run_id: int,
    head_sha: str,
    *,
    event: str = "merge_group",
    status: str = "in_progress",
    age_s: float = 120.0,
    path: str = ".github/workflows/pipeline.yml",
) -> dict:
    return {
        "id": run_id,
        "event": event,
        "status": status,
        "head_sha": head_sha,
        "created_at": _iso_ago(age_s),
        "path": path,
    }


def _gate_jobs(name: str = "gate", *, status: str = "completed", conclusion: str = "failure") -> list[dict]:
    return [{"name": name, "status": status, "conclusion": conclusion}]


class TestMqCancelStale(unittest.TestCase):
    def test_failed_sibling_cancelled_immediately_even_within_grace_period(self) -> None:
        cancelled: list[int] = []
        runs_by_wf = {
            "pipeline.yml": [
                _run(100, SHA_FAILED, age_s=5.0),  # triggering run itself
                _run(101, SHA_LIVE, age_s=5.0),
            ],
            "pion-station.yml": [
                _run(104, SHA_FAILED, status="queued", age_s=4.0),  # same-SHA sibling
            ],
            "pion-station-main.yml": [
                _run(102, SHA_FAILED, status="queued", age_s=3.0),  # same-SHA sibling
            ],
            "pion-ui.yml": [
                _run(103, SHA_FAILED, status="in_progress", age_s=10.0),  # same-SHA sibling
            ],
        }
        res = mod.cancel_stale_runs(
            env=_env(
                EVENT_NAME="workflow_run",
                TRIGGER_RUN_ID="100",
                TRIGGER_HEAD_SHA=SHA_FAILED,
                TRIGGER_CONCLUSION="failure",
                TRIGGER_WORKFLOW_PATH=".github/workflows/pipeline.yml",
            ),
            now_epoch=NOW_EPOCH,
            monotonic_fn=lambda: 100.0,
            graphql_fn=lambda *_a: _mq_response([SHA_LIVE, SHA_FAILED]),
            list_run_jobs_fn=lambda *_a: _gate_jobs("gate", conclusion="failure"),
            list_runs_fn=lambda _api, _repo, wf, _tok, _t: runs_by_wf[wf],
            cancel_run_fn=lambda _api, _repo, rid, _tok, _t: cancelled.append(rid) or 202,
            log=lambda _m: None,
        )
        self.assertEqual(res["failed_sha"], SHA_FAILED)
        self.assertEqual(cancelled, [104, 102, 103])
        self.assertEqual(res["cancelled"], [104, 102, 103])

    def test_non_gate_job_failure_with_green_gate_does_not_cancel_live_siblings(self) -> None:
        cancelled: list[int] = []
        runs_by_wf = {
            "pipeline.yml": [_run(110, SHA_LIVE, age_s=120.0)],
            "pion-station.yml": [_run(113, SHA_LIVE, status="queued", age_s=120.0)],
            "pion-station-main.yml": [_run(111, SHA_LIVE, status="in_progress", age_s=120.0)],
            "pion-ui.yml": [_run(112, SHA_LIVE, status="queued", age_s=120.0)],
        }
        jobs = [
            {"name": "check-side-core", "status": "completed", "conclusion": "failure"},
            {"name": "gate", "status": "completed", "conclusion": "success"},
        ]
        res = mod.cancel_stale_runs(
            env=_env(
                EVENT_NAME="workflow_run",
                TRIGGER_RUN_ID="110",
                TRIGGER_HEAD_SHA=SHA_LIVE,
                TRIGGER_CONCLUSION="failure",
                TRIGGER_WORKFLOW_PATH=".github/workflows/pipeline.yml",
            ),
            now_epoch=NOW_EPOCH,
            monotonic_fn=lambda: 100.0,
            graphql_fn=lambda *_a: _mq_response([SHA_LIVE]),
            list_run_jobs_fn=lambda *_a: jobs,
            list_runs_fn=lambda _api, _repo, wf, _tok, _t: runs_by_wf[wf],
            cancel_run_fn=lambda _api, _repo, rid, _tok, _t: cancelled.append(rid) or 202,
            log=lambda _m: None,
        )
        self.assertIsNone(res["failed_sha"])
        self.assertEqual(cancelled, [])

    def test_paginated_gate_job_on_page_2_cancels_siblings(self) -> None:
        cancelled: list[int] = []
        pages_requested: list[int] = []

        def list_jobs(_api, _repo, _rid, _tok, page, _t):
            pages_requested.append(page)
            if page == 1:
                return [{"name": f"job-{i}", "status": "completed", "conclusion": "success"} for i in range(100)]
            return [{"name": "gate", "status": "completed", "conclusion": "failure"}]

        runs_by_wf = {
            "pipeline.yml": [],
            "pion-station.yml": [],
            "pion-station-main.yml": [_run(121, SHA_FAILED, age_s=5.0)],
            "pion-ui.yml": [],
        }
        res = mod.cancel_stale_runs(
            env=_env(
                EVENT_NAME="workflow_run",
                TRIGGER_RUN_ID="120",
                TRIGGER_HEAD_SHA=SHA_FAILED,
                TRIGGER_CONCLUSION="failure",
                TRIGGER_WORKFLOW_PATH=".github/workflows/pipeline.yml",
            ),
            now_epoch=NOW_EPOCH,
            monotonic_fn=lambda: 100.0,
            graphql_fn=lambda *_a: _mq_response([SHA_FAILED]),
            list_run_jobs_fn=list_jobs,
            list_runs_fn=lambda _api, _repo, wf, _tok, _t: runs_by_wf[wf],
            cancel_run_fn=lambda _api, _repo, rid, _tok, _t: cancelled.append(rid) or 202,
            log=lambda _m: None,
        )
        self.assertEqual(pages_requested, [1, 2])
        self.assertEqual(res["failed_sha"], SHA_FAILED)
        self.assertEqual(cancelled, [121])

    def test_trigger_jobs_api_error_or_cancelled_conclusion_fails_safe(self) -> None:
        runs_by_wf = {
            "pipeline.yml": [],
            "pion-station.yml": [],
            "pion-station-main.yml": [_run(131, SHA_LIVE, age_s=120.0)],
            "pion-ui.yml": [],
        }
        # API error on trigger run jobs -> failed_sha=None
        cancelled: list[int] = []
        res_err = mod.cancel_stale_runs(
            env=_env(
                EVENT_NAME="workflow_run",
                TRIGGER_RUN_ID="130",
                TRIGGER_HEAD_SHA=SHA_LIVE,
                TRIGGER_CONCLUSION="failure",
                TRIGGER_WORKFLOW_PATH=".github/workflows/pipeline.yml",
            ),
            now_epoch=NOW_EPOCH,
            monotonic_fn=lambda: 100.0,
            graphql_fn=lambda *_a: _mq_response([SHA_LIVE]),
            list_run_jobs_fn=lambda *_a: (_ for _ in ()).throw(RuntimeError("503")),
            list_runs_fn=lambda _api, _repo, wf, _tok, _t: runs_by_wf[wf],
            cancel_run_fn=lambda _api, _repo, rid, _tok, _t: cancelled.append(rid) or 202,
            log=lambda _m: None,
        )
        self.assertIsNone(res_err["failed_sha"])
        self.assertEqual(cancelled, [])

        # workflow_run conclusion == "cancelled" is ignored to avoid cancel echo storms
        res_cancel = mod.cancel_stale_runs(
            env=_env(
                EVENT_NAME="workflow_run",
                TRIGGER_RUN_ID="130",
                TRIGGER_HEAD_SHA=SHA_LIVE,
                TRIGGER_CONCLUSION="cancelled",
                TRIGGER_WORKFLOW_PATH=".github/workflows/pipeline.yml",
            ),
            now_epoch=NOW_EPOCH,
            monotonic_fn=lambda: 100.0,
            graphql_fn=lambda *_a: _mq_response([SHA_LIVE]),
            list_run_jobs_fn=lambda *_a: _gate_jobs("gate", conclusion="cancelled"),
            list_runs_fn=lambda _api, _repo, wf, _tok, _t: runs_by_wf[wf],
            cancel_run_fn=lambda _api, _repo, rid, _tok, _t: cancelled.append(rid) or 202,
            log=lambda _m: None,
        )
        self.assertIsNone(res_cancel["failed_sha"])
        self.assertEqual(cancelled, [])

    def test_grace_period_prevents_cancelling_new_unlisted_run(self) -> None:
        cancelled: list[int] = []
        runs_by_wf = {
            "pipeline.yml": [
                _run(201, SHA_STALE, age_s=44.0),  # inside 45s grace period
                _run(202, SHA_STALE, age_s=45.0),  # at 45s boundary -> cancel
                _run(203, SHA_STALE, age_s=90.0),  # past grace period -> cancel
            ],
            "pion-station.yml": [],
            "pion-station-main.yml": [],
            "pion-ui.yml": [],
        }
        res = mod.cancel_stale_runs(
            env=_env(EVENT_NAME="push"),
            now_epoch=NOW_EPOCH,
            monotonic_fn=lambda: 100.0,
            graphql_fn=lambda *_a: _mq_response([SHA_LIVE]),
            list_runs_fn=lambda _api, _repo, wf, _tok, _t: runs_by_wf[wf],
            cancel_run_fn=lambda _api, _repo, rid, _tok, _t: cancelled.append(rid) or 202,
            log=lambda _m: None,
        )
        self.assertEqual(cancelled, [202, 203])
        self.assertEqual(res["cancelled"], [202, 203])

    def test_live_merge_queue_sha_is_preserved(self) -> None:
        cancelled: list[int] = []
        runs_by_wf = {
            "pipeline.yml": [_run(301, SHA_LIVE, age_s=600.0)],
            "pion-station.yml": [_run(304, SHA_LIVE, status="in_progress", age_s=600.0)],
            "pion-station-main.yml": [_run(302, SHA_LIVE, status="waiting", age_s=600.0)],
            "pion-ui.yml": [_run(303, SHA_LIVE, status="pending", age_s=600.0)],
        }
        res = mod.cancel_stale_runs(
            env=_env(EVENT_NAME="push"),
            now_epoch=NOW_EPOCH,
            monotonic_fn=lambda: 100.0,
            graphql_fn=lambda *_a: _mq_response([SHA_LIVE]),
            list_runs_fn=lambda _api, _repo, wf, _tok, _t: runs_by_wf[wf],
            cancel_run_fn=lambda _api, _repo, rid, _tok, _t: cancelled.append(rid) or 202,
            log=lambda _m: None,
        )
        self.assertEqual(cancelled, [])
        self.assertEqual(res["cancelled"], [])

    def test_graphql_failure_null_truncation_and_non_queued_null_headcommit_disable_absence_cancel(self) -> None:
        bad_responses = [
            lambda *_a: (_ for _ in ()).throw(RuntimeError("502 Bad Gateway")),
            lambda *_a: {"data": {"repository": {"mergeQueue": None}}},
            lambda *_a: _mq_response([SHA_LIVE], has_next_page=True),
            lambda *_a: {"errors": [{"message": "rate limited"}]},
            lambda *_a: _mq_response([SHA_LIVE], extra_nodes=[{"state": "AWAITING_CHECKS", "headCommit": None}]),
            lambda *_a: _mq_response([SHA_LIVE], extra_nodes=[{"state": "MERGEABLE", "headCommit": {"oid": "bad"}}]),
        ]
        for idx, gql in enumerate(bad_responses):
            with self.subTest(case=idx):
                cancelled: list[int] = []
                runs_by_wf = {
                    "pipeline.yml": [
                        _run(401, SHA_STALE, age_s=600.0),  # absent, but live_shas is None -> must NOT cancel
                        _run(402, SHA_FAILED, age_s=5.0),  # failed sibling -> MUST still cancel
                    ],
                    "pion-station.yml": [],
                    "pion-station-main.yml": [],
                    "pion-ui.yml": [],
                }
                res = mod.cancel_stale_runs(
                    env=_env(
                        EVENT_NAME="workflow_run",
                        TRIGGER_RUN_ID="400",
                        TRIGGER_HEAD_SHA=SHA_FAILED,
                        TRIGGER_CONCLUSION="timed_out",
                        TRIGGER_WORKFLOW_PATH=".github/workflows/pion-ui.yml",
                    ),
                    now_epoch=NOW_EPOCH,
                    monotonic_fn=lambda: 100.0,
                    graphql_fn=gql,
                    list_run_jobs_fn=lambda *_a: _gate_jobs("pion-ui-gate", conclusion="timed_out"),
                    list_runs_fn=lambda _api, _repo, wf, _tok, _t: runs_by_wf[wf],
                    cancel_run_fn=lambda _api, _repo, rid, _tok, _t: cancelled.append(rid) or 202,
                    log=lambda _m: None,
                )
                self.assertIsNone(res["live_shas"])
                self.assertEqual(cancelled, [402])

    def test_queued_entry_with_null_headcommit_still_allows_absence_cancel(self) -> None:
        cancelled: list[int] = []
        runs_by_wf = {
            "pipeline.yml": [_run(451, SHA_STALE, age_s=120.0)],
            "pion-station.yml": [],
            "pion-station-main.yml": [],
            "pion-ui.yml": [],
        }
        res = mod.cancel_stale_runs(
            env=_env(EVENT_NAME="push"),
            now_epoch=NOW_EPOCH,
            monotonic_fn=lambda: 100.0,
            graphql_fn=lambda *_a: _mq_response([SHA_LIVE], extra_nodes=[{"state": "QUEUED", "headCommit": None}]),
            list_runs_fn=lambda _api, _repo, wf, _tok, _t: runs_by_wf[wf],
            cancel_run_fn=lambda _api, _repo, rid, _tok, _t: cancelled.append(rid) or 202,
            log=lambda _m: None,
        )
        self.assertEqual(res["live_shas"], {SHA_LIVE})
        self.assertEqual(cancelled, [451])

    def test_ignores_non_merge_group_completed_and_self_workflow(self) -> None:
        cancelled: list[int] = []
        runs_by_wf = {
            "pipeline.yml": [
                _run(501, SHA_STALE, event="push", age_s=600.0),
                _run(502, SHA_STALE, event="pull_request", age_s=600.0),
                _run(503, SHA_STALE, event="schedule", age_s=600.0),
                _run(504, SHA_STALE, event="workflow_dispatch", age_s=600.0),
                _run(505, SHA_STALE, status="completed", age_s=600.0),
                _run(506, SHA_STALE, path=".github/workflows/mq-cancel-stale.yml", age_s=600.0),
            ],
            "pion-station.yml": [],
            "pion-station-main.yml": [],
            "pion-ui.yml": [],
        }
        mod.cancel_stale_runs(
            env=_env(EVENT_NAME="push"),
            now_epoch=NOW_EPOCH,
            monotonic_fn=lambda: 100.0,
            graphql_fn=lambda *_a: _mq_response([]),
            list_runs_fn=lambda _api, _repo, wf, _tok, _t: runs_by_wf[wf],
            cancel_run_fn=lambda _api, _repo, rid, _tok, _t: cancelled.append(rid) or 202,
            log=lambda _m: None,
        )
        self.assertEqual(cancelled, [])

    def test_409_and_404_tolerated_idempotently(self) -> None:
        codes = {601: 409, 602: 404, 603: 202}
        runs_by_wf = {
            "pipeline.yml": [
                _run(601, SHA_STALE, age_s=120.0),
                _run(602, SHA_STALE, age_s=120.0),
                _run(603, SHA_STALE, age_s=120.0),
            ],
            "pion-station.yml": [],
            "pion-station-main.yml": [],
            "pion-ui.yml": [],
        }
        res = mod.cancel_stale_runs(
            env=_env(EVENT_NAME="push"),
            now_epoch=NOW_EPOCH,
            monotonic_fn=lambda: 100.0,
            graphql_fn=lambda *_a: _mq_response([]),
            list_runs_fn=lambda _api, _repo, wf, _tok, _t: runs_by_wf[wf],
            cancel_run_fn=lambda _api, _repo, rid, _tok, _t: codes[rid],
            log=lambda _m: None,
        )
        self.assertEqual(res["already_finished"], [601, 602])
        self.assertEqual(res["cancelled"], [603])

    def test_30s_budget_exceeded_fails_open(self) -> None:
        # Advance clock past 30s budget after first cancellation.
        ticks = iter([0.0, 1.0, 2.0, 3.0, 31.0, 32.0])
        cancelled: list[int] = []
        runs_by_wf = {
            "pipeline.yml": [
                _run(701, SHA_STALE, age_s=120.0),
                _run(702, SHA_STALE, age_s=120.0),
            ],
            "pion-station.yml": [],
            "pion-station-main.yml": [_run(703, SHA_STALE, age_s=120.0)],
            "pion-ui.yml": [],
        }
        res = mod.cancel_stale_runs(
            env=_env(EVENT_NAME="push"),
            now_epoch=NOW_EPOCH,
            monotonic_fn=lambda: next(ticks, 35.0),
            graphql_fn=lambda *_a: _mq_response([]),
            list_runs_fn=lambda _api, _repo, wf, _tok, _t: runs_by_wf[wf],
            cancel_run_fn=lambda _api, _repo, rid, _tok, _t: cancelled.append(rid) or 202,
            log=lambda _m: None,
        )
        self.assertTrue(res["budget_exceeded"])
        self.assertEqual(cancelled, [701])

    def test_pion_station_gate_failure_cancels_same_sha_siblings(self) -> None:
        cancelled: list[int] = []
        runs_by_wf = {
            "pipeline.yml": [_run(801, SHA_FAILED, status="in_progress", age_s=5.0)],
            "pion-station.yml": [_run(800, SHA_FAILED, age_s=5.0)],
            "pion-station-main.yml": [_run(802, SHA_FAILED, status="queued", age_s=5.0)],
            "pion-ui.yml": [_run(803, SHA_LIVE, status="in_progress", age_s=5.0)],
        }
        res = mod.cancel_stale_runs(
            env=_env(
                EVENT_NAME="workflow_run",
                TRIGGER_RUN_ID="800",
                TRIGGER_HEAD_SHA=SHA_FAILED,
                TRIGGER_CONCLUSION="failure",
                TRIGGER_WORKFLOW_PATH=".github/workflows/pion-station.yml",
            ),
            now_epoch=NOW_EPOCH,
            monotonic_fn=lambda: 100.0,
            graphql_fn=lambda *_a: _mq_response([SHA_LIVE, SHA_FAILED]),
            list_run_jobs_fn=lambda *_a: _gate_jobs("pion-station-gate", conclusion="failure"),
            list_runs_fn=lambda _api, _repo, wf, _tok, _t: runs_by_wf[wf],
            cancel_run_fn=lambda _api, _repo, rid, _tok, _t: cancelled.append(rid) or 202,
            log=lambda _m: None,
        )
        self.assertEqual(res["failed_sha"], SHA_FAILED)
        self.assertEqual(cancelled, [801, 802])
        self.assertEqual(res["cancelled"], [801, 802])


if __name__ == "__main__":
    unittest.main()
