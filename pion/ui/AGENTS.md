# Working in `pion/ui` (for agents)

App-agnostic pure-Pion UI component library workspace (`pion.toml`), providing the full `libs/ui/src/controls` (`@sf`) component library on top of `AFK-surf/invar`.

Every beta channel's app is built on it (`pion/app/AGENTS.md`): component and performance work lands here (or upstream in `AFK-surf/invar`) first; `libs/ui/src/controls` follows where that is easy, never holding this back.

## It knows no app

- `pion/ui` builds and tests independently of any app. Nothing in `pion/ui/` may import `pion/app`, `pion/client-core`, `pion/rules`, or name an app.
- What `sf` needs from a host (embedded native binaries vs Web lazy-loaded assets, brand drawables) is registered at startup via `sf::register_faces`, `sf::register_math_glyphs`, `sf::register_icons`, and `sf::register_palettes`.

## Packages

- `packages/sf`: full pure-Pion `@sf` component library (`473` generated `.pion` files — `258` prod + `215` upstream `*_wbtest` files = `1,011` unit tests — deterministically transpiled from `libs/ui/src/controls` via `pion/tools/mbt2pion-monoid/regen_sf.sh`, excluding the 7 large raw asset `.mbt` blobs so `wasm32` stays ~2.2 MB raw), paired with app-agnostic hand-maintained hooks (`assets.pion`, `palette.pion`, `style_css.pion`, `probe.pion`, `00_test_assets_test.pion`) and unit/integration tests (`palette_test.pion`, `style_css_test.pion`, `sf_controls_test.pion`).
- `packages/sf_test`: `8` generated blackbox test files (`24` upstream `*_test.mbt` tests) plus `00_test_assets_test.pion` verifying `packages/sf` public APIs from outside the package.
- `packages/sf_assets_data`: pure-Pion asset payload data package (`3` files).
- `packages/sf_assets_native`: native/headless embedded asset package (`4` files, `4` tests) generated directly by `pion/tools/mbt2pion-monoid/gen_assets.mjs` (never transpiled via `mbt2pion`). Carries JetBrains Mono TTF (300,144 B), gzipped math glyph outlines (293,607 B), the icon stroke table, and light/dark palettes.
- `packages/sf_assets_web`: Web host-provider asset adapter (`2` files, `1` test) supporting absent initial state, late-arrival registration with redraw callbacks, post-decompress cache release, and graceful fallback on missing/corrupt/invalid-table payloads (zero 2 MB embedded binary bloat on `wasm32`).
- Workspace total: `499` `.pion` files, `1,040` tests (`sf` 1,011 + `sf_test` 24 + `sf_assets_native` 4 + `sf_assets_web` 1).

## Rules

- Never hand-edit generated `.pion` files in `packages/sf/src/`; regenerate deterministically via `MBT2PION_BIN=<path> sh pion/tools/mbt2pion-monoid/regen_sf.sh` and verify with `--check`.
- Single repo-wide `AFK-surf/invar` pin: every `pion/**/pion.toml`, `pion/**/pion.lock`, and `manifest.toml` must pin the exact same 40-char `invar` commit SHA (`sh pion/tools/mbt2pion-monoid/check_single_invar_pin.sh`).
- Verify with:
  - `sh pion/tools/mbt2pion-monoid/check_single_invar_pin.sh`
  - `node pion/tools/mbt2pion-monoid/gen_assets.mjs --check`
  - `sh pion/tools/mbt2pion-monoid/regen_sf.sh --check-inputs`
  - `pionc fmt --check pion/ui`
  - `pionc check --json pion/ui`
  - `pionc test --json pion/ui`
  - `pionc build --target wasm32 pion/ui`
