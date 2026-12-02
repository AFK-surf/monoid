// An iPhone Duo's frame (sfdesk's rail_native.mbt, the library's native_bars.mbt): where the system lays out the app's
// tabs and its actions itself, the app hands them over and draws none of its own (no rail, no bottom bar), its cards
// across in every width; everywhere else nothing of it, the frame as it was.

///|
test "Duo standalone screen replaces app navigation with its own controls and restores it on close" {
  new_run()
  let src = fixture("screen-live")
  open_fixture_over("screen-live", src)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=951.0, h=669.0, platform=1)
  t.set_nav_able(true)
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":0,\"bottom\":20,\"left\":0,\"right\":84}}")
  t.run_for(@ui.move_most_ms)
  assert_true(t.nav_said().contains("\"bare\":true"), msg=t.nav_said())
  assert_true(t.nav_said().contains("lead/over/screen-close"), msg=t.nav_said())
  t.post(@hostapi.system_channel, "{\"nav\":\"lead/over/screen-close\"}")
  t.run_for(@ui.move_most_ms)
  assert_false(app.nav.top() is Screen(_))
  assert_true(t.nav_said().contains("\"bare\":false"), msg=t.nav_said())
}

///|
/// The fixture's chat (or `mode`'s) open in a window `w` × `h` of iOS (platform 1), the system's own bars or not (`able`), its column
/// down the window's trailing edge `side` wide (0: upright, across), the screen's corners `corner` round (`corners`:
/// each its own, top left then round it).
fn native_chat(
  w : Double,
  h : Double,
  able : Bool,
  side? : Double = 0.0,
  mode? : String = "chat",
  corner? : Double = 0.0,
  corners? : FixedArray[Double],
  platform? : Int = 1,
) -> @ui.Tester {
  new_run()
  let src = fixture(mode)
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h~, platform~, window_corner=corner, window_corners?=corners, nav_able=able)
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":0,\"bottom\":20,\"left\":0,\"right\":\{side}}}")
  t.run_for(@ui.move_most_ms)
  t
}

///|
test "an iPhone Duo on its side: the places and the chat's actions handed to the system's bars, the app drawing no rail nor tabs of its own, the cards beside the column" {
  let t = native_chat(951.0, 669.0, true, side=84.0)
  // (at rest: what is drawn held to the corner rule, the list's filter concentric with its card's corner)
  t.run_for(@ui.move_most_ms)
  t.assert_idle()
  let said = t.nav_said()
  for id in ["place/chats", "place/profiles", "place/stations", "place/files", "act/attention", "\"new\"", "page/chat/info", "page/chat/history"] {
    if !said.contains(id) {
      fail("the bars handed hold no \{id}: \{said}")
    }
  }
  assert_true(@sf.native_on())
  assert_true(@sf.native_side())
  assert_eq(@sf.native_clear(), 84.0)
  // (none of the app's own: no bottom bar's tabs, the chat's ⋯ and agents in the system's bars)
  assert_false(bar_tabs(t))
  assert_true(said_at(t, @sf.t("web-pages.chat.info")) is None)
  // (what is pressed in the cards clear of the column; the card itself, pressed to bring it in, goes under it to the
  // screen's edge, its ground there)
  for s in t.semantics() {
    let (x, _, w, _) = s.rect
    // (the card pressed to bring it over: what shows of the page beside the sidebar in use)
    let card = s.label == "收起侧边栏"
    if !s.hidden && !card && s.role == @ui.Role::Button && s.label != "" && w > 0.0 && x + w > 951.0 - 84.0 + 0.5 {
      fail("\{s.label} under the system's column: \{Repr(s.rect)}")
    }
  }
}

///|
test "an iPhone Duo upright: the same frame, the actions across the top (the bell at its lead)" {
  let t = native_chat(669.0, 951.0, true)
  let said = t.nav_said()
  assert_true(said.contains("lead/attention"))
  assert_false(said.contains("lead/workspaces"))
  assert_true(@sf.native_on())
  assert_false(@sf.native_side())
  assert_eq(@sf.native_clear(), 0.0)
  assert_false(bar_tabs(t))
}

///|
test "an iPhone Duo upright: the system's tabs across its foot in the bars' room, the cards and the composer over them, not under" {
  let t = native_chat(669.0, 951.0, true)
  // (its floating tab bar and the home indicator's line: the safe area's foot)
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":59,\"bottom\":90,\"left\":0,\"right\":0}}")
  t.run_for(@ui.move_most_ms)
  guard composer_and_page(t) is Some((b, p)) else { fail("no composer in a page") }
  assert_true(p.y + p.h <= 951.0 - 90.0 + 0.5, msg="the page's foot at \{p.y + p.h}")
  assert_true(b.y + b.h <= 951.0 - 90.0, msg="the composer's foot at \{b.y + b.h}")
}

///|
test "an iPhone, a phone or any other device with no bars of the system's for the app: nothing of the Duo's, the frame as it was" {
  for size in [(390.0, 844.0), (951.0, 669.0)] {
    let t = native_chat(size.0, size.1, false)
    assert_false(@sf.native_on())
    assert_false(@sf.native_side())
    assert_eq(@sf.native_clear(), 0.0)
    assert_eq(@sf.native_card_corner(), 0.0)
    // (the chat's ⋯ the page's own, where it has a bar of its own)
    if size.0 > 600.0 {
      assert_true(said_at(t, @sf.t("web-pages.chat.info")) is Some(_))
    }
  }
}

///|
test "a picture looked at on an iPhone Duo: the system's tabs put away, its actions in the system's bars, its own bar none" {
  let t = native_chat(951.0, 669.0, true, side=84.0, mode="chat-preview-image")
  t.run_for(@ui.move_most_ms)
  let said = t.nav_said()
  for id in ["\"bare\":true", "\"title\":\"界面草图.png\"", "lead/over/close", "over/mark", "over/copy", "over/download"] {
    if !said.contains(id) {
      fail("the bars handed hold no \{id}: \{said}")
    }
  }
  // (none of the tabs' own buttons while it is up: the chat's, the bell)
  assert_false(said.contains("page/chat/"))
  // (its name in the system's bar, not in one of its own)
  assert_true(t.find("界面草图.png") is None)
  // (the picture and its ways before and after clear of the system's column)
  for s in t.semantics() {
    let (x, _, w, _) = s.rect
    // (the card pressed to bring it over: what shows of the page beside the sidebar in use)
    let card = s.label == "收起侧边栏"
    if !s.hidden && !card && s.role == @ui.Role::Button && s.label != "" && w > 0.0 && x + w > 951.0 - 84.0 + 0.5 {
      fail("\{s.label} under the system's column: \{Repr(s.rect)}")
    }
  }
  match viewer.get().unwrap().zoom.rect_at(t.time()) {
    Some((x, _, w, _)) => assert_true(x + w <= 951.0 - 84.0 + 0.5)
    None => fail("no picture laid out")
  }
  // closed from the system's bar: the tabs back as it goes, the picture still on its way
  t.post(@hostapi.system_channel, "{\"nav\":\"lead/over/close\"}")
  t.run_for(pv_fade_ms / 4.0)
  assert_true(pv_leaving.get() is Some(_))
  assert_true(t.nav_said().contains("\"bare\":false"), msg=t.nav_said())
  t.run_for(@ui.move_most_ms)
  assert_true(viewer.get() is None)
  assert_true(t.nav_said().contains("\"bare\":false"))
}

///|
test "a picture looked at on an iPhone Duo, frames drawn as a host draws them: the system's bars its own all along, not the tabs back for a frame as the page under it is built again" {
  let t = native_chat(669.0, 951.0, true, side=84.0, mode="chat-preview-image")
  // (parts kept between frames as a host keeps them, frames drawn as the display draws them)
  t.drawn_again(true)
  t.check_looks(false)
  t.finish_all()
  t.run_for(@ui.move_most_ms)
  // what the page under it reads changing (the app no longer the one focused), the viewer's bars not built again
  t.app_state(true, false)
  for i in 0..<30 {
    t.frame_at(t.time() + 1000.0 / 60.0)
    let said = t.nav_said()
    assert_true(said.contains("\"bare\":true") && said.contains("lead/over/close"), msg="frame \{i}: \{said}")
    assert_false(said.contains("page/chat/"), msg="frame \{i}")
  }
}

///|
test "a film played on an iPhone Duo: its close and download in the system's bars as a picture's are, the player's own bar none; closed from there, the tabs back" {
  for size in [(951.0, 669.0, 84.0), (669.0, 951.0, 0.0), (466.0, 678.0, 84.0)] {
    let (w, h, side) = size
    let at = "\{w}x\{h}"
    let t = native_chat(w, h, true, side~, mode="chat-preview-video")
    t.run_for(@ui.move_most_ms)
    let said = t.nav_said()
    for id in ["\"bare\":true", "lead/over/close", "over/download"] {
      assert_true(said.contains(id), msg="\{at}: the bars handed hold no \{id}: \{said}")
    }
    assert_false(said.contains("page/chat/"), msg=at)
    // (none of the player's own bar: its back, its download)
    assert_true(t.semantics().iter().all(fn(s) { s.hidden || (s.label != @sf.t("common.back") && s.label != @sf.t("web-main.preview.download")) }), msg=at)
    t.post(@hostapi.system_channel, "{\"nav\":\"lead/over/close\"}")
    t.run_for(@ui.move_most_ms)
    assert_true(viewer.get() is None, msg=at)
    assert_true(t.nav_said().contains("\"bare\":false"), msg=at)
  }
}

///|
test "a film played on an iPhone Duo, 全屏 in the system's bars: the window filled, the bars put away, back leaving it first" {
  for size in [(951.0, 669.0, 84.0), (669.0, 951.0, 0.0)] {
    let (w, h, side) = size
    let at = "\{w}x\{h}"
    let t = native_chat(w, h, true, side~, mode="chat-preview-video")
    t.run_for(@ui.move_most_ms)
    assert_true(t.nav_said().contains("over/full"), msg="\{at}: \{t.nav_said()}")
    // (beside the bars: the film edge to edge across what they leave, its controls over it, a finger's sound a key alone)
    assert_eq(@sf.player_room(w - side), (0.0, 0.0), msg=at)
    assert_eq(t.all(Slider, label=@sf.t("web-pages.drive.player.volume")).length(), 0, msg=at)
    let picture = fn() { @sf.player_picture_at(viewer.get().unwrap().media.unwrap().key()).unwrap() }
    let (_, py, pw, ph) = picture()
    assert_true((pw - (w - side)).abs() < 0.5 && (py - (h - ph) / 2.0).abs() < 0.5, msg="\{at}: \{Repr(picture())}")
    t.post(@hostapi.system_channel, "{\"nav\":\"over/full\"}")
    t.run_for(@ui.move_most_ms)
    // (filling the window: the film as wide as it)
    let (_, py, pw, ph) = picture()
    assert_true((pw - w).abs() < 0.5 && (py - (h - ph) / 2.0).abs() < 0.5, msg="\{at}: \{Repr(picture())}")
    let said = t.nav_said()
    // (the bars put away: no title, no actions)
    assert_true(said.contains("\"bare\":true") && said.contains("\"title\":\"\""), msg="\{at}: \{said}")
    assert_false(said.contains("lead/over/close"), msg="\{at}: \{said}")
    assert_true(@sf.player_full_native(), msg=at)
    // back: out of it, the film still played, its actions in the bars again
    t.back()
    t.run_for(@ui.move_most_ms)
    assert_false(@sf.player_full_native(), msg=at)
    assert_true(viewer.get() is Some(_), msg=at)
    assert_true(t.nav_said().contains("lead/over/close"), msg="\{at}: \{t.nav_said()}")
  }
}

///|
test "a drive's film or song played on an iPhone Duo on its side: its close, 全屏 (a film's) and download in the system's bars, the player's own bar none; closed from there, the tabs back" {
  for size in [(951.0, 669.0), (466.0, 678.0)] {
    let (w, h) = size
    for mode in ["player-video", "player-audio"] {
      let at = "\{w}x\{h} \{mode}"
      new_run()
      let src = fixture(mode)
      open_fixture_over(mode, src)
      let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h~, platform=1, nav_able=true)
      t.post(@hostapi.system_channel, "{\"bars\":{\"top\":0,\"bottom\":20,\"left\":0,\"right\":84}}")
      t.run_for(@ui.move_most_ms)
      let said = t.nav_said()
      for id in ["\"bare\":true", "lead/over/close", "over/download"] {
        assert_true(said.contains(id), msg="\{at}: the bars handed hold no \{id}: \{said}")
      }
      assert_eq(said.contains("over/full"), mode == "player-video", msg="\{at}: \{said}")
      // (none of the player's own bar: its back)
      assert_true(t.semantics().iter().all(fn(s) { s.hidden || s.label != @sf.t("common.back") }), msg=at)
      // 选集 there, a film's folder having others: opened and closed from the system's bars, lit while open
      if mode == "player-video" {
        assert_true(said.contains("over/list"), msg="\{at}: \{said}")
        let key = match app.nav.top() {
          DrivePlay(d) => @sf.playing_for(reader_key(d)).media.key()
          _ => ""
        }
        t.post(@hostapi.system_channel, "{\"nav\":\"over/list\"}")
        t.run_for(@ui.move_most_ms)
        assert_true(@sf.player_listing(key), msg="\{at} \{key}: \{t.nav_said()}")
        t.post(@hostapi.system_channel, "{\"nav\":\"over/list\"}")
        t.run_for(@ui.move_most_ms)
        assert_false(@sf.player_listing(key), msg=at)
      }
      // 全屏 there, the inner screen's: the window filled, the bars put away; back out of it first, its actions again
      if mode == "player-video" && w > 600.0 {
        t.post(@hostapi.system_channel, "{\"nav\":\"over/full\"}")
        t.run_for(@ui.move_most_ms)
        assert_true(@sf.player_full_native(), msg=at)
        assert_false(t.nav_said().contains("lead/over/close"), msg="\{at}: \{t.nav_said()}")
        t.back()
        t.run_for(@ui.move_most_ms)
        assert_false(@sf.player_full_native(), msg=at)
        assert_true(app.nav.top() is DrivePlay(_), msg=at)
        assert_true(t.nav_said().contains("lead/over/close"), msg="\{at}: \{t.nav_said()}")
      }
      t.post(@hostapi.system_channel, "{\"nav\":\"lead/over/close\"}")
      t.run_for(@ui.move_most_ms)
      assert_false(app.nav.top() is DrivePlay(_), msg=at)
      assert_true(t.nav_said().contains("\"bare\":false"), msg="\{at}: \{t.nav_said()}")
    }
  }
}

///|
test "a picture looked at elsewhere: its own bar, as it was" {
  let t = native_chat(951.0, 669.0, false, mode="chat-preview-image")
  t.run_for(@ui.move_most_ms)
  assert_false(@sf.native_over.up)
  assert_true(t.query(@ui.Role::Image, label="界面草图.png") is Some(_))
  assert_true(t.query(@ui.Role::Button, label=@sf.t("web-main.preview.info")) is Some(_))
}

///|
test "an iPhone Duo on its side, the soft keyboard up: the composer whole over it, its send button too" {
  let t = native_chat(951.0, 669.0, true, side=84.0)
  // (the home indicator's room as the Duo's outer screen has it on its side: 34)
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":0,\"bottom\":34,\"left\":0,\"right\":84}}")
  t.tap_text("发消息")
  // the keyboard up: said from the window's foot down the side, the window laid out above it, as the host lays it out
  // (ios_app.m ime_over)
  let kb = 314.0
  t.set_ime_inset(kb)
  t.resize(951.0, 669.0 - kb)
  t.run_for(@ui.move_most_ms)
  let keyboard_top = 669.0 - kb
  let send = t.semantics().filter(fn(s) { s.label == @sf.t("web-main.composer.send") })
  assert_eq(send.length(), 1)
  let (_, y, _, h) = send[0].rect
  assert_true(y + h <= keyboard_top + 0.5, msg="send at \{y}..\{y + h}, keyboard at \{keyboard_top}")
}

///|
test "an iPhone Duo on its side, the soft keyboard rising: the cards end on it from its first point on, at its own pace" {
  let t = native_chat(951.0, 669.0, true, side=84.0)
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":0,\"bottom\":34,\"left\":0,\"right\":84}}")
  t.tap_text("发消息")
  t.run_for(@ui.move_most_ms)
  // (the keyboard a little up, then past the home indicator's line: the page's card ending on it each time, not
  // waiting for it to pass the line and then catching up)
  for kb in [10.0, 30.0, 60.0, 120.0] {
    t.set_ime_inset(kb)
    t.resize(951.0, 669.0 - kb)
    t.run_for(@ui.move_most_ms)
    guard composer_and_page(t) is Some((_, p)) else { fail("no composer in a page") }
    assert_true((p.y + p.h - (669.0 - kb - @sf.native_in)).abs() < 0.05, msg="the page's foot at \{p.y + p.h} over a keyboard \{kb} up")
  }
}

///|
/// The composer's box as drawn (the glass round its field) and the page it stands in (the roundest-cornered box round
/// it, its foot left corner its own).
fn composer_and_page(t : @ui.Tester) -> (@ui.Laid, @ui.Laid)? {
  let bs = t.boxes_held()
  guard composer_field_rect(t) is Some((ex, ey, ew, eh)) else { return None }
  let round = fn(b : @ui.Laid) { b.x <= ex && ex + ew <= b.x + b.w && b.y <= ey && ey + eh <= b.y + b.h }
  let mut page : @ui.Laid? = None
  let mut box : @ui.Laid? = None
  for b in bs {
    if round(b) && !b.glass && b.radii.3 > 0.0 && (page is None || page.unwrap().w < b.w) {
      page = Some(b)
    }
    if round(b) && b.glass {
      box = Some(b)
    }
  }
  match (box, page) {
    (Some(k), Some(p)) => Some((k, p))
    _ => None
  }
}

///|
test "an iPhone Duo, folded or on its side: the composer's end concentric with the page's foot corner it is in, the page going on under the column past its other end" {
  for size in [(466.0, 678.0, 70.0), (951.0, 669.0, 84.0)] {
    // (the screen's corners as the Duo's are: 59)
    let t = native_chat(size.0, size.1, true, side=size.2, corner=59.0)
    t.run_for(@ui.move_most_ms)
    // (folded, the cards across with the list's in view: the page's brought in, as a finger does)
    if size.0 < 600.0 {
      t.drag(400.0, 330.0, 140.0, 330.0)
      t.run_for(@ui.move_most_ms * 2.0)
    }
    guard composer_and_page(t) is Some((b, p)) else { fail("no composer in a page") }
    // (the page on under the column, the composer ending before it: where the cards stand across, the list's or the
    // page's in view)
    assert_true(b.x + b.w <= p.x + p.w - size.2 + 0.5, msg="the composer \{b.x}..\{b.x + b.w}, the page \{p.x}..\{p.x + p.w}")
    let concentric = @ui.capsule_in(p.radii.3, b.h)
    let at = (b.x - p.x, p.y + p.h - (b.y + b.h))
    assert_true(
      (at.0 - concentric).abs() < 0.01 && (at.1 - concentric).abs() < 0.01,
      msg="\{Repr(size)}: the capsule \{Repr(at)} from the page's left and foot, concentric \{concentric}",
    )
    assert_eq(t.corner_faults(), [])
  }
}

///|
test "an iPhone Duo, folded or on its side: the cards as far from the screen's foot as from its side, the composer one row with the system's action at the column's foot, as high, concentric in the page's foot corner" {
  for size in [(466.0, 678.0, 70.0), (951.0, 669.0, 84.0)] {
    let (w, h, side) = size
    let t = native_chat(w, h, true, side~, corner=59.0)
    // (the system's round action, 24 in from the screen's side and foot, 48.67 across: as the Duo's iOS 27.1 lays it)
    let a = 48.67
    let (ax, ay) = (w - 24.0 - a, h - 24.0 - a)
    t.post(@hostapi.system_channel, "{\"bars\":{\"top\":0,\"bottom\":20,\"left\":0,\"right\":\{side}},\"nav_action\":{\"x\":\{ax},\"y\":\{ay},\"w\":\{a},\"h\":\{a}}}")
    t.run_for(@ui.move_most_ms)
    if w < 600.0 {
      t.drag(400.0, 330.0, 140.0, 330.0)
      t.run_for(@ui.move_most_ms * 2.0)
    }
    guard composer_and_page(t) is Some((b, p)) else { fail("no composer in a page") }
    let near = fn(x : Double, y : Double) { (x - y).abs() < 0.05 }
    assert_true(near(p.y + p.h, h - @sf.native_in), msg="\{Repr(size)}: the page's foot at \{p.y + p.h}")
    assert_true(near(b.h, a), msg="\{Repr(size)}: the composer \{b.h} high")
    assert_true(near(b.y + b.h / 2.0, ay + a / 2.0), msg="\{Repr(size)}: the composer's middle at \{b.y + b.h / 2.0}")
    let at = (b.x - p.x, p.y + p.h - (b.y + b.h))
    assert_true(near(at.0, at.1), msg="\{Repr(size)}: the composer \{Repr(at)} from the page's side and foot")
    assert_true(near(at.1, @ui.capsule_in(p.radii.3, b.h)), msg="\{Repr(size)}: not concentric with \{p.radii.3}")
    // (the list's card beside it as round at its foot, the gap between them even)
    assert_true(near(@sf.tape_side_corners()[2].radius(@ui.corner_roots()), p.radii.3), msg="\{Repr(size)}: the list's foot corner")
    assert_eq(t.corner_faults(), [])
  }
}

///|
test "an iPhone Duo: the system's action said lower than the composer's round buttons, the composer as high as it stands alone, never padded less than nothing" {
  // (iOS 27.3 on the Duo's outer screen once said its action lower than the 36 the composer's buttons are across: the
  // capsule made as high, its padding under nothing, the app stopped as it opened, 2026-11-20)
  for a in [30.0, 20.0, 1.0] {
    let (w, h, side) = (466.0, 678.0, 70.0)
    let t = native_chat(w, h, true, side~, corner=59.0)
    t.post(@hostapi.system_channel, "{\"bars\":{\"top\":0,\"bottom\":20,\"left\":0,\"right\":\{side}},\"nav_action\":{\"x\":\{w - 24.0 - a},\"y\":\{h - 24.0 - a},\"w\":\{a},\"h\":\{a}}}")
    t.run_for(@ui.move_most_ms)
    t.drag(400.0, 330.0, 140.0, 330.0)
    t.run_for(@ui.move_most_ms * 2.0)
    guard composer_and_page(t) is Some((b, _)) else { fail("\{a}: no composer in a page") }
    assert_true(b.h >= @sf.theme().round.side + 2.0 * @sf.corner_fit.near - 0.5, msg="\{a}: the composer \{b.h} high")
  }
}

///|
test "an iPhone Duo: a chat's rows as wide as they were with the keyboard up, the composer alone widening" {
  // (narrow: the outer screen, the page brought over; beside the system's action, whose foot corner the keyboard ends)
  let (w, h, side, a) = (466.0, 678.0, 70.0, 48.67)
  let t = native_chat(w, h, true, side~, corner=59.0)
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":0,\"bottom\":20,\"left\":0,\"right\":\{side}},\"nav_action\":{\"x\":\{w - 24.0 - a},\"y\":\{h - 24.0 - a},\"w\":\{a},\"h\":\{a}}}")
  t.run_for(@ui.move_most_ms)
  t.drag(400.0, 330.0, 140.0, 330.0)
  t.run_for(@ui.move_most_ms * 2.0)
  // (the row's words where they are laid out: an old view's row says them whole to a screen reader, a row made as
  // nodes its words alone)
  let row = fn() {
    let said = t.semantics().filter(fn(s) { s.label.contains("推送截图前要先登录") }).map(fn(s) { (s.rect.0, s.rect.2) })
    if said.length() > 0 {
      said
    } else {
      match t.rect_of("推送截图前要先登录") {
        Some((x, _, w, _)) => [(x, w)]
        None => []
      }
    }
  }
  let shut = row()
  assert_eq(shut.length(), 1)
  guard composer_and_page(t) is Some((before, _)) else { fail("no composer in a page") }
  t.tap_text("发消息")
  let kb = 314.0
  t.set_ime_inset(kb)
  t.resize(w, h - kb)
  t.run_for(@ui.move_most_ms * 2.0)
  guard composer_and_page(t) is Some((up, _)) else { fail("no composer in a page") }
  assert_true(up.w > before.w, msg="the composer \{before.w} wide, then \{up.w}")
  assert_eq(row(), shut)
}

///|
test "an iPhone Duo folded, its outer screen on its side: the cards' corners each the screen's there, square along its hinge, round on the other side" {
  // (the outer screen's corners as the Duo's iOS 27.1 says them: 8 along the hinge, at its left, 59 at its right)
  let t = native_chat(466.0, 678.0, true, side=70.0, corners=[8.0, 59.0, 59.0, 8.0])
  t.run_for(@ui.move_most_ms)
  let side = @sf.corner_radii(@sf.tape_side_corners())
  // (the list's card along the hinge: 4 in from the screen's 8, concentric with it; its corners away from the
  // screen's edge the tape's)
  assert_eq(side[0], @ui.concentric(8.0, @sf.native_in))
  assert_eq(side[3], @ui.concentric(8.0, @sf.native_in))
  // (the page's card along the other side: the screen's 59 less the same)
  let page = @sf.corner_radii(@sf.tape_corners(left=false, right=true))
  assert_eq(page[1], @ui.concentric(59.0, @sf.native_in))
  assert_eq(page[2], @ui.concentric(59.0, @sf.native_in))
  assert_eq(t.corner_faults(), [])
}

///|
test "an iPhone Duo folded: the bell and complete chat menu in the system column, the workspace in the list" {
  let t = native_chat(466.0, 678.0, true, side=70.0)
  let said = t.nav_said()
  // The short column keeps the bell; the workspace switch now belongs to the list heading.
  assert_true(said.contains("act/attention"))
  assert_false(said.contains("lead/workspaces"))
  assert_true(said.contains("page/chat/info"))
  assert_false(said.contains("page/chat/history"))
}

///|
/// The system's bar's tabs as handed (its second group's items), and the tab among them with a menu (the last slot's:
/// 更多), with its rows.
fn native_tabs(t : @ui.Tester) -> (Array[Json], Json, Array[Json]) raise {
  guard @json.parse(t.nav_said()) is Object(bar) else { fail("no bar") }
  guard bar.get("groups") is Some(Array(groups)) else { fail("no groups") }
  let tabs = items(Some(groups[1]), "items")
  let with_menu = tabs.filter(fn(i) { items(Some(i), "menu").length() > 0 })
  if with_menu.length() != 1 {
    fail("\{with_menu.length()} tabs with a menu: \{t.nav_said()}")
  }
  (tabs, with_menu[0], items(Some(with_menu[0]), "menu"))
}

///|
test "an iPhone Duo: the bar's first three places a tab each, the rest the rows of the next tab's menu (each with its dot), that tab the menu's place shown last" {
  let t = native_chat(951.0, 669.0, true, side=84.0)
  let tap = fn(id : String) {
    t.post(@hostapi.system_channel, "{\"nav\":\"\{id}\"}")
    t.run_for(@ui.move_most_ms)
  }
  let selected = fn() -> String raise {
    guard @json.parse(t.nav_said()) is Object(bar) else { fail("no bar") }
    text(Some(Json::object(bar)), "selected")
  }
  let (tabs, more, rows) = native_tabs(t)
  // (the three fixed tabs, then the menu's: the tab the first of its rows till another is shown)
  assert_eq([0, 1, 2, 3].map(fn(i) { text(Some(tabs[i]), "id") }), [
    "place/chats",
    "place/profiles",
    "place/stations",
    text(Some(rows[0]), "id"),
  ])
  assert_eq(text(Some(rows[0]), "id"), "place/files")
  assert_eq(text(Some(more), "id"), text(Some(rows[0]), "id"))
  assert_eq(text(Some(more), "title"), text(Some(rows[0]), "title"))
  assert_true(rows.length() >= 2, msg=t.nav_said())
  for r in rows {
    assert_true(text(Some(r), "id").has_prefix("place/"), msg=t.nav_said())
    assert_true(text(Some(r), "title") != "", msg=t.nav_said())
    // (no fixed tab's place among the rows; every row says whether a dot is beside it, and whether it is shown)
    assert_false(["place/chats", "place/profiles", "place/stations"].contains(text(Some(r), "id")))
    assert_true(field(Some(r), "dot") is Some(True | False), msg=t.nav_said())
    assert_true(field(Some(r), "checked") is Some(False), msg=t.nav_said())
  }
  assert_eq(selected(), "place/chats")
  // (the menu's last row chosen: its place shown, the tab standing for it and lit, its row ticked alone)
  let last = text(Some(rows[rows.length() - 1]), "id")
  tap(last)
  let (_, more, rows) = native_tabs(t)
  assert_eq(text(Some(more), "id"), last)
  assert_eq(selected(), last)
  assert_eq(rows.filter(fn(r) { field(Some(r), "checked") is Some(True) }).map(fn(r) { text(Some(r), "id") }), [last])
  // (a fixed tab chosen: the last tab still stands for the place shown from its menu last, no row ticked)
  tap("place/profiles")
  let (_, more, rows) = native_tabs(t)
  assert_eq(text(Some(more), "id"), last)
  assert_eq(selected(), "place/profiles")
  assert_eq(rows.filter(fn(r) { field(Some(r), "checked") is Some(True) }).length(), 0)
}

///|
test "an iPhone Duo: a tab left in one workspace and come back to in another shows the other's, not the chat open in the first" {
  let t = native_chat(951.0, 669.0, true, side=84.0)
  let tap = fn(id : String) {
    t.post(@hostapi.system_channel, "{\"nav\":\"\{id}\"}")
    t.run_for(@ui.move_most_ms)
  }
  let first_chat = fn() {
    app.nav.pages().iter().any(fn(p) { p is Chat(r) && r.station == "ws1/st1" && r.session == "s-c1" })
  }
  assert_true(first_chat())
  tap("place/files")
  tap("ws/ws2")
  tap("place/chats")
  if first_chat() {
    fail("ws2's chats show ws1's chat")
  }
  // (back in the first workspace its chats' tab is as it was left)
  tap("place/files")
  tap("ws/ws1")
  tap("place/chats")
  assert_true(first_chat())
}

///|
test "an Android foldable open, its gesture line over the app: the page's card to the screen's foot, not lifted over the line" {
  // (a Galaxy Z Fold's inner screen, Medium: the cards across; its navigation bar the gesture line's 24)
  let t = native_chat(750.0, 832.0, false, platform=2)
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":32,\"bottom\":24,\"left\":0,\"right\":0}}")
  t.run_for(@ui.move_most_ms)
  guard composer_and_page(t) is Some((b, p)) else { fail("no composer in a page") }
  // (as far from the screen's foot as from its side: not lifted over the line's room)
  assert_true(832.0 - (p.y + p.h) < 24.0, msg="the page's foot at \{p.y + p.h}")
  // (the composer in its foot corner, concentric with it as anywhere: taps go through the line, only its swipe is the
  // system's)
  assert_true(b.y + b.h < p.y + p.h, msg="the composer's foot at \{b.y + b.h}")
}

///|
test "an iPhone Duo on its side or upright, whatever the sidebar's width: the sidebar in use with the page beside it to be brought over, never both in use side by side" {
  for size in [(951.0, 669.0, 84.0), (669.0, 951.0, 0.0)] {
    let (w, h, side) = size
    for own in [@sfdesk.side_min, 240.0, @sfdesk.tape_side_max] {
      let at = "\{w}x\{h} \{own}"
      let t = native_chat(w, h, true, side~)
      @sfdesk.wide.side_w.set(own)
      t.frame()
      // the sidebar in use, what shows of the page beside it a press to bring it over
      assert_eq(@sfdesk.wide.tape_at.get(), @sfdesk.TapePane::Side, msg=at)
      assert_true(t.nav_said().contains("workspace-switch"), msg=at)
      guard covered(t, "收起侧边栏") is Some((px, _)) else { fail("\{at}: the page beside the sidebar not to be brought over") }
      // pressed: the page in use, the sidebar a strip at the window's left
      t.tap(px + 20.0, 400.0)
      t.run_for(@ui.move_most_ms)
      assert_eq(@sfdesk.wide.tape_at.get(), @sfdesk.TapePane::Page, msg=at)
      assert_false(t.nav_said().contains("workspace-switch"), msg=at)
      assert_true(near_at(covered(t, "展开侧边栏").map(fn(e) { e.1 }), @sfdesk.tape_shows), msg=at)
    }
  }
}

///|
test "an iPhone Duo on its side: a service alone in the side panel a card in it, its foot corner concentric with the panel's, the page cut to each of its corners" {
  let (w, h, side) = (951.0, 669.0, 84.0)
  let t = native_chat(w, h, true, side~, mode="chat-info", corner=59.0)
  // (the system's round action at the column's foot: the panel's foot left corner made concentric round it)
  let a = 48.67
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":0,\"bottom\":20,\"left\":0,\"right\":\{side}},\"nav_action\":{\"x\":\{w - 24.0 - a},\"y\":\{h - 24.0 - a},\"w\":\{a},\"h\":\{a}}}")
  t.run_for(@ui.move_most_ms)
  app.nav.push(Service("ws1/st1", "j-web"))
  t.frame()
  t.frame()
  t.run_for(@ui.move_most_ms)
  let holes = t.holes()
  assert_eq(holes.length(), 1, msg="the service's page")
  let (x, y, hw, hh) = holes[0]
  // the panel it is alone in (the tree's, an old view in it drawing the service: Tester::boxes_held): the roundest at
  // its foot left of those round it
  let mut panel : @ui.Laid? = None
  for b in t.boxes_held() {
    if b.radii.3 > 0.0 && b.x < x && x + hw <= b.x + b.w && b.y < y && y + hh < b.y + b.h &&
      (panel is None || panel.unwrap().w > b.w) {
      panel = Some(b)
    }
  }
  guard panel is Some(p) else { fail("no panel round the page") }
  // (the page's hole on whole device pixels, the panel's place as laid out: as near as a pixel)
  let near = fn(u : Double, v : Double) { (u - v).abs() < 0.5 }
  let room = p.y + p.h - (y + hh)
  assert_true(near(x - p.x, room), msg="the page \{x - p.x} from the panel's side, \{room} from its foot")
  let (r0, r1, r2, r3) = t.hole_corners()[0]
  assert_true(near(r3, @ui.concentric(p.radii.3, room)), msg="its foot left corner \{r3}, the panel's \{p.radii.3} \{room} out")
  // (the panel's foot corner the system's action's, rounder than the tape's: the page's not one radius all round)
  assert_true(r3 > r0 + 1.0, msg="its corners \{Repr((r0, r1, r2, r3))}")
  assert_true(t.views().iter().any(fn(s) { s.has_prefix("place ") && s.contains(" round \{r0} \{r1} \{r2} \{r3}") }), msg="told the host each")
  assert_eq(t.corner_faults(), [])
}

///|
/// The icon of the item of the bars handed last whose id is `id` (None: no such item).
fn nav_icon_of(t : @ui.Tester, id : String, field? : String = "icon") -> String? {
  let mut found : String? = None
  fn walk(j : Json) -> Unit {
    match j {
      Object(m) => {
        if m.get("id") is Some(String(s)) && s == id && found is None {
          found = match m.get(field) {
            Some(String(i)) => Some(i)
            _ => Some("")
          }
        }
        for _, v in m {
          walk(v)
        }
      }
      Array(a) =>
        for v in a {
          walk(v)
        }
      _ => ()
    }
  }
  walk(@json.parse(t.nav_said()) catch { _ => Json::null() })
  found
}

///|
test "an iPhone Duo: a chat's actions each its own in the system's bars, its history's switch the panel's icon open once that is open beside the chat" {
  let t = native_chat(669.0, 951.0, true)
  let id = "page/chat/history"
  assert_eq(nav_icon_of(t, id), Some(@sf.icon_path("panel-open")))
  assert_eq(nav_icon_of(t, id, field="title"), Some(@sf.t("web-pages.chat.openPanel")))
  assert_eq(nav_icon_of(t, "page/chat/info"), Some(@sf.icon_path("info")))
  t.post(@hostapi.system_channel, "{\"nav\":\"\{id}\"}")
  t.run_for(@ui.move_most_ms)
  assert_eq(nav_icon_of(t, id), Some(@sf.icon_path("panel-close")))
  assert_eq(nav_icon_of(t, id, field="title"), Some(@sf.t("web-pages.chat.closePanel")))
  t.post(@hostapi.system_channel, "{\"nav\":\"\{id}\"}")
  t.run_for(@ui.move_most_ms)
  assert_eq(nav_icon_of(t, id, field="title"), Some(@sf.t("web-pages.chat.openPanel")))
  // (none of the chat's own buttons by its title: its information button)
  assert_true(said_at(t, @sf.t("web-pages.chat.info")) is None)
  t.post(@hostapi.system_channel, "{\"nav\":\"page/chat/info\"}")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find(@sf.t("web-pages.chat.info.created")) is Some(_))
}

///|
test "an iPhone Duo: the chat's info chosen in the system's column opens its popover at the item in the frames that take it, no other input after" {
  let t = native_chat(951.0, 669.0, true, side=84.0)
  assert_true(t.at_rest())
  // (ⓘ chosen where the column has it: the host says where, the app draws only the frames it asks for after, as a
  // device does; the hand does nothing more. Taken by the island under the frame, after the page's was built: the
  // user's Duo, 2026-11-01, showed nothing till a finger moved)
  t.post(@hostapi.system_channel, "{\"nav\":\"page/chat/info\",\"at\":[867,40,84,44]}")
  t.frames_owed()
  assert_true(@sfdesk.chat_pops_open().0)
  assert_true(t.find(@sf.t("web-pages.chat.info.created")) is Some(_))
  // (beside the item chosen, not where the bell was last)
  guard t.semantics().iter().find_first(fn(s) { s.role == @ui.Role::Dialog }) is Some(d) else {
    fail("no popover in the semantics")
  }
  let (dx, dy, dw, _) = d.rect
  assert_true(dy >= 40.0 && dy < 84.0, msg="its top at \{dy}")
  assert_true(dx + dw <= 867.0, msg="its right edge at \{dx + dw}")
  // (its coming over in its own time, then at rest)
  t.run_for(@ui.move_most_ms)
  t.assert_idle()
  // (a phone's room, the user 2026-11-01: no pull request by itself, 全部 N 个 alone; its groups near one another, all
  // of it shorter than the 534 it was)
  let sems = t.semantics()
  guard sems.iter().find_first(fn(s) { s.role == @ui.Role::Dialog }) is Some(d) else { fail("no popover") }
  let (dx, dy, dw, dh) = d.rect
  let inside = sems.filter(fn(s) {
    let (x, y, _, _) = s.rect
    s.role != @ui.Role::Dialog && x >= dx && x < dx + dw && y >= dy && y < dy + dh
  })
  assert_false(inside.iter().any(fn(s) { s.role == @ui.Role::Link }), msg="a pull request's row in it")
  assert_true(inside.iter().any(fn(s) { s.label == @sf.t("web-main.things.pullsAll", args=[("n", "4")]) }))
  let rows = inside.filter(fn(s) { s.role == @ui.Role::Button && s.rect.2 > dw / 2.0 })
  for i in 1..<rows.length() {
    let (_, y0, _, h0) = rows[i - 1].rect
    let gap = rows[i].rect.1 - (y0 + h0)
    assert_true(gap <= 8.0, msg="\{rows[i].label} \{gap} under the row over it")
  }
  assert_true(dh < 534.0, msg="the popover \{dh} tall")
  // (chosen again: closed, in the frames that take it)
  t.post(@hostapi.system_channel, "{\"nav\":\"page/chat/info\",\"at\":[867,40,84,44]}")
  t.frames_owed()
  assert_false(@sfdesk.chat_pops_open().0)
  t.run_for(@ui.move_most_ms)
  assert_true(t.find(@sf.t("web-pages.chat.info.created")) is None)
  t.assert_idle()
}

///|
test "Duo side panel switch closes all tabs even when a job is in front of its history" {
  let t = native_chat(951.0, 669.0, true, side=84.0, mode="chat-tabs-side")
  let r : ChatRef = { station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" }
  assert_eq(side_now(r), (["s-c1", "jobs"], "jobs"))
  assert_eq(nav_icon_of(t, "page/chat/history", field="title"), Some(@sf.t("web-pages.chat.closePanel")))
  t.post(@hostapi.system_channel, "{\"nav\":\"page/chat/history\"}")
  t.run_for(@ui.move_most_ms)
  assert_eq(side_now(r), ([], ""))
  assert_eq(nav_icon_of(t, "page/chat/history", field="title"), Some(@sf.t("web-pages.chat.openPanel")))
  t.post(@hostapi.system_channel, "{\"nav\":\"page/chat/history\"}")
  t.run_for(@ui.move_most_ms)
  assert_eq(side_now(r), (["s-c1"], "s-c1"))
}

///|
/// The single workspace entry retains unread and invitation indicators.
fn workspaces_dot(t : @ui.Tester) -> Bool raise {
  guard @json.parse(t.nav_said()) is Object(bar) else { fail("no bar") }
  guard bar.get("floating") is Some(Array(items)) else { fail("no floating controls") }
  for i in items {
    let item = field(Some(i), "item")
    if text(item, "id") == "workspace-switch" {
      return field(item, "dot") is Some(True)
    }
  }
  fail("no workspace heading")
}

///|
test "an iPhone Duo: the workspace's button has a dot while another workspace has something waiting, none while nothing does" {
  // (the fixture's: ws2's chats unread, the others' mark `done`)
  let t = native_chat(951.0, 669.0, true, side=84.0)
  assert_true(workspaces_dot(t))
  new_run()
  let base = fixture("chat")
  let src : Source = {
    ..base,
    topic_read: fn(name, params) {
      if name == "workspaceMarks" {
        { value: Some({ "workspaces": { "ws1": {}, "ws2": {} } }), error: None, version: 1 }
      } else {
        base.topic(name, params).get().snapshot()
      }
    },
  }
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let q = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=951.0, h=669.0, platform=1)
  q.set_nav_able(true)
  q.post(@hostapi.system_channel, "{\"bars\":{\"top\":0,\"bottom\":20,\"left\":0,\"right\":84}}")
  q.run_for(@ui.move_most_ms)
  assert_false(workspaces_dot(q))
}

///|
/// The composer's width in the chat's page (the page's own width less its room), as last drawn.
fn composer_w(t : @ui.Tester) -> Double {
  match composer_field_rect(t) {
    Some((_, _, w, _)) => w
    None => 0.0
  }
}

///|
/// The composer's field where it is laid out: the window tree's lowest text field (the page made as nodes, its composer
/// at its foot; read out or not, as the page beside the sidebar or a panel in use on the tape is kept from what is read
/// out, tape_behind's, and a panel come over may have a field of its own), else the old view's editor.
fn composer_field_rect(t : @ui.Tester) -> (Double, Double, Double, Double)? {
  let mut field : @ui.SemNode? = None
  for s in t.semantics() {
    if s.role == TextField && (field is None || field.unwrap().rect.1 < s.rect.1) {
      field = Some(s)
    }
  }
  match field {
    Some(f) => Some(f.rect)
    None =>
      match t.boxes().search_by(fn(b) { b.kind == "editor" }) {
        Some(i) => {
          let b = t.boxes()[i]
          Some((b.x, b.y, b.w, b.h))
        }
        None => None
      }
  }
}

///|
test "an iPhone Duo on its side: details come over without taking another strip from chat beside the system column" {
  let (w, h, side) = (951.0, 669.0, 84.0)
  let t = native_chat(w, h, true, side~, mode="chat-info", corner=59.0)
  let src = fixture("chat-info")
  let from = composer_w(t)
  // (asked beside the chat: a plain press opens it over the whole window)
  t.hold_mods(@ui.mod_cmd)
  open_link_in(src, "https://still.fail/o/ws1/st1/s-c1?service=j-web")
  t.hold_mods(0)
  // (the move's first frame: the page as wide as it was, near enough, the panel coming in from the window's edge)
  t.run_for(@ui.frame_period_default)
  let first = composer_w(t)
  t.run_for(@ui.move_most_ms)
  let to = composer_w(t)
  assert_true((to - from).abs() < 0.5, msg="chat keeps its width: \{from} to \{to}")
  assert_true((first - from).abs() < 0.5, msg="no intermediate squeeze: \{from} to \{first}")
  assert_eq(@sfdesk.wide.tape_at.get(), @sfdesk.TapePane::Panel)
}

///|
test "an iPhone Duo on its side: the side panel closed while in use slides off as the page comes back, showing what it showed, then goes" {
  let (w, h, side) = (951.0, 669.0, 84.0)
  let t = native_chat(w, h, true, side~, mode="chat-info", corner=59.0)
  let src = fixture("chat-info")
  // (asked beside the chat: a plain press opens it over the whole window)
  t.hold_mods(@ui.mod_cmd)
  open_link_in(src, "https://still.fail/o/ws1/st1/s-c1?service=j-web")
  t.hold_mods(0)
  t.run_for(@ui.move_most_ms)
  t.run_for(@ui.move_most_ms)
  assert_eq(@sfdesk.wide.tape_at.get(), @sfdesk.TapePane::Panel)
  let (x0, _, _, _) = t.holes()[0]
  let r : ChatRef = { station: "ws1/st1", session: "s-c1", title: "", station_name: "" }
  side_change(r, "clear", None)
  t.run_for(@ui.move_most_ms / 2.0)
  // on its way: the page coming back, the panel's page still drawn, further right
  let holes = t.holes()
  assert_eq(holes.length(), 1, msg="the panel's page as it goes (\{Repr(@sfdesk.wide.tape_at.get())})")
  assert_true(holes[0].0 > x0 + 100.0 && holes[0].0 < w, msg="from \{x0}, on its way at \{holes[0].0}")
  t.run_for(@ui.move_most_ms * 2.0)
  assert_eq(@sfdesk.wide.tape_at.get(), @sfdesk.TapePane::Page)
  // there: gone
  assert_eq(t.holes().length(), 0)
  assert_eq(t.corner_faults(), [])
}

///|
test "an iPhone Duo: switching workspace from an open chat never restores the old workspace's last chat" {
  new_run()
  let base = fixture("chat")
  let src : Source = {
    ..base,
    topic_read: fn(name, params) {
      if name == "workspaceMarks" {
        { value: Some({ "workspaces": {
          "ws1": { "chat": { "station": "ws1/st1", "key": "s-c1" } },
          "ws2": {},
        } }), error: None, version: 1 }
      } else {
        base.topic(name, params).get().snapshot()
      }
    },
  }
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=951.0, h=669.0, platform=1)
  t.set_nav_able(true)
  t.set_rows_on_pixels(true)
  t.run_for(@ui.move_most_ms)
  assert_true(app.nav.top() is Chat(r) && r.station == "ws1/st1")
  t.post(@hostapi.system_channel, "{\"nav\":\"ws/ws2\"}")
  t.run_for(@ui.move_most_ms)
  assert_eq(app.picked.get(), "ws2")
  assert_true(app.nav.top() == NewChat, msg="the new workspace has no last chat")
}

///|
test "Duo HTML preview exposes close source and download in native bars" {
  let t = native_chat(951.0, 669.0, true, side=84.0, mode="chat-preview-html")
  t.run_for(@ui.move_most_ms)
  for id in ["lead/over/close", "over/source", "over/download"] {
    assert_true(t.nav_said().contains(id), msg=t.nav_said())
  }
  // (what its action there says: the other of 源码 and 预览, said again as each is chosen; its page let go while its
  // source shows, opened again after)
  let says = fn(words : String) { t.nav_said().contains("\"id\":\"over/source\",\"title\":\"" + words + "\"") }
  assert_true(says("源码"), msg=t.nav_said())
  t.post(@hostapi.system_channel, "{\"nav\":\"over/source\"}")
  t.draw()
  assert_true(viewer.get().unwrap().source)
  assert_true(says("预览") && viewer.get().unwrap().page is None, msg=t.nav_said())
  t.post(@hostapi.system_channel, "{\"nav\":\"over/source\"}")
  t.draw()
  assert_false(viewer.get().unwrap().source)
  assert_true(says("源码") && viewer.get().unwrap().page is Some(_), msg=t.nav_said())
  t.post(@hostapi.system_channel, "{\"nav\":\"lead/over/close\"}")
  t.run_for(@ui.move_most_ms)
  assert_true(viewer.get() is None)
}

///|
test "Duo new chat with a long draft and attachment keeps send above the keyboard" {
  new_run()
  let src = fixture("chat")
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=951.0, h=669.0, platform=1)
  t.set_nav_able(true)
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":0,\"bottom\":20,\"left\":0,\"right\":84}}")
  t.run_for(@ui.move_most_ms)
  t.post(@hostapi.system_channel, "{\"nav\":\"new\"}")
  t.run_for(@ui.move_most_ms)
  t.tap_text("做任何事")
  let draft = @sfbase.writing(src, "new:ws1")
  @sfbase.writing_add(src, draft, "ws1/st1", "照片.png", png_head())
  t.type_text("这是一段很长的输入，需要在键盘弹出时仍能看到发送按钮。\n".repeat(20))
  // (said from the window's foot down the side, ios_app.m ime_over: its top at 369)
  t.set_ime_inset(300.0)
  t.resize(951.0, 369.0)
  t.run_for(@ui.move_most_ms + @ui.move_most_ms)
  let send = t.semantics().filter(fn(s) { s.label == @sf.t("web-main.composer.send") })
  assert_eq(send.length(), 1)
  let (_, y, _, h) = send[0].rect
  assert_true(y >= 0.0 && y + h <= 369.5, msg="send at \{y}..\{y + h}")
}


///|
test "Duo inline HTML expanded uses the image viewer native bars and closes back to the chat" {
  let t = native_chat(951.0, 669.0, true, side=84.0, mode="chat-viz")
  viz_open_full("release.html", "ws1/st1", "s-c1", "work/s-c1/release.html", "s-c1")
  t.frame()
  t.frame()
  let said = t.nav_said()
  for id in ["lead/over/close", "over/download", "\"bare\":true"] {
    assert_true(said.contains(id), msg=said)
  }
  assert_false(said.contains("page/chat/"), msg=said)
  assert_true(t.find("返回") is None)
  let opened = opened_views(t, 2)
  let page = opened[opened.length() - 1]
  guard view_rect(t, page) is Some((x, _, w, _)) else { fail("no HTML page") }
  assert_true(x + w <= 951.0 - 84.0, msg="HTML ends at \{x + w}")
  t.post(@hostapi.system_channel, "{\"nav\":\"lead/over/close\"}")
  t.frame()
  t.frame()
  assert_true(@sfbase.viz_full.get() is None)
  assert_true(t.nav_said().contains("\"bare\":false"))
}

///|
test "Duo workspace heading opens the existing panel without a duplicate menu" {
  let t = native_chat(951.0, 669.0, true, side=84.0)
  assert_false(t.nav_said().contains("act/workspaces"))
  assert_true(t.nav_said().contains("workspace-switch"), msg=t.nav_said())
  assert_false(t.nav_said().contains("workspaces/manage"))
  t.frame()
  assert_true(t.nav_said().contains("workspace-switch"), msg=t.nav_said())
  t.post(@hostapi.system_channel, "{\"nav\":\"workspace-switch\"}")
  t.frame()
  assert_true(t.nav_said().contains("workspace-switch"))
  assert_true(t.nav_said().contains("sidebar/search"))
  t.run_for(@motion.pop_ms / 2.0)
  assert_true(t.nav_said().contains("workspace-switch"))
  assert_true(t.nav_said().contains("sidebar/search"))
  t.run_for(@ui.move_most_ms)
  assert_true(@sf.presenting())
  let panels = t.semantics().filter(fn(s) { !s.hidden && s.role == @ui.Role::Dialog })
  assert_true(panels.length() > 0)
  for p in panels {
    // (as tall as its few rows and their room, not the window's 669 less its margins: its rows' room grew with the
    // cards' 24, 2026-11-04, so no round figure just over what it was)
    assert_true(p.rect.3 < 669.0 * 0.7, msg="short workspace list stretched to \{p.rect.3}")
  }
  assert_true(t.nav_said().contains("workspace-switch"))
  assert_true(t.nav_said().contains("sidebar/search"))
  assert_true(t.nav_said().contains("sidebar/filter/mine"))
  assert_true(t.nav_said().contains("\"blocked\":true"))
  @sf.close_all_presented()
  t.frame()
  t.run_for(@motion.pop_out_ms / 2.0)
  for id in ["workspace-switch", "sidebar/search", "sidebar/filter/mine"] {
    assert_true(t.nav_said().contains(id), msg="missing during panel exit: \{id}")
  }
  assert_true(t.nav_said().contains("\"blocked\":true"))
  t.run_for(@ui.move_most_ms)
  assert_true(t.nav_said().contains("workspace-switch"))
  assert_false(t.nav_said().contains("\"blocked\":true"))
}

///|
test "Duo glass search opens the finder and hides the sidebar's native controls" {
  let t = native_chat(951.0, 669.0, true, side=84.0)
  assert_true(t.nav_said().contains("sidebar/search"))
  assert_true(t.nav_said().contains("sidebar/filter/mine"))
  t.post(@hostapi.system_channel, "{\"nav\":\"sidebar/filter/mine\"}")
  t.run_for(@ui.move_most_ms)
  assert_eq(app.filters.get("ws1"), Some("mine"))
  t.post(@hostapi.system_channel, "{\"nav\":\"sidebar/search\"}")
  t.run_for(@ui.move_most_ms)
  assert_true(@sfdesk.switcher_open())
  assert_false(t.nav_said().contains("sidebar/search"))
  assert_false(t.nav_said().contains("workspace-switch"))
}

///|
test "Duo sidebar glass circles share a baseline and keep their inset with a large outer corner" {
  for size in [(951.0, 669.0, 84.0), (669.0, 951.0, 0.0)] {
    let mut first_x : Double? = None
    for corner in [28.0, 59.0] {
      let t = native_chat(size.0, size.1, true, side=size.2, corners=[corner, corner, corner, corner])
      let spec = @json.parse(t.nav_said())
      let circles = items(Some(spec), "floating")
      assert_eq(circles.length(), 3)
      let x = number(Some(circles[0]), "x")
      guard t.words().filter(fn(word) { word.0 == "今天" }) is [(_, heading_x, _, _, _, _), ..] else {
        fail("day heading not drawn")
      }
      assert_true((x - heading_x).abs() < 0.5, msg="glass edge \{x}, day heading \{heading_x}")
      match first_x {
        Some(was) => assert_true((x - was).abs() < 0.5, msg="workspace shifted from \{was} to \{x}")
        None => first_x = Some(x)
      }
      let y = number(Some(circles[0]), "y")
      for circle in circles {
        assert_true((number(Some(circle), "y") - y).abs() < 0.5)
        if text(field(Some(circle), "item"), "id") != "workspace-switch" {
          assert_eq(number(Some(circle), "w"), number(Some(circle), "h"))
        }
      }
    }
  }
}

///|
test "Duo sidebar glass controls track the tape slide back from the chat page" {
  for size in [(669.0, 951.0, 0.0), (951.0, 669.0, 84.0)] {
    let t = native_chat(size.0, size.1, true, side=size.2)
    t.check_looks(false)
    guard covered(t, "收起侧边栏") is Some((px, _)) else { fail("page cover missing") }
    t.tap(px + 20.0, 400.0)
    t.run_for(@ui.move_most_ms)
    assert_eq(@sfdesk.wide.tape_at.get(), @sfdesk.TapePane::Page)
    assert_false(t.nav_said().contains("workspace-switch"))
    guard covered(t, "展开侧边栏") is Some((sx, _)) else { fail("sidebar cover missing") }
    t.tap(sx + 20.0, 400.0)
    // Mid-slide and at rest, native floating buttons must stay aligned with the painted sidebar.
    for span in [120.0, @ui.move_most_ms] {
      t.run_for(span)
      assert_eq(@sfdesk.wide.tape_at.get(), @sfdesk.TapePane::Side)
      let spec = @json.parse(t.nav_said())
      let circles = items(Some(spec), "floating")
      assert_eq(circles.length(), 3)
      let x = number(Some(circles[0]), "x")
      guard t.words().filter(fn(word) { word.0 == "今天" }) is [(_, heading_x, _, _, _, _), ..] else {
        fail("day heading not drawn")
      }
      assert_true((x - heading_x).abs() < 0.5, msg="\{size.0}x\{size.1} at +\{span}ms: glass edge \{x}, day heading \{heading_x}")
    }
    let spec = @json.parse(t.nav_said())
    let circles = items(Some(spec), "floating")
    let y = number(Some(circles[0]), "y")
    for circle in circles {
      assert_true(number(Some(circle), "x") >= 0.0, msg="off-screen floating control: \{Repr(circle)}")
      assert_true((number(Some(circle), "y") - y).abs() < 0.5)
    }
  }
}

///|
test "an iPhone Duo: the system's bars told as the app starts put the sidebar where they have it at once, moving nothing" {
  let t = native_chat(951.0, 669.0, true, side=84.0)
  assert_true(@sf.native_on())
  assert_true(!t.moving().join("\n").contains("a move of"), msg=t.moving().join("\n"))
}

///|
test "Duo files and settings have no legacy workspace switch" {
  let t = native_chat(951.0, 669.0, true, side=84.0)
  for id in ["place/files", "settings"] {
    t.post(@hostapi.system_channel, "{\"nav\":\"\{id}\"}")
    t.run_for(@ui.move_most_ms)
    assert_false(t.nav_said().contains("act/workspaces"))
    assert_false(t.nav_said().contains("lead/workspaces"))
  }
}

///|
test "non-native workspace panels retain their existing tall layout" {
  for platform in [0, 2] {
    let t = native_chat(951.0, 669.0, false, platform~)
    @sfpages.open_workspaces(fixture("chat"), At(32.0, 16.0, 150.0, 38.0))
    t.run_for(@ui.move_most_ms)
    let panels = t.semantics().filter(fn(s) { !s.hidden && s.role == @ui.Role::Dialog })
    assert_true(panels.length() > 0)
    assert_true(panels[0].rect.3 >= 450.0, msg="non-native panel height changed: \{panels[0].rect.3}")
  }
}

///|
test "Duo narrow chat reminder puts dismiss below its words" {
  let t = native_chat(469.0, 681.0, true, side=84.0, mode="chat-need")
  @sfdesk.wide.tape_ask.set(Some(@sfdesk.TapePane::Page))
  t.frame()
  t.run_for(@ui.move_most_ms)
  let (_, y) = t.find_last("忽略").unwrap()
  let (_, sy, _, sh) = t.rect_of(@sffixture.need_state.2).unwrap()
  assert_true(y >= sy + sh, msg="dismiss below the complete reminder text")
}

///|
test "Duo short system column keeps the complete chat menu reachable" {
  let t = native_chat(469.0, 681.0, true, side=84.0)
  @sfdesk.wide.tape_ask.set(Some(@sfdesk.TapePane::Page))
  t.frame()
  t.run_for(@ui.move_most_ms)
  assert_eq(nav_icon_of(t, "page/chat/info"), Some(@sf.icon_path("info")))
  t.post(@hostapi.system_channel, "{\"nav\":\"page/chat/info\"}")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find(@sf.t("web-pages.chat.info.created")) is Some(_))
}

///|
test "Duo's short column: the open side panel's close in the column, last of the page's, none of the panel's own" {
  let t = native_chat(466.0, 678.0, true, side=70.0)
  let r : ChatRef = { station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" }
  let close = @sf.t("web-pages.chat.closePanel")
  assert_true(nav_icon_of(t, "page/side/close") is None)
  side_change(r, "open", Some("s-c1"))
  // (the chat or the sidebar in use: none, the close is the panel's alone)
  for pane in [@sfdesk.TapePane::Page, @sfdesk.TapePane::Side] {
    @sfdesk.wide.tape_ask.set(Some(pane))
    t.frame()
    t.run_for(@ui.move_most_ms)
    assert_eq(@sfdesk.wide.tape_at.get(), pane)
    assert_true(nav_icon_of(t, "page/side/close") is None, msg="the panel not in use")
  }
  @sfdesk.wide.tape_ask.set(Some(@sfdesk.TapePane::Panel))
  t.frame()
  t.run_for(@ui.move_most_ms)
  assert_eq(@sfdesk.wide.tape_at.get(), @sfdesk.TapePane::Panel)
  assert_eq(nav_icon_of(t, "page/side/close"), Some(@sf.icon_path("close")))
  let said = t.nav_said()
  assert_true(said.find("page/chat/info").unwrap() < said.find("page/side/close").unwrap(), msg=said)
  assert_false(t.semantics().iter().any(fn(s) { s.label == close && !s.hidden }), msg="the panel's own left")
  t.post(@hostapi.system_channel, "{\"nav\":\"page/side/close\"}")
  t.run_for(@ui.move_most_ms)
  assert_eq(side_now(r).0.length(), 0)
  assert_true(nav_icon_of(t, "page/side/close") is None, msg="gone with the panel")
}

///|
test "Duo chat menu covers sidebar glass until its exit finishes" {
  let t = native_chat(669.0, 951.0, true)
  assert_true(t.nav_said().contains("workspace-switch"))
  t.post(@hostapi.system_channel, "{\"nav\":\"page/chat/info\",\"at\":[270,0,44,44]}")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find(@sf.t("web-pages.chat.info.created")) is Some(_))
  for id in ["workspace-switch", "sidebar/search", "sidebar/filter"] {
    assert_false(t.nav_said().contains(id), msg="covered control: \{id}")
  }
  t.post(@hostapi.system_channel, "{\"nav\":\"page/chat/info\",\"at\":[270,0,44,44]}")
  t.frame()
  t.run_for(@motion.pop_out_ms / 2.0)
  for id in ["workspace-switch", "sidebar/search", "sidebar/filter"] {
    assert_false(t.nav_said().contains(id), msg="control returned during exit: \{id}")
  }
  t.run_for(@ui.move_most_ms)
  assert_true(t.nav_said().contains("workspace-switch"))
}

///|
test "Duo screen panels toggle through native events, switch without stacking and light the active action" {
  // (控制中心 and 按键, the screen's panels in the system's bar since 2026-11-12: the rest is 控制中心's; the mode's
  // action lit while driving, apart from them)
  new_run()
  let src = fixture("screen-live")
  open_fixture_over("screen-live", src)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=951.0, h=669.0, platform=1)
  t.set_nav_able(true)
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":0,\"bottom\":20,\"left\":0,\"right\":84}}")
  t.run_for(@ui.move_most_ms)
  let lit_panels = fn() { @sf.native_over.active.filter(fn(a) { a != "over/screen-mode" }) }
  for id in ["center", "keys"] {
    t.post(@hostapi.system_channel, "{\"nav\":\"over/screen-\{id}\",\"at\":[879,480,48,48]}")
    t.run_for(@ui.move_most_ms)
    let panels = t.semantics().filter(fn(s) { !s.hidden && s.role == @ui.Role::Dialog })
    assert_eq(panels.length(), 1)
    let (x, _, w, _) = panels[0].rect
    assert_true(x + w <= 867.0, msg="\{id}: panel \{x} + \{w}")
    assert_eq(lit_panels(), ["over/screen-\{id}"])
    let bar = @json.parse(t.nav_said())
    let mut lit = false
    for group in items(Some(bar), "groups") {
      for item in items(Some(group), "items") {
        if text(Some(item), "id") == "over/screen-\{id}" { lit = flag(Some(item), "prominent") }
      }
    }
    assert_true(lit)
  }
  t.post(@hostapi.system_channel, "{\"nav\":\"over/screen-keys\",\"at\":[879,480,48,48]}")
  t.run_for(@ui.move_most_ms)
  assert_false(@sf.presenter_visible())
  assert_eq(lit_panels(), [])
}

///|
test "an iPhone Duo turned upright with 控制中心 open from its column: the panel closes as the bars go across the top, not left where the item was; pressed there again it opens" {
  // (the system says where an item is only as it is pressed: a panel opened at the column's item, kept on, would stay
  // at the side the column was on)
  new_run()
  let src = fixture("screen-live")
  open_fixture_over("screen-live", src)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=951.0, h=669.0, platform=1)
  t.set_nav_able(true)
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":0,\"bottom\":20,\"left\":0,\"right\":84}}")
  t.run_for(@ui.move_most_ms)
  let quick = @sf.t("web-pages.screen.quick")
  let lit = fn() raise {
    let mut on = false
    for group in items(Some(@json.parse(t.nav_said())), "groups") {
      for item in items(Some(group), "items") {
        if text(Some(item), "id") == "over/screen-center" { on = flag(Some(item), "prominent") }
      }
    }
    on
  }
  // on its side: 控制中心 pressed in the column
  t.post(@hostapi.system_channel, "{\"nav\":\"over/screen-center\",\"at\":[879,480,48,48]}")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find(quick) is Some(_), msg="控制中心 open on its side")
  assert_true(lit(), msg="控制中心 lit on its side")
  // turned upright: the bars across the top, none down the side
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":59,\"bottom\":90,\"left\":0,\"right\":0}}")
  t.draw()
  t.run_for(@ui.move_most_ms)
  assert_false(@sf.presenter_visible(), msg="the panel closed as the bars turned")
  assert_false(t.find(quick) is Some(_), msg="控制中心's words gone as the bars turned")
  assert_false(lit(), msg="控制中心 no longer lit")
  // pressed again, at its item across the top
  t.post(@hostapi.system_channel, "{\"nav\":\"over/screen-center\",\"at\":[700,8,44,44]}")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find(quick) is Some(_), msg="控制中心 open again upright")
  assert_true(lit(), msg="控制中心 lit upright")
}

///|
/// How long after it is opened the other chat's view is read (the test's core: past the most a page's coming is held
/// for, the chat then drawn with nothing read a while).
let other_chat_read_ms : Double = 3000.0

///|
test "an iPhone Duo on its side: another chat opened, its view read a while later: the chat's actions stay in the system's bars as they were till its own come, never taken away between" {
  reset()
  let base = fixture("chat")
  // (the other chat's view read other_chat_read_ms after it is asked for: past the most its coming is held for)
  let read = @signals.signal(false)
  let src : Source = {
    ..base,
    topic_read: fn(name, params) {
      if Json::object(params).stringify().contains("s-c2") && !read.get() {
        return { value: None, error: None, version: 0 }
      }
      base.topic(name, params).get().snapshot()
    },
  }
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=951.0, h=669.0, platform=1, nav_able=true)
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":0,\"bottom\":20,\"left\":0,\"right\":84}}")
  t.run_for(@ui.move_most_ms)
  let before = t.nav_said()
  assert_true(nav_icon_of(t, "page/chat/archive") is Some(_), msg=before)
  @sffixture.fix_later(other_chat_read_ms, fn() { read.set(true) })
  t.tap_text("首页的列表改成按天分组")
  // (each frame till it is read: the same bars handed, the system's buttons left as they are)
  while !read.get() {
    t.frame()
    if !read.get() {
      assert_eq(t.nav_said(), before)
    }
  }
  // (read: its own, the archive gone where it has nothing to archive)
  t.run_for(@ui.move_most_ms)
  assert_true(nav_icon_of(t, "page/chat/info") is Some(_), msg=t.nav_said())
  assert_true(nav_icon_of(t, "page/chat/history") is Some(_), msg=t.nav_said())
  assert_true(nav_icon_of(t, "page/chat/archive") is None, msg=t.nav_said())
}

///|
/// A picture looked at on an iPhone Duo (`w` by `h`, its column `side` wide), marking begun from the system's bars (their
/// 标注图片), then its own bar's 取消 tapped (`frames`: the frame after drawn before what is looked at; else none):
/// whether the system's bars were on as it marked, whether 标注图片 was handed them then, how many of the window's
/// tree's own buttons said 取消 there were; whether it was still marking as the finger lifted, and after; whether
/// 标注图片 is handed them again, and how many of the tree's buttons say 取消 then.
fn duo_marking(w : Double, h : Double, side : Double, frames : Bool) -> ((Bool, Bool, Int), (Bool, Bool), (Bool, Int)) raise {
  let t = native_chat(w, h, true, side~, mode="chat-preview-image")
  t.run_for(@ui.move_most_ms)
  assert_true(@sf.native_on(), msg="the system's bars")
  assert_true(t.nav_said().contains("over/mark"), msg=t.nav_said())
  t.post(@hostapi.system_channel, "{\"nav\":\"over/mark\"}")
  t.draw()
  assert_true(marking.on, msg="marking")
  let cancel = pv("common.cancel")
  let cancels = fn() {
    @ui.view_tree().unwrap().said_order().filter(fn(s) {
      match s.said {
        Some(said) => said.role == Button && said.label == cancel
        None => false
      }
    }).length()
  }
  let marked = (@sf.native_on(), t.nav_said().contains("over/mark"), cancels())
  let (x, y, bw, bh) = t.get(Button, label=cancel).rect
  t.touch(0, x + bw / 2.0, y + bh / 2.0)
  t.touch(2, x + bw / 2.0, y + bh / 2.0)
  let let_go = marking.on
  if frames {
    t.draw()
  }
  let left = (let_go, marking.on)
  t.run_for(@ui.move_most_ms)
  (marked, left, (t.nav_said().contains("over/mark"), cancels()))
}

///|
test "a picture marked on an iPhone Duo, upright and on its side: its own bar the window's tree's while it marks beside the system's; 取消 leaves marking as the finger lifts, the frames drawn after or none, 标注图片 handed back to the system's bars, the bar's nodes gone" {
  for duo in [(390.0, 844.0, 0.0), (951.0, 669.0, 84.0)] {
    let (w, h, side) = duo
    for frames in [true, false] {
      let (marked, left, back) = duo_marking(w, h, side, frames)
      let at = "\{w} frames \{frames}"
      assert_eq(left, (false, false), msg="\{at}: marking left as the finger lifts")
      assert_eq(marked, (true, false, 1), msg="\{at}: marking beside the system's bars, its 取消 the tree's")
      assert_eq(back, (true, 0), msg="\{at}: 标注图片 handed back, no 取消 of the tree's")
    }
  }
}

///|
test "a picture looked at and marked on an iPhone Duo on its side: laid out clear of the system's column (its ground under it), the picture in the middle of what is left, what the marking bar's own presses all of it clear of the column" {
  let t = native_chat(951.0, 669.0, true, side=84.0, mode="chat-preview-image")
  t.run_for(@ui.move_most_ms)
  assert_true(@sf.native_on(), msg="the system's bars")
  assert_eq(@sf.native_clear(), 84.0)
  let clear = 951.0 - 84.0
  // (the picture in the middle of what is clear of the column)
  let (x, _, w, _) = viewer.get().unwrap().zoom.rect_at(t.time()).unwrap()
  assert_true((x + w / 2.0 - clear / 2.0).abs() < 0.5, msg="its middle \{x + w / 2.0}, what is clear's \{clear / 2.0}")
  t.post(@hostapi.system_channel, "{\"nav\":\"over/mark\"}")
  t.run_for(@ui.move_most_ms)
  assert_true(marking.on && @sf.native_on(), msg="marking beside the system's bars")
  // (each of the bar's own and the tools', whole, clear of the column)
  let pressed = t.semantics().filter(fn(s) { s.role == @ui.Role::Button && !s.hidden && s.rect.2 > 0.0 })
  assert_true(pressed.iter().any(fn(s) { s.label == pv("common.cancel") }), msg="取消 there")
  for s in pressed {
    let (bx, _, bw, _) = s.rect
    assert_true(bx + bw <= clear + 0.5, msg="\{s.label} under the system's column: \{Repr(s.rect)}")
  }
}

///|
test "an iPhone Duo on its side: the sidebar's edge held by a finger that wanders a little, then dragged; one that wanders off is not" {
  let t = native_chat(951.0, 669.0, true, side=84.0)
  let (x, _, w, _) = t.get(Separator, label="调整侧边栏宽度").rect
  let x = x + w / 2.0
  let from = @sfdesk.wide.side_w.get()
  // (a finger held still is never quite still: 6 across and down while it is held, within @ui.hold_slop; the width
  // goes as far as the finger from where it went down)
  t.press_at(x, 300.0)
  t.run_for(@ui.tap_indication_ms)
  t.move_to(x + 6.0, 306.0)
  t.run_for(@ui.long_press_ms)
  t.move_to(x + 40.0, 306.0)
  t.move_to(x + 60.0, 306.0)
  t.release(x + 60.0, 306.0)
  t.draw()
  assert_eq(@sfdesk.wide.side_w.get(), from + 60.0)
  // past it before it is held: not the edge's
  let x = x + 60.0
  t.press_at(x, 300.0)
  t.run_for(@ui.tap_indication_ms)
  t.move_to(x + 12.0, 300.0)
  t.run_for(@ui.long_press_ms)
  t.move_to(x + 60.0, 300.0)
  t.release(x + 60.0, 300.0)
  t.draw()
  assert_eq(@sfdesk.wide.side_w.get(), from + 60.0)
}

///|
test "a picture looked at on an iPhone Duo, the language changed while it is (the core's prefs saying another): its actions in the system's bars said in the new one, nothing else of it changed" {
  new_run()
  let lang = @signals.signal("zh")
  let base = fixture("chat-preview-image")
  // (the core's prefs saying the language `lang` has, as they are read each frame)
  let src : Source = {
    ..base,
    topic_read: fn(name, params) {
      let got = base.topic(name, params).get().snapshot()
      match (name, got.value) {
        ("prefs", Some(Object(m))) => {
          let o = m.copy()
          o["lang"] = Json::string(lang.get())
          { ..got, value: Some(Json::object(o)) }
        }
        _ => got
      }
    },
  }
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=951.0, h=669.0, platform=1, nav_able=true)
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":0,\"bottom\":20,\"left\":0,\"right\":84}}")
  t.run_for(@ui.move_most_ms)
  t.run_for(@ui.move_most_ms)
  let before = nav_icon_of(t, "lead/over/close", field="title")
  assert_eq(before, Some(@sf.t("common.close")), msg="close, in the language it was")
  lang.set("en")
  // (the frame that shows what the test changed: the prefs read again as it is built, the language said from them)
  t.draw()
  let want = @sf.t("common.close")
  assert_true(want != before.unwrap_or(""), msg="another language: \{want}")
  assert_eq(nav_icon_of(t, "lead/over/close", field="title"), Some(want), msg="close, in the new one")
}

///|
test "a picture looked at on an iPhone Duo over a page of its own actions there (a screen's): the system's bars the picture's, the page under it built again as its screen's state changes; closed, the page's again" {
  new_run()
  let src = fixture("screen-live")
  open_fixture_over("screen-live", src)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=951.0, h=669.0, platform=1)
  t.set_nav_able(true)
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":0,\"bottom\":20,\"left\":0,\"right\":84}}")
  t.run_for(@ui.move_most_ms)
  assert_true(t.nav_said().contains("lead/over/screen-close"), msg="the screen's: \{t.nav_said()}")
  // (a picture of the chat's opened over it)
  let (a, _) = preview_files().iter().find_first(fn(f) { f.0.name == "界面草图.png" }).unwrap()
  open_preview("ws1/st1", "s-c1", a, steps=NoSteps)
  t.run_for(@ui.move_most_ms)
  assert_true(viewer.get() is Some(v) && v.in_tree, msg="the window's tree's viewer")
  let fitted = viewer.get().unwrap().zoom.fitted
  assert_true(t.nav_said().contains("over/mark"), msg="the picture's: \{t.nav_said()}")
  // (the screen's state changed under it, as its core says it: another on it; the page built again, saying it is up
  // again, the line of who is on it in its actions; nothing of the picture's changed)
  @sfpages.screen_fix_others(["李雷", "韩梅梅"])
  for i in 0..<3 {
    t.frame_at(t.time() + @ui.frame_period_default)
    let said = t.nav_said()
    assert_true(said.contains("lead/over/close") && said.contains("over/mark"), msg="frame \{i}: the picture's: \{said}")
    assert_false(said.contains("screen-close"), msg="frame \{i}: none of the screen's: \{said}")
  }
  assert_eq(viewer.get().unwrap().zoom.fitted, fitted, msg="the picture's zoom as it was")
  // closed: the screen's again
  t.post(@hostapi.system_channel, "{\"nav\":\"lead/over/close\"}")
  t.run_for(@ui.move_most_ms)
  assert_true(viewer.get() is None, msg="closed")
  assert_true(t.nav_said().contains("lead/over/screen-close"), msg="the screen's again: \{t.nav_said()}")
  // (as it said it last, under the picture: its panels' actions; who is on it is 控制中心's now)
  assert_true(nav_icon_of(t, "over/screen-center") is Some(_), msg=t.nav_said())
  assert_true(nav_icon_of(t, "over/screen-keys") is Some(_), msg=t.nav_said())
}

///|
test "an iPhone Duo on its side: a finger's swipe across the page, wherever on it, brings the sidebar over, the hand not going to the window's edge" {
  let t = native_chat(951.0, 669.0, true, side=84.0)
  @sfdesk.bring_page()
  t.run_for(@ui.move_most_ms)
  assert_eq(@sfdesk.wide.tape_at.get(), @sfdesk.TapePane::Page)
  t.drag(500.0, 400.0, 700.0, 400.0, steps=8)
  t.run_for(@ui.move_most_ms)
  assert_eq(@sfdesk.wide.tape_at.get(), @sfdesk.TapePane::Side)
}

///|
test "an iPhone Duo: the chat's … in the system's bars is a menu of the system's own, its rows the chat's menu's, a row chosen run" {
  let t = native_chat(951.0, 669.0, true, side=84.0)
  let said = t.nav_said()
  // (its rows as the page's menu has them: the chat's own group, a line, where else it goes; no line closing it)
  for s in ["\"id\":\"page/chat/more/0\",\"title\":\"" + @sf.t("web-main.chat.rename") + "\"", "\"id\":\"-\"", @sf.t("web-main.chat.share")] {
    if !said.contains(s) {
      fail("the chat's … handed holds no \{s}: \{said}")
    }
  }
  assert_false(said.contains("\"id\":\"-\",\"title\":\"\",\"checked\":false,\"icon\":\"\"}]"), msg=said)
  // the first row chosen in the system's menu: 重命名 asked
  t.post(@hostapi.system_channel, "{\"nav\":\"page/chat/more/0\"}")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find(@sf.t("android-chat.rename.title")) is Some(_))
}

///|
test "an iPhone Duo: the chat's station's screens a button of the system's bars, a dot on it while an agent drives one; the short column leaves it to the page" {
  let t = native_chat(951.0, 669.0, true, side=84.0, mode="chat-agent-screens")
  let said = t.nav_said()
  assert_true(said.contains("page/chat/screen"), msg=said)
  assert_eq(nav_icon_of(t, "page/chat/screen", field="title"), Some(@sf.t("web-pages.chat.screen")))
  assert_true(said.contains("\"id\":\"page/chat/screen\",\"title\":\"" + @sf.t("web-pages.chat.screen") + "\",\"icon\":\"" + @sf.icon_path("monitor") + "\",\"dot\":true"), msg=said)
  // (none of the page's own)
  assert_true(said_at(t, @sf.t("web-pages.chat.screen")) is None)
  // the short column (the outer screen): no button of its own there, the first row of the chat's …, its dot on that
  let s = native_chat(466.0, 678.0, true, side=70.0, mode="chat-agent-screens")
  assert_false(s.nav_said().contains("\"id\":\"page/chat/screen\""))
  assert_eq(nav_icon_of(s, "page/chat/more/0", field="title"), Some(@sf.t("web-pages.chat.screen")))
  assert_true(s.nav_said().contains("\"id\":\"page/chat/more\",\"title\":\"" + @sf.t("common.more") + "\",\"icon\":\"" + @sf.icon_path("more") + "\",\"dot\":true"), msg=s.nav_said())
}

///|
test "Duo chat's services go in the system's column, opening beside it" {
  let t = native_chat(951.0, 669.0, true, side=84.0, mode="chat-jobs")
  assert_eq(nav_icon_of(t, "page/chat/jobs"), Some(@sf.icon_path("web")))
  let services = @sf.t("web-main.jobs.services")
  assert_false(t.semantics().iter().any(fn(s) { s.label == services }), msg="the page's own button left in the title bar")
  t.post(@hostapi.system_channel, "{\"nav\":\"page/chat/jobs\",\"at\":[867,120,84,44]}")
  t.frames_owed()
  assert_true(@sfdesk.chat_pops_open().1)
  guard t.semantics().iter().find_first(fn(s) { s.role == @ui.Role::Dialog }) is Some(d) else {
    fail("no popover in the semantics")
  }
  assert_true(d.rect.0 + d.rect.2 <= 867.0, msg="its right edge at \{d.rect.0 + d.rect.2}")
}

///|
test "Duo's short column has the chat's services in its …, none in the page" {
  let t = native_chat(469.0, 681.0, true, side=84.0, mode="chat-jobs")
  @sfdesk.wide.tape_ask.set(Some(@sfdesk.TapePane::Page))
  t.frame()
  t.run_for(@ui.move_most_ms)
  assert_true(nav_icon_of(t, "page/chat/jobs") is None)
  let services = @sf.t("web-main.jobs.services")
  assert_false(t.semantics().iter().any(fn(s) { s.label == services }), msg="the page's own button left in the title bar")
  assert_eq(nav_icon_of(t, "page/chat/more/0", field="title"), Some(services), msg=t.nav_said())
  // chosen: its popover
  t.post(@hostapi.system_channel, "{\"nav\":\"page/chat/more/0\"}")
  t.frames_owed()
  assert_true(@sfdesk.chat_pops_open().1)
}

///|
test "Duo background-only chat hides page/chat/jobs in the system's column" {
  new_run()
  let base = fixture("chat-jobs")
  let src : Source = {
    ..base,
    topic_read: fn(name, params) {
      let got = base.topic(name, params).get().snapshot()
      if name == "chatJobs" {
        return { ..got, value: Some({ "hasJobs": true, "hasServices": false, "backgroundCount": 1, "jobs": [], "alarm": Json::null(), "serviceAlarm": Json::null() }) }
      }
      got
    },
  }
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=951.0, h=669.0, platform=1, nav_able=true)
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":0,\"bottom\":20,\"left\":0,\"right\":84}}")
  t.run_for(@ui.move_most_ms)
  assert_true(nav_icon_of(t, "page/chat/jobs") is None, msg=t.nav_said())
}

///|
test "Duo chat's screens menu opens beside the column, not over it" {
  let t = native_chat(951.0, 669.0, true, side=84.0, mode="chat-station-screens")
  assert_true(nav_icon_of(t, "page/chat/screen") is Some(_), msg=t.nav_said())
  t.post(@hostapi.system_channel, "{\"nav\":\"page/chat/screen\",\"at\":[867,120,84,44]}")
  t.frames_owed()
  t.run_for(@ui.move_most_ms)
  guard t.semantics().iter().find_first(fn(s) { s.role == @ui.Role::Menu }) is Some(m) else {
    fail("no menu in the semantics")
  }
  assert_true(m.rect.0 + m.rect.2 <= 867.0, msg="its right edge at \{m.rect.0 + m.rect.2}")
  assert_true(m.rect.1 >= 120.0, msg="its top at \{m.rect.1}")
}

///|
test "a screen alone in a chat's panel on an iPhone Duo: its × at the end of its own bar, the system's bars' switch the panel's as for any panel" {
  let t = native_chat(669.0, 951.0, true, mode="chat-screen-tab")
  // (the panel brought over, in use)
  @sfdesk.wide.tape_ask.set(Some(@sfdesk.TapePane::Panel))
  t.frame()
  t.run_for(@ui.move_most_ms)
  assert_eq(@sfdesk.wide.tape_at.get(), @sfdesk.TapePane::Panel)
  // (the chat's panel switch in the bars as it is with any panel open: no × among the chat's actions)
  assert_eq(nav_icon_of(t, "page/chat/history"), Some(@sf.icon_path("panel-close")))
  assert_true(t.find(@sf.t("web-pages.chat.closePanel")) is None, msg="no row of the panel's over its bar")
  // its own × at the end of its one row, after 只看/控制 and 控制中心
  guard said_at(t, @sf.t("android-misc.screen.close")) is Some((cx, cy, cw, ch)) else { fail("no × of its own") }
  guard said_at(t, @sf.t("web-pages.screen.panel")) is Some((px, _, pw, _)) else { fail("no 控制中心") }
  assert_true(px + pw <= cx + 0.5, msg="控制中心 at \{px}..\{px + pw}, × at \{cx}")
  // pressed: the panel gone, the switch's icon the panel's open
  t.tap(cx + cw / 2.0, cy + ch / 2.0)
  t.run_for(@ui.move_most_ms)
  assert_eq(nav_icon_of(t, "page/chat/history"), Some(@sf.icon_path("panel-open")))
  assert_true(said_at(t, @sf.t("android-misc.screen.close")) is None)
}

///|
test "a new chat on an iPhone Duo: its 文件 among the page's actions in the system's bars, none of its own over the page" {
  for size in [(669.0, 951.0, 0.0), (951.0, 669.0, 84.0)] {
    let (w, h, side) = size
    let at = "\{w}x\{h}"
    let t = native_chat(w, h, true, side~, mode="newchat-lend")
    @sfdesk.new_chat()
    t.run_for(@ui.move_most_ms)
    assert_true(app.nav.top() is NewChat, msg=at)
    assert_true(@sfdesk.wide.tape.get(), msg=at)
    let files = @sf.t("web-pages.chat.files")
    assert_true(nav_icon_of(t, "page/new/files") is Some(_), msg="\{at}: the bars handed hold no 文件: \{t.nav_said()}")
    assert_true(said_at(t, files) is None, msg="\{at}: 文件 drawn on the page too")
    // chosen there: its 文件 panel beside it, with the panel's own close
    t.post(@hostapi.system_channel, "{\"nav\":\"page/new/files\"}")
    t.frames_owed()
    t.run_for(@ui.move_most_ms)
    assert_true(said_at(t, @sf.t("web-pages.chat.closePanel")) is Some(_), msg="\{at}: no 文件 panel opened from the bars")
  }
}

///|
test "a new chat where the stations lend their files, no system's bars: its 文件 over the page as it was" {
  let t = native_chat(951.0, 669.0, false, mode="newchat-lend")
  @sfdesk.new_chat()
  t.run_for(@ui.move_most_ms)
  assert_true(said_at(t, @sf.t("web-pages.chat.files")) is Some(_))
  assert_false(t.nav_said().contains("page/new/files"))
}

///|
test "an iPhone Duo upright: a picture waiting in the composer, rounder than a card at the screen's foot, keeps a block's corners, standing in concentric with it" {
  new_run()
  let src = fixture("chat")
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=669.0, h=951.0, platform=1, window_corner=59.0, nav_able=true)
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":0,\"bottom\":20,\"left\":0,\"right\":0}}")
  t.run_for(@ui.move_most_ms)
  // (each frame held to the corner rule: before, the picture stood 8 in as round as 31, a circle)
  let w = @sfbase.writing(src, "ws1/st1:s-c1")
  @sfbase.writing_add(src, w, "ws1/st1", "新图片.png", png_head())
  t.run_for(@ui.move_most_ms)
  // (the composer's corner, a box now, concentric with the screen's: rounder than a card's, as it is drawn)
  guard composer_and_page(t) is Some((box, _)) else { fail("no composer in a page") }
  let corner = box.radii.3
  assert_true(corner > @sf.card_corner, msg="\{corner}")
  let picture = @sfbase.writing_pictures[text(Some(w.files.get()[0]), "id")]
  let clips = t.drawn_image_clips()
  let shown = t.drawn_instances().filter(fn(a) { a[5] == 4.0 }).mapi(fn(k, a) { (a, clips[k]) }).filter(fn(p) {
    t.image_src(p.0[20].to_int()) == picture
  })
  assert_true(shown.length() > 0, msg="the picture waiting was not drawn")
  for p in shown {
    let (_, (r0, r1, r2, r3)) = p.1
    assert_eq([r0, r1, r2, r3], [@sf.row_corner, @sf.row_corner, @sf.row_corner, @sf.row_corner])
  }
}

///|
test "an iPhone Duo upright and on its side: the pane off the tape (连接 and 用量, with no sidebar of their own; the safe mode's wait) under the system's bars at the top, nothing of it pressed or drawn there" {
  for p in [(669.0, 951.0, 82.0, 0.0), (951.0, 669.0, 24.0, 84.0)] {
    let (w, h, top, side) = p
    for state in ["connects", "usage", "lock-waiting"] {
      new_run()
      let mode = if state == "lock-waiting" { state } else { "chat" }
      let src = fixture(mode)
      open_fixture_over(mode, src)
      let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h~, platform=1, nav_able=true)
      t.post(@hostapi.system_channel, "{\"bars\":{\"top\":\{top},\"bottom\":34,\"left\":0,\"right\":\{side}}}")
      t.run_for(@ui.move_most_ms)
      if state != "lock-waiting" {
        @sfbase.go_place(state) |> ignore
        t.run_for(@ui.move_most_ms)
      }
      let at = "\{w}x\{h} \{state}"
      assert_false(@sfdesk.wide.tape.get(), msg=at)
      let faults = under_status_bar(t, w, top)
      if faults.length() > 0 {
        fail("\{at}: \{faults.length()} under the system's bars, the first \{faults[0]}")
      }
    }
  }
}

///|
/// The fixture's chat with a tab of its station's browser open in its panel (chat-browser-tab), on an iPhone Duo open on
/// its side (951×669, the system's column 84 down its trailing edge), the page brought over (the panel beside it under
/// the column, as a card pressed in the chat finds it): how many views of the screen were asked and let go of so far.
fn duo_browser_tab() -> (@ui.Tester, Ref[Int], Ref[Int]) raise {
  new_run()
  let base = fixture("chat-browser-tab")
  @sfpages.open_screen_fixture("chat-browser-tab")
  let views = Ref(0)
  let cancels = Ref(0)
  let src : Source = {
    ..base,
    stream: fn(name, params, bytes, on_value, done) {
      if name == "screen.view" {
        views.val += 1
      }
      (base.stream)(name, params, bytes, on_value, done)
    },
    cancel: fn(id) {
      cancels.val += 1
      (base.cancel)(id)
    },
  }
  open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=951.0, h=669.0, platform=1, nav_able=true)
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":0,\"bottom\":20,\"left\":0,\"right\":84}}")
  t.run_for(@ui.move_most_ms)
  @sfdesk.wide.tape_ask.set(Some(@sfdesk.TapePane::Page))
  t.frame()
  t.run_for(@ui.move_most_ms)
  assert_eq(@sfdesk.wide.tape_at.get(), @sfdesk.TapePane::Page)
  (t, views, cancels)
}

///|
/// The panel brought over (a finger's swipe from the page), at rest.
fn duo_panel_over(t : @ui.Tester) -> Unit raise {
  @sfdesk.wide.tape_ask.set(Some(@sfdesk.TapePane::Panel))
  t.frame()
  t.run_for(@ui.move_most_ms)
  assert_eq(@sfdesk.wide.tape_at.get(), @sfdesk.TapePane::Panel)
}

///|
/// What the audit finds at rest with the panel in use, but for main's own (the tape's edge over the page's cover beside
/// it, at the window's lead, with any panel in use on the Duo: not of this change).
fn duo_panel_audit(t : @ui.Tester) -> Array[String] {
  t.audit().filter(fn(f) { !(f.has_prefix("apart: 「") && f.contains("ui/src/controls/edge_node.mbt")) })
}

///|
/// The fixture's browser tab's page, as a card of it in the chat opens it.
// kept across runs: a value (no field of it changes)
let duo_tab_at : ScreenAt = { station: "ws-1/st-1", screen: "browser:tab-1", title: "", until_gone: false }

///|
/// The browser's ← → ⟳ said in the side panel, each clear of the system's column.
fn duo_browser_bar(t : @ui.Tester, at : String) -> Unit raise {
  for key in ["web-pages.screen.back", "web-pages.screen.forward", "web-pages.screen.reload"] {
    guard said_at(t, @sf.t(key)) is Some((x, _, w, _)) else { fail("\{at}: no \{key} in \{Repr(t.words())}") }
    assert_true(x + w <= 951.0 - 84.0 + 0.5, msg="\{at}: \{key} under the system's column at \{x}..\{x + w}")
  }
}

///|
test "an iPhone Duo on its side: a screen's card pressed in the chat, its tab open in the panel already and the page in use, brings the panel over with the browser's bar, clear of the system's column" {
  let (t, _, _) = duo_browser_tab()
  open_page(Screen(duo_tab_at))
  t.run_for(@ui.move_most_ms)
  t.run_for(@ui.move_most_ms)
  assert_eq(@sfdesk.wide.tape_at.get(), @sfdesk.TapePane::Panel)
  duo_browser_bar(t, "brought over")
  assert_eq(duo_panel_audit(t), [])
}

///|
test "an iPhone Duo on its side: a screen in the side panel let go of while the page is in use at rest, opened again as the panel comes back" {
  let (t, views, cancels) = duo_browser_tab()
  duo_panel_over(t)
  let (v0, c0) = (views.val, cancels.val)
  assert_true(v0 >= 1, msg="opened as the panel came over")
  @sfdesk.wide.tape_ask.set(Some(@sfdesk.TapePane::Page))
  t.frame()
  t.run_for(@ui.move_most_ms)
  assert_eq(@sfdesk.wide.tape_at.get(), @sfdesk.TapePane::Page)
  assert_eq((views.val, cancels.val), (v0, c0 + 1), msg="let go of out of sight")
  @sfdesk.wide.tape_ask.set(Some(@sfdesk.TapePane::Panel))
  t.frame()
  t.run_for(@ui.move_most_ms)
  assert_eq((views.val, cancels.val), (v0 + 1, c0 + 1), msg="opened again as it came back")
  duo_browser_bar(t, "back")
}

///|
test "an iPhone Duo on its side: 全屏 of a screen in the side panel fills the window, the system's bars put away, the same view all along; back, beside the chat as it was" {
  let (t, views, cancels) = duo_browser_tab()
  duo_panel_over(t)
  let (v0, c0) = (views.val, cancels.val)
  tap_said(t, @sf.t("android-misc.screen.full"))
  t.run_for(@ui.move_most_ms)
  assert_true(app.nav.top() is Screen(_), msg="the page of it on top over all of it")
  let said = t.nav_said()
  assert_true(said.contains("\"bare\":true") && said.contains("\"title\":\"\""), msg=said)
  // (全屏's look: its tools folded into one button over the picture's corner, no rail)
  assert_true(said_at(t, @sf.t("android-misc.screen.tools")) is Some(_), msg="no 工具: \{Repr(t.words())}")
  assert_true(said_at(t, @sf.t("android-misc.screen.full")) is None)
  assert_eq((views.val, cancels.val), (v0, c0), msg="the same view, not opened again")
  t.back()
  t.run_for(@ui.move_most_ms)
  t.run_for(@ui.move_most_ms)
  assert_true(app.nav.top() is Chat(_), msg="back beside the chat")
  assert_eq(@sfdesk.wide.tape_at.get(), @sfdesk.TapePane::Panel)
  assert_eq((views.val, cancels.val), (v0, c0), msg="the same view kept for the panel")
  duo_browser_bar(t, "after 全屏")
  assert_eq(duo_panel_audit(t), [])
}

///|
test "an iPhone Duo: 下方栏 in the settings uses the same 固定在底栏 + 第 4 格菜单 layout and updates the system's tabs and overflow menu, 侧边条 not offered" {
  let t = native_chat(951.0, 669.0, true, side=84.0)
  // (default tabs match narrow: 对话, Profile, Station fixed + 文件 and the rest in the 4th-slot overflow menu)
  for id in ["place/chats", "place/profiles", "place/stations", "place/files", "place/remote"] {
    assert_true(t.nav_said().contains("\"id\":\"\{id}\""), msg="no \{id}: \{t.nav_said()}")
  }
  t.post(@hostapi.system_channel, "{\"nav\":\"settings\"}")
  t.run_for(@ui.move_most_ms)
  assert_true(t.nav_said().contains("\"selected\":\"settings\""), msg="设置 not lit: \{t.nav_said()}")
  // (此设备's 下方栏 in the sidebar; 外观 does not offer 侧边条 beside the system's tabs)
  assert_true(t.find("下方栏") is Some(_), msg="no 下方栏 in the settings")
  @sfbase.open_page(Setting(@settings.Route::Appearance))
  t.run_for(@ui.move_most_ms)
  assert_true(app.nav.top() == Setting(@settings.Route::Appearance))
  assert_true(t.find("自定义侧边条") is None, msg="侧边条 offered beside the system's tabs")
  // (下方栏 shows both 固定在底栏 and 第 4 格菜单 with all 8 default places, no 4-item cap)
  @sfbase.open_page(Setting(@settings.Route::BarSettings))
  t.run_for(@ui.move_most_ms)
  assert_true(app.nav.top() == Setting(@settings.Route::BarSettings), msg="下方栏 not opened")
  // (the page brought over from beside the sidebar in use)
  guard covered(t, "收起侧边栏") is Some((px, _)) else { fail("the page beside the sidebar not to be brought over") }
  t.tap(px + 20.0, 400.0)
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("固定在底栏") is Some(_), msg="下方栏 shows no 固定在底栏")
  assert_true(t.find("第 4 格菜单") is Some(_), msg="下方栏 shows no 第 4 格菜单")
  for label in ["对话", "Profile", "Station", "文件", "远程", "已归档", "用量", "连接"] {
    assert_true(t.query(@ui.Role::Group, label~) is Some(_), msg="下方栏 missing \{label}")
  }
  assert_true(t.find("添加") is Some(_), msg="下方栏 shows no 添加")
  assert_true(t.find("新建栏") is None, msg="another bar offered")
  assert_true(t.find("第 1 栏") is None, msg="the one bar named")
  assert_eq(t.audit(), [])
  // (adding the 9th place puts it into the 4th-slot overflow menu, and choosing it navigates and lights it)
  t.wheel(400.0, 400.0, 3000.0)
  t.run_for(@ui.move_most_ms)
  t.click(@ui.Role::Link, label="添加")
  t.run_for(@ui.move_most_ms)
  t.click(@ui.Role::MenuItem, label="密钥")
  t.run_for(@ui.move_most_ms)
  assert_true(t.nav_said().contains("\"id\":\"place/vault\""), msg="no 密钥 in overflow menu: \{t.nav_said()}")
  t.post(@hostapi.system_channel, "{\"nav\":\"place/vault\"}")
  t.run_for(@ui.move_most_ms)
  assert_true(app.nav.top() == Place("vault"), msg="密钥 not gone to")
  assert_true(t.nav_said().contains("\"selected\":\"place/vault\""), msg="密钥 not lit: \{t.nav_said()}")
  assert_eq(t.audit(), [])
}

///|
test "an iPhone Duo: 下方栏 lets a 3-place custom bar grow past 4 places to restore the 4th-slot overflow menu" {
  let t = native_chat(669.0, 951.0, true, mode="settings")
  @sfbase.open_page(Setting(@settings.Route::BarSettings))
  t.run_for(@ui.move_most_ms)
  if covered(t, "收起侧边栏") is Some((px, _)) {
    t.tap(px + 20.0, 400.0)
    t.run_for(@ui.move_most_ms)
  }
  let place_tabs = fn() -> Array[Json] raise {
    guard @json.parse(t.nav_said()) is Object(bar) else { fail("no bar") }
    guard bar.get("groups") is Some(Array(groups)) else { fail("no groups") }
    let out : Array[Json] = []
    for g in groups {
      for item in items(Some(g), "items") {
        if text(Some(item), "id").has_prefix("place/") {
          out.push(item)
        }
      }
    }
    out
  }
  // (remove 5 of the 8 default places so only 3 remain: 第 4 格菜单 hides and native tabs have no overflow menu)
  for name in ["文件", "远程", "已归档", "用量", "连接"] {
    let label = @sf.t("android-misc.bar.remove", args=[("name", name)])
    t.click(@ui.Role::Button, label~)
    t.run_for(@ui.move_most_ms)
  }
  assert_true(t.words().filter(fn(x) { x.0 == "第 4 格菜单" && x.5 > 0.5 }).is_empty(), msg="menu section shown with 3 places")
  let tabs3 = place_tabs()
  assert_eq(tabs3.map(fn(i) { text(Some(i), "id") }), ["place/chats", "place/profiles", "place/stations"])
  assert_true(tabs3.iter().all(fn(i) { items(Some(i), "menu").is_empty() }), msg="overflow menu present with 3 places: \{t.nav_said()}")
  // (add 2 places back: at 5 places 第 4 格菜单 and the native 4th-slot overflow menu both reappear)
  for add in ["文件", "远程"] {
    t.click(@ui.Role::Link, label="添加")
    t.run_for(@ui.move_most_ms)
    t.tap_text(add)
    t.run_for(@ui.move_most_ms)
  }
  assert_false(t.words().filter(fn(x) { x.0 == "第 4 格菜单" && x.5 > 0.5 }).is_empty(), msg="第 4 格菜单 did not reappear at 5 places")
  let tabs5 = place_tabs()
  assert_eq(tabs5.map(fn(i) { text(Some(i), "id") }), ["place/chats", "place/profiles", "place/stations", "place/files"])
  assert_eq(items(Some(tabs5[3]), "menu").map(fn(r) { text(Some(r), "id") }), ["place/files", "place/remote"])
  assert_eq(t.audit(), [])
}

///|
test "下方栏: iPhone Duo shows the same 固定在底栏 + 第 4 格菜单 with all 8 places as narrow across native_on changes" {
  let t = native_chat(669.0, 951.0, true, mode="settings")
  @sfbase.open_page(Setting(@settings.Route::BarSettings))
  t.run_for(@ui.move_most_ms)
  if covered(t, "收起侧边栏") is Some((px, _)) {
    t.tap(px + 20.0, 400.0)
    t.run_for(@ui.move_most_ms)
  }
  assert_true(@sf.native_on(), msg="started with native bars on")
  assert_true(t.find("固定在底栏") is Some(_), msg="Duo shows 固定在底栏")
  assert_true(t.find("第 4 格菜单") is Some(_), msg="Duo shows 第 4 格菜单")
  for label in ["对话", "Profile", "Station", "文件", "远程", "已归档", "用量", "连接"] {
    assert_true(t.query(@ui.Role::Group, label~) is Some(_), msg="missing place \{label} with native_on=true")
  }
  // Switch off native bars while 下方栏 stays open: layout and all 8 places stay intact
  t.set_nav_able(false)
  t.resize(390.0, 844.0)
  t.run_for(@ui.move_most_ms)
  assert_false(@sf.native_on(), msg="native bars turned off")
  assert_true(t.find("固定在底栏") is Some(_), msg="固定在底栏 kept after native_on -> false")
  assert_true(t.find("第 4 格菜单") is Some(_), msg="第 4 格菜单 kept after native_on -> false")
  for label in ["对话", "Profile", "Station", "文件", "远程", "已归档", "用量", "连接"] {
    assert_true(t.query(@ui.Role::Group, label~) is Some(_), msg="missing place \{label} after native_on -> false")
  }
}

///|
test "an iPhone Duo upright: a web service over the whole window hands close and 移到侧边 to the native bar, drops viewer_bar_node, and fills to the foot" {
  let t = native_chat(669.0, 951.0, true, mode="chat-jobs")
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":59,\"bottom\":90,\"left\":0,\"right\":0}}")
  t.run_for(@ui.move_most_ms)
  open_page(Service("ws1/st1", "j-web"))
  t.run_for(@ui.move_most_ms)
  t.run_for(@ui.move_most_ms)
  assert_true(@sfbase.tab_full.get() is Some(_), msg="web service over the whole window")
  let said = t.nav_said()
  for id in ["\"bare\":true", "\"title\":\"\"", "lead/over/close", "over/move-beside"] {
    assert_true(said.contains(id), msg="upright native bar missing \{id}: \{said}")
  }
  assert_false(said.contains("page/chat/"), msg="chat actions still in native bar: \{said}")
  // (once bare hides the floating tab bar, iOS drops safeAreaInsets.bottom from 90 to the home indicator 20)
  t.post(@hostapi.system_channel, "{\"bars\":{\"top\":59,\"bottom\":20,\"left\":0,\"right\":0}}")
  t.run_for(@ui.move_most_ms)
  // (viewer_bar_node omitted: no duplicate bar naming the chat or drawing 移到侧边 inside the page)
  assert_false(t.sources_of("整理发布清单").contains("viewer_bar"), msg="viewer_bar_node still drawn")
  assert_true(said_at(t, @sf.t("web-main.preview.moveBeside")) is None, msg="in-page 移到侧边 still drawn")
  // (single browser bar directly under the 59pt top safe area, not pushed down by a 45pt viewer_bar_node)
  guard said_at(t, @sf.t("web-main.preview.reload")) is Some((_, ry, _, _)) else {
    fail("browser reload key missing: \{Repr(t.words())}")
  }
  assert_true(ry >= 59.0 && ry < 105.0, msg="browser bar pushed down to y=\{ry}")
  // (webview fills edge-to-edge to the foot without a bottom white strip)
  let holes = t.holes()
  assert_eq(holes.length(), 1, msg="service webview hole")
  let (_, hy, _, hh) = holes[0]
  assert_true(hy >= 95.0 && hy < 130.0, msg="webview top y=\{hy}")
  assert_true(hy + hh >= 951.0 - 0.5, msg="webview foot at \{hy + hh}, expected 951")
  assert_eq(t.audit(), [])
  // (移到侧边 puts it in the side panel and restores the system's tabs)
  t.post(@hostapi.system_channel, "{\"nav\":\"over/move-beside\"}")
  t.run_for(@ui.move_most_ms)
  t.run_for(@ui.move_most_ms)
  assert_true(@sfbase.tab_full.get() is None, msg="tab_full closed after 移到侧边")
  assert_eq(@sfdesk.wide.tape_at.get(), @sfdesk.TapePane::Panel)
  assert_true(t.nav_said().contains("\"bare\":false"), msg=t.nav_said())
  // (re-opened in tab_full and closed via native close: restores the chat's bars)
  let r : ChatRef = { station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" }
  @sfbase.tab_full_open(r, "service:j-web")
  t.run_for(@ui.move_most_ms)
  t.run_for(@ui.move_most_ms)
  assert_true(t.nav_said().contains("\"bare\":true"), msg=t.nav_said())
  t.post(@hostapi.system_channel, "{\"nav\":\"lead/over/close\"}")
  t.run_for(@ui.move_most_ms)
  t.run_for(@ui.move_most_ms)
  assert_true(@sfbase.tab_full.get() is None)
  assert_true(t.nav_said().contains("\"bare\":false"), msg=t.nav_said())
}

///|
test "an iPhone Duo on its side: a web service over the whole window keeps its browser bar and webview clear of the system's column and fills to the foot" {
  let t = native_chat(951.0, 669.0, true, side=84.0, mode="chat-jobs")
  open_page(Service("ws1/st1", "j-web"))
  t.run_for(@ui.move_most_ms)
  t.run_for(@ui.move_most_ms)
  assert_true(@sfbase.tab_full.get() is Some(_))
  let said = t.nav_said()
  for id in ["\"bare\":true", "\"title\":\"\"", "lead/over/close", "over/move-beside"] {
    assert_true(said.contains(id), msg="sideways native bar missing \{id}: \{said}")
  }
  assert_false(said.contains("page/chat/"), msg="chat actions still in native bar: \{said}")
  assert_false(t.sources_of("整理发布清单").contains("viewer_bar"), msg="viewer_bar_node still drawn")
  assert_true(said_at(t, @sf.t("web-main.preview.moveBeside")) is None, msg="in-page 移到侧边 still drawn")
  guard said_at(t, @sf.t("web-main.preview.reload")) is Some((rx, ry, rw, _)) else {
    fail("browser reload key missing: \{Repr(t.words())}")
  }
  assert_true(ry < 50.0, msg="browser bar pushed down sideways to y=\{ry}")
  assert_true(rx + rw <= 951.0 - 84.0 + 0.5, msg="browser bar under right column at \{rx}..\{rx + rw}")
  let holes = t.holes()
  assert_eq(holes.length(), 1, msg="service webview hole")
  let (hx, hy, hw, hh) = holes[0]
  assert_true(hx + hw <= 951.0 - 84.0 + 0.5, msg="webview under right column at \{hx}..\{hx + hw}")
  assert_true(hy + hh >= 669.0 - 0.5, msg="webview foot at \{hy + hh}, expected 669")
  assert_eq(t.audit(), [])
}

///|
test "an iPhone Duo upright or on its side: sub-chats stays on the composer capsule alone and its popover stands over that capsule even after a native bar tap" {
  for pose in [("upright", 669.0, 951.0, 0.0, 59.0, 90.0), ("sideways", 951.0, 669.0, 84.0, 0.0, 20.0)] {
    let (at, w, h, side, top, bottom) = pose
    let t = native_chat(w, h, true, side~, mode="chat-subchats-jobs")
    t.post(@hostapi.system_channel, "{\"bars\":{\"top\":\{top},\"bottom\":\{bottom},\"left\":0,\"right\":\{side}}}")
    t.run_for(@ui.move_most_ms)
    if @sfdesk.wide.tape_at.get() != @sfdesk.TapePane::Page {
      guard covered(t, "收起侧边栏") is Some((px, _)) else { fail("\{at}: page strip missing") }
      t.tap(px + 20.0, 400.0)
      t.run_for(@ui.move_most_ms)
    }
    let said = t.nav_said()
    assert_false(said.contains("chat/subchats"), msg="\{at}: duplicate subchats in native bar: \{said}")
    assert_false(said.contains(@sf.t("web-pages.chat.subchats")), msg="\{at}: duplicate subchats label in native bar: \{said}")
    // Simulate an earlier top-left native bar tap so native_mark_node sits at top-left.
    t.post(@hostapi.system_channel, "{\"nav\":\"page/chat/info\",\"at\":[16,18,44,44]}")
    t.run_for(@ui.move_most_ms)
    t.post(@hostapi.system_channel, "{\"nav\":\"page/chat/info\",\"at\":[16,18,44,44]}")
    t.run_for(@ui.move_most_ms)
    guard t.query(Button, label=@sf.t("web-pages.chat.subchats")) is Some(pill) else {
      fail("\{at}: composer subchats capsule missing")
    }
    assert_true(pill.rect.1 > h * 0.5, msg="\{at}: subchats capsule should sit above composer: \{Repr(pill.rect)}")
    t.click(Button, label=@sf.t("web-pages.chat.subchats"))
    t.run_for(@ui.move_most_ms)
    let dialogs = t.all(Dialog)
    assert_true(dialogs.length() > 0, msg="\{at}: expected subchats popover dialog")
    let d = dialogs[dialogs.length() - 1].rect
    assert_true(
      d.1 >= 0.0 && d.1 < pill.rect.1 && d.1 + d.3 <= pill.rect.1 + pill.rect.3 + 1.0 && d.1 + d.3 >= pill.rect.1 - 12.0,
      msg="\{at}: subchats popover must stand upward in-place from its capsule: \{Repr(d)} vs \{Repr(pill.rect)}",
    )
    let pill_end = pill.rect.0 + pill.rect.2
    let pop_end = d.0 + d.2
    assert_true(
      (pop_end - pill_end).abs() <= 2.0,
      msg="\{at}: subchats popover right edge must align with its capsule: \{Repr(d)} vs \{Repr(pill.rect)}",
    )
    assert_eq(t.audit().filter(fn(f) { !f.contains("edge_node.mbt") }), [], msg=at)
  }
}
