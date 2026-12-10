# Working in `pion/client-core/packages/sync` (for agents)

Rules only; the root `pion/client-core/AGENTS.md` holds the rest.

## The accounts kept apart

- `pc_*` (this core's alone) keeps no language, station name or clock. Either core's overview write marks its station (`pc_dirty`), `stale`/`notReady` till rebuilt in a later turn's one transaction, pages told after commit; a page reads by key or index alone (`pion/client-core/test/pc-scale-gate.test.mjs`).

## What is shown at once

- A `profile.put` of a name or `enabled` shows at once from memory under its authorization, let go of only by the station's word (its overview, or a read begun after the answer), never by counting events; one unanswered is never resent.
