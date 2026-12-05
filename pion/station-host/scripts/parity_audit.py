#!/usr/bin/env python3
"""Deterministic Node -> Pion Station parity & completeness audit script.

Outputs machine-verifiable JSON (--json) or Markdown summary (--summary) covering:
  A. All station/src/**/*.ts files (line counts, subdir stats, Pion coverage status)
  B. All station/test/*.test.ts files (imports, test_type, Pion coverage status & objective criteria)
  C. All HTTP routes in station/src/api/routes/*.ts (+ admin/module routes) vs pion/station-host
  D. All Peer RPC & Hub protocol methods in station/src/ vs pion/station-host
  E. All MCP tools & parameters in station/src/tools/ & agents/modules vs pion/station-host/host_sessions/src/mcp.pion
  F. Zero-tolerance 501 / stub / hardcoded-empty-object scanner across pion/station-host non-test .pion files
"""

from __future__ import annotations

import argparse
import collections
import json
import os
import re
import sys
from pathlib import Path
from typing import Any


def find_repo_root(explicit: str | None) -> Path:
    if explicit:
        return Path(explicit).resolve()
    here = Path(__file__).resolve()
    for p in [here, *here.parents]:
        if (p / "station" / "src").is_dir() and (p / "pion" / "station-host").is_dir():
            return p
    raise SystemExit("Cannot locate monoid repository root; pass --repo <path>")


def read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace")


def normalize_regex_route(raw_pat: str) -> str:
    """Convert JS regex route literal like /^\\/*profiles\\/+([^/]+)\\/+check(?:\\/.*)?$/ to /profiles/:param/check."""
    s = raw_pat.strip()
    if s.startswith("/"):
        s = s[1:]
    # strip trailing flags & /
    s = re.sub(r"/[gimsuy]*$", "", s)
    s = s.lstrip("^").rstrip("$")
    # remove optional trailing slash / suffix like (?:\/.*)? or \/? or \/*
    s = re.sub(r"\(\?:\\?/\.\*\)\??", "", s)
    # handle sessions.ts/threads.ts negative-lookahead action dispatcher
    s = re.sub(r"\(\?:\\/\+\(\?!.*$", "/:action", s)
    s = re.sub(r"\\/\?", "", s)
    s = re.sub(r"\\/\*", "/", s)
    s = re.sub(r"\\/\+", "/", s)
    s = s.replace(r"\/", "/")
    # replace capture groups and character classes with :param
    s = re.sub(r"\(\[\^/\]\+\)", ":param", s)
    s = re.sub(r"\[\^/\]\+", ":param", s)
    s = re.sub(r"\(\[0-9a-f\]\{[0-9,]+\}\)", ":id", s)
    s = re.sub(r"\(\\d\+\)", ":num", s)
    s = re.sub(r"\(\\d\)", ":num", s)
    s = re.sub(r"\([^)]+\)", ":param", s)
    s = re.sub(r"/+", "/", s)
    if not s.startswith("/"):
        s = "/" + s
    if len(s) > 1 and s.endswith("/"):
        s = s[:-1]
    return s


def canonical_route_key(method: str, path: str) -> str:
    """Normalize parameter names so /sessions/:key/archive and /sessions/:param/archive match."""
    segs = []
    for seg in path.strip("/").split("/"):
        if not seg:
            continue
        if seg.startswith(":") or seg in ("*", "**"):
            segs.append(":_")
        else:
            segs.append(seg)
    return f"{method.upper()} /{'/'.join(segs)}"


# ---------------------------------------------------------------------------
# Index Pion files once
# ---------------------------------------------------------------------------

def collect_pion_index(repo: Path) -> dict[str, Any]:
    host_files: list[Path] = []
    station_files: list[Path] = []
    main_files: list[Path] = []

    for base, out in [
        (repo / "pion" / "station-host", host_files),
        (repo / "pion" / "station" / "packages", station_files),
        (repo / "pion" / "station-main" / "packages", main_files),
    ]:
        if not base.is_dir():
            continue
        for root, _, files in os.walk(base):
            if "/proto/" in root or "/.pion-cache/" in root:
                continue
            for f in sorted(files):
                if f.endswith((".pion", ".c", ".h")):
                    out.append(Path(root) / f)

    def is_test_pion(p: Path) -> bool:
        s = p.as_posix()
        return p.name.endswith("_test.pion") or "/tests/" in s or "/integration/" in s

    host_prod = [p for p in host_files if not is_test_pion(p)]
    host_tests = [p for p in host_files if is_test_pion(p)]
    station_prod = [p for p in station_files if not is_test_pion(p)]
    station_tests = [p for p in station_files if is_test_pion(p)]
    main_prod = [p for p in main_files if not is_test_pion(p)]
    main_tests = [p for p in main_files if is_test_pion(p)]

    return {
        "host_prod": host_prod,
        "host_tests": host_tests,
        "station_prod": station_prod,
        "station_tests": station_tests,
        "main_prod": main_prod,
        "main_tests": main_tests,
    }


# ---------------------------------------------------------------------------
# Part A: station/src/**/*.ts
# ---------------------------------------------------------------------------

SUBDIR_PION_MAP: dict[str, dict[str, Any]] = {
    "accounts": {
        "status": "partial_or_stub",
        "counterparts": [
            "pion/station-host/host_sessions/src/profiles_member.pion",
            "pion/station-host/host_sessions/src/profile_jobs.pion",
            "pion/station-host/host_sessions/src/claude_token.pion",
            "pion/station-host/host_sessions/src/accounts_of.pion",
            "pion/station-host/host_upkeep/src/machine_logins.pion",
        ],
        "reason": "Core profile/token/machine-login flows exist in host_sessions & host_upkeep, but fusion/pace/auto-decisions/skill-share/reset-quota routes are missing or 501.",
    },
    "adb": {
        "status": "covered",
        "counterparts": [
            "pion/station-host/host_devices/src/adb.pion",
            "pion/station-host/host_devices/src/phone_adb_auth.pion",
            "pion/station-host/host_devices/src/phone_adb_proto.pion",
            "pion/station-host/host_devices/src/phone_control.pion",
            "pion/station-host/host_devices/src/phone_send.pion",
        ],
        "reason": "Phone ADB auth/proto/tunnel/revokes/MCP tools implemented in host_devices.",
    },
    "agenthome": {
        "status": "covered",
        "counterparts": [
            "pion/station-host/host_sessions/src/agent_transcripts.pion",
            "pion/station-host/host_upkeep/src/share_homes.pion",
        ],
        "reason": "Profile home & transcript symlinks handled in host_sessions & host_upkeep.",
    },
    "agents": {
        "status": "partial_or_stub",
        "counterparts": [
            "pion/station/packages/sessions_agents/src/",
            "pion/station/packages/parse_claude/src/",
            "pion/station/packages/parse_codex/src/",
            "pion/station/packages/parse_cursor/src/",
            "pion/station/packages/parse_pi/src/",
            "pion/station/packages/parse_acp/src/",
            "pion/station/packages/parse_dsh/src/",
            "pion/station-host/host_sessions/src/acp.pion",
            "pion/station-host/host_sessions/src/warm_agents.pion",
            "pion/station-host/host_sessions/src/sandbox.pion",
        ],
        "reason": "All 6 runtime parsers & warm/ACP/sandbox drivers ported; some helper/bug-report/model-probe edges remain partial.",
    },
    "api": {
        "status": "partial_or_stub",
        "counterparts": [
            "pion/station-host/host_http/src/",
            "pion/station-host/host_sessions/src/members.pion",
            "pion/station-host/host_sessions/src/member_reads.pion",
            "pion/station-host/host_main/src/admin_parts.pion",
            "pion/station/packages/reader_serve/src/",
        ],
        "reason": "Core member reads/events/batch/marks/uploads/drive/vault covered; many admin-api & route modules (board, presets, stars, projects, network, context, diagnostics, progress, mcp-servers, feedback, updates) missing or stubbed.",
    },
    "browser": {
        "status": "partial_or_stub",
        "counterparts": [
            "pion/station-host/host_connects/src/browser.pion",
            "pion/station-host/host_main/src/admin_screens_browser.pion",
            "pion/station-host/host_sessions/src/mcp_devices_connects.pion",
        ],
        "reason": "Browser WS door & Farview proto exist in host_connects, but browser screen launch returns 501 and sign-in/vault cookie injection is partial.",
    },
    "cloud": {
        "status": "covered",
        "counterparts": [
            "pion/station-host/host_mesh/src/cloud_entry.pion",
            "pion/station-host/host_mesh/src/lock_crypto.pion",
            "pion/station-host/host_mesh/src/lock_state.pion",
            "pion/station-host/host_mesh/src/member_lock.pion",
        ],
        "reason": "Cloud enrollment, CAS lock verification, personal/workspace locks, and cloud_entry race ported in host_mesh.",
    },
    "comma": {
        "status": "partial_or_stub",
        "counterparts": [
            "pion/station-host/host_connects/src/comma_tasks.pion",
            "pion/station-host/host_connects/src/comma_worker.pion",
            "pion/station-host/host_sessions/src/comma_indexes.pion",
        ],
        "reason": "Comma tasks & index keeper exist, but CMFT v2 (/v1/connect cmft.dispatch/usage/draft & host_isolated MCP) is missing in host_sessions (noted in mcp.pion:126).",
    },
    "connects": {
        "status": "partial_or_stub",
        "counterparts": [
            "pion/station-host/host_connects/src/actor.pion",
            "pion/station-host/host_connects/src/channels.pion",
            "pion/station-host/host_connects/src/live_connects.pion",
            "pion/station-host/host_connects/src/connect_config.pion",
        ],
        "reason": "Connects actor & channels live in host_connects; remote connects & connect move/reconnect admin routes are partial.",
    },
    "device": {
        "status": "missing",
        "counterparts": [],
        "reason": "station/src/device/tools.ts (local device fs/runtime.probe/session.start bridge) has no direct counterpart in pion/station-host.",
    },
    "devices": {
        "status": "partial_or_stub",
        "counterparts": [
            "pion/station-host/host_devices/src/actor.pion",
            "pion/station-host/host_devices/src/device_tunnel.pion",
            "pion/station-host/host_devices/src/mcp_handlers.pion",
        ],
        "reason": "USB/ADB/device_list/device_use exist in host_devices, but AirPlay, Android TV, device_control MCP tool, and pairing routes are missing or 501.",
    },
    "drive": {
        "status": "covered",
        "counterparts": [
            "pion/station-host/host_connects/src/drive.pion",
            "pion/station-host/host_connects/src/drive_http.pion",
            "pion/station-host/host_connects/src/drive_http_ops.pion",
            "pion/station-host/host_connects/src/drive_view.pion",
            "pion/station-host/host_connects/src/drive_zip.pion",
        ],
        "reason": "Drive roots/list/stat/read/upload/mkdir/rename/remove/zip/stage/grant covered in host_connects (cross-station transfers intentionally 501).",
    },
    "elevation": {
        "status": "missing",
        "counterparts": [],
        "reason": "No elevation module or /elevation route in pion/station-host.",
    },
    "feedback": {
        "status": "missing",
        "counterparts": [],
        "reason": "feedback_send / feedback_reply tools and feedback module are not wired in pion/station-host (schemas only in station_tools).",
    },
    "feishu": {
        "status": "covered",
        "counterparts": [
            "pion/station-host/host_connects/src/feishu_frame.pion",
            "pion/station-host/host_connects/src/live_connects.pion",
            "pion/station-host/host_connects/src/net_api.pion",
            "pion/station-host/host_sessions/src/mcp_devices_connects.pion",
        ],
        "reason": "Feishu frame/WS/API & feishu_api MCP tool implemented in host_connects & host_sessions.",
    },
    "git-identity": {
        "status": "missing",
        "counterparts": [],
        "reason": "No /git-identities route or git_identity MCP handler in pion/station-host.",
    },
    "group": {
        "status": "covered",
        "counterparts": [
            "pion/station-host/host_connects/src/group_comma.pion",
            "pion/station-host/host_connects/src/group_io.pion",
            "pion/station-host/host_connects/src/group_link.pion",
            "pion/station-host/host_connects/src/group_state.pion",
            "pion/station-host/host_connects/src/group_worker.pion",
        ],
        "reason": "Group IM connect worker, proto, link, and state ported in host_connects.",
    },
    "helper": {
        "status": "partial_or_stub",
        "counterparts": [
            "pion/station-host/host_devices/src/",
            "pion/station-host/host_main/src/",
        ],
        "reason": "Helper grants/files partly represented via host_devices/host_sessions permissions, no full HelperApp parity.",
    },
    "jobs": {
        "status": "covered",
        "counterparts": [
            "pion/station-main/packages/station_jobs/src/",
            "pion/station/packages/sessions_jobs_live/src/",
            "pion/station/packages/sessions_remote/src/",
            "pion/station-host/host_sessions/src/jobs.pion",
            "pion/station-host/host_sessions/src/remote.pion",
        ],
        "reason": "JobManager, remote tasks, dirsync, and preview ported in station_jobs, sessions_jobs_live, sessions_remote, and host_sessions.",
    },
    "links": {
        "status": "missing",
        "counterparts": [],
        "reason": "actions-run / link preview modules not implemented in pion/station-host.",
    },
    "logins": {
        "status": "covered",
        "counterparts": [
            "pion/station-host/host_sessions/src/logins.pion",
            "pion/station-host/host_sessions/src/profile_logins.pion",
        ],
        "reason": "CLI logins & admin profile logins implemented in host_sessions.",
    },
    "mesh": {
        "status": "covered",
        "counterparts": [
            "pion/station-host/host_mesh/src/",
            "pion/station/packages/front/src/",
            "pion/station/packages/front_wire/src/",
        ],
        "reason": "Iroh mesh front, peer RPC, member door, hub link, lock sync, ways, and xshare implemented in host_mesh & front.",
    },
    "models": {
        "status": "missing",
        "counterparts": [],
        "reason": "Local model server discovery (Ollama/llama.cpp/LM Studio/Portato) not implemented in pion/station-host.",
    },
    "move": {
        "status": "covered",
        "counterparts": [
            "pion/station-host/host_sessions/src/move.pion",
            "pion/station-host/host_sessions/src/move_station.pion",
            "pion/station-host/host_upkeep/src/handover_out.pion",
            "pion/station-host/host_upkeep/src/connects_move.pion",
        ],
        "reason": "Chat move & whole-station move/handover implemented in host_sessions & host_upkeep (POST /retire intentionally off).",
    },
    "ops": {
        "status": "partial_or_stub",
        "counterparts": [
            "pion/station-main/packages/station_ops/src/",
            "pion/station-host/host_main/src/",
            "pion/station-host/host_runtime/src/",
        ],
        "reason": "Config, i18n, paths, restart, health covered; heap.ts/cpu-profile.ts are V8-only (node_only_bootstrap).",
    },
    "passwords": {
        "status": "covered",
        "counterparts": [
            "pion/station-host/host_passwords/src/",
            "pion/station-host/host_vault/src/password_exec.pion",
        ],
        "reason": "Password manager service, routes, and MCP tools implemented in host_passwords & host_vault.",
    },
    "platform": {
        "status": "covered",
        "counterparts": [
            "pion/station-main/packages/station_sys/src/",
            "pion/station-host/host_native/",
            "pion/station-host/host_runtime/",
        ],
        "reason": "OS/process/fs/signal/net platform abstractions implemented in station_sys, host_native, and host_runtime.",
    },
    "projects": {
        "status": "missing",
        "counterparts": [],
        "reason": "project_manage MCP tool & /projects* routes not implemented in pion/station-host.",
    },
    "read": {
        "status": "covered",
        "counterparts": [
            "pion/station/packages/reader_data/src/",
            "pion/station/packages/reader_serve/src/",
            "pion/station/packages/readops_core/src/",
            "pion/station/packages/readops_chats/src/",
            "pion/station/packages/readops_local/src/",
            "pion/station/packages/readops_views/src/",
            "pion/station/packages/readops_usage/src/",
            "pion/station/packages/builders_core/src/",
            "pion/station/packages/builders_index/src/",
            "pion/station/packages/builders_legacy/src/",
            "pion/station/packages/builders_recent/src/",
            "pion/station/packages/builders_requested/src/",
            "pion/station/packages/builders_stateful/src/",
        ],
        "reason": "All readers, readops, and builders are implemented in pure Pion in pion/station (mb-reader.ts/pool.ts are Node wrappers).",
    },
    "replica": {
        "status": "covered",
        "counterparts": [
            "pion/station/packages/builders_replica/src/",
            "pion/station-host/host_upkeep/src/copies.pion",
            "pion/station-host/host_upkeep/src/copies_serve.pion",
            "pion/station-host/host_upkeep/src/copies_s3.pion",
            "pion/station-host/host_main/src/take_back.pion",
        ],
        "reason": "Replica export, restore, carry, S3 backup, and peer copies implemented in builders_replica, host_upkeep, and host_main.",
    },
    "rescue": {
        "status": "partial_or_stub",
        "counterparts": [
            "pion/station-main/packages/station_tools/src/schemas.pion",
        ],
        "reason": "station_rescue schema exists in station_tools, but rescue client/trust/MCP dispatch missing in host_sessions.",
    },
    "resources": {
        "status": "covered",
        "counterparts": [
            "pion/station-host/host_upkeep/src/process_watch.pion",
            "pion/station-host/host_main/src/admin_ops.pion",
        ],
        "reason": "Process watch & /parts/route/resources implemented in host_upkeep & host_main.",
    },
    "rig": {
        "status": "covered",
        "counterparts": [
            "pion/station-main/packages/station_rig/src/",
            "pion/station-host/host_devices/src/rig.pion",
            "pion/station-host/host_devices/src/rig_auth.pion",
            "pion/station-host/host_main/src/rig.pion",
        ],
        "reason": "Rig mode, signed grants, and tunnel endpoints implemented in station_rig, host_devices, and host_main.",
    },
    "rigs": {
        "status": "covered",
        "counterparts": [
            "pion/station-host/host_devices/src/rig_handlers.pion",
            "pion/station-host/host_devices/src/rig_peer_rpc.pion",
            "pion/station-host/host_sessions/src/member_rigs.pion",
        ],
        "reason": "Rig management, member routes, peer RPCs, and station_use tool implemented.",
    },
    "screens": {
        "status": "partial_or_stub",
        "counterparts": [
            "pion/station-host/host_main/src/admin_screens_browser.pion",
            "pion/station-host/host_sessions/src/mcp_devices_connects.pion",
        ],
        "reason": "Screen/computer MCP tools return headless unavailable stubs; simulator/screen-hub HTTP routes missing.",
    },
    "search": {
        "status": "covered",
        "counterparts": [
            "pion/station/packages/builders_search/src/",
            "pion/station/packages/memory/src/",
            "pion/station-host/host_upkeep/src/search.pion",
            "pion/station-host/host_sessions/src/mcp.pion",
        ],
        "reason": "Full-text search, execution history search, and skill_read implemented in builders_search, host_upkeep, and host_sessions.",
    },
    "secret-run": {
        "status": "covered",
        "counterparts": [
            "pion/station-host/host_vault/src/run_command.pion",
            "pion/station-host/host_vault/src/run_socket.pion",
            "pion/station-host/host_vault/src/proxy.pion",
            "pion/station-host/host_vault/src/ssh.pion",
        ],
        "reason": "Secret-run proxy, socket, SSH agent, and command execution implemented in host_vault.",
    },
    "sessions": {
        "status": "covered",
        "counterparts": [
            "pion/station/packages/sessions_core/src/",
            "pion/station/packages/sessions_actors/src/",
            "pion/station/packages/reader_sessions/src/",
            "pion/station-host/host_sessions/src/",
        ],
        "reason": "SessionsApp, actors, turn lifecycle, handover, waiting timers, and MCP server implemented in pion/station & host_sessions.",
    },
    "share": {
        "status": "covered",
        "counterparts": [
            "pion/station-host/host_upkeep/src/share.pion",
            "pion/station-host/host_upkeep/src/share_lend.pion",
            "pion/station-host/host_upkeep/src/share_move.pion",
            "pion/station-host/host_upkeep/src/share_take.pion",
            "pion/station-host/host_main/src/memory.pion",
        ],
        "reason": "Profile sharing, lending, taking, and memory/skill sync implemented in host_upkeep & host_main.",
    },
    "slack": {
        "status": "covered",
        "counterparts": [
            "pion/station-host/host_connects/src/net_api.pion",
            "pion/station-host/host_connects/src/live_connects.pion",
            "pion/station-host/host_sessions/src/slack_cards.pion",
            "pion/station-host/host_sessions/src/mcp_devices_connects.pion",
        ],
        "reason": "Slack Socket Mode, Block Kit cards, and slack_api MCP tool implemented in host_connects & host_sessions.",
    },
    "store": {
        "status": "covered",
        "counterparts": [
            "pion/station-main/packages/station_store/src/",
            "pion/station/packages/sql_db/src/",
            "pion/station/packages/sqlite_ffi/src/",
        ],
        "reason": "SQLite schema, migrations, transactions, and read/write helpers ported in station_store & sql_db.",
    },
    "terminals": {
        "status": "covered",
        "counterparts": [
            "pion/station-host/host_connects/src/terminals.pion",
            "pion/station-host/host_connects/src/terminal_hub.pion",
            "pion/station-host/host_connects/src/terminal_runner.pion",
            "pion/station-host/host_sessions/src/members.pion",
        ],
        "reason": "PTY terminal hub, runner, and member routes/duplex implemented in host_connects & host_sessions.",
    },
    "tools": {
        "status": "partial_or_stub",
        "counterparts": [
            "pion/station-main/packages/station_tools/src/",
            "pion/station-host/host_sessions/src/mcp.pion",
            "pion/station-host/host_sessions/src/mcp_devices_connects.pion",
        ],
        "reason": "Core chat/job/remote/vault/search/connects MCP tools implemented, but several tools (feedback, project_manage, mcp_servers, relays dispatch, station_retire, station_rescue, session_usage) are missing or unexposed.",
    },
    "updates": {
        "status": "partial_or_stub",
        "counterparts": [
            "pion/station-host/host_upkeep/src/",
            "pion/station-host/host_main/src/update_cli.pion",
        ],
        "reason": "Update CLI & check/feed exist in host_upkeep & host_main, but /updates/* member/admin routes are partial.",
    },
    "usage": {
        "status": "covered",
        "counterparts": [
            "pion/station/packages/builders_usage/src/",
            "pion/station/packages/readops_usage/src/",
        ],
        "reason": "Usage counter & outflow/usage readops implemented in pion/station.",
    },
    "vault": {
        "status": "covered",
        "counterparts": [
            "pion/station-host/host_vault/src/",
            "pion/station-main/packages/station_vault/src/",
        ],
        "reason": "Vault store, locked/plain, grants, member routes, restore, and secret_* tools implemented in host_vault & station_vault.",
    },
    "xshare": {
        "status": "covered",
        "counterparts": [
            "pion/station-host/host_mesh/src/xshare.pion",
        ],
        "reason": "Cross-workspace xshare implemented in host_mesh/src/xshare.pion.",
    },
}

NODE_ONLY_FILES = {
    "station/src/services.ts": "Effect Layer composition root (Node-only DI wiring).",
    "station/src/ops/heap.ts": "V8 heap snapshot/profiling (Node-only).",
    "station/src/ops/cpu-profile.ts": "V8 CPU profiler (Node-only).",
    "station/src/read/mb-reader.ts": "Node-side spawner for stillfail-pion reader/builder subprocesses.",
    "station/src/read/pool.ts": "Node-side worker pool wrapper around stillfail-pion.",
    "station/src/read/readers.ts": "Node-side reader interface.",
    "station/src/sessions/packed-mb.ts": "Node-side wrapper for stillfail-pion --builder packed.",
    "station/src/sessions/footprint.ts": "Node-side wrapper for stillfail-pion --builder footprint.",
    "station/src/sessions/conversation-backfill.ts": "Node-side wrapper for stillfail-pion --builder conversation-backfill.",
    "station/src/sessions/post-block-builder.ts": "Node-side wrapper for stillfail-pion --builder post-blocks.",
    "station/src/sessions/sandbox-name-builder.ts": "Node-side wrapper for stillfail-pion --builder sandbox-names.",
    "station/src/sessions/session-count-builder.ts": "Node-side wrapper for stillfail-pion --builder session-counts.",
    "station/src/sessions/session-directory-builder.ts": "Node-side wrapper for stillfail-pion --builder session-directory.",
    "station/src/sessions/workspace-activity-builder.ts": "Node-side wrapper for stillfail-pion --builder workspace-activity.",
    "station/src/sessions/live-locator.ts": "Node-side wrapper for stillfail-pion --builder live-locator.",
    "station/src/sessions/live-location-protocol.ts": "Node-side protocol glue for live-locator.",
    "station/src/jobs/admit.ts": "Node-side wrapper for pion/station admit package.",
    "station/src/jobs/process-jobs-builder.ts": "Node-side wrapper for stillfail-pion --builder session-up-jobs.",
}


def audit_station_src(repo: Path) -> dict[str, Any]:
    src_root = repo / "station" / "src"
    files: list[dict[str, Any]] = []
    subdir_stats: dict[str, dict[str, Any]] = collections.defaultdict(
        lambda: {"files": 0, "lines": 0, "covered": 0, "partial_or_stub": 0, "missing": 0, "node_only_bootstrap": 0}
    )

    for root, _, fnames in os.walk(src_root):
        for fname in sorted(fnames):
            if not fname.endswith(".ts"):
                continue
            p = Path(root) / fname
            rel = p.relative_to(repo).as_posix()
            sub_rel = p.relative_to(src_root).as_posix()
            subdir = sub_rel.split("/")[0] if "/" in sub_rel else "(root)"
            lines = len(read_text(p).splitlines())

            if rel in NODE_ONLY_FILES:
                status = "node_only_bootstrap"
                counterparts = []
                reason = NODE_ONLY_FILES[rel]
            elif subdir == "(root)":
                if fname in ("main.ts", "cli.ts", "features.ts"):
                    status = "covered"
                    counterparts = ["pion/station-host/host_main/src/main.pion", "pion/station-host/host_main/src/commands.pion"]
                    reason = "Entrypoint/CLI/features flags have direct counterparts in host_main."
                else:
                    status = "node_only_bootstrap"
                    counterparts = []
                    reason = "Node composition/parts wiring (services.ts / parts.ts)."
            elif rel.startswith("station/src/read/"):
                status = "node_only_bootstrap"
                counterparts = ["pion/station/packages/reader_data/src/", "pion/station/packages/readops_core/src/"]
                reason = "Node-side reader/builder IPC shim; actual logic runs in stillfail-pion."
            elif subdir in SUBDIR_PION_MAP:
                info = SUBDIR_PION_MAP[subdir]
                status = info["status"]
                counterparts = info["counterparts"]
                reason = info["reason"]
            else:
                status = "missing"
                counterparts = []
                reason = f"No mapped Pion module for subdir {subdir}."

            files.append({
                "path": rel,
                "subdir": subdir,
                "lines": lines,
                "status": status,
                "pion_counterparts": counterparts,
                "reason": reason,
            })
            st = subdir_stats[subdir]
            st["files"] += 1
            st["lines"] += lines
            st[status] += 1

    files.sort(key=lambda x: x["path"])
    totals = collections.Counter(f["status"] for f in files)
    return {
        "total_files": len(files),
        "total_lines": sum(f["lines"] for f in files),
        "status_counts": dict(totals),
        "by_subdir": dict(sorted(subdir_stats.items())),
        "files": files,
    }


# ---------------------------------------------------------------------------
# Part B: station/test/*.test.ts (all 963)
# ---------------------------------------------------------------------------

def collect_pion_test_corpus(repo: Path) -> dict[str, Any]:
    e2e_files = sorted((repo / "pion" / "station-host" / "tests" / "e2e").glob("*.test.ts"))
    e2e_names = {p.name: read_text(p) for p in e2e_files}
    side_files = sorted((repo / "station" / "side").glob("*.test.ts"))
    side_pion = [p.name for p in side_files if "pion" in p.name or "STILLFAIL_MB_STATION_BIN" in read_text(p)]
    return {"e2e_names": e2e_names, "side_pion": side_pion}


def classify_test_file(path: Path, txt: str, pion_corpus: dict[str, Any]) -> dict[str, Any]:
    name = path.name
    imports = re.findall(r"""from\s+["']([^"']+)["']""", txt)
    src_imports = sorted({imp.split("../src/")[1].split("/")[0] for imp in imports if "../src/" in imp})

    runs_pion_bin = "STILLFAIL_MB_STATION_BIN" in txt or "stillfail-station-pion" in txt
    uses_mb_reader = "stillfail-pion" in txt or "mb-reader" in txt or "mbReader" in txt or "readerBinary" in txt
    uses_sqlite = "DatabaseSync" in txt or "openStore" in txt or "stillfail.db" in txt or "store" in src_imports
    uses_http = "api" in src_imports or "fetch(" in txt or "createServer" in txt or "admin" in txt
    uses_hub = "sessions" in src_imports or "hub" in txt.lower()
    uses_spawn = "spawn(" in txt or "execFile" in txt or "fork(" in txt
    is_legacy = (
        "legacy" in name
        or "compat" in name
        or "oldest" in name
        or "node-only" in name
        or "station-pion-sync" in name
        or "src-sync-calls" in name
        or "main-thread-waits" in name
    )

    # 1. Determine test_type (exact 8-enum)
    if runs_pion_bin:
        test_type = "already_runs_pion"
    elif is_legacy:
        test_type = "legacy_compat"
    elif name.startswith("mb-") or "mb-actor" in txt or "mb_actor" in txt or uses_mb_reader and "sessions" in src_imports and not uses_http:
        test_type = "mb_actor"
    elif uses_spawn and ("e2e" in name or "handover" in name or "restart" in name or "launcher" in name):
        test_type = "e2e_process"
    elif uses_http and ("api" in src_imports or "/admin" in txt or "routes/" in txt):
        test_type = "http_api"
    elif uses_hub and ("sessions" in src_imports or "hub" in src_imports or "agents" in src_imports):
        test_type = "hub_session"
    elif uses_sqlite or "read" in src_imports or "store" in src_imports:
        test_type = "sqlite_store_reader"
    else:
        test_type = "pure_unit"

    # 2. Determine pion_status & sub_status with objective criterion
    # Check if a corresponding e2e test exists in pion/station-host/tests/e2e/
    e2e_match = None
    stem = name.replace(".test.ts", "")
    for ename in pion_corpus["e2e_names"]:
        estem = ename.replace(".test.ts", "")
        if estem == stem or (stem.startswith("mb-") and estem.endswith(stem[3:])):
            e2e_match = f"pion/station-host/tests/e2e/{ename}"
            break

    if runs_pion_bin:
        pion_status = "ALREADY_COVERED_ON_PION"
        sub_status = "already_runs_pion_bin"
        criterion = "Test already invokes STILLFAIL_MB_STATION_BIN / stillfail-station-pion directly."
    elif e2e_match:
        pion_status = "ALREADY_COVERED_ON_PION"
        sub_status = "covered_in_pion_e2e"
        criterion = f"Restored black-box test exists at {e2e_match}."
    elif any(k in name for k in ("heap", "cpu-profile", "main-thread-waits", "src-sync-calls", "station-pion-sync", "node-only", "services-layer")):
        pion_status = "NODE_ONLY"
        sub_status = "node_only_runtime"
        criterion = "Tests Node/V8-specific invariant (main-thread sync calls, V8 heap/CPU, Effect Layer DI, or TS-Pion sync guard)."
    elif set(src_imports) <= {"ops"} and any(k in txt for k in ("heap", "cpuProfile", "v8")):
        pion_status = "NODE_ONLY"
        sub_status = "node_only_runtime"
        criterion = "Tests Node/V8 runtime behavior with no Pion counterpart."
    elif test_type == "mb_actor" or (uses_mb_reader and not uses_http and set(src_imports) <= {"read", "store", "sessions", "usage", "search", "replica", "vault", "jobs"}):
        pion_status = "ALREADY_COVERED_ON_PION"
        sub_status = "covered_in_pion_station_packages"
        criterion = "Exercises stillfail-pion (--builder/--serve/--sessions) directly; underlying logic is in pion/station/packages/*."
    elif test_type in ("http_api", "e2e_process") or (
        "api" in src_imports and ("admin" in txt or "member" in txt or "route" in txt)
    ):
        pion_status = "NEEDS_HARNESS_OR_PORT"
        sub_status = "harness_adaptable_to_pion"
        criterion = "Black-box HTTP/process/mesh test that can target stillfail-station-pion binary by adapting test harness."
    else:
        pion_status = "NEEDS_HARNESS_OR_PORT"
        sub_status = "needs_pion_port"
        criterion = f"In-process TypeScript test ({test_type}) importing [{', '.join(src_imports) or 'none'}]; requires porting assertions to Pion unit/integration tests."

    return {
        "path": f"station/test/{name}",
        "imports": src_imports,
        "test_type": test_type,
        "pion_status": pion_status,
        "sub_status": sub_status,
        "criterion": criterion,
    }


def audit_station_tests(repo: Path) -> dict[str, Any]:
    pion_corpus = collect_pion_test_corpus(repo)
    test_files = sorted((repo / "station" / "test").glob("*.test.ts"))
    results = [classify_test_file(p, read_text(p), pion_corpus) for p in test_files]

    by_type = collections.Counter(r["test_type"] for r in results)
    by_status = collections.Counter(r["pion_status"] for r in results)
    by_sub = collections.Counter(r["sub_status"] for r in results)

    return {
        "total_tests": len(results),
        "by_test_type": dict(sorted(by_type.items())),
        "by_pion_status": dict(sorted(by_status.items())),
        "by_sub_status": dict(sorted(by_sub.items())),
        "pion_host_e2e_count": len(pion_corpus["e2e_names"]),
        "pion_side_test_count": len(pion_corpus["side_pion"]),
        "tests": results,
    }


# ---------------------------------------------------------------------------
# Part C: HTTP Routes
# ---------------------------------------------------------------------------

def extract_node_routes(repo: Path) -> list[dict[str, Any]]:
    routes: list[dict[str, Any]] = []
    seen = set()

    def add_route(method: str, pat_raw: str, source: str, group: str) -> None:
        norm = normalize_regex_route(pat_raw)
        key = (method.upper(), norm, source)
        if key in seen:
            return
        seen.add(key)
        routes.append({
            "method": method.upper(),
            "path": norm,
            "canonical": canonical_route_key(method, norm),
            "source": source,
            "group": group,
        })

    # 1. station/src/api/routes/*.ts
    for p in sorted((repo / "station" / "src" / "api" / "routes").glob("*.ts")):
        rel = p.relative_to(repo).as_posix()
        txt = read_text(p)
        for m in re.finditer(r"""route\(\s*"([A-Z]+)"\s*,\s*(/[^,]+?/[a-z]*)\s*,""", txt):
            add_route(m.group(1), m.group(2), rel, "api/routes")
        for m in re.finditer(r"""method:\s*"([A-Z]+)"\s*,\s*pattern:\s*(/[^,]+?/[a-z]*)\s*,""", txt, re.S):
            add_route(m.group(1), m.group(2), rel, "api/routes")

    # 2. station/src/api/admin.ts
    admin_p = repo / "station" / "src" / "api" / "admin.ts"
    admin_txt = read_text(admin_p)
    admin_rel = admin_p.relative_to(repo).as_posix()
    for m in re.finditer(r"""method:\s*"([A-Z]+)"\s*,\s*pattern:\s*(/[^,]+?/[a-z]*)\s*,""", admin_txt, re.S):
        add_route(m.group(1), m.group(2), admin_rel, "api/admin")
    # simActions routes
    for m in re.finditer(r"""route\(\s*"([a-z-]+)"\s*,""", admin_txt):
        add_route("POST", f"/screens/:param/{m.group(1)}", admin_rel, "api/admin")

    # 3. Module routes (devices, rigs, terminals, move, elevation, screens, git-identity, connects)
    extra_files = [
        "station/src/devices/module.ts",
        "station/src/rigs/module.ts",
        "station/src/terminals/module.ts",
        "station/src/move/routes.ts",
        "station/src/elevation/module.ts",
        "station/src/screens/service-module.ts",
        "station/src/git-identity/module.ts",
        "station/src/connects/workspace.ts",
    ]
    for erel in extra_files:
        ep = repo / erel
        if not ep.is_file():
            continue
        etxt = read_text(ep)
        for m in re.finditer(r"""method:\s*"([A-Z]+)"\s*,\s*pattern:\s*(/[^,]+?/[a-z]*)\s*,""", etxt, re.S):
            add_route(m.group(1), m.group(2), erel, "module")

    return routes


def extract_pion_routes(repo: Path) -> tuple[dict[str, list[dict[str, Any]]], set[str]]:
    """Collect registered routes in pion/station-host and pion/station/packages/reader_serve."""
    pion_map: dict[str, list[dict[str, Any]]] = collections.defaultdict(list)
    stub_501_canonicals: set[str] = set()

    def reg(method: str, path: str, file_rel: str, is_501: bool = False) -> None:
        c = canonical_route_key(method, path)
        pion_map[c].append({"method": method.upper(), "path": path, "file": file_rel, "is_501": is_501})
        if is_501:
            stub_501_canonicals.add(c)

    def normalize_pion_path(p: str) -> str:
        if p.startswith("/admin-api"):
            p = p[len("/admin-api"):] or "/"
        elif p.startswith("/parts/route"):
            p = p[len("/parts/route"):] or "/"
        return p

    # Known static + pattern routes in reader_serve/src/proto.pion & serve.pion
    for m, p in [
        ("GET", "/chats"),
        ("GET", "/sessions"),
        ("GET", "/sessions/:key"),
        ("GET", "/sessions/:key/timeline"),
        ("GET", "/threads"),
        ("GET", "/threads/:id"),
        ("GET", "/threads/:id/entries"),
        ("GET", "/threads/:id/letters"),
        ("GET", "/jobs"),
        ("GET", "/jobs/:id"),
        ("GET", "/jobs/:id/log"),
        ("POST", "/changed/chats"),
        ("POST", "/changed/shared"),
        ("POST", "/changed/sessions"),
        ("POST", "/changed/threads"),
        ("POST", "/batch"),
        ("GET", "/events"),
        ("PUT", "/threads/:id/read"),
        ("PUT", "/threads/:id/hidden"),
        ("PUT", "/threads/:id/muted"),
        ("PUT", "/threads/:id/keep"),
        ("DELETE", "/threads/:id/keep"),
        ("PUT", "/sessions/:key/pin"),
        ("DELETE", "/sessions/:key/pin"),
        ("POST", "/sessions/:key/title"),
    ]:
        reg(m, p, "pion/station/packages/reader_serve/src/proto.pion")

    # Scan pion/station-host non-test files for route registrations
    # 1) mount("METHOD", "/admin-api/...", ...) & routes.get/add/pattern
    for root, _, files in os.walk(repo / "pion" / "station-host"):
        if "/proto/" in root or "/tests/" in root:
            continue
        for f in sorted(files):
            if not f.endswith(".pion") or f.endswith("_test.pion"):
                continue
            fp = Path(root) / f
            rel = fp.relative_to(repo).as_posix()
            txt = read_text(fp)

            for m in re.finditer(r"""mount\(\s*"([A-Z]+)"\s*,\s*"([^"]+)"\s*,""", txt):
                reg(m.group(1), normalize_pion_path(m.group(2)), rel)

            for m in re.finditer(r"""routes\.(get|post|put|delete|add|pattern)\(\s*(?:"([A-Z]+)"\s*,\s*)?"([^"]+)"\s*,""", txt):
                fn_kind = m.group(1)
                meth = m.group(2) or ("GET" if fn_kind == "get" else "POST")
                p = normalize_pion_path(m.group(3))
                if p == "/browser/sign-ins/:id/:action":
                    for act in ("fill", "fill-for", "self", "deny"):
                        reg(meth, f"/browser/sign-ins/:id/{act}", rel)
                else:
                    reg(meth, p, rel)

            # Member door pattern matches like ("POST", "/drive/mkdir") or ("GET", "/vaults")
            for m in re.finditer(r"""\(\s*"([A-Z]+)"\s*,\s*"(/[^"]+)"\s*\)\s*(?:\||=>)""", txt):
                p = m.group(2)
                if rel == "pion/station-host/host_vault/src/member_routes.pion" and not p.startswith("/vault/") and p != "/vault":
                    p = "/vault" + p
                reg(m.group(1), p, rel)

            # Explicit path == "/..." or api == "/..." with method check
            for m in re.finditer(r"""(?:ask\.method|method)\s*==\s*"([A-Z]+)"\s*&&\s*(?:path|api)\s*==\s*"([^"]+)" """, txt):
                reg(m.group(1), m.group(2), rel)
            for m in re.finditer(r"""if\s+method\s*!=\s*"([A-Z]+)"\s*\|\|\s*api\s*!=\s*"([^"]+)" """, txt):
                reg(m.group(1), m.group(2), rel)

    # Explicit member_route / vault / passwords / profiles_member / signin_admin / move / rigs / terminals / files
    explicit_host_routes = [
        ("POST", "/sessions", "pion/station-host/host_sessions/src/members.pion", False),
        ("POST", "/sessions/:key/archive", "pion/station-host/host_sessions/src/members.pion", False),
        ("POST", "/sessions/:key/compact", "pion/station-host/host_sessions/src/members.pion", False),
        ("POST", "/sessions/:key/retry", "pion/station-host/host_sessions/src/members.pion", False),
        ("POST", "/sessions/:key/settings", "pion/station-host/host_sessions/src/members.pion", False),
        ("POST", "/threads/:id/messages", "pion/station-host/host_sessions/src/members.pion", False),
        ("PUT", "/threads/:id/closed-card", "pion/station-host/host_sessions/src/members.pion", False),
        ("GET", "/tools/access", "pion/station-host/host_sessions/src/members.pion", False),
        ("GET", "/status", "pion/station-host/host_sessions/src/members.pion", False),
        ("GET", "/copies/settings", "pion/station-host/host_sessions/src/members.pion", False),
        ("PUT", "/threads/:id/dismissed", "pion/station-host/host_sessions/src/member_marks.pion", False),
        ("POST", "/uploads", "pion/station-host/host_sessions/src/member_files.pion", False),
        ("POST", "/uploads/parts", "pion/station-host/host_sessions/src/member_files.pion", False),
        ("GET", "/sessions/:key/files", "pion/station-host/host_sessions/src/member_files.pion", False),
        ("GET", "/sessions/:key/parts", "pion/station-host/host_sessions/src/member_files.pion", False),
        ("GET", "/overview", "pion/station-host/host_sessions/src/profiles_member.pion", False),
        ("POST", "/profiles/claude-token", "pion/station-host/host_sessions/src/profiles_member.pion", False),
        ("POST", "/profiles/:id/login-token", "pion/station-host/host_sessions/src/profiles_member.pion", False),
        ("POST", "/profiles/:id/check", "pion/station-host/host_sessions/src/profiles_member.pion", True),
        ("POST", "/profiles/:id/quota", "pion/station-host/host_sessions/src/profiles_member.pion", False),
        ("POST", "/profiles/:id/share", "pion/station-host/host_sessions/src/profiles_member.pion", False),
        ("POST", "/profiles/machine", "pion/station-host/host_sessions/src/signin_admin.pion", False),
        ("POST", "/logins", "pion/station-host/host_sessions/src/signin_admin.pion", False),
        ("DELETE", "/logins/:id", "pion/station-host/host_sessions/src/signin_admin.pion", False),
        ("POST", "/logins/:id/code", "pion/station-host/host_sessions/src/signin_admin.pion", True),
        ("GET", "/profiles/:id/login", "pion/station-host/host_sessions/src/signin_admin.pion", False),
        ("POST", "/profiles/:id/login", "pion/station-host/host_sessions/src/signin_admin.pion", False),
        ("DELETE", "/profiles/:id/login", "pion/station-host/host_sessions/src/signin_admin.pion", False),
        ("POST", "/profiles/:id/login-code", "pion/station-host/host_sessions/src/signin_admin.pion", True),
        ("GET", "/move", "pion/station-host/host_sessions/src/move.pion", False),
        ("POST", "/move", "pion/station-host/host_sessions/src/move.pion", False),
        ("POST", "/move/back", "pion/station-host/host_sessions/src/move.pion", False),
        ("GET", "/moved", "pion/station-host/host_sessions/src/move.pion", False),
        ("GET", "/retire/preview", "pion/station-host/host_sessions/src/move.pion", False),
        ("POST", "/retire", "pion/station-host/host_sessions/src/move.pion", False),
        ("GET", "/terminals", "pion/station-host/host_sessions/src/members.pion", False),
        ("POST", "/terminals/:id/end", "pion/station-host/host_sessions/src/members.pion", False),
        ("GET", "/rigs", "pion/station-host/host_sessions/src/member_rigs.pion", False),
        ("GET", "/rigs/requests", "pion/station-host/host_sessions/src/members.pion", False),
        ("GET", "/rigs/:id/log", "pion/station-host/host_sessions/src/member_rigs.pion", False),
        ("POST", "/rigs/:id/add", "pion/station-host/host_sessions/src/member_rigs.pion", False),
        ("POST", "/rigs/:id/settings", "pion/station-host/host_sessions/src/member_rigs.pion", False),
        ("POST", "/rigs/:id/devices", "pion/station-host/host_sessions/src/member_rigs.pion", False),
        ("POST", "/rigs/:id/full", "pion/station-host/host_sessions/src/member_rigs.pion", False),
        ("POST", "/rigs/:id/join", "pion/station-host/host_sessions/src/member_rigs.pion", False),
        ("POST", "/rigs/requests/:id/decide", "pion/station-host/host_sessions/src/member_rigs.pion", False),
        ("POST", "/rigs/requests/:id/revoke", "pion/station-host/host_sessions/src/member_rigs.pion", False),
        ("POST", "/drive/transfers", "pion/station-host/host_connects/src/drive_http.pion", True),
        ("GET", "/drive/transfers", "pion/station-host/host_main/src/admin_drive.pion", False),
        ("GET", "/drive/watch", "pion/station-host/host_main/src/admin_drive.pion", False),
        ("POST", "/screens/browser", "pion/station-host/host_main/src/admin_screens_browser.pion", True),
        ("GET", "/vault/secrets", "pion/station-host/host_vault/src/member_routes.pion", False),
        ("POST", "/vault/secrets", "pion/station-host/host_vault/src/member_routes.pion", False),
        ("PUT", "/vault/secrets/:id", "pion/station-host/host_vault/src/member_routes.pion", False),
        ("DELETE", "/vault/secrets/:id", "pion/station-host/host_vault/src/member_routes.pion", False),
        ("GET", "/vault/requests", "pion/station-host/host_vault/src/member_routes.pion", False),
        ("POST", "/vault/requests/:id/decide", "pion/station-host/host_vault/src/member_routes.pion", False),
        ("POST", "/vault/requests/:id/revoke", "pion/station-host/host_vault/src/member_routes.pion", False),
        ("GET", "/vault/history", "pion/station-host/host_vault/src/history_route.pion", False),
        ("GET", "/vault/uses", "pion/station-host/host_vault/src/member_routes.pion", False),
        ("GET", "/vault/plain", "pion/station-host/host_vault/src/member_routes.pion", False),
        ("POST", "/vault/plain", "pion/station-host/host_vault/src/member_routes.pion", False),
        ("DELETE", "/vault/plain/:id", "pion/station-host/host_vault/src/member_routes.pion", False),
        ("GET", "/vault/devices", "pion/station-host/host_vault/src/member_routes.pion", False),
        ("POST", "/vault/restore", "pion/station-host/host_vault/src/restore.pion", False),
        ("GET", "/passwords", "pion/station-host/host_passwords/src/routes.pion", False),
        ("POST", "/passwords/unlock", "pion/station-host/host_passwords/src/routes.pion", False),
        ("POST", "/passwords/lock", "pion/station-host/host_passwords/src/routes.pion", False),
        ("GET", "/host", "pion/station-host/host_main/src/admin_ops.pion", False),
        ("POST", "/devices", "pion/station-host/host_devices/src/", False),
        ("GET", "/devices", "pion/station-host/host_devices/src/", False),
        ("GET", "/stars", "pion/station-host/host_sessions/src/member_records.pion", False),
        ("PUT", "/stars", "pion/station-host/host_sessions/src/member_records.pion", False),
        ("GET", "/board/drafts", "pion/station-host/host_sessions/src/member_records.pion", False),
        ("PUT", "/board/drafts", "pion/station-host/host_sessions/src/member_records.pion", False),
        ("GET", "/machine-logins", "pion/station-host/host_sessions/src/logins_tool.pion", False),
        ("GET", "/machine-logins/:id", "pion/station-host/host_sessions/src/logins_tool.pion", False),
        ("DELETE", "/machine-logins/:id", "pion/station-host/host_sessions/src/logins_tool.pion", False),
        ("POST", "/machine-logins/:id/answer", "pion/station-host/host_sessions/src/logins_tool.pion", False),
        ("GET", "/workspaces", "pion/station-host/host_mesh/src/member_lock.pion", False),
        ("POST", "/workspaces/join", "pion/station-host/host_mesh/src/member_lock.pion", False),
    ]
    for m, p, frel, is501 in explicit_host_routes:
        if (repo / frel).exists():
            reg(m, p, frel, is501)

    return pion_map, stub_501_canonicals


def audit_http_routes(repo: Path) -> dict[str, Any]:
    node_routes = extract_node_routes(repo)
    pion_map, stub_501 = extract_pion_routes(repo)

    covered = []
    routes_501 = []
    missing = []

    for r in node_routes:
        c = r["canonical"]
        if c in pion_map:
            is501 = c in stub_501 or any(x["is_501"] for x in pion_map[c])
            entry = {**r, "pion_handlers": pion_map[c], "status": "stub_501" if is501 else "covered"}
            if is501:
                routes_501.append(entry)
            else:
                covered.append(entry)
        else:
            missing.append({**r, "pion_handlers": [], "status": "missing"})

    return {
        "total_node_routes": len(node_routes),
        "api_routes_ts_count": sum(1 for r in node_routes if r["group"] == "api/routes"),
        "covered_count": len(covered),
        "stub_501_count": len(routes_501),
        "missing_count": len(missing),
        "stub_501_routes": routes_501,
        "missing_routes": missing,
        "covered_routes": covered,
    }


# ---------------------------------------------------------------------------
# Part D: Peer / Hub RPCs
# ---------------------------------------------------------------------------

THIRD_PARTY_PREFIXES = (
    "assistant.", "agents.", "chat.", "conversations.", "files.", "users.", "reactions.",
    "fs.", "runtime.", "space.", "topic.", "decision.", "stats.", "auth.",
)

def extract_node_rpcs(repo: Path) -> list[dict[str, Any]]:
    rpcs: dict[str, dict[str, Any]] = {}

    def add(method: str, kind: str, source: str) -> None:
        if method in ("store.deliverySettled",):
            return
        if kind == "peer_rpc" and method.startswith(THIRD_PARTY_PREFIXES):
            # Keep session.*, task.*, etc.; skip Slack/Group/Device-bridge internal strings
            if not method.startswith(("task.", "session.")):
                return
        if method not in rpcs:
            rpcs[method] = {"method": method, "kind": kind, "sources": [source]}
        elif source not in rpcs[method]["sources"]:
            rpcs[method]["sources"].append(source)

    # 1. Hub protocol methods from station/src/mesh/hub-protocol.ts & comma/surface.ts
    hp_path = repo / "station" / "src" / "mesh" / "hub-protocol.ts"
    hp_txt = read_text(hp_path)
    for m in re.finditer(r"""(?:type:\s*|case\s+)"([a-z]+\.[a-z.]+)" """, hp_txt):
        add(m.group(1), "hub_protocol", "station/src/mesh/hub-protocol.ts")
    for m in re.finditer(r"""(?:type:\s*|case\s+)"([a-z]+\.[a-z.]+)"(?=\s*[:;,\}\|])""", hp_txt):
        add(m.group(1), "hub_protocol", "station/src/mesh/hub-protocol.ts")

    # 2. Peer RPCs & Hub dispatch methods across station/src/
    for root, _, files in os.walk(repo / "station" / "src"):
        for f in sorted(files):
            if not f.endswith(".ts") or f.endswith(".test.ts"):
                continue
            p = Path(root) / f
            rel = p.relative_to(repo).as_posix()
            txt = read_text(p)
            # Match method === "x.y", case "x.y", method: "x.y"
            for m in re.finditer(r"""(?:method\s*[!=]==?\s*|case\s+|method:\s*)"([a-z][a-zA-Z0-9_-]*\.[a-zA-Z0-9_.-]+)"(?=\s*[:),;\]\}&|])""", txt):
                meth = m.group(1)
                if meth.startswith(("e.g.", "v1.", "v2.", "node.")):
                    continue
                kind = "hub_protocol" if meth.startswith(("cmft.", "ask.", "tell.", "state.", "inbox.", "sleep.", "wake.", "fanout.", "client.")) else "peer_rpc"
                add(meth, kind, rel)

    return sorted(rpcs.values(), key=lambda x: (x["kind"], x["method"]))


def extract_pion_rpcs(repo: Path) -> dict[str, list[str]]:
    handled: dict[str, list[str]] = collections.defaultdict(list)
    prefixes: list[tuple[str, str]] = []

    for root, _, files in os.walk(repo / "pion" / "station-host"):
        if "/proto/" in root or "/tests/" in root:
            continue
        for f in sorted(files):
            if not f.endswith(".pion") or f.endswith("_test.pion"):
                continue
            fp = Path(root) / f
            rel = fp.relative_to(repo).as_posix()
            txt = read_text(fp)

            # Plane::serve(["m1", "prefix."], ...)
            for m in re.finditer(r"""\.serve\(\s*\[([^\]]+)\]""", txt):
                for s in re.findall(r'"([^"]+)"', m.group(1)):
                    if s.endswith("."):
                        prefixes.append((s, rel))
                    else:
                        handled[s].append(rel)

            # Direct method == "..." or case "..." in peer/hub handlers
            for m in re.finditer(r"""(?:method\s*==\s*|op\s*==\s*|kind\s*==\s*|"(?:ask|tell|state|inbox|sleep|wake|fanout|client)\.[a-z.]+"|"[a-z][a-zA-Z0-9_-]*\.[a-zA-Z0-9_.-]+")""", txt):
                s = m.group(0)
                for q in re.findall(r'"([a-z][a-zA-Z0-9_-]*\.[a-zA-Z0-9_.-]+)"', s):
                    handled[q].append(rel)

            # Outbound/helper calls to station_mesh::hub_* codecs in host_mesh
            hub_codec_map = {
                "station_mesh::hub_state_put": "state.put",
                "station_mesh::hub_state_sync": "state.sync",
                "station_mesh::hub_inbox_ack": "inbox.ack",
                "station_mesh::hub_reply": "ask.ok",
                "station_mesh::hub_ask": "ask.in",
            }
            for sym, meth in hub_codec_map.items():
                if sym in txt:
                    handled[meth].append(rel)

    # Expand prefixes against known node RPCs later, so return both exact & prefixes
    return {"exact": {k: sorted(set(v)) for k, v in handled.items()}, "prefixes": prefixes}


def audit_rpcs(repo: Path) -> dict[str, Any]:
    node_rpcs = extract_node_rpcs(repo)
    pion_rpcs = extract_pion_rpcs(repo)
    exact = pion_rpcs["exact"]
    prefixes = pion_rpcs["prefixes"]

    covered = []
    missing = []
    for r in node_rpcs:
        m = r["method"]
        files = list(exact.get(m, []))
        for pref, frel in prefixes:
            if m.startswith(pref) and frel not in files:
                files.append(frel)
        if files:
            covered.append({**r, "pion_handlers": sorted(set(files)), "status": "covered"})
        else:
            missing.append({**r, "pion_handlers": [], "status": "missing"})

    return {
        "total_node_rpcs": len(node_rpcs),
        "covered_count": len(covered),
        "missing_count": len(missing),
        "missing_by_kind": dict(collections.Counter(r["kind"] for r in missing)),
        "missing_rpcs": missing,
        "covered_rpcs": covered,
    }


# ---------------------------------------------------------------------------
# Part E: MCP Tools & Parameters
# ---------------------------------------------------------------------------

def extract_node_mcp_tools(repo: Path) -> list[dict[str, Any]]:
    tools: list[dict[str, Any]] = []
    seen = set()

    for root, _, files in os.walk(repo / "station" / "src"):
        for f in sorted(files):
            if not f.endswith(".ts") or f.endswith(".test.ts"):
                continue
            p = Path(root) / f
            rel = p.relative_to(repo).as_posix()
            txt = read_text(p)
            if "inputSchema" not in txt:
                continue

            # Split by tool definitions: name: "<tool>", ... inputSchema: { ... properties: { ... } }
            for m in re.finditer(r"""name:\s*"([a-z0-9_]+)"\s*,""", txt):
                tname = m.group(1)
                if tname in seen:
                    continue
                # Look ahead up to next tool or 4000 chars for inputSchema.properties
                chunk = txt[m.start():m.start() + 5000]
                next_tool = re.search(r"""\n\s*name:\s*"[a-z0-9_]+"\s*,""", chunk[20:])
                if next_tool:
                    chunk = chunk[:20 + next_tool.start()]
                if "inputSchema" not in chunk:
                    continue
                seen.add(tname)
                props: list[str] = []
                pm = re.search(r"""properties:\s*\{""", chunk)
                if pm:
                    sub = chunk[pm.end():]
                    # Brace-match properties object
                    depth = 1
                    idx = 0
                    while idx < len(sub) and depth > 0:
                        if sub[idx] == "{":
                            depth += 1
                        elif sub[idx] == "}":
                            depth -= 1
                        idx += 1
                    props_body = sub[:idx - 1] if depth == 0 else sub[:1500]
                    # Top-level keys at depth 0 inside props_body
                    d = 0
                    for line in props_body.splitlines():
                        if d == 0:
                            km = re.match(r"""^\s*([a-zA-Z0-9_]+)\s*:\s*\{""", line)
                            if km:
                                props.append(km.group(1))
                        d += line.count("{") - line.count("}")
                tools.append({
                    "name": tname,
                    "source": rel,
                    "params": sorted(set(props)),
                })

    tools.sort(key=lambda x: x["name"])
    return tools


def audit_mcp_tools(repo: Path) -> dict[str, Any]:
    node_tools = extract_node_mcp_tools(repo)
    mcp_path = repo / "pion" / "station-host" / "host_sessions" / "src" / "mcp.pion"
    mcp_dc_path = repo / "pion" / "station-host" / "host_sessions" / "src" / "mcp_devices_connects.pion"
    dev_mcp_path = repo / "pion" / "station-host" / "host_devices" / "src" / "mcp_handlers.pion"

    mcp_txt = read_text(mcp_path)
    mcp_dc_txt = read_text(mcp_dc_path)
    dev_mcp_txt = read_text(dev_mcp_path)

    # Concatenate all host_* + station_jobs + station_tools/dispatch.pion files (excluding schemas.pion & tests)
    # to check whether a tool's parameter is referenced anywhere in its Pion handler chain.
    handler_dirs = [
        repo / "pion" / "station-host" / "host_sessions" / "src",
        repo / "pion" / "station-host" / "host_vault" / "src",
        repo / "pion" / "station-host" / "host_passwords" / "src",
        repo / "pion" / "station-host" / "host_connects" / "src",
        repo / "pion" / "station-host" / "host_devices" / "src",
        repo / "pion" / "station-host" / "host_upkeep" / "src",
        repo / "pion" / "station-host" / "host_mesh" / "src",
        repo / "pion" / "station-main" / "packages" / "station_jobs" / "src",
    ]
    handler_chunks = [mcp_txt, mcp_dc_txt, dev_mcp_txt]
    dispatch_p = repo / "pion" / "station-main" / "packages" / "station_tools" / "src" / "dispatch.pion"
    if dispatch_p.is_file():
        handler_chunks.append(read_text(dispatch_p))
    for hdir in handler_dirs:
        if hdir.is_dir():
            for p in sorted(hdir.glob("*.pion")):
                if not p.name.endswith("_test.pion"):
                    handler_chunks.append(read_text(p))
    all_pion_handler_txt = "\n".join(handler_chunks)

    # Parse exposed tools in mcp_visible_decls
    vis_m = re.search(r"fn mcp_visible_decls\(.*?\n\}", mcp_txt, re.S)
    vis_txt = vis_m.group(0) if vis_m else ""
    exposed_names = set(re.findall(r'"([a-z0-9_]+)"', vis_txt))
    # Also include is_password_tool / is_devices_tool / is_connects_tool
    for helper_txt in (mcp_txt, mcp_dc_txt):
        for hm in re.finditer(r"fn is_(?:password|devices|connects)_tool\(.*?\n\}", helper_txt, re.S):
            exposed_names.update(re.findall(r'"([a-z0-9_]+)"', hm.group(0)))

    # Parse dispatched tools in tools/call (match case arms `"tool" |` (not `||`) or `"tool" =>` or `name == "tool"`)
    dispatched_names = set(re.findall(r'"([a-z0-9_]+)"\s*(?:\|(?!\|)|=>)', mcp_txt + "\n" + mcp_dc_txt))
    for hm in re.finditer(r'if name == "([a-z0-9_]+)"', mcp_dc_txt):
        dispatched_names.add(hm.group(1))
    # station_tool is handled specially at top of tools/call
    dispatched_names.add("station_tool")

    missing_tools = []
    exposed_not_dispatched = []
    stubbed_tools = []
    tools_with_ignored_params = []
    covered_tools = []

    for t in node_tools:
        tname = t["name"]
        is_exposed = tname in exposed_names
        is_dispatched = tname in dispatched_names
        is_headless_stub = tname in ("screen", "computer", "permissions")

        ignored = [p for p in t["params"] if f'"{p}"' not in all_pion_handler_txt]

        entry = {
            "name": tname,
            "source": t["source"],
            "exposed_in_mcp_list": is_exposed,
            "dispatched_in_mcp_call": is_dispatched,
            "headless_stub": is_headless_stub,
            "params": t["params"],
            "ignored_params": ignored,
        }

        if not is_dispatched and is_exposed:
            exposed_not_dispatched.append(entry)
        elif not is_dispatched:
            missing_tools.append(entry)
        elif is_headless_stub:
            stubbed_tools.append(entry)
        else:
            covered_tools.append(entry)

        if is_dispatched and ignored:
            tools_with_ignored_params.append(entry)

    return {
        "total_node_tools": len(node_tools),
        "covered_count": len(covered_tools),
        "stubbed_count": len(stubbed_tools),
        "exposed_not_dispatched_count": len(exposed_not_dispatched),
        "missing_count": len(missing_tools),
        "missing_tools": missing_tools,
        "exposed_not_dispatched": exposed_not_dispatched,
        "stubbed_tools": stubbed_tools,
        "tools_with_ignored_params": tools_with_ignored_params,
    }


# ---------------------------------------------------------------------------
# Part F: Zero-tolerance 501 & stub scanner
# ---------------------------------------------------------------------------

STUB_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("http_501", re.compile(r"\b501\b")),
    ("not_implemented", re.compile(r"not (?:yet )?implemented", re.I)),
    ("not_supported", re.compile(r"not supported", re.I)),
    ("not_lent", re.compile(r"\bnot lent\b", re.I)),
    ("does_not_check", re.compile(r"does not check", re.I)),
    ("headless_unavailable", re.compile(r"unavailable on headless", re.I)),
]

HARDCODED_STUB_FILES = {
    "pion/station-host/host_main/src/admin_parts.pion",
    "pion/station-host/host_main/src/admin_ops.pion",
    "pion/station-host/host_main/src/admin_screens_browser.pion",
}

HARDCODED_STUB_RE = re.compile(
    r'parts_json_ok\(base_codec::json_obj\(\[\]\)\)'
    r'|parts_json_ok\(base_codec::json_bool\(false\)\)'
    r'|"not shared"'
    r'|\("(?:sharing|xshare|gpus|viewers|controlledBy|views)",\s*base_codec::json_(?:obj|arr)\(\[\]\)\)'
)


def audit_stubs_and_501(repo: Path) -> dict[str, Any]:
    findings: list[dict[str, Any]] = []
    seen = set()

    for root, _, files in os.walk(repo / "pion" / "station-host"):
        if "/proto/" in root or "/tests/" in root:
            continue
        for f in sorted(files):
            if not f.endswith(".pion") or f.endswith("_test.pion"):
                continue
            fp = Path(root) / f
            rel = fp.relative_to(repo).as_posix()
            lines = read_text(fp).splitlines()
            for idx, line in enumerate(lines, 1):
                stripped = line.strip()
                if stripped.startswith("//"):
                    continue
                for kind, pat in STUB_PATTERNS:
                    if pat.search(line):
                        key = (rel, idx, kind)
                        if key not in seen:
                            seen.add(key)
                            findings.append({
                                "file": rel,
                                "line": idx,
                                "kind": kind,
                                "snippet": stripped[:180],
                            })
                # Hardcoded empty object / fixed constant return in admin_*.pion
                if rel in HARDCODED_STUB_FILES and HARDCODED_STUB_RE.search(line):
                    key = (rel, idx, "hardcoded_empty_stub")
                    if key not in seen:
                        seen.add(key)
                        findings.append({
                            "file": rel,
                            "line": idx,
                            "kind": "hardcoded_empty_stub",
                            "snippet": stripped[:180],
                        })

    by_kind = collections.Counter(x["kind"] for x in findings)
    return {
        "total_findings": len(findings),
        "by_kind": dict(sorted(by_kind.items())),
        "findings": findings,
    }


# ---------------------------------------------------------------------------
# Main & Formatting
# ---------------------------------------------------------------------------

def run_audit(repo: Path) -> dict[str, Any]:
    return {
        "part_a_station_src": audit_station_src(repo),
        "part_b_station_tests": audit_station_tests(repo),
        "part_c_http_routes": audit_http_routes(repo),
        "part_d_peer_and_hub_rpcs": audit_rpcs(repo),
        "part_e_mcp_tools": audit_mcp_tools(repo),
        "part_f_stubs_and_501": audit_stubs_and_501(repo),
    }


def format_summary(report: dict[str, Any]) -> str:
    a = report["part_a_station_src"]
    b = report["part_b_station_tests"]
    c = report["part_c_http_routes"]
    d = report["part_d_peer_and_hub_rpcs"]
    e = report["part_e_mcp_tools"]
    f = report["part_f_stubs_and_501"]

    lines: list[str] = []
    lines.append("# Pion Station Parity-Audit Baseline Summary")
    lines.append("")
    lines.append("## A. `station/src/**/*.ts` 全量源码清点")
    lines.append(f"- 总文件数: **{a['total_files']}** (`{a['total_lines']}` 行)")
    lines.append(f"- 状态分布: `covered={a['status_counts'].get('covered', 0)}`, `partial_or_stub={a['status_counts'].get('partial_or_stub', 0)}`, `missing={a['status_counts'].get('missing', 0)}`, `node_only_bootstrap={a['status_counts'].get('node_only_bootstrap', 0)}`")
    lines.append("")
    lines.append("| 子目录 | 文件数 | 行数 | covered | partial_or_stub | missing | node_only |")
    lines.append("|---|---:|---:|---:|---:|---:|---:|")
    for sub, st in a["by_subdir"].items():
        lines.append(f"| `{sub}` | {st['files']} | {st['lines']} | {st['covered']} | {st['partial_or_stub']} | {st['missing']} | {st['node_only_bootstrap']} |")

    lines.append("")
    lines.append("## B. `station/test/*.test.ts` 全量测试清点")
    lines.append(f"- 总测试文件数: **{b['total_tests']}**")
    lines.append(f"- Pion 覆盖归类: `ALREADY_COVERED_ON_PION={b['by_pion_status'].get('ALREADY_COVERED_ON_PION', 0)}`, `NEEDS_HARNESS_OR_PORT={b['by_pion_status'].get('NEEDS_HARNESS_OR_PORT', 0)}`, `NODE_ONLY={b['by_pion_status'].get('NODE_ONLY', 0)}`")
    lines.append(f"- 细分执行方式: {json.dumps(b['by_sub_status'], ensure_ascii=False)}")
    lines.append(f"- 测试类型分布: {json.dumps(b['by_test_type'], ensure_ascii=False)}")

    lines.append("")
    lines.append("## C. 全量 HTTP 路由对比")
    lines.append(f"- Node 路由总数: **{c['total_node_routes']}** (`api/routes/*.ts`: {c['api_routes_ts_count']})")
    lines.append(f"- `covered={c['covered_count']}`, `stub_501={c['stub_501_count']}`, `missing={c['missing_count']}`")
    if c["stub_501_routes"]:
        lines.append("- **501 路由**: " + ", ".join(f"`{r['method']} {r['path']}`" for r in c["stub_501_routes"]))
    if c["missing_routes"]:
        grouped: dict[str, list[str]] = collections.defaultdict(list)
        for r in c["missing_routes"]:
            seg = r["path"].strip("/").split("/")[0] or "(root)"
            grouped[seg].append(f"`{r['method']} {r['path']}`")
        lines.append("- **真实缺失路由（按前缀分组）**:")
        for grp in sorted(grouped):
            lines.append(f"  - **{grp}** ({len(grouped[grp])}): " + ", ".join(grouped[grp]))

    lines.append("")
    lines.append("## D. 全量 Peer / Hub RPC 对比")
    lines.append(f"- Node RPC 总数: **{d['total_node_rpcs']}**")
    lines.append(f"- `covered={d['covered_count']}`, `missing={d['missing_count']}` ({json.dumps(d['missing_by_kind'], ensure_ascii=False)})")
    if d["missing_rpcs"]:
        lines.append("- **缺失 RPC**: " + ", ".join(f"`{r['method']}` ({r['kind']})" for r in d["missing_rpcs"]))

    lines.append("")
    lines.append("## E. 全量 MCP 工具与参数对比")
    lines.append(f"- Node MCP 工具总数: **{e['total_node_tools']}**")
    lines.append(f"- `covered={e['covered_count']}`, `stubbed={e['stubbed_count']}`, `exposed_not_dispatched={e['exposed_not_dispatched_count']}`, `missing={e['missing_count']}`")
    if e["missing_tools"]:
        lines.append("- **缺失工具**: " + ", ".join(f"`{t['name']}`" for t in e["missing_tools"]))
    if e["exposed_not_dispatched"]:
        lines.append("- **已暴露但 tools/call 未派发**: " + ", ".join(f"`{t['name']}`" for t in e["exposed_not_dispatched"]))
    if e["stubbed_tools"]:
        lines.append("- **无头/桩工具**: " + ", ".join(f"`{t['name']}`" for t in e["stubbed_tools"]))
    if e["tools_with_ignored_params"]:
        lines.append("- **存在未引用/静默忽略参数的工具**: " + ", ".join(f"`{t['name']}` ({', '.join(t['ignored_params'])})" for t in e["tools_with_ignored_params"]))

    lines.append("")
    lines.append("## F. 零容忍假桩与 `501` 扫描")
    lines.append(f"- 总命中数: **{f['total_findings']}** ({json.dumps(f['by_kind'], ensure_ascii=False)})")
    for item in f["findings"]:
        lines.append(f"  - `{item['file']}:{item['line']}` [{item['kind']}] `{item['snippet']}`")

    return "\n".join(lines) + "\n"


def run_self_test(repo: Path, report: dict[str, Any]) -> None:
    a = report["part_a_station_src"]
    b = report["part_b_station_tests"]
    c = report["part_c_http_routes"]
    d = report["part_d_peer_and_hub_rpcs"]
    e = report["part_e_mcp_tools"]
    f = report["part_f_stubs_and_501"]

    assert a["total_files"] > 0 and len(a["files"]) == a["total_files"], "Part A file count mismatch"
    assert sum(a["status_counts"].values()) == a["total_files"], "Part A status sum mismatch"
    assert b["total_tests"] > 0 and len(b["tests"]) == b["total_tests"], "Part B test count mismatch"
    assert sum(b["by_pion_status"].values()) == b["total_tests"], "Part B pion_status sum mismatch"
    assert sum(b["by_sub_status"].values()) == b["total_tests"], "Part B sub_status sum mismatch"
    assert c["total_node_routes"] > 0 and (c["covered_count"] + c["stub_501_count"] + c["missing_count"]) == c["total_node_routes"], "Part C route sum mismatch"
    assert d["total_node_rpcs"] > 0 and (d["covered_count"] + d["missing_count"]) == d["total_node_rpcs"], "Part D RPC sum mismatch"
    assert e["total_node_tools"] > 0 and (e["covered_count"] + e["stubbed_count"] + e["exposed_not_dispatched_count"] + e["missing_count"]) == e["total_node_tools"], "Part E MCP sum mismatch"
    assert isinstance(f["findings"], list) and f["total_findings"] == len(f["findings"]), "Part F findings mismatch"
    # Verify JSON & summary serialization round-trip cleanly
    dumped = json.dumps(report, ensure_ascii=False)
    assert len(dumped) > 1000
    summary = format_summary(report)
    assert "## A." in summary and "## F." in summary
    print(f"parity_audit self-test ok: src={a['total_files']} tests={b['total_tests']} routes={c['total_node_routes']} rpcs={d['total_node_rpcs']} mcp={e['total_node_tools']} stubs={f['total_findings']}")


def main() -> None:
    ap = argparse.ArgumentParser(description="Node -> Pion Station parity audit")
    ap.add_argument("--repo", help="Path to monoid repository root")
    ap.add_argument("--json", action="store_true", help="Output full JSON baseline")
    ap.add_argument("--summary", action="store_true", help="Output Markdown summary")
    ap.add_argument("--self-test", action="store_true", help="Run fast deterministic self-checks")
    args = ap.parse_args()

    repo = find_repo_root(args.repo)
    report = run_audit(repo)

    if args.self_test:
        run_self_test(repo, report)
    elif args.json:
        print(json.dumps(report, indent=2, ensure_ascii=False))
    elif args.summary:
        print(format_summary(report))
    else:
        print(format_summary(report))


if __name__ == "__main__":
    main()
