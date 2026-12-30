# End-to-end runs (for agents)

- These runs (the locks, a moved workspace, rigs, the move drill, the tasks two stations give each other;
  `scripts/side.sh` `locks`, `locks-moved`, `locks-as-moved`, `rigs`, `rigs-as-moved`, `move`, `tasks`, and on a branch
  that touches what they read `pipeline.yml`'s `check-side-core`) drive still.fail's Pion core, what every app ships, as
  devices against a local cloud, relay and stations started by `scripts/e2e-local.sh`. They run from the checkout's root.
- Every core here and in `station/side/*-e2e.ts` is one `core_runtime_e2e_stdio` process started through
  `pion-core-driver.ts` (`pion/client-core/scripts/build-e2e-stdio.sh`, given as `E2E_PION_CORE_BIN` where CI or
  `e2e-local.sh` built it). Nothing here imports a TypeScript core: what the runs check is what the apps run.
- A call with bytes goes to the driver as one `@B <n> <json>` frame (`core_runtime_stdio.c`, its test
  `core_runtime_stdio_test.c` in `scripts/side.sh core-abi`); every other message is a JSON line.
- Stop only the processes a run started, by their own PIDs (`Core.close`, the child it holds): never by a name or a
  pattern, on a machine other runs share.
