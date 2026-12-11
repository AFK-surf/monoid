# Working in `pion/client-core/packages/sync` (for agents)

Rules only; the root `pion/client-core/AGENTS.md` holds the rest.

## The accounts kept apart

- `pc_*` (this core's alone) keeps no language, station name or clock. Either core's overview write marks its station (`pc_dirty`), `stale`/`notReady` till rebuilt in a later turn's one transaction, pages told after commit; a page reads by key or index alone (`pion/client-core/test/pc-scale-gate.test.mjs`). A rebuild places and counts again only what moved (a profile written or gone, its shares' profiles; a station whose head moved): an overview written with those as kept, as its processes and counts write it every few seconds, reads and writes no member or account, writes no view and counts no making; the view is written by each turn that changed what is kept, so it never counts less than is committed (`pc_settle_touched_test.pion`).
- The accounts' list (`profiles`, whole or a window) is read of what is kept wherever it is `fresh` (`pw_*`), never of every station's overview; what only the list whole says (the logins stations offer, those not read) is kept apart as it is settled. A link coming up or down as its kept head says marks nothing (`pc_link_differs`), so a run's start makes nothing again. `pion/client-core/scripts/check-structure.mjs` (rule 6) holds the app to ask every read the gate holds and the list's topic to read what is kept first.

## The core's thread

- Work that grows with what the account keeps goes a bounded step a turn, after the app's messages (`app_waits`; `core_pion.c` runs queued messages first, a wake after `CORE_MSG_FIRST_CAP`): what the database keeps up (indexes left to after the first views, tables made again, backfills, the logs counted, jobs let go of, the room given back, trees read again) is a task of the register (`cc_maint.pion`, `store`'s maint.pion and `maint_gen.pion`, 1:1 with `client/core-ts/src/db/maintenance.ts`), run a step a wake by `core_runtime`'s `maint_wake` under a budget, never a fiber or loop of its own; the topics a frame says again, and those a hidden app left behind as it is shown again (`Slice1Router::set_unseen_later`), one a step (`core_runtime`'s `drain.pion` `FrameRefreshes`).
- A new chat's page asked again (`newChat`) is answered in the same turn with what was sent last where what it was made of holds, and made again after as a background step (`cc_new_chat_retained.pion`): fields that may never be old are put in as they are now, what the person chose and what keeps a chat from starting are checked against what the page read, never put right alone. The TypeScript core makes it as it is asked; this one difference is on purpose. No other topic is answered so without saying which of its fields may be old.

## What is read of a station

- A thread's entries are read after what is held, a page at a time and a few pages at most (`fetch_thread_k`, `thread_entries_path`), never a bare `/threads/:id/entries`, which answers the log whole; `client.focus` only raises a thread, as `attention.ts` does.
- A station's vault (`vault_read_station_k`) and each vault's uses (`vault_read_uses`) are read one at a time a station, as the TypeScript core's scheduler keys them: one asked while one runs is read once after it.

## What is shown at once

- A station write that sets what its overview, or its agents' memory as last read, shows goes through one engine (`cc_puts.pion`), each declared a few lines in `cc_put_specs.pion` off its own params: shown at once from memory under its authorization, one write of a thing on its way at a time, let go of only by the station's word (its overview, or a read begun after the answer), never by counting events; one unanswered is never resent, one refused is said failed on `doing`. Never a secret, a removal or what only the station can say: those go as any operation.
- A workspace's name and mark asked here (`workspace.rename`) are shown at once over the cloud's view as those writes are (`cc_ws_renames.pion`), let go of by that view committed or a read of it begun after the answer.
- Every operation and call is classed in `pion/client-core/write-classes.json` (`pion/client-core/scripts/check-structure.mjs` rule 7); a new one is decided there, never `todo`.
- A read asked shows its chat's rows read at once through `chat.unread` alone (`cc_read_asked.pion`, the rows kept in `meta` till the station takes it), never `thread.read` or `shared_mark`, which say only what the station took: a read it never takes (refused, never sent before a stop, its process gone) puts those rows back as it took it, and is never answered as done. One its station cannot take now is sent as the station's stream opens.
