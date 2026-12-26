// Every table of the store is one a native chat handoff (Pion host_sessions cross_station_handoff_chat.pion) carries a
// chat's rows of, or one named here as staying where it is: a table added without saying which fails, as opened_chats,
// session_creators and shown_chats once stayed behind unsaid and a chat an agent led came to its target as a person's.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Store } from "../src/store/store.ts";

const PION = new URL("../../pion/station-host/host_sessions/src/cross_station_handoff_chat.pion", import.meta.url);

/// The names a Pion `let <name> : Array[String] = [...]` of cross_station_handoff_chat.pion gives.
function pionList(source: string, name: string): string[] {
  const m = new RegExp(`let ${name} : Array\\[String\\] = \\[([^\\]]*)\\]`).exec(source);
  assert.ok(m, `${name} not found in cross_station_handoff_chat.pion`);
  return [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!);
}

/// Made at the target from the hand-over's prepare and activate requests, not carried as rows.
const CHAT_MADE = ["threads", "sessions", "thread_sessions", "moved_notes", "handed_over", "session_stations"];

/// A chat's own, not carried by a native handoff: what its runtime, turns and spending were on the station it leaves
/// (the target begins it afresh and counts its own), files and marks of that station's disk, shares and cards answered
/// there, the hand-over's own bookkeeping. Each is a choice: carrying one is adding it to HANDOFF_CHAT_ROW_TABLES.
const CHAT_LEFT = [
  "card_choices", "chat_shares", "cut_off_let_be", "deferred_files", "runtime_sessions",
  "session_read_back", "turns", "usage", "usage_files", "session_usage", "widget_states", "user_folders",
  "transcript_lengths", "session_compactions", "comma_task_participants", "cap_admitted", "session_awake_deadlines",
  "attachment_changes", "evicted_attachments", "downloaded_files", "moved_in_sessions", "handover_in", "kept_sends",
  "card_outcomes",
];

/// The station's own (accounts, jobs, mesh, cloud, connects, people's settings) and what its builders make again of
/// the rows above (indexes, counts, `_meta`/`_replaced` bookkeeping): never a chat's to carry.
const STATION_LOCAL = [
  "_project_index_meta", "account_emails", "active_other_jobs", "active_other_replaced", "active_thread_index", "active_thread_tags",
  "active_watch_jobs", "agent_writers", "agent_writers_letters_meta", "agent_writers_said_meta",
  "archive_keep_replaced", "archive_keep_rows", "archive_last_guard", "archive_last_meta", "archive_mark_meta",
  "archive_pin_replaced", "archive_pin_rows", "bindings", "board_drafts", "card_post_changed", "card_post_meta",
  "card_post_scopes", "card_posts", "cc_index_meta", "cc_order_dispatch", "cc_order_turn", "cc_session_dirty",
  "cc_session_rows", "cc_sessions", "cloud_archive_objects", "cloud_archives", "cloud_catalog_upkeep",
  "cloud_compactions", "cloud_delete_queue", "cloud_evict_cooldown", "cloud_evict_drain", "cloud_fence_pins", "comma_router_connects",
  "comma_router_once", "comma_router_once_targets", "connect_threads", "copy_deletions", "device_builds", "device_builds_since",
  "folder_migrations", "host_15m", "identities", "inbox_state", "job_ends", "job_ends_meta", "job_ends_replaced",
  "job_name_first", "job_name_first_meta", "job_notices", "job_runs", "job_workload_by_id", "job_workload_ended",
  "job_workload_meta", "job_workload_replaced", "jobs", "kept_writes", "latest_thread_change_ids", "latest_thread_changed",
  "latest_thread_members", "latest_thread_meta", "latest_thread_rows", "latest_thread_scopes",
  "latest_thread_updating", "login_card_keys", "login_card_meta", "mesh_announcements", "mesh_relay_records",
  "mesh_relay_registrations", "mesh_relay_tokens", "model_stars", "move_job_stops", "open_proposals",
  "pending_cards", "pending_cards_from", "pending_proposals", "pending_system_cards", "post_blocks",
  "post_blocks_coverage", "post_blocks_meta", "post_blocks_replaced", "preset_projects", "processes",
  "profile_quota_hours", "profile_spent", "profile_status", "progress_last_post", "progress_prefs",
  "project_rename_events", "project_rename_op_keys", "relayed_to", "remote_run_by_job", "remote_run_by_time",
  "remote_run_counts", "remote_run_lookup", "remote_run_progress", "remote_run_total", "remote_runs",
  "replica_retire_old_gens", "reply_suggest_prefs", "said_state_guard", "session_awake_wait_meta", "session_binding_meta",
  "session_binding_replaced", "session_binding_rows", "session_chat_meta", "session_chat_rows",
  "session_chat_scopes", "session_count_groups", "session_count_meta", "session_count_replaced",
  "session_count_seen", "session_count_totals", "session_first", "session_list_meta", "session_list_replaced",
  "session_list_rows", "session_recover_session_stage", "session_recover_turn_stage", "session_recover_wait_meta",
  "session_recover_waits", "session_turns", "session_turns_guard", "session_up_job_meta", "session_up_job_replaced",
  "session_up_job_rows", "session_up_job_scopes", "session_work", "session_work_from", "sidebar_orders",
  "sidebar_said", "slack_stops", "station_home_ws", "thread_people", "thread_state", "turn_sync_seq",
  "turn_sync_seq_meta", "turn_workload_by_id", "turn_workload_ended",
  "turn_workload_meta", "usage_15m", "usage_15m_meta", "usage_15m_replace", "usage_cache_15m", "usage_cache_dirty",
  "usage_cache_fill", "usage_chat_cards", "usage_chat_dirty", "usage_chat_dirty_scope", "usage_chat_members",
  "usage_chat_progress", "usage_chat_scopes", "usage_chat_stats", "usage_chat_totals", "usage_compaction_backfill",
  "usage_compaction_events", "usage_compactions", "usage_counter", "usage_files_by_session",
  "usage_files_session_by_path", "usage_files_session_meta", "usage_main_calls", "usage_quarter_totals",
  "usage_scope_totals", "usage_span", "usage_totals", "widget_source_changed", "widget_source_invalid",
  "widget_source_meta", "widget_source_rows", "widget_source_scopes", "workspace_activity",
  "workspace_activity_meta", "workspace_activity_replaced", "workspace_settings", "workspace_up_meta",
  "workspace_up_session_replaced", "workspace_up_sessions",
];

test("every table of the store is carried by a native chat handoff or named as staying", () => {
  const source = readFileSync(PION, "utf8");
  const rows = pionList(source, "HANDOFF_CHAT_ROW_TABLES");
  const named = [...rows, ...CHAT_MADE, ...CHAT_LEFT, ...STATION_LOCAL];
  assert.equal(new Set(named).size, named.length, "a table named twice");
  const store = Store.open(":memory:");
  try {
    const tables = (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
    assert.deepEqual(tables.filter((t) => !named.includes(t)), [], "tables a native chat handoff neither carries nor names as staying");
    assert.deepEqual(named.filter((t) => !tables.includes(t)), [], "named tables the store has not");
  } finally {
    store.close();
  }
});
