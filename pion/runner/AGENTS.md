# Runner

- Use the toolchain pinned by `pion/station/TOOLCHAIN` and only its standard packages. Link the same Ghostty VT build as the Rust runner.
- Keep the protocol and stream cursors in Pion. Only the event loop can change them. Native workers must finish or cancel an operation before its buffer can be reused.
- Production builds use Pion. Keep the Rust fallback in `station/native/runner` and run the same black-box tests against both binaries on all three systems. Use `scripts/test.sh` on Linux in a private PID namespace. The tests signal whole process groups.
- Keep `station/native/runner` only for rollback. Remove it and the dual build after 7 stable days in production, no earlier than 2026-12-23.
