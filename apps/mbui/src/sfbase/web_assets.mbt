// Made by scripts/webassets.py from the web's own files (do not edit: run it again when they change).

///|
/// web/src/viz/viz.css, as it is.
// kept across runs: a file's words, never written
pub let viz_css : String =
  #|/*
  #| * The stylesheet of an inline visualization (Viz.tsx, the app's viz_file.mbt): an HTML file placed in a message, drawn
  #| * in a sandboxed frame. As Codex's visualize plugin does it: one token contract under the names agents know
  #| * (--background, --foreground, --muted-foreground, --viz-series-1…) and utility classes under Bootstrap's names (.card,
  #| * .btn, .table, .nav-pills…), the only design system a figure is written with. Their values are still.fail's: the page
  #| * hands in its own tokens for the theme it shows as --e-* (colours, type, corners), and the utilities look like the
  #| * app's parts (sf/align.mbt): grey unless something is wrong, what is chosen in ink and never the accent, things
  #| * set apart by grounds and room rather than frames, the app's sizes of type, numbers one width. Keep it in step with
  #| * station/src/skills/stillfail-viz.md.
  #| */
  #|@font-face {
  #|  font-family: "Inter Variable";
  #|  font-style: normal;
  #|  font-display: swap;
  #|  font-weight: 100 900;
  #|  src: url(https://cdn.jsdelivr.net/npm/@fontsource-variable/inter@5/files/inter-latin-wght-normal.woff2) format("woff2-variations");
  #|  unicode-range: U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD;
  #|}
  #|
  #|:root {
  #|  /* ── The agents' contract: keep in step with the skill ─────────────────────────── */
  #|  /* Each pair is a ground and what is on it. */
  #|  --background: var(--e-canvas, #fff);
  #|  --foreground: var(--e-text, #3a3d42);
  #|  --card: var(--e-paper, #f6f4ef);
  #|  --card-foreground: var(--foreground);
  #|  --popover: var(--e-primary, #24272b);
  #|  --popover-foreground: var(--e-on-primary, #fff);
  #|  /* The solid control: ink. */
  #|  --primary: var(--e-primary, #24272b);
  #|  --primary-foreground: var(--e-on-primary, #fff);
  #|  /* A quiet ground (a pill, a box in a card, a secondary button) and the one grey for words. */
  #|  --secondary: var(--e-neutral-bg, rgb(36 39 43 / .075));
  #|  --secondary-foreground: var(--foreground);
  #|  --muted: var(--e-neutral-bg, rgb(36 39 43 / .075));
  #|  --muted-foreground: var(--e-muted, #565b62);
  #|  /* A soft highlight (a selected row): grey, never the brand's orange. */
  #|  --accent: var(--e-selected, #ebe8e2);
  #|  --accent-foreground: var(--foreground);
  #|  --destructive: var(--e-red, #9a2830);
  #|  /* Lines only for what has nothing in it (a chart's grid, an empty track), a field's edge, focus. */
  #|  --border: var(--e-line, rgb(50 45 36 / .141));
  #|  --input: var(--e-line-strong, #cdd0d5);
  #|  --ring: var(--e-field-focus, #646970);
  #|  /* Tones, each an ink for words and marks, and its ground. */
  #|  --blue: var(--e-blue, #0047ae);
  #|  --green: var(--e-green, #026039);
  #|  --yellow: var(--e-amber, #6e4802);
  #|  --red: var(--e-red, #9a2830);
  #|  --purple: var(--e-purple, var(--e-code-inline, #6830bf));
  #|  --orange: var(--e-accent-text, #982e01);
  #|  --blue-bg: var(--e-blue-bg, color-mix(in srgb, var(--blue) 18%, transparent));
  #|  --green-bg: var(--e-green-bg, color-mix(in srgb, var(--green) 18%, transparent));
  #|  --yellow-bg: var(--e-amber-bg, color-mix(in srgb, var(--yellow) 18%, transparent));
  #|  --red-bg: var(--e-red-bg, color-mix(in srgb, var(--red) 18%, transparent));
  #|  --purple-bg: var(--e-purple-bg, color-mix(in srgb, var(--purple) 18%, transparent));
  #|  --orange-bg: var(--e-accent-bg, color-mix(in srgb, var(--orange) 18%, transparent));
  #|  /* The brand's orange: a fill (a progress bar, a checked box), never words or emphasis. */
  #|  --brand: var(--e-accent, #dc5929);
  #|  /* Chart series: one measure in ink, then the tones. */
  #|  --viz-series-1: var(--foreground);
  #|  --viz-series-2: var(--blue);
  #|  --viz-series-3: var(--green);
  #|  --viz-series-4: var(--purple);
  #|  --viz-series-5: var(--yellow);
  #|  --viz-series-6: var(--red);
  #|  /* Type: the body's size; the rest follow it (a phone's a size up). */
  #|  --font-size-base: var(--e-text-body, 14px);
  #|
  #|  /* ── What the utilities are made of; not for agents ────────────────────────────── */
  #|  /* The page's faces as its person set them (正文, else 界面; their stylesheets linked ahead of this one). */
  #|  --font-sans: var(--e-font-text, var(--e-font-body, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", sans-serif));
  #|  --font-mono: var(--e-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  #|  --font-size-small: var(--e-text-meta, 12px);
  #|  --font-size-ui: var(--e-text-ui, 13px);
  #|  --font-size-caption: var(--e-text-caption, 11px);
  #|  --font-size-h1: var(--e-text-title, 16px);
  #|  --font-size-h2: var(--font-size-base);
  #|  --font-size-h3: var(--font-size-base);
  #|  --font-size-display: var(--e-text-display, 28px);
  #|  --line-height-normal: var(--e-leading-body, 22px);
  #|  --line-height-small: var(--e-leading-meta, 18px);
  #|  --line-height-ui: var(--e-leading-ui, 20px);
  #|  --line-height-h1: var(--e-leading-title, 24px);
  #|  /* Corners, stepping down as things nest: a card's, a box in it, a field's, a small mark's. */
  #|  --radius-xl: var(--e-r-card, 20px);
  #|  --radius-lg: var(--e-r-field, 12px);
  #|  --radius-md: calc(var(--radius-lg) * .75);
  #|  --radius-sm: calc(var(--radius-lg) / 2);
  #|  --corner-shape: var(--e-corner-shape, round);
  #|  --hover: var(--e-hover, rgb(36 39 43 / .065));
  #|  --selected: var(--e-selected, #ebe8e2);
  #|  --lifted: var(--e-lifted, var(--background));
  #|  --shadow: var(--e-shadow, rgb(0 0 0 / 10%));
  #|  --dur: 140ms;
  #|  --ease-out: cubic-bezier(.2, .7, .2, 1);
  #|
  #|  /* Names this sheet answered to before (Codex's older ones and still.fail's from before its rename), kept so old figures draw. */
  #|  --chart-1: var(--viz-series-1);
  #|  --chart-2: var(--viz-series-2);
  #|  --chart-3: var(--viz-series-3);
  #|  --chart-4: var(--viz-series-4);
  #|  --chart-5: var(--viz-series-5);
  #|  --chart-6: var(--viz-series-6);
  #|  --border-strong: var(--input);
  #|  --radius-card: var(--radius-xl);
  #|  --radius-field: var(--radius-lg);
  #|  --radius-small: var(--radius-sm);
  #|
  #|  /* The chat's own ground, not transparent: a frame is composited apart from its page, and a part of it not yet drawn
  #|     as the chat scrolls is filled with its ground made opaque, black for a transparent one (2026-10-29, a black band
  #|     along a frame's edge as it scrolled in). */
  #|  background: var(--background);
  #|  color: var(--foreground);
  #|  font: var(--font-size-base) / var(--line-height-normal) var(--font-sans);
  #|  /* Numbers one width throughout, as the app's own words (sf/tokens.mbt). */
  #|  font-variant-numeric: tabular-nums;
  #|  -webkit-font-smoothing: antialiased;
  #|}
  #|
  #|*, *::before, *::after { box-sizing: border-box; }
  #|html, body { margin: 0; padding: 0; }
  #|/* The frame is as tall as the content (Viz.tsx), so it never scrolls: a fractional scale on Windows can leave the
  #|   content a pixel over, enough for a scrollbar the width of the frame (2026-10-14). */
  #|html { overflow: hidden; }
  #|[hidden] { display: none !important; }
  #|body { padding: 2px; overflow-wrap: anywhere; }
  #|h1, h2, h3, h4, h5, h6, p { margin: 0; }
  #|h1 { font-size: var(--font-size-h1); line-height: var(--line-height-h1); font-weight: 600; }
  #|h2, h3, h4, h5, h6 { font-size: var(--font-size-base); line-height: var(--line-height-normal); font-weight: 600; }
  #|b, strong { font-weight: 600; }
  #|a { color: var(--blue); text-decoration: none; cursor: pointer; }
  #|a:is(:hover, :focus-visible) { text-decoration: underline; text-underline-offset: 2px; }
  #|code, kbd, pre { font-family: var(--font-mono); }
  #|code:not(pre code) { padding: 1px 6px; border-radius: var(--radius-sm); background: var(--muted); font-size: .92em; }
  #|pre { margin: 0; padding: 10px 12px; border-radius: var(--radius-lg); corner-shape: var(--corner-shape); background: var(--muted); font-size: var(--font-size-small); line-height: 20px; overflow-x: auto; }
  #|/* No rules between things: a separator is room. */
  #|hr { height: 0; margin: 8px 0; border: 0; }
  #|button { font: inherit; color: inherit; }
  #|/* Icons: still.fail's own, 16 and their line 1.75, in the words' colour (data-icon; the runtime draws them). */
  #|[data-icon], [data-lucide], .viz-icon { width: 16px; height: 16px; flex: none; vertical-align: -3px; }
  #|
  #|/* ── Text ─────────────────────────────────────────────────────────────────────────── */
  #|.text-small { font-size: var(--font-size-small); line-height: var(--line-height-small); }
  #|.text-muted { color: var(--muted-foreground); }
  #|.text-destructive { color: var(--destructive); }
  #|.text-success { color: var(--green); }
  #|.text-warning { color: var(--yellow); }
  #|.tabular-nums { font-variant-numeric: tabular-nums; }
  #|.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  #|.cursor-interaction { cursor: pointer; }
  #|
  #|/* ── Surfaces and layout ──────────────────────────────────────────────────────────── */
  #|/* A card is its ground, no frame; one nested in another steps its corner down. */
  #|.card {
  #|  display: flex; flex-direction: column; gap: 12px; min-width: 0; padding: 16px 20px;
  #|  border-radius: var(--radius-xl); corner-shape: var(--corner-shape); background: var(--card); color: var(--card-foreground);
  #|}
  #|.card .card { border-radius: var(--radius-lg); padding: 12px 14px; background: var(--muted); }
  #|.widget { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
  #|.viz-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(160px, 100%), 1fr)); gap: 12px; }
  #|.viz-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
  #|.viz-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; min-width: 0; }
  #|.viz-dotted-background {
  #|  background-image: radial-gradient(color-mix(in srgb, var(--foreground) 14%, transparent) 1px, transparent 1px);
  #|  background-size: 14px 14px;
  #|}
  #|
  #|/* A number with its label. */
  #|.viz-stat { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  #|.viz-stat-label { color: var(--muted-foreground); font-size: var(--font-size-small); line-height: var(--line-height-small); }
  #|.viz-stat-value { font-size: var(--font-size-display); line-height: 1.25; font-weight: 600; letter-spacing: -.01em; }
  #|.viz-stat-value small { margin-left: 2px; color: var(--muted-foreground); font-size: var(--font-size-h1); font-weight: 500; letter-spacing: 0; }
  #|:where(.viz-stat > :not(.viz-stat-label, .viz-stat-value)) { color: var(--muted-foreground); font-size: var(--font-size-small); line-height: var(--line-height-small); }
  #|
  #|/* Badges, the app's pills: grey, a tone only for what must be noticed. */
  #|.viz-badge {
  #|  display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 9px; border-radius: 999px;
  #|  background: var(--muted); color: var(--muted-foreground); font-size: var(--font-size-small); font-weight: 500;
  #|  white-space: nowrap; vertical-align: middle;
  #|}
  #|.viz-badge.is-blue { background: var(--blue-bg); color: var(--blue); }
  #|.viz-badge.is-green { background: var(--green-bg); color: var(--green); }
  #|.viz-badge:is(.is-yellow, .is-amber) { background: var(--yellow-bg); color: var(--yellow); }
  #|.viz-badge.is-red { background: var(--red-bg); color: var(--red); }
  #|.viz-badge.is-purple { background: var(--purple-bg); color: var(--purple); }
  #|.viz-badge.is-orange { background: var(--orange-bg); color: var(--orange); }
  #|/* A status: a small dot before words. */
  #|.viz-dot { display: inline-block; flex: none; width: 7px; height: 7px; margin-right: 6px; border-radius: 50%; background: var(--muted-foreground); vertical-align: 1px; }
  #|.viz-dot.is-green { background: var(--green); }
  #|.viz-dot:is(.is-yellow, .is-amber) { background: var(--yellow); }
  #|.viz-dot.is-red { background: var(--red); }
  #|.viz-dot.is-blue { background: var(--blue); }
  #|.viz-dot.is-off { background: transparent; box-shadow: inset 0 0 0 1.5px var(--muted-foreground); }
  #|
  #|/* A tile in a dense grid (on a .btn): fills its cell, chosen ringed in ink. */
  #|.btn.viz-tile { width: 100%; height: auto; min-height: 36px; padding: 6px 8px; border-color: transparent; border-radius: var(--radius-md); background: var(--muted); color: var(--foreground); }
  #|.btn.viz-tile:is([aria-pressed="true"], [aria-selected="true"], .is-selected) { border-color: transparent; background: var(--muted); color: var(--foreground); box-shadow: inset 0 0 0 1.5px var(--foreground); }
  #|
  #|/* Progress: a track and a fill, no edges. */
  #|.progress { height: 6px; overflow: hidden; border-radius: 999px; background: var(--border); }
  #|.progress-bar { height: 100%; border-radius: inherit; background: var(--brand); transition: width var(--dur) var(--ease-out); }
  #|
  #|/* ── Buttons: the app's pills ─────────────────────────────────────────────────────── */
  #|.btn {
  #|  display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 36px; padding: 0 16px;
  #|  border: 1px solid var(--input); border-radius: 999px; background: var(--background); color: var(--foreground);
  #|  font: inherit; font-size: var(--font-size-ui); font-weight: 500; white-space: nowrap; text-decoration: none; cursor: pointer;
  #|  transition: background var(--dur) var(--ease-out), border-color var(--dur) var(--ease-out);
  #|}
  #|.btn:hover:not(:disabled) { background: color-mix(in srgb, var(--foreground) 6%, var(--background)); text-decoration: none; }
  #|.btn:disabled, .btn[aria-disabled="true"] { opacity: .45; cursor: default; }
  #|.btn-primary, .btn:is([aria-pressed="true"], [aria-selected="true"], .is-selected) { border-color: var(--primary); background: var(--primary); color: var(--primary-foreground); }
  #|:is(.btn-primary, .btn:is([aria-pressed="true"], [aria-selected="true"], .is-selected)):hover:not(:disabled) { border-color: var(--e-primary-hover, var(--primary)); background: var(--e-primary-hover, var(--primary)); }
  #|.btn-secondary { border-color: transparent; background: var(--muted); }
  #|.btn-secondary:hover:not(:disabled) { background: color-mix(in srgb, var(--foreground) 12%, transparent); }
  #|.btn-ghost { border-color: transparent; background: transparent; }
  #|.btn-ghost:hover:not(:disabled) { background: var(--hover); }
  #|.btn-lg { height: 40px; padding: 0 18px; }
  #|.btn-sm { height: 28px; padding: 0 12px; }
  #|.btn-xs { height: 24px; padding: 0 10px; font-size: var(--font-size-small); }
  #|/* An icon alone (the app's IconButton): a 32 square, its icon grey, a ground only while pointed at or pressed. */
  #|.btn-icon {
  #|  display: inline-grid; place-items: center; flex: none; width: 32px; height: 32px; padding: 0; border: 0;
  #|  border-radius: var(--radius-lg); corner-shape: var(--corner-shape); background: transparent; color: var(--muted-foreground);
  #|  cursor: pointer; transition: background var(--dur) var(--ease-out), color var(--dur) var(--ease-out);
  #|}
  #|.btn-icon:hover:not(:disabled) { background: var(--hover); color: var(--foreground); }
  #|.btn-icon:is([aria-pressed="true"], [aria-selected="true"], .is-selected) { background: var(--selected); color: var(--foreground); }
  #|.btn-icon:disabled { opacity: .45; cursor: default; }
  #|.btn-block { display: flex; width: 100%; }
  #|/* An icon at an end (the runtime marks which: data-icon-at) sits in from it by less than words do: the drawing stops
  #|   short of its box and is lighter than words, so an even padding leaves it looking farther from the edge. */
  #|.btn[data-icon-at~="start"] { padding-left: 12px; }
  #|.btn[data-icon-at~="end"] { padding-right: 12px; }
  #|.btn-lg[data-icon-at~="start"] { padding-left: 14px; }
  #|.btn-lg[data-icon-at~="end"] { padding-right: 14px; }
  #|.btn-sm[data-icon-at~="start"] { padding-left: 9px; }
  #|.btn-sm[data-icon-at~="end"] { padding-right: 9px; }
  #|.btn-xs[data-icon-at~="start"] { padding-left: 7px; }
  #|.btn-xs[data-icon-at~="end"] { padding-right: 7px; }
  #|
  #|/* ── Fields ───────────────────────────────────────────────────────────────────────── */
  #|.form-label { display: block; margin-bottom: 4px; color: var(--muted-foreground); font-size: var(--font-size-small); line-height: var(--line-height-small); }
  #|.form-control, .form-select {
  #|  width: 100%; height: 36px; padding: 0 16px; border: 1px solid var(--input); border-radius: 999px;
  #|  background: var(--background); color: var(--foreground); font: inherit; font-size: var(--font-size-base);
  #|  transition: border-color var(--dur) var(--ease-out);
  #|}
  #|textarea.form-control { height: auto; min-height: 72px; padding: 8px 12px; border-radius: var(--radius-lg); corner-shape: var(--corner-shape); resize: vertical; }
  #|:is(.form-control, .form-select):is(:hover, :focus) { border-color: var(--e-field-hover, var(--muted-foreground)); outline: none; }
  #|:is(.form-control, .form-select)::placeholder { color: var(--muted-foreground); }
  #|:is(.form-control-sm, .form-select-sm) { height: 28px; padding: 0 12px; font-size: var(--font-size-ui); }
  #|:is(.form-control-xs, .form-select-xs) { height: 24px; padding: 0 10px; font-size: var(--font-size-small); }
  #|.form-control-color { width: 36px; padding: 2px; border-radius: var(--radius-sm); }
  #|.form-check { display: inline-flex; align-items: center; gap: 6px; font-size: var(--font-size-ui); cursor: pointer; }
  #|.form-check-input { width: 16px; height: 16px; margin: 0; accent-color: var(--brand); cursor: pointer; }
  #|.form-switch .form-check-input { width: 28px; }
  #|.form-check-label { cursor: pointer; }
  #|.form-range { width: 100%; accent-color: var(--brand); }
  #|
  #|/* ── Tabs: the app's segmented choice (the runtime switches them) ─────────────────── */
  #|.nav { display: flex; flex-wrap: wrap; gap: 4px; margin: 0; padding: 0; list-style: none; }
  #|.nav-pills {
  #|  display: inline-flex; flex-wrap: nowrap; align-self: flex-start; width: fit-content; max-width: 100%; gap: 2px; padding: 3px;
  #|  border-radius: 999px; background: color-mix(in srgb, var(--foreground) 6%, transparent); overflow-x: auto;
  #|}
  #|.nav-justified { display: flex; width: auto; }
  #|.nav-justified > * { flex: 1; }
  #|.nav-link {
  #|  display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 30px; padding: 0 12px; border: 0;
  #|  border-radius: 999px; background: none; color: var(--muted-foreground); font: inherit; font-size: var(--font-size-ui);
  #|  white-space: nowrap; cursor: pointer; transition: color var(--dur) var(--ease-out);
  #|}
  #|.nav-link:hover { color: var(--foreground); text-decoration: none; }
  #|.nav-link:is(.active, .is-selected, [aria-selected="true"]) { color: var(--foreground); font-weight: 500; }
  #|.nav-pills .nav-link:is(.active, .is-selected, [aria-selected="true"]) { background: var(--lifted); }
  #|.nav-link:disabled { opacity: .4; cursor: default; }
  #|
  #|/* ── Tables: as a message's Markdown tables, framed as a card (a line round it, a faint ground, its head tinted), the
  #|   rows ruled between them only, as wide as their content ─────────────────────────────────────────────────────── */
  #|.table-responsive { max-width: 100%; overflow-x: auto; }
  #|.table {
  #|  width: auto; max-width: 100%; border-collapse: separate; border-spacing: 0; overflow: hidden;
  #|  border: 1px solid var(--border); border-radius: var(--radius-xl); corner-shape: var(--corner-shape);
  #|  background: color-mix(in srgb, var(--foreground) 2%, var(--background));
  #|  font-size: var(--font-size-ui); line-height: var(--line-height-ui);
  #|}
  #|.table :is(th, td) { min-width: 4em; padding: 7px 12px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: middle; }
  #|.table thead th {
  #|  color: var(--muted-foreground); font-size: var(--font-size-small); font-weight: 500;
  #|  background: color-mix(in srgb, var(--foreground) 4%, transparent);
  #|}
  #|.table tbody tr:last-child :is(th, td) { border-bottom: 0; }
  #|.table.table-sm :is(th, td) { padding: 4px 8px; }
  #|.table :is(.text-end, .num, [align="right"]) { text-align: right; }
  #|.table :is(.text-center, [align="center"]) { text-align: center; }
  #|.table .text-nowrap { white-space: nowrap; }
  #|
  #|/* ── Boxes in a flow (still.fail's own) ────────────────────────────────────────────── */
  #|.viz-flow { display: flex; flex-wrap: wrap; align-items: stretch; gap: 8px; }
  #|.viz-flow.is-vertical { flex-direction: column; align-items: flex-start; }
  #|.viz-node {
  #|  display: flex; flex-direction: column; gap: 2px; min-width: 96px; padding: 10px 12px;
  #|  border-radius: var(--radius-lg); corner-shape: var(--corner-shape); background: var(--muted);
  #|}
  #|.viz-node-title { font-weight: 500; }
  #|.viz-node-body { color: var(--muted-foreground); font-size: var(--font-size-small); line-height: var(--line-height-small); }
  #|.viz-node.is-active { background: var(--primary); color: var(--primary-foreground); }
  #|.viz-node.is-active .viz-node-body { color: color-mix(in srgb, var(--primary-foreground) 75%, transparent); }
  #|.viz-node.is-blue { background: var(--blue-bg); }
  #|.viz-node.is-green { background: var(--green-bg); }
  #|.viz-node.is-red { background: var(--red-bg); }
  #|.viz-node:is(.is-yellow, .is-amber) { background: var(--yellow-bg); }
  #|.viz-node.is-purple { background: var(--purple-bg); }
  #|.viz-arrow {
  #|  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; min-width: 40px;
  #|  color: var(--muted-foreground); font-size: var(--font-size-small); text-align: center;
  #|}
  #|.viz-arrow::after { content: "→"; font-size: 16px; line-height: 1; }
  #|.viz-flow.is-vertical .viz-arrow::after { content: "↓"; }
  #|.viz-note { color: var(--muted-foreground); font-size: var(--font-size-small); line-height: var(--line-height-small); }
  #|
  #|/* ── Charts (<viz-chart>, <viz-spark>): grid lines only, labels quiet, one measure in ink ─ */
  #|.widget > :is(h1, h2, h3) + :is(viz-chart, svg, .table-responsive, .viz-flow) { margin-top: -8px; }
  #|viz-chart { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
  #|viz-chart svg { display: block; width: 100%; overflow: visible; }
  #|viz-spark { display: inline-flex; vertical-align: middle; }
  #|.viz-chart-title { font-weight: 600; }
  #|.viz-chart-grid { stroke: var(--border); stroke-width: 1; }
  #|.viz-chart-axis { fill: var(--muted-foreground); font-size: var(--font-size-caption); }
  #|.viz-chart-legend { display: flex; flex-wrap: wrap; gap: 4px 14px; color: var(--muted-foreground); font-size: var(--font-size-small); line-height: var(--line-height-small); }
  #|.viz-chart-legend > span { display: inline-flex; align-items: center; gap: 6px; }
  #|.viz-chart-legend i { width: 8px; height: 8px; border-radius: 2px; }
  #|.viz-chart-donut { display: flex; flex-wrap: wrap; align-items: center; gap: 16px 24px; }
  #|.viz-chart-donut svg { width: 140px; height: 140px; flex: none; }
  #|.viz-chart-donut .viz-chart-legend { flex-direction: column; flex: 1; min-width: 140px; color: var(--foreground); font-size: var(--font-size-ui); line-height: var(--line-height-ui); }
  #|.viz-chart-donut .viz-chart-legend > span { justify-content: space-between; gap: 12px; }
  #|.viz-chart-donut .viz-chart-legend b { color: var(--muted-foreground); font-weight: 400; }
  #|.viz-chart-center { fill: var(--foreground); font-size: var(--font-size-h1); font-weight: 600; }
  #|.viz-hbars { display: grid; grid-template-columns: minmax(0, max-content) minmax(60px, 1fr) max-content; gap: 8px 12px; align-items: center; font-size: var(--font-size-ui); line-height: var(--line-height-ui); }
  #|.viz-bar-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #|.viz-bar-track { height: 8px; border-radius: 999px; background: var(--muted); overflow: hidden; }
  #|.viz-bar-fill { display: block; height: 100%; border-radius: inherit; background: var(--viz-series-1); }
  #|.viz-bar-value { color: var(--muted-foreground); text-align: right; }
  #|.viz-hit:hover { opacity: .8; }
  #|
  #|/* The tooltip the frame draws for any element with data-tooltip (see bridge.js). */
  #|.viz-tooltip, .tooltip {
  #|  position: fixed; z-index: 10; max-width: 240px; padding: 5px 8px; border-radius: var(--radius-sm);
  #|  background: var(--popover); color: var(--popover-foreground); font-size: var(--font-size-small); line-height: 1.4;
  #|  white-space: pre-line; pointer-events: none;
  #|}

///|
/// web/src/viz/bridge.js, as it is.
// kept across runs: a file's words, never written
pub let viz_bridge : String =
  #|// Runs first inside an inline visualization's frame (Viz.tsx). The frame is sandboxed without its page's origin, so
  #|// the two only talk by messages: the frame says how tall its content is, the page says when its theme changes (the
  #|// --e-* tokens viz.css maps), and the frame draws the tooltip of any element with data-tooltip.
  #|//
  #|// The widget's API is window.openai, as Codex's Visualize names it (and window.ember, as widgets written before
  #|// 2026-11-05 call it): widgetState and setWidgetState keep what the widget wants back when it is shown again,
  #|// sendFollowUpMessage puts words in the chat's composer for the person to send — only on their click or key.
  #|(() => {
  #|  const root = document.documentElement;
  #|  // The page is the parent in a message; opened beside the chat it is the top, over the preview's own frame
  #|  // (Preview.tsx), which takes no notice.
  #|  const pages = parent === top ? [parent] : [parent, top];
  #|  const post = (message) => { for (const page of pages) page.postMessage({ vizMessage: true, ...message }, "*"); };
  #|
  #|  const given = document.getElementById("viz-state");
  #|  let state = JSON.parse(given?.textContent || "{}").widgetState ?? null;
  #|  given?.remove();
  #|  const api = {
  #|    get widgetState() { return state; },
  #|    setWidgetState(next) {
  #|      const json = JSON.stringify(next ?? null);
  #|      if (json.length > 16 * 1024) return Promise.reject(new Error("widgetState is over 16 KiB"));
  #|      state = JSON.parse(json);
  #|      post({ type: "state", state });
  #|      return Promise.resolve();
  #|    },
  #|    sendFollowUpMessage({ prompt } = {}) {
  #|      if (typeof prompt !== "string" || !prompt.trim()) return Promise.reject(new Error("sendFollowUpMessage needs a prompt"));
  #|      // Only as the person acts: a widget cannot write to the chat by itself.
  #|      if (navigator.userActivation && !navigator.userActivation.isActive) return Promise.reject(new Error("sendFollowUpMessage needs a click or key press"));
  #|      post({ type: "followup", prompt });
  #|      return Promise.resolve();
  #|    },
  #|  };
  #|  Object.defineProperty(window, "ember", { value: api });
  #|  Object.defineProperty(window, "openai", { value: api });
  #|
  #|  let last = 0;
  #|  const sendHeight = () => {
  #|    const height = Math.ceil(Math.max(document.body?.scrollHeight ?? 0, document.body?.getBoundingClientRect().height ?? 0));
  #|    if (height !== last) {
  #|      last = height;
  #|      post({ type: "height", height });
  #|    }
  #|  };
  #|  addEventListener("message", (event) => {
  #|    if (!pages.includes(event.source) || !event.data?.vizMessage) return;
  #|    if (event.data.type === "theme") {
  #|      for (const [name, value] of Object.entries(event.data.tokens ?? {})) root.style.setProperty(name, value);
  #|      root.dataset.theme = event.data.scheme;
  #|      root.style.colorScheme = event.data.scheme;
  #|      // A face chosen since the frame was written: its stylesheet too.
  #|      for (const href of event.data.sheets ?? []) {
  #|        if (![...document.querySelectorAll("link[rel=stylesheet]")].some((l) => l.href === href)) document.head.append(Object.assign(document.createElement("link"), { rel: "stylesheet", href }));
  #|      }
  #|      // For charts drawn with resolved colours (a canvas, a chart library): redraw on this (ember-viz:theme as widgets
  #|      // written before 2026-11-05 listen for it).
  #|      for (const name of ["viz:theme", "ember-viz:theme"]) dispatchEvent(new CustomEvent(name, { detail: { scheme: event.data.scheme } }));
  #|    }
  #|  });
  #|
  #|  let tip = null;
  #|  const place = (target) => {
  #|    const r = target.getBoundingClientRect();
  #|    const t = tip.getBoundingClientRect();
  #|    const left = Math.min(Math.max(4, r.left + r.width / 2 - t.width / 2), innerWidth - t.width - 4);
  #|    const top = r.top - t.height - 6 >= 0 ? r.top - t.height - 6 : r.bottom + 6;
  #|    tip.style.left = `${left}px`;
  #|    tip.style.top = `${top}px`;
  #|  };
  #|  const show = (target) => {
  #|    const text = target.getAttribute("data-tooltip");
  #|    if (!text) return hide();
  #|    tip ??= Object.assign(document.createElement("div"), { className: "viz-tooltip", role: "tooltip" });
  #|    tip.textContent = text;
  #|    document.body.append(tip);
  #|    place(target);
  #|  };
  #|  const hide = () => tip?.remove();
  #|  addEventListener("pointerover", (e) => { const t = e.target.closest?.("[data-tooltip]"); t ? show(t) : hide(); });
  #|  addEventListener("focusin", (e) => { const t = e.target.closest?.("[data-tooltip]"); t ? show(t) : hide(); });
  #|  addEventListener("pointerleave", hide);
  #|  addEventListener("scroll", hide, true);
  #|
  #|  addEventListener("DOMContentLoaded", () => {
  #|    sendHeight();
  #|    new ResizeObserver(sendHeight).observe(document.body);
  #|  });
  #|  // Shown only once it is drawn in its own faces (Viz.tsx hides it till then): no empty or unstyled frame flashing first.
  #|  addEventListener("load", () => {
  #|    sendHeight();
  #|    document.fonts.ready.then(() => { sendHeight(); post({ type: "ready" }); });
  #|  });
  #|  addEventListener("error", (e) => post({ type: "error", message: String(e.message ?? e) }));
  #|})();

///|
/// web/src/viz/components.js, as it is.
// kept across runs: a file's words, never written
pub let viz_components : String =
  #|// What inline visualizations get beside the stylesheet (Viz.tsx, the app's viz_file.mbt), as Codex's visualize plugin
  #|// gives its own: tabs (.nav[role="tablist"]) switched by themselves, Lucide icons (data-lucide), and still.fail's
  #|// charts, <viz-chart> and <viz-spark>, drawn from the data an agent gives them in the theme's colours (var(--…), so they
  #|// follow it without being drawn again). How agents use them: station/src/skills/stillfail-viz.md.
  #|(() => {
  #|  const NS = "http://www.w3.org/2000/svg";
  #|  const TONE_INK = {
  #|    green: "--green", ok: "--green", yellow: "--yellow", amber: "--yellow", warn: "--yellow", red: "--red", error: "--red",
  #|    blue: "--blue", info: "--blue", purple: "--purple", orange: "--orange", ink: "--foreground", muted: "--muted-foreground",
  #|  };
  #|
  #|  /** An element: tag (with .classes), attributes (on* are listeners), children (strings are text). */
  #|  const h = (tag, attrs = {}, ...kids) => {
  #|    const [name, ...classes] = tag.split(".");
  #|    const el = document.createElement(name);
  #|    if (classes.length) el.className = classes.join(" ");
  #|    for (const [k, v] of Object.entries(attrs)) {
  #|      if (v === undefined || v === null || v === false) continue;
  #|      if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
  #|      else if (k === "style") el.style.cssText = v;
  #|      else el.setAttribute(k, v === true ? "" : String(v));
  #|    }
  #|    for (const kid of kids.flat(Infinity)) if (kid !== undefined && kid !== null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  #|    return el;
  #|  };
  #|  const s = (tag, attrs = {}, ...kids) => {
  #|    const el = document.createElementNS(NS, tag);
  #|    for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) el.setAttribute(k, String(v));
  #|    for (const kid of kids.flat(Infinity)) if (kid) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  #|    return el;
  #|  };
  #|  /** Puts what is given in place of an element's children, leaving out what is not there. */
  #|  const put = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((k) => k !== undefined && k !== null && k !== false && k !== ""));
  #|  const ink = (tone, i = 0) => `var(${TONE_INK[tone] ?? `--viz-series-${(i % 6) + 1}`})`;
  #|
  #|  /** The element's data: its `data` attribute, else a <script type="application/json"> inside it. */
  #|  const dataOf = (el) => {
  #|    const raw = el.getAttribute("data") ?? el.querySelector(":scope > script[type='application/json']")?.textContent;
  #|    if (!raw) return null;
  #|    try {
  #|      return JSON.parse(raw);
  #|    } catch (e) {
  #|      put(el, h("p.text-small.text-muted", {}, `${el.localName}: its data is not JSON (${e.message})`));
  #|      return undefined;
  #|    }
  #|  };
  #|  const num = (v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v.replace(/[,_]/g, ""))) ? Number(v.replace(/[,_]/g, "")) : NaN);
  #|  const fmt = (n, digits = 2) => (Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: digits }) : String(n));
  #|
  #|  /** Draws once its children are there (an element is upgraded as its tag is read, before what is inside it). */
  #|  class Base extends HTMLElement {
  #|    connectedCallback() {
  #|      if (this._drawn) return;
  #|      const go = () => {
  #|        if (this._drawn || !this.isConnected) return;
  #|        this._drawn = true;
  #|        try {
  #|          this.draw();
  #|        } catch (e) {
  #|          put(this, h("p.text-small.text-muted", {}, `${this.localName}: ${e.message}`));
  #|          postMessage({ vizMessage: true, type: "error", message: `${this.localName}: ${e.message}` }, "*");
  #|        }
  #|      };
  #|      if (document.readyState === "loading") addEventListener("DOMContentLoaded", go, { once: true });
  #|      else queueMicrotask(go);
  #|    }
  #|    draw() {}
  #|  }
  #|  const define = (name, cls) => { if (!customElements.get(name)) customElements.define(name, cls); };
  #|
  #|  /** A small line of values (a trend), as wide as it is given, in ink. */
  #|  const spark = (values, { w = 80, hgt = 22, tone } = {}) => {
  #|    const vs = values.map(num).filter(Number.isFinite);
  #|    const svg = s("svg", { class: "viz-spark", viewBox: `0 0 ${w} ${hgt}`, preserveAspectRatio: "none", width: w, height: hgt });
  #|    if (vs.length < 2) return svg;
  #|    const lo = Math.min(...vs), hi = Math.max(...vs) === lo ? lo + 1 : Math.max(...vs);
  #|    const pts = vs.map((v, i) => `${(i / (vs.length - 1)) * w},${2 + (1 - (v - lo) / (hi - lo)) * (hgt - 4)}`);
  #|    svg.append(s("polyline", { points: pts.join(" "), fill: "none", stroke: tone ? ink(tone) : "var(--viz-series-1)", "stroke-width": 1.5, "stroke-linejoin": "round", "stroke-linecap": "round", "vector-effect": "non-scaling-stroke" }));
  #|    return svg;
  #|  };
  #|  const listOf = (raw) => { try { return JSON.parse(raw); } catch { return String(raw).split(/[\s,]+/).filter(Boolean); } };
  #|
  #|  define("viz-spark", class extends Base {
  #|    draw() {
  #|      put(this, spark(listOf(this.getAttribute("data") ?? this.textContent), { w: num(this.getAttribute("width")) || 80, hgt: num(this.getAttribute("height")) || 20, tone: this.getAttribute("tone") ?? undefined }));
  #|    }
  #|  });
  #|
  #|
  #|  // ── Charts ──────────────────────────────────────────────────────────────────────────
  #|  /** Round steps for an axis from 0 (or the least, when below it) to the most. */
  #|  const ticks = (lo, hi, n = 4) => {
  #|    if (hi === lo) hi = lo + 1;
  #|    const raw = (hi - lo) / n;
  #|    const mag = 10 ** Math.floor(Math.log10(raw));
  #|    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((x) => x >= raw) ?? raw;
  #|    const start = Math.floor(lo / step) * step;
  #|    const out = [];
  #|    for (let v = start; v <= hi + step * 1e-9; v += step) out.push(Number(v.toPrecision(12)));
  #|    if (out[out.length - 1] < hi) out.push(Number((out[out.length - 1] + step).toPrecision(12)));
  #|    return out;
  #|  };
  #|  const short = (n) => {
  #|    const a = Math.abs(n);
  #|    return a >= 1e9 ? `${fmt(n / 1e9, 1)}B` : a >= 1e6 ? `${fmt(n / 1e6, 1)}M` : a >= 1e4 ? `${fmt(n / 1e3, 1)}k` : fmt(n);
  #|  };
  #|
  #|  define("viz-chart", class extends Base {
  #|    draw() {
  #|      const d = dataOf(this);
  #|      if (!d) return;
  #|      this._data = d;
  #|      this._width = 0;
  #|      this.render();
  #|      new ResizeObserver(() => { if (Math.round(this.clientWidth) !== this._width) this.render(); }).observe(this);
  #|    }
  #|    render() {
  #|      const d = this._data;
  #|      const type = this.getAttribute("type") ?? "bar";
  #|      const unit = this.getAttribute("unit") ?? "";
  #|      const width = Math.round(this.clientWidth) || 600;
  #|      this._width = width;
  #|      if (type === "donut" || type === "pie") return this.donut(d, unit);
  #|      if (type === "scatter") return this.scatter(d, unit, width);
  #|      if (type === "hbar") return this.hbar(d, unit);
  #|      const labels = d.labels ?? [];
  #|      const series = (d.series ?? [{ name: d.name ?? "", values: d.values ?? [], tone: d.tone }]).map((sr, i) => ({ ...sr, color: sr.tone ? ink(sr.tone) : ink(null, i) }));
  #|      const stacked = this.hasAttribute("stacked") && type === "bar";
  #|      const height = num(this.getAttribute("height")) || 200;
  #|      const all = stacked ? labels.map((_, i) => series.reduce((a, sr) => a + (num(sr.values[i]) || 0), 0)) : series.flatMap((sr) => sr.values.map(num).filter(Number.isFinite));
  #|      const lo = Math.min(0, ...all);
  #|      const hi = Math.max(0, ...all);
  #|      const ys = ticks(lo, hi);
  #|      const y0 = ys[0], y1 = ys[ys.length - 1];
  #|      const labelW = Math.max(...ys.map((v) => (short(v) + unit).length)) * 6.5 + 8;
  #|      const left = labelW, right = 4, top = 8, bottom = 22;
  #|      const plotW = Math.max(40, width - left - right), plotH = height - top - bottom;
  #|      const Y = (v) => top + plotH - ((v - y0) / (y1 - y0)) * plotH;
  #|      const svg = s("svg", { viewBox: `0 0 ${width} ${height}`, height, role: "img" });
  #|      for (const v of ys) {
  #|        svg.append(s("line", { class: "viz-chart-grid", x1: left, x2: width - right, y1: Y(v), y2: Y(v) }));
  #|        svg.append(s("text", { class: "viz-chart-axis", x: left - 8, y: Y(v), "text-anchor": "end", "dominant-baseline": "middle" }, short(v) + unit));
  #|      }
  #|      const n = Math.max(1, labels.length);
  #|      const band = plotW / n;
  #|      const every = Math.max(1, Math.ceil((labels.reduce((m, l) => Math.max(m, String(l).length), 0) * 6.5 + 12) / band));
  #|      labels.forEach((l, i) => {
  #|        if (i % every) return;
  #|        const x = type === "bar" ? left + band * (i + .5) : left + (n === 1 ? plotW / 2 : (plotW * i) / (n - 1));
  #|        svg.append(s("text", { class: "viz-chart-axis", x, y: height - 6, "text-anchor": n > 1 && type !== "bar" && i === 0 ? "start" : n > 1 && type !== "bar" && i === n - 1 ? "end" : "middle" }, l));
  #|      });
  #|      const tip = (i, sr, v) => `${labels[i] ?? ""}${sr.name ? ` · ${sr.name}` : ""}: ${fmt(v)}${unit}`;
  #|      if (type === "bar") {
  #|        const inner = band * .72;
  #|        const each = stacked ? inner : inner / series.length;
  #|        const r = Math.min(4, each / 4);
  #|        labels.forEach((_, i) => {
  #|          let acc = 0;
  #|          series.forEach((sr, k) => {
  #|            const v = num(sr.values[i]) || 0;
  #|            const x = left + band * i + (band - inner) / 2 + (stacked ? 0 : each * k);
  #|            const from = stacked ? acc : 0;
  #|            acc += v;
  #|            const ya = Y(Math.max(from, from + v)), yb = Y(Math.min(from, from + v));
  #|            const w = Math.max(1, each - (stacked || series.length === 1 ? 0 : 2));
  #|            const hgt = Math.max(v === 0 ? 0 : 1, yb - ya);
  #|            const top_ = !stacked || k === series.length - 1;
  #|            const path = top_ && hgt > r
  #|              ? `M${x},${ya + hgt}V${ya + r}Q${x},${ya} ${x + r},${ya}H${x + w - r}Q${x + w},${ya} ${x + w},${ya + r}V${ya + hgt}Z`
  #|              : `M${x},${ya}h${w}v${hgt}h${-w}Z`;
  #|            svg.append(s("path", { d: path, fill: sr.color, class: "viz-hit", "data-tooltip": tip(i, sr, v) }));
  #|          });
  #|        });
  #|      } else {
  #|        const X = (i) => left + (n === 1 ? plotW / 2 : (plotW * i) / (n - 1));
  #|        series.forEach((sr) => {
  #|          const pts = sr.values.map((v, i) => [X(i), Y(num(v))]).filter(([, y]) => Number.isFinite(y));
  #|          if (!pts.length) return;
  #|          const line = pts.map(([x, y], i) => `${i ? "L" : "M"}${x},${y}`).join("");
  #|          if (type === "area") svg.append(s("path", { d: `${line}L${pts[pts.length - 1][0]},${Y(Math.max(0, y0))}L${pts[0][0]},${Y(Math.max(0, y0))}Z`, fill: sr.color, "fill-opacity": series.length > 1 ? .12 : .16 }));
  #|          svg.append(s("path", { d: line, fill: "none", stroke: sr.color, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
  #|          sr.values.forEach((v, i) => {
  #|            if (!Number.isFinite(num(v))) return;
  #|            svg.append(s("circle", { cx: X(i), cy: Y(num(v)), r: pts.length > 24 ? 0 : 3, fill: sr.color }));
  #|            svg.append(s("rect", { x: X(i) - Math.max(6, plotW / n / 2), y: top, width: Math.max(12, plotW / n), height: plotH, fill: "transparent", "data-tooltip": tip(i, sr, num(v)) }));
  #|          });
  #|        });
  #|      }
  #|      const legend = series.length > 1 && h("div.viz-chart-legend", {}, series.map((sr) => h("span", {}, h("i", { style: `background:${sr.color}` }), sr.name)));
  #|      put(this, this.title_(), svg, legend);
  #|    }
  #|    title_() {
  #|      const t = this.getAttribute("title");
  #|      if (t) this.setAttribute("data-title", t), this.removeAttribute("title");
  #|      const said = this.getAttribute("data-title");
  #|      return said && h("div.viz-chart-title", {}, said);
  #|    }
  #|    hbar(d, unit) {
  #|      const items = d.items ?? (d.labels ?? []).map((l, i) => ({ label: l, value: (d.values ?? [])[i] }));
  #|      const max = num(this.getAttribute("max")) || Math.max(0, ...items.map((it) => num(it.value) || 0)) || 1;
  #|      put(this, this.title_(), h("div.viz-hbars", {}, items.map((it, i) => [
  #|        h("span.viz-bar-label", {}, it.label),
  #|        h("span.viz-bar-track", {}, h("span.viz-bar-fill", { style: `width:${Math.max(0, Math.min(100, ((num(it.value) || 0) / max) * 100))}%;background:${it.tone ? ink(it.tone) : "var(--viz-series-1)"}`, "data-tooltip": `${it.label}: ${fmt(num(it.value))}${unit}` })),
  #|        h("span.viz-bar-value", {}, it.note ?? `${fmt(num(it.value))}${unit}`),
  #|      ])));
  #|    }
  #|    scatter(d, unit, width) {
  #|      const series = (d.series ?? [{ name: d.name ?? "", points: d.points ?? [] }]).map((sr, i) => ({ ...sr, color: sr.tone ? ink(sr.tone) : ink(null, i) }));
  #|      const pts = series.flatMap((sr) => sr.points.map((p) => [num(p[0] ?? p.x), num(p[1] ?? p.y)]));
  #|      const height = num(this.getAttribute("height")) || 220;
  #|      const xs = ticks(Math.min(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[0])));
  #|      const ys = ticks(Math.min(0, ...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[1])));
  #|      const xunit = this.getAttribute("x-unit") ?? "";
  #|      const left = Math.max(...ys.map((v) => (short(v) + unit).length)) * 6.5 + 8, right = 8, top = 8, bottom = 22;
  #|      const pw = width - left - right, ph = height - top - bottom;
  #|      const X = (v) => left + ((v - xs[0]) / (xs[xs.length - 1] - xs[0])) * pw;
  #|      const Y = (v) => top + ph - ((v - ys[0]) / (ys[ys.length - 1] - ys[0])) * ph;
  #|      const svg = s("svg", { viewBox: `0 0 ${width} ${height}`, height, role: "img" });
  #|      for (const v of ys) svg.append(s("line", { class: "viz-chart-grid", x1: left, x2: width - right, y1: Y(v), y2: Y(v) }), s("text", { class: "viz-chart-axis", x: left - 8, y: Y(v), "text-anchor": "end", "dominant-baseline": "middle" }, short(v) + unit));
  #|      xs.forEach((v, i) => svg.append(s("text", { class: "viz-chart-axis", x: X(v), y: height - 6, "text-anchor": i === 0 ? "start" : i === xs.length - 1 ? "end" : "middle" }, short(v) + xunit)));
  #|      series.forEach((sr) => sr.points.forEach((p) => {
  #|        const x = num(p[0] ?? p.x), y = num(p[1] ?? p.y);
  #|        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  #|        svg.append(s("circle", { cx: X(x), cy: Y(y), r: 4, fill: sr.color, "fill-opacity": .85, class: "viz-hit", "data-tooltip": `${p.label ?? p[2] ?? (sr.name || "")}${p.label || p[2] || sr.name ? ": " : ""}${fmt(x)}${xunit}, ${fmt(y)}${unit}` }));
  #|      }));
  #|      const legend = series.length > 1 && h("div.viz-chart-legend", {}, series.map((sr) => h("span", {}, h("i", { style: `background:${sr.color};border-radius:50%` }), sr.name)));
  #|      put(this, this.title_(), svg, legend);
  #|    }
  #|    donut(d, unit) {
  #|      const items = d.items ?? (d.labels ?? []).map((l, i) => ({ label: l, value: (d.values ?? [])[i] }));
  #|      const total = items.reduce((a, it) => a + (num(it.value) || 0), 0) || 1;
  #|      const R = 60, r = this.getAttribute("type") === "pie" ? 0 : 42, c = 70;
  #|      const svg = s("svg", { viewBox: "0 0 140 140", role: "img" });
  #|      let a = -Math.PI / 2;
  #|      items.forEach((it, i) => {
  #|        const v = num(it.value) || 0;
  #|        const span = (v / total) * Math.PI * 2;
  #|        const color = it.tone ? ink(it.tone) : ink(null, i);
  #|        const b = a + span;
  #|        const big = span > Math.PI ? 1 : 0;
  #|        const p = (rad, ang) => `${c + rad * Math.cos(ang)},${c + rad * Math.sin(ang)}`;
  #|        const gap = items.length > 1 ? .012 : 0;
  #|        const d_ = span >= Math.PI * 2 - 1e-6
  #|          ? `M${c - R},${c}a${R},${R} 0 1,0 ${R * 2},0a${R},${R} 0 1,0 ${-R * 2},0${r ? `M${c - r},${c}a${r},${r} 0 1,1 ${r * 2},0a${r},${r} 0 1,1 ${-r * 2},0` : ""}Z`
  #|          : `M${p(R, a + gap)}A${R},${R} 0 ${big},1 ${p(R, b - gap)}${r ? `L${p(r, b - gap)}A${r},${r} 0 ${big},0 ${p(r, a + gap)}` : `L${c},${c}`}Z`;
  #|        svg.append(s("path", { d: d_, fill: color, "fill-rule": "evenodd", class: "viz-hit", "data-tooltip": `${it.label}: ${fmt(v)}${unit} (${fmt((v / total) * 100, 1)}%)` }));
  #|        it.color = color;
  #|        a = b;
  #|      });
  #|      const center = this.getAttribute("center");
  #|      if (r && center !== "") svg.append(s("text", { class: "viz-chart-center", x: c, y: c, "text-anchor": "middle", "dominant-baseline": "central" }, center ?? `${short(total)}${unit}`));
  #|      const legend = h("div.viz-chart-legend", {}, items.map((it) => h("span", {}, h("span", { style: "display:inline-flex;align-items:center;gap:6px" }, h("i", { style: `background:${it.color}` }), it.label), h("b", {}, `${fmt(num(it.value))}${unit}`))));
  #|      put(this, this.title_(), h("div.viz-chart-donut", {}, svg, legend));
  #|    }
  #|  });
  #|
  #|  // ── Tabs: a .nav[role="tablist"] of [role="tab"] buttons shows the panel its chosen one names ──────────────────
  #|  const TAB = '.nav[role="tablist"] [role="tab"]';
  #|  const pick = (tab) => {
  #|    for (const t of tab.closest('[role="tablist"]').querySelectorAll('[role="tab"]')) {
  #|      const on = t === tab;
  #|      t.classList.toggle("active", on);
  #|      t.setAttribute("aria-selected", String(on));
  #|      const panel = t.getAttribute("aria-controls") && document.getElementById(t.getAttribute("aria-controls"));
  #|      if (panel) panel.hidden = !on && t.getAttribute("aria-controls") !== tab.getAttribute("aria-controls");
  #|    }
  #|  };
  #|  addEventListener("click", (e) => {
  #|    const tab = e.target?.closest?.(TAB);
  #|    if (tab && !e.defaultPrevented && !tab.matches(':disabled,[aria-disabled="true"]')) pick(tab);
  #|  });
  #|  addEventListener("keydown", (e) => {
  #|    const tab = e.target?.closest?.(TAB);
  #|    if (!tab) return;
  #|    const tabs = [...tab.closest('[role="tablist"]').querySelectorAll('[role="tab"]')].filter((t) => !t.matches(':disabled,[aria-disabled="true"]'));
  #|    const at = tabs.indexOf(tab);
  #|    const to = { ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1, ArrowUp: at - 1, Home: 0, End: tabs.length - 1 }[e.key];
  #|    if (to === undefined) return;
  #|    e.preventDefault();
  #|    const next = tabs[(to + tabs.length) % tabs.length];
  #|    next.focus();
  #|    pick(next);
  #|  });
  #|
  #|  // ── Icons: <i data-icon="name"> (or Codex's data-lucide) as still.fail's own, given beside this (design/icons, in
  #|  // #viz-icons); a Lucide name still.fail has under another name is taken as its; one it has not at all, Lucide's own
  #|  // (from a CDN the frame may load), so a figure written for Codex still draws ───────────────────────────────────────
  #|  const OWN = (() => { try { return JSON.parse(document.getElementById("viz-icons")?.textContent || "{}"); } catch { return {}; } })();
  #|  const LUCIDE = {
  #|    x: "close", "rotate-cw": "refresh", "rotate-ccw": "retry", "refresh-cw": "refresh", "refresh-ccw": "refresh", ellipsis: "more",
  #|    "more-horizontal": "more", pencil: "edit", "square-pen": "edit", "pen-line": "edit", "trash-2": "trash", "external-link": "external",
  #|    "circle-check": "check-circle", "check-circle-2": "check-circle", clipboard: "paste", "clipboard-paste": "paste", funnel: "filter",
  #|    "circle-info": "info", image: "photo", smartphone: "phone", globe: "web", "sliders-horizontal": "sliders",
  #|    "chart-column": "chart", "bar-chart": "chart", "bar-chart-3": "chart", "chart-bar": "chart", "message-circle": "chat",
  #|    "messages-square": "chats", sparkles: "sparks", "volume-2": "volume", maximize: "expand", "maximize-2": "expand",
  #|    minimize: "shrink", "minimize-2": "shrink", "panel-left-open": "panel-open", "panel-left-close": "panel-close",
  #|    "hard-drive": "disk", "mouse-pointer": "cursor", "mouse-pointer-2": "cursor", type: "text-size", columns: "view-columns",
  #|    "columns-2": "view-columns", "list-tree": "view-tree", "log-in": "log-in", "log-out": "log-out", "user-round": "user",
  #|    "users-round": "users", "file-image": "photo", "folder-open": "folder", "square-terminal": "command", terminal: "command",
  #|    "skip-back": "skip-back", "skip-forward": "skip-forward", "circle-stop": "stop", octagon: "stop", "loader": "wait",
  #|  };
  #|  /** Draws every icon mark not yet drawn; again after a script adds some (window.vizIcons()). */
  #|  const icons = () => {
  #|    let foreign = false;
  #|    for (const el of document.querySelectorAll("[data-icon]:not(svg), [data-lucide]:not(svg)")) {
  #|      const asked = el.getAttribute("data-icon") ?? el.getAttribute("data-lucide");
  #|      const name = OWN[asked] ? asked : LUCIDE[asked];
  #|      if (!name || !OWN[name]) { foreign = true; continue; }
  #|      const svg = document.createElementNS(NS, "svg");
  #|      for (const a of el.attributes) if (a.name !== "data-lucide" && a.name !== "data-icon") svg.setAttribute(a.name, a.value);
  #|      Object.entries({ viewBox: "0 0 24 24", width: 16, height: 16, fill: "none", stroke: "currentColor", "stroke-width": 1.75, "stroke-linecap": "round", "stroke-linejoin": "round", "data-icon": name }).forEach(([k, v]) => svg.setAttribute(k, v));
  #|      svg.classList.add("viz-icon");
  #|      svg.innerHTML = OWN[name];
  #|      el.replaceWith(svg);
  #|    }
  #|    // which end of a button an icon is at (viz.css sets it in by less there): what is first or last in it, words
  #|    // aside from blank ones
  #|    for (const b of document.querySelectorAll(".btn")) {
  #|      const parts = [...b.childNodes].filter((n) => n.nodeType === 1 || n.textContent.trim());
  #|      const icon = (n) => n?.nodeType === 1 && (n.localName === "svg" || n.localName === "i" || n.hasAttribute("data-icon") || n.hasAttribute("data-lucide"));
  #|      const at = parts.length > 1 ? [icon(parts[0]) && "start", icon(parts[parts.length - 1]) && "end"].filter(Boolean).join(" ") : "";
  #|      if (at) b.setAttribute("data-icon-at", at);
  #|      else b.removeAttribute("data-icon-at");
  #|    }
  #|    if (!foreign) return;
  #|    const lucide = () => globalThis.lucide?.createIcons({ attrs: { width: 16, height: 16, "stroke-width": 1.75, class: "viz-icon" } });
  #|    if (globalThis.lucide) return lucide();
  #|    document.head.append(Object.assign(document.createElement("script"), { src: "https://unpkg.com/lucide@1.17.0/dist/umd/lucide.js", onload: lucide }));
  #|  };
  #|  window.vizIcons = icons;
  #|  addEventListener("DOMContentLoaded", () => {
  #|    for (const list of document.querySelectorAll('.nav[role="tablist"]')) {
  #|      const tab = list.querySelector('[role="tab"][aria-selected="true"]') ?? list.querySelector('[role="tab"].active') ?? list.querySelector('[role="tab"]');
  #|      if (tab) pick(tab);
  #|    }
  #|    icons();
  #|  });
  #|})();

///|
/// apps/mbui/assets/preview/page.js, as it is.
// kept across runs: a file's words, never written
pub let page_js : String =
  #|// First in each of a web service's pages in the app's preview (screens/Preview.kt puts it there, after <head>): what a
  #|// preview's frame and its service worker do on the web (cloud/src/preview.ts, web/src/annotate/frame.ts), for a
  #|// WebView that is the page itself. Three parts: the page's WebSockets through the app (socketScript() of
  #|// cloud/src/previewSocket.ts, as written out with the link below: regenerate it from there when that changes), its
  #|// requests' bodies, and marking the page.
  #|(() => {
  #|  // The words a person may read here in the app's language, which the app says first (PreviewWeb.kt pageScript).
  #|  const en = self.__stillfailLang === "en";
  #|  const link = (() => {
  #|  // The page's own WebSockets go through the app (the preview's JavascriptInterface, StillFailPreviewNative, on to
  #|  // the core's preview.socket): kept in the top page, which the app speaks to, for the page and its frames alike.
  #|  let top;
  #|  try { top = window.top; void top.location.href; } catch { return null; }
  #|  const native = top.StillFailPreviewNative;
  #|  if (!native) return null;
  #|  if (!top.__stillfailSockets) {
  #|    const open = new Map();
  #|    top.__stillfailSockets = open;
  #|    top.__stillfailSocketEvent = (sid, kind, a, b, c) => {
  #|      const on = open.get(sid);
  #|      if (!on) return;
  #|      if (kind === "open") on.open(a);
  #|      else if (kind === "text") on.message(a);
  #|      else if (kind === "binary") on.message(Uint8Array.from(atob(a), (ch) => ch.charCodeAt(0)));
  #|      else if (kind === "bytes") on.message(a);
  #|      else if (kind === "close") { open.delete(sid); on.close(a, b, c); }
  #|    };
  #|  }
  #|  const base64 = (bytes) => { let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };
  #|  // Where the top page's port carries bytes as they are (__stillfailSocketPort, set by its script below), a socket says
  #|  // and hears everything on it, in order, its frames never base64; else through StillFailPreviewNative. It opens once
  #|  // it is known which (a few seconds at most): nothing is sent on a socket before it is open.
  #|  return (path, protocols, on) => {
  #|    const sid = top.crypto.randomUUID();
  #|    top.__stillfailSockets.set(sid, on);
  #|    let port = null;
  #|    const opened = Promise.resolve(top.__stillfailSocketPort).then((got) => {
  #|      port = got || null;
  #|      native.open(sid, path, protocols.join(","), port !== null);
  #|    });
  #|    return {
  #|      send: (data) => (port ? port.send(sid, data) : typeof data === "string" ? native.send(sid, data) : native.sendBinary(sid, base64(data))),
  #|      close: (code, reason) => opened.then(() => (port ? port.close(sid, code, reason) : native.close(sid, code, reason))),
  #|    };
  #|  };
  #|})();
  #|  if (!link) return;
  #|  const Native = window.WebSocket;
  #|  // The sockets still open: a page that goes (reloaded, left) closes them, as the browser's own would be.
  #|  const live = new Set();
  #|  class PreviewSocket extends EventTarget {
  #|    static CONNECTING = 0;
  #|    static OPEN = 1;
  #|    static CLOSING = 2;
  #|    static CLOSED = 3;
  #|    constructor(url, protocols) {
  #|      super();
  #|      const to = new URL(url, location.href);
  #|      if (to.protocol === "http:" || to.protocol === "https:") to.protocol = to.protocol === "http:" ? "ws:" : "wss:";
  #|      if (to.protocol !== "ws:" && to.protocol !== "wss:") throw new DOMException((en ? "Not a WebSocket address: " : "不是 WebSocket 地址：") + url, "SyntaxError");
  #|      if (to.host !== location.host) return new Native(url, protocols);
  #|      this.url = to.href;
  #|      this.readyState = 0;
  #|      this.protocol = "";
  #|      this.extensions = "";
  #|      this.bufferedAmount = 0;
  #|      this.binaryType = "blob";
  #|      this.onopen = this.onmessage = this.onerror = this.onclose = null;
  #|      this._sending = Promise.resolve();
  #|      const asked = protocols === undefined ? [] : [].concat(protocols).map(String);
  #|      this._link = link(to.pathname + to.search, asked, {
  #|        open: (protocol) => {
  #|          if (this.readyState !== 0) return;
  #|          this.readyState = 1;
  #|          this.protocol = protocol;
  #|          this._fire(new Event("open"));
  #|        },
  #|        message: (data) => {
  #|          if (this.readyState !== 1) return;
  #|          let got = data;
  #|          if (typeof got !== "string") {
  #|            const bytes = new Uint8Array(got.length);
  #|            bytes.set(got);
  #|            got = this.binaryType === "arraybuffer" ? bytes.buffer : new Blob([bytes]);
  #|          }
  #|          this._fire(new MessageEvent("message", { data: got, origin: location.origin }));
  #|        },
  #|        close: (code, reason, failed) => {
  #|          if (this.readyState === 3) return;
  #|          this.readyState = 3;
  #|          live.delete(this);
  #|          if (failed) this._fire(new Event("error"));
  #|          this._fire(new CloseEvent("close", { code, reason, wasClean: !failed }));
  #|        },
  #|      });
  #|      live.add(this);
  #|    }
  #|    _fire(event) {
  #|      const handler = this["on" + event.type];
  #|      if (typeof handler === "function") handler.call(this, event);
  #|      this.dispatchEvent(event);
  #|    }
  #|    send(data) {
  #|      if (this.readyState === 0) throw new DOMException(en ? "WebSocket is not connected yet" : "WebSocket 还没连上", "InvalidStateError");
  #|      if (this.readyState !== 1) return;
  #|      // In the order sent, a Blob read first.
  #|      this._sending = this._sending.then(async () => {
  #|        if (this.readyState === 3) return;
  #|        if (typeof data === "string") return this._link.send(data);
  #|        const buffer = data instanceof Blob ? await data.arrayBuffer() : ArrayBuffer.isView(data) ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data.slice(0);
  #|        if (this.readyState !== 3) this._link.send(new Uint8Array(buffer));
  #|      });
  #|    }
  #|    close(code, reason) {
  #|      if (this.readyState >= 2) return;
  #|      const connecting = this.readyState === 0;
  #|      this.readyState = 2;
  #|      const finish = () => { if (this.readyState === 2) return this._link.close(code ?? 1000, reason ?? ""); };
  #|      // Closing an open socket follows the messages it accepted, including a Blob still being read.
  #|      if (connecting) finish();
  #|      else this._sending = this._sending.then(finish, finish);
  #|    }
  #|  }
  #|  Object.assign(PreviewSocket.prototype, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  #|  addEventListener("pagehide", () => { for (const socket of [...live]) socket.close(1001, ""); });
  #|  window.WebSocket = PreviewSocket;
  #|
  #|  // Workers the page makes from its own code (a blob: URL: a dev server's check that it is back up, in a shared
  #|  // worker) get the same WebSocket: WORKER_SOCKET goes first in their code, and each is given a port to open its
  #|  // sockets here through. A worker from a script of the service's (not blob:) keeps the browser's own.
  #|  const shim = "(() => {\n  const Native = self.WebSocket;\n  let relay = null;\n  const queued = [];\n  const sockets = new Map();\n  let next = 0;\n  const post = (message) => (relay ? relay.postMessage(message) : queued.push(message));\n  const take = (event) => {\n    if (!(event.data && event.data.stillfailSockets instanceof MessagePort)) return;\n    event.stopImmediatePropagation();\n    relay = event.data.stillfailSockets;\n    relay.onmessage = ({ data }) => sockets.get(data.id)?._on(data);\n    for (const message of queued.splice(0)) relay.postMessage(message);\n  };\n  if (typeof SharedWorkerGlobalScope !== \"undefined\" && self instanceof SharedWorkerGlobalScope) {\n    self.addEventListener(\"connect\", (event) => {\n      const port = event.ports[0];\n      port.addEventListener(\"message\", take);\n      port.start();\n    });\n  } else {\n    self.addEventListener(\"message\", take);\n  }\n  class WorkerSocket extends EventTarget {\n    static CONNECTING = 0;\n    static OPEN = 1;\n    static CLOSING = 2;\n    static CLOSED = 3;\n    constructor(url, protocols) {\n      super();\n      // A blob: worker's own location has no host: the page's origin is its.\n      const here = new URL(location.origin);\n      const to = new URL(url, location.protocol === \"blob:\" ? here : location.href);\n      if (to.host !== here.host) return new Native(url, protocols);\n      this.url = to.href;\n      this.readyState = 0;\n      this.protocol = \"\";\n      this.extensions = \"\";\n      this.bufferedAmount = 0;\n      this.binaryType = \"blob\";\n      this.onopen = this.onmessage = this.onerror = this.onclose = null;\n      this._id = ++next;\n      sockets.set(this._id, this);\n      post({ open: this._id, url: to.href, protocols: protocols === undefined ? [] : [].concat(protocols).map(String) });\n    }\n    _on(data) {\n      if (data.opened && this.readyState === 0) {\n        this.readyState = 1;\n        this.protocol = data.protocol || \"\";\n        this._fire(new Event(\"open\"));\n      } else if (data.message !== undefined && this.readyState === 1) {\n        const got = typeof data.message === \"string\" || this.binaryType === \"arraybuffer\" ? data.message : new Blob([data.message]);\n        this._fire(new MessageEvent(\"message\", { data: got }));\n      } else if (data.close && this.readyState !== 3) {\n        this.readyState = 3;\n        sockets.delete(this._id);\n        if (data.failed) this._fire(new Event(\"error\"));\n        this._fire(new CloseEvent(\"close\", { code: data.code, reason: data.reason, wasClean: !data.failed }));\n      }\n    }\n    _fire(event) {\n      const handler = this[\"on\" + event.type];\n      if (typeof handler === \"function\") handler.call(this, event);\n      this.dispatchEvent(event);\n    }\n    send(data) {\n      if (this.readyState === 0) throw new DOMException(" + JSON.stringify(en ? "WebSocket is not connected yet" : "WebSocket 还没连上") + ", \"InvalidStateError\");\n      if (this.readyState === 1) post({ id: this._id, send: data });\n    }\n    close(code, reason) {\n      if (this.readyState >= 2) return;\n      this.readyState = 2;\n      post({ id: this._id, close: [code ?? 1000, reason ?? \"\"] });\n    }\n  }\n  Object.assign(WorkerSocket.prototype, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });\n  self.WebSocket = WorkerSocket;\n})();\n";
  #|  const relay = (port) => {
  #|    const open = new Map();
  #|    port.onmessage = ({ data }) => {
  #|      if (data.open !== undefined) {
  #|        let socket;
  #|        try { socket = new PreviewSocket(data.url, data.protocols); } catch { return port.postMessage({ id: data.open, close: true, code: 1006, reason: "", failed: true }); }
  #|        socket.binaryType = "arraybuffer";
  #|        open.set(data.open, socket);
  #|        socket.onopen = () => port.postMessage({ id: data.open, opened: true, protocol: socket.protocol });
  #|        socket.onmessage = (event) => port.postMessage({ id: data.open, message: event.data });
  #|        socket.onclose = (event) => {
  #|          open.delete(data.open);
  #|          port.postMessage({ id: data.open, close: true, code: event.code, reason: event.reason, failed: !event.wasClean });
  #|        };
  #|      } else if (data.send !== undefined) {
  #|        open.get(data.id)?.send(data.send);
  #|      } else if (data.close) {
  #|        open.get(data.id)?.close(data.close[0], data.close[1]);
  #|      }
  #|    };
  #|  };
  #|  const withShim = (code) => {
  #|    // A "use strict" directive only counts first: it stays first.
  #|    const strict = /^\s*(["'])use strict\1;?/.exec(code);
  #|    return strict ? strict[0] + "\n" + shim + code.slice(strict[0].length) : shim + code;
  #|  };
  #|  const wrap = (Native, shared) => {
  #|    const Wrapped = function (url, options) {
  #|      const href = String(url);
  #|      if (!new.target || !href.startsWith("blob:")) return new Native(url, options);
  #|      let code;
  #|      try {
  #|        const read = new XMLHttpRequest();
  #|        read.open("GET", href, false);
  #|        read.send();
  #|        code = read.responseText;
  #|      } catch {
  #|        return new Native(url, options);
  #|      }
  #|      const worker = new Native(URL.createObjectURL(new Blob([withShim(code)], { type: "text/javascript" })), options);
  #|      const { port1, port2 } = new MessageChannel();
  #|      relay(port1);
  #|      (shared ? worker.port : worker).postMessage({ stillfailSockets: port2 }, [port2]);
  #|      return worker;
  #|    };
  #|    Wrapped.prototype = Native.prototype;
  #|    return Wrapped;
  #|  };
  #|  if (window.Worker) window.Worker = wrap(window.Worker, false);
  #|  if (window.SharedWorker) window.SharedWorker = wrap(window.SharedWorker, true);
  #|})();
  #|
  #|// What a request of the service's carries (a POST's body): the WebView does not hand request bodies to the app, so a
  #|// body of the page's own fetch or XMLHttpRequest to its own host is left with the app first (stash), under an id the
  #|// request then carries in a header, x-stillfail-body, which the app takes off again. The top page's fetch() goes to
  #|// the app whole instead, and its answer comes as it is sent (below).
  #|(() => {
  #|  // The words a person may read here in the app's language, which the app says first (PreviewWeb.kt pageScript).
  #|  const en = self.__stillfailLang === "en";
  #|  const native = window.StillFailPreviewNative;
  #|  if (!native || window.__stillfailBodies) return;
  #|  window.__stillfailBodies = true;
  #|  const base64 = (bytes) => { let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };
  #|  const own = (url) => { try { return new URL(url, location.href).origin === location.origin; } catch { return false; } };
  #|  const stash = (bytes, type) => {
  #|    const id = crypto.randomUUID();
  #|    native.stash(id, base64(bytes), type || "");
  #|    return id;
  #|  };
  #|  // The top page's fetch() of its own host goes through the app instead (PreviewWeb.kt fetchSaid), over a message port
  #|  // the app gives it: a WebView hands the page what the app answers only 2 KB at a time, and this way each piece of a
  #|  // body comes as the service sends it (a log, a streamed answer). Bytes go on it as they are where the app says it can
  #|  // (fetchBytes: an ArrayBuffer, the length of the fetch's id, the id, then the bytes), else as base64 in JSON. Without
  #|  // the port (a file's page, an app from before), as below.
  #|  const bridge = (() => {
  #|    if (window !== window.top || typeof native.fetchPort !== "function") return null;
  #|    const token = "stillfail-fetch-" + crypto.randomUUID();
  #|    const waiting = new Map();
  #|    const port = new Promise((resolve) => {
  #|      const take = (event) => {
  #|        // Only the app's own message (no window sent it) carrying the token asked for.
  #|        if (event.data !== token || event.source !== null || !event.ports || !event.ports[0]) return;
  #|        event.stopImmediatePropagation();
  #|        removeEventListener("message", take, true);
  #|        const got = event.ports[0];
  #|        got.onmessage = ({ data }) => {
  #|          if (data instanceof ArrayBuffer) {
  #|            const all = new Uint8Array(data);
  #|            const n = all[0];
  #|            if (!n || all.length < 1 + n) return;
  #|            const id = String.fromCharCode(...all.subarray(1, 1 + n));
  #|            const bytes = all.subarray(1 + n);
  #|            const fetching = waiting.get(id);
  #|            // Else a binary frame of a socket's.
  #|            if (fetching) fetching({ t: "chunk", bytes });
  #|            else window.__stillfailSocketEvent?.(id, "bytes", bytes);
  #|            return;
  #|          }
  #|          let said;
  #|          try { said = JSON.parse(data); } catch { return; }
  #|          if (said && said.t === "socket") return void window.__stillfailSocketEvent?.(said.id, said.kind, said.a, said.b, said.c);
  #|          waiting.get(said && said.id)?.(said);
  #|        };
  #|        resolve(got);
  #|      };
  #|      addEventListener("message", take, true);
  #|      setTimeout(() => resolve(null), 5000);
  #|    });
  #|    let asking = false;
  #|    try { asking = native.fetchPort(token) === true; } catch {}
  #|    if (!asking) return null;
  #|    let binary = false;
  #|    try { binary = native.fetchBytes() === true; } catch {}
  #|    const frame = (id, bytes) => {
  #|      const out = new Uint8Array(1 + id.length + bytes.length);
  #|      out[0] = id.length;
  #|      for (let i = 0; i < id.length; i++) out[1 + i] = id.charCodeAt(i);
  #|      out.set(bytes, 1 + id.length);
  #|      return out.buffer;
  #|    };
  #|    // The page's WebSockets (above) on the port too, where it carries bytes: a text frame and a close as JSON, a
  #|    // binary frame as it is, framed with its socket's id.
  #|    if (binary) {
  #|      window.__stillfailSocketPort = port.then((to) => to && {
  #|        send: (sid, data) => to.postMessage(typeof data === "string" ? JSON.stringify({ t: "socket", id: sid, text: data }) : frame(sid, data)),
  #|        close: (sid, code, reason) => to.postMessage(JSON.stringify({ t: "socket", id: sid, close: [code, reason] })),
  #|      });
  #|    }
  #|    const bytesOf = (text) => { const s = atob(text); const out = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i); return out; };
  #|    const define = (answer, props) => { for (const [k, v] of Object.entries(props)) Object.defineProperty(answer, k, { value: v }); return answer; };
  #|    const go = (to, asked, bytes) => new Promise((resolve, reject) => {
  #|      const id = crypto.randomUUID();
  #|      const signal = asked.signal;
  #|      const aborted = () => signal.reason ?? new DOMException("signal is aborted without reason", "AbortError");
  #|      if (signal.aborted) return reject(aborted());
  #|      let stream = null;
  #|      let done = false;
  #|      const finish = () => { done = true; waiting.delete(id); signal.removeEventListener("abort", onAbort); };
  #|      const stop = () => { if (done) return; finish(); to.postMessage(JSON.stringify({ t: "stop", id })); };
  #|      const onAbort = () => {
  #|        const why = aborted();
  #|        if (stream) { try { stream.error(why); } catch {} } else reject(why);
  #|        stop();
  #|      };
  #|      signal.addEventListener("abort", onAbort);
  #|      waiting.set(id, (said) => {
  #|        if (done) return;
  #|        if (said.t === "head") {
  #|          const moved = said.status >= 300 && said.status < 400 && said.headers.some(([k]) => k.toLowerCase() === "location");
  #|          const url = location.origin + said.path;
  #|          if (moved && asked.redirect === "error") { stop(); return reject(new TypeError("Failed to fetch")); }
  #|          if (moved && asked.redirect === "manual") { stop(); return resolve(define(Response.error(), { type: "opaqueredirect", url, redirected: false })); }
  #|          const headers = new Headers();
  #|          for (const [k, v] of said.headers) if (!/^set-cookie2?$/i.test(k)) { try { headers.append(k, v); } catch {} }
  #|          const empty = asked.method === "HEAD" || [101, 204, 205, 304].includes(said.status);
  #|          const body = empty ? null : new ReadableStream({ start: (c) => { stream = c; }, cancel: () => stop() }, new ByteLengthQueuingStrategy({ highWaterMark: 1 << 16 }));
  #|          let answer;
  #|          try { answer = new Response(body, { status: said.status, statusText: said.statusText || "", headers }); } catch (e) { stop(); return reject(new TypeError("Failed to fetch: " + e.message)); }
  #|          resolve(define(answer, { url, redirected: said.redirected === true, type: "basic" }));
  #|        } else if (said.t === "chunk") {
  #|          if (!stream) return;
  #|          stream.enqueue(said.bytes || bytesOf(said.b));
  #|          // Read too slowly (as in PreviewWeb.kt's Chunks): given up rather than kept here without end.
  #|          if (stream.desiredSize < -(32 << 20)) { stream.error(new TypeError(en ? "The page read too slowly and was stopped" : "网页读得太慢，已停止")); stop(); }
  #|        } else if (said.t === "end") {
  #|          finish();
  #|          try { stream?.close(); } catch {}
  #|        } else if (said.t === "error") {
  #|          finish();
  #|          const why = new TypeError("Failed to fetch: " + said.message);
  #|          if (stream) { try { stream.error(why); } catch {} } else reject(why);
  #|        }
  #|      });
  #|      const to_ = new URL(asked.url);
  #|      const headers = new Headers(asked.headers);
  #|      // What the browser would add to a request of its own.
  #|      if (!headers.has("accept")) headers.set("accept", "*/*");
  #|      if (!headers.has("accept-language") && navigator.languages?.length) headers.set("accept-language", navigator.languages.join(","));
  #|      headers.set("user-agent", navigator.userAgent);
  #|      if (asked.referrer && asked.referrer !== "no-referrer") headers.set("referer", asked.referrer === "about:client" ? location.href : asked.referrer);
  #|      if (asked.method !== "GET" && asked.method !== "HEAD") headers.set("origin", location.origin);
  #|      const sent = bytes && bytes.length ? bytes : null;
  #|      // Its body first, as it is, where the port carries bytes.
  #|      if (sent && binary) to.postMessage(frame(id, sent));
  #|      to.postMessage(JSON.stringify({
  #|        t: "go", id, method: asked.method, path: to_.pathname + to_.search, headers: [...headers], redirect: asked.redirect,
  #|        cookies: asked.credentials !== "omit", body: sent && !binary ? base64(sent) : "",
  #|      }));
  #|    });
  #|    const through = async (asked, bytes) => {
  #|      const to = await port;
  #|      return to ? go(to, asked, bytes) : null;
  #|    };
  #|    through.ready = port;
  #|    return through;
  #|  })();
  #|  const fetched = window.fetch;
  #|  window.fetch = async function (input, init) {
  #|    let asked;
  #|    try { asked = new Request(input, init); } catch { return fetched.call(this, input, init); }
  #|    if (bridge && own(asked.url) && /^https?:$/.test(new URL(asked.url).protocol) && !new URL(asked.url).pathname.startsWith("/_stillfail/")) {
  #|      const bytes = asked.method === "GET" || asked.method === "HEAD" ? null : new Uint8Array(await asked.clone().arrayBuffer());
  #|      const answer = await bridge(asked, bytes);
  #|      if (answer) return answer;
  #|    }
  #|    if (!own(asked.url) || asked.method === "GET" || asked.method === "HEAD") return fetched.call(this, input, init);
  #|    const bytes = new Uint8Array(await asked.clone().arrayBuffer());
  #|    if (!bytes.length) return fetched.call(this, input, init);
  #|    const headers = new Headers(asked.headers);
  #|    headers.set("x-stillfail-body", stash(bytes, headers.get("content-type")));
  #|    return fetched.call(this, new Request(asked, { headers }));
  #|  };
  #|  const X = XMLHttpRequest.prototype;
  #|  const opened = X.open, sent = X.send, typed = X.setRequestHeader;
  #|  X.open = function (method, url, async) {
  #|    this.__stillfail = { method: String(method).toUpperCase(), url: String(url), async: async !== false, type: null };
  #|    return opened.apply(this, arguments);
  #|  };
  #|  X.setRequestHeader = function (name, value) {
  #|    if (this.__stillfail && String(name).toLowerCase() === "content-type") this.__stillfail.type = String(value);
  #|    return typed.apply(this, arguments);
  #|  };
  #|  X.send = function (body) {
  #|    const asked = this.__stillfail;
  #|    if (!asked || body == null || asked.method === "GET" || asked.method === "HEAD" || !own(asked.url)) return sent.apply(this, arguments);
  #|    if (typeof body === "string") {
  #|      typed.call(this, "x-stillfail-body", stash(new TextEncoder().encode(body), asked.type || "text/plain;charset=UTF-8"));
  #|      return sent.call(this, body);
  #|    }
  #|    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
  #|      const bytes = body instanceof ArrayBuffer ? new Uint8Array(body) : new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  #|      typed.call(this, "x-stillfail-body", stash(bytes, asked.type));
  #|      return sent.call(this, body);
  #|    }
  #|    // A Blob, a form: read first (only when the request waits for nothing: a synchronous one goes without).
  #|    if (!asked.async) return sent.apply(this, arguments);
  #|    const answer = new Response(body);
  #|    const type = asked.type || answer.headers.get("content-type");
  #|    answer.arrayBuffer().then((buffer) => {
  #|      typed.call(this, "x-stillfail-body", stash(new Uint8Array(buffer), type));
  #|      if (!asked.type && type) typed.call(this, "content-type", type);
  #|      sent.call(this, buffer);
  #|    }, () => sent.call(this, body));
  #|  };
  #|
  #|  // The top page's asynchronous XMLHttpRequest of its own host goes the same way (its progress as the body comes): the
  #|  // request itself stays the page's, with what it says (its state, its answer, its events) given here.
  #|  if (!bridge) return;
  #|  const opened2 = X.open, sent2 = X.send, typed2 = X.setRequestHeader, aborted2 = X.abort, header2 = X.getResponseHeader, headers2 = X.getAllResponseHeaders;
  #|  const SHOWN = ["readyState", "status", "statusText", "responseURL", "responseText", "response", "responseXML"];
  #|  const unshow = (xhr) => { for (const k of SHOWN) delete xhr[k]; };
  #|  X.open = function (method, url, async) {
  #|    const had = this.__stillfailX;
  #|    if (had && had.state && !had.state.over) { had.state.over = true; had.controller.abort(); }
  #|    unshow(this);
  #|    this.__stillfailX = { method: String(method).toUpperCase(), url: String(url), async: async !== false, headers: [] };
  #|    return opened2.apply(this, arguments);
  #|  };
  #|  X.setRequestHeader = function (name, value) {
  #|    this.__stillfailX?.headers.push([String(name), String(value)]);
  #|    return typed2.apply(this, arguments);
  #|  };
  #|  X.getResponseHeader = function (name) {
  #|    const state = this.__stillfailX?.state;
  #|    if (!state) return header2.apply(this, arguments);
  #|    return state.readyState >= 2 && state.headers ? state.headers.get(name) : null;
  #|  };
  #|  X.getAllResponseHeaders = function () {
  #|    const state = this.__stillfailX?.state;
  #|    if (!state) return headers2.apply(this, arguments);
  #|    return state.readyState >= 2 && state.headers ? [...state.headers].map(([k, v]) => k + ": " + v + "\r\n").join("") : "";
  #|  };
  #|  X.abort = function () {
  #|    const asked = this.__stillfailX;
  #|    if (!asked || !asked.state) return aborted2.apply(this, arguments);
  #|    const state = asked.state;
  #|    if (state.over) { state.readyState = 0; return; }
  #|    state.over = true;
  #|    asked.controller.abort();
  #|    state.fail("abort");
  #|    state.readyState = 0;
  #|  };
  #|  X.send = function (body) {
  #|    const asked = this.__stillfailX;
  #|    const xhr = this;
  #|    let to;
  #|    try { to = new URL(asked.url, location.href); } catch { return sent2.apply(this, arguments); }
  #|    if (!asked || !asked.async || asked.state || to.origin !== location.origin || to.pathname.startsWith("/_stillfail/") || xhr.responseType === "document" || (typeof Document !== "undefined" && body instanceof Document)) return sent2.apply(this, arguments);
  #|    const args = arguments;
  #|    const controller = new AbortController();
  #|    const state = { readyState: 1, status: 0, statusText: "", url: "", headers: null, text: "", pieces: [], loaded: 0, over: false };
  #|    asked.controller = controller;
  #|    const fire = (type) => xhr.dispatchEvent(type === "readystatechange" ? new Event(type) : new ProgressEvent(type, { lengthComputable: state.total > 0, loaded: state.loaded, total: state.total || 0 }));
  #|    const move = (n) => { state.readyState = n; fire("readystatechange"); };
  #|    state.fail = (type) => {
  #|      state.status = 0; state.statusText = ""; state.headers = null; state.text = ""; state.pieces = [];
  #|      move(4); fire(type); fire("loadend");
  #|    };
  #|    const whole = () => {
  #|      if (state.readyState !== 4) return null;
  #|      const type = xhr.responseType;
  #|      if (type === "json") { try { return JSON.parse(state.text); } catch { return null; } }
  #|      if (type === "arraybuffer") return joined();
  #|      if (type === "blob") return new Blob(state.pieces, { type: state.headers?.get("content-type") || "" });
  #|      return state.text;
  #|    };
  #|    const joined = () => { const out = new Uint8Array(state.loaded); let at = 0; for (const p of state.pieces) { out.set(p, at); at += p.length; } return out.buffer; };
  #|    (async () => {
  #|      const port = await bridge.ready;
  #|      if (!port) return sent2.apply(xhr, args);
  #|      let request;
  #|      try {
  #|        const headers = new Headers(asked.headers);
  #|        request = new Request(to.href, { method: asked.method, headers, body: asked.method === "GET" || asked.method === "HEAD" ? undefined : body ?? undefined, signal: controller.signal, credentials: "include" });
  #|      } catch {
  #|        return sent2.apply(xhr, args);
  #|      }
  #|      asked.state = state;
  #|      Object.defineProperties(xhr, {
  #|        readyState: { get: () => state.readyState, configurable: true },
  #|        status: { get: () => state.status, configurable: true },
  #|        statusText: { get: () => state.statusText, configurable: true },
  #|        responseURL: { get: () => state.url, configurable: true },
  #|        responseXML: { get: () => null, configurable: true },
  #|        responseText: { get: () => { if (xhr.responseType && xhr.responseType !== "text") throw new DOMException(en ? "responseType is not text" : "responseType 不是文字", "InvalidStateError"); return state.text; }, configurable: true },
  #|        response: { get: () => (!xhr.responseType || xhr.responseType === "text" ? state.text : whole()), configurable: true },
  #|      });
  #|      fire("loadstart");
  #|      let timer = 0;
  #|      if (xhr.timeout > 0) timer = setTimeout(() => { if (state.over) return; state.over = true; controller.abort(); state.fail("timeout"); }, xhr.timeout);
  #|      try {
  #|        const bytes = asked.method === "GET" || asked.method === "HEAD" ? null : new Uint8Array(await request.clone().arrayBuffer());
  #|        const answer = await bridge(request, bytes);
  #|        if (state.over) return;
  #|        state.status = answer.status; state.statusText = answer.statusText; state.url = answer.url; state.headers = answer.headers;
  #|        state.total = Number(answer.headers.get("content-length")) || 0;
  #|        move(2);
  #|        const charset = /charset=([^;]+)/i.exec(answer.headers.get("content-type") || "")?.[1]?.trim().replace(/"/g, "") || "utf-8";
  #|        let decode;
  #|        try { decode = new TextDecoder(charset); } catch { decode = new TextDecoder(); }
  #|        const text = !xhr.responseType || xhr.responseType === "text" || xhr.responseType === "json";
  #|        if (answer.body) {
  #|          const reader = answer.body.getReader();
  #|          for (;;) {
  #|            const { value, done } = await reader.read();
  #|            if (state.over) return;
  #|            if (done) break;
  #|            state.loaded += value.length;
  #|            if (text) state.text += decode.decode(value, { stream: true }); else state.pieces.push(value);
  #|            move(3);
  #|            fire("progress");
  #|          }
  #|        }
  #|        if (text) state.text += decode.decode();
  #|        state.over = true;
  #|        clearTimeout(timer);
  #|        if (state.readyState < 3) move(3);
  #|        move(4);
  #|        fire("load");
  #|        fire("loadend");
  #|      } catch {
  #|        clearTimeout(timer);
  #|        if (state.over) return;
  #|        state.over = true;
  #|        state.fail("error");
  #|      }
  #|    })();
  #|  };
  #|})();
  #|
  #|// Marking the page for a chat's agent (as web/src/annotate/frame.ts does in a preview's frame): told by the app
  #|// (__stillfailMarks.on / remove / clear / scroll), it holds the page's taps while picking, says what was picked
  #|// (StillFailPreviewNative.marked, `picked`) and where the marks are as the page scrolls or moves (`at`, in the
  #|// page's viewport, with its width so the app knows its scale). The app draws the marks, and takes the pictures.
  #|(() => {
  #|  // The words a person may read here in the app's language, which the app says first (PreviewWeb.kt pageScript).
  #|  const en = self.__stillfailLang === "en";
  #|  const native = window.StillFailPreviewNative;
  #|  if (!native || window !== window.top || window.__stillfailMarks) return;
  #|  let on = false;
  #|  let marks = [];
  #|  let next = 1;
  #|  const say = (data) => native.marked(JSON.stringify(data));
  #|  const box = (r) => ({ x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) });
  #|  let told = "";
  #|  const draw = () => {
  #|    const at = marks.map((m) => ({ n: m.n, ...box(m.el.isConnected ? m.el.getBoundingClientRect() : m.rect) }));
  #|    const now = JSON.stringify([innerWidth, at]);
  #|    if (now !== told) { told = now; say({ event: "at", at, width: innerWidth, height: innerHeight }); }
  #|  };
  #|  let frame = 0;
  #|  const loop = () => { draw(); frame = on || marks.length ? requestAnimationFrame(loop) : 0; };
  #|  const wake = () => { if (!frame) frame = requestAnimationFrame(loop); };
  #|  const target = (el) => {
  #|    if (!el || !(el instanceof Element)) return null;
  #|    const svg = el.closest("svg");
  #|    return svg && svg !== el ? svg : el;
  #|  };
  #|  const pick = (el) => {
  #|    const had = marks.find((m) => m.el === el);
  #|    if (had) { say({ event: "focus", n: had.n }); return; }
  #|    const r = el.getBoundingClientRect();
  #|    const n = next++;
  #|    marks.push({ n, el, rect: r });
  #|    say({ event: "picked", mark: {
  #|      n, path: location.pathname + location.search + location.hash, viewport: { width: innerWidth, height: innerHeight },
  #|      label: label(el), kind: kindOf(el), selector: selector(el), text: words(el), rect: box(r),
  #|      page: box(new DOMRect(r.left + scrollX, r.top + scrollY, r.width, r.height)), component: component(el),
  #|    } });
  #|    wake();
  #|  };
  #|  const hold = (event) => {
  #|    if (!on) return;
  #|    event.preventDefault();
  #|    event.stopImmediatePropagation();
  #|    if (event.type === "click") { const el = target(event.target); if (el) pick(el); }
  #|  };
  #|  for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick", "auxclick", "contextmenu", "submit"]) document.addEventListener(type, hold, true);
  #|  window.__stillfailMarks = {
  #|    on(value) { on = value; wake(); },
  #|    remove(n) { marks = marks.filter((m) => m.n !== n); told = ""; wake(); },
  #|    clear() { marks = []; next = 1; told = ""; wake(); },
  #|    /** Where a mark is now, in the viewport; `center`: the page scrolled first so that it is in the middle. */
  #|    place(n, center) {
  #|      const m = marks.find((x) => x.n === n);
  #|      if (!m) return null;
  #|      if (center) {
  #|        const r = m.el.isConnected ? m.el.getBoundingClientRect() : m.rect;
  #|        scrollTo({ left: scrollX, top: Math.max(0, r.top + scrollY + r.height / 2 - innerHeight / 2), behavior: "instant" });
  #|      }
  #|      return JSON.stringify({ ...box(m.el.isConnected ? m.el.getBoundingClientRect() : m.rect), width: innerWidth, scrollY });
  #|    },
  #|    back(y) { scrollTo({ left: scrollX, top: y, behavior: "instant" }); },
  #|  };
  #|
  #|  /** Names that look made by a build (css-in-js, css modules) say nothing to a person. */
  #|  const made = (name) => /\d{3,}|^css-|^sc-|^_|__[A-Za-z0-9]{5,}$|^[a-z]{1,3}-[A-Za-z0-9]{5,}$/.test(name);
  #|  function label(el) {
  #|    let text = el.localName;
  #|    if (el.id && !made(el.id)) text += "#" + el.id;
  #|    const classes = [...el.classList].filter((c) => !made(c)).slice(0, 3);
  #|    if (classes.length) text += "." + classes.join(".");
  #|    return text;
  #|  }
  #|  const KINDS = en ? {
  #|    button: "button", a: "link", img: "image", svg: "icon", picture: "image", video: "video", input: "input", textarea: "input",
  #|    select: "dropdown", label: "label", h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading", p: "paragraph",
  #|    li: "list item", ul: "list", ol: "list", nav: "navigation", header: "header", footer: "footer", table: "table", tr: "table row", td: "cell",
  #|    th: "table header", form: "form", aside: "sidebar", dialog: "dialog", code: "code", pre: "code",
  #|  } : {
  #|    button: "按钮", a: "链接", img: "图片", svg: "图标", picture: "图片", video: "视频", input: "输入框", textarea: "输入框",
  #|    select: "下拉框", label: "标签", h1: "标题", h2: "标题", h3: "标题", h4: "标题", h5: "标题", h6: "标题", p: "段落",
  #|    li: "列表项", ul: "列表", ol: "列表", nav: "导航", header: "页头", footer: "页脚", table: "表格", tr: "表格行", td: "单元格",
  #|    th: "表头", form: "表单", aside: "侧栏", dialog: "对话框", code: "代码", pre: "代码",
  #|  };
  #|  function kindOf(el) {
  #|    const role = el.getAttribute("role");
  #|    if (role === "button") return KINDS.button;
  #|    if (role === "link") return KINDS.a;
  #|    if (el instanceof HTMLInputElement && ["button", "submit", "reset"].includes(el.type)) return KINDS.button;
  #|    if (el instanceof HTMLInputElement && ["checkbox", "radio"].includes(el.type)) return en ? "checkbox" : "选框";
  #|    if (KINDS[el.localName]) return KINDS[el.localName];
  #|    const own = [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim());
  #|    return own ? (en ? "text" : "文字") : (en ? "block" : "区块");
  #|  }
  #|  function selector(el) {
  #|    const one = (css) => { try { return document.querySelectorAll(css).length === 1; } catch { return false; } };
  #|    const parts = [];
  #|    for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
  #|      if (node.id && !made(node.id) && one("#" + CSS.escape(node.id))) { parts.unshift("#" + CSS.escape(node.id)); break; }
  #|      const tag = ["data-testid", "data-test", "data-cy", "data-qa"].find((a) => node.hasAttribute(a));
  #|      if (tag) {
  #|        const css = "[" + tag + '="' + CSS.escape(node.getAttribute(tag)) + '"]';
  #|        if (one(css)) { parts.unshift(css); break; }
  #|      }
  #|      let part = node.localName;
  #|      const kin = node.parentElement ? [...node.parentElement.children].filter((c) => c.localName === node.localName) : [];
  #|      if (kin.length > 1) part += ":nth-of-type(" + (kin.indexOf(node) + 1) + ")";
  #|      parts.unshift(part);
  #|      if (node.localName === "body") break;
  #|    }
  #|    return parts.join(" > ");
  #|  }
  #|  function words(el) {
  #|    const cut = (s) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > 80 ? t.slice(0, 80) + "…" : t; };
  #|    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return cut(el.value || el.placeholder || "");
  #|    if (el instanceof HTMLImageElement) return cut(el.alt);
  #|    const aria = el.getAttribute("aria-label");
  #|    if (aria) return cut(aria);
  #|    return cut(el.innerText ?? el.textContent ?? "");
  #|  }
  #|  function component(el) {
  #|    const names = [];
  #|    let source = null;
  #|    const fiberKey = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
  #|    if (fiberKey) {
  #|      for (let fiber = el[fiberKey]; fiber && names.length < 4; fiber = fiber.return) {
  #|        if (!source && fiber._debugSource) source = fiber._debugSource.fileName + ":" + fiber._debugSource.lineNumber;
  #|        const type = fiber.type;
  #|        if (!type || typeof type === "string") continue;
  #|        const name = type.displayName || type.name || (type.render && type.render.name);
  #|        if (name && !names.includes(name) && /^[A-Z]/.test(name)) names.unshift(name);
  #|      }
  #|    } else {
  #|      let node = el;
  #|      while (node && !node.__vueParentComponent) node = node.parentElement;
  #|      for (let c = node ? node.__vueParentComponent : null; c && names.length < 4; c = c.parent) {
  #|        const name = c.type.__name || c.type.name || (c.type.__file && c.type.__file.split("/").pop().replace(/\.vue$/, ""));
  #|        if (!source && c.type.__file) source = c.type.__file;
  #|        if (name && !names.includes(name)) names.unshift(name);
  #|      }
  #|    }
  #|    if (!names.length) return null;
  #|    return names.join(" › ") + (source ? "（" + source + "）" : "");
  #|  }
  #|})();

///|
/// design/icons/*.svg: each one's inside, by its name, as JSON (for a <script> element: no `<`).
// kept across runs: a file's words, never written
pub let viz_icons : String =
  #|{"agent":"\u003ccircle cx=\"12\" cy=\"6\" r=\"2.5\"/> \u003ccircle cx=\"6\" cy=\"18\" r=\"2.5\"/> \u003ccircle cx=\"18\" cy=\"18\" r=\"2.5\"/> \u003cpath d=\"M12 8.5V12M12 12H8C6.89543 12 6 12.8954 6 14V15.5M12 12H16C17.1046 12 18 12.8954 18 14V15.5\"/>","archive":"\u003cpath d=\"M20 16.8V10.6C20 10.0399 20 9.75992 19.891 9.54601C19.7951 9.35785 19.6422 9.20487 19.454 9.10899C19.2401 9 18.9601 9 18.4 9H5.6C5.03995 9 4.75992 9 4.54601 9.10899C4.35785 9.20487 4.20487 9.35785 4.10899 9.54601C4 9.75992 4 10.0399 4 10.6V16.8C4 17.9201 4 18.4802 4.21799 18.908C4.40973 19.2843 4.71569 19.5903 5.09202 19.782C5.51984 20 6.0799 20 7.2 20H16.8C17.9201 20 18.4802 20 18.908 19.782C19.2843 19.5903 19.5903 19.2843 19.782 18.908C20 18.4802 20 17.9201 20 16.8Z\"/> \u003cpath d=\"M6 8V4C6 3.44772 6.44772 3 7 3H10.0858C10.351 3 10.6054 3.10536 10.7929 3.29289L12.2071 4.70711C12.3946 4.89464 12.649 5 12.9142 5H17C17.5523 5 18 5.44772 18 6V8\"/> \u003cpath d=\"M8 13L12 13\"/>","arrow-down":"\u003cpath d=\"M18 14L12 20L6 14\"/> \u003cpath d=\"M12 19V4\"/>","arrow-left":"\u003cpath d=\"M10 6L4 12L10 18\"/> \u003cpath d=\"M5 12H20\"/>","arrow-right":"\u003cpath d=\"M14 6L20 12L14 18\"/> \u003cpath d=\"M19 12H4\"/>","arrow-up-right":"\u003cpath d=\"M18 15V6M18 6H9M18 6L6.25 17.75\"/>","arrow-up":"\u003cpath d=\"M12 5V20\"/> \u003cpath d=\"M6 10L12 4L18 10\"/>","back-15":"\u003cpath d=\"M12.5393 0.0809335C12.8204 0.222001 13 0.524565 13 0.85715V2.04938C18.0533 2.5511 22 6.81465 22 12C22 17.5228 17.5228 22 12 22C6.47715 22 2 17.5228 2 12C2 9.6195 2.83304 7.43086 4.22263 5.71362C4.57004 5.28429 5.19972 5.21789 5.62905 5.5653C6.05837 5.91271 6.12478 6.54238 5.77737 6.97171C4.66536 8.34592 4 10.0939 4 12C4 16.4183 7.58172 20 12 20C16.4183 20 20 16.4183 20 12C20 7.92038 16.9463 4.55399 13 4.06189V5.14285C13 5.47544 12.8204 5.778 12.5393 5.91907C12.2582 6.06013 11.9263 6.01424 11.6879 5.80132L9.28785 3.65847C9.10546 3.49562 9 3.25438 9 3C9 2.74562 9.10546 2.50438 9.28785 2.34153L11.6879 0.198677C11.9263 -0.0142387 12.2582 -0.0601344 12.5393 0.0809335Z\" fill=\"currentColor\" stroke=\"none\"/> \u003cpath d=\"M8.53125 14.8745C8.53125 15.4761 8.84814 15.8198 9.41211 15.8198C9.9707 15.8198 10.2876 15.4814 10.2876 14.8745V9.44971C10.2876 8.79443 9.86865 8.37012 9.24023 8.37012C8.88037 8.37012 8.49902 8.49365 8.08008 8.76221L7.20459 9.34766C6.8877 9.54639 6.72656 9.78271 6.72656 10.0459C6.72656 10.4004 6.98438 10.6582 7.33887 10.6582C7.51611 10.6582 7.6665 10.6045 7.9458 10.4272L8.50977 10.0459H8.53125V14.8745Z\" fill=\"currentColor\" stroke=\"none\"/> \u003cpath d=\"M11.6519 14.2461C11.6519 15.1108 12.7744 15.9111 14.2515 15.9111C16.0239 15.9111 17.1733 14.8584 17.1733 13.2524C17.1733 11.813 16.2173 10.8516 14.7993 10.8516C14.1655 10.8516 13.5854 11.0718 13.3276 11.4102H13.2363L13.3545 9.82031H16.0508C16.5718 9.82031 16.8564 9.57324 16.8564 9.12744C16.8564 8.67627 16.5664 8.41309 16.0508 8.41309H13C12.3286 8.41309 11.9741 8.70312 11.9365 9.27783L11.7593 11.8882C11.7217 12.4307 12.1138 12.8013 12.6401 12.8013C12.855 12.8013 13.043 12.7368 13.3115 12.5273C13.6338 12.2964 13.9883 12.1675 14.3213 12.1675C14.998 12.1675 15.4814 12.6294 15.4814 13.3008C15.4814 14.0098 14.9766 14.4878 14.2676 14.4878C13.7788 14.4878 13.3921 14.2729 13.0215 13.8164C12.8174 13.5747 12.6187 13.478 12.3608 13.478C11.9258 13.478 11.6519 13.8271 11.6519 14.2461Z\" fill=\"currentColor\" stroke=\"none\"/>","bell":"\u003cpath d=\"M4.69376 9.44981C5.15435 5.76511 8.28661 3 12 3C15.7134 3 18.8456 5.76511 19.3062 9.44981L19.969 14.7519C20.1182 15.9456 19.1874 17 17.9844 17H6.01555C4.81256 17 3.88178 15.9456 4.031 14.7519L4.69376 9.44981Z\"/> \u003cpath d=\"M16 17C16 19.2091 14.2091 21 12 21C9.79086 21 8 19.2091 8 17\"/>","bot":"\u003ccircle cx=\"12\" cy=\"12\" r=\"9\"/> \u003cpath d=\"M9.5 9.75V12.25\"/> \u003cpath d=\"M14.5 9.75V12.25\"/>","boxes":"\u003cpath d=\"M18 4H14V10H20V6C20 4.89543 19.1046 4 18 4Z\"/> \u003cpath d=\"M10 20V8H6C4.89543 8 4 8.89543 4 10V14M4 14H16V18C16 19.1046 15.1046 20 14 20H6C4.89543 20 4 19.1046 4 18V14Z\"/>","brain":"\u003cpath d=\"M4.33682 11.0002C4.12085 10.5456 4 10.037 4 9.5002C4 7.73696 5.30385 6.27826 7 6.03564\"/> \u003cpath d=\"M19.6632 11.0002C19.8792 10.5456 20 10.037 20 9.5002C20 7.73696 18.6961 6.27826 17 6.03564\"/> \u003cpath d=\"M7 16.8295C6.68722 16.94 6.35064 17.0002 6 17.0002C4.34315 17.0002 3 15.657 3 14.0002C3 12.694 3.83481 11.5827 5 11.1709\"/> \u003cpath d=\"M17 16.8295C17.3128 16.94 17.6494 17.0002 18 17.0002C19.6569 17.0002 21 15.657 21 14.0002C21 12.694 20.1652 11.5827 19 11.1709\"/> \u003cpath d=\"M12 5.5C12 4.11929 10.8807 3 9.5 3C8.11929 3 7 4.11929 7 5.5C7 6.06291 7.18604 6.58237 7.5 7.00024\"/> \u003cpath d=\"M12 5.5C12 4.11929 13.1193 3 14.5 3C15.8807 3 17 4.11929 17 5.5C17 6.06291 16.814 6.58237 16.5 7.00024\"/> \u003cpath d=\"M12 5.5V17.5\"/> \u003cpath d=\"M12 17.5C12 19.433 10.433 21 8.5 21C6.567 21 5 19.433 5 17.5\"/> \u003cpath d=\"M19 17.5C19 19.433 17.433 21 15.5 21C13.567 21 12 19.433 12 17.5\"/>","camera":"\u003cpath d=\"M5 7H6.42963C7.09834 7 7.7228 6.6658 8.09373 6.1094L8.90627 4.8906C9.2772 4.3342 9.90166 4 10.5704 4H13.4296C14.0983 4 14.7228 4.3342 15.0937 4.8906L15.9063 6.1094C16.2772 6.6658 16.9017 7 17.5704 7H19C20.1046 7 21 7.89543 21 9V18C21 19.1046 20.1046 20 19 20H5C3.89543 20 3 19.1046 3 18V9C3 7.89543 3.89543 7 5 7Z\"/> \u003cpath d=\"M15 13C15 14.6569 13.6569 16 12 16C10.3431 16 9 14.6569 9 13C9 11.3431 10.3431 10 12 10C13.6569 10 15 11.3431 15 13Z\"/>","captions":"\u003cpath d=\"M15.9571 11.2929C15.5666 10.9024 14.9334 10.9024 14.5429 11.2929C14.1524 11.6834 14.1524 12.3166 14.5429 12.7071C14.9334 13.0976 15.5666 13.0976 15.9571 12.7071C16.3476 12.3166 16.9808 12.3166 17.3713 12.7071C17.7618 13.0976 17.7618 13.7308 17.3713 14.1213C16.1997 15.2929 14.3003 15.2929 13.1287 14.1213C11.9571 12.9497 11.9571 11.0503 13.1287 9.87868C14.3003 8.70711 16.1997 8.70711 17.3713 9.87868C17.7618 10.2692 17.7618 10.9024 17.3713 11.2929C16.9808 11.6834 16.3476 11.6834 15.9571 11.2929ZM9.62552 11.0726C9.26263 10.9261 8.83433 11.0015 8.54289 11.2929C8.15237 11.6834 8.15237 12.3166 8.54289 12.7071C8.93342 13.0976 9.56658 13.0976 9.95711 12.7071C10.3476 12.3166 10.9808 12.3166 11.3713 12.7071C11.7618 13.0976 11.7618 13.7308 11.3713 14.1213C10.1997 15.2929 8.30025 15.2929 7.12868 14.1213C5.95711 12.9497 5.95711 11.0503 7.12868 9.87868C8.00741 8.99995 9.2939 8.78174 10.3745 9.21816C10.7385 9.36517 11.0787 9.58604 11.3713 9.87868C11.7618 10.2692 11.7618 10.9024 11.3713 11.2929C10.9808 11.6834 10.3476 11.6834 9.95711 11.2929C9.85782 11.1936 9.74498 11.1209 9.62552 11.0726Z\" fill=\"currentColor\" stroke=\"none\"/> \u003cpath d=\"M4 6C4 4.89543 4.89543 4 6 4H18C19.1046 4 20 4.89543 20 6V18C20 19.1046 19.1046 20 18 20H6C4.89543 20 4 19.1046 4 18V6Z\"/>","chart":"\u003cpath d=\"M5.665 13.7773C4.74545 13.7773 4 14.5228 4 15.4423V18.3346C4 19.2541 4.74545 19.9996 5.665 19.9996C6.58455 19.9996 7.33 19.2541 7.33 18.3346V15.4423C7.33 14.5228 6.58455 13.7773 5.665 13.7773Z\"/> \u003cpath d=\"M11.995 9.33398C11.0755 9.33398 10.33 10.0794 10.33 10.999V18.3356C10.33 19.2552 11.0755 20.0007 11.995 20.0007C12.9146 20.0007 13.66 19.2552 13.66 18.3356V10.999C13.66 10.0794 12.9146 9.33398 11.995 9.33398Z\"/> \u003cpath d=\"M18.335 4C17.4154 4 16.67 4.74545 16.67 5.665V18.335C16.67 19.2546 17.4154 20 18.335 20C19.2546 20 20 19.2546 20 18.335V5.665C20 4.74545 19.2546 4 18.335 4Z\"/>","chat":"\u003cpath d=\"M5.00195 4H19.002C20.1065 4 21.002 4.89543 21.002 6V16C21.002 17.1046 20.1065 18 19.002 18H12.002L7.00195 21V18H5.00195C3.89738 18 3.00195 17.1046 3.00195 16V6C3.00195 4.89543 3.89738 4 5.00195 4Z\"/>","chats":"\u003cpath d=\"M5.00195 8H15.002C16.1065 8 17.002 8.89543 17.002 10V16C17.002 17.1046 16.1065 18 15.002 18H10.502L6.00195 20.5V18H5.00195C3.89738 18 3.00195 17.1046 3.00195 16V10C3.00195 8.89543 3.89738 8 5.00195 8Z\"/> \u003cpath d=\"M16.9998 14H19.002C20.1065 14 21.002 13.1046 21.002 12V6C21.002 4.89543 20.1065 4 19.002 4H9.00195C7.89738 4 7.00195 4.89543 7.00195 6V8\"/>","check-circle":"\u003cpath d=\"M15 9.5L10.5 15L8.5 13M21 12C21 16.9706 16.9706 21 12 21C7.02944 21 3 16.9706 3 12C3 7.02944 7.02944 3 12 3C16.9706 3 21 7.02944 21 12Z\"/>","check":"\u003cpath d=\"M5 12.75L10 19L19 5\"/>","chevron-down":"\u003cpath d=\"M20 9L13.4142 15.5858C12.6332 16.3668 11.3669 16.3668 10.5858 15.5858L4 9\"/>","chevron-left":"\u003cpath d=\"M15.0002 20L8.4144 13.4142C7.63335 12.6332 7.63335 11.3669 8.4144 10.5858L15.0002 4\"/>","chevron-right":"\u003cpath d=\"M9 4L15.5858 10.5858C16.3668 11.3668 16.3668 12.6331 15.5858 13.4142L9 20\"/>","chevron-up":"\u003cpath d=\"M4 14.9999L10.5858 8.41416C11.3668 7.63311 12.6331 7.63311 13.4142 8.41415L20 14.9999\"/>","chevrons-up-down":"\u003cpath d=\"M8 8.99985L11.2929 5.70696C11.6834 5.31643 12.3166 5.31643 12.7071 5.70696L16 8.99985\"/> \u003cpath d=\"M8 15L11.2929 18.2929C11.6834 18.6834 12.3166 18.6834 12.7071 18.2929L16 15\"/>","clips":"\u003cpath d=\"M7.90035 12.0002L3.59283 14.1014C2.84406 14.4666 2.84406 15.5337 3.59283 15.8989L11.5619 19.7863C11.8386 19.9213 12.1621 19.9213 12.4388 19.7863L20.4079 15.8989C21.1566 15.5337 21.1566 14.4666 20.4079 14.1014L16.1004 12.0002M7.90035 12.0002L3.59283 9.89893C2.84406 9.53367 2.84406 8.46664 3.59283 8.10139L11.5619 4.21402C11.8386 4.07905 12.1621 4.07905 12.4388 4.21402L20.4079 8.10139C21.1566 8.46664 21.1566 9.53367 20.4079 9.89893L16.1004 12.0002M7.90035 12.0002L11.5619 13.7863C11.8386 13.9213 12.1621 13.9213 12.4388 13.7863L16.1004 12.0002\"/>","close":"\u003cpath d=\"M6.5 6.5L17.5 17.5M17.5 6.5L6.5 17.5\"/>","command":"\u003cpath d=\"M9 9V6.5C9 5.11929 7.88071 4 6.5 4C5.11929 4 4 5.11929 4 6.5C4 7.88071 5.11929 9 6.5 9H9ZM9 9H15M9 9V15M15 9V6.5C15 5.11929 16.1193 4 17.5 4C18.8807 4 20 5.11929 20 6.5C20 7.88071 18.8807 9 17.5 9H15ZM15 9V15M15 15H9M15 15V17.5C15 18.8807 16.1193 20 17.5 20C18.8807 20 20 18.8807 20 17.5C20 16.1193 18.8807 15 17.5 15H15ZM9 15V17.5C9 18.8807 7.88071 20 6.5 20C5.11929 20 4 18.8807 4 17.5C4 16.1193 5.11929 15 6.5 15H9Z\"/>","compose":"\u003cpath d=\"M11 4H7.2C6.0799 4 5.51984 4 5.09202 4.21799C4.71569 4.40973 4.40973 4.71569 4.21799 5.09202C4 5.51984 4 6.0799 4 7.2V16.8C4 17.9201 4 18.4802 4.21799 18.908C4.40973 19.2843 4.71569 19.5903 5.09202 19.782C5.51984 20 6.0799 20 7.2 20H16.8C17.9201 20 18.4802 20 18.908 19.782C19.2843 19.5903 19.5903 19.2843 19.782 18.908C20 18.4802 20 17.9201 20 16.8V13\"/> \u003cpath d=\"M9 14.9999V12.4142C9 12.1489 9.10536 11.8946 9.29289 11.707L17.3358 3.66416C18.1168 2.88311 19.3832 2.88311 20.1642 3.66416L20.3358 3.83573C21.1168 4.61678 21.1168 5.88311 20.3358 6.66416L12.2929 14.707C12.1054 14.8946 11.851 14.9999 11.5858 14.9999H9Z\"/>","copy":"\u003cpath d=\"M15 9V4.25C15 3.55964 14.4404 3 13.75 3H4.25C3.55964 3 3 3.55964 3 4.25V13.75C3 14.4404 3.55964 15 4.25 15H9M10.25 9H19.75C20.4404 9 21 9.55964 21 10.25V19.75C21 20.4404 20.4404 21 19.75 21H10.25C9.55964 21 9 20.4404 9 19.75V10.25C9 9.55964 9.55964 9 10.25 9Z\"/>","cpu":"\u003cpath d=\"M8 5.5V4M12 5.5V4M16 5.5V4M8 20V18.5M12 20V18.5M16 20V18.5M8.75 15H15.25C15.6642 15 16 14.6642 16 14.25V9.75C16 9.33579 15.6642 9 15.25 9H8.75C8.33579 9 8 9.33579 8 9.75V14.25C8 14.6642 8.33579 15 8.75 15ZM6 20H18C19.1046 20 20 19.1046 20 18V6C20 4.89543 19.1046 4 18 4H6C4.89543 4 4 4.89543 4 6V18C4 19.1046 4.89543 20 6 20Z\"/>","cursor":"\u003cpath d=\"M20.8423 6.47053L12.4355 1.61692C12.1655 1.46103 11.8324 1.46103 11.5625 1.61692L3.1561 6.47053C2.92917 6.60156 2.78906 6.84386 2.78906 7.10633V16.8937C2.78906 17.1557 2.92917 17.3985 3.1561 17.5295L11.5629 22.3831C11.8328 22.539 12.166 22.539 12.4359 22.3831L20.8427 17.5295C21.0696 17.3985 21.2097 17.1561 21.2097 16.8937V7.10633C21.2097 6.84427 21.0696 6.60156 20.8427 6.47053H20.8423ZM20.3142 7.49863L12.1987 21.5551C12.1438 21.6498 11.999 21.6111 11.999 21.5014V12.2974C11.999 12.1135 11.9007 11.9433 11.7413 11.851L3.7706 7.2492C3.67588 7.19436 3.71456 7.04948 3.82427 7.04948H20.0553C20.2858 7.04948 20.4299 7.29932 20.3146 7.49904H20.3142V7.49863Z\" fill=\"currentColor\" stroke=\"none\"/>","cut":"\u003cpath d=\"M9 7C9 8.65685 7.65685 10 6 10C4.34315 10 3 8.65685 3 7C3 5.34315 4.34315 4 6 4C7.65685 4 9 5.34315 9 7Z\"/> \u003cpath d=\"M9 17C9 18.6569 7.65685 20 6 20C4.34315 20 3 18.6569 3 17C3 15.3431 4.34315 14 6 14C7.65685 14 9 15.3431 9 17Z\"/> \u003cpath d=\"M21.5 7.99993L12 11.931V9.77959C12 8.99949 12.4536 8.29058 13.1619 7.96367L17.3525 6.02957C18.0534 5.70606 18.8779 5.81484 19.4709 6.30904L21.5 7.99993Z\"/> \u003cpath d=\"M12 14.2202V12.0688L21.5 15.9999L19.4709 17.6908C18.8779 18.185 18.0534 18.2937 17.3525 17.9702L13.1619 16.0361C12.4536 15.7092 12 15.0003 12 14.2202Z\"/> \u003cpath d=\"M7 14.0001L11.8333 12.0001L12 11.9312V12.0691\"/> \u003cpath d=\"M12 12.069L11.8333 12L7 10\"/>","devices":"\u003cpath d=\"M13 11C13 9.89543 13.8954 9 15 9H20C21.1046 9 22 9.89543 22 11V19C22 20.1046 21.1046 21 20 21H15C13.8954 21 13 20.1046 13 19V11Z\"/> \u003cpath d=\"M20 9V6C20 4.89543 19.1046 4 18 4H6C4.89543 4 4 4.89543 4 6V16H2V18C2 19.1046 2.89543 20 4 20H13\"/> \u003cpath d=\"M4 16H13\"/> \u003cpath d=\"M17 18H18\"/>","disk":"\u003cpath d=\"M4 6C4 4.89543 4.89543 4 6 4H16.1716C16.702 4 17.2107 4.21071 17.5858 4.58579L19.4142 6.41421C19.7893 6.78929 20 7.29799 20 7.82843V18C20 19.1046 19.1046 20 18 20H6C4.89543 20 4 19.1046 4 18V6Z\"/> \u003cpath d=\"M8 19V14C8 13.4477 8.44772 13 9 13H15C15.5523 13 16 13.4477 16 14V19C16 19.5523 15.5523 20 15 20H9C8.44772 20 8 19.5523 8 19Z\"/> \u003cpath d=\"M8 4V7C8 7.55228 8.44772 8 9 8H15C15.5523 8 16 7.55228 16 7V4\"/>","download-ring":"\u003cpath d=\"M18 14L12 20L6 14\"/> \u003cpath d=\"M12 19V4\"/>","download":"\u003cpath d=\"M20 15V18C20 19.1046 19.1046 20 18 20H6C4.89543 20 4 19.1046 4 18V15M12 14.5V4M12 14.5L8.5 11M12 14.5L15.5 11\"/>","edit":"\u003cpath d=\"M18.4142 3.91415L20.0858 5.58573C20.8668 6.36678 20.8668 7.63311 20.0858 8.41416L18 10.4999L7.79289 20.7071C7.60536 20.8946 7.351 20.9999 7.08579 20.9999H3V16.9142C3 16.6489 3.10536 16.3946 3.29289 16.2071L13.5 5.99994L15.5858 3.91416C16.3668 3.13311 17.6332 3.13311 18.4142 3.91415Z\"/> \u003cpath d=\"M13.5 6L18 10.5\"/>","expand":"\u003cpath d=\"M14 4H20V10\"/> \u003cpath d=\"M4 14V20H10\"/> \u003cpath d=\"M19.25 4.75L14 10\"/> \u003cpath d=\"M10 14L4.75 19.25\"/>","external":"\u003cpath d=\"M9 6H7.2C6.0799 6 5.51984 6 5.09202 6.21799C4.71569 6.40973 4.40973 6.71569 4.21799 7.09202C4 7.51984 4 8.0799 4 9.2V16.8C4 17.9201 4 18.4802 4.21799 18.908C4.40973 19.2843 4.71569 19.5903 5.09202 19.782C5.51984 20 6.0799 20 7.2 20H14.8C15.9201 20 16.4802 20 16.908 19.782C17.2843 19.5903 17.5903 19.2843 17.782 18.908C18 18.4802 18 17.9201 18 16.8V15\"/> \u003cpath d=\"M14 4H20M20 4V10M20 4L11 13\"/>","eye-off":"\u003cpath d=\"M10.7424 5.08581C14.6841 4.54668 18.7922 6.54985 21.4978 11.0954C21.8296 11.6529 21.8298 12.3468 21.498 12.9043C21.124 13.5326 20.7233 14.1123 20.3 14.6434\"/> \u003cpath d=\"M3.70711 2.29289C3.31658 1.90237 2.68342 1.90237 2.29289 2.29289C1.90237 2.68342 1.90237 3.31658 2.29289 3.70711L3.70711 2.29289ZM20.2929 21.7071C20.6834 22.0976 21.3166 22.0976 21.7071 21.7071C22.0976 21.3166 22.0976 20.6834 21.7071 20.2929L20.2929 21.7071ZM2.29289 3.70711L20.2929 21.7071L21.7071 20.2929L3.70711 2.29289L2.29289 3.70711Z\" fill=\"currentColor\" stroke=\"none\"/> \u003cpath d=\"M10.3327 10.8948C10.6385 10.4349 10.5136 9.81418 10.0537 9.50839C9.59377 9.20261 8.97305 9.32755 8.66727 9.78745L10.3327 10.8948ZM14.2126 15.3328C14.6725 15.027 14.7974 14.4063 14.4916 13.9463C14.1858 13.4864 13.5651 13.3615 13.1052 13.6673L14.2126 15.3328ZM12 14C10.8954 14 10 13.1046 10 12H8C8 14.2092 9.79086 16 12 16V14ZM10 12C10 11.5897 10.1225 11.211 10.3327 10.8948L8.66727 9.78745C8.24565 10.4216 8 11.1836 8 12H10ZM13.1052 13.6673C12.789 13.8775 12.4103 14 12 14V16C12.8164 16 13.5785 15.7544 14.2126 15.3328L13.1052 13.6673Z\" fill=\"currentColor\" stroke=\"none\"/> \u003cpath d=\"M6.12815 7C4.77316 7.99438 3.53535 9.35957 2.50209 11.0955C2.17024 11.6531 2.17115 12.3487 2.50305 12.9062C6.05251 18.8681 12.0149 20.4553 16.8492 17.6681\"/>","eye":"\u003cpath d=\"M15 12C15 13.6569 13.6569 15 12 15C10.3431 15 9 13.6569 9 12C9 10.3431 10.3431 9 12 9C13.6569 9 15 10.3431 15 12Z\"/> \u003cpath d=\"M21.4974 11.0946C16.66 2.96839 7.33998 2.96848 2.50257 11.0947C2.17069 11.6523 2.17069 12.3479 2.50257 12.9054C7.33998 21.0316 16.66 21.0315 21.4974 12.9053C21.8293 12.3477 21.8293 11.6521 21.4974 11.0946Z\"/>","file-audio":"\u003cpath d=\"M9.99609 18.5C9.99609 19.8807 8.65295 21 6.99609 21C5.33924 21 3.99609 19.8807 3.99609 18.5C3.99609 17.1193 5.33924 16 6.99609 16C8.65295 16 9.99609 17.1193 9.99609 18.5ZM9.99609 18.5V7.48808C9.99609 6.60486 10.5754 5.82622 11.4214 5.57243L17.4214 3.77243C18.7046 3.38746 19.9961 4.34835 19.9961 5.68808V15.5M19.9961 15.5C19.9961 16.8807 18.6529 18 16.9961 18C15.3392 18 13.9961 16.8807 13.9961 15.5C13.9961 14.1193 15.3392 13 16.9961 13C18.6529 13 19.9961 14.1193 19.9961 15.5Z\"/>","file-code":"\u003cpath d=\"M10 9.5L8.20711 11.2929C7.81658 11.6834 7.81658 12.3166 8.20711 12.7071L10 14.5M14 9.5L15.7929 11.2929C16.1834 11.6834 16.1834 12.3166 15.7929 12.7071L14 14.5M6 20H18C19.1046 20 20 19.1046 20 18V6C20 4.89543 19.1046 4 18 4H6C4.89543 4 4 4.89543 4 6V18C4 19.1046 4.89543 20 6 20Z\"/>","file-pdf":"\u003cpath d=\"M5 11V6C5 4.89543 5.89543 4 7 4H14.1716C14.702 4 15.2107 4.21071 15.5858 4.58579L18.4142 7.41421C18.7893 7.78929 19 8.29799 19 8.82843V11M14 5V7C14 8.10457 14.8954 9 16 9H18\"/> \u003cpath d=\"M4 20V15H5.75C6.57843 15 7.25 15.6716 7.25 16.5C7.25 17.3284 6.57843 18 5.75 18H4.5\"/> \u003cpath d=\"M10 15V20H11.25C12.3333 20 14 19.5 14 17.5C14 15.5 12.3333 15 11.25 15H10Z\"/> \u003cpath d=\"M20 15H17V20\"/> \u003cpath d=\"M17 18H19\"/>","file-text":"\u003cpath d=\"M12.1716 3H7C5.89543 3 5 3.89543 5 5V19C5 20.1046 5.89543 21 7 21H17C18.1046 21 19 20.1046 19 19V9.82843C19 9.29799 18.7893 8.78929 18.4142 8.41421L13.5858 3.58579C13.2107 3.21071 12.702 3 12.1716 3Z\"/> \u003cpath d=\"M13 3.5V7C13 8.10457 13.8954 9 15 9H18.5\"/> \u003cpath d=\"M9 13H12\"/> \u003cpath d=\"M9 17H15.5\"/>","file-video":"\u003cpath d=\"M3 7C3 5.89543 3.89543 5 5 5H13C14.1046 5 15 5.89543 15 7V17C15 18.1046 14.1046 19 13 19H5C3.89543 19 3 18.1046 3 17V7Z\"/> \u003cpath d=\"M15.5528 9.72361L19.5528 7.72361C20.2177 7.39116 21 7.87465 21 8.61803V15.382C21 16.1253 20.2177 16.6088 19.5528 16.2764L15.5528 14.2764C15.214 14.107 15 13.7607 15 13.382V10.618C15 10.2393 15.214 9.893 15.5528 9.72361Z\"/>","file-zip":"\u003cpath d=\"M14.0858 3.58579L14.7929 2.87868L14.7929 2.87868L14.0858 3.58579ZM18.4142 7.91421L19.1213 7.20711L19.1213 7.20711L18.4142 7.91421ZM14 3.5C14 2.94772 13.5523 2.5 13 2.5C12.4477 2.5 12 2.94772 12 3.5H14ZM18.5 10C19.0523 10 19.5 9.55228 19.5 9C19.5 8.44772 19.0523 8 18.5 8V10ZM6 19V5H4V19H6ZM10 18V16H8V18H10ZM12 16V14H10V16H12ZM10 14V12H8V14H10ZM12 20V18H10V20H12ZM17 20H7V22H17V20ZM13.3787 4.29289L17.7071 8.62132L19.1213 7.20711L14.7929 2.87868L13.3787 4.29289ZM12 3.5V7H14V3.5H12ZM15 10H18.5V8H15V10ZM18 9.32843V19H20V9.32843H18ZM7 4H12.6716V2H7V4ZM4 19C4 20.6569 5.34315 22 7 22V20C6.44771 20 6 19.5523 6 19H4ZM17 22C18.6569 22 20 20.6569 20 19H18C18 19.5523 17.5523 20 17 20V22ZM14.7929 2.87868C14.2303 2.31607 13.4672 2 12.6716 2V4C12.9368 4 13.1911 4.10536 13.3787 4.29289L14.7929 2.87868ZM17.7071 8.62132C17.8946 8.80886 18 9.06321 18 9.32843H20C20 8.53278 19.6839 7.76972 19.1213 7.20711L17.7071 8.62132ZM12 7C12 8.65685 13.3431 10 15 10V8C14.4477 8 14 7.55228 14 7H12ZM6 5C6 4.44772 6.44772 4 7 4V2C5.34315 2 4 3.34315 4 5H6Z\" fill=\"currentColor\" stroke=\"none\"/>","file":"\u003cpath d=\"M12.1716 3H7C5.89543 3 5 3.89543 5 5V19C5 20.1046 5.89543 21 7 21H17C18.1046 21 19 20.1046 19 19V9.82843C19 9.29799 18.7893 8.78929 18.4142 8.41421L13.5858 3.58579C13.2107 3.21071 12.702 3 12.1716 3Z\"/> \u003cpath d=\"M13 3.5V7C13 8.10457 13.8954 9 15 9H18.5\"/>","filter":"\u003cpath d=\"M18 4H6C4.89543 4 4 4.89543 4 6V7.17157C4 7.70201 4.21071 8.21071 4.58579 8.58579L9.41421 13.4142C9.78929 13.7893 10 14.298 10 14.8284V20.057C10 20.7552 10.6974 21.2385 11.3511 20.9933L13.3511 20.2433C13.7414 20.097 14 19.7238 14 19.307V14.8284C14 14.298 14.2107 13.7893 14.5858 13.4142L19.4142 8.58579C19.7893 8.21071 20 7.70201 20 7.17157V6C20 4.89543 19.1046 4 18 4Z\"/>","folder-plus":"\u003cpath d=\"M21 10V9C21 7.89543 20.1046 7 19 7H13.0704C12.4017 7 11.7772 6.6658 11.4063 6.1094L10.5937 4.8906C10.2228 4.3342 9.59834 4 8.92963 4H5C3.89543 4 3 4.89543 3 6V17C3 18.1046 3.89543 19 5 19H11\"/> \u003cpath d=\"M18 14V17V20\"/> \u003cpath d=\"M15 17H18H21\"/>","folder":"\u003cpath d=\"M3 6V17C3 18.1046 3.89543 19 5 19H19C20.1046 19 21 18.1046 21 17V9C21 7.89543 20.1046 7 19 7H12.5352C12.2008 7 11.8886 6.8329 11.7031 6.5547L10.5937 4.8906C10.2228 4.3342 9.59834 4 8.92963 4H5C3.89543 4 3 4.89543 3 6Z\"/>","forward-15":"\u003cpath d=\"M8.53027 14.8745C8.53027 15.4761 8.84717 15.8198 9.41113 15.8198C9.96973 15.8198 10.2866 15.4814 10.2866 14.8745V9.44971C10.2866 8.79443 9.86768 8.37012 9.23926 8.37012C8.87939 8.37012 8.49805 8.49365 8.0791 8.76221L7.20361 9.34766C6.88672 9.54639 6.72559 9.78271 6.72559 10.0459C6.72559 10.4004 6.9834 10.6582 7.33789 10.6582C7.51514 10.6582 7.66553 10.6045 7.94482 10.4272L8.50879 10.0459H8.53027V14.8745Z\" fill=\"currentColor\" stroke=\"none\"/> \u003cpath d=\"M11.6509 14.2461C11.6509 15.1108 12.7734 15.9111 14.2505 15.9111C16.0229 15.9111 17.1724 14.8584 17.1724 13.2524C17.1724 11.813 16.2163 10.8516 14.7983 10.8516C14.1646 10.8516 13.5845 11.0718 13.3267 11.4102H13.2354L13.3535 9.82031H16.0498C16.5708 9.82031 16.8555 9.57324 16.8555 9.12744C16.8555 8.67627 16.5654 8.41309 16.0498 8.41309H12.999C12.3276 8.41309 11.9731 8.70312 11.9355 9.27783L11.7583 11.8882C11.7207 12.4307 12.1128 12.8013 12.6392 12.8013C12.854 12.8013 13.042 12.7368 13.3105 12.5273C13.6328 12.2964 13.9873 12.1675 14.3203 12.1675C14.9971 12.1675 15.4805 12.6294 15.4805 13.3008C15.4805 14.0098 14.9756 14.4878 14.2666 14.4878C13.7778 14.4878 13.3911 14.2729 13.0205 13.8164C12.8164 13.5747 12.6177 13.478 12.3599 13.478C11.9248 13.478 11.6509 13.8271 11.6509 14.2461Z\" fill=\"currentColor\" stroke=\"none\"/> \u003cpath d=\"M11.4607 0.0809335C11.1796 0.222001 11 0.524565 11 0.85715V2.04938C5.94668 2.5511 2 6.81465 2 12C2 17.5228 6.47715 22 12 22C17.5228 22 22 17.5228 22 12C22 9.6195 21.167 7.43086 19.7774 5.71362C19.43 5.28429 18.8003 5.21789 18.371 5.5653C17.9416 5.91271 17.8752 6.54238 18.2226 6.97171C19.3346 8.34592 20 10.0939 20 12C20 16.4183 16.4183 20 12 20C7.58172 20 4 16.4183 4 12C4 7.92038 7.05369 4.55399 11 4.06189V5.14285C11 5.47544 11.1796 5.778 11.4607 5.91907C11.7418 6.06013 12.0737 6.01424 12.3121 5.80132L14.7121 3.65847C14.8945 3.49562 15 3.25438 15 3C15 2.74562 14.8945 2.50438 14.7121 2.34153L12.3121 0.198677C12.0737 -0.0142387 11.7418 -0.0601344 11.4607 0.0809335Z\" fill=\"currentColor\" stroke=\"none\"/>","im":"\u003cpath d=\"M3.00195 6.00002C3.00195 4.89545 3.89738 4.00002 5.00195 4.00002L19.002 4C20.1065 4 21.002 4.89543 21.002 6V16.0358C21.002 17.1403 20.1065 18.0357 19.002 18.0358L15.3757 18.0358C15.1427 18.0358 14.9171 18.1171 14.7377 18.2657L11.9977 20.5358L9.29398 18.2694C9.11393 18.1185 8.8865 18.0358 8.65157 18.0358H5.00195C3.89738 18.0358 3.00195 17.1403 3.00195 16.0358L3.00195 6.00002Z\"/>","image-upload":"\u003cpath d=\"M14.5 11.5C15.6046 11.5 16.5 10.6046 16.5 9.5C16.5 8.39543 15.6046 7.5 14.5 7.5C13.3954 7.5 12.5 8.39543 12.5 9.5C12.5 10.6046 13.3954 11.5 14.5 11.5Z\"/> \u003cpath d=\"M11 20H6C4.89543 20 4 19.1046 4 18V6C4 4.89543 4.89543 4 6 4H18C19.1046 4 20 4.89543 20 6V10\"/> \u003cpath d=\"M11 15L9.41421 13.4142C8.63316 12.6332 7.36684 12.6332 6.58579 13.4142L4 16\"/> \u003cpath d=\"M15 18H21\"/> \u003cpath d=\"M18 15V21\"/>","info":"\u003cpath d=\"M11 11H12V16M21 12C21 16.9706 16.9706 21 12 21C7.02944 21 3 16.9706 3 12C3 7.02944 7.02944 3 12 3C16.9706 3 21 7.02944 21 12Z\"/> \u003cpath d=\"M12 7.25C11.5858 7.25 11.25 7.58579 11.25 8C11.25 8.41421 11.5858 8.75 12 8.75C12.4142 8.75 12.75 8.41421 12.75 8C12.75 7.58579 12.4142 7.25 12 7.25Z\" fill=\"currentColor\"/>","key-back":"\u003cpath d=\"M11.2483 10L15.25 14.0017M15.2517 10L11.25 14.0017M3.47085 10.7644L7.39942 5.76436C7.77859 5.28178 8.35834 5 8.97206 5H19C20.1046 5 21 5.89543 21 7V17C21 18.1046 20.1046 19 19 19H8.97206C8.35834 19 7.77859 18.7182 7.39942 18.2356L3.47085 13.2356C2.90103 12.5104 2.90103 11.4896 3.47085 10.7644Z\"/>","key-board":"\u003cpath d=\"M19.5 5.5H4.5C3.39543 5.5 2.5 6.39543 2.5 7.5V16.5C2.5 17.6046 3.39543 18.5 4.5 18.5H19.5C20.6046 18.5 21.5 17.6046 21.5 16.5V7.5C21.5 6.39543 20.6046 5.5 19.5 5.5Z\"/> \u003cpath d=\"M10 14H14\"/> \u003ccircle cx=\"6.75039\" cy=\"13.9999\" r=\"1.1\" fill=\"currentColor\" stroke=\"none\"/> \u003ccircle cx=\"6.75039\" cy=\"9.9999\" r=\"1.1\" fill=\"currentColor\" stroke=\"none\"/> \u003ccircle cx=\"17.2504\" cy=\"9.9999\" r=\"1.1\" fill=\"currentColor\" stroke=\"none\"/> \u003ccircle cx=\"13.7406\" cy=\"9.9999\" r=\"1.1\" fill=\"currentColor\" stroke=\"none\"/> \u003ccircle cx=\"10.2602\" cy=\"9.9999\" r=\"1.1\" fill=\"currentColor\" stroke=\"none\"/> \u003ccircle cx=\"17.2504\" cy=\"13.9999\" r=\"1.1\" fill=\"currentColor\" stroke=\"none\"/>","key-shift-lock":"\u003cpath fill=\"currentColor\" d=\"M12 2.5L20 10.5H15.5V16H8.5V10.5H4Z\"/> \u003cpath d=\"M8.5 20.5H15.5\"/>","key-shift-once":"\u003cpath d=\"M13.3485 2.37716C12.5847 1.67978 11.4152 1.67978 10.6514 2.37715L1.72971 10.523C0.381268 11.7542 1.2523 14 3.07824 14H5.99992V18C5.99992 19.6569 7.34307 21 8.99992 21H14.9999C16.6568 21 17.9999 19.6569 17.9999 18V14H20.9216C22.7475 14 23.6186 11.7542 22.2701 10.523L13.3485 2.37716Z\" fill=\"currentColor\" stroke=\"none\"/>","key-shift":"\u003cpath d=\"M2.40406 11.2615L11.3257 3.11564C11.7076 2.76695 12.2924 2.76695 12.6743 3.11564L21.5959 11.2615C22.2702 11.8771 21.8347 13 20.9217 13H17V18C17 19.1046 16.1046 20 15 20H9C7.89543 20 7 19.1046 7 18V13H3.07832C2.16535 13 1.72984 11.8771 2.40406 11.2615Z\"/>","key-swap":"\u003cpath d=\"M4 13V7C4 5.89543 4.89543 5 6 5H15\"/> \u003cpath d=\"M13 2L16 5L13 8\"/> \u003cpath d=\"M20 11V17C20 18.1046 19.1046 19 18 19H9\"/> \u003cpath d=\"M11 22L8 19L11 16\"/>","key":"\u003cpath d=\"M20.8002 9.8753L20.0194 10.5L20.0194 10.5L20.8002 9.8753ZM22.0002 11.3753L21.2194 12V12L22.0002 11.3753ZM22.0002 12.6247L21.2194 12V12L22.0002 12.6247ZM20.8002 14.1247L20.0194 13.5L20.0194 13.5L20.8002 14.1247ZM18 14.5L17.5528 15.3944C17.6916 15.4639 17.8448 15.5 18 15.5V14.5ZM16 13.5L16.4472 12.6056C16.1657 12.4648 15.8343 12.4648 15.5528 12.6056L16 13.5ZM14 14.5V15.5C14.1552 15.5 14.3084 15.4639 14.4472 15.3944L14 14.5ZM11.0141 9.01843L11.8165 8.42152L11.8165 8.42152L11.0141 9.01843ZM11.0141 14.9816L10.2118 14.3847V14.3847L11.0141 14.9816ZM6.5 12C6.5 11.7239 6.72386 11.5 7 11.5V13.5C7.82843 13.5 8.5 12.8284 8.5 12H6.5ZM7 11.5C7.27614 11.5 7.5 11.7239 7.5 12H5.5C5.5 12.8284 6.17157 13.5 7 13.5V11.5ZM7.5 12C7.5 12.2761 7.27614 12.5 7 12.5V10.5C6.17157 10.5 5.5 11.1716 5.5 12H7.5ZM7 12.5C6.72386 12.5 6.5 12.2761 6.5 12H8.5C8.5 11.1716 7.82843 10.5 7 10.5V12.5ZM6.5 13H7.5V11H6.5V13ZM7 16C4.79086 16 3 14.2091 3 12H1C1 15.3137 3.68629 18 7 18V16ZM3 12C3 9.79086 4.79086 8 7 8V6C3.68629 6 1 8.68629 1 12H3ZM20.0194 10.5L21.2194 12L22.7811 10.7506L21.5811 9.25061L20.0194 10.5ZM21.2194 12L20.0194 13.5L21.5811 14.7494L22.7811 13.2494L21.2194 12ZM20.0194 13.5H18V15.5H20.0194V13.5ZM18.4472 13.6056L16.4472 12.6056L15.5528 14.3944L17.5528 15.3944L18.4472 13.6056ZM15.5528 12.6056L13.5528 13.6056L14.4472 15.3944L16.4472 14.3944L15.5528 12.6056ZM11.9079 10.5H20.0194V8.5H11.9079V10.5ZM7 8C8.31459 8 9.48107 8.63311 10.2118 9.61533L11.8165 8.42152C10.7246 6.9539 8.97356 6 7 6V8ZM14 13.5H11.9079V15.5H14V13.5ZM10.2118 14.3847C9.48107 15.3669 8.31459 16 7 16V18C8.97356 18 10.7246 17.0461 11.8165 15.5785L10.2118 14.3847ZM11.9079 13.5C11.1751 13.5 10.5749 13.8967 10.2118 14.3847L11.8165 15.5785C11.8445 15.5408 11.8734 15.5183 11.8929 15.5074C11.9106 15.4976 11.9148 15.5 11.9079 15.5V13.5ZM20.0194 13.5L20.0194 13.5V15.5C20.6269 15.5 21.2016 15.2238 21.5811 14.7494L20.0194 13.5ZM11.9079 8.5C11.9148 8.5 11.9106 8.50239 11.8929 8.49258C11.8734 8.48172 11.8445 8.45923 11.8165 8.42152L10.2118 9.61533C10.5749 10.1033 11.1751 10.5 11.9079 10.5V8.5ZM21.2194 12V12L22.7811 13.2494C23.3655 12.519 23.3655 11.481 22.7811 10.7506L21.2194 12ZM21.5811 9.25061C21.2016 8.77618 20.6269 8.5 20.0194 8.5V10.5L20.0194 10.5L21.5811 9.25061Z\" fill=\"currentColor\" stroke=\"none\"/>","keyboard":"\u003cpath d=\"M19.5 5.5H4.5C3.39543 5.5 2.5 6.39543 2.5 7.5V16.5C2.5 17.6046 3.39543 18.5 4.5 18.5H19.5C20.6046 18.5 21.5 17.6046 21.5 16.5V7.5C21.5 6.39543 20.6046 5.5 19.5 5.5Z\"/> \u003cpath d=\"M10 14H14\"/> \u003ccircle cx=\"6.75039\" cy=\"13.9999\" r=\"1.1\" fill=\"currentColor\" stroke=\"none\"/> \u003ccircle cx=\"6.75039\" cy=\"9.9999\" r=\"1.1\" fill=\"currentColor\" stroke=\"none\"/> \u003ccircle cx=\"17.2504\" cy=\"9.9999\" r=\"1.1\" fill=\"currentColor\" stroke=\"none\"/> \u003ccircle cx=\"13.7406\" cy=\"9.9999\" r=\"1.1\" fill=\"currentColor\" stroke=\"none\"/> \u003ccircle cx=\"10.2602\" cy=\"9.9999\" r=\"1.1\" fill=\"currentColor\" stroke=\"none\"/> \u003ccircle cx=\"17.2504\" cy=\"13.9999\" r=\"1.1\" fill=\"currentColor\" stroke=\"none\"/>","keycap":"\u003cpath d=\"M5.09202 19.782L5.54601 18.891H5.54601L5.09202 19.782ZM4.21799 18.908L5.10899 18.454L5.10899 18.454L4.21799 18.908ZM19.782 18.908L18.891 18.454V18.454L19.782 18.908ZM18.908 19.782L18.454 18.891H18.454L18.908 19.782ZM19.782 5.09202L18.891 5.54601V5.54601L19.782 5.09202ZM18.908 4.21799L18.454 5.10899L18.454 5.10899L18.908 4.21799ZM4.21799 5.09202L3.32698 4.63803L3.32698 4.63803L4.21799 5.09202ZM5.09202 4.21799L4.63803 3.32698L4.63803 3.32698L5.09202 4.21799ZM19 7.2V16.8H21V7.2H19ZM16.8 19H7.2V21H16.8V19ZM5 16.8V7.2H3V16.8H5ZM7.2 5H16.8V3H7.2V5ZM7.2 19C6.62345 19 6.25117 18.9992 5.96784 18.9761C5.69617 18.9539 5.59545 18.9162 5.54601 18.891L4.63803 20.673C5.01641 20.8658 5.40963 20.9371 5.80497 20.9694C6.18864 21.0008 6.65645 21 7.2 21V19ZM3 16.8C3 17.3435 2.99922 17.8114 3.03057 18.195C3.06287 18.5904 3.13419 18.9836 3.32698 19.362L5.10899 18.454C5.0838 18.4045 5.04612 18.3038 5.02393 18.0322C5.00078 17.7488 5 17.3765 5 16.8H3ZM5.54601 18.891C5.35785 18.7951 5.20487 18.6421 5.10899 18.454L3.32698 19.362C3.6146 19.9265 4.07354 20.3854 4.63803 20.673L5.54601 18.891ZM19 16.8C19 17.3765 18.9992 17.7488 18.9761 18.0322C18.9539 18.3038 18.9162 18.4045 18.891 18.454L20.673 19.362C20.8658 18.9836 20.9371 18.5904 20.9694 18.195C21.0008 17.8114 21 17.3435 21 16.8H19ZM16.8 21C17.3436 21 17.8114 21.0008 18.195 20.9694C18.5904 20.9371 18.9836 20.8658 19.362 20.673L18.454 18.891C18.4045 18.9162 18.3038 18.9539 18.0322 18.9761C17.7488 18.9992 17.3766 19 16.8 19V21ZM18.891 18.454C18.7951 18.6421 18.6422 18.7951 18.454 18.891L19.362 20.673C19.9265 20.3854 20.3854 19.9265 20.673 19.362L18.891 18.454ZM21 7.2C21 6.65645 21.0008 6.18864 20.9694 5.80497C20.9371 5.40963 20.8658 5.01641 20.673 4.63803L18.891 5.54601C18.9162 5.59545 18.9539 5.69617 18.9761 5.96784C18.9992 6.25117 19 6.62345 19 7.2H21ZM16.8 5C17.3766 5 17.7488 5.00078 18.0322 5.02393C18.3038 5.04612 18.4045 5.0838 18.454 5.10899L19.362 3.32698C18.9836 3.13419 18.5904 3.06287 18.195 3.03057C17.8114 2.99922 17.3436 3 16.8 3V5ZM20.673 4.63803C20.3854 4.07354 19.9265 3.6146 19.362 3.32698L18.454 5.10899C18.6422 5.20487 18.7951 5.35785 18.891 5.54601L20.673 4.63803ZM5 7.2C5 6.62345 5.00078 6.25117 5.02393 5.96784C5.04612 5.69617 5.0838 5.59545 5.10899 5.54601L3.32698 4.63803C3.13419 5.01641 3.06287 5.40963 3.03057 5.80497C2.99922 6.18864 3 6.65645 3 7.2H5ZM7.2 3C6.65645 3 6.18864 2.99922 5.80497 3.03057C5.40963 3.06287 5.01641 3.13419 4.63803 3.32698L5.54601 5.10899C5.59545 5.0838 5.69617 5.04612 5.96784 5.02393C6.25117 5.00078 6.62345 5 7.2 5V3ZM5.10899 5.54601C5.20487 5.35785 5.35785 5.20487 5.54601 5.10899L4.63803 3.32698C4.07354 3.6146 3.6146 4.07354 3.32698 4.63803L5.10899 5.54601ZM11 10V8.5H9V10H11ZM8.5 11H10V9H8.5V11ZM15 10V8.5H13V10H15ZM15.5 9H14V11H15.5V9ZM10 11H14V9H10V11ZM14 13H10V15H14V13ZM11 14V10H9V14H11ZM13 10V14H15V10H13ZM15 15.5V14H13V15.5H15ZM11 15.5V14H9V15.5H11ZM10 13H8.5V15H10V13ZM14 15H15.5V13H14V15ZM8 15.5C8 15.2239 8.22386 15 8.5 15V13C7.11929 13 6 14.1193 6 15.5H8ZM18 15.5C18 14.1193 16.8807 13 15.5 13V15C15.7761 15 16 15.2239 16 15.5H18ZM13 15.5C13 16.8807 14.1193 18 15.5 18V16C15.2239 16 15 15.7761 15 15.5H13ZM16 8.5C16 8.77614 15.7761 9 15.5 9V11C16.8807 11 18 9.88071 18 8.5H16ZM15 8.5C15 8.22386 15.2239 8 15.5 8V6C14.1193 6 13 7.11929 13 8.5H15ZM8.5 18C9.88071 18 11 16.8807 11 15.5H9C9 15.7761 8.77614 16 8.5 16V18ZM6 8.5C6 9.88071 7.11929 11 8.5 11V9C8.22386 9 8 8.77614 8 8.5H6ZM8.5 16C8.22386 16 8 15.7761 8 15.5H6C6 16.8807 7.11929 18 8.5 18V16ZM8.5 6C7.11929 6 6 7.11929 6 8.5H8C8 8.22386 8.22386 8 8.5 8V6ZM15.5 8C15.7761 8 16 8.22386 16 8.5H18C18 7.11929 16.8807 6 15.5 6V8ZM16 15.5C16 15.7761 15.7761 16 15.5 16V18C16.8807 18 18 16.8807 18 15.5H16ZM11 8.5C11 7.11929 9.88071 6 8.5 6V8C8.77614 8 9 8.22386 9 8.5H11Z\" fill=\"currentColor\" stroke=\"none\"/>","landscape":"\u003cpath d=\"M2 8C2 6.89543 2.89543 6 4 6H20C21.1046 6 22 6.89543 22 8V16C22 17.1046 21.1046 18 20 18H4C2.89543 18 2 17.1046 2 16V8Z\"/>","ling":"\u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M12.021 1.693L11.468 2.149L10.914 2.621L10.365 3.116L9.825 3.638L9.298 4.190L8.771 4.761L8.236 5.342L7.692 5.933L7.139 6.535L6.596 7.163L6.088 7.841L5.607 8.563L5.145 9.319L4.689 10.099L4.911 10.301L5.646 9.777L6.358 9.250L7.034 8.708L7.665 8.143L8.244 7.549L8.796 6.948L9.339 6.358L9.874 5.778L10.400 5.208L10.908 4.640L11.386 4.062L11.837 3.477L12.266 2.890L12.679 2.307Z\"/> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M11.321 2.307L11.734 2.890L12.163 3.477L12.614 4.062L13.092 4.640L13.600 5.208L14.126 5.778L14.661 6.358L15.204 6.948L15.756 7.549L16.335 8.143L16.966 8.708L17.642 9.250L18.354 9.777L19.089 10.301L19.311 10.099L18.855 9.319L18.393 8.563L17.912 7.841L17.404 7.163L16.861 6.535L16.308 5.933L15.764 5.342L15.229 4.761L14.702 4.190L14.175 3.638L13.635 3.116L13.086 2.621L12.532 2.149L11.979 1.693Z\"/> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M11.267 10.800L11.545 11.228L11.779 11.661L11.989 12.091L12.199 12.521L12.425 12.959L12.646 13.432L12.841 13.953L13.009 14.523L13.150 15.143L13.264 15.812L13.356 16.529L13.425 17.295L13.467 18.112L13.480 18.978L14.920 19.022L14.957 18.105L14.959 17.227L14.921 16.390L14.842 15.592L14.720 14.836L14.558 14.122L14.359 13.447L14.121 12.813L13.844 12.221L13.507 11.683L13.088 11.227L12.605 10.861L12.079 10.588L11.533 10.400Z\"/> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M13.906 13.131L13.448 13.256L12.994 13.406L12.548 13.587L12.115 13.803L11.697 14.054L11.290 14.329L10.888 14.621L10.493 14.930L10.104 15.256L9.737 15.615L9.417 16.030L9.141 16.492L8.903 16.988L8.690 17.506L8.910 17.694L9.388 17.428L9.851 17.174L10.286 16.917L10.687 16.646L11.052 16.353L11.405 16.058L11.762 15.779L12.123 15.516L12.488 15.269L12.853 15.030L13.212 14.788L13.569 14.545L13.928 14.303L14.294 14.069Z\"/> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M14.369 18.229L13.939 18.166L13.506 18.116L13.069 18.081L12.630 18.063L12.189 18.063L11.745 18.077L11.300 18.102L10.853 18.137L10.404 18.182L9.956 18.251L9.510 18.358L9.069 18.501L8.633 18.672L8.201 18.861L8.399 19.739L8.851 19.739L9.294 19.740L9.729 19.733L10.155 19.712L10.573 19.673L10.988 19.631L11.400 19.598L11.810 19.576L12.217 19.563L12.623 19.557L13.027 19.554L13.429 19.554L13.830 19.559L14.231 19.571Z\"/> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M8.031 19.401L8.159 19.785L8.328 20.158L8.545 20.512L8.810 20.836L9.123 21.124L9.468 21.384L9.838 21.624L10.231 21.845L10.647 22.047L11.094 22.209L11.579 22.300L12.092 22.327L12.625 22.300L13.173 22.237L13.227 21.963L12.770 21.684L12.349 21.412L11.956 21.162L11.583 20.946L11.222 20.770L10.879 20.604L10.562 20.426L10.270 20.236L10.004 20.036L9.753 19.833L9.504 19.636L9.256 19.438L9.009 19.228L8.769 18.999Z\"/>","link":"\u003cpath d=\"M13 18L10.9142 20.0858C10.1332 20.8668 8.86684 20.8668 8.08579 20.0858L3.91422 15.9142C3.13317 15.1332 3.13317 13.8668 3.91422 13.0858L6 11\"/> \u003cpath d=\"M11 5.9997L13.0858 3.91391C13.8668 3.13286 15.1332 3.13286 15.9142 3.91391L20.0858 8.08548C20.8668 8.86653 20.8668 10.1329 20.0858 10.9139L18 12.9997\"/> \u003cpath d=\"M9 15L15 9\"/>","list":"\u003cpath d=\"M3 12H21M3 6H21M3 18H21\"/>","log-in":"\u003cpath d=\"M15 4L18 4C19.1046 4 20 4.89543 20 6V18C20 19.1046 19.1046 20 18 20H15M14.5 12H4M14.5 12L11 15.5M14.5 12L11 8.5\"/>","log-out":"\u003cpath d=\"M11.25 20H6C4.89543 20 4 19.1046 4 18L4 6C4 4.89543 4.89543 4 6 4L11.25 4M20 12L8.75 12M20 12L15.5 16.5M20 12L15.5 7.5\"/>","memory":"\u003cpath d=\"M15 3H7C5.89543 3 5 3.89543 5 5V19C5 20.1046 5.89543 21 7 21H17C18.1046 21 19 20.1046 19 19V11.9083C19 11.3161 18.8247 10.737 18.4962 10.2442L17.5038 8.75577C17.1753 8.26297 17 7.68395 17 7.09167V5C17 3.89543 16.1046 3 15 3Z\"/> \u003cpath d=\"M9 7V9\"/> \u003cpath d=\"M13 7V9\"/>","mic-off":"\u003cpath d=\"M16 11V7C16 4.79086 14.2091 3 12 3C10.9856 3 10.0593 3.37764 9.35418 4M8 8.5V10.5C8 12.7091 9.79086 14.5 12 14.5C12.6264 14.5 13.2191 14.356 13.7469 14.0994\"/> \u003cpath d=\"M5 14.375C6.36458 16.8349 8.98811 18.4999 12.0005 18.4999C13.7412 18.4999 15.352 17.944 16.6651 17\"/> \u003cpath d=\"M12 21V19\"/> \u003cpath d=\"M3 3L21 21\"/>","mic":"\u003cpath d=\"M16 7V10.5C16 12.7091 14.2091 14.5 12 14.5C9.79086 14.5 8 12.7091 8 10.5V7C8 4.79086 9.79086 3 12 3C14.2091 3 16 4.79086 16 7Z\"/> \u003cpath d=\"M19 14.3769C17.6351 16.8358 15.0122 18.4999 12.0005 18.4999C8.98811 18.4999 6.36458 16.8349 5 14.375\"/> \u003cpath d=\"M12 21V19\"/>","minus":"\u003cpath d=\"M4 12H20\"/>","monitor":"\u003cpath d=\"M9 16V20H15V16\"/> \u003cpath d=\"M5 5H19C20.1046 5 21 5.89543 21 7V14C21 15.1046 20.1046 16 19 16H5C3.89543 16 3 15.1046 3 14V7C3 5.89543 3.89543 5 5 5Z\"/>","moon":"\u003cpath d=\"M20.9638 12.7674C19.8361 13.5447 18.4693 13.9998 16.9961 13.9998C13.1301 13.9998 9.99609 10.8657 9.99609 6.99975C9.99609 5.52667 10.4511 4.15987 11.2283 3.03223C6.61911 3.42277 3 7.28768 3 11.9979C3 16.9674 7.0286 20.996 11.9981 20.996C16.7084 20.996 20.5734 17.3767 20.9638 12.7674Z\"/>","more":"\u003cpath d=\"M12 13C12.5523 13 13 12.5523 13 12C13 11.4477 12.5523 11 12 11C11.4477 11 11 11.4477 11 12C11 12.5523 11.4477 13 12 13Z\"/> \u003cpath d=\"M20 13C20.5523 13 21 12.5523 21 12C21 11.4477 20.5523 11 20 11C19.4477 11 19 11.4477 19 12C19 12.5523 19.4477 13 20 13Z\"/> \u003cpath d=\"M4 13C4.55228 13 5 12.5523 5 12C5 11.4477 4.55228 11 4 11C3.44772 11 3 11.4477 3 12C3 12.5523 3.44772 13 4 13Z\"/>","mouse-left":"\u003crect x=\"6\" y=\"3\" width=\"12\" height=\"18\" rx=\"6\"/>\u003cpath d=\"M6 10.5H18 M12 3V10.5\"/>\u003cpath d=\"M11.1 4.1V9.6H6.9V9A5.1 5.1 0 0 1 11.1 4.1Z\" fill=\"currentColor\" stroke=\"none\"/>","mouse-right":"\u003crect x=\"6\" y=\"3\" width=\"12\" height=\"18\" rx=\"6\"/>\u003cpath d=\"M6 10.5H18 M12 3V10.5\"/>\u003cpath d=\"M12.9 4.1V9.6H17.1V9A5.1 5.1 0 0 0 12.9 4.1Z\" fill=\"currentColor\" stroke=\"none\"/>","move":"\u003cpath d=\"M9 5.2497L10.5858 3.66391C11.3668 2.88286 12.6332 2.88286 13.4142 3.66391L15 5.2497M5.25 8.9997L3.66422 10.5855C2.88317 11.3665 2.88317 12.6329 3.66422 13.4139L5.25 14.9997M18.75 8.9997L20.3358 10.5855C21.1168 11.3665 21.1168 12.6329 20.3358 13.4139L18.75 14.9997M15 18.7497L13.4142 20.3355C12.6332 21.1165 11.3668 21.1165 10.5858 20.3355L9 18.7497\"/>","num-1":"\u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M5.9 8.4 L15.6 1.8 L13.1 20.8 L10.1 22 L11.3 6.8Z\"/>","num-2":"\u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M5.2 7.9 L8.4 2.9 L14.5 1.8 L18.4 5.2 L17.1 9.1 L6.8 17.9 L17.9 16.5 L16.4 21.2 L4.3 20.2 L4.8 18.4 L13.8 8.3 Q15.3 6.6 13.5 4.9 L10.4 4.2Z\"/>","num-3":"\u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M5.3 5.8 L12.8 1.8 L17.9 4.6 L16.4 8.7 L12.8 11 L18 13.6 L16.8 18.1 L11.2 22 L4.9 18.7 L10.7 19.5 L14.1 16.3 L12.5 13.5 L8.5 13 L9.3 11 L13.3 8.1 L14 5.8 L11.5 4.4Z\"/>","num-4":"\u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M12.7 1.8 L6.3 14.1 L20 12.6 L18.7 15.8 L3.7 16 L3.4 14.5Z\"/> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M17.2 6.1 L15.7 18.8 L12 22 L11.8 19.3Z\"/>","num-5":"\u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M7.7 3.6 L18.9 1.8 L16.9 5.8 L8.6 5.1 L7.7 10.8 L13.4 9 L18 12.9 L16.8 18.1 L11 22 L4.8 18.6 L10.6 19.5 L14 16 L13.4 12.8 L10.8 11.5 L5.9 13Z\"/>","num-6":"\u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M18.1 1.7 L10.3 9.7 L8 15.1 L11.5 19.8 L14.9 16.3 L13.5 12.4 L9.5 12.9 L12.1 10.3 L16.2 10.9 L18 15.8 L14.3 21 L9.5 21.8 L5.5 17.5 L6.3 12 L11.8 5.6Z\"/>","num-7":"\u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M4.5 2.6 L10.6 4 L19.7 1.9 L19 5 L14.9 11.4 L11.7 22 L8 20.6 L12.6 10.9 L16.9 5.2 L6.1 6.3Z\"/> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M8 13.4 L17.1 10.2 L16.4 12.4 L7.7 14.2Z\"/>","num-8":"\u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M12.9 1.7 L17.9 4.5 L16.7 8.2 L13.5 10.8 L18.3 14.4 L16.6 19.6 L10.9 22 L5.3 18.6 L6.3 14.4 L9.8 11.5 L6.2 8.5 L7.6 3.9Z M12.6 9.9 L15.2 6.6 L11.2 3.5 L8.9 6.8Z M11 12.4 L8 16.6 L12.5 20 L15.4 16.5Z\"/>","num-9":"\u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M5.9 22.1 L13.7 14.1 L16 8.7 L12.5 4 L9.1 7.5 L10.5 11.4 L14.5 10.9 L11.9 13.5 L7.8 12.9 L6 8 L9.7 2.8 L14.5 2 L18.5 6.3 L17.7 11.8 L12.2 18.2Z\"/>","num-more":"\u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M12.8 3.3 L15 5.5 L11.9 18.9 L9.7 20.7 L10.4 12.5Z\"/> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M3.7 12.1 L20.5 9.7 L18.8 13 L5.2 13.6Z\"/>","option-1":"\u003c!-- Inter SemiBold 1, centred on its ink: scripts/option-digits.py --> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M14.007 7.198V16.802H12.299V8.732H12.234L9.993 10.344V8.704L12.104 7.198Z\"/>","option-2":"\u003c!-- Inter SemiBold 2, centred on its ink: scripts/option-digits.py --> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M8.74 16.866V15.628L12.072 12.346Q12.542 11.868 12.861 11.493Q13.181 11.119 13.346 10.765Q13.512 10.412 13.512 10.004Q13.512 9.55 13.302 9.221Q13.093 8.892 12.734 8.715Q12.376 8.538 11.916 8.538Q11.435 8.538 11.079 8.733Q10.723 8.927 10.528 9.285Q10.333 9.643 10.333 10.135H8.691Q8.691 9.226 9.106 8.552Q9.522 7.877 10.254 7.505Q10.987 7.134 11.937 7.134Q12.901 7.134 13.627 7.495Q14.354 7.856 14.761 8.484Q15.169 9.112 15.169 9.917Q15.169 10.451 14.967 10.962Q14.765 11.474 14.25 12.113Q13.735 12.752 12.794 13.657L11.124 15.358V15.43H15.309V16.866Z\"/>","option-3":"\u003c!-- Inter SemiBold 3, centred on its ink: scripts/option-digits.py --> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M11.986 16.931Q10.975 16.931 10.192 16.584Q9.409 16.237 8.955 15.622Q8.501 15.007 8.48 14.197H10.214Q10.239 14.59 10.475 14.88Q10.71 15.17 11.104 15.328Q11.497 15.485 11.982 15.485Q12.5 15.485 12.898 15.305Q13.296 15.124 13.523 14.8Q13.751 14.475 13.751 14.051Q13.751 13.61 13.52 13.276Q13.289 12.943 12.857 12.753Q12.424 12.563 11.813 12.563H10.962V11.233H11.813Q12.311 11.233 12.692 11.057Q13.074 10.88 13.286 10.565Q13.499 10.25 13.499 9.828Q13.499 9.421 13.314 9.117Q13.129 8.814 12.792 8.644Q12.456 8.474 12.003 8.474Q11.56 8.474 11.184 8.633Q10.809 8.791 10.577 9.082Q10.345 9.372 10.332 9.78H8.677Q8.694 8.979 9.139 8.369Q9.584 7.758 10.336 7.414Q11.087 7.069 12.02 7.069Q12.976 7.069 13.685 7.43Q14.394 7.791 14.783 8.394Q15.172 8.997 15.172 9.726Q15.172 10.534 14.697 11.084Q14.222 11.633 13.443 11.808V11.881Q14.113 11.973 14.577 12.281Q15.041 12.589 15.28 13.064Q15.52 13.539 15.52 14.138Q15.52 14.945 15.064 15.577Q14.609 16.208 13.81 16.569Q13.012 16.931 11.986 16.931Z\"/>","option-4":"\u003c!-- Inter SemiBold 4, centred on its ink: scripts/option-digits.py --> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M8.273 15.014V13.646L12.354 7.198H13.488V9.155H12.794L10.033 13.519V13.596H15.727V15.014ZM12.844 16.802V14.601L12.871 13.98V7.198H14.495V16.802Z\"/>","option-5":"\u003c!-- Inter SemiBold 5, centred on its ink: scripts/option-digits.py --> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M11.933 16.866Q10.994 16.866 10.256 16.513Q9.519 16.161 9.086 15.543Q8.654 14.926 8.629 14.133H10.302Q10.327 14.523 10.551 14.826Q10.774 15.129 11.136 15.298Q11.499 15.467 11.933 15.467Q12.448 15.467 12.847 15.233Q13.246 14.998 13.472 14.581Q13.699 14.165 13.699 13.626Q13.699 13.077 13.464 12.651Q13.229 12.225 12.822 11.984Q12.415 11.743 11.884 11.743Q11.448 11.743 11.031 11.906Q10.614 12.068 10.372 12.334L8.812 12.081L9.31 7.134H14.869V8.574H10.74L10.465 11.13H10.516Q10.787 10.815 11.276 10.612Q11.764 10.409 12.344 10.409Q12.994 10.409 13.547 10.643Q14.1 10.877 14.509 11.305Q14.918 11.733 15.144 12.314Q15.371 12.894 15.371 13.586Q15.371 14.538 14.933 15.278Q14.495 16.019 13.721 16.442Q12.947 16.866 11.933 16.866Z\"/>","option-6":"\u003c!-- Inter SemiBold 6, centred on its ink: scripts/option-digits.py --> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M12.103 16.931Q11.418 16.931 10.763 16.695Q10.108 16.46 9.585 15.923Q9.061 15.387 8.752 14.491Q8.443 13.595 8.443 12.275Q8.443 11.042 8.704 10.078Q8.966 9.113 9.459 8.441Q9.952 7.77 10.646 7.419Q11.34 7.069 12.203 7.069Q13.101 7.069 13.8 7.423Q14.498 7.777 14.931 8.388Q15.364 9 15.466 9.78H13.775Q13.642 9.231 13.236 8.896Q12.83 8.561 12.203 8.561Q11.535 8.561 11.069 8.953Q10.602 9.345 10.36 10.076Q10.118 10.807 10.118 11.823H10.186Q10.419 11.41 10.782 11.113Q11.145 10.815 11.607 10.658Q12.069 10.501 12.582 10.501Q13.425 10.501 14.098 10.902Q14.771 11.304 15.164 12.011Q15.557 12.718 15.557 13.63Q15.557 14.574 15.125 15.321Q14.693 16.068 13.916 16.499Q13.139 16.931 12.103 16.931ZM12.094 15.532Q12.607 15.532 13.012 15.282Q13.417 15.033 13.653 14.61Q13.888 14.187 13.888 13.662Q13.888 13.145 13.659 12.727Q13.429 12.308 13.028 12.063Q12.628 11.817 12.115 11.817Q11.732 11.817 11.404 11.964Q11.075 12.11 10.829 12.368Q10.583 12.626 10.446 12.961Q10.308 13.296 10.308 13.67Q10.308 14.175 10.54 14.598Q10.772 15.021 11.178 15.276Q11.584 15.532 12.094 15.532Z\"/>","other":"\u003cpath d=\"M21 12C21 16.9706 16.9706 21 12 21C7.02944 21 3 16.9706 3 12C3 7.02944 7.02944 3 12 3C16.9706 3 21 7.02944 21 12Z\"/> \u003cpath d=\"M8 12H8.01M8.25 12C8.25 12.1381 8.13807 12.25 8 12.25C7.86193 12.25 7.75 12.1381 7.75 12C7.75 11.8619 7.86193 11.75 8 11.75C8.13807 11.75 8.25 11.8619 8.25 12Z\"/> \u003cpath d=\"M12 12H12.01M12.25 12C12.25 12.1381 12.1381 12.25 12 12.25C11.8619 12.25 11.75 12.1381 11.75 12C11.75 11.8619 11.8619 11.75 12 11.75C12.1381 11.75 12.25 11.8619 12.25 12Z\"/> \u003cpath d=\"M16 12H16.01M16.25 12C16.25 12.1381 16.1381 12.25 16 12.25C15.8619 12.25 15.75 12.1381 15.75 12C15.75 11.8619 15.8619 11.75 16 11.75C16.1381 11.75 16.25 11.8619 16.25 12Z\"/>","panel-close":"\u003cpath d=\"M3 7C3 5.89543 3.89543 5 5 5H19C20.1046 5 21 5.89543 21 7V17C21 18.1046 20.1046 19 19 19H5C3.89543 19 3 18.1046 3 17V7Z\"/> \u003cpath d=\"M7 9V15\"/>","panel-open":"\u003cpath d=\"M3 7C3 5.89543 3.89543 5 5 5H19C20.1046 5 21 5.89543 21 7V17C21 18.1046 20.1046 19 19 19H5C3.89543 19 3 18.1046 3 17V7Z\"/> \u003cpath d=\"M9 5V12V19\"/>","paste":"\u003cpath d=\"M15 5H17C18.1046 5 19 5.89543 19 7V19C19 20.1046 18.1046 21 17 21H7C5.89543 21 5 20.1046 5 19V7C5 5.89543 5.89543 5 7 5H9M15 5V7H9V5M15 5C15 3.89543 14.1046 3 13 3H11C9.89543 3 9 3.89543 9 5\"/>","pause":"\u003cpath d=\"M5 6C5 4.89543 5.89543 4 7 4C8.10457 4 9 4.89543 9 6V18C9 19.1046 8.10457 20 7 20C5.89543 20 5 19.1046 5 18V6Z\"/> \u003cpath d=\"M15 6C15 4.89543 15.8954 4 17 4C18.1046 4 19 4.89543 19 6V18C19 19.1046 18.1046 20 17 20C15.8954 20 15 19.1046 15 18V6Z\"/>","phone":"\u003cpath d=\"M10 19H14M8 22H16C17.1046 22 18 21.1046 18 20V4C18 2.89543 17.1046 2 16 2H8C6.89543 2 6 2.89543 6 4V20C6 21.1046 6.89543 22 8 22Z\"/>","photo":"\u003cpath d=\"M4 14.2105L6.84488 12.0821C7.66137 11.5378 8.75215 11.6663 9.41987 12.3853C10.9123 13.9926 12.6426 15.4538 15 15.4538C17.1727 15.4538 18.6125 14.6485 20 13.261M6 20H18C19.1046 20 20 19.1046 20 18V6C20 4.89543 19.1046 4 18 4H6C4.89543 4 4 4.89543 4 6V18C4 19.1046 4.89543 20 6 20ZM17 9C17 10.1046 16.1046 11 15 11C13.8954 11 13 10.1046 13 9C13 7.89543 13.8954 7 15 7C16.1046 7 17 7.89543 17 9Z\"/>","pin":"\u003cpath d=\"M4 20L8 16M4.4622 12.4622L11.5378 19.5378C12.6293 20.6293 14.4933 20.1253 14.8862 18.6326L16.2697 13.3752C16.4161 12.8189 16.7949 12.3525 17.3094 12.0953L20.0181 10.741C21.2391 10.1305 21.5032 8.50317 20.5379 7.53789L16.4621 3.46212C15.4968 2.49683 13.8695 2.76091 13.259 3.9819L11.9047 6.69058C11.6475 7.20509 11.1811 7.58391 10.6248 7.7303L5.36743 9.11384C3.87467 9.50667 3.37072 11.3707 4.4622 12.4622Z\"/>","play-mark":"\u003cpath d=\"M9.57648 2.53365C7.57781 1.29918 5 2.73688 5 5.08605V18.914C5 21.2632 7.57781 22.7009 9.57648 21.4664L20.7705 14.5524C22.6686 13.3801 22.6686 10.6199 20.7705 9.44763L9.57648 2.53365Z\" fill=\"currentColor\" stroke=\"none\"/>","play":"\u003cpath d=\"M20.245 10.2984L9.05099 3.38443C7.71854 2.56145 6 3.51992 6 5.08603V18.914C6 20.4801 7.71854 21.4385 9.05098 20.6156L20.245 13.7016C21.5104 12.9201 21.5104 11.0799 20.245 10.2984Z\"/>","plug":"\u003cpath d=\"M19 14V9C19 7.89543 18.1046 7 17 7H7C5.89543 7 5 7.89543 5 9V14C5 16.2091 6.79086 18 9 18H15C17.2091 18 19 16.2091 19 14Z\"/> \u003cpath d=\"M12 18V21\"/> \u003cpath d=\"M15 7V3\"/> \u003cpath d=\"M9 7V3\"/>","plus":"\u003cpath d=\"M12 4V12M12 12V20M12 12H4M12 12H20\"/>","poke":"\u003cpath d=\"M7.75 16H6C4.89543 16 4 15.1046 4 14V6C4 4.89543 4.89543 4 6 4H18C19.1046 4 20 4.89543 20 6V11\"/> \u003cpath d=\"M19.6845 14.5737C18.9131 14.1254 17.5609 13.6391 16.7313 13.4521V10.8187C16.7313 9.97471 16.0471 9.29053 15.2031 9.29053C14.3591 9.29053 13.675 9.97471 13.675 10.8187V14.8964L12.3526 14.3183C11.9512 14.1429 11.4871 14.1925 11.1319 14.4488C10.507 14.8996 10.4493 15.7997 10.9514 16.3842C11.5816 17.118 12.0778 17.8681 12.6356 18.8994C12.9965 19.5667 13.6837 20 14.4424 20H17.6608C18.5428 20 19.3272 19.424 19.5374 18.5674C19.9461 16.902 20.2691 14.9134 19.6845 14.5737Z\"/>","power":"\u003cpath d=\"M7.02331 4.5C4.59826 6.11238 3 8.86954 3 12C3 16.9706 7.02944 21 12 21C16.9706 21 21 16.9706 21 12C21 8.86954 19.4017 6.11238 16.9767 4.5M12 2V7\"/>","quota":"\u003cpath d=\"M6 10V14M10.5 10V14M4 18H17C18.1046 18 19 17.1046 19 16V8C19 6.89543 18.1046 6 17 6H4C2.89543 6 2 6.89543 2 8V16C2 17.1046 2.89543 18 4 18ZM19 9H21C21.5523 9 22 9.44772 22 10V14C22 14.5523 21.5523 15 21 15H19V9Z\"/>","quote-open":"\u003cpath d=\"M14.0111 14.5C14.0111 12.567 15.5765 11 17.5075 11C19.4384 11 21.0038 12.567 21.0038 14.5C21.0038 16.433 19.4384 18 17.5075 18C15.5765 18 14.0111 16.433 14.0111 14.5ZM14.0111 14.5C13.7614 9.75 16.009 8 19.0059 6\"/> \u003cpath d=\"M3.01895 14.5C3.01895 12.567 4.58431 11 6.51527 11C8.44623 11 10.0116 12.567 10.0116 14.5C10.0116 16.433 8.44623 18 6.51527 18C4.58431 18 3.01895 16.433 3.01895 14.5ZM3.01895 14.5C2.76922 9.75 5.01685 8 8.01369 6\"/> \u003cpath d=\"M14.0074 14.5C14.0074 12.567 15.5727 11 17.5037 11C19.4346 11 21 12.567 21 14.5C21 16.433 19.4346 18 17.5037 18C15.5727 18 14.0074 16.433 14.0074 14.5ZM14.0074 14.5C13.7576 9.75 16.0053 8 19.0021 6M3.01895 14.5C3.01895 12.567 4.58431 11 6.51527 11C8.44623 11 10.0116 12.567 10.0116 14.5C10.0116 16.433 8.44623 18 6.51527 18C4.58431 18 3.01895 16.433 3.01895 14.5ZM3.01895 14.5C2.76922 9.75 5.01685 8 8.01369 6\"/>","quote":"\u003cpath d=\"M10 9.5C10 11.433 8.433 13 6.5 13C4.567 13 3 11.433 3 9.5C3 7.567 4.567 6 6.5 6C8.433 6 10 7.567 10 9.5Z\"/> \u003cpath d=\"M21 9.5C21 11.433 19.433 13 17.5 13C15.567 13 14 11.433 14 9.5C14 7.567 15.567 6 17.5 6C19.433 6 21 7.567 21 9.5Z\"/> \u003cpath d=\"M10 9.5C10.25 14.25 8 16 5 18\"/> \u003cpath d=\"M21 9.5C21.25 14.25 19 16 16 18\"/>","read":"\u003cpath d=\"M9 6C8.44772 6 8 6.44772 8 7C8 7.55228 8.44772 8 9 8V6ZM15 8C15.5523 8 16 7.55228 16 7C16 6.44772 15.5523 6 15 6V8ZM9 10C8.44772 10 8 10.4477 8 11C8 11.5523 8.44772 12 9 12V10ZM12 12C12.5523 12 13 11.5523 13 11C13 10.4477 12.5523 10 12 10V12ZM7 4H17V2H7V4ZM18 5V19H20V5H18ZM17 20H7V22H17V20ZM6 19V5H4V19H6ZM7 20C6.44771 20 6 19.5523 6 19H4C4 20.6569 5.34315 22 7 22V20ZM18 19C18 19.5523 17.5523 20 17 20V22C18.6569 22 20 20.6569 20 19H18ZM17 4C17.5523 4 18 4.44772 18 5H20C20 3.34315 18.6569 2 17 2V4ZM7 2C5.34315 2 4 3.34315 4 5H6C6 4.44772 6.44772 4 7 4V2ZM18 12V15H20V12H18ZM17 16H7V18H17V16ZM7 22H10V20H7V22ZM7 16C5.34315 16 4 17.3431 4 19H6C6 18.4477 6.44772 18 7 18V16ZM18 15C18 15.5523 17.5523 16 17 16V18C18.6569 18 20 16.6569 20 15H18ZM9 8H15V6H9V8ZM9 12H12V10H9V12Z\" fill=\"currentColor\" stroke=\"none\"/>","received":"\u003cpath d=\"M20.782 6.09202L19.891 6.54601L19.891 6.54601L20.782 6.09202ZM19.908 5.21799L20.362 4.32698V4.32698L19.908 5.21799ZM4.09202 5.21799L3.63803 4.32698L3.63803 4.32698L4.09202 5.21799ZM3.21799 6.09202L2.32698 5.63803L2.32698 5.63803L3.21799 6.09202ZM3.21799 17.908L4.10899 17.454L4.10899 17.454L3.21799 17.908ZM4.09202 18.782L4.54601 17.891H4.54601L4.09202 18.782ZM19.908 18.782L20.362 19.673V19.673L19.908 18.782ZM20.782 17.908L19.891 17.454L19.891 17.454L20.782 17.908ZM21 8.2H20V15.8H21H22V8.2H21ZM21 8.2H22C22 7.65645 22.0008 7.18864 21.9694 6.80497C21.9371 6.40963 21.8658 6.01641 21.673 5.63803L20.782 6.09202L19.891 6.54601C19.9162 6.59545 19.9539 6.69617 19.9761 6.96784C19.9992 7.25117 20 7.62345 20 8.2H21ZM20.782 6.09202L21.673 5.63803C21.3854 5.07354 20.9265 4.6146 20.362 4.32698L19.908 5.21799L19.454 6.10899C19.6422 6.20487 19.7951 6.35785 19.891 6.54601L20.782 6.09202ZM17.8 5V6C18.3766 6 18.7488 6.00078 19.0322 6.02393C19.3038 6.04612 19.4045 6.0838 19.454 6.10899L19.908 5.21799L20.362 4.32698C19.9836 4.13419 19.5904 4.06287 19.195 4.03057C18.8114 3.99922 18.3436 4 17.8 4V5ZM6.2 5V6H17.8V5V4H6.2V5ZM6.2 5V4C5.65645 4 5.18864 3.99922 4.80497 4.03057C4.40963 4.06287 4.01641 4.13419 3.63803 4.32698L4.09202 5.21799L4.54601 6.10899C4.59545 6.0838 4.69617 6.04612 4.96784 6.02393C5.25117 6.00078 5.62345 6 6.2 6V5ZM3.21799 6.09202L4.10899 6.54601C4.20487 6.35785 4.35785 6.20487 4.54601 6.10899L4.09202 5.21799L3.63803 4.32698C3.07354 4.6146 2.6146 5.07354 2.32698 5.63803L3.21799 6.09202ZM3 8.2H4C4 7.62345 4.00078 7.25117 4.02393 6.96784C4.04612 6.69617 4.0838 6.59545 4.10899 6.54601L3.21799 6.09202L2.32698 5.63803C2.13419 6.01641 2.06287 6.40963 2.03057 6.80497C1.99922 7.18864 2 7.65645 2 8.2H3ZM3 15.8H4V8.2H3H2V15.8H3ZM3 15.8H2C2 16.3435 1.99922 16.8114 2.03057 17.195C2.06287 17.5904 2.13419 17.9836 2.32698 18.362L3.21799 17.908L4.10899 17.454C4.0838 17.4045 4.04612 17.3038 4.02393 17.0322C4.00078 16.7488 4 16.3765 4 15.8H3ZM4.09202 18.782L4.54601 17.891C4.35785 17.7951 4.20487 17.6421 4.10899 17.454L3.21799 17.908L2.32698 18.362C2.6146 18.9265 3.07354 19.3854 3.63803 19.673L4.09202 18.782ZM6.2 19V18C5.62345 18 5.25117 17.9992 4.96784 17.9761C4.69617 17.9539 4.59545 17.9162 4.54601 17.891L4.09202 18.782L3.63803 19.673C4.01641 19.8658 4.40963 19.9371 4.80497 19.9694C5.18864 20.0008 5.65645 20 6.2 20V19ZM17.8 19V18H6.2V19V20H17.8V19ZM17.8 19V20C18.3436 20 18.8114 20.0008 19.195 19.9694C19.5904 19.9371 19.9836 19.8658 20.362 19.673L19.908 18.782L19.454 17.891C19.4045 17.9162 19.3038 17.9539 19.0322 17.9761C18.7488 17.9992 18.3766 18 17.8 18V19ZM20.782 17.908L19.891 17.454C19.7951 17.6421 19.6422 17.7951 19.454 17.891L19.908 18.782L20.362 19.673C20.9265 19.3854 21.3854 18.9265 21.673 18.362L20.782 17.908ZM21 15.8H20C20 16.3765 19.9992 16.7488 19.9761 17.0322C19.9539 17.3038 19.9162 17.4045 19.891 17.454L20.782 17.908L21.673 18.362C21.8658 17.9836 21.9371 17.5904 21.9694 17.195C22.0008 16.8114 22 16.3435 22 15.8H21Z\" fill=\"currentColor\" stroke=\"none\"/> \u003cpath d=\"M21 5.63635L13.2665 11.9638C12.5297 12.5666 11.4703 12.5666 10.7335 11.9638L3 5.63635\"/>","redo":"\u003cpath d=\"M19.5165 14.6667C18.4182 17.7738 15.4549 20 11.9717 20C7.5534 20 3.97168 16.4183 3.97168 12C3.97168 7.58172 7.5534 4 11.9717 4C15.0676 4 17 5.5 19 8\"/> \u003cpath d=\"M19 4V8H15\"/>","refresh":"\u003cpath d=\"M19 4V8H15\"/> \u003cpath d=\"M4.98828 20V16H8.98828\"/> \u003cpath d=\"M20 12C20 16.4183 16.4183 20 12 20C9.36378 20 6.96969 18.7249 5.5 16.7578\"/> \u003cpath d=\"M4 12C4 7.58172 7.58172 4 12 4C14.6045 4 16.9726 5.24457 18.4465 7.17142\"/>","retry":"\u003cpath d=\"M4.4834 14.6667C5.58163 17.7738 8.54493 20 12.0282 20C16.4465 20 20.0282 16.4183 20.0282 12C20.0282 7.58172 16.4465 4 12.0282 4C8.93224 4 6.99986 5.5 4.99986 8\"/> \u003cpath d=\"M5 4V8H9\"/>","said":"\u003cpath d=\"M14.9998 9H8.99976M14.9998 13H8.99976M11.9977 20.5358L14.7377 18.2657C14.9171 18.1171 15.1427 18.0358 15.3757 18.0358L18.002 18.0358C19.1065 18.0357 20.002 17.1403 20.002 16.0358V6C20.002 4.89543 19.1065 4 18.0019 4L6.00195 4.00002C4.89738 4.00002 4.00195 4.89545 4.00195 6.00002V16.0358C4.00195 17.1403 4.89738 18.0358 6.00195 18.0358H8.65157C8.8865 18.0358 9.11393 18.1185 9.29398 18.2694L11.9977 20.5358Z\"/>","screen-rotate":"\u003cpath d=\"M12 3C12.5523 3 13 3.44772 13 4V11.5C13 12.0523 12.5523 12.5 12 12.5C11.4477 12.5 11 12.0523 11 11.5V4C11 3.44772 11.4477 3 12 3Z\" fill=\"currentColor\" stroke=\"none\"/> \u003cpath d=\"M12 17.5C12.5523 17.5 13 17.9477 13 18.5V20C13 20.5523 12.5523 21 12 21C11.4477 21 11 20.5523 11 20V18.5C11 17.9477 11.4477 17.5 12 17.5Z\" fill=\"currentColor\" stroke=\"none\"/> \u003cpath d=\"M15.0134 9.14842C15.1037 8.60356 15.6186 8.23503 16.1634 8.32529C17.704 8.58048 19.0686 8.98204 20.0774 9.51359C21.0018 10.0006 22 10.8028 22 12C22 12.852 21.4811 13.5044 20.9117 13.9532C20.331 14.4108 19.5528 14.7792 18.6802 15.07C16.9246 15.6552 14.5629 16 12 16C9.43715 16 7.07541 15.6552 5.31981 15.07C4.44724 14.7792 3.66896 14.4108 3.08829 13.9532C2.51889 13.5044 2 12.852 2 12C2 11.0084 2.69519 10.2899 3.39843 9.82287C4.08047 9.36997 4.98122 9.00461 6 8.72361V8.02873C6 7.61152 6.48085 7.37781 6.80891 7.63557L8.99962 9.35684C9.2544 9.55703 9.2544 9.94297 8.99962 10.1432L6.80891 11.8644C6.48085 12.1222 6 11.8885 6 11.4713V10.8116C5.35932 11.0217 4.8575 11.2548 4.5048 11.489C4.26654 11.6472 4.1301 11.7838 4.05946 11.8821C4.02579 11.9289 4.01128 11.9612 4.00523 11.9781C3.99986 11.9932 3.99999 11.9993 4 12C4 12.0009 3.99998 12.0052 4.00305 12.0153C4.00645 12.0264 4.01483 12.0485 4.03507 12.0814C4.07752 12.1506 4.16408 12.2545 4.32624 12.3823C4.65642 12.6425 5.19616 12.9206 5.95227 13.1726C7.45402 13.6732 9.59229 14 12 14C14.4077 14 16.546 13.6732 18.0477 13.1726C18.8038 12.9206 19.3436 12.6425 19.6738 12.3823C19.8359 12.2545 19.9225 12.1506 19.9649 12.0814C19.9852 12.0485 19.9935 12.0264 19.9969 12.0153C20 12.0052 20 12.001 20 12.0001C20 11.9994 20 11.9983 19.9997 11.9965L19.999 11.9926C19.998 11.9881 19.9956 11.9789 19.9895 11.9648C19.9768 11.9357 19.948 11.8844 19.8856 11.8137C19.7556 11.6663 19.5208 11.4809 19.1451 11.283C18.3948 10.8877 17.2595 10.5341 15.8366 10.2984C15.2917 10.2081 14.9232 9.69328 15.0134 9.14842Z\" fill=\"currentColor\" stroke=\"none\"/>","scribble":"\u003cpath d=\"M3 13.4373C10.9441 5.61671 14.2217 2.57684 16.1477 4.61689C18.8876 7.51877 4.81487 16.3263 8.70811 18.5625C11.9519 20.4243 17.1868 10.2665 19.3367 12.8717C20.605 14.407 16.1477 17.8098 17.3343 19.5029C18.1493 20.6653 19.8966 19.5547 21 18.5625\"/>","search":"\u003cpath d=\"M11 18C14.866 18 18 14.866 18 11C18 7.13401 14.866 4 11 4C7.13401 4 4 7.13401 4 11C4 14.866 7.13401 18 11 18Z\"/> \u003cpath d=\"M20 20L16.05 16.05\"/>","select-all":"\u003cpath d=\"M4 7V18\"/> \u003cpath d=\"M20 6V17\"/> \u003ccircle cx=\"4\" cy=\"5\" r=\"2\"/> \u003ccircle cx=\"20\" cy=\"19\" r=\"2\"/> \u003cpath d=\"M8 18H9\"/> \u003cpath d=\"M13 18H14\"/> \u003cpath d=\"M10 6H11\"/> \u003cpath d=\"M15 6H16\"/>","send":"\u003cpath d=\"M12 5V20\"/> \u003cpath d=\"M6 10L12 4L18 10\"/>","server":"\u003cpath d=\"M19 5.5C19 6.88071 15.866 8 12 8C8.13401 8 5 6.88071 5 5.5M19 5.5C19 4.11929 15.866 3 12 3C8.13401 3 5 4.11929 5 5.5M19 5.5V18.5C19 19.8807 15.866 21 12 21C8.13401 21 5 19.8807 5 18.5V5.5M19 12C19 13.3807 15.866 14.5 12 14.5C8.13401 14.5 5 13.3807 5 12\"/>","settings":"\u003cpath d=\"M7.98941 5.39755L7.30515 5.23965C6.72652 5.10612 6.11991 5.28009 5.7 5.7C5.28009 6.11991 5.10612 6.72651 5.23965 7.30515L5.39755 7.9894C5.57956 8.7781 5.25434 9.59711 4.58086 10.0461L3.74885 10.6008C3.28101 10.9127 3 11.4377 3 12C3 12.5623 3.28101 13.0873 3.74885 13.3992L4.58086 13.9539C5.25434 14.4029 5.57956 15.2219 5.39756 16.0106L5.23965 16.6949C5.10612 17.2735 5.28009 17.8801 5.7 18.3C6.11991 18.7199 6.72651 18.8939 7.30515 18.7604L7.9894 18.6024C8.7781 18.4204 9.59711 18.7457 10.0461 19.4191L10.6008 20.2512C10.9127 20.719 11.4377 21 12 21C12.5623 21 13.0873 20.719 13.3992 20.2512L13.9539 19.4191C14.4029 18.7457 15.2219 18.4204 16.0106 18.6024L16.6949 18.7604C17.2735 18.8939 17.8801 18.7199 18.3 18.3C18.7199 17.8801 18.8939 17.2735 18.7604 16.6949L18.6024 16.0106C18.4204 15.2219 18.7457 14.4029 19.4191 13.9539L20.2512 13.3992C20.719 13.0873 21 12.5623 21 12C21 11.4377 20.719 10.9127 20.2512 10.6008L19.4191 10.0461C18.7457 9.59711 18.4204 8.7781 18.6024 7.98941L18.7604 7.30515C18.8939 6.72652 18.7199 6.11991 18.3 5.7C17.8801 5.28009 17.2735 5.10612 16.6949 5.23965L16.0106 5.39755C15.2219 5.57956 14.4029 5.25434 13.9539 4.58086L13.3992 3.74884C13.0873 3.28101 12.5623 3 12 3C11.4377 3 10.9127 3.28101 10.6008 3.74885L10.0461 4.58086C9.59711 5.25434 8.7781 5.57956 7.98941 5.39755Z\"/> \u003cpath d=\"M15 12C15 13.6569 13.6569 15 12 15C10.3431 15 9 13.6569 9 12C9 10.3431 10.3431 9 12 9C13.6569 9 15 10.3431 15 12Z\"/>","share":"\u003cpath d=\"M8 6L12 2L16 6\"/> \u003cpath d=\"M12 3V13\"/> \u003cpath d=\"M17 10C18.1046 10 19 10.8954 19 12V18C19 19.1046 18.1046 20 17 20H7C5.89543 20 5 19.1046 5 18V12C5 10.8954 5.89543 10 7 10\"/>","shield-check":"\u003cpath d=\"M9.5 11.75L11 13.25L14.5 9.75M20 11.9123V7.17737C20 6.32338 19.4578 5.56361 18.6502 5.286L12.6502 3.2235C12.2288 3.07866 11.7712 3.07866 11.3498 3.22349L5.34984 5.286C4.54224 5.56361 4 6.32338 4 7.17737V11.9123C4 16.8848 8 19 12 21.1579C16 19 20 16.8848 20 11.9123Z\"/>","shrink":"\u003cpath d=\"M14 4V10M14 10H20M14 10L20.25 3.75\"/> \u003cpath d=\"M10 20V14M10 14H4M10 14L3.75 20.25\"/>","signal":"\u003cpath d=\"M6.34315 6.34334C6.73367 5.95281 6.73367 5.31965 6.34315 4.92912C5.95262 4.5386 5.31946 4.5386 4.92893 4.92912L6.34315 6.34334ZM9.17157 9.17176C9.5621 8.78124 9.5621 8.14808 9.17157 7.75755C8.78105 7.36703 8.14788 7.36703 7.75736 7.75755L9.17157 9.17176ZM7.75736 16.2428C8.14788 16.6334 8.78105 16.6334 9.17157 16.2428C9.5621 15.8523 9.5621 15.2191 9.17157 14.8286L7.75736 16.2428ZM14.8284 14.8286C14.4379 15.2191 14.4379 15.8523 14.8284 16.2428C15.219 16.6334 15.8521 16.6334 16.2426 16.2428L14.8284 14.8286ZM16.2426 7.75755C15.8521 7.36703 15.219 7.36703 14.8284 7.75755C14.4379 8.14808 14.4379 8.78124 14.8284 9.17176L16.2426 7.75755ZM4.92893 19.0713C5.31946 19.4618 5.95262 19.4618 6.34315 19.0713C6.73367 18.6807 6.73367 18.0476 6.34315 17.657L4.92893 19.0713ZM17.6569 17.657C17.2663 18.0476 17.2663 18.6807 17.6569 19.0713C18.0474 19.4618 18.6805 19.4618 19.0711 19.0713L17.6569 17.657ZM19.0711 4.92912C18.6805 4.5386 18.0474 4.5386 17.6569 4.92912C17.2663 5.31965 17.2663 5.95281 17.6569 6.34334L19.0711 4.92912ZM4 12.0002C4 9.79078 4.89434 7.79215 6.34315 6.34334L4.92893 4.92912C3.12038 6.73767 2 9.23904 2 12.0002H4ZM8 12.0002C8 10.8953 8.44662 9.89672 9.17157 9.17176L7.75736 7.75755C6.67267 8.84224 6 10.3436 6 12.0002H8ZM9.17157 14.8286C8.44662 14.1037 8 13.105 8 12.0002H6C6 13.6568 6.67267 15.1581 7.75736 16.2428L9.17157 14.8286ZM16 12.0002C16 13.105 15.5534 14.1037 14.8284 14.8286L16.2426 16.2428C17.3273 15.1581 18 13.6568 18 12.0002H16ZM14.8284 9.17176C15.5534 9.89672 16 10.8953 16 12.0002H18C18 10.3436 17.3273 8.84224 16.2426 7.75755L14.8284 9.17176ZM6.34315 17.657C4.89434 16.2082 4 14.2096 4 12.0002H2C2 14.7613 3.12038 17.2627 4.92893 19.0713L6.34315 17.657ZM20 12.0002C20 14.2096 19.1057 16.2082 17.6569 17.657L19.0711 19.0713C20.8796 17.2627 22 14.7613 22 12.0002H20ZM17.6569 6.34334C19.1057 7.79215 20 9.79078 20 12.0002H22C22 9.23904 20.8796 6.73767 19.0711 4.92912L17.6569 6.34334ZM12 12.0002V14.0002C13.1046 14.0002 14 13.1048 14 12.0002H12ZM12 12.0002H10C10 13.1048 10.8954 14.0002 12 14.0002V12.0002ZM12 12.0002V10.0002C10.8954 10.0002 10 10.8956 10 12.0002H12ZM12 12.0002H14C14 10.8956 13.1046 10.0002 12 10.0002V12.0002Z\" fill=\"currentColor\" stroke=\"none\"/>","skip-back":"\u003cpath d=\"M15.0012 10L13.0012 12M13.0012 12L11.0012 14M13.0012 12L11.0012 10M13.0012 12L15.0012 14M7.16183 5H19.0012C20.1058 5 21.0012 5.89543 21.0012 7V17C21.0012 18.1046 20.1058 19 19.0012 19H7.16183C6.44412 19 5.78143 18.6154 5.42534 17.9923L2.5682 12.9923C2.21685 12.3774 2.21685 11.6226 2.5682 11.0077L5.42534 6.00772C5.78143 5.38457 6.44412 5 7.16183 5Z\"/>","skip-forward":"\u003cpath d=\"M12.1399 11.2478L6.6585 6.45152C6.01192 5.88576 5 6.34494 5 7.20409V16.7966C5 17.6557 6.01192 18.1149 6.6585 17.5491L12.1399 12.7529C12.5952 12.3545 12.5952 11.6462 12.1399 11.2478Z\"/> \u003cpath d=\"M20.1399 11.2478L14.6585 6.45152C14.0119 5.88576 13 6.34494 13 7.20409V16.7966C13 17.6557 14.0119 18.1149 14.6585 17.5491L20.1399 12.7529C20.5952 12.3545 20.5952 11.6462 20.1399 11.2478Z\"/>","sliders":"\u003cpath d=\"M15 10C16.6575 10 18 8.6575 18 7C18 5.3425 16.6575 4 15 4C13.3425 4 12 5.3425 12 7C12 8.6575 13.3425 10 15 10Z\"/> \u003cpath d=\"M12 7H4\"/> \u003cpath d=\"M20 7H18\"/> \u003cpath d=\"M9 20C10.6575 20 12 18.6575 12 17C12 15.3425 10.6575 14 9 14C7.3425 14 6 15.3425 6 17C6 18.6575 7.3425 20 9 20Z\"/> \u003cpath d=\"M6 17H4\"/> \u003cpath d=\"M20 17H12.5\"/>","sparks":"\u003cpath d=\"M22 15C17.1389 15 15 17.1389 15 22C15 17.1389 12.8611 15 8 15C12.8611 15 15 12.8611 15 8C15 12.8611 17.1389 15 22 15Z\"/> \u003cpath d=\"M11 6.5C7.875 6.5 6.5 7.875 6.5 11C6.5 7.875 5.125 6.5 2 6.5C5.125 6.5 6.5 5.125 6.5 2C6.5 5.125 7.875 6.5 11 6.5Z\"/>","spawned":"\u003ccircle cx=\"6.5\" cy=\"6\" r=\"2\"/> \u003ccircle cx=\"6.5\" cy=\"18\" r=\"2\"/> \u003ccircle cx=\"17.5\" cy=\"6\" r=\"2\"/> \u003cpath d=\"M6.5 8V16\"/> \u003cpath d=\"M17.5 8V10C17.5 11.1046 16.6046 12 15.5 12H8.5C7.39543 12 6.5 12.8954 6.5 14V16\"/>","square":"\u003cpath d=\"M4 6C4 4.89543 4.89543 4 6 4H18C19.1046 4 20 4.89543 20 6V18C20 19.1046 19.1046 20 18 20H6C4.89543 20 4 19.1046 4 18V6Z\"/>","star-fill":"\u003cpath d=\"M13.3726 1.86222C12.8203 0.712594 11.1798 0.71259 10.6275 1.86222L8.26537 6.77927L2.82465 7.49166C1.56329 7.65682 1.03808 9.21543 1.97724 10.101L5.95315 13.8499L4.95534 19.2025C4.71844 20.4733 6.06382 21.4154 7.17531 20.8162L12 18.2151L16.8248 20.8162C17.9363 21.4154 19.2816 20.4733 19.0447 19.2025L18.0469 13.8499L22.0228 10.101C22.962 9.21543 22.4368 7.65682 21.1754 7.49166L15.7347 6.77927L13.3726 1.86222Z\" fill=\"currentColor\" stroke=\"none\"/>","star":"\u003cpath d=\"M11.5288 2.29524C11.7179 1.90159 12.2821 1.90159 12.4712 2.29524L14.9458 7.44648C15.0219 7.60491 15.1735 7.71434 15.3487 7.73728L21.0456 8.4832C21.4809 8.5402 21.6552 9.07312 21.3368 9.37342L17.1693 13.303C17.0412 13.4238 16.9832 13.6009 17.0154 13.7735L18.0616 19.3857C18.1416 19.8146 17.6852 20.144 17.2993 19.9359L12.249 17.2133C12.0937 17.1296 11.9063 17.1296 11.751 17.2133L6.70073 19.9359C6.3148 20.144 5.85841 19.8146 5.93837 19.3857L6.98459 13.7735C7.01677 13.6009 6.95885 13.4238 6.83068 13.303L2.66324 9.37342C2.34476 9.07312 2.51909 8.5402 2.95444 8.4832L8.65127 7.73728C8.82648 7.71434 8.97811 7.60491 9.05422 7.44648L11.5288 2.29524Z\"/>","stop":"\u003cpath d=\"M20 16.8V7.2C20 6.07989 20 5.51984 19.782 5.09202C19.5903 4.71569 19.2843 4.40973 18.908 4.21799C18.4802 4 17.9201 4 16.8 4H7.2C6.0799 4 5.51984 4 5.09202 4.21799C4.71569 4.40973 4.40973 4.71569 4.21799 5.09202C4 5.51984 4 6.07989 4 7.2V16.8C4 17.9201 4 18.4802 4.21799 18.908C4.40973 19.2843 4.71569 19.5903 5.09202 19.782C5.51984 20 6.0799 20 7.2 20H16.8C17.9201 20 18.4802 20 18.908 19.782C19.2843 19.5903 19.5903 19.2843 19.782 18.908C20 18.4802 20 17.9201 20 16.8Z\"/>","sun":"\u003cpath d=\"M12 3V2M12 22V21M18.3598 5.64005L19.0698 4.93005M4.93016 19.07L5.64016 18.36M21 12H22M2 12H3M18.3598 18.36L19.0698 19.07M4.93016 4.93005L5.64016 5.64005M15.5355 8.46447C17.4882 10.4171 17.4882 13.5829 15.5355 15.5355C13.5829 17.4882 10.4171 17.4882 8.46447 15.5355C6.51185 13.5829 6.51185 10.4171 8.46447 8.46447C10.4171 6.51185 13.5829 6.51185 15.5355 8.46447Z\"/>","terminal":"\u003cpath d=\"M7.5 8L9.25 9.75L7.5 11.5M12 11.5H14M6 20H18C19.1046 20 20 19.1046 20 18V6C20 4.89543 19.1046 4 18 4H6C4.89543 4 4 4.89543 4 6V18C4 19.1046 4.89543 20 6 20Z\"/>","text-size":"\u003cpath d=\"M6.92969 20V10.999\"/> \u003cpath d=\"M22 5H10\"/> \u003cpath d=\"M12 11H2\"/> \u003cpath d=\"M16 5V20\"/>","text":"\u003cpath d=\"M4 6V4H12H20V6\"/> \u003cpath d=\"M12 20V4\"/> \u003cpath d=\"M10 20H12H14\"/>","think":"\u003cpath d=\"M21 12.5C14.75 12.5 12 15.4028 12 22C12 15.4028 9.25 12.5 3 12.5C9.25 12.5 12 9.59722 12 3C12 9.59722 14.75 12.5 21 12.5Z\"/>","thread":"\u003cpath d=\"M6 8.5V4H11H13H18V10.5V15.5V20H13H11H6V13.5V8.5Z\"/> \u003cpath d=\"M5 4H6\"/> \u003cpath d=\"M6 8.5L18 10.5\"/> \u003cpath d=\"M6 13.5L18 15.5L21 16\"/> \u003cpath d=\"M5 20H6\"/> \u003cpath d=\"M18 4H19\"/> \u003cpath d=\"M18 20H19\"/> \u003cpath d=\"M11 4V3.5C11 2.94772 11.4477 2.5 12 2.5C12.5523 2.5 13 2.94772 13 3.5V4\"/> \u003cpath d=\"M11 20V20.5C11 21.0523 11.4477 21.5 12 21.5C12.5523 21.5 13 21.0523 13 20.5V20\"/>","ticket":"\u003cpath d=\"M19 5H5C3.89543 5 3 5.89543 3 7V9.25C5.5 10.25 5.5 13.75 3 14.75V17C3 18.1046 3.89543 19 5 19H19C20.1046 19 21 18.1046 21 17V14.75C18.5 13.75 18.5 10.25 21 9.25V7C21 5.89543 20.1046 5 19 5Z\"/> \u003cpath d=\"M15 8.5V8.51\"/> \u003cpath d=\"M15 12V12.01\"/> \u003cpath d=\"M15 15.5V15.51\"/>","trackpad":"\u003crect x=\"5\" y=\"3\" width=\"14\" height=\"18\" rx=\"2\"/> \u003cpath d=\"M9 18H15\"/>","trash":"\u003cpath d=\"M5 6.5L5.87156 19.1376C5.94388 20.1863 6.81565 21 7.86682 21H16.1332C17.1843 21 18.0561 20.1863 18.1284 19.1376L19 6.5\"/> \u003cpath d=\"M10 11V16\"/> \u003cpath d=\"M14 11V16\"/> \u003cpath d=\"M3.5 6H20.5\"/> \u003cpath d=\"M8.07092 5.74621C8.42348 3.89745 10.0485 2.5 12 2.5C13.9515 2.5 15.5765 3.89745 15.9291 5.74621\"/>","unplug":"\u003cpath d=\"M8 3C8 3.55228 8.44772 4 9 4C9.55228 4 10 3.55228 10 3H8ZM10 2C10 1.44772 9.55228 1 9 1C8.44772 1 8 1.44772 8 2H10ZM16 21C16 20.4477 15.5523 20 15 20C14.4477 20 14 20.4477 14 21H16ZM14 22C14 22.5523 14.4477 23 15 23C15.5523 23 16 22.5523 16 22H14ZM3 10C3.55228 10 4 9.55228 4 9C4 8.44772 3.55228 8 3 8V10ZM2 8C1.44772 8 1 8.44772 1 9C1 9.55228 1.44772 10 2 10V8ZM21 14C20.4477 14 20 14.4477 20 15C20 15.5523 20.4477 16 21 16V14ZM22 16C22.5523 16 23 15.5523 23 15C23 14.4477 22.5523 14 22 14V16ZM3.79289 5.20711C4.18342 5.59763 4.81658 5.59763 5.20711 5.20711C5.59763 4.81658 5.59763 4.18342 5.20711 3.79289L3.79289 5.20711ZM4.20711 2.79289C3.81658 2.40237 3.18342 2.40237 2.79289 2.79289C2.40237 3.18342 2.40237 3.81658 2.79289 4.20711L4.20711 2.79289ZM20.2071 18.7929C19.8166 18.4024 19.1834 18.4024 18.7929 18.7929C18.4024 19.1834 18.4024 19.8166 18.7929 20.2071L20.2071 18.7929ZM19.7929 21.2071C20.1834 21.5976 20.8166 21.5976 21.2071 21.2071C21.5976 20.8166 21.5976 20.1834 21.2071 19.7929L19.7929 21.2071ZM3.91421 15.9142L4.62132 15.2071L4.62132 15.2071L3.91421 15.9142ZM8.08579 20.0858L7.37868 20.7929H7.37868L8.08579 20.0858ZM20.0858 8.08579L20.7929 7.37868V7.37868L20.0858 8.08579ZM15.9142 3.91421L16.6213 3.20711V3.20711L15.9142 3.91421ZM13.0858 3.91421L12.3787 3.20711L13.0858 3.91421ZM10.2929 5.29289C9.90237 5.68342 9.90237 6.31658 10.2929 6.70711C10.6834 7.09763 11.3166 7.09763 11.7071 6.70711L10.2929 5.29289ZM6.70711 11.7071C7.09763 11.3166 7.09763 10.6834 6.70711 10.2929C6.31658 9.90237 5.68342 9.90237 5.29289 10.2929L6.70711 11.7071ZM3.91421 13.0858L3.20711 12.3787H3.20711L3.91421 13.0858ZM17.2929 12.2929C16.9024 12.6834 16.9024 13.3166 17.2929 13.7071C17.6834 14.0976 18.3166 14.0976 18.7071 13.7071L17.2929 12.2929ZM20.0858 10.9142L19.3787 10.2071L19.3787 10.2071L20.0858 10.9142ZM10.9142 20.0858L11.6213 20.7929L10.9142 20.0858ZM13.7071 18.7071C14.0976 18.3166 14.0976 17.6834 13.7071 17.2929C13.3166 16.9024 12.6834 16.9024 12.2929 17.2929L13.7071 18.7071ZM10 3V2H8V3H10ZM14 21V22H16V21H14ZM3 8H2V10H3V8ZM21 16H22V14H21V16ZM5.20711 3.79289L4.20711 2.79289L2.79289 4.20711L3.79289 5.20711L5.20711 3.79289ZM18.7929 20.2071L19.7929 21.2071L21.2071 19.7929L20.2071 18.7929L18.7929 20.2071ZM3.20711 16.6213L7.37868 20.7929L8.79289 19.3787L4.62132 15.2071L3.20711 16.6213ZM20.7929 7.37868L16.6213 3.20711L15.2071 4.62132L19.3787 8.79289L20.7929 7.37868ZM12.3787 3.20711L10.2929 5.29289L11.7071 6.70711L13.7929 4.62132L12.3787 3.20711ZM5.29289 10.2929L3.20711 12.3787L4.62132 13.7929L6.70711 11.7071L5.29289 10.2929ZM18.7071 13.7071L20.7929 11.6213L19.3787 10.2071L17.2929 12.2929L18.7071 13.7071ZM11.6213 20.7929L13.7071 18.7071L12.2929 17.2929L10.2071 19.3787L11.6213 20.7929ZM19.3787 8.79289C19.7692 9.18342 19.7692 9.81658 19.3787 10.2071L20.7929 11.6213C21.9645 10.4497 21.9645 8.55025 20.7929 7.37868L19.3787 8.79289ZM7.37868 20.7929C8.55026 21.9645 10.4497 21.9645 11.6213 20.7929L10.2071 19.3787C9.81658 19.7692 9.18342 19.7692 8.79289 19.3787L7.37868 20.7929ZM4.62132 15.2071C4.2308 14.8166 4.2308 14.1834 4.62132 13.7929L3.20711 12.3787C2.03553 13.5503 2.03553 15.4497 3.20711 16.6213L4.62132 15.2071ZM16.6213 3.20711C15.4497 2.03553 13.5503 2.03553 12.3787 3.20711L13.7929 4.62132C14.1834 4.2308 14.8166 4.2308 15.2071 4.62132L16.6213 3.20711Z\" fill=\"currentColor\" stroke=\"none\"/>","update":"\u003cpath d=\"M21 12C21 7.02944 16.9706 3 12 3C7.02944 3 3 7.02944 3 12C3 16.9706 7.02944 21 12 21C16.9706 21 21 16.9706 21 12Z\"/> \u003cpath d=\"M12 16V8\"/> \u003cpath d=\"M9 11L12 8L15 11\"/>","upload":"\u003cpath d=\"M20 14.75V18C20 19.1046 19.1046 20 18 20H6C4.89543 20 4 19.1046 4 18V14.75M12 4V15.25M12 4L16.5 8.5M12 4L7.5 8.5\"/>","user-plus":"\u003cpath d=\"M11 20H6.75C5.64543 20 4.727 19.0951 4.94927 18.0131C5.62864 14.7061 8.03433 12 12 12\"/> \u003ccircle cx=\"12\" cy=\"7.75\" r=\"4.25\"/> \u003cpath d=\"M18 14V20M21 17H15\"/>","user":"\u003cpath d=\"M6.75 20C5.64543 20 4.727 19.0951 4.94927 18.0131C5.62864 14.7061 8.03433 12 12 12C15.9657 12 18.3714 14.7061 19.0507 18.0131C19.273 19.0951 18.3546 20 17.25 20H6.75Z\"/> \u003ccircle cx=\"12\" cy=\"7.75\" r=\"4.25\"/>","users":"\u003cpath d=\"M9 10C7.067 10 5.5 8.433 5.5 6.5C5.5 4.567 7.067 3 9 3C10.933 3 12.5 4.567 12.5 6.5C12.5 8.433 10.933 10 9 10Z\"/> \u003cpath d=\"M15 3C16.933 3 18.5 4.567 18.5 6.5C18.5 8.433 16.933 10 15 10\"/> \u003cpath d=\"M9.00136 13C5.36308 13 2.29205 15.1251 1.32114 18.0342C0.971437 19.0819 1.89679 20 3.00136 20H15.0014C16.1059 20 17.0313 19.0819 16.6816 18.0342C15.7107 15.1251 12.6396 13 9.00136 13Z\"/> \u003cpath d=\"M20.5 20H21C22.1046 20 23.0299 19.082 22.6803 18.0343C21.9925 15.9734 20.2507 14.306 18 13.5088\"/>","view-columns":"\u003cpath d=\"M10 7C10 5.89543 10.8954 5 12 5C13.1046 5 14 5.89543 14 7V17C14 18.1046 13.1046 19 12 19C10.8954 19 10 18.1046 10 17V7Z\"/> \u003cpath d=\"M3 7C3 5.89543 3.89543 5 5 5C6.10457 5 7 5.89543 7 7V13C7 14.1046 6.10457 15 5 15C3.89543 15 3 14.1046 3 13V7Z\"/> \u003cpath d=\"M17 7C17 5.89543 17.8954 5 19 5C20.1046 5 21 5.89543 21 7V11C21 12.1046 20.1046 13 19 13C17.8954 13 17 12.1046 17 11V7Z\"/>","view-tree":"\u003cpath d=\"M5 4V15.5C5 16.6046 5.89543 17.5 7 17.5H14\"/> \u003cpath d=\"M14 9.5H7C5.89543 9.5 5 8.60457 5 7.5V4\"/> \u003ccircle cx=\"16.5\" cy=\"17.5\" r=\"2.5\"/> \u003ccircle cx=\"16.5\" cy=\"9.5\" r=\"2.5\"/>","volume-down":"\u003cpath d=\"M22 12H16M4 7.99999H5.33333C5.76607 7.99999 6.18714 7.85964 6.53333 7.59999L11.2 4.09999C11.5296 3.85278 12 4.08797 12 4.49999V19.5C12 19.912 11.5296 20.1472 11.2 19.9L6.53333 16.4C6.18714 16.1403 5.76607 16 5.33333 16H4C2.89543 16 2 15.1046 2 14V9.99999C2 8.89542 2.89543 7.99999 4 7.99999Z\"/>","volume-up":"\u003cpath d=\"M19 8.99999V12M19 12V15M19 12H16M19 12H22M4 7.99999H5.33333C5.76607 7.99999 6.18714 7.85964 6.53333 7.59999L11.2 4.09999C11.5296 3.85278 12 4.08797 12 4.49999V19.5C12 19.912 11.5296 20.1472 11.2 19.9L6.53333 16.4C6.18714 16.1403 5.76607 16 5.33333 16H4C2.89543 16 2 15.1046 2 14V9.99999C2 8.89542 2.89543 7.99999 4 7.99999Z\"/>","volume-x":"\u003cpath d=\"M21.5 9.99999L19.3787 12.1213M19.3787 12.1213L17.2574 14.2426M19.3787 12.1213L17.2574 9.99999M19.3787 12.1213L21.5 14.2426M4 7.99999H5.33333C5.76607 7.99999 6.18714 7.85964 6.53333 7.59999L11.2 4.09999C11.5296 3.85278 12 4.08797 12 4.49999V19.5C12 19.912 11.5296 20.1472 11.2 19.9L6.53333 16.4C6.18714 16.1403 5.76607 16 5.33333 16H4C2.89543 16 2 15.1046 2 14V9.99999C2 8.89542 2.89543 7.99999 4 7.99999Z\"/>","volume":"\u003cpath d=\"M19.071 4.92968C20.8807 6.73932 22 9.23932 22 12.0007C22 14.7622 20.8807 17.2622 19.071 19.0718M15.8891 8.11132C16.8844 9.10662 17.5 10.4816 17.5 12.0004C17.5 13.5192 16.8844 14.8942 15.8891 15.8895M4 7.99999H5.33333C5.76607 7.99999 6.18714 7.85964 6.53333 7.59999L11.2 4.09999C11.5296 3.85278 12 4.08797 12 4.49999V19.5C12 19.912 11.5296 20.1472 11.2 19.9L6.53333 16.4C6.18714 16.1403 5.76607 16 5.33333 16H4C2.89543 16 2 15.1046 2 14V9.99999C2 8.89542 2.89543 7.99999 4 7.99999Z\"/>","wait":"\u003cpath d=\"M18 7.5A7.5 7.5 0 1 0 18 16.5\"/> \u003cpath d=\"M11.5 12h.01\"/> \u003cpath d=\"M15.5 12h.01\"/> \u003cpath d=\"M19.5 12h.01\"/>","watch":"\u003ccircle cx=\"12\" cy=\"12\" r=\"1.8\" fill=\"currentColor\" stroke=\"none\"/> \u003cpath d=\"M7.8 7.8A6 6 0 0 0 7.8 16.2 M16.2 7.8A6 6 0 0 1 16.2 16.2\"/> \u003cpath d=\"M4.6 4.6A10.5 10.5 0 0 0 4.6 19.4 M19.4 4.6A10.5 10.5 0 0 1 19.4 19.4\"/>","web":"\u003cpath d=\"M19.7783 4.22183L4.22197 19.7782M21 12C21 16.9706 16.9706 21 12 21C7.02944 21 3 16.9706 3 12C3 7.02944 7.02944 3 12 3C16.9706 3 21 7.02944 21 12ZM18.3644 18.364C17.1928 19.5355 13.3939 17.636 9.87913 14.1213C6.36441 10.6066 4.46492 6.8076 5.63649 5.63603C6.80807 4.46446 10.6071 6.36395 14.1218 9.87867C17.6365 13.3934 19.536 17.1924 18.3644 18.364Z\"/>","wrap":"\u003cpath d=\"M4 12H16.75C18.683 12 20.25 13.567 20.25 15.5C20.25 17.433 18.683 19 16.75 19H13\"/> \u003cpath d=\"M4 19H7\"/> \u003cpath d=\"M4 5H20\"/> \u003cpath d=\"M14.5 16.5L12 19L14.5 21.5\"/>","zap-fast":"\u003c!-- OpenAI speed picker: https://learn.chatgpt.com/docs/agent-configuration/speed --> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M11.9125 21.4125C11.5292 21.8625 11.0292 22.0958 10.4125 22.1125C9.79586 22.1291 9.29586 21.9208 8.91252 21.4875C8.53752 21.0541 8.45836 20.4541 8.67503 19.6875L9.68752 16H4.57502C4.00836 16 3.56669 15.8375 3.25002 15.5125C2.93336 15.1791 2.77502 14.7791 2.77502 14.3125C2.77502 13.8375 2.92919 13.4125 3.23752 13.0375L12.1375 2.47497C12.5209 2.02497 13.0209 1.79164 13.6375 1.77497C14.2542 1.75831 14.75 1.96664 15.125 2.39997C15.5084 2.83331 15.5917 3.43331 15.375 4.19997L14.3125 7.99998H19.425C19.9917 7.99998 20.4334 8.16664 20.75 8.49997C21.075 8.83331 21.2375 9.23748 21.2375 9.71247C21.2375 10.1791 21.0792 10.5958 20.7625 10.9625L11.9125 21.4125Z\"/>","zap-ultrafast":"\u003c!-- OpenAI speed picker: https://learn.chatgpt.com/docs/agent-configuration/speed --> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M 14.722909 2.782276 C 15.629018 1.975397 17.090618 2.813978 16.794 4.039385 L 15.694582 8.575604 H 20.796436 C 21.876545 8.575898 22.464218 9.838265 21.769091 10.664738 L 13.361455 20.649164 C 13.103345 20.955382 12.645164 20.994436 12.338727 20.736436 C 12.0324 20.478327 11.993335 20.020145 12.251345 19.713709 L 20.409709 10.0266 H 17.679273 C 17.671636 10.324396 17.571164 10.62684 17.350145 10.88952 L 8.992495 20.814218 C 8.127938 21.840873 6.468884 21 6.785105 19.6956 L 7.820618 15.4236 H 3.011673 C 1.815135 15.4236 1.163875 14.024945 1.934609 13.109673 L 10.292215 3.184975 C 11.156738 2.158807 12.815345 2.999509 12.499636 4.303582 L 11.46408 8.575604 H 14.200909 L 15.224727 4.352585 L 15.029782 4.559269 C 14.754109 4.850051 14.294618 4.862585 14.003891 4.586967 C 13.713382 4.311316 13.701709 3.852785 13.977273 3.562113 L 14.636618 2.865371 L 14.722909 2.782276 Z\"/>","zap":"\u003cpath d=\"M19.5657 9H13.5C13.2239 9 13 8.77614 13 8.5V2.40139C13 1.90668 12.3584 1.71242 12.084 2.12404L4.01823 14.2226C3.79672 14.5549 4.03491 15 4.43426 15H10.5C10.7761 15 11 15.2239 11 15.5V21.5986C11 22.0933 11.6416 22.2876 11.916 21.876L19.9818 9.77735C20.2033 9.44507 19.9651 9 19.5657 9Z\"/>","zou":"\u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M11.728 1.761L11.512 2.795L11.422 3.298L11.275 4.274L11.218 4.750L11.134 5.676L11.074 7.008L11.071 7.861L11.088 8.690L11.194 11.065L11.236 12.632L11.271 16.267L11.301 17.954L11.373 20.038L11.474 22.015L12.224 22.053L12.508 20.086L12.694 18.420L12.764 17.570L12.816 16.716L12.850 15.863L12.864 15.017L12.850 13.770L12.819 12.963L12.775 12.219L12.768 11.407L12.717 10.202L12.629 9.000L12.363 6.110L12.272 4.782L12.232 3.365L12.248 2.361L12.272 1.839Z\"/> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M9.909 2.325L9.359 2.995L9.021 3.448L8.715 3.913L8.445 4.392L8.218 4.889L8.041 5.407L7.921 5.943L7.884 6.218L7.863 6.497L7.859 6.779L7.871 7.065L7.901 7.352L7.949 7.642L8.013 7.933L8.095 8.226L8.362 8.964L8.630 9.566L8.853 9.953L9.094 10.277L9.612 10.885L9.858 10.835L9.926 10.517L9.966 10.194L9.971 9.869L9.937 9.540L9.894 9.317L9.798 8.972L9.465 8.066L9.329 7.608L9.281 7.385L9.217 6.949L9.200 6.735L9.193 6.308L9.217 5.877L9.271 5.438L9.353 4.985L9.464 4.517L9.601 4.031L9.765 3.529L9.953 3.012L10.165 2.483Z\"/> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M10.100 6.074L9.498 6.635L9.200 6.942L8.612 7.602L8.324 7.953L7.763 8.691L7.491 9.076L6.969 9.872L6.719 10.280L6.246 11.111L6.024 11.531L5.608 12.373L5.415 12.792L5.061 13.619L4.751 14.423L4.486 15.190L4.716 15.288L5.302 14.214L6.196 12.687L7.174 11.114L7.942 9.947L8.726 8.826L9.254 8.121L9.783 7.462L10.048 7.154L10.578 6.586Z\"/> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M14.152 2.607L14.459 3.818L14.548 4.238L14.612 4.621L14.657 5.130L14.654 5.433L14.626 5.722L14.528 6.163L14.413 6.488L14.244 6.850L13.914 7.430L13.721 7.805L13.559 8.163L13.372 8.673L13.249 9.150L13.177 9.595L13.096 10.804L13.320 10.916L13.515 10.718L13.699 10.506L13.873 10.282L14.115 9.927L14.409 9.419L15.010 8.246L15.440 7.479L15.666 6.991L15.752 6.751L15.821 6.512L15.872 6.276L15.904 6.041L15.918 5.809L15.913 5.580L15.891 5.357L15.852 5.138L15.799 4.925L15.650 4.515L15.457 4.121L15.227 3.734L14.378 2.503Z\"/> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M12.801 5.262L13.076 5.529L13.646 6.131L14.235 6.808L14.834 7.543L15.432 8.319L16.018 9.118L16.581 9.925L17.108 10.722L17.803 11.865L18.182 12.566L18.340 12.892L18.585 13.479L18.668 13.733L18.751 14.159L18.846 14.447L19.000 14.751L19.289 15.239L19.509 15.239L19.756 14.803L19.851 14.589L19.897 14.444L19.927 14.296L19.941 14.146L19.939 13.992L19.910 13.757L19.732 13.090L19.610 12.744L19.462 12.386L19.097 11.636L18.645 10.852L18.118 10.048L17.829 9.643L17.210 8.839L16.544 8.054L15.846 7.306L15.129 6.609L14.406 5.979L13.695 5.432L13.349 5.194L13.011 4.982Z\"/> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M7.417 19.818L7.613 19.543L8.030 19.009L8.698 18.241L9.627 17.270L11.612 15.281L12.505 14.328L11.631 14.506L11.968 14.914L12.330 15.319L12.714 15.715L13.116 16.099L13.532 16.467L14.171 16.983L14.600 17.299L15.231 17.728L16.198 18.315L16.560 17.901L15.848 17.024L15.176 16.264L14.451 15.491L13.174 14.171L12.679 13.633L11.495 13.432L10.447 14.581L9.842 15.279L9.227 16.053L8.826 16.608L8.442 17.192L8.259 17.493L7.914 18.112L7.605 18.747L7.466 19.069L7.221 19.720Z\"/> \u003cpath fill=\"currentColor\" stroke=\"none\" d=\"M8.613 21.197L10.861 19.329L12.390 17.960L11.623 18.023L11.889 18.393L12.333 18.938L12.654 19.289L12.992 19.626L13.342 19.945L13.698 20.243L14.056 20.519L14.408 20.772L14.915 21.103L15.374 21.378L15.572 21.180L15.178 20.559L14.687 19.880L14.131 19.178L12.987 17.808L12.611 17.326L11.610 17.048L11.050 17.533L10.626 17.940L10.208 18.391L9.936 18.717L9.540 19.244L9.161 19.814L8.796 20.421L8.441 21.059Z\"/>"}
