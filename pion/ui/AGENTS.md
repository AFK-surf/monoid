# Working in `pion/ui` (for agents)

App-agnostic pure-Pion UI component library workspace (`pion.toml`): still.fail's `sf` component library on top of `AFK-surf/invar`, hand-written Pion and first-class (first transpiled from the MoonBit libs/ui retired with apps/mbui; nothing makes it again).

Every app is built on it (`pion/app/AGENTS.md`): component and performance work lands here (or upstream in `AFK-surf/invar`).

## It knows no app

- `pion/ui` builds and tests independently of any app. Nothing in `pion/ui/` may import `pion/app`, `pion/client-core`, `pion/rules`, or name an app.
- What `sf` needs from a host (embedded native binaries vs Web lazy-loaded assets, brand drawables) is registered at startup via `sf::register_faces`, `sf::register_math_glyphs`, `sf::register_icons`, and `sf::register_palettes`.

## Packages

- `packages/mbt_compat`: the MoonBit-compat helpers `pion/app` and `pion/tui` still call (JSON `MbtJson`, debug repr, number formatting, string/array helpers), kept here since `AFK-surf/invar` retired its copy (invar#549). Its graduated types are invar's, never copies: `Ref` is `signals::Ref`, `OrderedMap`/`OrderedSet`/`MapKey`/`Hash`/`Hasher`/`Iter` are `collections::*`, and its free functions over them forward there, so values cross invar's APIs as they are. JSON does not: invar takes and gives `codec::Json`, crossed with `mbt_compat::json_to_codec` / `json_of_codec` / `json_map_of_codec` at the call. New code uses `signals`/`collections`/`codec`/`utf16`/`dmath` directly. `sf` and `sf_test` call it for JSON alone (`MbtJson`, `mbt_json_parse`, `mbt_json_eq`): `sf`'s public API gives and takes the app's `MbtJson`, a type apart from `codec::Json`, so both sides change in one PR.
- `packages/sf`: the `sf` component library (`490` `.pion` files — `262` prod + `228` white-box test files; `1,074` unit tests; no large raw asset blobs, so `wasm32` stays ~2.2 MB raw), with app-agnostic hand-maintained hooks (`assets.pion`, `palette.pion`, `style_css.pion`, `probe.pion`, `00_test_assets_test.pion`) and unit/integration tests (`palette_test.pion`, `style_css_test.pion`, `sf_controls_test.pion`).
- `packages/sf_test`: `8` blackbox test files (`24` tests) plus `00_test_assets_test.pion` and `zz_repr_test.pion` verifying `packages/sf` public APIs from outside the package.
- `packages/sf_assets_data`: pure-Pion asset payload data package (`3` files).
- `packages/sf_assets_native`: native/headless embedded asset package (`4` files, `4` tests). Carries JetBrains Mono TTF (300,144 B), gzipped math glyph outlines (293,607 B), the icon stroke table, and light/dark palettes.
- `packages/sf_assets_web`: Web host-provider asset adapter (`2` files, `1` test) supporting absent initial state, late-arrival registration with redraw callbacks, post-decompress cache release, and graceful fallback on missing/corrupt/invalid-table payloads (zero 2 MB embedded binary bloat on `wasm32`).
- Workspace total: `544` `.pion` files, `1,228` tests (`mbt_compat` 125 + `sf` 1,074 + `sf_test` 24 + `sf_assets_native` 4 + `sf_assets_web` 1).

## Rules

- Outside `packages/mbt_compat`, no file carries the mbt2pion transpiler's file head or one of its temporaries' names, and none calls `mbt_compat` but for the JSON above. What a test says of a value when it fails (`repr_*`, a type's `repr`) is test-only: it lives in `*_test.pion` files (a production type's in the package's `zz_repr_test.pion`), never in production files.
- `packages/sf_assets_data/src/math_glyphs.pion` is written by `client/core-ts/scripts/math-font.ts` (`--check` holds it to the core's math font); the other carried files are kept as they are.
- Single repo-wide `AFK-surf/invar` pin: every `pion/**/pion.toml` and `pion/**/pion.lock` pins the exact same 40-char `invar` commit SHA (`sh pion/app/scripts/check-invar-pin.sh`).
- Verify with:
  - `sh pion/app/scripts/check-invar-pin.sh`
  - `pionc fmt --check pion/ui`
  - `pionc check --json pion/ui`
  - `pionc test --json pion/ui`
  - `pionc build --target wasm32 pion/ui`
