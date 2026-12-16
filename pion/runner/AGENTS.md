# Runner

- Use the toolchain pinned by `pion/station/TOOLCHAIN` and only its standard packages. Link the same Ghostty VT build as the Rust runner.
- Keep the protocol and stream cursors in Pion. Only the event loop can change them. Native workers must finish or cancel an operation before its buffer can be reused.
- Keep Rust as the production runner until both binaries pass the same black-box tests on all three systems. Use `scripts/test.sh` on Linux in a private PID namespace. The tests signal whole process groups.
