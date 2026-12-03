// Six basic color dot labels (red, orange, yellow, green, blue, purple) and reusable swatch-bar controls:
// - `MenuSwatch` for horizontal color dot rows inside popover menus, bottom sheets, and filter panels
// - `chat_color_dot_node` for the compact circular indicator dot on rows, cards, and filter pills
// - `color_dot_strip_node` for interactive Finder-style circular dot pickers (desktop & touch)

///|
/// One circular color swatch inside a menu swatch-bar item (`MenuItem.swatches`) or `color_dot_strip_node`.
pub(all) struct MenuSwatch {
  key : String
  label : String
  color_light : Int64
  color_dark : Int64
  chosen : Bool
  select : () -> Unit
}

///|
/// The six canonical chat color dot keys, in display order.
// kept across runs: a table, never written
pub let chat_color_keys : Array[String] = ["red", "orange", "yellow", "green", "blue", "purple"]

///|
/// Light/dark calibrated RGBA colors for a canonical color dot key (`None` when unknown).
pub fn chat_color_pair(key : String) -> (Int64, Int64)? {
  match key {
    "red" => Some((0xE5484DFFL, 0xF25F5CFFL))
    "orange" => Some((0xF07828FFL, 0xFA8B3BFFL))
    "yellow" => Some((0xD4960AFFL, 0xE5AD18FFL))
    "green" => Some((0x2EA043FFL, 0x3FB950FFL))
    "blue" => Some((0x2F7CF6FFL, 0x4589FFFFL))
    "purple" => Some((0x8E5CE6FFL, 0xA678F5FFL))
    _ => None
  }
}

///|
/// High-contrast checkmark ink over a filled swatch disc (always >= 3.0:1 against `ground`).
fn swatch_check_ink(ground : Int64) -> Int64 {
  if @ui.contrast_ratio(0xFFFFFFFFL, ground) >= 3.0 {
    0xFFFFFFFFL
  } else {
    0x18181BFFL
  }
}

///|
/// Calibrated RGBA color of a chat color dot key for the active appearance (or explicit `dark`).
pub fn chat_color_ink(key : String, dark? : Bool) -> Int64? {
  let is_dark = match dark {
    Some(d) => d
    None => theme().dark
  }
  match chat_color_pair(key) {
    Some((l, d)) => Some(if is_dark { d } else { l })
    None => None
  }
}

///|
/// Compact circular color dot indicator (`size × size`) with a crisp subtle hairline rim so every color
/// (including yellow/orange) stands cleanly off light warm paper and dark glass surfaces.
#callsite(autofill(loc))
pub fn chat_color_dot_node(
  parent : @view.View,
  color : () -> String,
  size? : Double = 8.0,
  loc~ : SourceLoc,
) -> Unit {
  parent.box(made_for=loc, fn(dot) {
    dot
    .width(Is(Some(size)))
    .height(Is(Some(size)))
    .shrink(Is(0.0))
    .radius(Is(1.0e6))
    .ground(By(fn() { chat_color_ink(color()).unwrap_or(0L) }))
    .edge(By(fn() {
      let t = theme()
      (0.5, if t.dark { alpha(0xFFFFFFFFL, 0.16) } else { alpha(t.p.text, 0.14) })
    }))
    |> ignore
  })
  |> ignore
}

///|
/// Look up the live swatch matching `key` in `swatches`, returning a silent fallback if removed mid-update.
fn swatch_by_key(swatches : Array[MenuSwatch], key : String) -> MenuSwatch {
  for s in swatches {
    if s.key == key {
      return s
    }
  }
  { key, label: "", color_light: 0L, color_dark: 0L, chosen: false, select: fn() {  } }
}

///|
/// Horizontal Finder-style row of interactive circular color dots (`swatches()`):
/// each dot has a centered visual circle (`20pt` keyboard/mouse, `24pt` touch) inside an accessible `@headless.toggle`
/// hit target sized to `@ui.room_least()` (`28pt` app desktop / `36pt` lib / `44pt` touch) so every press target
/// passes `Tester::audit()` with zero overlap and zero corner-ladder faults.
/// When `on_pick` is provided, clicking a swatch forwards it to `on_pick(sw)` (menus/sheets close then invoke);
/// otherwise it calls `(sw.select)()` directly (live filter panels stay open).
#callsite(autofill(loc))
pub fn color_dot_strip_node(
  parent : @view.View,
  swatches : () -> Array[MenuSwatch],
  on_pick? : (MenuSwatch) -> Unit,
  loc~ : SourceLoc,
) -> Unit {
  parent.box(made_for=loc, fn(row) {
    let cell = fn() { @ui.room_least() }
    let gap = fn() { if cell() <= 30.0 { 4.0 } else { 0.0 } }
    let dot_sz = fn() { if theme().touch { 24.0 } else { 20.0 } }
    let check_sz = if @signals.untracked(theme).touch { 13.0 } else { 11.0 }
    row
    .row(Is(true))
    .gap(By(gap))
    .lines_up(Is(Some(Middle)))
    .lies_along(Is(Start))
    |> ignore
    row.each(
      fn() { swatches().map(fn(s) { s.key }) },
      fn(k) { k },
      at_once=true,
      fn(slot, ksig) {
        let key = ksig.untracked()
        let cur = fn() { swatch_by_key(swatches(), key) }
        let chosen = fn() { cur().chosen }
        @headless.toggle(
          made_for=loc,
          slot,
          Button,
          fn() { cur().label },
          chosen,
          fn(_) {
            let sw = @signals.untracked(cur)
            match on_pick {
              Some(f) => f(sw)
              None => (sw.select)()
            }
          },
          fn(btn, b) {
            btn
            .width(By(fn() { Some(cell()) }))
            .height(By(fn() { Some(cell()) }))
            .lines_up(Is(Some(Middle)))
            .lies_along(Is(Middle))
            .focus_ring_theme()
            |> ignore
            btn.box(made_for=loc, fn(d) {
              d
              .width(By(fn() { Some(dot_sz()) }))
              .height(By(fn() { Some(dot_sz()) }))
              .radius(Is(1.0e6))
              .lines_up(Is(Some(Middle)))
              .lies_along(Is(Middle))
              .ground(By(fn() {
                let s = cur()
                if theme().dark { s.color_dark } else { s.color_light }
              }))
              .edge(By(fn() {
                let t = theme()
                if b.hovered() || b.pressed() || b.focus_shown() {
                  (2.0, alpha(t.p.text, 0.34))
                } else if chosen() {
                  (1.5, alpha(t.p.text, 0.28))
                } else {
                  (0.5, if t.dark { alpha(0xFFFFFFFFL, 0.16) } else { alpha(t.p.text, 0.14) })
                }
              }))
              |> ignore
              d.show(chosen, at_once=true, fn(c) {
                icon_node(
                  c,
                  "check",
                  check_sz,
                  By(fn() {
                    let s = cur()
                    swatch_check_ink(if theme().dark { s.color_dark } else { s.color_light })
                  }),
                )
                |> ignore
              })
            })
            |> ignore
          },
        )
        |> ignore
      },
    )
  })
  |> ignore
}

///|
/// Non-interactive swatch strip preview used while sliding menu levels (`menu_leaving_level_node`).
#callsite(autofill(loc))
fn menu_swatches_preview_node(
  parent : @view.View,
  swatches : Array[MenuSwatch],
  reach : Double,
  loc~ : SourceLoc,
) -> Unit {
  parent.box(made_for=loc, fn(wrap) {
    let cell = @ui.room_least()
    let gap = if cell <= 30.0 { 4.0 } else { 0.0 }
    let dot_sz = if @signals.untracked(theme).touch { 24.0 } else { 20.0 }
    let check_sz = if @signals.untracked(theme).touch { 13.0 } else { 11.0 }
    wrap.padding(Is((text_in + reach, 2.0, text_in + reach, 2.0))) |> ignore
    wrap.box(fn(row) {
      row.row(Is(true)).gap(Is(gap)).lines_up(Is(Some(Middle))) |> ignore
      for s in swatches {
        row.box(fn(slot) {
          slot.width(Is(Some(cell))).height(Is(Some(cell))).lines_up(Is(Some(Middle))).lies_along(Is(Middle)) |> ignore
          slot.box(fn(d) {
            d
            .width(Is(Some(dot_sz)))
            .height(Is(Some(dot_sz)))
            .radius(Is(1.0e6))
            .lines_up(Is(Some(Middle)))
            .lies_along(Is(Middle))
            .ground(By(fn() { if theme().dark { s.color_dark } else { s.color_light } }))
            |> ignore
            if s.chosen {
              icon_node(
                d,
                "check",
                check_sz,
                By(fn() { swatch_check_ink(if theme().dark { s.color_dark } else { s.color_light }) }),
              )
              |> ignore
            }
          })
          |> ignore
        })
        |> ignore
      }
    })
    |> ignore
  })
  |> ignore
}

///|
/// Interactive swatch-bar row inside a desktop/popover menu (`menu_node.mbt`).
#callsite(autofill(loc))
fn menu_swatches_node(
  parent : @view.View,
  item : () -> MenuItem,
  reach : Double,
  pick : (MenuSwatch) -> Unit,
  loc~ : SourceLoc,
) -> Unit {
  parent.box(made_for=loc, fn(wrap) {
    wrap.padding(Is((text_in + reach, 2.0, text_in + reach, 2.0))) |> ignore
    color_dot_strip_node(wrap, fn() { item().swatches }, on_pick=pick, loc~)
  })
  |> ignore
}

///|
/// Interactive swatch-bar row inside a small-screen bottom sheet (`sheet_shows_node.mbt`).
#callsite(autofill(loc))
fn sheet_swatches_node(
  parent : @view.View,
  item : () -> MenuItem,
  pick : (MenuSwatch) -> Unit,
  loc~ : SourceLoc,
) -> Unit {
  parent.box(made_for=loc, fn(wrap) {
    wrap
    .width_share(Is(1.0))
    .padding(Is((sheet_row_sides + sheet_panel_sides, 4.0, sheet_row_sides + sheet_panel_sides, 4.0)))
    .lines_up(Is(Some(Middle)))
    |> ignore
    color_dot_strip_node(wrap, fn() { item().swatches }, on_pick=pick, loc~)
  })
  |> ignore
}
