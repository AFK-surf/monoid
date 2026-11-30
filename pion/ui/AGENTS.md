# Working in `pion/ui` (for agents)

App-agnostic pure-Pion UI component library workspace (`pion.toml`), providing the full `libs/ui/src/controls` (`@sf`) component library on top of `AFK-surf/invar`.

## It knows no app

- `pion/ui` builds and tests independently of any app. Nothing in `pion/ui/` may import `pion/app`, `pion/client-core`, `pion/rules`, or name an app.
- What `sf` needs from a host (embedded native binaries vs Web lazy-loaded assets, brand drawables) is registered at startup via `sf::register_faces`, `sf::register_math_glyphs`, `sf::register_icons`, and `sf::register_palettes`.

## Packages

- `packages/sf`: full 254-file pure-Pion `@sf` component library deterministically transpiled from `libs/ui/src/controls` via `pion/tools/mbt2pion-monoid/regen_sf.sh` (excluding the 7 large raw asset `.mbt` blobs so `wasm32` stays ~2.3 MB raw / ~686 KB gzipped), paired with app-agnostic hand-maintained hooks (`assets.pion`, `palette.pion`, `style_css.pion`, `probe.pion`) and unit/integration tests (`palette_test.pion`, `style_css_test.pion`, `sf_controls_test.pion`).
- `packages/sf_assets_native`: native/headless embedded asset package generated directly by `pion/tools/mbt2pion-monoid/gen_assets.mjs` (never transpiled via `mbt2pion`). Carries JetBrains Mono TTF (300,144 B), gzipped math glyph outlines (293,607 B), the icon stroke table, and light/dark palettes.
- `packages/sf_assets_web`: Web host-provider asset adapter supporting absent initial state, late-arrival registration with redraw callbacks, post-decompress cache release, and graceful fallback on missing/corrupt/invalid-table payloads (zero 2 MB embedded binary bloat on `wasm32`).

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
