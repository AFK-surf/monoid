// A new chat with nothing to run it on yet (sfpages' new_chat.mbt new_first_station, new_none_up, new_blocked): no
// station, none up, a station with no profile here, none shared with the workspace, no model picked; each its words
// and its way on.

///|
/// The new chat over the `newchat-noprofile` fixture, the core's `newChat` view as `over` makes it.
fn blocked_new(over? : (Map[String, Json]) -> Unit = fn(_) {  }) -> @ui.Tester {
  new_run()
  // (the chat's page made as both_pages runs it now, its new chat too: none outside one)
  let base = fixture("newchat-noprofile")
  let src : Source = {
    ..base,
    topic_read: fn(name, params) {
      let tp = base.topic(name, params).get().snapshot()
      match tp.value {
        Some(Object(m)) if name == "newChat" => {
          let o = m.copy()
          over(o)
          { ..tp, value: Some(Json::object(o)) }
        }
        _ => tp
      }
    },
  }
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=844.0, platform=2)
  open_mode("newchat-noprofile")
  t.draw()
  t.run_for(@ui.move_most_ms)
  t
}

///|
test "a new chat on a station with no profile here: 为 Willow 添加 Profile, and 添加 Profile opens a new profile's page for that station" {
  both_pages(fn() raise {
    let t = blocked_new()
    assert_true(t.find("为 Willow 添加 Profile") is Some(_), msg="\{Repr(t.words().map(fn(w) { w.0 }))}")
    t.click(Button, label="添加 Profile")
    t.draw()
    assert_true(app.nav.top() is Setting(@settings.Route::NewProfile("ws1/st1")))
  })
}

///|
test "a new chat on a station none of whose profiles is shared with the workspace: says so with the core's words, nothing to add from here" {
  both_pages(fn() raise {
    let t = blocked_new(over=fn(o) {
      o["blocked"] = Json::string("shared")
      o["problem"] = Json::string("请让 Willow 的所有者把 Profile 分享到星火工作室。")
    })
    assert_true(t.find("Willow 尚无可用于此 workspace 的 Profile") is Some(_), msg="\{Repr(t.words().map(fn(w) { w.0 }))}")
    assert_true(t.find("请让 Willow 的所有者把 Profile 分享到星火工作室。") is Some(_))
    assert_true(t.find("添加 Profile") is None)
    assert_true(t.find("查看 Profile") is None)
  })
}

///|
test "a new chat on a station whose profiles have no model picked: 查看 Profile 的模型, and 查看 Profile opens that station's profiles" {
  both_pages(fn() raise {
    let t = blocked_new(over=fn(o) { o["blocked"] = Json::string("models") })
    assert_true(t.find("查看 Profile 的模型") is Some(_), msg="\{Repr(t.words().map(fn(w) { w.0 }))}")
    t.click(Button, label="查看 Profile")
    t.draw()
    assert_true(app.nav.top() is Setting(@settings.Route::Profiles("ws1/st1")))
  })
}

///|
test "a new chat in a workspace with no station at all: the first to add" {
  both_pages(fn() raise {
    let t = blocked_new(over=fn(o) {
      o["stations"] = Json::array([])
      o.remove("station") |> ignore
      o["any"] = Json::boolean(false)
    })
    assert_true(t.find("添加第一台 station") is Some(_), msg="\{Repr(t.words().map(fn(w) { w.0 }))}")
  })
}

///|
test "a new chat in a workspace whose stations are all away: 没有在线的 station" {
  both_pages(fn() raise {
    let t = blocked_new(over=fn(o) {
      o.remove("station") |> ignore
      o["any"] = Json::boolean(true)
    })
    assert_true(t.find("没有在线的 station") is Some(_), msg="\{Repr(t.words().map(fn(w) { w.0 }))}")
    assert_true(t.find("添加第一台 station") is None)
  })
}

///|
test "new chat and model picker offer 1-click in-place protect/update for unprotected/tooOld station, guide members, and clear once protected" {
  let block : @signals.Signal[Json?] = @signals.signal(
    Some(Json::object({ "reason": Json::string("unprotected"), "canManage": Json::boolean(true), "canProtect": Json::boolean(true) })),
  )
  let rpcs : Array[(String, Json)] = []
  new_run()
  let base = fixture("newchat")
  let src : Source = {
    ..base,
    topic_read: fn(name, params) {
      let tp = base.topic(name, params).get().snapshot()
      if name == "newChat" || name == "pick" {
        match tp.value {
          Some(Object(m)) => {
            let o = m.copy()
            match block.get() {
              Some(b) => o["safeModeBlock"] = b
              None => o.remove("safeModeBlock") |> ignore
            }
            { ..tp, value: Some(Json::object(o)), version: tp.version + (if block.get() is Some(_) { 1 } else { 2 }) }
          }
          _ => tp
        }
      } else {
        tp
      }
    },
    call: fn(name, params, done) {
      rpcs.push((name, params))
      if name == "lock.joinStation" || name == "software.update" {
        done(Ok(Json::object({})))
      } else {
        (base.call)(name, params, done)
      }
    },
  }
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=900.0, platform=0)
  open_mode("newchat")
  t.draw()
  t.run_for(@ui.move_most_ms)

  let check_audit = fn(label : String) raise {
    let faults = t.audit().filter(fn(f) { !f.contains("edge_node.mbt") })
    assert_eq(faults, [], msg="\{label}: " + faults.join("; "))
  }

  // 1. Unprotected + canProtect: new chat shows concise strip with 1-click 保护 button ONCE
  assert_true(t.find(@sf.t("web-pages.stations.unprotected.modelHint")) is Some(_), msg="new chat shows unprotected hint")
  assert_eq(
    t.words().filter(fn(w) { w.0.contains(@sf.t("web-pages.stations.unprotected.modelHint")) }).length(),
    1,
    msg="new chat shows unprotected hint once before opening picker",
  )
  assert_true(t.query(Button, label=@sf.t("web-pages.security.join")) is Some(_), msg="new chat shows 1-click protect button")
  check_audit("new chat unprotected audit")

  // 2. Open model picker on New Chat (of == "new") -> hint must NOT be duplicated inside the picker popover
  let model_btn = t.all(Button).iter().find_first(fn(b) { b.label.contains("Opus") })
  assert_true(model_btn is Some(_), msg="model picker trigger found")
  match model_btn {
    Some(btn) => {
      let (x, y, w, h) = btn.rect
      t.tap(x + w / 2.0, y + h / 2.0)
      t.run_for(@ui.move_most_ms)
    }
    None => ()
  }
  assert_true(@sf.presenting(), msg="model picker popover opened")
  assert_eq(
    t.words().filter(fn(w) { w.0.contains(@sf.t("web-pages.stations.unprotected.modelHint")) }).length(),
    1,
    msg="opening New Chat model picker must not duplicate the safe-mode hint",
  )
  check_audit("new chat model picker no-duplicate audit")
  @sf.presenters_reset()
  t.stepped()
  t.frame()

  // 3. Clicking 保护 on New Chat strip runs lock.joinStation directly in place
  t.click(Button, label=@sf.t("web-pages.security.join"))
  t.run_for(@ui.move_most_ms)
  assert_true(rpcs.iter().any(fn(c) { c.0 == "lock.joinStation" && text(Some(c.1), "station") == "st1" }), msg="1-click protect called lock.joinStation")

  // 4. Switch to tooOld + canUpdate -> clicking 更新 runs software.update in place
  rpcs.clear()
  block.set(Some(Json::object({ "reason": Json::string("tooOld"), "canManage": Json::boolean(true), "canUpdate": Json::boolean(true) })))
  t.run_for(@ui.move_most_ms)
  assert_true(t.find(@sf.t("web-pages.stations.unprotected.modelHintTooOld")) is Some(_), msg="new chat shows tooOld hint")
  t.click(Button, label=@sf.t("web-main.versions.update"))
  t.run_for(@ui.move_most_ms)
  assert_true(rpcs.iter().any(fn(c) { c.0 == "software.update" && text(Some(c.1), "station") == "ws1/st1" }), msg="1-click update called software.update")

  // 5. Switch to unprotected + canManage (no canProtect) -> 安全设置 opens Settings › Security
  block.set(Some(Json::object({ "reason": Json::string("unprotected"), "canManage": Json::boolean(true) })))
  t.run_for(@ui.move_most_ms)
  t.click(Button, label=@sf.t("web-pages.stations.unprotected.securityAction"))
  t.run_for(@ui.move_most_ms)
  assert_true(app.nav.top() == Setting(Security), msg="clicking securityAction navigates to Settings › Security")

  // 6. Return to new chat, switch to plain member -> member guidance (points at owner) with no action button
  app.nav.pop() |> ignore
  block.set(Some(Json::object({ "reason": Json::string("unprotected"), "canManage": Json::boolean(false) })))
  t.run_for(@ui.move_most_ms)
  assert_true(t.find(@sf.t("web-pages.stations.unprotected.modelHintMember")) is Some(_), msg="member sees contact owner hint")
  assert_true(t.query(Button, label=@sf.t("web-pages.security.join")) is None, msg="member sees no protect button")
  assert_true(t.query(Button, label=@sf.t("web-pages.stations.unprotected.securityAction")) is None, msg="member sees no securityAction button")
  check_audit("member new chat audit")

  // 7. Once protected -> hint disappears completely
  block.set(None)
  t.run_for(@ui.move_most_ms)
  assert_true(t.find(@sf.t("web-pages.stations.unprotected.modelHintMember")) is None, msg="hint disappears once protected")
  assert_true(t.find(@sf.t("web-pages.stations.unprotected.modelHintTooOld")) is None, msg="tooOld hint gone once protected")
  check_audit("protected new chat audit")
}

///|
test "existing chat model picker (of != new) shows safeModeBlock strip with 1-click protect/update/security and clears once protected" {
  let block : @signals.Signal[Json?] = @signals.signal(
    Some(Json::object({ "reason": Json::string("unprotected"), "canManage": Json::boolean(true), "canProtect": Json::boolean(true) })),
  )
  let rpcs : Array[(String, Json)] = []
  new_run()
  let base = fixture("chat")
  let src : Source = {
    ..base,
    topic_read: fn(name, params) {
      let tp = base.topic(name, params).get().snapshot()
      if name == "pick" {
        match tp.value {
          Some(Object(m)) => {
            let o = m.copy()
            match block.get() {
              Some(b) => o["safeModeBlock"] = b
              None => o.remove("safeModeBlock") |> ignore
            }
            { ..tp, value: Some(Json::object(o)), version: tp.version + (if block.get() is Some(_) { 1 } else { 2 }) }
          }
          _ => tp
        }
      } else {
        tp
      }
    },
    call: fn(name, params, done) {
      rpcs.push((name, params))
      if name == "lock.joinStation" || name == "software.update" {
        done(Ok(Json::object({})))
      } else {
        (base.call)(name, params, done)
      }
    },
  }
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=900.0, platform=0)
  open_mode("chat")
  t.draw()
  t.run_for(@ui.move_most_ms)

  @sfpages.open_triple_panel(src, "ws1/st1", "session:s-c1", @sf.Anchor::At(120.0, 120.0, 160.0, 32.0))
  t.run_for(@ui.move_most_ms)
  assert_true(@sf.presenting(), msg="existing chat model picker opened")
  assert_true(t.find(@sf.t("web-pages.stations.unprotected.modelHint")) is Some(_), msg="existing chat picker shows unprotected hint")
  t.click(Button, label=@sf.t("web-pages.security.join"))
  t.run_for(@ui.move_most_ms)
  assert_true(@sf.presenting(), msg="1-click protect keeps picker open")
  assert_true(rpcs.iter().any(fn(c) { c.0 == "lock.joinStation" && text(Some(c.1), "station") == "st1" }), msg="picker 1-click protect called lock.joinStation")

  rpcs.clear()
  block.set(Some(Json::object({ "reason": Json::string("tooOld"), "canManage": Json::boolean(true), "canUpdate": Json::boolean(true) })))
  t.run_for(@ui.move_most_ms)
  assert_true(t.find(@sf.t("web-pages.stations.unprotected.modelHintTooOld")) is Some(_), msg="existing chat picker shows tooOld hint")
  t.click(Button, label=@sf.t("web-main.versions.update"))
  t.run_for(@ui.move_most_ms)
  assert_true(rpcs.iter().any(fn(c) { c.0 == "software.update" && text(Some(c.1), "station") == "ws1/st1" }), msg="picker 1-click update called software.update")

  block.set(Some(Json::object({ "reason": Json::string("unprotected"), "canManage": Json::boolean(true) })))
  t.run_for(@ui.move_most_ms)
  t.click(Button, label=@sf.t("web-pages.stations.unprotected.securityAction"))
  t.run_for(@ui.move_most_ms)
  assert_false(@sf.presenting(), msg="securityAction closes picker")
  assert_true(app.nav.top() == Setting(Security), msg="securityAction opens Settings > Security")
}

///|
test "new_blocked_node shows safeModeBlock strip on a blocked new chat with no profile on an unprotected station" {
  both_pages(fn() raise {
    let t = blocked_new(over=fn(o) {
      o["safeModeBlock"] = Json::object({ "reason": Json::string("unprotected"), "canManage": Json::boolean(true), "canProtect": Json::boolean(true) })
    })
    assert_true(t.find("为 Willow 添加 Profile") is Some(_))
    assert_true(t.find(@sf.t("web-pages.stations.unprotected.modelHint")) is Some(_), msg="blocked new chat shows safeModeBlock strip")
    assert_true(t.query(Button, label=@sf.t("web-pages.security.join")) is Some(_), msg="blocked new chat shows 1-click protect button")
  })
}
