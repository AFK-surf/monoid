// A station's machine as a list shows it (station_net_node.mbt): a figure in its level's ink, the network line in both
// looks (its speeds under the rest where the line has not the room; a made-up one while none is read), and a card of
// the list (its mark and chevron on its first line, what is said of it from where its name starts, pressed open).

///|
/// A window with keyboard and mouse holding what `make` makes in a box `w` wide, the system's words at `scale`, what
/// its round trip is called said as the app's Chinese says it.
fn net_case(make : (@view.View) -> Unit, w? : Double = 360.0, scale? : Double = 1.0) -> @ui.Tester {
  @sf.presenters_reset()
  @sf.set_words(fn(key, args) {
    match key {
      "android-settings.stations.rtt" => "当前延迟 "
      "web-pages.stations.latency" => "当前延迟 " + args.get(0).map(fn(a) { a.1 }).unwrap_or("")
      _ => key
    }
  })
  let t = @ui.Tester::new(fn(_c) {  }, w=600.0, h=400.0, platform=0)
  t.check_looks(false)
  t.set_font_scale(scale)
  @ui.set_view_app(fn(root) {
    root.box(fn(b) {
      b.width(Is(Some(w))) |> ignore
      make(b)
    })
    |> ignore
  })
  t.draw()
  t
}

///|
/// A connection as the core says it: relayed, some packets lost, its round trip running high.
let net_said : Json = Json::object({
  "path": "中继",
  "loss": { "text": "3%", "level": "amber" },
  "rtt": { "text": "420 ms", "level": "red" },
  "up": "1.2 KB/s",
  "down": "36 KB/s",
})

///|
test "a figure's ink is its level's: the warning's for amber, the danger's for red, the words' else" {
  let base = @ui.text_style(size=Meta, color=Fg)
  assert_eq(level_figure_style("ok", base).base.color, base.base.color)
  assert_eq(level_figure_style("amber", base).base.color, Some(WarnInk))
  assert_eq(level_figure_style("red", base).base.color, Some(Danger))
}

///|
test "a card's network line: how it goes and its figures on the left, ↑ and ↓ on the right of one line" {
  let t = net_case(fn(b) { station_net_line_node(b, fn() { Some(net_said) }) })
  for w in ["中继", "3%", "420 ms", "↑", "1.2 KB/s", "↓", "36 KB/s"] {
    assert_true(t.rect_of(w) is Some(_), msg=w)
  }
  let (px, py, _, ph) = t.rect_of("中继").unwrap()
  let (ux, uy, _, uh) = t.rect_of("↑").unwrap()
  assert_true(ux > px, msg="↑ right of how it goes")
  assert_eq(py + ph / 2.0, uy + uh / 2.0)
  assert_eq(t.audit(), [])
}

///|
test "a network line short of room puts its speeds under the rest, the figures whole, in either look" {
  for each in [(Card, "Card"), (Peek, "Peek"), (Page, "Page")] {
    let (look, name) = each
    let t = net_case(fn(b) { station_net_line_node(b, fn() { Some(net_said) }, look~) }, w=170.0)
    let (_, py, _, ph) = t.rect_of("中继").unwrap()
    let (_, uy, _, _) = t.rect_of("↑").unwrap()
    assert_true(uy >= py + ph, msg="\{name}: ↑ at \{uy}, the path's line ends at \{py + ph}")
    assert_true(t.rect_of("420 ms") is Some(_), msg=name)
    assert_true(t.rect_of("36 KB/s") is Some(_), msg=name)
  }
}

///|
test "where the station's traffic leaves follows its round trip on the left, whole, in every look; none said, nothing" {
  for each in [(Card, "Card"), (Peek, "Peek"), (Page, "Page")] {
    let (look, name) = each
    let t = net_case(fn(b) { station_net_line_node(b, fn() { Some(net_said) }, look~, egress=fn() { "出口 阿拉伯联合酋长国" }) }, w=560.0)
    let (rx, ry, rw, rh) = t.rect_of("420 ms").unwrap()
    let (ex, ey, _, eh) = t.rect_of("出口 阿拉伯联合酋长国").unwrap()
    assert_true(ex > rx + rw, msg="\{name}: after its round trip")
    assert_eq(ey + eh / 2.0, ry + rh / 2.0, msg=name)
    let (ux, _, _, _) = t.rect_of("↑").unwrap()
    assert_true(ux > ex, msg="\{name}: the speeds still right of it")
    assert_eq(t.audit(), [], msg=name)
    let none = net_case(fn(b) { station_net_line_node(b, fn() { Some(net_said) }, look~) })
    assert_eq(none.words().filter(fn(w) { w.0 == "·" }).length(), 1, msg="\{name}: one dot, before its round trip")
  }
  // (short of room, the speeds go under and it stays whole)
  let t = net_case(fn(b) { station_net_line_node(b, fn() { Some(net_said) }, egress=fn() { "出口 美国" }) }, w=200.0)
  assert_true(t.rect_of("出口 美国") is Some(_))
  assert_eq(t.audit(), [])
}

///|
test "a network line not read yet is the made-up one, as tall as a real one" {
  let real = net_case(fn(b) { station_net_line_node(b, fn() { Some(net_said) }, look=Peek) })
  let (_, _, _, rh) = real.rect_of("中继").unwrap()
  let t = net_case(fn(b) { station_net_line_node(b, fn() { None }, look=Peek) })
  let (_, _, _, sh) = t.rect_of("直连").unwrap()
  assert_eq(rh, sh)
  assert_true(t.rect_of("0 ms") is Some(_))
  assert_true(t.rect_of("0.0 KB/s") is Some(_))
}

///|
test "a machine's card: its mark and chevron on its name's line, what is said of it from where its name starts, pressed open" {
  let pressed = @signals.signal(0)
  let t = net_case(fn(b) {
    summary_mark_card_node(
      b,
      fn(m) { @sf.icon_node(m, "server", summary_mark_side, By(fn() { @sf.theme().p.text })) |> ignore },
      fn() { "studio" },
      fn() { "3 个会话在跑 · 2 个任务排队，还有一个很长的说明，要折到第二行才放得下" },
      fn() { pressed.set(pressed.get() + 1) },
      tag=fn() { "本机" },
    )
  })
  let (nx, ny, _, nh) = t.rect_of("studio").unwrap()
  let (sx, sy, _, _) = t.rect_of("3 个会话在跑 · 2 个任务排队，还有一个很长的说明，要折到第二行才放得下").unwrap()
  assert_eq(sx, nx)
  assert_true(sy >= ny + nh)
  assert_true(t.rect_of("本机") is Some(_))
  t.tap(nx + 2.0, ny + nh / 2.0)
  t.run_for(@ui.move_most_ms)
  assert_eq(pressed.get(), 1)
  assert_eq(t.audit(), [])
}

///|
/// A connection relayed through a relay of the workspace's own, named by its whole address.
let net_long_said : Json = Json::object({
  "path": "中继 relay.pvg-office-4.monoid-afk.dev",
  "loss": { "text": "3%", "level": "amber" },
  "rtt": { "text": "420 ms", "level": "red" },
  "up": "1.2 KB/s",
  "down": "36 KB/s",
})

///|
/// The words `t` lays out, each checked to end inside the box `w` wide from the window's left and to start after the
/// one before it on its line ends: each one's words and how wide it is laid out.
fn net_words_inside(t : @ui.Tester, w : Double, at : String) -> Array[(String, Double)] {
  let words = t.words().filter(fn(x) { x.5 > 0.0 })
  for i, x in words {
    guard x.1 >= -0.01 && x.1 + x.3 <= w + 0.01 else {
      @halt.saying("\{at}: 「\{x.0}」 laid out from \{x.1} to \{x.1 + x.3}, past the box's \{w}: \{Repr(words)}")
    }
    if i > 0 {
      let b = words[i - 1]
      let beside = b.2 < x.2 + x.4 && x.2 < b.2 + b.4
      guard !beside || b.1 + b.3 <= x.1 + 0.01 else { @halt.saying("\{at}: 「\{b.0}」 runs into 「\{x.0}」: \{Repr(words)}") }
    }
  }
  words.map(fn(x) { (x.0, x.3) })
}

///|
/// How wide `said` is laid out in `words` (the first that says it), where it is.
fn net_wide(words : Array[(String, Double)], said : String) -> Double? {
  for x in words {
    if x.0 == said {
      return Some(x.1)
    }
  }
  None
}

///|
test "a relay named by its whole address on a phone's card: only its name cut short, the figures and their words whole, in each look" {
  // (its name was laid out whole past the card's end, and 当前延迟 cut to 当前延… beside it)
  let path = "中继 relay.pvg-office-4.monoid-afk.dev"
  for each in [(Card, "Card"), (Peek, "Peek"), (Page, "Page")] {
    let (look, name) = each
    for scale in [1.0, 1.3] {
      // (each word as wide as it is, on a line with the room for all)
      let room = net_case(fn(b) { station_net_line_node(b, fn() { Some(net_long_said) }, look~) }, w=600.0, scale~)
      let whole = net_words_inside(room, 600.0, "\{name} 600 ×\{scale}")
      for w in [326.0, 256.0] {
        let at = "\{name} \{w} ×\{scale}"
        let t = net_case(fn(b) { station_net_line_node(b, fn() { Some(net_long_said) }, look~) }, w~, scale~)
        let laid = net_words_inside(t, w, at)
        for kept in ["3%", "当前延迟 ", "420 ms", "↑", "1.2 KB/s", "↓", "36 KB/s"] {
          guard net_wide(laid, kept) is Some(k) && net_wide(whole, kept) is Some(k0) && (k - k0).abs() < 0.01 else {
            @halt.saying("\{at}: 「\{kept}」 not whole: \{Repr(laid)} (whole: \{Repr(whole)})")
          }
        }
        guard net_wide(laid, path) is Some(p) && net_wide(whole, path) is Some(p0) && p < p0 else {
          @halt.saying("\{at}: its name not cut short: \{Repr(laid)}")
        }
        let faults = t.audit()
        guard faults is [] else { @halt.saying("\{at}: \{Repr(faults)}") }
      }
    }
  }
}

///|
test "a short way of going on a narrow line is kept whole, what its round trip is called cut first, at either size of words" {
  // (a page's figures at the ui's size: at 1.3 times, 170 leaves 当前延迟 less than 2 letters, 190 its 2)
  for each in [(Card, "Card", 170.0), (Peek, "Peek", 170.0), (Page, "Page", 170.0), (Page, "Page", 190.0)] {
    let (look, name, w) = each
    for scale in [1.0, 1.3] {
      if look is Page && (w == 170.0) != (scale == 1.0) {
        continue
      }
      let at = "\{name} \{w} ×\{scale}"
      let room = net_case(fn(b) { station_net_line_node(b, fn() { Some(net_said) }, look~) }, w=600.0, scale~)
      let whole = net_words_inside(room, 600.0, "\{at} 600")
      let t = net_case(fn(b) { station_net_line_node(b, fn() { Some(net_said) }, look~) }, w~, scale~)
      let laid = net_words_inside(t, w, at)
      for kept in ["中继", "3%", "420 ms", "36 KB/s"] {
        guard net_wide(laid, kept) is Some(k) && net_wide(whole, kept) is Some(k0) && (k - k0).abs() < 0.01 else {
          @halt.saying("\{at}: 「\{kept}」 not whole: \{Repr(laid)} (whole: \{Repr(whole)})")
        }
      }
      let faults = t.audit()
      guard faults is [] else { @halt.saying("\{at}: \{Repr(faults)}") }
    }
  }
}

///|
/// Proportional ASCII advances (U+0020..U+007E, matching `squeeze_said_wbtest.mbt` `real_latin` / `real_latin_bold`)
/// so width tests exercise real glyph disparities (`M > G > K`, bold > regular, digit > `.`) instead of 0.5em FakeHost.
let net_real_latin : FixedArray[Double] = [
  0.350, 0.350, 0.474, 0.633, 0.642, 0.982, 0.700, 0.350, 0.365, 0.365, 0.501, 0.662, 0.350, 0.460, 0.350, 0.413, 0.631,
  0.600, 0.610, 0.618, 0.646, 0.608, 0.620, 0.600, 0.619, 0.620, 0.350, 0.350, 0.662, 0.662, 0.662, 0.600, 1.015, 0.690,
  0.667, 0.730, 0.728, 0.667, 0.611, 0.778, 0.743, 0.304, 0.571, 0.672, 0.565, 0.903, 0.753, 0.778, 0.667, 0.778, 0.722,
  0.667, 0.646, 0.744, 0.690, 0.985, 0.682, 0.679, 0.629, 0.365, 0.411, 0.365, 0.604, 0.559, 0.606, 0.575, 0.618, 0.571,
  0.620, 0.583, 0.370, 0.613, 0.607, 0.275, 0.301, 0.552, 0.284, 0.926, 0.610, 0.606, 0.620, 0.620, 0.430, 0.528, 0.377,
  0.607, 0.562, 0.818, 0.546, 0.562, 0.552, 0.426, 0.350, 0.426, 0.680,
]

///|
let net_real_latin_bold : FixedArray[Double] = [
  0.350, 0.350, 0.551, 0.649, 0.655, 1.016, 0.722, 0.350, 0.382, 0.382, 0.559, 0.679, 0.350, 0.468, 0.350, 0.388, 0.674,
  0.600, 0.629, 0.646, 0.676, 0.639, 0.652, 0.600, 0.651, 0.652, 0.350, 0.350, 0.679, 0.679, 0.679, 0.611, 1.016, 0.747,
  0.722, 0.740, 0.728, 0.667, 0.611, 0.778, 0.747, 0.304, 0.584, 0.722, 0.611, 0.932, 0.762, 0.778, 0.667, 0.778, 0.722,
  0.667, 0.667, 0.732, 0.747, 1.038, 0.738, 0.731, 0.664, 0.382, 0.422, 0.382, 0.647, 0.576, 0.500, 0.581, 0.630, 0.588,
  0.630, 0.596, 0.398, 0.632, 0.623, 0.278, 0.301, 0.580, 0.278, 0.913, 0.623, 0.613, 0.630, 0.630, 0.430, 0.560, 0.366,
  0.623, 0.600, 0.850, 0.580, 0.602, 0.573, 0.469, 0.372, 0.469, 0.679,
]

///|
test "live upload/download speed ticks keep ↑ and ↓ positions steady across Card, Peek, and Page in wide and narrow themes at 1.0x..1.8x" {
  let samples : Array[(String, String)] = [
    ("0 B/s", "0 B/s"),
    ("1.2 KB/s", "36 KB/s"),
    ("128 KB/s", "14.2 MB/s"),
    ("999 KB/s", "1000 MB/s"),
    ("—", "0 B/s"),
    ("8.4 GB/s", "999 GB/s"),
  ]
  for each in [
    (Card, "Card-wide", 360.0, 0),
    (Peek, "Peek-wide", 360.0, 0),
    (Page, "Page-wide", 460.0, 0),
    (Card, "Card-phone", 296.0, 2),
    (Peek, "Peek-phone", 296.0, 2),
    (Page, "Page-phone", 296.0, 2),
  ] {
    let (look, name, w, platform) = each
    for scale in [1.0, 1.3, 1.8] {
      @sf.presenters_reset()
      @sf.set_words(fn(key, args) {
        match key {
          "android-settings.stations.rtt" => "当前延迟 "
          "web-pages.stations.latency" => "当前延迟 " + args.get(0).map(fn(a) { a.1 }).unwrap_or("")
          _ => key
        }
      })
      let make_net = fn(up : String, down : String) -> Json {
        Json::object({
          "path": "直连",
          "rtt": { "text": "23 ms", "level": "ok" },
          "up": Json::string(up),
          "down": Json::string(down),
        })
      }
      let live = @signals.signal(make_net(samples[0].0, samples[0].1))
      let t = @ui.Tester::new(fn(_c) {  }, w=600.0, h=400.0, platform~)
      t.check_looks(false)
      t.latin_advances(net_real_latin, net_real_latin_bold)
      t.set_font_scale(scale)
      @ui.set_view_app(fn(root) {
        @ui.set_tree_theme(@sf.ui_theme_now)
        root.box(fn(b) {
          b.width(Is(Some(w))) |> ignore
          station_net_line_node(b, fn() { Some(live.get()) }, look~)
        })
        |> ignore
      })
      t.draw()
      let (u0x, u0y, u0w, _) = t.rect_of("↑").unwrap()
      let (d0x, d0y, d0w, _) = t.rect_of("↓").unwrap()
      let rate_x_after = fn(said : String, ax : Double, ay : Double) -> Double? {
        for item in t.words() {
          if item.0 == said && item.1 >= ax && (item.2 - ay).abs() < 6.0 {
            return Some(item.1)
          }
        }
        None
      }
      let us0x = rate_x_after(samples[0].0, u0x, u0y).unwrap()
      let ds0x = rate_x_after(samples[0].1, d0x, d0y).unwrap()
      for pair in samples {
        let (up, down) = pair
        live.set(make_net(up, down))
        t.draw()
        let at = "\{name} ×\{scale} up=\{up} down=\{down}"
        let (ux, uy, _, _) = t.rect_of("↑").unwrap()
        let (dx, dy, _, _) = t.rect_of("↓").unwrap()
        guard rate_x_after(up, ux, uy) is Some(usx) && rate_x_after(down, dx, dy) is Some(dsx) else {
          @halt.saying("\{at}: speed words missing")
        }
        guard (ux - u0x).abs() < 0.01 && (uy - u0y).abs() < 0.01 else {
          @halt.saying("\{at}: ↑ shifted from (\{u0x}, \{u0y}) to (\{ux}, \{uy})")
        }
        guard (dx - d0x).abs() < 0.01 && (dy - d0y).abs() < 0.01 else {
          @halt.saying("\{at}: ↓ shifted from (\{d0x}, \{d0y}) to (\{dx}, \{dy})")
        }
        // Arrow and rate stay adjacent (justify=JStart): rate starts at a fixed x right after its arrow + S1 gap.
        guard (usx - us0x).abs() < 0.01 && (usx - (u0x + u0w) - @ui.Space::S1.px()).abs() < 0.5 else {
          @halt.saying("\{at}: up rate x=\{usx} drifted from \{us0x} or detached from ↑ (\{u0x + u0w})")
        }
        guard (dsx - ds0x).abs() < 0.01 && (dsx - (d0x + d0w) - @ui.Space::S1.px()).abs() < 0.5 else {
          @halt.saying("\{at}: down rate x=\{dsx} drifted from \{ds0x} or detached from ↓ (\{d0x + d0w})")
        }
        let _ = net_words_inside(t, w, at)
        let faults = t.audit()
        guard faults is [] else { @halt.saying("\{at}: \{Repr(faults)}") }
        let outgrown = t.fixed_outgrown()
        guard outgrown is [] else { @halt.saying("\{at}: fixed_outgrown \{Repr(outgrown)}") }
      }
      t.set_font_scale(1.0)
    }
  }
}
