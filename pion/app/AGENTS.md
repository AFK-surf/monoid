# Working in `pion/app` (for agents)

Pure-Pion application workspace connecting `pion/client-core` (`sync::ClientCore`) directly to Invar reactive `signals::Signal` state and deterministic `mbt2pion`-transpiled `still.fail` UI packages (zero Hermes, zero MoonBit, zero JSON UI protocol in `app_state`).

## Packages

- `packages/app_state`:
  - `packages/app_state/src/controller.pion`: `AppController` headless ViewModel / Signal bridge (`open_initial`, `select_chat`, `send_text`, `answer_decision`, `rename_chat`, `archive_chat`, `dismiss_notice`, `drain_core_events`) ready to mount directly onto the unified `invar` iOS 26/27 `PageShell` and component system.
  - `packages/app_state/src/sim_backend_test.pion`: deterministic `SimAccountDb`, `SimStation`, and signed Ed25519 `pion/rules` lock-chain test fixture over `effect::Runtime` virtual clock (excluded from production `pionc build`).
  - `packages/app_state/src/app_state_test.pion`: 5 headless `ui::Tester` end-to-end closed-loop tests (minimal `view::View` probe tree) explicitly parameterized across `60 / 120 / 24 / 7` FPS via `Tester::set_frame_period(1000.0 / fps)`.
- `packages/core`: pure-Pion client core protocol/delta/replay layer (`apps/mbui/src/core`, including 204 migrated upstream tests) paired with a production-only zero-Hermes, zero-MoonBit UTF-8 C bridge (`packages/core/native/pion_core_bridge.h`, `packages/core/native/pion_core_bridge.c`, `packages/core/src/native.pion`) and host adapter header (`packages/core/native/pion_core_engine.h`, defining `pion_mbc_attach_pion_core` ready for Wave 5 native host wiring to `pion/client-core/packages/core_runtime` / `apps/mbui/src/host/core_api.h` and `invar/packages/host`), plus a clean `wasm32` target adapter (`packages/core/src/wasm.pion` via `[targets]`, zero unresolved `pion_mbc_*` imports on Wasm).
- `packages/sfcore`, `packages/gallery`, `packages/settings`, `packages/sfbase`, `packages/sfkept`, `packages/sfgraphic`, `packages/sffixture`, `packages/sfpages`, `packages/sfdesk`, `packages/sfapp`, `packages/sfapptest`, `packages/sfreplay`, `packages/sfapp_pages_test`: Wave 3A+3B+4A+4B deterministic transpiled application packages (`729` generated `.pion` files via `pion/tools/mbt2pion-monoid/regen_app.sh`, zero diagnostics, using MoonBit-native `src/<pkg>@stillfail` `SourceLoc` formatting, excluding large font blobs & 6.9 MB dead Hermes `mermaid_hbc.mbt`, wired to `packages/sfbase/src/assets.pion` non-empty cached hooks, `packages/sfcore/src/clock.pion` `ui_effect::Runtime` bridge, `packages/sfreplay/{native/pion_sfreplay_trace.c,src/platform_native.pion,src/platform_native_test.pion,src/platform_wasm.pion}` native C11 trace bridge + zero-import Wasm32 no-op stub, and `packages/sfapp_pages_test/src/00_test_assets_test.pion` native asset registration).
  - **Migrated upstream tests (973 tests across 8 packages; 988 total `pion/app` tests)**: `sfapp_pages_test` (613), `core` (204), `sfbase` (114 + 2 native asset tests), `settings` (16), `sfreplay` (15 + 2 native C-bridge tests), `sfgraphic` (5), `sffixture` (4), `sfcore` (2).
  - **Compile + smoke coverage only (upstream wbtests queued for Wave 4C)**: `sfpages` (1,002), `sfapp` (4,044), `sfdesk` (17).
- `packages/sfapp_assets_native`: native embedded Inter + Share Card gzipped font package (`654,409` B, zero Hermes bytecode) generated directly by `pion/tools/mbt2pion-monoid/gen_app_assets.mjs` (`--check` verified).
- `packages/sf_smoke`:
  - Isolated cross-workspace smoke member depending on all Wave 3A+3B+4A production packages (`app_state`, `core`, `sfcore`, `gallery`, `settings`, `sfbase`, `sfkept`, `sfgraphic`, `sffixture`, `sfpages`, `sfdesk`, `sfapp`, `sfapptest`, `sfreplay`, `sfapp_assets_native`) and `../ui/packages/sf` to verify zero same-name `signals`/`view`/`ui` conflict across `60 / 120 / 24 / 7` FPS while keeping `packages/app_state` 100% headless; also hosts the isolated test-only C bridge loopback harness (`packages/sf_smoke/native/pion_core_bridge_loopback.c`, `packages/sf_smoke/src/core_bridge_test.pion`) so production `packages/core` exports zero test symbols.

## Pinned Baselines

- `AFK-surf/invar`: `main` rev `ba17b288698895078d1a2c8c9a8603be0298c07f` (`signals`, `view`, `ui`, `figure`, ... — single repo-wide pin shared with `pion/ui/pion.toml`, zero package conflict with `effect-v0.1.0`).
- `AFK-surf/pion-packages`: official release tags (`crypto-v0.4.1`, `markdown-v0.3.0`, `regex-v0.1.0`, and `v0.1.0` for `base64`, `effect`, `flate`, `url`, `time`, `http1`, `json5`).
- `packages/app_state` stays aligned with `pion/client-core` (`sync::ClientCore` / `store::MdStore`) compile and test contracts across `60 / 120 / 24 / 7` FPS (`Tester::set_frame_period`).

## Rules

- Keep `packages/app_state` strictly headless and visual-skin agnostic (no `lg` or custom visual chrome).
- Never call `paint::Glass::liquid` directly in `pion/app/packages/`.
- Never add `pion_mbc_test_*` test hooks to production `packages/core/native/pion_core_bridge.c`.
- Never use `debug_assert(` in `pion/app/` or `pion/ui/` (CI runs `pionc test --release` which strips `debug_assert`; enforced by `pion/tools/mbt2pion-monoid/check_hygiene.sh`. Upstream `invar` dev-mode `debug_assert` checks are exercised by `AFK-surf/invar`'s own CI).
- Verify with:
  - `sh pion/tools/mbt2pion-monoid/check_hygiene.sh`
  - `pionc fmt --check pion/app`
  - `pionc check --json pion/app`
  - `pionc test --release --json pion/app`
