# Runner

- Use the toolchain pinned by `pion/station/TOOLCHAIN` and only its standard packages.
- Keep the protocol and stream cursors in Pion. Only the event loop can change them. Native workers must finish or cancel an operation before its buffer can be reused.
- Production builds use Pion. Run the standalone black-box tests in `tests/blackbox` against the built binary on all three systems via `STILLFAIL_RUNNER_TEST_BIN`. Use `scripts/test.sh` on Linux in a private PID namespace. The tests signal whole process groups.
