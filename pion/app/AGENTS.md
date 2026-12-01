# Working in `pion/app` (for agents)

Pure-Pion application workspace connecting `pion/client-core` (`sync::ClientCore`) directly to Invar reactive `signals::Signal` state and deterministic `mbt2pion`-transpiled `still.fail` UI packages (zero Hermes, zero MoonBit, zero JSON UI protocol in `app_state`).

## Packages

- `packages/app_state`:
  - `packages/app_state/src/controller.pion`: `AppController` headless ViewModel / Signal bridge (`open_initial`, `select_chat`, `send_text`, `answer_decision`, `rename_chat`, `archive_chat`, `dismiss_notice`, `drain_core_events`) ready to mount directly onto the unified `invar` iOS 26/27 `PageShell` and component system.
  - `packages/app_state/src/sim_backend_test.pion`: deterministic `SimAccountDb`, `SimStation`, and signed Ed25519 `pion/rules` lock-chain test fixture over `effect::Runtime` virtual clock (excluded from production `pionc build`).
  - `packages/app_state/src/app_state_test.pion`: 5 headless `ui::Tester` end-to-end closed-loop tests (minimal `view::View` probe tree) explicitly parameterized across `60 / 120 / 24 / 7` FPS via `Tester::set_frame_period(1000.0 / fps)`.
- `packages/core`: pure-Pion client core protocol/delta/replay layer (`apps/mbui/src/core`, including 204 migrated upstream tests + `packages/core/src/no_engine_native_test.pion` native parity test for `core_js_test.mbt`) paired with a production-only zero-Hermes, zero-MoonBit UTF-8 C bridge (`packages/core/native/pion_core_bridge.h`, `packages/core/native/pion_core_bridge.c`, `packages/core/src/native.pion`) and host adapter header (`packages/core/native/pion_core_engine.h`, defining `pion_mbc_attach_pion_core` ready for Wave 5 native host wiring to `pion/client-core/packages/core_runtime` / `apps/mbui/src/host/core_api.h` and `invar/packages/host`), plus a clean `wasm32` target adapter (`packages/core/src/wasm.pion` via `[targets]`, zero unresolved `pion_mbc_*` imports on Wasm).
- `packages/sfcore`, `packages/gallery`, `packages/settings`, `packages/sfbase`, `packages/sfkept`, `packages/sfgraphic`, `packages/sffixture`, `packages/sfrealsize`, `packages/sfpages`, `packages/sfdesk`, `packages/sfapp`, `packages/sfapptest`, `packages/sfreplay`, `packages/sfapp_pages_test`, `packages/sfreplay_flows`, `packages/sfapp_realsize`, `packages/sfstorybook`, `packages/stillfail`: Wave 3A+3B+4A+4B+4C deterministic transpiled application packages (`1,697` generated `.pion` files across `19` transpiled packages including `core` via `pion/tools/mbt2pion-monoid/regen_app.sh`, zero diagnostics, using MoonBit-native `src/<pkg>@stillfail` `SourceLoc` formatting, excluding large font blobs & 6.9 MB dead Hermes `mermaid_hbc.mbt`, wired to `packages/sfbase/src/assets.pion` non-empty cached hooks, `packages/sfcore/src/clock.pion` `ui_effect::Runtime` bridge, `packages/sfreplay/{native/pion_sfreplay_trace.c,src/platform_native.pion,src/platform_native_test.pion,src/platform_wasm.pion}` native C11 trace bridge + zero-import Wasm32 no-op stub, `packages/sfscreens/{native/pion_sfscreens_text.c,src/platform_native.pion,src/platform_wasm.pion}` native C11 Mac `text-mac.textrec` fixture loader + Wasm32 no-op stub, `packages/stillfail/{native/pion_stillfail_stub.c,src/platform_native.pion,src/platform_wasm.pion}` pre-Wave-5 native test link hooks, and per-package `00_test_assets_test.pion` native asset registration).
  - **Migrated upstream + native tests (`6,269` total `pion/app` tests across `23` packages; `7,291` combined with `pion/ui`, covering `7,259/7,259` [100.0%] native-applicable upstream tests across `apps/mbui/src` + `libs/ui/src/controls`, with `8` `targets: ["js"]` tests audited in `pion/tools/mbt2pion-monoid/upstream_js_only_tests.json`)**: `sfapp` (4,054: 4,049 upstream + 5 window-sharded `contrast_sharded_test.pion` wrappers covering 100% of `contrast_wbtest` within 5-min CI jobs), `sfpages` (1,009), `sfapp_pages_test` (614), `core` (205), `sfbase` (118), `sfreplay_flows` (93), `sfapp_realsize` (60), `sfstorybook` (32), `sfdesk` (17), `sfreplay` (17), `settings` (16), `stillfail` (11), `app_state` (5), `sf_smoke` (5), `sfgraphic` (5), `sffixture` (4), `sfcore` (2), `sfapp_assets_native` (1), `sfscreens` (1).
- `packages/sfscreens`: native C11 bridge (`packages/sfscreens/native/pion_sfscreens_text.c`, `packages/sfscreens/src/platform_native.pion`, `packages/sfscreens/src/platform_native_test.pion`) reading `apps/mbui/screens/text-mac.textrec` for `sfapp` screen/layout parity tests (with a non-empty load assertion test), paired with a zero-import Wasm32 stub (`packages/sfscreens/src/platform_wasm.pion`).
- `packages/sfapp_assets_native`: native embedded Inter + Share Card gzipped font package (`654,409` B, zero Hermes bytecode, `1` test) generated directly by `pion/tools/mbt2pion-monoid/gen_app_assets.mjs` (`--check` verified).
- `packages/sf_smoke`:
  - Isolated cross-workspace smoke member depending on all Wave 3A+3B+4A+4C production packages (`app_state`, `core`, `sfcore`, `gallery`, `settings`, `sfbase`, `sfkept`, `sfgraphic`, `sffixture`, `sfpages`, `sfdesk`, `sfapp`, `sfapptest`, `sfreplay`, `sfapp_assets_native`) and `../ui/packages/sf` to verify zero same-name `signals`/`view`/`ui` conflict across `60 / 120 / 24 / 7` FPS while keeping `packages/app_state` 100% headless; also hosts the isolated test-only C bridge loopback harness (`packages/sf_smoke/native/pion_core_bridge_loopback.c`, `packages/sf_smoke/src/core_bridge_test.pion`) so production `packages/core` exports zero test symbols.

## Pinned Baselines

- `AFK-surf/invar`: `main` rev `e265810afa886bdd0ecd48bd32bf9a912a47fcca` (`signals`, `view`, `ui`, `figure`, ... — single repo-wide pin shared with `pion/ui/pion.toml`, zero package conflict with `effect-v0.1.0`).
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
