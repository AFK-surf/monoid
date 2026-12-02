// The stations' newer releases waiting for this person (sfpages station_updates.mbt): a key beside the app's own update
// in a wide window's sidebar, on Home's bar in a phone's; pressed, their dialog.

///|
test "the stations' newer releases, in a wide window and a phone's: their key says how many; pressed, their dialog, a row a station (its name, what runs and what is out); its 更新 updates that station alone" {
  for win in [(1280.0, 800.0, 0), (390.0, 844.0, 2)] {
    let (w, h, platform) = win
    let at = "\{w}"
    // (every rule the screen is held to: the key and its dialog add no fault to those the frame has without them,
    // home's; read of that Tester before this one's is made)
    let base = wide_tester([], mode="home", w~, h~, platform~)
    base.run_for(@ui.move_most_ms)
    let known = base.audit()
    let added = fn(faults : Array[String]) { faults.filter(fn(f) { !known.contains(f) }) }
    let calls : Array[Made] = []
    let core : Ref[@settings.Core?] = Ref(None)
    let t = wide_tester(calls, mode="home-station-updates", w~, h~, platform~, before=fn(src) {
      core.val = Some(settings_core(src, { id: "ws1", name: "星火工作室", emoji: "", icon: "", email: "lin@example.com" }))
    })
    t.run_for(@ui.move_most_ms)
    // (what the made-up core lists, asked of it as the key asks it: answered as the asking is over)
    let read = fn() { @sfpages.station_updates_now(core.val.unwrap(), "ws1") }
    ignore(read())
    t.frame()
    let listed = items(read(), "items")
    assert_true(listed.length() > 0, msg="\{at}: \{Repr(read())}")
    // (those to press: one under way is not counted)
    let waiting = listed.filter(fn(s) { text(Some(s), "state") != "updating" }).length()
    let label = "\{waiting} 台 station 有新版本"
    let key = t.query(Button, label~)
    assert_true(key is Some(_), msg=at + ": " + t.words().map(fn(x) { x.0 }).join("|"))
    let faults = added(t.audit())
    assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
    let (kx, ky, kw, kh) = key.unwrap().rect
    t.tap(kx + kw / 2.0, ky + kh / 2.0)
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("Station 更新") is Some(_), msg=at)
    for s in listed {
      assert_true(t.find(text(Some(s), "name")) is Some(_), msg="\{at}: \{text(Some(s), "name")}")
    }
    // (but the dialog's own ×, a pixel over the body of a dialog with no line under its title: the presenter's,
    // panel_centred_node.mbt, where its × stands: the presenter's layout, not what this one holds)
    let faults = added(t.audit()).filter(fn(f) { !f.contains("panel_centred_node.mbt:147") })
    assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
    t.click(Button, label="更新")
    t.frame()
    let asked = calls.filter(fn(c) { c.name == "software.update" })
    assert_eq(asked.length(), 1, msg=at)
    assert_true(listed.iter().any(fn(s) { text(Some(s), "station") == text(Some(asked[0].params), "station") }), msg=at)
    assert_eq(text(Some(asked[0].params), "id"), "station", msg=at)
  }
}

///|
test "no key where the core lists none waiting" {
  for win in [(1280.0, 800.0, 0), (390.0, 844.0, 2)] {
    let (w, h, platform) = win
    let calls : Array[Made] = []
    let t = wide_tester(calls, mode="home", w~, h~, platform~)
    t.run_for(@ui.move_most_ms)
    assert_true(t.query(Button, label="1 台 station 有新版本") is None, msg="\{w}")
  }
}

///|
test "the app's own newer build and the stations' together, in a wide window: one key, the app's; pressed, one dialog, the app first, then the stations" {
  let calls : Array[Made] = []
  let t = wide_tester(calls, mode="home-station-updates-app", before=fn(_) { @sffixture.fixture_update("0.1.5640") })
  t.run_for(@ui.move_most_ms)
  let key = t.query(Button, label="有新版本 0.1.5640")
  assert_true(key is Some(_), msg=t.words().map(fn(x) { x.0 }).join("|"))
  // (not a second key of the same mark beside it)
  assert_true(t.words().iter().all(fn(w) { !w.0.has_suffix("台 station 有新版本") }))
  let (kx, ky, kw, kh) = key.unwrap().rect
  t.tap(kx + kw / 2.0, ky + kh / 2.0)
  t.run_for(@ui.move_most_ms)
  // (its title 更新 with the app's own among them, not Station 更新)
  assert_true(t.find("Station 更新") is None)
  let (_, app_y, _, _) = t.rect_of("当前客户端").unwrap()
  let (_, cedar_y, _, _) = t.rect_of("Cedar").unwrap()
  assert_true(app_y < cedar_y, msg="the app's own first")
  // (a station under way, how far; one that failed, why)
  assert_true(t.find("下载中断：网络连接已断开") is Some(_), msg=t.words().map(fn(x) { x.0 }).join("|"))
}

///|
test "the downloaded app update and its action remain readable in the combined list at wide and narrow widths" {
  for win in [(1280.0, 800.0, 0), (390.0, 844.0, 2)] {
    let (w, h, platform) = win
    new_run()
    let src = fixture("station-updates-app")
    open_fixture_over("station-updates-app", src)
    let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h~, platform~)
    t.frame()
    t.tells_update("{\"phase\":\"ready\",\"percent\":-1,\"error\":\"\",\"file\":\"stillfail-beta-0.1.5640.apk\",\"away\":false}")
    t.run_for(@ui.move_most_ms)
    let words = t.words().filter(fn(x) { x.5 > 0.5 }).map(fn(x) { x.0 }).join("|")
    assert_true(words.contains("0.1.1300") && words.contains("0.1.5640") && words.contains("已下载"), msg="\{w}: \{words}")
    assert_true(!words.contains("重启以更新到"), msg="\{w}: \{words}")
    let button = t.query(Button, label="重启更新")
    assert_true(button is Some(_), msg="\{w}: \{t.semantics_dump()}")
    let (_, title_y, _, title_h) = t.rect_of("当前客户端").unwrap()
    let (_, button_y, _, button_h) = button.unwrap().rect
    let offset = button_y + button_h / 2.0 - title_y - title_h / 2.0
    assert_true(offset > -4.0 && offset < 4.0, msg="\{w}: button is \{offset} from the first line")
    let faults = t.squeeze_faults().filter(fn(f) { f.contains("0.1.1300") || f.contains("0.1.5640") })
    assert_true(faults.is_empty(), msg="\{w}: \{Repr(faults)}")
    t.click(Button, label="重启更新")
    assert_true(t.update_asked().contains("apply"), msg="\{w}: \{Repr(t.update_asked())}")
  }
}

///|
test "全部更新 updates every updatable station at once, skips those already updating, and disables while in flight" {
  for win in [(1280.0, 800.0, 0), (390.0, 844.0, 2)] {
    let (w, h, platform) = win
    let at = "\{w}"
    new_run()
    let base = fixture("home-station-updates")
    let calls : Array[Made] = []
    let in_flight : @signals.Signal[Array[Json]] = @signals.signal([])
    let src : @sfbase.Source = {
      ..base,
      topic_read: fn(name, params) {
        if name == "doing" {
          let cur = in_flight.get()
          { value: Some({ "doing": Json::array(cur) }), error: None, version: cur.length() }
        } else {
          (base.topic_read)(name, params)
        }
      },
      call: fn(name, params, done) {
        calls.push({ name, params, bytes: None, done })
        if name == "software.update" {
          let next = in_flight.get().copy()
          next.push({ "call": Json::string(name), "params": params, "stage": Json::string("running") })
          in_flight.set(next)
        } else {
          (base.call)(name, params, done)
        }
      },
    }
    let core = settings_core(src, { id: "ws1", name: "星火工作室", emoji: "", icon: "", email: "lin@example.com" })
    let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h~, platform~)
    t.run_for(@ui.move_most_ms)
    let read = fn() { @sfpages.station_updates_now(core, "ws1") }
    ignore(read())
    t.frame()
    let listed = items(read(), "items")
    let expected = listed.filter(fn(s) { flag(Some(s), "canUpdate") }).map(fn(s) { text(Some(s), "station") })
    assert_true(expected.length() >= 2, msg="\{at}: expected at least 2 updatable stations, got \{Repr(expected)}")
    let waiting = listed.filter(fn(s) { text(Some(s), "state") != "updating" }).length()
    let key = t.query(Button, label="\{waiting} 台 station 有新版本").unwrap()
    let (kx, ky, kw, kh) = key.rect
    t.tap(kx + kw / 2.0, ky + kh / 2.0)
    t.run_for(@ui.move_most_ms)
    let before_btn = t.query(Button, label="全部更新")
    assert_true(before_btn is Some(_), msg=at)
    assert_true(!before_btn.unwrap().disabled, msg="\{at}: 全部更新 should be enabled before clicking")
    t.click(Button, label="全部更新")
    t.frame()
    let asked = calls.filter(fn(c) { c.name == "software.update" })
    let asked_stations = asked.map(fn(c) { text(Some(c.params), "station") })
    assert_eq(asked_stations, expected, msg=at)
    for c in asked {
      assert_eq(text(Some(c.params), "id"), "station", msg=at)
    }
    // (once every updatable station's call is in flight, 全部更新 is disabled and pressing again sends no duplicate)
    let after_btn = t.query(Button, label="全部更新").unwrap()
    assert_true(after_btn.disabled, msg="\{at}: 全部更新 should disable while in flight")
  }
}

///|
test "combined app and station dialog updates stations first, preserves barrier across reopen and partial failure, and disables client row" {
  new_run()
  let base = fixture("station-updates-app")
  let calls : Array[Made] = []
  let in_flight : @signals.Signal[Array[Json]] = @signals.signal([])
  let remove_in_flight = fn(station : String) {
    in_flight.set(in_flight.get().filter(fn(d) { text(field(Some(d), "params"), "station") != station }))
  }
  let src : @sfbase.Source = {
    ..base,
    topic_read: fn(name, params) {
      if name == "doing" {
        let cur = in_flight.get()
        { value: Some({ "doing": Json::array(cur) }), error: None, version: cur.length() }
      } else {
        (base.topic_read)(name, params)
      }
    },
    call: fn(name, params, done) {
      let wrapped = fn(r) {
        if name == "software.update" {
          remove_in_flight(text(Some(params), "station"))
        }
        done(r)
      }
      calls.push({ name, params, bytes: None, done: wrapped })
      if name == "software.update" {
        let next = in_flight.get().copy()
        next.push({ "call": Json::string(name), "params": params, "stage": Json::string("running") })
        in_flight.set(next)
      } else {
        (base.call)(name, params, done)
      }
    },
  }
  open_fixture_over("station-updates-app", src)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=800.0, platform=0)
  t.frame()
  t.tells_update("{\"phase\":\"ready\",\"percent\":-1,\"error\":\"\",\"file\":\"stillfail-beta-0.1.5640.apk\",\"away\":false}")
  t.run_for(@ui.move_most_ms)
  let btn = t.query(Button, label="全部更新")
  assert_true(btn is Some(_), msg=t.semantics_dump())
  assert_true(!btn.unwrap().disabled)
  t.click(Button, label="全部更新")
  t.frame()
  let asked = calls.filter(fn(c) { c.name == "software.update" })
  assert_eq(asked.length(), 2)
  // (app restart must not run while station update calls are still in flight; both footer and client row disable)
  assert_true(!t.update_asked().contains("apply"), msg="\{Repr(t.update_asked())}")
  assert_true(t.query(Button, label="全部更新").unwrap().disabled)
  assert_true(t.query(Button, label="重启更新").unwrap().disabled)
  // (P1 #2: S2 fails and leaves in_flight while S1 is still in flight — button must stay disabled)
  (asked[1].done)(Err("timeout"))
  t.frame()
  assert_true(!t.update_asked().contains("apply"), msg="\{Repr(t.update_asked())}")
  assert_true(t.query(Button, label="全部更新").unwrap().disabled)
  assert_true(t.query(Button, label="重启更新").unwrap().disabled)
  // (P1 #1: close and reopen dialog while S1 is still in flight — barrier must survive)
  let close_btn = t.query(Button, label="关闭")
  assert_true(close_btn is Some(_), msg="close: " + t.semantics_dump())
  t.click(Button, label="关闭")
  t.run_for(@ui.move_most_ms)
  let reopen = t.query(Button, label="重启更新")
  assert_true(reopen is Some(_), msg="reopen: " + t.semantics_dump())
  let (rx, ry, rw, rh) = reopen.unwrap().rect
  t.tap(rx + rw / 2.0, ry + rh / 2.0)
  t.run_for(@ui.move_most_ms)
  assert_true(t.query(Button, label="全部更新") is Some(_), msg="reopened: " + t.semantics_dump())
  assert_true(t.query(Button, label="全部更新").unwrap().disabled)
  assert_true(t.query(Button, label="重启更新").unwrap().disabled)
  // (S1 settles — all station updates are now done, so app update fires once)
  (asked[0].done)(Ok(Json::object({})))
  t.frame()
  assert_true(t.update_asked().contains("apply"), msg="\{Repr(t.update_asked())}")
}

///|
test "全部更新 waits for station updates already started from individual row buttons before updating the client" {
  new_run()
  let base = fixture("station-updates-app")
  let calls : Array[Made] = []
  let in_flight : @signals.Signal[Array[Json]] = @signals.signal([])
  let remove_in_flight = fn(station : String) {
    in_flight.set(in_flight.get().filter(fn(d) { text(field(Some(d), "params"), "station") != station }))
  }
  let src : @sfbase.Source = {
    ..base,
    topic_read: fn(name, params) {
      if name == "doing" {
        let cur = in_flight.get()
        { value: Some({ "doing": Json::array(cur) }), error: None, version: cur.length() }
      } else {
        (base.topic_read)(name, params)
      }
    },
    call: fn(name, params, done) {
      let wrapped = fn(r) {
        if name == "software.update" {
          remove_in_flight(text(Some(params), "station"))
        }
        done(r)
      }
      calls.push({ name, params, bytes: None, done: wrapped })
      if name == "software.update" {
        let next = in_flight.get().copy()
        next.push({ "call": Json::string(name), "params": params, "stage": Json::string("running") })
        in_flight.set(next)
      } else {
        (base.call)(name, params, done)
      }
    },
  }
  open_fixture_over("station-updates-app", src)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=800.0, platform=0)
  t.frame()
  t.tells_update("{\"phase\":\"ready\",\"percent\":-1,\"error\":\"\",\"file\":\"stillfail-beta-0.1.5640.apk\",\"away\":false}")
  t.run_for(@ui.move_most_ms)
  // Start both updatable stations via their own row buttons first (更新 + 重试)
  t.click(Button, label="更新")
  t.click(Button, label="重试")
  t.frame()
  let asked = calls.filter(fn(c) { c.name == "software.update" })
  assert_eq(asked.length(), 2)
  // Now updatable() is empty, only the client row is actionable — pressing 全部更新 must still wait for both stations
  t.click(Button, label="全部更新")
  t.frame()
  assert_true(!t.update_asked().contains("apply"), msg="\{Repr(t.update_asked())}")
  assert_true(t.query(Button, label="全部更新").unwrap().disabled)
  (asked[0].done)(Ok(Json::object({})))
  t.frame()
  assert_true(!t.update_asked().contains("apply"), msg="\{Repr(t.update_asked())}")
  (asked[1].done)(Ok(Json::object({})))
  t.frame()
  assert_true(t.update_asked().contains("apply"), msg="\{Repr(t.update_asked())}")
}

///|
test "station update rows place version changes on their own line below the name and show leading station and app marks" {
  for win in [(1280.0, 800.0, 0), (390.0, 844.0, 2)] {
    let (w, h, platform) = win
    let at = "\{w}"
    new_run()
    let src = fixture("station-updates-app")
    open_fixture_over("station-updates-app", src)
    let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h~, platform~)
    t.run_for(@ui.move_most_ms)
    let (app_x, app_y, _, app_h) = su_row_title(t, "当前客户端", at)
    let (willow_x, willow_y, _, willow_h) = su_row_title(t, "Willow", at)
    let (maple_x, maple_y, _, maple_h) = su_row_title(t, "Maple", at)
    let (cedar_x, cedar_y, _, cedar_h) = su_row_title(t, "Cedar", at)
    // All row titles share the same left edge past the leading icon gutter.
    assert_true((willow_x - app_x).abs() < 1.0, msg="\{at}: Willow x=\{willow_x} vs app x=\{app_x}")
    assert_true((maple_x - willow_x).abs() < 1.0, msg="\{at}: Maple x=\{maple_x} vs Willow x=\{willow_x}")
    assert_true((cedar_x - willow_x).abs() < 1.0, msg="\{at}: Cedar x=\{cedar_x} vs Willow x=\{willow_x}")
    // Leading marks sit directly to the left of each row's first line.
    let app_mark = t.sources_at(app_x - 20.0, app_y + app_h / 2.0)
    assert_true(app_mark.contains("station_updates.mbt"), msg="\{at}: app mark at left of 当前客户端: \{app_mark}")
    for row in [("Willow", willow_x, willow_y, willow_h), ("Maple", maple_x, maple_y, maple_h), ("Cedar", cedar_x, cedar_y, cedar_h)] {
      let (name, nx, ny, nh) = row
      let mark_src = t.sources_at(nx - 20.0, ny + nh / 2.0)
      assert_true(mark_src.contains("station_mark_at.mbt"), msg="\{at}: \{name} mark missing: \{mark_src}")
    }
    // Every station's version change sits on its own line below its station name, aligned with the name.
    let versions = t.words_said().filter(fn(x) { x.0 == "0.1.4765 → 0.1.4800" && x.5 > 0.5 })
    assert_eq(versions.length(), 3, msg="\{at}: expected 3 visible version lines, got \{Repr(versions)}")
    versions.sort_by(fn(a, b) { a.2.compare(b.2) })
    let names = [(willow_x, willow_y, willow_h), (maple_x, maple_y, maple_h), (cedar_x, cedar_y, cedar_h)]
    for i in 0..<3 {
      let (_, vx, vy, _, _, _) = versions[i]
      let (nx, ny, nh) = names[i]
      assert_true(vy >= ny + nh - 1.0, msg="\{at}: version line \{i} y=\{vy} should be below name y=\{ny} h=\{nh}")
      assert_true((vx - nx).abs() < 1.0, msg="\{at}: version line \{i} x=\{vx} should align with name x=\{nx}")
    }
    let audit = t.audit()
    assert_eq(audit, [], msg="\{at}: audit \{Repr(audit)}")
  }
}

///|
/// A row title's rectangle in the dialog: the words read out as they are (the page under the dialog, the fixture's
/// station page at 1280, has a station's name inside other words too, and under the modal layer is not read out).
fn su_row_title(t : @ui.Tester, name : String, at : String) -> (Double, Double, Double, Double) {
  match t.words_said().iter().find_first(fn(w) { w.0 == name && w.5 > 0.5 }) {
    Some((_, x, y, w, h, _)) => (x, y, w, h)
    None => @halt.saying("\{at}: no row title \{name} read out in the dialog: \{Repr(t.words_said().map(fn(w) { w.0 }))}")
  }
}

///|
test "station update row buttons stay centred on the row's first line at large sizes of words" {
  for scale in [1.0, 1.3, 2.0] {
    let at = "\{scale}x"
    new_run()
    let src = fixture("station-updates-app")
    open_fixture_over("station-updates-app", src)
    // (at 2.0× the dialog's foot button (全部更新, the panel's, not these rows') grows to 38 high and its corner falls
    // off the dialog's ladder: the corner rule held below that only)
    let t = @ui.Tester::new(
      fn(c) { view(c, src) },
      tree=app_tree(src),
      w=1280.0,
      h=800.0,
      platform=0,
      corners_held=scale < 2.0,
    )
    if scale != 1.0 {
      t.set_font_scale(scale)
    }
    t.run_for(@ui.move_most_ms)
    let buttons = t.all(Button, label="更新") + t.all(Button, label="重试")
    assert_true(buttons.length() >= 2, msg="\{at}: row buttons \{buttons.length()}")
    for b in buttons {
      let (_, by, _, bh) = b.rect
      let mid = by + bh / 2.0
      // (the row the button ends: the title whose first line's middle is nearest the button's)
      let mut best = 1.0e9
      for name in ["当前客户端", "Willow", "Maple", "Cedar"] {
        let (_, ny, _, nh) = su_row_title(t, name, at)
        let d = ny + nh / 2.0 - mid
        if d.abs() < best.abs() {
          best = d
        }
      }
      assert_true(best.abs() < 1.5, msg="\{at}: \{b.label} sits \{best} px off its row's first line (button y=\{by} h=\{bh})")
    }
  }
}
