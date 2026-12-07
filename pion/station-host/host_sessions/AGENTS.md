# host_sessions

- Every decision of pion/sched this package makes goes through `sched_decide_with_plugins` or
  `sched_decide_actor_soft` (scheduling_door.pion), and `scheduling_signals_test.pion` refuses any other
  `sched_core::decide_json`. Off the sessions actor (a wait pool's or `connect_pool`'s thread) the workspace's schedule
  plugins are loaded on that thread for the decision alone (`sched_plugins_load`, once for every ask of one placement)
  and let go after it (`sched_plugins_done`). On the sessions actor (`account_route_sched.pion`,
  `session_admit_sched.pion`) no plugin runs, however well compiled: one spending its fuel would stall the actor. There
  the plugins' schedule signals alone are read, from memory.
- A world a member gave (`/scheduling/explain` or `/simulate` with `world`) is decided with no schedule signal, so the
  same input gives the same bytes on every end; only a world of the stations as they are now reads them.
- A schedule signal only orders (`PreferNoSchedule`): it never refuses a candidate, and with no policy in force the
  account pick reads none.
