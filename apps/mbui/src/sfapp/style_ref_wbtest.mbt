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
    #|waiting narrow 79284:76984ccc
    #|waiting wide 143566:9b35d81f
    #|waiting-dark narrow 79198:9246fb2e
    #|waiting-dark wide 143451:67e15c2
    #|finding narrow 103049:88717691
    #|finding wide 168819:39c18bd3
    #|finding-dark narrow 103099:17f30705
    #|finding-dark wide 168840:e44e9aec
    #|code narrow 86451:784f61fe
    #|code wide 150872:ed599631
    #|code-dark narrow 86322:ad756b4e
    #|code-dark wide 150714:655383ca
    #|wrong narrow 79249:694a1d0b
    #|wrong wide 143704:c7644241
    #|wrong-dark narrow 79347:61b5fec4
    #|wrong-dark wide 143773:3f19360d
    #|checking narrow 87218:d06fea0f
    #|checking wide 152955:2efea253
    #|checking-dark narrow 87306:d92f3304
    #|checking-dark wide 153014:68b9425f
    #|none narrow 95140:8977531a
    #|none wide 159684:66508cb4
    #|none-dark narrow 95015:e6b18291
    #|none-dark wide 159530:bb6b0352
    #|failed narrow 74511:4e6ca836
    #|failed wide 138362:86e90685
    #|failed-dark narrow 74509:5f76e90e
    #|failed-dark wide 138331:4d7fc1b2
    #|nocode narrow 79284:76984ccc
    #|nocode wide 143566:9b35d81f
    #|nocode-dark narrow 79198:9246fb2e
    #|nocode-dark wide 143451:67e15c2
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
  inspect(out.to_string(), content=(
    #|settings narrow 292150:c9fd2ea4
    #|station narrow 129350:145236f4
    #|me-reading narrow 51204:8ba0b15e
    #|settings wide 459718:1463d957
    #|station wide 562679:8e9ef8c
    #|me-reading wide 455958:29dfe712
    #|settings-dark narrow 292381:5cea843a
    #|station-dark narrow 129163:bec73f16
    #|me-reading-dark narrow 51363:9aa3a91d
    #|settings-dark wide 459647:b4545a29
    #|station-dark wide 562324:98ce7772
    #|me-reading-dark wide 455953:f263355d
    #|




  ))
}
