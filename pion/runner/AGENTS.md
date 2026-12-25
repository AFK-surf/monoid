# Runner

- Use the toolchain pinned by `pion/station/TOOLCHAIN` and only its standard packages.
- Keep the protocol and stream cursors in Pion. Only the event loop can change them. Native workers must finish or cancel an operation before its buffer can be reused.
- Production builds use Pion. Run the standalone black-box tests in `tests/blackbox` against the built binary on all three systems via `STILLFAIL_RUNNER_TEST_BIN`. Use `scripts/test.sh` on Linux in a private PID namespace. The tests signal whole process groups.
- On Unix say ready without waiting for the disk: no fsync of `<id>.json`. A station gives up on a runner that is late. Windows flushes it: a station there cannot recover from one a power cut cut short.
- A station finds a runner that `<id>.json` does not name by its command line (`pion/station-host/host_upkeep/native/runner_proc.c`): the program's name `stillfail-runner…`, then `--dir` and `--id` before `--`. Keep them so, or a station takes a live runner for none.
