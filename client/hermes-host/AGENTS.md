# Working in `client/hermes-host` (for agents)

The client core (`client/core-ts`) as iOS runs it beside the Pion core: in Hermes, on the Rust shell (`client/shell`),
behind one C interface the UI links (`core_api.h`). It knows no UI: `pion/app` links it on iOS alone
(`STILLFAIL_CORE=dual`, `pion/app/scripts/ios.sh`); every other native app runs `pion/client-core`'s `core_runtime`,
which answers the same header.

## Its parts

- `core_api.h`: the one contract between a UI and a core (`mb_core_start`, `mb_core_send`, `mb_core_stop`, screen
  acks and media). A change to it changes every core that answers it (here, `pion/client-core/packages/core_abi`) in
  the same change.
- `apple_core.mm` (iOS; its tests in `core/` run it on macOS): the core host over Hermes, with `apple_collate.h` (the
  system's collation, the core's `collate`), `core_client.h` and `listen_api.h`. Built `-DSTILLFAIL_CORE_DUAL` it
  answers `core_api.h` as `hermes_mb_core_*` beside the Pion core in one program (`pion/app/packages/stillfail_host_dual`),
  naming them before `core_api.h` is included, so its own calls (`stop_at_exit`'s) stop this core, never the Pion one:
  `core.sh engine-dual`'s `libmbui_core_dual.a`.
- `win_collate.h` and the headers in `pion/app/native` stay for `pion/client-core`'s Windows host, which includes them.
- `engine/`: what `apple_core.mm` shares of the core's loop (`ready_queue.h`, `fatal.h`) and their tests.
- `core/`: the entry the core is bundled from (`hermes.ts`, `clock.ts`) and the programs that check or time it on a
  machine (`smoke.m`, `chatopen.m`, `wsswitch.m`, `*_test*.{m,c,js}`).

## Building and checking

- `pion/app/scripts/core.sh` bundles the core and compiles its bytecode (`hermes`, `hermes-kept`), builds Apple's
  engine, and runs the programs in `core/` (`smoke`, `listen`, `exit`, `fairness`, `collate`, `chat-open`, `ws-switch`,
  `mermaid-smoke`, …); `pion/app/scripts/win.sh` runs Windows' header checks (`collate`, `sealed`, `hello`), as
  `preview.yml`'s `windows` job does.
- `apple_core.mm` calls the Keychain only through its `kc_*` helpers, never `SecItem*` directly: macOS's legacy keychain ignores `kSecUseAuthenticationUIFail` for an item another build made and asks the person, so each call runs with its user interaction off.
- No C++ exception leaves the core into C, Rust or the UI: every C entry and callback runs its body under `sf_guard`
  (`engine/fatal.h`), and a fatal said where memory ran out is `fatalNoThrow`'s fixed buffer, never a `std::string`
  built inside a `catch` (a second `std::bad_alloc` there is `std::terminate`, a crash with nothing reported).
- Nothing here is MoonBit or Pion: C, C++ and Objective-C on the system's headers and `core_api.h`, and the headers
  the UI's native code shares (`pion/app/native`).
