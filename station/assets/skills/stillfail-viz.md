---
name: stillfail-viz
description: Create inline native widgets (.mbui files), sandboxed Wasm mini-programs (.wasm), charts, comparisons or interactive diagrams in still.fail chats. Use when a visual or interactive widget explains better than prose; Slack receives an attached file.
---

# Inline visualizations (`.mbui` & `.wasm`)

- Make one only when people need to see or explore something in the chat and it explains better than words. A table
  someone asks for is a Markdown table; a static structure that labeled nodes and edges explain fully is a Mermaid code
  fence (it draws natively in still.fail's colours without a file). Use a `.mbui` widget or `.wasm` mini-program for
  charts, metrics, comparisons, interactive calculators/simulators, tabs/toggles, checklists and follow-up actions.
- A `.mbui` file is still.fail's native widget format (the file extension `.mbui`, kept for compatibility).
- Prefer `.mbui` / `.wasm` over `.html`: `.mbui` and `.wasm` widgets are drawn natively by the still.fail app (pure Pion
  on Invar: its views, still.fail's components, signals, the GPU canvas) with zero WebView overhead, synchronous layout
  height on the very first frame, 120 fps scrolling, automatic light/dark theme tokens, and direct rendering in
  chat-to-image exports.
- A request for a site, an app page or a change to a project is not an inline widget: build that in the project.

## Post

Write a `.mbui` JSON file (or a `.wasm` binary mini-program) in the session workspace, e.g. `release.mbui` or
`sim.wasm`. Attach with `chat_post(files=["/abs/path/release.mbui"])` and put `[Release](release.mbui)` on its own line
in the text. Every still.fail app (desktop, iOS, Android, web) draws it inline in the message and supports full-screen
expansion. Say its point around the link in a sentence or two: notifications and chat lists show only your words. Don't
repeat its data in the text. In Slack, attach the file and omit the Markdown link; say what the figure shows for people
staying in Slack.

## `.mbui` Widget Schema

A `.mbui` file is a UTF-8 JSON object with optional initial `state` and a `body` array of declarative widget nodes:

```json
{
  "title": "0.1.9102 发版概览",
  "subtitle": "双平台安装包与回归状态",
  "state": {
    "canary_only": true
  },
  "body": [
    {
      "type": "grid",
      "cols": 3,
      "children": [
        { "type": "stat", "label": "首帧耗时", "value": "0.4", "unit": "ms", "delta": "↓ 98%", "tone": "green", "spark": [18, 15, 9, 4, 1, 0.4] },
        { "type": "stat", "label": "WebView 进程", "value": "0", "unit": "个", "delta": "纯原生渲染", "tone": "blue" },
        { "type": "stat", "label": "滚动帧率", "value": "120", "unit": "fps", "delta": "零异步高度跳变", "tone": "green" }
      ]
    },
    {
      "type": "tabs",
      "id": "main_tab",
      "items": [
        {
          "id": "charts",
          "label": "概览图表",
          "body": [
            {
              "type": "chart",
              "chart": "bar",
              "title": "各阶段耗时对比 (ms)",
              "unit": "ms",
              "height": 180,
              "labels": ["解析", "首帧布局", "主题切换", "长图导出"],
              "series": [
                { "name": "原生组件", "values": [0.2, 0.4, 0.1, 1.2], "tone": "green" },
                { "name": "HTML WebView", "values": [14.0, 48.0, 18.0, 95.0], "tone": "yellow" }
              ]
            }
          ]
        },
        {
          "id": "checklist",
          "label": "发版检查单",
          "body": [
            { "type": "switch", "key": "canary_only", "label": "仅向 Canary 渠道灰度推送", "note": "开启后首日限流 10% 设备" },
            {
              "type": "row",
              "children": [
                { "type": "button", "label": "生成灰度发布指令", "variant": "primary", "follow_up": "按 canary_only={canary_only} 生成 0.1.9102 发布指令" }
              ]
            }
          ]
        }
      ]
    }
  ]
}
```

### Node types

#### Layout & containers
- `column` / `widget`: vertical stack (`gap` in px, default 10; `children` / `body`).
- `row` / `controls`: horizontal row (`gap` in px, default 8; `wrap`: `true` by default; `align`: `"center"` or `"top"`; `children`).
- `grid`: responsive multi-column grid (`cols`: 1–4, default 2; stacks into one column on narrow screens < 480 pt; `gap`; `children`).
- `card`: surface container (`title`, `subtitle`, `badge`, `tone`, optional `source`, `observedAt`/`observed_at`, `children`). A top-level card is the widget's one surface: its stats, controls, key-values, tables and charts stand flat on it. Never put a card in a card (an inner one draws as a flat section). Top-level `.mbui` also accepts `source` and `observedAt`/`observed_at` (ISO-8601 formatted in viewer local timezone).
- `divider` / `sep`: thin horizontal rule.

#### Text, status & badges
- `h1`, `h2`, `text`: text block (`text` / `value`, `muted`: bool, `small`: bool, `mono`: bool, `bold`: bool, `tone`).
- `badge`: pill badge (`text` / `label`, `tone`: `"green"`, `"red"`, `"yellow"`, `"blue"`, `"purple"`, `"orange"`).
- `dot` / `status`: coloured status dot + label (`text` / `label`, `tone`: same tones or `"off"`).
- `callout`: highlighted note (`title`, `text`, `tone`).
- `code`: monospace code block (`text` / `code`, `lang`).

#### Metrics, tables & flows
- `stat`: metric card (`label`, `value`, `unit`, `delta` string or `{ "value", "direction": "up"|"down"|"flat", "good": true|false }`, `tone`, optional inline `spark`: `[numbers]`). Show 2–4 in a `grid` near the top when key numbers answer the question.
- `kv`: key-value list (`items`: `[{"label", "value", "mono", "tone", "badge"}]`).
- `table`: framed data table (`columns` / `headers`: strings or `[{"label", "align"}]`, `align`: `["left"|"right"|"center"]`, `rows`: `[[cells]]`, `sm`: bool). Numeric columns auto right-align with tabular numerals when `align` is omitted. Each cell can be a string/number or an object `{"text", "tone", "mono", "bold", "badge", "spark": [...]}`.
- `flow`: step pipeline (`nodes`: `[{"title", "body", "active": bool, "tone"}]`) with arrows between steps, wrapping cleanly on narrow screens.
- `progress`: progress bar (`label`, `value`, `max` default 100, `value_text`, `tone`; `value`/`max` accept expressions).
- `diff`: inline text comparison (`label`/`title`, `segments`: `[{"kind": "same"|"add"|"del", "text"}]` or `before` + `after` auto word-level diff, `legend` default `true`).
- `range_bar` / `timeline`: shared-scale horizontal interval lanes (`title`/`label`, `min`, `max`, `unit`, optional `ticks`, `lanes`: `[{"label", "start", "end", "value_text", "tone"}]`, `overlap`: `{"start", "end", "label"}` or `highlight_overlap` default `true`).
- `link`: clickable external link (`url`/`href` strictly `https://`, `label`/`title`, `detail`/`subtitle`). Non-HTTPS URLs degrade safely to non-clickable text.

#### Native charts & vector graphics
- `chart`: native vector chart with smart Y-axis baseline tightening (when positive & `lo/hi > 0.65`), `K`/`M` compact Y ticks, horizontal dashed gridlines, display-width X-axis anti-overlap striding (CJK 2×), and live expression reactivity:
  - `"chart"`: `"bar"` / `"column"` (single-series highlights peak bar; `"stacked": true` optional), `"line"` (Fritsch-Carlson monotone cubic spline + end-point ring), `"area"` (spline + soft gradient wash), `"hbar"` (`"max"` optional), `"donut"` / `"pie"` (true vector arcs; `"center"` / `"center_value"` optional), `"scatter"` (coordinate circles).
  - `"title"`, `"subtitle"`, `"unit"`, `"height"` (default 180), `"min"`, `"max"`, `"reference"`, `"reference_label"`, `"legend"`, `"grid"`.
  - Data formats:
    - Single series: `"labels": ["A", "B"], "values": [10, 20]` (values may be `{expr}` strings)
    - Multi-series (`bar`, `line`, `area`): `"labels": […], "series": [{"name": "S1", "values": […], "tone": "blue"}]`
    - Ranked / proportional items (`hbar`, `donut`, `pie`): `"items": [{"label": "A", "value": 42, "tone": "green", "note": "42%"}]`
    - Scatter (`scatter`): `"series": [{"name": "S1", "tone": "blue", "points": [[x, y]]}]`
- `spark`: compact sparkline (`"values": [1, 4, 2, 8]`, `"tone"`, `"width"`, `"height"`).
- `svg`: structured vector canvas (`"viewBox"`, `"width"`, `"height"`, `"shapes"` max 64: `rect`/`circle`/`ellipse`/`line`/`polyline`/`polygon`/`path` using theme tokens `accent`/`ink`/`muted`/`surface`/`ok`/`warn`/`danger` or `#hex`/`rgba`, plus `"texts"`: `[{"x", "y", "text", "anchor", "size", "tone", "weight"}]` drawn with crisp native fonts), or raw `"svg"` / `"xml"` markup.

#### Interactive controls, expressions & guardrails
- `tabs`: interactive pill tabs (`"id"`, optional `"state_key"`, `"active"`, `"items": [{"id", "label", "badge", "body": […]}]`).
- `segmented`: pure state switcher (`"key"`, optional `"label"`, `"options"`/`"items"` strings or `[{"id", "label"}]`, `"value"`) without tab panels.
- `slider`: continuous/stepped numeric slider (`"key"`, `"label"`, `"min"` default 0, `"max"` default 100, `"step"` > 0 default 1, `"value"`, `"unit"`, `"disabled"`). Instant local reactivity, 160 ms debounced persistence, immediate flush on release.
- `stepper`: compact `-` / value / `+` numeric control (`"key"`, `"label"`, `"min"`, `"max"`, `"step"` default 1, `"value"`, `"unit"`, `"disabled"`).
- `details` / `collapse`: expandable section (`"id"`, `"title"`, `"subtitle"`, `"open": bool`, `"body": […]`).
- `switch` / `toggle`: boolean toggle row (`"key"`, `"label"`, `"note"`, `"value"`, `"disabled"`).
- `check` / `checkbox`: real checkbox row (`"key"`, `"label"`, `"note"`, `"value"`, `"disabled"`).
- `button` / `action`: interactive button (`"label"`, `"variant"`: `"primary"` | `"secondary"` | `"ghost"`, `"set"`: `{"key": value}`, `"inc"`: `"key"`, `"by"`, `"min"`, `"max"`, `"toggle"`, `"openUrl"` strictly `https://`, `"wasm_call"`, `"follow_up"`).
- Conditional visibility on any node: `"when": "key"`, `"when": "!key"`, `"when": "key==val"`, `"when": "key!=val"`, or `{"key": "k", "eq": "v"}`.
- Safe expressions & interpolation: `{expr}` / `${expr}` checks exact `state` key match first (preserving `-`/`.` keys), supports `{{`/`}}` literal brace escapes, and evaluates `+ - * / ()`, unary `+/-`, `round(x[,d])`, `floor`, `ceil`, `abs`, `min`, `max` with clean float formatting (`0.1 + 0.2 -> 0.3`) and safe div-by-zero fallback. Works in text, `stat.value`, `progress`, `chart`, and `follow_up`.
- Guardrails (checked by `chat_post` and client): tree depth <= 24, nodes <= 500, `state` <= 128 keys & <= 16 KiB, `link.url`/`button.openUrl` must be `https://`, `slider` requires `min < max` (unset bounds are 0 and 100) and `step > 0`, `stepper` `min <= max`, `svg.shapes` and `svg.texts` <= 64 each, `range_bar` lanes <= 64; a container's `items`/`options` count as nodes. Braces round anything that is not a state key or an arithmetic expression (code, CSS) stay as written.

## Sandboxed Wasm 1.0 Mini-Programs (`.wasm` & `"wasm"`)

When a widget needs custom computation (simulations, live aggregations, pricing/capacity calculators, or dynamic view
generation), use the built-in sandboxed Wasm runtime (`pion/wasm_vm`: Wasm 1.0 with sign-extension, saturating
conversions and bulk memory, each module validated before it runs):
- **Cross-platform & iOS-ready**: interpreted in pure Pion (0 ms during list scrolling/animations) with zero JIT
  requirement.
- **Deterministic sandbox**:
  - Capability-based host function allowlist (the host functions below, imported from module `mbui`, kept for
    compatibility, `env` or `spectest`, each `(module, name)` under one signature; any other function import, WASI, filesystem or network, is rejected at
    instantiation). An imported memory, table or global (a
    linker's `env.memory`, `__stack_pointer`, `__indirect_function_table`) is given empty by the sandbox.
  - Per-invocation instruction gas metering (`"gas_limit"`, default `1,000,000` instructions per event) that traps
    infinite loops without blocking the UI thread.
  - Hard linear memory cap (`64` pages = `4 MiB`) and call stack depth limit (`256`).
- **Two ways to package**:
  1. **Embedded controller in `.mbui`**: add `"wasm": "<base64-encoded .wasm>"` (or `"wasm_hex"`) to your `.mbui` JSON.
     Buttons can invoke any exported function via `"wasm_call": "fn_name"` (with optional `"args": [...]` and `"into": "state_key"`),
     and state changes automatically invoke exported `mbui_event` or `mbui_update`.
  2. **Standalone `.wasm` file**: attach `app.wasm` and link `[Title](app.wasm)`. On load, `mbui_init()` runs and emits
     the initial `.mbui` JSON tree via `mbui.set_tree(ptr, len)` (or returns a `(ptr << 32) | len` `i64` slice; a function returns one value at most, so not a `(ptr, len)` pair).
- **Host imports (`"mbui"` or `"env"` module)**:
  - `state_get_i32(key_ptr: i32, key_len: i32, fallback: i32) -> i32`
  - `state_set_i32(key_ptr: i32, key_len: i32, val: i32)`
  - `state_get_f64(key_ptr: i32, key_len: i32, fallback: f64) -> f64`
  - `state_set_f64(key_ptr: i32, key_len: i32, val: f64)`
  - `state_get_str(key_ptr: i32, key_len: i32, dst_ptr: i32, dst_cap: i32) -> i32`
  - `state_set_str(key_ptr: i32, key_len: i32, val_ptr: i32, val_len: i32)`
  - `set_tree(json_ptr: i32, json_len: i32)`: update the widget's `.mbui` JSON tree.
  - `set_state(json_ptr: i32, json_len: i32)`: merge a JSON object into reactive `state`.
  - `follow_up(text_ptr: i32, text_len: i32)`: draft a follow-up message in the chat composer.
  - `input_len() -> i32` and `input_copy(dst_ptr: i32, max_len: i32) -> i32`: read the JSON event payload passed to `mbui_init` / `mbui_event`.

## Design rules

- Choose the smallest composition that answers: one dominant visual, controls only when useful, no filler panels.
- Grey by default. Use `tone` (`green`, `red`, `yellow`, `blue`, `purple`, `orange`) only for status, deltas, anomalies or series distinction.
- Never nest a `card` inside a `card`; group related stats, controls and charts in one top-level `card`.

## Legacy HTML fallback (`.html`)

Only when a visualization requires custom D3 force layouts or custom Canvas scripting that `.mbui` nodes cannot express,
you may attach an HTML fragment (`.html`) instead. Keep fragments under 1 MB with no `<!doctype>`/`<html>`, using
still.fail's CSS tokens (`--foreground`, `--muted-foreground`, `--border`, `--viz-series-1…6`) and `window.openai`
(`openai.widgetState`, `openai.setWidgetState`, `openai.sendFollowUpMessage`). For everything else, use `.mbui`.
