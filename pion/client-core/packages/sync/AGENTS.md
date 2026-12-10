# Working in `pion/client-core/packages/sync` (for agents)

Rules only; the root `pion/client-core/AGENTS.md` holds the rest.

## The accounts kept apart

- `pc_*` (this core's alone) keeps no language, station name or clock. Either core's overview write marks its station (`pc_dirty`), `stale`/`notReady` till rebuilt in a later turn's one transaction, pages told after commit; a page reads by key or index alone (`pion/client-core/test/pc-scale-gate.test.mjs`).
- The accounts' list (`profiles`, whole or a window) is read of what is kept wherever it is `fresh` (`pw_*`), never of every station's overview; what only the list whole says (the logins stations offer, those not read) is kept apart as it is settled. A link coming up or down as its kept head says marks nothing (`pc_link_differs`), so a run's start makes nothing again. `pion/client-core/scripts/check-structure.mjs` (rule 6) holds the app to ask every read the gate holds and the list's topic to read what is kept first.

## What is shown at once

- A station write that sets what its overview, or its agents' memory as last read, shows goes through one engine (`cc_puts.pion`), each declared a few lines in `cc_put_specs.pion` off its own params: shown at once from memory under its authorization, one write of a thing on its way at a time, let go of only by the station's word (its overview, or a read begun after the answer), never by counting events; one unanswered is never resent, one refused is said failed on `doing`. Never a secret, a removal or what only the station can say: those go as any operation.
- A workspace's name and mark asked here (`workspace.rename`) are shown at once over the cloud's view as those writes are (`cc_ws_renames.pion`), let go of by that view committed or a read of it begun after the answer.
- Every operation and call is classed in `pion/client-core/write-classes.json` (`pion/client-core/scripts/check-structure.mjs` rule 7); a new one is decided there, never `todo`.
- A person's `chat.read` its station cannot take now is shown read in memory alone and sent as the station's stream opens, never written down or answered as done before then.
