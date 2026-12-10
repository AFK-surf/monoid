# Working in `pion/client-core/packages/sync` (for agents)

Rules only; the root `pion/client-core/AGENTS.md` holds the rest.

## The accounts kept apart

- `pc_*` (this core's alone) keeps no language, station name or clock. Either core's overview write marks its station (`pc_dirty`), `stale`/`notReady` till rebuilt in a later turn's one transaction, pages told after commit; a page reads by key or index alone (`pion/client-core/test/pc-scale-gate.test.mjs`).
- The accounts' list (`profiles`, whole or a window) is read of what is kept wherever it is `fresh` (`pw_*`), never of every station's overview; what only the list whole says (the logins stations offer, those not read) is kept apart as it is settled. A link coming up or down as its kept head says marks nothing (`pc_link_differs`), so a run's start makes nothing again. `pion/client-core/scripts/check-structure.mjs` (rule 6) holds the app to ask every read the gate holds and the list's topic to read what is kept first.

## What is shown at once

- A `profile.put` of a name or `enabled` shows at once from memory under its authorization, let go of only by the station's word (its overview, or a read begun after the answer), never by counting events; one unanswered is never resent.
