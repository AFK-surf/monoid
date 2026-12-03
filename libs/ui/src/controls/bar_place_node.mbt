// A place of a bottom bar (or of its panel's rows) in its slot, as a node of the window's tree: its icon (28) in the
// idle ink, the lit one over it as far as it is lit as each frame is drawn (two pictures, one each colour, rather than
// one more of each colour on its way between them), its dot at the icon's top right; read out as a tab of the bar by
// its name. Never pressed itself: a finger on the bar is what holds it's (its glass: a slide, a hold, its panel).

///|
/// Tab bar label style (10 pt medium, 12 pt line height, fixed points via `words_as_said` like iOS UITabBar).
pub let bar_place_label_look : @view.WordsLook = {
  size: 10.0,
  weight: 500,
  line: 12.0,
  wrap: false,
  tracking: @view.letters_own,
  balance: false,
  max_lines: 1,
}

///|
/// Linearly blends two 0xRRGGBBAAL colors by `t` in `[0, 1]` (used so tab bar labels animate ink smoothly with a
/// single text node, avoiding stacked duplicate text during crossfades).
fn bar_blend_ink(a : Int64, b : Int64, t : Double) -> Int64 {
  let u = if t < 0.0 { 0.0 } else if t > 1.0 { 1.0 } else { t }
  let ch = fn(shift : Int) -> Int64 {
    let x = ((a >> shift) & 0xFFL).to_double()
    let y = ((b >> shift) & 0xFFL).to_double()
    (x + (y - x) * u).round().to_int64() & 0xFFL
  }
  (ch(24) << 24) | (ch(16) << 16) | (ch(8) << 8) | ch(0)
}

///|
/// Place `at` (a box its slot's size) of icon `icon` (the stations' glyph of `glance`, where it is given), lit as far as
/// `lit` says as node `n` is drawn, its dot `dot` (0: none), read out as a tab called `said`. When `label` is provided
/// and non-empty, draws a 22 pt icon stacked above a 10 pt medium caption label (matching iOS native `UITabBar`).
#callsite(autofill(loc))
pub fn bar_place_node(
  at : @view.View,
  icon : String,
  glance : (() -> GlyphCounts)?,
  lit : (@view.View) -> Double,
  dot : () -> Int64,
  said : () -> String,
  label? : () -> String = fn() { "" },
  loc~ : SourceLoc,
) -> Unit {
  let idle_ink = fn() { if theme().dark { 0xD1D5DBFFL } else { 0x6B7280FFL } }
  let lit_ink = fn() { if theme().dark { 0xFFFFFFFFL } else { 0x111827FFL } }
  let has_label = label() != ""
  let icon_size = if has_label { 22.0 } else { 28.0 }
  at
  .made_for(loc)
  .lines_up(Is(Some(Middle)))
  .lies_along(Is(Middle))
  .says(By(fn() { Some(@view.said(Tab, label=said())) }))
  |> ignore
  if has_label {
    at.gap(Is(2.0)) |> ignore
  }
  let picture = fn(parent : @view.View, color : () -> Int64) {
    match glance {
      Some(g) => station_glyph_node(parent, g, icon_size, color, fn() { theme().p.red }) |> ignore
      None => icon_node(parent, icon, icon_size, By(color)) |> ignore
    }
  }
  let add_icon_layers = fn(host : @view.View) {
    // (the idle one gone once nearly lit, the lit one as opaque as it is lit, gone once nearly dim)
    host.box(fn(face) {
      face.over(Is(true)).lines_up(Is(Some(Middle))).lies_along(Is(Middle)) |> ignore
      face.alpha(By(fn() { if lit(face) < 0.999 { 1.0 } else { 0.0 } })) |> ignore
      picture(face, idle_ink)
    })
    |> ignore
    host.box(fn(over) {
      over.over(Is(true)).lines_up(Is(Some(Middle))).lies_along(Is(Middle)) |> ignore
      over.alpha(
        By(fn() {
          let v = lit(over)
          if v > 0.001 {
            v
          } else {
            0.0
          }
        }),
      )
      |> ignore
      picture(over, lit_ink)
    })
    |> ignore
  }
  if has_label {
    at.box(fn(icon_host) {
      icon_host.width(Is(Some(icon_size))).height(Is(Some(icon_size))) |> ignore
      add_icon_layers(icon_host)
    })
    |> ignore
    at.box(words_as_said=true, fn(w) {
      w
      .words(By(label))
      .words_look(Is(bar_place_label_look))
      .ink(By(fn() { bar_blend_ink(idle_ink(), lit_ink(), lit(w)) }))
      |> ignore
    })
    |> ignore
  } else {
    add_icon_layers(at)
  }
  at.box(fn(d) {
    d.over(Is(true)).lines_up(Is(Some(Middle))).lies_along(Is(Middle)) |> ignore
    d.show(at_once=true, fn() { dot() != 0L }, fn(mark) {
      mark
      .width(Is(Some(7.0)))
      .height(Is(Some(7.0)))
      .radius(Is(3.5))
      .ground(By(dot))
      .offset(Is((13.5, -12.5)))
      |> ignore
    })
  })
  |> ignore
}
