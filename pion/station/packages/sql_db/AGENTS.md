# Working in `pion/station/packages/sql_db` (for agents)

- The one exception to single-thread ownership is a `BackupTemplate` whose raw `:memory:` handle is shared and closed across threads only under the `FRESH_SCHEMAS` lock.
- A connection of one short job on the station's store opens with `Db::attach_brief`, not `Db::attach` (`reuse.pion`): it
  takes over the idle one an earlier job closed, its schema read already, only while that is on the file at the path
  before and after. One given settings, a temporary table or a stop word through its raw handle opens with `Db::attach`:
  it would never be kept. Know it by `Db::conn_token` and never `Db::handle_id` (it is closed then), and never open
  one that outlives its job: a kept one is closed only as another rests, the checkpoint worker looks, its file is
  removed, made again or written whole through this package, or the process stops. No `Db` crosses a thread: each job
  has a handle of its own.
- `BRIEF`'s lock (`reuse.pion`) is held to put in and take out alone, a leaf: with it held never call `stq_open`,
  `stq_close`, `stq_let_go`, `stq_take_over` or `meter_close`, nor take `g_table_lock`, `g_closed_lock` or
  `SHARED_SCHEMA*`'s locks, and never take it holding one of those. `g_table_lock` and `g_closed_lock` are never held
  together, nor `g_table_lock` over a call into SQLite.
- Run a statement under a budget only through `Db::*_within` (`meter.pion`; its steps and snapshots, as every
  transaction here, in `sql_db.pion`): outside any transaction or in the step it opens, a `SELECT`/`WITH` read alone
  also inside another's. SQLite rolls a whole transaction back when a write in it is
  interrupted; the rest is refused, never run unbudgeted.
- Once an armed budget runs out, the connection fails every new query and write (`preempted_error`) and runs only what
  closes a transaction, till the `*_within` call ends: a read that swallows errors (readops' `Err(_) =>`) must answer
  `Out`, never what it made of a half-read snapshot. Never arm a budget by hand (`sqlite_ffi::Db::budget_arm`).
- A connection stopped on a word (`Db::stop_on`), or held to a limit on all it waits (`Db::lock_waits_most`), is looked at
  by the same handler as a budget, armed or not: arming and letting go of a budget never drops either, nor the
  connection's own wait. Neither does another wait set meanwhile (`set_busy_timeout_ms`, never a `PRAGMA busy_timeout`
  of its own). That handler alone looks at them, never a statement: a checkpoint, a backup or a setting waits with none.
  A step that waits for less runs in `Db::waiting_ms`, which puts the wait back a stop said or not: what SQLite says of
  such a connection's wait is 0.
- A long-lived connection its thread may leave idle is let rest there (`Db::rest`; `host_runtime::recv_rest_idle`,
  `recv_trim_idle`'s `on_idle`), on that thread, after `IDLE_TRIM_WAIT_MS`: each keeps a parsed schema of its own, about
  4 MiB, nearly all of it triggers. Not the sessions actor's writer, nor one read every few seconds: the next statement
  reads the schema again (tens of ms).
- Every statement is measured into `sqlite_ffi`'s meter by its fingerprint (literals and parameters made `?`): never
  put a value it was given in what the meter says.
- Write-lock diagnostics (`timing.pion`): any new statement path must call `snapshot_lock_failure` immediately on failure
  (before observer, meter abort/done, reset, or schema updates), call `note_holding_write_sql` before stepping a
  non-read statement, and call `sync_write_lock` afterward (reusing `kept.print.text` / `print_for`; never re-run
  `print_of` per statement on success paths).
- Ask what `sqlite_master` holds through `Db::has_schema`/`sqlite_master_sql` (`schema.pion`): kept by the connection
  across reads while `PRAGMA schema_version` stays, no other station package scanning it itself (the reads there were
  only fall: `station/test/pion-static-guards.test.ts`), columns through `Db::has_column`, several at once through
  `has_schemas`/`has_columns` (one cookie read). Nothing seen while the connection has a write of its own open that
  may change the schema is kept: a rolled-back change's cookie is handed again to the next one. Only a single
  `INSERT`/`REPLACE`/`UPDATE`/`DELETE` naming one table plainly, not `sqlite_master` (`is_pure_dml_sql`), is taken as
  leaving the schema alone, besides the reserved numbered history snapshots on clean connections.
  Keep connections that rely on this snapshot fast path away from `Db::handle_id()`:
  exposing the handle conservatively sets `conn_has_untrusted_temp` for the rest of the connection.
  Never reuse these names for main tables. After unknown DDL or ATTACH keep the full barrier even after rollback:
  dropping a temporary parent may cascade through a temporary trigger to main. When a temporary or attached
  table could shadow a main table, look up columns locally without caching. Outside a transaction what
  a read of it brought is kept only if the cookie, read again after it, has not moved.
- What a connection read whole of `sqlite_master`, and the columns and rows' SQL it asked, are shared with the
  process's other connections on the same file (`SHARED_SCHEMA`, `SHARED_SCHEMA_COLS`, `SHARED_SCHEMA_SQL`) only once
  the host enables `set_schema_file_id_mode` (Stat, device and inode), under that cookie. Their cache entries hold only
  `Map`/`Array`/`String`/`Int64` made by the putting thread, never changed once put (a grown one is made anew): the
  runtime freezes them as shared. Take their locks in that order, then `SHARED_SCHEMA_USED`. A file made again at a
  path (`Db::create`) or written whole (`backup_from`) lets go of all three under it, as an inode taken again could
  carry the same cookie.
- Never reuse or populate a table cache inside a transaction. A `profile_status` cache of a file is kept for the
  process while `profile_status_write_gen` stays, nothing commits to it (`profile_status_committing`, read after the
  generation) and `Db::external_unchanged` holds, on every hit with no deferral: other processes can change account
  eligibility immediately before a request. A store with no file checks `Db::table_generation` and `Db::data_version`.
  Only `mesh_announcements`, `rig_adds`, `identities`, `account_emails`, outflow chat answers, live projects, the opened-chats view, the cards answered, the chat search corpus, Slack/Telegram card visibility and the next schedule due in `jobs` may defer the file check for up to 15 seconds
  while their process-wide write generation stays unchanged. Past 15 seconds, those caches may verify external writers via `Db::external_write_token` / `Db::external_unchanged` (`file_stamp.pion` over `stq_file_stamp`) without running `PRAGMA data_version` or invalidating on unrelated in-process `sql_db` commits, falling back to `Db::data_version` whenever the token is `None`. Audit triggers before excluding tables because a statement tracks
  only its named target.
- Local `again=true` search reuse checks `search_threads_write_gen` / `search_threads_committing` (`entries`, `threads`,
  `letters`, `thread_sessions`, `sessions`, `handed_over`, `closed_cards`, plus `opened_chats` `INSERT`/`DELETE` and
  `UPDATE` touching `child_station`/`child`/`led`) and `search_jobs_write_gen` /
  `search_jobs_committing` (`jobs`, `sessions`, `thread_sessions`, `threads`, `handed_over`), plus unknown/multi-statement/DDL
  writes, together with `external_unchanged` (or same-connection `conn_token`, `data_version` and `total_changes` when no
  external token is available). `Db::conn_token` identifies a `Db` without exposing `raw.handle` or setting
  `conn_has_untrusted_temp`.
- The message search sidecar's candidates are made of `entries` and `attachment_changes` alone: a search keeps them
  across other writes by `search_entries_write_gen` / `search_entries_committing` (those two tables, plus unknown,
  multi-statement and DDL writes). A trigger adding what they read (`entries`, `attachment_changes` with `letter = 0`)
  on a write to another table must move it too.
- Overlapping commits keep the external token only when the file counter advances exactly once per tracked
  transaction that wrote pages and changed rows. Never count a same-value update from row counts alone.
  Use `run_profile_status_profile` only when every affected row names its supplied profile. A reader patching
  from `profile_status_touched_since` must check both generations and the external token again after reading.
- Past days' usage groups are kept with no file check: other processes' writes are told by the totals of the
  quarters before today, so only a write that cannot change those calls and tokens nor any past day (a call added or
  grown, a call's timing) goes through `Db::run_usage_monotonic`, and a session made goes through
  `Db::run_usage_session` (its key alone, `usage_15m_sessions_since`, moves `usage_15m_sess_gen` rather than
  `usage_15m_hist_gen`: the reader checks whether any of those keys has a past-day row in `usage_15m` before reusing
  scoped days); every other write to `usage` or `sessions` goes through `Db::run`. A plain single-statement
  `DELETE FROM sessions` (no comment, `WITH` or second statement) moves no `usage_15m_hist_gen`: no trigger on that
  delete writes `usage_15m` and the groups never read `sessions`; add such a trigger or read and it must again.
- What is kept of past quarters by `usage_range_touched` (host_sessions' pace read) is told every write to `usage`, the
  15-minute tables, the cache statistic's tables or a session's `key`/`ws`, with every quarter, but a call added, grown or
  timed through `Db::run_usage_monotonic_at` (its row's own `at`: never moved by these writes), a write of the
  statistic through `Db::run_usage_cache_range` (the quarters whose read it changes), and a session made through
  `Db::run_usage_session` (its key alone, `usage_range_sessions`: the reader looks up what is kept of it). Never name
  fewer than the write and its triggers change. Another process's writes are told by none: the reader checks those in
  its snapshot.
- Name only the thread or session every row and trigger changes. Outflow and card answers accept single-thread
  writes and the actual unmodified `id` or `thread` of every row from `all_outflow_threads`. A thread insert or
  deletion so named also refreshes search's project field. Never alias an expression to those names. Session
  creation, deletion and changes to key, title, archived_at, model, ws, created_by or runtime also notify the opened view for search. Outflow must remember even dangling
  memberships. A turn names its session alone, which search ignores, so never treat a model or workspace change
  as a turn write. Other processes' commits are checked by the reader.
- What is kept of the opened chats view (`opened_view_touched_since`) is told every write that moves
  `opened_view_write_gen`, every entry at once (`All`), except whitelisted writes through `Db::run_opened_view_child`,
  `Db::run_opened_view_parent`, `Db::run_opened_view_link`, `Db::run_opened_view_session`,
  `Db::all_opened_view_sessions`, and plain `INSERT INTO sessions` via `Db::run_usage_session` (which record per-key
  touches and whether `waiting_led_all` is affected). Untagged `opened_chats` writes emit `OpenedViewTouch::AllOpened`
  (invalidating `opened_view_cache` without touching `dropped_sessions` or `opened_view_sessions_touched_since`), and
  plain `UPDATE opened_chats` statements modifying only `owed` notify nothing. Because of this split, search caches
  (`search_chats_cache`, `search_window_cache`) must never read `opened_chats`, and any new `opened_chats` column read
  by `opened_view` must be added to `OPENED_VIEW_OPENED_CHATS_COLUMNS`. Name only the key(s) the statement writes; another process's
  writes are told by `data_version` alone. A write moving a row's `child_station` or `parent_station` names its parent
  (`run_opened_view_link`): a row a parent's list leaves out may become one it shows, unknown to a child's touch.
- What is kept of the live projects and tags (`projects_live_touched_since`) is told every write that moves
  `projects_live_write_gen`, everything at once (`All`), but one thread's rows through `Db::run_projects_live_thread`
  or `Db::all_projects_live_threads` / `Db::all_outflow_threads` (returned thread ids), and one session's through `Db::run_projects_live_session`,
  `Db::run_opened_view_session`, `Db::all_opened_view_sessions` and a plain `INSERT INTO sessions` via
  `Db::run_usage_session`. A plain `INSERT [OR IGNORE] INTO threads` naming neither `project` nor `tags` moves nothing:
  add a trigger or default writing them and it must again. Name only the thread or session every row the statement and
  its triggers write of `threads`, `thread_sessions`, `sessions` and `handed_over` is of; another process's writes are
  told by none (the reader checks the file stamp before patching).
- Isolated opens (`Db::attach_isolated`, `Db::attach_readonly_isolated`, `Db::attach_readonly_immutable_isolated`,
  `Db::create_isolated`) default to counting against the process-wide derived SQLite slot cap (`STQ_MAX_DERIVED_DBS = 64`,
  leaving `STQ_RESERVED_PRIMARY_DBS = 64` of `STQ_MAX_DBS = 256` for primary reads/writes, returning `STQ_ERR_DERIVED_POOL_LIMIT` (`"derived_pool_limit"`) when
  saturated; in-memory paths without `%` or NUL are exempt). Pass `derived=false` only for authoritative primary stores
  that must not share the derived cap.
- Set a connection's own settings (`PRAGMA cache_size`, `busy_timeout`, `query_only`, `journal_mode`, `synchronous`,
  …) through `Db::set_*`, never `Db::exec` or `Db::run` (`station/test/pion-static-guards.test.ts`): a statement naming
  no table is taken as a write to every one, and every cache the process keeps by its shared write generations is let
  go. A setting not there yet gets a setter here.
