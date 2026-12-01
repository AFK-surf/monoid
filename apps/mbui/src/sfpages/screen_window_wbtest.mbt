// A station's screen in a window of this run beside the first (sfbase's window.mbt, mbui's window_slots.mbt), as the
// Mac opens one: its view handed over as it was (no `screen.view` asked again, none closed, the frame it showed drawn in
// the window's first frame), what is presented in each window that window's alone, a way to the screen again in the
// first bringing the window to the front with a toast there; the window closed, its view let go of then.

///|
/// The rig's viewer with keyboard and mouse, live, its windows opening in the run: each window beside the first the page
/// it shows alone (as the app's lone_window_tree), the presenters and the toasts over it.
fn window_rig(layered? : Bool = false) -> ScreenRig {
  let r = if layered {
    let r = screen_rig(w=1280.0, h=800.0, platform=0, h264=true)
    r.t.run_for(@sf.later_ms)
    r
  } else {
    mouse_rig()
  }
  r.t.set_window_opens(true)
  r.t.set_windows_in_process(true)
  r.t.set_window_beside_size(1, rig_w, rig_h)
  if layered {
    r.layered() |> ignore
  } else {
    r.live(others=[])
  }
  let src = r.sess().src
  @ui.set_window_tree(
    fn(wid, _) {
      fn(root) {
        @sfbase.lone_page.val = @sfbase.window_here_page(wid)
        @sfbase.lone_shown.val.set(@sfbase.lone_page.val)
        @ui.set_tree_theme(@sf.ui_theme_now)
        // (made again for another page put in its place, as the app's lone_tree)
        let shown = @sfbase.lone_shown.val
        root.pick(at_once=true, fn() {
          match shown.get() {
            Some(Screen(at)) => Some(at)
            _ => None
          }
        }, fn(p, at) {
          p.grow(Is(1.0)).min_height(Is(Some(0.0))) |> ignore
          match at {
            Some(at) =>
              screen_node(p, src, at, fn() { @sf.no_frame }, on_close=fn() {
                p.at_moment(p.logic_at(), fn() { @ui.window_close_here(wid) }) |> ignore
              })
            None => ()
          }
        })
        @ui.old(root, fn(c) { @sf.presented(c) }).over(Is(true)) |> @ui.old_takes_own |> ignore
        @sf.presented_nodes(root)
        @sfbase.toasts_node(root, fn() { @sf.toast_bottom }) |> ignore
      }
    },
    around=fn(c) {
      @sf.begin(c) |> ignore
      c.with_theme(@sf.ui_theme(), fn() { @ui.old_views_here(c) })
    },
  )
  r
}

///|
/// The words window `wid` of the rig shows now (0 the first).
fn window_words(r : ScreenRig, wid : Int) -> Array[String] {
  let out = Ref([])
  r.t.in_window(wid, fn() { out.val = r.t.words().map(fn(w) { w.0 }) })
  out.val
}

///|
/// What window `wid` of the rig draws now, as the Tester lists it.
fn window_drawn(r : ScreenRig, wid : Int) -> String {
  let out = Ref("")
  r.t.in_window(wid, fn() { out.val = r.t.drawlist() })
  out.val
}

///|
/// The rig's screen sent to a window of its own from 控制中心's 在新窗口打开, in the first window.
fn window_popped(r : ScreenRig) -> Unit {
  r.tap_label(tr("web-pages.screen.panel"))
  r.t.run_for(@sf.later_ms)
  r.t.tap_text("在新窗口打开")
}

///|
test "在新窗口打开 on the Mac: a window of this run shows the screen in its first frame, its view handed over, never asked again" {
  let r = window_rig()
  let key = screen_key("ws-1/st-1", "browser:tab-1")
  let view = r.sess().view
  assert_true(window_drawn(r, 0).contains("stream 1280x720"), msg="the picture shown here first")
  window_popped(r)
  // the window open, its first frame drawn by the tap's: the viewer's bar and the picture it showed here, nothing
  // connecting or starting
  assert_eq(r.t.windows_beside().length(), 1)
  let wid = r.t.windows_beside()[0].0
  assert_eq(r.t.windows_opened(), [], msg="no run of its own started")
  let first = window_words(r, wid)
  assert_true(first.iter().any(fn(w) { w.contains("Chrome") }), msg="\{Repr(first)}")
  assert_true(!first.contains("正在连接"), msg="\{Repr(first)}")
  assert_true(window_drawn(r, wid).contains("stream 1280x720"), msg="the frame decoded here drawn there at once")
  nav_rested(r.t)
  // it left this window; the view the same one, open still: not asked again, not closed, not let go of
  assert_true(!(app.nav.top() is Screen(_)))
  assert_true(!window_drawn(r, 0).contains("stream 1280x720"))
  assert_eq(r.told("screen.view").length(), 1)
  assert_eq(r.cancelled, [])
  assert_true(screens_open.contains(key))
  assert_eq(r.sess().view, view)
  assert_true(window_drawn(r, wid).contains("stream 1280x720"))
  // the frames that come next are acknowledged and drawn there
  r.frame(1100.0)
  assert_true(r.acked(1100.0))
  assert_true(window_drawn(r, wid).contains("stream 1280x720"))
}

///|
test "what is presented in a window of its own is that window's: 控制中心 opened there is drawn there alone" {
  let r = window_rig()
  window_popped(r)
  nav_rested(r.t)
  let wid = r.t.windows_beside()[0].0
  assert_true(!window_words(r, wid).contains("全屏"))
  r.t.in_window(wid, fn() { r.tap_label(tr("web-pages.screen.panel")) })
  r.t.run_for(@sf.later_ms)
  assert_true(window_words(r, wid).contains("全屏"), msg="\{Repr(window_words(r, wid))}")
  assert_true(!window_words(r, 0).contains("全屏"), msg="\{Repr(window_words(r, 0))}")
}

///|
test "the screen asked for again in the first window: its window to the front, the toast in the first window alone" {
  let r = window_rig()
  window_popped(r)
  nav_rested(r.t)
  let wid = r.t.windows_beside()[0].0
  @sfbase.open_page(Screen({ station: "ws-1/st-1", screen: "browser:tab-1", title: "", until_gone: false }))
  r.t.draw()
  assert_eq(r.t.window_ids_fronted(), [wid])
  assert_true(!(app.nav.top() is Screen(_)), msg="not opened here as well")
  assert_eq(@sfbase.toast_words(), "这个屏幕已在独立窗口中打开")
  let beside = Ref("")
  r.t.in_window(wid, fn() { beside.val = @sfbase.toast_words() })
  assert_eq(beside.val, "")
  r.t.run_for(@sf.later_ms)
  assert_true(window_words(r, 0).contains("这个屏幕已在独立窗口中打开"))
  assert_true(!window_words(r, wid).contains("这个屏幕已在独立窗口中打开"))
}

///|
test "the window of its own closed: its view let go of then, once; the first window goes on and opens the screen anew" {
  let r = window_rig()
  let key = screen_key("ws-1/st-1", "browser:tab-1")
  window_popped(r)
  nav_rested(r.t)
  let wid = r.t.windows_beside()[0].0
  assert_eq(r.cancelled, [])
  r.t.close_window_beside(wid)
  r.t.draw()
  assert_eq(r.t.windows_beside(), [])
  assert_eq(r.cancelled.length(), 1)
  assert_true(!screens_open.contains(key))
  // the first window as it was; the screen opened here again asks for a view of its own
  @sfbase.open_page(Screen({ station: "ws-1/st-1", screen: "browser:tab-1", title: "Chrome", until_gone: false }))
  nav_rested(r.t)
  assert_true(app.nav.top() is Screen(_))
  assert_eq(r.told("screen.view").length(), 2)
}

///|
test "the window of its own has no way back; 控制中心's 断开 closes the window, not the run, its view let go of" {
  let r = window_rig()
  let key = screen_key("ws-1/st-1", "browser:tab-1")
  window_popped(r)
  nav_rested(r.t)
  let wid = r.t.windows_beside()[0].0
  // (nowhere to go back to: its window's own close and 断开 close it; the first window's page has its way back)
  let back = Ref(None)
  r.t.in_window(wid, fn() { back.val = r.labelled(tr("common.back")) })
  assert_true(back.val is None, msg="a way back in a window of its own")
  r.t.in_window(wid, fn() { r.tap_label(tr("web-pages.screen.panel")) })
  r.t.run_for(@sf.later_ms)
  r.t.in_window(wid, fn() { r.t.tap_text("断开") })
  r.t.run_for(@ui.move_most_ms)
  assert_eq(r.t.window_ids_closed(), [wid])
  assert_eq(r.t.windows_beside(), [])
  assert_true(!screens_open.contains(key))
  assert_eq(r.cancelled.length(), 1)
}

///|
test "a child popup followed in the window of its own: the tab it left let go of, a way to the popup fronting the window, the popup let go of as it closes" {
  let r = window_rig()
  window_popped(r)
  nav_rested(r.t)
  let wid = r.t.windows_beside()[0].0
  assert_eq(r.cancelled, [])
  r.state(
    "live",
    more={
      "childOpened": Json::number(1.0),
      "childScreen": Json::string("browser:oauth-1"),
      "childTitle": Json::string("Sign in with Google"),
    },
  )
  nav_rested(r.t)
  // the window shows the popup now: the tab it left no window's, its view let go of
  let shown = Ref(None)
  r.t.in_window(wid, fn() { shown.val = @sfbase.lone_page.val })
  match shown.val {
    Some(Screen(at)) => assert_eq(at.screen, "browser:oauth-1")
    _ => fail("expected the popup in the window of its own")
  }
  assert_true(!screens_open.contains(screen_key("ws-1/st-1", "browser:tab-1")))
  assert_eq(r.cancelled.length(), 1)
  assert_true(!(app.nav.top() is Screen(_)))
  // a way to the popup in the first window: the window to the front, not opened here
  @sfbase.open_page(Screen({ station: "ws-1/st-1", screen: "browser:oauth-1", title: "", until_gone: false }))
  r.t.draw()
  assert_eq(r.t.window_ids_fronted(), [wid])
  assert_true(!(app.nav.top() is Screen(_)))
  // the window closed: the popup's view let go of
  r.t.close_window_beside(wid)
  r.t.draw()
  assert_true(!screens_open.contains(screen_key("ws-1/st-1", "browser:oauth-1")))
  assert_eq(r.cancelled.length(), 2)
}

///|
/// The places the rig's host was told of its native views since `from`: each line, whether it says the window it was
/// told in (a window beside the first) and whether it hid the view.
fn places_since(r : ScreenRig, from : Int) -> Array[String] {
  r.t.views()[from:].to_owned().filter(fn(l) { l.has_prefix("place ") })
}

///|
test "on the Mac's video layer, popped from the screen's page: the layer goes to the window in its first frame, the page going here never takes it back nor hides it" {
  let r = window_rig(layered=true)
  assert_true(r.sess().stream.unwrap().layered())
  r.tap_label(tr("web-pages.screen.panel"))
  r.t.run_for(@sf.later_ms)
  let from = r.t.views().length()
  // every frame the first window draws as its page goes: no hole of the layer in it
  let holes_here = Ref(0)
  r.t.each_frame(Some(fn() { holes_here.val += r.t.holes().length() }))
  r.t.tap_text("在新窗口打开")
  let wid = r.t.windows_beside()[0].0
  // (the tap's frame, the window's first: the layer shown there)
  let first = places_since(r, from)
  assert_true(first.iter().any(fn(l) { l.has_suffix("window \{wid}") && !l.contains("hidden") }), msg="\{Repr(first)}")
  nav_rested(r.t)
  r.t.each_frame(None)
  let all = places_since(r, from)
  assert_true(all.iter().all(fn(l) { l.has_suffix("window \{wid}") }), msg="placed by the first window: \{Repr(all)}")
  assert_true(!all.last().unwrap().contains("hidden"), msg="\{Repr(all)}")
  assert_eq(holes_here.val, 0)
  let there = Ref(0)
  r.t.in_window(wid, fn() { there.val = r.t.holes().length() })
  assert_eq(there.val, 1)
  assert_eq(r.cancelled, [])
}

///|
test "departing non-lone stage keeps its own fitted rect and never mutates standalone window zoom" {
  // Window 0 has a smaller stage (640x400) while Window 1 opens much larger (1400x900).
  let r = screen_rig(w=640.0, h=400.0, platform=3, in_tab=true)
  r.t.set_window_opens(true)
  r.t.set_windows_in_process(true)
  r.t.set_window_beside_size(1, 1400.0, 900.0)
  r.live(others=[])
  let src = r.sess().src
  @ui.set_window_tree(
    fn(wid, _) {
      fn(root) {
        @sfbase.lone_page.val = @sfbase.window_here_page(wid)
        @sfbase.lone_shown.val.set(@sfbase.lone_page.val)
        @ui.set_tree_theme(@sf.ui_theme_now)
        let shown = @sfbase.lone_shown.val
        root.pick(at_once=true, fn() {
          match shown.get() {
            Some(Screen(at)) => Some(at)
            _ => None
          }
        }, fn(p, at) {
          p.grow(Is(1.0)).min_height(Is(Some(0.0))) |> ignore
          match at {
            Some(at) =>
              screen_node(p, src, at, fn() { @sf.no_frame }, on_close=fn() {
                p.at_moment(p.logic_at(), fn() { @ui.window_close_here(wid) }) |> ignore
              })
            None => ()
          }
        })
      }
    },
    around=fn(c) {
      @sf.begin(c) |> ignore
      c.with_theme(@sf.ui_theme(), fn() { @ui.old_views_here(c) })
    },
  )
  let key = screen_key("ws-1/st-1", "browser:tab-1")
  let u = screen_ui(key)
  let rect0_before = u.shown_at(r.t.time())
  assert_true(rect0_before.w > 0.0 && rect0_before.w <= 640.0 + 0.5, msg="before pop-out: \{Repr(rect0_before)}")
  let stream_rect_in = fn(dl : String) -> (Double, Double)? {
    let lines = dl.split("\n").to_array()
    let mut n = ""
    for line in lines {
      let parts = line.split(" ").to_array()
      if parts.length() > 3 && parts[0] == "image" && line.contains("stream 1280x720") {
        n = parts[1].to_owned()
      }
    }
    if n == "" {
      return None
    }
    let num = fn(s : StringView) -> Double {
      match (try Some(@json.parse(s.to_owned())) catch { _ => None }) {
        Some(Number(d, ..)) => d
        _ => -1.0
      }
    }
    for line in lines {
      let parts = line.split(" ").to_array()
      if parts.length() > 21 && parts[0] == "i" && parts[6] == "4" && parts[21].to_owned() == n {
        return Some((num(parts[3]), num(parts[4])))
      }
    }
    None
  }
  let (w0, h0) = match stream_rect_in(window_drawn(r, 0)) {
    Some(sz) => sz
    None => fail("Window 0 did not draw stream before handoff")
  }
  assert_true(
    (w0 - rect0_before.w).abs() < 1.0 && (h0 - rect0_before.h).abs() < 1.0,
    msg="before pop-out drawn=(\{w0}, \{h0}), expected=\{Repr(rect0_before)}",
  )
  // Open standalone window WITHOUT unmounting Window 0 (simulates departing side-panel animation).
  assert_true(
    @sfbase.open_window(Screen({ station: "ws-1/st-1", screen: "browser:tab-1", title: "Chrome", until_gone: false })),
  )
  let wid = r.t.windows_beside()[0].0
  r.t.draw()
  r.t.in_window(wid, fn() { r.t.draw() })
  r.t.draw()
  // Window 1 updated shared u.box_w/u.box_h/u.zoom to Window 1's 1400x900 stage.
  assert_true(u.box_w.get() > 1300.0, msg="Window 1 box_w=\{u.box_w.get()}")
  let (w1, _h1) = match stream_rect_in(window_drawn(r, wid)) {
    Some(sz) => sz
    None => fail("Window 1 did not draw stream after handoff")
  }
  assert_true(w1 > 1300.0, msg="Window 1 drawn stream width=\{w1}")
  // Window 0's departing stream image must keep its frozen pre-handoff drawn size.
  let (w0_after, h0_after) = match stream_rect_in(window_drawn(r, 0)) {
    Some(sz) => sz
    None => fail("Window 0 did not draw frozen stream after handoff")
  }
  assert_true(
    (w0_after - w0).abs() < 1.0 && (h0_after - h0).abs() < 1.0,
    msg="Window 0 departing stage must keep pre-handoff size (\{w0}, \{h0}), got (\{w0_after}, \{h0_after})",
  )
  // Resizing Window 0 while handed off must NOT overwrite Window 1's zoom/box.
  r.t.resize(520.0, 360.0)
  r.t.draw()
  assert_true(u.box_w.get() > 1300.0, msg="Window 0 resize clobbered Window 1 box_w=\{u.box_w.get()}")
}

///|
test "remote_workbench_node popping out its only screen via 控制中心 releases Window 0 immediately with zero reconnect" {
  @sfbase.reset()
  reset()
  @sf.presenters_reset()
  @sf.set_words(@sfbase.fill)
  @sf.set_dark(Some(false))
  let calls : Array[(String, Json)] = []
  let views : Array[((Json, Bytes?) -> Unit, (Result[Json, Json]) -> Unit)] = []
  let cancelled : Array[Int] = []
  let screens_val : Json = {
    "known": true,
    "confirmed": true,
    "outdated": false,
    "browser": false,
    "control": true,
    "screens": [{ "id": "display:0", "kind": "desktop", "title": "桌面", "width": 2560, "height": 1600 }],
  }
  let stations_val : Json = [{ "station": "ws-1/st-1", "name": "Studio", "online": true }]
  let base = @sfbase.made_source(
    topic=fn(name, _) {
      match name {
        "prefs" => Some(Json::object({}))
        "screens" => Some(screens_val)
        "terminals" => Some({ "known": true, "confirmed": true, "outdated": false, "open": false, "terminals": [] })
        "stations" => Some(stations_val)
        "stationNet" => Some(Json::null())
        _ => None
      }
    },
    call=fn(name, params, done) {
      calls.push((name, params))
      done(Ok(Json::null()))
    },
  )
  let terms_val : Json = { "known": true, "confirmed": true, "outdated": false, "open": false, "terminals": [] }
  let src : Source = {
    ..base,
    topic_read: fn(name, params) {
      match name {
        "screens" => { value: Some(screens_val), error: None, version: 1 }
        "terminals" => { value: Some(terms_val), error: None, version: 1 }
        "stations" => { value: Some(stations_val), error: None, version: 1 }
        _ => (base.topic_read)(name, params)
      }
    },
    stream: fn(name, params, _bytes, on_value, on_end) {
      calls.push((name, params))
      if name == "screen.view" {
        views.push((on_value, on_end))
        views.length()
      } else {
        0
      }
    },
    cancel: fn(id) { cancelled.push(id) },
  }
  let tips_at : Ref[@view.View?] = Ref(None)
  let tips = @sf.TipLayer::new(fn() { tips_at.val })
  let t = @ui.Tester::new(
    fn(c) {
      @sf.begin(c) |> ignore
      c.with_theme(@sf.ui_theme(), fn() { @ui.old_views_here(c) })
    },
    tree=fn(root) {
      @ui.set_tree_theme(@sf.ui_theme_now)
      root.row(Is(true)) |> ignore
      root.box(fn(side) {
        side.width(Is(Some(240.0))) |> ignore
        remote_list_node(side, src, fn() { "ws-1" }, @sf.ListAt::Side, tips, top=fn() { 0.0 }, foot=fn() { 0.0 })
      })
      |> ignore
      root.box(fn(main) {
        main.grow(Is(1.0)).min_width(Is(Some(0.0))).min_height(Is(Some(0.0))) |> ignore
        remote_workbench_node(main, src, fn() { "ws-1" }, tips)
      })
      |> ignore
      @ui.old(root, fn(c) { @sf.presented(c) }).over(Is(true)) |> @ui.old_takes_own |> ignore
      @sf.presented_nodes(root)
      @sfbase.toasts_node(root, fn() { @sf.toast_bottom }) |> ignore
      tips_at.val = Some(root.box(fn(l) { l.over(Is(true)) |> ignore }))
    },
    w=960.0,
    h=640.0,
    platform=3,
  )
  t.set_window_opens(true)
  t.set_windows_in_process(true)
  t.set_window_beside_size(1, 1440.0, 900.0)
  @ui.set_window_tree(
    fn(wid, _) {
      fn(root) {
        @sfbase.lone_page.val = @sfbase.window_here_page(wid)
        @sfbase.lone_shown.val.set(@sfbase.lone_page.val)
        @ui.set_tree_theme(@sf.ui_theme_now)
        let shown = @sfbase.lone_shown.val
        root.pick(at_once=true, fn() {
          match shown.get() {
            Some(Screen(at)) => Some(at)
            _ => None
          }
        }, fn(p, at) {
          p.grow(Is(1.0)).min_height(Is(Some(0.0))) |> ignore
          match at {
            Some(at) =>
              screen_node(p, src, at, fn() { @sf.no_frame }, on_close=fn() {
                p.at_moment(p.logic_at(), fn() { @ui.window_close_here(wid) }) |> ignore
              })
            None => ()
          }
        })
        @sf.presented_nodes(root)
        @sfbase.toasts_node(root, fn() { @sf.toast_bottom }) |> ignore
      }
    },
    around=fn(c) {
      @sf.begin(c) |> ignore
      c.with_theme(@sf.ui_theme(), fn() { @ui.old_views_here(c) })
    },
  )
  t.draw()
  t.run_for(@sf.later_ms)
  assert_eq(views.length(), 1, msg="workbench opened screen.view once")
  (views[0].0)(
    {
      "state": {
        "phase": "live",
        "title": "桌面",
        "kind": "desktop",
        "may": true,
        "control": true,
        "controlling": true,
        "line": "控制",
        "codec": "jpeg",
        "width": 2560,
        "height": 1600,
      },
    },
    None,
  )
  t.draw()
  (views[0].0)({ "config": { "codec": "jpeg", "width": 2560, "height": 1600 } }, None)
  (views[0].0)({ "frame": { "key": true, "ts": 1000.0 } }, Some(b"\xFF\xD8\xFF\xE0jpeg"))
  t.draw()
  let sid = t.stream_ids()[0]
  t.stream_shows(sid, 1000.0, 2560, 1600)
  t.draw()
  assert_true(t.drawlist().contains("stream 2560x1600"), msg="Window 0 initially shows the live screen")
  // Pop out via 控制中心 -> 在新窗口打开 (exact user flow in Screenshot 1).
  t.click(Button, label=tr("web-pages.screen.panel"))
  t.run_for(@sf.later_ms)
  t.tap_text("在新窗口打开")
  t.run_for(@sf.later_ms)
  assert_eq(t.windows_beside().length(), 1, msg="standalone window opened")
  let wid = t.windows_beside()[0].0
  // Window 0 MUST NOT show the screen any more (no duplicate stream, no magnified 1/4 picture).
  assert_false(t.drawlist().contains("stream 2560x1600"), msg="Window 0 must release popped-out screen")
  assert_true(t.find(tr("web-pages.screen.windowOpen")) is Some(_), msg="Window 0 shows standalone-window note")
  // Window 1 shows the screen immediately with zero reconnect / zero cancel.
  let dl1 = Ref("")
  t.in_window(wid, fn() { dl1.val = t.drawlist() })
  assert_true(dl1.val.contains("stream 2560x1600"), msg="Window 1 shows the live screen")
  assert_eq(views.length(), 1, msg="zero reconnects on pop-out")
  assert_eq(cancelled, [], msg="zero cancels on pop-out")
  // Clicking the screen row in Window 0's sidebar fronts Window 1 instead of duplicating.
  t.click(Link, label="桌面")
  t.draw()
  assert_eq(t.window_ids_fronted(), [wid], msg="sidebar click fronts Window 1")
  assert_false(t.drawlist().contains("stream 2560x1600"), msg="sidebar click must not duplicate screen in Window 0")
  // Closing Window 1 cleanly releases its session and lets Window 0 resume the screen.
  t.close_window_beside(wid)
  t.run_for(@sf.later_ms)
  assert_eq(t.windows_beside(), [])
  assert_eq(cancelled.length(), 1, msg="closing Window 1 cancels its handed-off session")
  assert_eq(views.length(), 2, msg="Window 0 cleanly opens a fresh view after Window 1 closes")
}
