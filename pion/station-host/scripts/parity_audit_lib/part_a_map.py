"""Part A map: which Pion packages and files carry each `station/src/<dir>`.

Each entry names its counterparts (every one checked to exist; a missing one is reported and keeps the module from
`covered`) and, where a gap is known that Parts C to F cannot see, a `cap` with why. A cap can only lower a status: what
a module is comes from its counterparts existing and from Parts C, D, E and F finding nothing missing, stubbed or
ignored in it."""

from __future__ import annotations

from typing import Any

SUBDIR_PION_MAP: dict[str, dict[str, Any]] = {
    "accounts": {
        "counterparts": [
            "pion/station-host/host_sessions/src/profiles_member.pion",
            "pion/station-host/host_sessions/src/profiles_crud.pion",
            "pion/station-host/host_sessions/src/profiles_pace.pion",
            "pion/station-host/host_sessions/src/profile_jobs.pion",
            "pion/station-host/host_sessions/src/profile_check.pion",
            "pion/station-host/host_sessions/src/profile_quota.pion",
            "pion/station-host/host_sessions/src/profile_quota_agy_kiro.pion",
            "pion/station-host/host_sessions/src/profile_reset.pion",
            "pion/station-host/host_sessions/src/profile_logins.pion",
            "pion/station-host/host_sessions/src/claude_token.pion",
            "pion/station-host/host_sessions/src/claude_oauth.pion",
            "pion/station-host/host_sessions/src/accounts_console.pion",
            "pion/station-host/host_sessions/src/colab_service.pion",
            "pion/station-host/host_upkeep/src/accounts_of.pion",
            "pion/station-host/host_upkeep/src/machine_logins.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "Profile CRUD, quota/check/reset-quota/pace/fusion/token/machine-login/Colab/OpenCode-Console renewal routes are implemented, but profile_logins.pion only runs interactive logins for claude/codex/grok (device-code/OAuth sign-in flows in accounts/kimi.ts, cursor.ts, copilot.ts, console.ts, login.ts remain partial).",
    },
    "adb": {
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
        "counterparts": [
            "pion/station-host/host_sessions/src/agent_transcripts.pion",
        ],
        "reason": "Profile home & transcript symlinks handled in host_sessions & host_upkeep.",
    },
    "agents": {
        "counterparts": [
            "pion/station/packages/sessions_agents/src/",
            "pion/station/packages/parse_claude/src/",
            "pion/station/packages/parse_codex/src/",
            "pion/station/packages/parse_cursor/src/",
            "pion/station/packages/parse_pi/src/",
            "pion/station/packages/parse_acp/src/",
            "pion/station/packages/parse_dsh/src/",
            "pion/station-main/packages/station_drivers/src/",
            "pion/station-host/host_sessions/src/acp.pion",
            "pion/station-host/host_sessions/src/acp_runtimes.pion",
            "pion/station-host/host_sessions/src/acp_warm.pion",
            "pion/station-host/host_sessions/src/codex.pion",
            "pion/station-host/host_sessions/src/dsh.pion",
            "pion/station-host/host_sessions/src/pi.pion",
            "pion/station-host/host_sessions/src/cursor.pion",
            "pion/station-host/host_sessions/src/copilot.pion",
            "pion/station-host/host_sessions/src/warm.pion",
            "pion/station-host/host_sessions/src/warm_agents.pion",
            "pion/station-host/host_sessions/src/runner.pion",
            "pion/station-host/host_sessions/src/agent_io.pion",
            "pion/station-host/host_sessions/src/model_servers.pion",
            "pion/station-host/host_sessions/src/runtime_compat.pion",
            "pion/station-host/host_sessions/src/sandbox.pion",
            "pion/station-host/host_sessions/src/sandbox_bridge.pion",
            "pion/station-host/host_upkeep/src/machine_logins.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "All 11 runtime drivers, 6 parsers, warm handover, instructions/migrations/repo-rules/rules-folder, no-keychain, model servers, and sandboxes are ported, but station/src/agents/agy.ts installs PostToolUse and PostInvocation hooks (delivering subdirectory repo rules to sessions) while host_sessions/src/agy_state.pion only writes the Stop hook for fresh AGY profiles.",
    },
    "api": {
        "counterparts": [
            "pion/station-host/host_http/src/",
            "pion/station-host/host_sessions/src/members.pion",
            "pion/station-host/host_sessions/src/member_reads.pion",
            "pion/station-host/host_main/src/admin_parts.pion",
            "pion/station/packages/reader_serve/src/",
        ],
        "cap": "partial_or_stub",
        "reason": "All 368 HTTP routes are dispatched, but live GET /host (api/host.ts) hardcodes cpuBusy=null outside STILLFAIL_TEST_HOST=1 (profiles_pace.pion), relay opening-message fold (hub.openings) and Slack channels:join / 429 Retry-After handling remain unported (api/routes/hub.ts, slack.ts), and connect PUT effort validation against modelEfforts is not wired (api/routes/connects.ts).",
    },
    "browser": {
        "counterparts": [
            "pion/station-host/host_connects/src/browser.pion",
            "pion/station-host/host_connects/src/chrome_agent_screens.pion",
            "pion/station-host/host_connects/src/farview_screen.pion",
            "pion/station-host/host_main/src/admin_screens_browser.pion",
            "pion/station-host/host_sessions/src/site_signin.pion",
            "pion/station-host/host_vault/src/ask.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "Chrome and Farview sessions, screen views, site sign-in save and browser-mode grants run. Grants scope state by chat and site; expiry and revocation remove it. Encrypted renewal and live Chrome handover remain partial.",
    },
    "cloud": {
        "counterparts": [
            "pion/station-host/host_mesh/src/cloud_entry.pion",
            "pion/station-host/host_mesh/src/lock_crypto.pion",
            "pion/station-host/host_mesh/src/lock_state.pion",
            "pion/station-host/host_mesh/src/member_lock.pion",
        ],
        "reason": "Cloud enrollment, CAS lock verification, personal/workspace locks, and cloud_entry race ported in host_mesh.",
    },
    "comma": {
        "counterparts": [
            "pion/station-host/host_connects/src/comma_tasks.pion",
            "pion/station-host/host_connects/src/comma_worker.pion",
            "pion/station-host/host_sessions/src/comma_indexes.pion",
            "pion/station-host/host_sessions/src/cmft_dispatch.pion",
            "pion/station-host/host_sessions/src/cmft_mcp.pion",
            "pion/station-host/host_sessions/src/cmft_turns.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "Comma tasks, the index keeper and CMFT v2 (cmft.dispatch, session MCP over Streamable HTTP, cmft.usage/draft) exist, but a session MCP server of the legacy SSE transport is refused (cmft_mcp.pion), and a turn's usage is read without waiting for the usage counter (cmft_turns.pion).",
    },
    "connects": {
        "counterparts": [
            "pion/station-host/host_connects/src/actor.pion",
            "pion/station-host/host_connects/src/channels.pion",
            "pion/station-host/host_connects/src/live_connects.pion",
            "pion/station-host/host_connects/src/connect_config.pion",
            "pion/station-host/host_sessions/src/connects_door.pion",
            "pion/station-host/host_sessions/src/remote_connects.pion",
            "pion/station-host/host_upkeep/src/connect_directory.pion",
            "pion/station-host/host_upkeep/src/connects_move.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "Connects actor, directory, move/takeover/drain, Hub transfer, and inbound remote-connect handling exist, but outbound forwarding of a local connect's messages to another station's routed chat (connects/workspace.ts) is not ported, and connect_put.pion lacks modelEfforts validation and Slack 429 Retry-After handling.",
    },
    "device": {
        "counterparts": [
            "pion/station-host/host_mesh/src/presence_tools.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "Presence-socket process.* tools (process.list/start/write/tail/stop) live in host_mesh/src/presence_tools.pion; exec, fs.{read,write,list,stat}, runtime.probe, and session.{start,say} from station/src/device/tools.ts remain unported.",
    },
    "devices": {
        "counterparts": [
            "pion/station-host/host_devices/src/actor.pion",
            "pion/station-host/host_devices/src/device_tunnel.pion",
            "pion/station-host/host_devices/src/mcp_handlers.pion",
            "pion/station-host/host_devices/src/airplay_http.pion",
            "pion/station-host/host_devices/src/android_tv_http.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "Whole-station AirPlay and Android TV pair and accept device_control and local bridge requests. Task-only rig AirPlay and Android TV remain open.",
    },
    "drive": {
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
        "counterparts": [
            "pion/station-host/host_upkeep/src/elevation.pion",
            "pion/station-host/host_sessions/src/member_ops.pion",
        ],
        "reason": "Windows administrator elevation state machine, PowerShell scripts, overview.elevation, and PUT /elevation route.",
    },
    "feedback": {
        "counterparts": [
            "pion/station-host/host_sessions/src/feedback.pion",
            "pion/station-host/host_sessions/src/member_report.pion",
        ],
        "reason": "feedback_send / feedback_reply MCP tools and POST /threads/:id/report implemented in host_sessions.",
    },
    "feishu": {
        "counterparts": [
            "pion/station-host/host_connects/src/feishu_frame.pion",
            "pion/station-host/host_connects/src/live_connects.pion",
            "pion/station-host/host_connects/src/net_api.pion",
            "pion/station-host/host_sessions/src/mcp_devices_connects.pion",
        ],
        "reason": "Feishu frame/WS/API & feishu_api MCP tool implemented in host_connects & host_sessions.",
    },
    "git-identity": {
        "counterparts": [
            "pion/station-host/host_sessions/src/git_identities.pion",
        ],
        "reason": "Per-member git commit identity routes and GIT_CONFIG_* env injection implemented in host_sessions.",
    },
    "group": {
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
        "counterparts": [
            "pion/station-host/host_connects/src/helper.pion",
            "pion/station-host/host_connects/src/helper_grants.pion",
            "pion/station-host/host_connects/src/helper_permission_watch.pion",
            "pion/station-host/host_connects/src/drive_helper.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "DesktopHelper socket RPC, grant requests, and permission watch live in host_connects, but helper/files.ts (HelperFiles protected-folder files.{list,read,write}/drive.{stage,zip} routing), helper/app.ts (bundle install), and helper/grants.ts (folders() freshness cache & 30s launch backoff) remain partial.",
    },
    "jobs": {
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
        "counterparts": [
            "pion/station-host/host_sessions/src/link_preview.pion",
            "pion/station-host/host_sessions/src/link_page.pion",
            "pion/station-host/host_sessions/src/link_fetch.pion",
        ],
        "reason": "GET /link-preview web page fetch, oEmbed, and GitHub Actions run preview implemented in host_sessions.",
    },
    "logins": {
        "counterparts": [
            "pion/station-host/host_sessions/src/logins.pion",
            "pion/station-host/host_sessions/src/profile_logins.pion",
        ],
        "reason": "CLI logins & admin profile logins implemented in host_sessions.",
    },
    "mesh": {
        "counterparts": [
            "pion/station-host/host_mesh/src/",
            "pion/station/packages/front/src/",
            "pion/station/packages/front_wire/src/",
        ],
        "reason": "Iroh mesh front, peer RPC, member door, hub link, lock sync, ways, and other workspaces' admission implemented in host_mesh & front.",
    },
    "models": {
        "counterparts": [
            "pion/station-host/host_sessions/src/releases_catalog.pion",
            "pion/station-host/host_sessions/src/model_servers.pion",
        ],
        "reason": "ModelCatalog ETag persistence/revalidation (releases_catalog.pion) and local model server discovery (model_servers.pion: Ollama/llama.cpp/LM Studio/Portato) implemented in host_sessions.",
    },
    "move": {
        "counterparts": [
            "pion/station-host/host_sessions/src/move.pion",
            "pion/station-host/host_sessions/src/move_station.pion",
            "pion/station-host/host_upkeep/src/handover_out.pion",
            "pion/station-host/host_upkeep/src/connects_move.pion",
        ],
        "reason": "Chat move & whole-station move/handover implemented in host_sessions & host_upkeep (POST /retire intentionally off).",
    },
    "ops": {
        "counterparts": [
            "pion/station-main/packages/station_ops/src/",
            "pion/station-host/host_main/src/",
            "pion/station-host/host_runtime/src/",
            "pion/station-host/host_upkeep/src/",
        ],
        "cap": "partial_or_stub",
        "reason": "Config, i18n, paths, restart, health, telemetry, upkeep-state, launcher-events, repo-branches, and self-memory are covered (heap.ts/cpu-profile.ts are node_only_bootstrap), but ops/log-export.ts (OTLP structured log batching, scrubText redaction, and export transport) is not ported.",
    },
    "passwords": {
        "counterparts": [
            "pion/station-host/host_passwords/src/",
            "pion/station-host/host_vault/src/password_exec.pion",
        ],
        "reason": "Password manager service, routes, and MCP tools implemented in host_passwords & host_vault.",
    },
    "platform": {
        "counterparts": [
            "pion/station-main/packages/station_sys/src/",
            "pion/station-host/host_native/",
            "pion/station-host/host_runtime/",
        ],
        "reason": "OS/process/fs/signal/net platform abstractions implemented in station_sys, host_native, and host_runtime.",
    },
    "projects": {
        "counterparts": [
            "pion/station-host/host_sessions/src/projects_info.pion",
            "pion/station-host/host_sessions/src/projects_jsonl.pion",
            "pion/station-host/host_sessions/src/projects_routes.pion",
            "pion/station-host/host_sessions/src/projects_rename.pion",
            "pion/station-host/host_sessions/src/projects_rename_store.pion",
            "pion/station-host/host_sessions/src/project_manage.pion",
        ],
        "reason": "PROJECTS.jsonl info/watermarks, /projects/* and classification/proposal routes, rename/merge fan-out, and project_manage MCP tool implemented in host_sessions.",
    },
    "read": {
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
        "counterparts": [
            "pion/station-main/packages/station_cloud/src/rescue_trust.pion",
            "pion/station-main/packages/station_cloud/src/rescue_wire.pion",
            "pion/station-main/packages/station_tools/src/schemas.pion",
            "pion/station-host/host_mesh/src/rescue_plane.pion",
            "pion/station-host/host_mesh/src/rescue_dial.pion",
            "pion/station-host/host_mesh/src/relay_token.pion",
            "pion/station-host/host_sessions/src/rescue_tool.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "Rescue wire framing, v1/v2 binding sign/verify, direct-dial validation, trust snapshot, peers cache, relay-token handoff, stillfail/rescue/1 dials, and station_rescue MCP tool are ported, but station/src/rescue/trust.ts flushes pending debounced trust snapshots on clean close while host_mesh/src/presence.pion exits on Stop and calls rescue_stop_all without flushing a pending dirty trust snapshot.",
    },
    "resources": {
        "counterparts": [
            "pion/station-host/host_upkeep/src/process_watch.pion",
            "pion/station-host/host_main/src/admin_ops.pion",
        ],
        "reason": "Process watch & /parts/route/resources implemented in host_upkeep & host_main.",
    },
    "rig": {
        "counterparts": [
            "pion/station-main/packages/station_rig/src/",
            "pion/station-host/host_devices/src/rig.pion",
            "pion/station-host/host_devices/src/rig_auth.pion",
            "pion/station-host/host_main/src/rig.pion",
        ],
        "reason": "Rig mode, signed grants, and tunnel endpoints implemented in station_rig, host_devices, and host_main.",
    },
    "rigs": {
        "counterparts": [
            "pion/station-host/host_devices/src/rig_handlers.pion",
            "pion/station-host/host_devices/src/rig_peer_rpc.pion",
            "pion/station-host/host_sessions/src/member_rigs.pion",
        ],
        "reason": "Rig management, member routes, peer RPCs, and station_use tool implemented.",
    },
    "screens": {
        "counterparts": [
            "pion/station-host/host_main/src/admin_screens_browser.pion",
            "pion/station-host/host_connects/src/simulator_screens.pion",
            "pion/station-host/host_connects/src/android_screens.pion",
            "pion/station-host/host_connects/src/simulator_recording.pion",
            "pion/station-host/host_connects/src/desktop_frames.pion",
            "pion/station-host/host_sessions/src/mcp_devices_connects.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "Native desktop and simulator capture and input, Android screen sources, simulator logs and recording, browser shares and view events run. Simulator chrome and desktop audio and clipboard remain open.",
    },
    "search": {
        "counterparts": [
            "pion/station/packages/builders_search/src/",
            "pion/station/packages/memory/src/",
            "pion/station-host/host_upkeep/src/search.pion",
            "pion/station-host/host_sessions/src/mcp.pion",
        ],
        "reason": "Full-text search, execution history search, and skill_read implemented in builders_search, host_upkeep, and host_sessions.",
    },
    "secret-run": {
        "counterparts": [
            "pion/station-host/host_vault/src/run_command.pion",
            "pion/station-host/host_vault/src/run_socket.pion",
            "pion/station-host/host_vault/src/proxy.pion",
            "pion/station-host/host_vault/src/ssh.pion",
        ],
        "reason": "Secret-run proxy, socket, SSH agent, and command execution implemented in host_vault.",
    },
    "sessions": {
        "counterparts": [
            "pion/station/packages/sessions_core/src/",
            "pion/station/packages/sessions_actors/src/",
            "pion/station/packages/reader_sessions/src/",
            "pion/station-host/host_sessions/src/",
        ],
        "reason": "SessionsApp, actors, turn lifecycle, handover, waiting timers, and MCP server implemented in pion/station & host_sessions.",
    },
    "share": {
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
        "counterparts": [
            "pion/station-host/host_connects/src/net_api.pion",
            "pion/station-host/host_connects/src/live_connects.pion",
            "pion/station-host/host_sessions/src/slack_cards.pion",
            "pion/station-host/host_sessions/src/mcp_devices_connects.pion",
        ],
        "reason": "Slack Socket Mode, Block Kit cards, and slack_api MCP tool implemented in host_connects & host_sessions.",
    },
    "store": {
        "counterparts": [
            "pion/station-main/packages/station_store/src/",
            "pion/station/packages/sql_db/src/",
            "pion/station/packages/sqlite_ffi/src/",
        ],
        "reason": "SQLite schema, migrations, transactions, and read/write helpers ported in station_store & sql_db.",
    },
    "terminals": {
        "counterparts": [
            "pion/station-host/host_connects/src/terminals.pion",
            "pion/station-host/host_connects/src/terminal_hub.pion",
            "pion/station-host/host_connects/src/terminal_runner.pion",
            "pion/station-host/host_sessions/src/members.pion",
        ],
        "reason": "PTY terminal hub, runner, and member routes/duplex implemented in host_connects & host_sessions.",
    },
    "tools": {
        "counterparts": [
            "pion/station-main/packages/station_tools/src/",
            "pion/station-host/host_sessions/src/mcp.pion",
            "pion/station-host/host_sessions/src/mcp_devices_connects.pion",
            "pion/station-host/host_upkeep/src/managed_mcp.pion",
            "pion/station-host/host_upkeep/src/mcp_client.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "All 60 MCP tools (including feedback, project_manage, mcp_servers, relays, station_retire, station_rescue, session_usage) are implemented and dispatched, but tools/managed-mcp-client.ts legacy HTTP+SSE transport (type: \"sse\") is refused in host_upkeep/src/mcp_client.pion.",
    },
    "updates": {
        "counterparts": [
            "pion/station-host/host_upkeep/src/updates_door.pion",
            "pion/station-host/host_main/src/update_cli.pion",
            "pion/station-host/host_main/src/updates.pion",
            "pion/station-host/host_main/src/updates_asks.pion",
            "pion/station-host/host_main/src/updates_run.pion",
            "pion/station-host/host_main/src/updates_runtimes.pion",
            "pion/station-host/host_main/src/updates_station.pion",
            "pion/station-host/host_sessions/src/member_updates.pion",
            "pion/station-main/packages/station_cli/src/update.pion",
            "pion/station-main/packages/station_drivers/src/runtime_updates.pion",
        ],
        "cap": "partial_or_stub",
        "reason": "Update CLI, /updates/* member/admin routes, feed/delta/rollback, holds, replace, agy download progress, and codex repair are implemented, but updates/runtimes.ts OwnNode (station-owned Node for npm fallback) is not ported in host_main/src/updates_runtimes.pion.",
    },
    "usage": {
        "counterparts": [
            "pion/station/packages/builders_usage/src/",
            "pion/station/packages/readops_usage/src/",
        ],
        "reason": "Usage counter & outflow/usage readops implemented in pion/station.",
    },
    "vault": {
        "counterparts": [
            "pion/station-host/host_vault/src/",
            "pion/station-main/packages/station_vault/src/",
        ],
        "reason": "Vault store, locked/plain, grants, member routes, restore, and secret_* tools implemented in host_vault & station_vault.",
    },
    "weixin": {
        "counterparts": [
            "pion/station-main/packages/station_connects/src/weixin.pion",
            "pion/station-main/packages/station_connects/src/weixin_crypto.pion",
            "pion/station-host/host_connects/src/weixin_live.pion",
            "pion/station-host/host_connects/src/weixin_media.pion",
            "pion/station-host/host_sessions/src/connects_weixin.pion",
            "pion/station-host/host_sessions/src/weixin_apps.pion",
        ],
        "reason": "Personal Weixin iLink protocol, AES-128-ECB media crypto, QR registration, and live connector implemented in station_connects, host_connects, and host_sessions.",
    },
    "xshare": {
        "counterparts": [
            "pion/station-host/host_sessions/src/xshare.pion",
            "pion/station-host/host_sessions/src/xshare_reconcile.pion",
            "pion/station-host/host_sessions/src/xshare_serve.pion",
            "pion/station-host/host_sessions/src/xshare_pages.pion",
            "pion/station-host/host_sessions/src/xshare_state.pion",
            "pion/station-host/host_mesh/src/outside.pion",
            "pion/station-main/packages/station_store/src/chat_shares.pion",
        ],
        "reason": "Chats shared across workspaces: host_sessions' XShares (state.json, reconcile, xshare.* and outside session.*), host_mesh's outside admission, station_store's chat_shares.",
    },
}

NODE_ONLY_FILES: dict[str, str] = {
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
