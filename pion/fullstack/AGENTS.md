# Working in `pion/fullstack` (for agents)

The whole stack in one process: the app (`pion/app`'s packages, drawn by a `ui::Tester`) over the real core
(`sync::ClientCore` on real SQLite, `sqlite_shell`) over the station's own store and member reads (`station_store`,
`reader_serve::route_read`, `reader_data`), with a Hub speaking `sync`'s own wire and a P2P link between them, all on one
seeded `effect::Runtime`. A workspace of its own, so the app's and the station's builds never take the other's packages.

- Never a stand-in of the station's replies or of the core: what the station answers is what its store and readers
  answer (an index they wait on made by the builders' own steps, as the host's `bring_on` makes it), and what the core
  does is `ClientCore`'s.
- A journey is judged on what the app draws and what the station kept, under `effect::for_seeds`. A fault is a knob the
  test sets (`DstHub`'s, `FsP2p`'s), never drawn; a socket's frames and the app's messages keep their order whatever
  the runtime runs first.
- Verify with `pionc fmt --check pion/fullstack` and `pionc test --release pion/fullstack` (`pion-ui.yml`'s
  `pion-app-sfapp-smoke`, planned by `ci_plan_pion_ui.py`'s `fullstack`).
