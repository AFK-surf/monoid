# Working in `pion/client-core/packages/store` (for agents)

The account's SQLite: what is read of it, what is kept beside a record, and what an open costs. Rules only; the root
`pion/client-core/AGENTS.md` holds the rest.

## The chat table is read by what a view shows

- Never read a station's `chat` table whole: a list reads an index window (`window.pion`, `chat_list.pion`), a count a
  covering index, a record by key, word search `chat_find`. Every path keeps the whole window's keys, invalidation and
  order; local overlays (pending edits, unsent messages) are read apart by key, and a link's status stays out of the
  rows, so a link catching up remakes no row, window or count.
- Bounds hold for SQLite's work, not just the rows returned: `one` reads by an index key, `first` walks index order so
  `LIMIT` stops it, `count` uses covering indexes alone (`pion/client-core/packages/core_gate` `perf` asks every
  plan). A read runs again only when invalidated, and says which row properties it depends on, so an agent's state
  changing wakes no list window.
- An index an open needs is made at once where its table is empty, else after the first views as a task of the register
  (below), never on a cold start; a read naming it by `INDEXED BY` runs without it till then. `chat_agent` and
  `chat_tag` made again whole wait the same way, marked in `meta` (`CHAT_REMAKE`) in the transaction that changed their
  triggers, so an app stopped first does it at its next open.
- An index of `chat` holds only columns its reads ask, since each commit that moves one writes it (`state`,
  `last_active` and `unread` move every turn). One no read names once its replacement is made goes in
  `CHAT_INDEXES_RETIRED`: an older app makes it again after a downgrade. One made of fewer columns is replaced by a
  task, its reads on the wider one till then (`chat_index_wider`, never `indexes_later`); one the list is counted of
  till `chat_counts` is whole, after `chat.counts` (`index.counted`).
- Indexed columns are made on write (`chat_tag.pion` `chat_columns`; `state`, `watched`, `waiting`). `chat_unmade` is a
  partial index `WHERE made IS NULL`, never rebuilt on a `CHAT_MADE` bump; unmade rows are filled a page a step
  (`chat.derive`, at most one page before the first views).
  - A published derived column is never redefined in place (`pion/client-core/scripts/open-o1-guard.mjs`): a new
    meaning is a new column, the old kept for the compat window, chosen by readiness.
  - Every new derived column reads `NULL` as the feature absent (`coalesce(col, <default>)`), so rows not derived yet
    answer as before.
  - The JSON a column is made of is named qualified (`new.json`, `chat.json`, `?1`): inside `json_each` a bare `json`
    is its own hidden column, and the column comes out `NULL`.
- What finds each chat (`chat_find`) is marked by its triggers, never dropped by them: whatever writes, archives or
  deletes a record leaves its row keyed '' so the core finds what to make or drop by index, never by comparing tables.
- `core_gate` and `pion-scale-gate` count on a SQLite of their own, so they do not see how the app's driver runs a
  statement. `sql_native`'s `real_size_test.pion` runs the hot operations on that driver with ten times the chats, the
  stations and the opened chat's items, each in turn: a new hot one is added there.
- A change of engine, driver or its pragmas (`pion/client-core/scripts/check-structure.mjs` rule 25) passes that test
  with its bounds as they are, touches no file of any gate's bounds in the same change
  (`pion/client-core/scripts/engine-bounds.mjs`), and shows the timed
  comparison of `client-db-real-shapes` (this organization's private repository on Monoid Garden: an account in the
  shape of real stations): one slower by the same factor at every size, or slower in no more steps, passes the test.

## A log's numbers are read apart from its items

- Each `entry`, `letter` and `transcript` row holds its item's JSON beside its number (WITHOUT ROWID), so reading a
  log's numbers, span or count by the primary key reads every leaf page of it: read them of the covering indexes
  (`LOG_NUMBERS`, made on open for empty tables, a register task for ones holding rows), and say what a channel lacks
  from its span where it has no hole, its every number only where it has one.
- A thread's held count and bounds are read of `entry_span` once it is whole (`ENTRY_SPAN_READY`), never counted: its
  triggers cost one key a row, so a bound deleted is let go of (`NULL`, unknown) and looked up by the log's key when
  read, never guessed from what is inserted after. Whatever writes `entry` with them dropped empties both
  (`cache.clearAll`). Past `HISTORY_COUNTED_MOST` a thread is counted only where its count proves it unbroken from 1 or
  more; one with a hole or a number below 1 is looked through a window at a time. A span kept in memory follows the
  same rule as it is written, and lets go of one whose hole a write may have filled.
- A chat's pictures (`imageNear`) are read of `entry_media` once whole (`ENTRY_MEDIA_READY`: picture messages
  and edits with text), never of `entry_thing`, whose rows are mostly messages with a link alone; read missing targets for attachments
  and restore the text history for card comparisons. Its triggers stand beside `entry_thing`'s, which stay as the TypeScript
  core made them.
- People's messages (`people_outline`, `person_said_after_many`) are read of `entry_person_row` once whole
  (`ENTRY_PERSON_READY`: untyped `at`, `author`, `from_bot`), avoiding SQLite's eager `NotFound 0` probe back into `entry`
  on the `WITHOUT ROWID` expression covering index `entry_person`. Its triggers stand beside `entry_person`, which stays as
  the TypeScript core made it.

## What is made of a record is kept beside it

- Use `store::DbKeyedCache` or `store::DbGuard` for new read caches. Do not repeat `db_id`, `table_generation` and
  `soon_rollback_count` checks by hand. A failed deferred commit can undo a row the cache read.
- A logical generation kept by key (a station's row, part or column) is a `keyed_gen_*` table (`keyed_cache.pion`), never
  a `db.row_caches` map of its own: it moves only the key its own write moved, fails closed on any other, and stays
  bounded, so a key let go of comes back as the table's generation, never below one handed out.
- Write a keyed row with `sql_guarded_upsert` (`upsert.pion`), never `INSERT OR REPLACE`: a row written again the same
  then writes nothing (its pages, indexes and WAL untouched), its nullable columns compared with `IS NOT`. Never turn a
  table whose `BEFORE INSERT` trigger takes back what a replaced row counted (`entry`, `md_kept`) into `ON CONFLICT DO
  UPDATE`: its `BEFORE INSERT` and `AFTER UPDATE` triggers would both count the row, its bytes twice.

- A view made of one record is kept beside it through one mechanism (`kept_rows.pion`): its source table, made on
  first read or on every write, and its making version. Triggers drop a kept row whenever any writer changes its source;
  a hit reads no source record. A maker reads only its record and key; bump the making version whenever what it makes
  changes. Reader-specific overlays (pending edits, unsent messages, cross-chat opens, cross-station account merges)
  never go in a kept row.
- A station's profiles are kept once, in `station_profile`: where its overview is the split writer's (`made` 2 or -2),
  its profiles' part is kept slim (`profiles` none, `profiled` naming their count where they stand), read whole again
  or a profile at a time through `station_parts_slim.pion` alone, and of the overview where another writer wrote
  since. Its revisions move as the slots move, never as its text does: what is kept of it (`profile_row`, read caches)
  is let go of by them, but each slot's prepared row (`profile_item`, `profile_row.rows` then ''), let go of by its own
  slot, a changed `profiles` column or a changed or invalid count in `profiled`.
- Read split overviews through the store: `station_overview_field` replaces or removes whole fields until the next
  primary write. A guarded write that matches the primary must clear those edits itself, since no trigger runs.

## Cold opens

- Opening a chat writes nothing before its first view is built (`open_chat`: 0 SQL writes, `md_kept` preloaded in 1
  statement, a statement count constant as the account's chats grow 5×); pending `log_use` / `md_kept` writes flush
  after in one `Burst` transaction (`MdStore::flush_turn`). Replies read ahead are not read again on open. A tree
  missed asks only the older readings `md_kept` keeps (`older_readings_present`: a skip scan of its key, known only of a
  table seen made, read again as anyone but the store's own flush writes it), never every older reading blind.
- A page read ahead of its view (`read_chat_entries`, `older_chat_entries`, `chat_entry_range`) preloads the trees of
  the words `views`' `project_chat` draws alone (`drawn_chat_words`: shown messages as the page's edits leave them, as
  `merge_edits` does; agents' words, still.fail's uncoded notices), never a letter's, a tool row's, a draft's or a
  person's. A change to what the view draws as Markdown changes it too; `open_chat` reads every text's tree.
- A settings page opened first reads only the station parts it shows, its statements constant at 5× chat logs, but
  `cache.usage`'s pages (`cache_usage.pion`: one statement of at most `CACHE_ROWS_STEP` rows a turn). `cache.usage`
  reads trigger-kept `log_bytes` and kept files' bytes, never summing raw rows; the chats' files kept a page a turn down
  `kept_read`, never sorted by SQLite whole. The room counts agents' transcripts alone (`log_bytes`, characters of
  their JSON); letting one go drops only its own cached items.
- A workspace's records (`ws_records.pion`) are a row each, their tables made as a workspace's records are first read or
  written, never as the database opens (no schema version), a write touching only the rows it wins: never kept whole
  as one document, whose every row written read and wrote the workspace's whole.
- A workspace's inbox is a row an entry (`inbox_items.pion`), its table made by the first write, never by an open or a
  read (a read asks whether it stands, or `no such table` fails a read-only handle). The former `inboxState` document is
  read beside the rows wherever one stands (an older app writes it again) and moved in by the next write, in its
  transaction: merged, what either owes a station kept, a station met only where both say so. One that cannot be read
  refuses the write and stays as it is.
- A station's position is a row of `station_heard` (`station_heard.pion`), its table made by the first write as the
  inbox's is, and counts only while the station's `heard:` key in `workspace_pref` holds the mark written with it. Never
  read the table without that key, nor write a row without its mark: an older app deletes the key as it begins to read
  the station afresh, which is all that says the row is older than what it kept.
- A workspace's notices (`notice_rows.pion`) are a row each in as many places as it keeps, a new one over the oldest,
  their table made as one is first kept: a read makes nothing, and neither rows nor the document from before that cannot
  be read are written over.
- An empty account database is made whole in one outer transaction, each install a savepoint of it so an optional one
  fails alone: no install begins a transaction of its own (a nested `BEGIN` fails).

## Writes that may wait

- Deferred writes normally run in SQLite at once. Heard cursors and background preference mirrors may coalesce by
  key in the verified connection's open `soon_batch()`, outside savepoints. Write them in that same transaction
  through `on_soon_before_commit`. Store reads and lists see held values (a held cursor, `heard_read` alone). Explicit writes, deletes and workspace
  removal supersede them. Rollback of the batch discards them. A savepoint displacing a held mirror restores it on
  `on_savepoint_rollback`. Write `vault*`, `lock*`, `station_memberships` and `choice:usual:*` through to SQLite. Do
  the same for RPCs that report a full disk synchronously.
- A failed write rolls the burst back and holds its stations' cursors; once SQLite takes a write again, the affected
  streams reopen from their last committed cursors, with a backoff. The device's own writes are retried apart.
- A budget runs only outside any transaction or in a step of its own (a `SELECT`/`WITH` read alone also inside one):
  SQLite rolls a whole transaction back when a write in it is interrupted. Settle the burst first; what is refused is
  refused, never run unbudgeted.

## What grows with the database is a task of its register

- Work after an open that grows with what the database holds (an index of a table with rows, a table made again, a
  backfill, logs counted, rows let go of, room given back, trees read again) is a task of
  `pion/client-core/scripts/maintenance.json` (`maint.pion`, `maint_gen.pion`), run a step a turn after the first views
  by the one executor, never a loop of its own: each step after what pages wait for, the burst settled, under a
  budget (`within_step`), cut smaller as it is interrupted; a statement that cannot be cut waits for the device idle.
- While a page is shown on the web, only a whole task a list waits for (`index`) is ever forced (when hidden and
  quiet, `never` whole tasks also run unbudgeted on the web); natively every whole task keeps a budget that gives way
  however often interrupted, hidden too (a forced `entry_edit` held the core's thread 115 s, and a forced
  `chat_project_folder` held it 1.4 s).
- What a task has done is the database's own (an index, a table, a `meta` cursor, the rows a predicate finds), so an
  open finds what is left whichever core opens it: never a done mark of the register's alone. A step never writes into
  another's burst; only a step bounded by its size whose writes are those a page makes the same way (`md.upgrade`)
  writes into the burst, one item at a time.

## An open job's text is kept once

- An open job's text stands in its `job` row, written in place; its `session_job` slot leaves it there with one space
  after its JSON (`job_open_text.pion`). A job with runs is some 5 KB said again at each step: kept twice, each wrote 13
  pages. Read a slot's text only through `sj_text`, never `session_job.json` alone, and key what is held of it by the
  `job` table's generation too.
- Whatever closes, deletes or moves an open `job` row goes through that file (`job_put_in_burst`, `job_row_end`,
  `job_out_in_burst`): the slot takes its text back in the same transaction, or the session shows an old one for good.
  A slot is written while its row holds the text only as its own columns move (`session_job_meta` is made of it).
- An app from before writes slots whole, so a slot without the space is the newer word and no row is read over it.

## Jobs over are kept few

- Keep at most `CLOSED_JOBS_KEPT` closed jobs per account database (`jobs_kept.pion`), the latest by `rowid`, never one
  whose `job` topic is shown; a job over that was never held is written only while shown, its card read of the station
  (`GET /jobs/:id`). Hundreds of stations' short jobs, each kept, made one device's `job` table 297,000 rows and 848 MB.
- Let them go in steps of at most `CLOSED_JOBS_STEP` rows (`jobs.prune`), walking by `rowid` (no index scan, new index or
  schema version), at open and once as many more were written, then give the pages back (`room.trim`). Never tell
  `jobs`: only rows of no open list go.
