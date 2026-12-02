// What the styles' migration (mbui's ui/style.mbt) must leave as it was, byte for byte: the draw lists of the lock's
// waiting page in each of its states, and of screens with kit's components, narrow and wide, light and dark. Each is
// kept as its length and its FNV-1a hash; one that changes is a change to what is drawn.

///|
fn fnv(s : String) -> String {
  let mut h = 0x811c9dc5U
  for ch in s {
    h = (h ^ ch.to_int().reinterpret_as_uint()) * 0x01000193U
  }
  s.length().to_string() + ":" + h.to_string(radix=16)
}

///|
/// The system a screen this wide is drawn on: a phone's width a phone's (Android: the phone the screens are of), a
/// desktop's the Mac's.
fn platform_of(w : Double) -> Int {
  if w < @sf.medium_from {
    2
  } else {
    0
  }
}

///|
/// The app over fixture `mode`, `w` × `h`, its first frame (and, with `page`, a settings page pushed): the draw list.
fn screen_drawlist(mode : String, w : Double, h : Double, page? : String = "") -> String {
  new_run()
  @settings.reset()
  let src = fixture(mode)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h~, platform=platform_of(w))
  if page != "" {
    open_setting(page)
  }
  t.draw()
  t.run_for(@ui.move_most_ms)
  t.drawlist()
}

///|
let style_ref_sizes : Array[(String, Double, Double)] = [("narrow", 390.0, 844.0), ("wide", 1280.0, 800.0)]

///|
test "styles: the lock's waiting page, every state, drawn as before" {
  let out = StringBuilder()
  for state in ["waiting", "finding", "code", "wrong", "checking", "none", "failed", "nocode"] {
    for dark in ["", "-dark"] {
      for size in style_ref_sizes {
        let (name, w, h) = size
        let d = screen_drawlist("lock-" + state + dark, w, h)
        out.write_string(state + dark + " " + name + " " + fnv(d) + "\n")
      }
    }
  }
  // Home narrow top bar uses pure progressive scroll-edge glass + adaptive ink/pills,
  // with workspace_stations_hint keeping the filter key visible during waiting and the
  // others dot overlaid inside the 16pt right-padded workspace pill.
  // The folded rail rests on the page's ground, with no line or shadow of its own.
  inspect(out.to_string(), content=(
    #|waiting narrow 29755:5d1df9a2
    #|waiting wide 65573:89448a95
    #|waiting-dark narrow 29672:a93f29a5
    #|waiting-dark wide 65458:98f11ef6
    #|finding narrow 47597:14999565
    #|finding wide 84433:89b7e6a0
    #|finding-dark narrow 47649:15931360
    #|finding-dark wide 84453:febf0c11
    #|code narrow 33734:157702a3
    #|code wide 69691:b37b9637
    #|code-dark narrow 33608:81195a36
    #|code-dark wide 69533:827d0fc
    #|wrong narrow 29720:a44ac8d4
    #|wrong wide 65711:6abcf27f
    #|wrong-dark narrow 29821:fa6e4432
    #|wrong-dark wide 65780:eebec65f
    #|checking narrow 36865:5a31d8a6
    #|checking wide 73658:d7f7a351
    #|checking-dark narrow 36956:ee323cd0
    #|checking-dark wide 73717:e34ce70d
    #|none narrow 40592:2eaaa0c2
    #|none wide 76682:37f4847b
    #|none-dark narrow 40469:afbd4824
    #|none-dark wide 76527:f40ea85f
    #|failed narrow 24982:82b0ad22
    #|failed wide 60369:53f7d1a3
    #|failed-dark narrow 24983:b973c357
    #|failed-dark wide 60338:716d68ae
    #|nocode narrow 29755:5d1df9a2
    #|nocode wide 65573:89448a95
    #|nocode-dark narrow 29672:a93f29a5
    #|nocode-dark wide 65458:98f11ef6
    #|















































  ))
}

///|
test "styles: screens with kit's components (switches, a sheet), drawn as before" {
  let out = StringBuilder()
  for dark in ["", "-dark"] {
    for size in style_ref_sizes {
      let (name, w, h) = size
      let home = screen_drawlist("settings" + dark, w, h, page="home")
      out.write_string("settings" + dark + " " + name + " " + fnv(home) + "\n")
      // (a station's page made once: what lies in the window drawn as the old list drew it, each of the four drawn to a
      // picture the same to the byte as main's at 16203ebae7, every glyph shown in the same box and every word seen at
      // the same place; the tree also hands the draw list the rows wholly under the window's foot, cut out by the page's
      // clip, and the shapes they draw, which the old list never drew)
      let station = screen_drawlist("settings" + dark, w, h, page="station:ws1/st1")
      out.write_string("station" + dark + " " + name + " " + fnv(station) + "\n")
      // a settings page's wait line, in its list's rows (built as the list is laid out: still.fail#791)
      let reading = screen_drawlist("settings-me-reading" + dark, w, h, page="me")
      out.write_string("me-reading" + dark + " " + name + " " + fnv(reading) + "\n")
    }
  }
  // (the wide ones, 2026-11-10: 共享调试 a row of the settings' sidebar on a computer too, 关于 under the window's
  // foot for it; the narrow ones, a phone's, had the row)
  // (a station's, 2026-11-15: 屏幕、浏览器与终端 a block a row, its card drawn as pieces of one ground meeting edge to
  // edge where it was one; every glyph at the same place, and what lies under the window's foot made only as it comes)
  // (the wide ones again, 2026-11-10: a sidebar's marks, words and headings 2 in, where its rows' foot capsules start)
  // (the wide ones again, 2026-11-16: a setting's switch on its title's line, line_end_node's, never across the middle
  // of the title and its note)
  // The narrow station settings use the wider glass switch in both themes.
  // Whole-pixel View::shift lets ride_kept_for hit across the narrow page slide, moving cached segment coordinates by 1 ULP (2e-14 px).
  // Adaptive liquid-glass back button icon bands encode center-relative offsets in slots 6-7 (+16 bytes on narrow screens).
  // iOS 27 pressed-lens calibration updated resting Switch shadow/track and Segmented track ground on wide station pages.
  // Narrow pushed page_node screens now use a single-row floating liquid glass top bar (circular < + inline title + glass trailing actions).
  // P0 Regular Liquid Glass optics fix restored recipe blur 2.0/2.2 on narrow bars/pills.
  // iOS 27.0 resting segmented/pill thumb aligned to #68686E dark fill with zero border/shadow in Light and Dark.
  // iOS 27.0 Regular Liquid Glass calibration sets full-res blur=1.2 on narrow bars/pills.
  // The settings' list has one more row, 进度汇报.
  // The settings' list has one more row, MCP 服务.
  // Pure progressive scroll-edge blur + bare adaptive ink + adaptive bar pills on narrow page_node bars.
  // The rail's workspace letter bare at rest, its ring only pointed at.
  // The folded rail rests on the page's ground, with no line or shadow of its own.
  // iOS 27.0 .soft scroll-edge backdrop (tint 0.96, +24/28pt feather) on narrow page_node and shell bars.
  // The settings' list has one more row, 插件.
  // The account page uses section_node + page_card_node for workspace visibility with an inline current badge.
  inspect(out.to_string(), content=(
    #|settings narrow 134505:1ba4883f
    #|station narrow 97535:3e5f85b2
    #|me-reading narrow 41631:4a38d18
    #|settings wide 238419:20874615
    #|station wide 303173:a1a417b
    #|me-reading wide 233138:5f4d5e45
    #|settings-dark narrow 134736:c8aefe28
    #|station-dark narrow 97346:3d9a8e07
    #|me-reading-dark narrow 41774:9b680784
    #|settings-dark wide 238333:98578027
    #|station-dark wide 302819:6fb7f069
    #|me-reading-dark wide 233118:903b7d52
    #|



  ))
}
