# Session actors (for agents)

- A failure that passes (the model service not reached, a startup that timed out or failed with a network error) is tried again by the station after a
  backoff, never left waiting on a person's reply (`pion/station/packages/sessions_actors/src/actor_run_transient.pion`). It goes on as a person's 重试
  would: in the same runtime session, nothing handed or done again. While a runtime's model is not reached, one of its
  sessions tries at a time and the others wait on it, all woken once a turn there reaches its model (in
  `pion/station-host/host_sessions` with the first thing that model gives, and each waits on another's try once at most:
  its chat is told when it is tried, and that holds). A start whose process could not dial its model, or that timed out
  while a session of its runtime waits on that model, waits so too (`netWait`), never for what a wait stopped or given
  up left behind; only its own retry starts it again, never a kick or release heard before it failed. Its chat is told
  once for a run of them. Why: a network outage stopped every chat until someone replied to each.
- A turn ended by the station for silence (`silent`, not an old station's `stalled`, which is still left for a person) is tried again independently up to `SILENT_RETRY_MOST` (2) times after `retry_after` without occupying `net_probes`, then left for a person.
- Limits, refusals, sign-ins and a context too long still wait on a person: trying again cannot mend them.
