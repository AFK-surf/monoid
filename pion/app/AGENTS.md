# Working in `pion/app` (for agents)

Pure-Pion headless application state workspace connecting `pion/client-core` (`sync::ClientCore`) directly to Invar reactive `signals::Signal` state via zero-serialization `outbox::FrameOutbox[sync::CoreEvent]` + `ui::wake_frame` / `ui::on_frame_take` (zero Hermes, zero MoonBit, zero JSON UI protocol, zero visual skin coupling).

## Packages

- `packages/app_state`:
  - `packages/app_state/src/controller.pion`: `AppController` headless ViewModel / Signal bridge (`open_initial`, `select_chat`, `send_text`, `answer_decision`, `rename_chat`, `archive_chat`, `dismiss_notice`, `drain_core_events`) ready to mount directly onto the unified `invar` iOS 26/27 `PageShell` and component system.
  - `packages/app_state/src/sim_backend_test.pion`: deterministic `SimAccountDb`, `SimStation`, and signed Ed25519 `pion/rules` lock-chain test fixture over `effect::Runtime` virtual clock (excluded from production `pionc build`).
  - `packages/app_state/src/app_state_test.pion`: 5 headless `ui::Tester` end-to-end closed-loop tests (minimal `view::View` probe tree) explicitly parameterized across `60 / 120 / 24 / 7` FPS via `Tester::set_frame_period(1000.0 / fps)`.
- `packages/core`: pure-Pion client core protocol/delta/replay layer (`apps/mbui/src/core`) paired with zero-Hermes, zero-MoonBit UTF-8 C bridge (`packages/core/native/pion_core_bridge.h`, `packages/core/native/pion_core_bridge.c`, `packages/core/native/pion_core_engine.h`, `packages/core/src/native.pion`) ready to bind directly to `pion/client-core/packages/core_runtime` (`apps/mbui/src/host/core_api.h` + `mb_core_attach_pion_runtime`) and `invar/packages/host` (`mb_post` / `mb_post_drop`), plus loopback FFI unit tests (`packages/core/src/core_bridge_test.pion`).
- `packages/sfcore`, `packages/gallery`, `packages/settings`, `packages/sfbase`: Wave 3A deterministic transpiled app foundation (`198` generated `.pion` files via `pion/tools/mbt2pion-monoid/regen_app.sh`, zero diagnostics, excluding large font blobs & 6.9 MB dead Hermes `mermaid_hbc.mbt`, wired to `packages/sfbase/src/assets.pion` hooks and `packages/sfcore/src/clock.pion` `ui_effect::Runtime` bridge).
- `packages/sfapp_assets_native`: native embedded Inter + Share Card gzipped font package (`654,409` B, zero Hermes bytecode) generated directly by `pion/tools/mbt2pion-monoid/gen_app_assets.mjs` (`--check` verified).
- `packages/sf_smoke`:
  - Isolated cross-workspace smoke member depending on `app_state`, `core`, `sfcore`, `gallery`, `settings`, `sfbase`, `sfapp_assets_native`, and `../ui/packages/sf` to verify zero same-name `signals`/`view`/`ui` conflict across `60 / 120 / 24 / 7` FPS while keeping `packages/app_state` 100% headless.

## Pinned Baselines

- `AFK-surf/invar`: `main` rev `ecbbc33722ea8707ec4b9db0b662a4d166b339aa` (`signals`, `view`, `ui` — single repo-wide pin shared with `pion/ui/pion.toml`, zero package conflict with `effect-v0.1.0`).
- `AFK-surf/pion-packages`: official release tags (`crypto-v0.4.1`, `markdown-v0.3.0`, `regex-v0.1.0`, and `v0.1.0` for `base64`, `effect`, `flate`, `url`, `time`, `http1`, `json5`).
- `packages/app_state` stays aligned with `pion/client-core` (`sync::ClientCore` / `store::MdStore`) compile and test contracts across `60 / 120 / 24 / 7` FPS (`Tester::set_frame_period`).

## Rules

- Keep `packages/app_state` strictly headless and visual-skin agnostic (no `lg` or custom visual chrome).
- Verify with:
  - `pionc fmt --check pion/app`
  - `pionc check --json pion/app`
  - `pionc test --json pion/app`
