# Session actors (for agents)

- A failure that passes (the model service not reached, a startup that timed out) is tried again by the station after a
  backoff, never left waiting on a person's reply (`pion/station/packages/sessions_actors/src/actor_run_transient.pion`). It goes on as a person's 重试
  would: in the same runtime session, nothing handed or done again. While a runtime's model is not reached, one of its
  sessions tries at a time and the others wait on it, all woken once a turn there reaches its model. A start that did
  not reach its model, or timed out while its runtime's model is not reached, waits so too (`netWait`); only its own
  retry starts it again, never a kick or release heard before it failed. Its chat is told once for a run of them. Why:
  a network outage stopped every chat until someone replied to each.
- Limits, refusals, sign-ins and a context too long still wait on a person: trying again cannot mend them.
