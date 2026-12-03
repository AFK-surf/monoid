// A profile's page (accounts.mbt) alone over the settings' fixture: Willow's
// (ws1/st1) Claude subscription and its API key, wide; ChatGPT 团队's.

///|
test "a profile's page, wide: who it is and whether it works, then its allowance and who uses it, sharing, settings" {
  let t = setting_tester(Profile("ws1/st1", "cc"), 1280.0)
  // its head: its name, what it is (the core's words), its last check
  assert_true(t.find("Claude 主账号") is Some(_))
  assert_true(t.find("订阅账号 · Ultra") is Some(_), msg="what it is")
  assert_true(t.find("订阅有效 · 5 分钟前检查") is Some(_), msg="its check in a line")
  // what is left of its allowance, a dial each, and who uses it in the same card
  assert_true(t.find("额度") is Some(_))
  assert_true(t.find("5 小时") is Some(_) && t.find("本周") is Some(_), msg="its windows")
  assert_true(t.find("星火助手") is Some(_))
  // whom it is shared with, and its settings
  scrolled_to(t, 1280.0, "分享给其他 station")
  assert_true(t.find("分享给其他 station") is Some(_), msg="sharing")
  scrolled_to(t, 1280.0, "默认 Fast")
  assert_true(t.find("默认 Fast") is Some(_))
}

///|
test "checking a Claude account does not ask for confirmation" {
  for (w, platform) in page_cases {
    let calls : Array[String] = []
    let t = setting_tester(Profile("ws1/st1", "cc"), w, platform~, over=fn(s) {
      { ..s, call: fn(name, params, done) {
          if name == "profile.check" || name == "profile.quota" { calls.push(name) }
          (s.call)(name, params, done)
        } }
    })
    t.click(Button, label="重新检查")
    t.frame()
    assert_eq(calls, ["profile.check", "profile.quota"])
    assert_false(@sf.presenting())
  }
}

///|
test "returning to a Claude account's open login page does not ask again" {
  for (w, platform) in page_cases {
    let calls : Array[String] = []
    let t = setting_tester(Profile("ws1/st1", "cc"), w, platform~, mode="settings-profile-login-station", over=fn(s) {
      fn with_open_screen(v : Json) -> Json {
        match v {
          Object(o) => {
            let copy = o.copy()
            for key, value in o { copy[key] = with_open_screen(value) }
            if text(Some(v), "state") == "needs_code" && flag(Some(v), "browser") {
              copy["screen"] = "browser:T1"
            }
            Json::object(copy)
          }
          Array(a) => Json::array(a.map(with_open_screen))
          _ => v
        }
      }
      { ..s,
        topic_read: fn(name, params) {
          let r = s.topic(name, params).get().snapshot()
          { ..r, value: r.value.map(with_open_screen) }
        },
        call: fn(name, params, done) {
          if name == "profile.loginBrowser" {
            calls.push(name)
            done(Ok({ "screen": "browser:T1" }))
          } else {
            (s.call)(name, params, done)
          }
        },
      }
    })
    t.click(Button, label="回到 Willow 的浏览器")
    t.frame()
    assert_eq(calls, ["profile.loginBrowser"])
    assert_false(@sf.presenting())
    assert_true(t.audit().is_empty())
  }
}

///|
test "a shared subscription's main switch and its station details remain usable at each width" {
  for case in page_cases {
    let (w, platform) = case
    let calls : Array[(String, Json)] = []
    let t = setting_tester(Profile("ws1/st1", "cc"), w, platform~, h=2400.0, over=fn(s) {
      { ..s, call: fn(name, params, done) {
          calls.push((name, params))
          if name == "profile.share" { done(Ok(obj([]))) } else { (s.call)(name, params, done) }
        } }
    })
    let at = "\{w} platform \{platform}"
    scrolled_to(t, w, "分享给其他 station")
    assert_eq(t.get(Switch, label="分享给其他 station").check, Some(On), msg=at)
    assert_true(t.find("所在 station") is Some(_) && t.find("可用的 station") is Some(_), msg=at)
    assert_true(t.find("将此账号迁移到其他 station") is Some(_), msg=at)
    assert_true(t.find("允许其他 station 上的对话使用此账号") is Some(_), msg=at)
    assert_true(t.find("选择哪些 station 可以使用此账号") is Some(_), msg=at)
    let boxes = t.boxes_held()
    let switch_title = boxes.filter(fn(b) { b.text == "分享给其他 station" })
    assert_eq(switch_title.length(), 1, msg=at)
    for title in ["所在 station", "可用的 station"] {
      let found = boxes.filter(fn(b) { b.text == title })
      assert_eq(found.length(), 1, msg="\{at}: \{title}")
      assert_eq(found[0].weight, 500, msg="\{at}: \{title}")
      assert_eq(found[0].color, switch_title[0].color, msg="\{at}: \{title} ink")
    }
    t.tap_text("所在 station")
    t.run_for(@motion.presence_in_ms)
    assert_true(t.find("移到哪台 station？") is Some(_), msg=at)
    @sf.presenters_reset()
    // (what was presented let go at once by hand, the test's way to close it: no signal of it, said)
    t.stepped()
    t.frame()
    t.tap_text("可用的 station")
    presented_in(t)
    assert_true(t.find("以后新加的 station 也能用") is Some(_), msg=at)
    assert_eq(t.get(Button, label="全部 station").selected, Some(true), msg=at)
    assert_eq(t.get(Button, label="跟随工作区白名单").selected, Some(false), msg=at)
    assert_eq(t.get(Button, label="指定 station").selected, Some(false), msg=at)
    assert_eq(t.audit(), [], msg="\{at}: " + t.audit().join("; "))
    @sf.presenters_reset()
    // (what was presented let go at once by hand, the test's way to close it: no signal of it, said)
    t.stepped()
    t.frame()
    t.click(Switch, label="分享给其他 station")
    t.frame()
    let asked = calls.filter(fn(c) { c.0 == "profile.share" })
    assert_eq(asked.length(), 1, msg=at)
    assert_false(flag(Some(asked[0].1), "on"), msg=at)
  }
}

///|
test "which stations may use a share is said with the stations it was chosen among, so only theirs change" {
  let calls : Array[Json] = []
  let t = setting_tester(Profile("ws1/st1", "cc"), 1280.0, h=2400.0, over=fn(s) {
    { ..s, call: fn(name, params, done) {
        if name == "profile.share" {
          calls.push(params)
          done(Ok(obj([])))
        } else {
          (s.call)(name, params, done)
        }
      } }
  })
  scrolled_to(t, 1280.0, "可用的 station")
  let among = fn(p : Json) -> Array[String] {
    match field(Some(p), "among") {
      Some(Array(a)) => a.filter_map(fn(x) { if x is String(v) { Some(v) } else { None } })
      _ => []
    }
  }
  // Maple left out: the list of those ticked, and every one listed as what it was chosen among
  t.tap_text("可用的 station")
  t.run_for(@motion.presence_in_ms)
  t.click(Switch, label="Maple")
  t.frame()
  t.click(Button, label="完成")
  t.run_for(@motion.presence_out_ms)
  assert_eq(calls.length(), 1)
  assert_eq(field(Some(calls[0]), "allow"), Some(Json::array([Json::string("st1")])))
  assert_eq(among(calls[0]), ["st1", "st2"])
  // all of them ticked: no list, so the station keeps what was chosen of the others where it is in several workspaces
  t.tap_text("可用的 station")
  t.run_for(@motion.presence_in_ms)
  t.click(Button, label="完成")
  t.run_for(@motion.presence_out_ms)
  assert_eq(calls.length(), 2)
  assert_eq(field(Some(calls[1]), "allow"), None)
  assert_eq(among(calls[1]), ["st1", "st2"])
}

///|
test "a profile's workspace row shows its own mark, but no repeated initial without one" {
  for (w, platform) in page_cases {
    for (emoji, icon) in [("", ""), ("🌱", ""), ("", "glyph:star")] {
      let t = setting_tester(Profile("ws1/st1", "cc"), w, platform~, h=2400.0, over=fn(base) {
        {
          ..base,
          topic_read: fn(name, params) {
            if name == "memberships" {
              {
                value: Some({
                  "manages": true,
                  "workspaces": [{ "workspace": "", "name": "个人", "home": false }],
                  "stationWorkspaces": [{ "workspace": "ws2", "name": "个人", "home": false, "emoji": Json::string(emoji), "icon": Json::string(icon) }],
                }),
                error: None,
                version: 1,
              }
            } else {
              base.topic(name, params).get().snapshot()
            }
          },
        }
      })
      let at = "\{w} platform \{platform}, emoji \{emoji}, icon \{icon}"
      assert_true(t.get(Switch, label="个人").check is Some(_), msg=at)
      assert_true(t.boxes_held().filter(fn(b) { b.text == "个" }).is_empty(), msg=at)
      assert_eq(t.boxes_held().iter().any(fn(b) { b.text == "🌱" }), emoji != "", msg=at)
      assert_eq(drawn_names().iter().any(fn(n) { n.has_prefix("sf/pic/glyph/star") }), icon != "", msg=at)
    }
  }
}

///|
/// What the window's tree draws called by name now (View::drawn_as: a mark's glyph, sf/pic/glyph/NAME), each drawn
/// node's.
fn drawn_names() -> Array[String] {
  match @ui.view_tree() {
    Some(tree) => tree.drawn().map(fn(d) { tree.drawn_name(d.id) })
    None => []
  }
}

///|
test "a shared account's station rows explain what each row is for without per-station status rows" {
  for (w, platform) in page_cases {
    let t = setting_tester(Profile("ws1/st1", "cc"), w, platform~, h=2400.0)
    let at = "\{w} platform \{platform}"
    assert_true(t.find("所在 station") is Some(_), msg=at)
    assert_true(t.find("将此账号迁移到其他 station") is Some(_), msg=at)
    assert_true(t.find("允许其他 station 上的对话使用此账号") is Some(_), msg=at)
    assert_true(t.find("选择哪些 station 可以使用此账号") is Some(_), msg=at)
    assert_true(t.query(Link, label="Maple") is None, msg="\{at}: per-station rows removed")
  }
}

///|
/// The fixture's Claude subscription before it is shared.
fn unshared_claude(s : Source) -> Source {
  fn without_share(v : Json) -> Json {
    match v {
      Object(o) => {
        let p = o.copy()
        for k, x in o {
          p[k] = without_share(x)
        }
        if o.get("id") == Some(Json::string("cc")) && o.contains("available") {
          p.remove("share")
        }
        Json::object(p)
      }
      Array(a) => Json::array(a.map(without_share))
      _ => v
    }
  }
  {
    ..s,
    topic_read: fn(name, params) {
      let v = s.topic(name, params).get().snapshot()
      match v.value {
        Some(x) => { ..v, value: Some(without_share(x)) }
        None => v
      }
    },
  }
}

///|
/// Replaces the stations list on a profile's sharing entry (for 1-station and 3-station share tests).
fn with_share_stations(s : Source, stations : Array[Json]) -> Source {
  fn shaped(v : Json) -> Json {
    match v {
      Object(o) => {
        let p = o.copy()
        for k, x in o {
          p[k] = shaped(x)
        }
        if o.contains("stations") && o.contains("members") {
          p["stations"] = Json::array(stations)
        }
        Json::object(p)
      }
      Array(a) => Json::array(a.map(shaped))
      _ => v
    }
  }
  {
    ..s,
    topic_read: fn(name, params) {
      let v = s.topic(name, params).get().snapshot()
      match v.value {
        Some(x) => { ..v, value: Some(shaped(x)) }
        None => v
      }
    },
  }
}

///|
test "sharing a Claude subscription asks about requests on the target stations before enabling it" {
  for case in page_cases {
    let (w, platform) = case
    let asked : Array[Json] = []
    let t = setting_tester(Profile("ws1/st1", "cc"), w, platform~, h=2400.0, over=fn(base) {
      let s = unshared_claude(base)
      { ..s, call: fn(name, params, done) {
        if name == "profile.share" { asked.push(params) }
        (s.call)(name, params, done)
      } }
    })
    let at = "\{w} platform \{platform}"
    scrolled_to(t, w, "分享给其他 station")
    assert_eq(t.get(Switch, label="分享给其他 station").check, Some(Off), msg=at)
    t.click(Switch, label="分享给其他 station")
    t.frame()
    assert_true(@sf.presenting(), msg=at)
    assert_eq(asked.length(), 0, msg="\{at}: not shared before confirmation")
    presented_in(t)
    assert_true(t.find("其他 station 会借用此账号的登录凭证，在各自的机器上直接向 Claude 发送请求") is Some(_), msg=at)
    assert_true(t.find("请自行确保目标 station 能安全访问 Claude") is Some(_), msg=at)
    assert_eq(t.get(Button, label="全部 station").selected, Some(false), msg=at)
    assert_eq(t.get(Button, label="跟随工作区白名单").selected, Some(true), msg=at)
    assert_eq(t.get(Button, label="指定 station").selected, Some(false), msg=at)
    assert_eq(t.get(Switch, label="Maple").check, Some(On), msg=at)
    assert_eq(t.get(Switch, label="Willow").check, Some(On), msg=at)
    assert_true(t.get(Switch, label="Willow").disabled, msg=at)
    assert_false(t.get(Button, label="已了解，分享账号").disabled, msg=at)
    assert_eq(t.audit(), [], msg="\{at}: " + t.audit().join("; "))
    t.click(Button, label="取消")
    t.run_for(@motion.presence_out_ms)
    assert_eq(asked.length(), 0, msg="\{at}: cancellation does not share")
    assert_eq(t.get(Switch, label="分享给其他 station").check, Some(Off), msg=at)
    t.click(Switch, label="分享给其他 station")
    presented_in(t)
    assert_eq(t.get(Button, label="跟随工作区白名单").selected, Some(true), msg=at)
    assert_false(t.get(Button, label="已了解，分享账号").disabled, msg=at)
    assert_eq(t.audit(), [], msg="\{at}: " + t.audit().join("; "))
    t.click(Button, label="已了解，分享账号")
    t.frame()
    assert_eq(asked.length(), 1, msg="\{at}: shared after confirmation")
    assert_eq(text(Some(asked[0]), "station"), "ws1/st1", msg=at)
    assert_eq(text(Some(asked[0]), "id"), "cc", msg=at)
    assert_eq(field(Some(asked[0]), "on"), Some(Json::boolean(true)), msg=at)
    assert_eq(field(Some(asked[0]), "allowAuto"), Some(Json::boolean(true)), msg="\{at}: defaults to whitelist")
    assert_eq(field(Some(asked[0]), "allow"), None, msg=at)
    assert_eq(field(Some(asked[0]), "among"), None, msg="\{at}: initial share omits among")
    // Older station without shareAllowAuto: whitelist is disabled and off, requires picking before confirming
    let old_asked : Array[Json] = []
    let old = setting_tester(Profile("ws1/st1", "cc"), w, platform~, over=fn(base) {
      let s = with_share_auto(unshared_claude(base), auto_ok=false)
      { ..s, call: fn(name, params, done) {
        if name == "profile.share" { old_asked.push(params) }
        (s.call)(name, params, done)
      } }
    })
    scrolled_to(old, w, "分享给其他 station")
    old.click(Switch, label="分享给其他 station")
    presented_in(old)
    assert_eq(old.get(Button, label="全部 station").selected, Some(false), msg=at)
    assert_eq(old.get(Button, label="跟随工作区白名单").selected, Some(false), msg=at)
    assert_eq(old.get(Button, label="指定 station").selected, Some(false), msg=at)
    assert_true(old.get(Button, label="跟随工作区白名单").disabled, msg=at)
    assert_eq(old.get(Switch, label="Maple").check, Some(Off), msg=at)
    assert_true(old.get(Button, label="已了解，分享账号").disabled, msg=at)
    old.click(Switch, label="Maple")
    old.run_for(@ui.move_most_ms)
    assert_eq(old.get(Button, label="指定 station").selected, Some(true), msg=at)
    assert_eq(old.get(Button, label="全部 station").selected, Some(false), msg="\{at}: ticking every current station stays in Picked")
    assert_false(old.get(Button, label="已了解，分享账号").disabled, msg=at)
    old.click(Button, label="已了解，分享账号")
    old.frame()
    assert_eq(old_asked.length(), 1, msg=at)
    assert_eq(field(Some(old_asked[0]), "allowAuto"), None, msg=at)
    assert_eq(field(Some(old_asked[0]), "allow"), Some(Json::array([Json::string("st1"), Json::string("st2")])), msg="\{at}: manual tick of all current stations sends explicit allow")
  }
}

///|
test "sharing an account with three stations defaults to whitelist, supports partial pick and select-all toggle without among" {
  let three : Array[Json] = [
    { "id": "st1", "name": "Willow", "online": true },
    { "id": "st2", "name": "Maple", "online": true },
    { "id": "st3", "name": "Birch", "online": true },
  ]
  for case in page_cases {
    let (w, platform) = case
    let asked : Array[Json] = []
    // (tall enough that the dialog's rows, the whitelist's among them, need no scrolling)
    let t = setting_tester(Profile("ws1/st1", "cc"), w, platform~, h=2400.0, over=fn(base) {
      let s = with_share_stations(unshared_claude(base), three)
      { ..s, call: fn(name, params, done) {
        if name == "profile.share" {
          asked.push(params)
          done(Ok(obj([])))
        } else {
          (s.call)(name, params, done)
        }
      } }
    })
    let at = "\{w} platform \{platform}"
    scrolled_to(t, w, "分享给其他 station")
    t.click(Switch, label="分享给其他 station")
    presented_in(t)
    assert_eq(t.get(Button, label="全部 station").selected, Some(false), msg=at)
    assert_eq(t.get(Button, label="跟随工作区白名单").selected, Some(true), msg=at)
    assert_eq(t.get(Button, label="指定 station").selected, Some(false), msg=at)
    assert_eq(t.get(Switch, label="Maple").check, Some(Off), msg=at)
    assert_eq(t.get(Switch, label="Birch").check, Some(Off), msg=at)
    assert_true(t.find("以后新加的 station 不会自动加进来") is Some(_), msg=at)
    assert_false(t.get(Button, label="已了解，分享账号").disabled, msg=at)
    assert_eq(t.audit(), [], msg="\{at}: " + t.audit().join("; "))
    // Partial pick: only Maple (exits whitelist mode into Picked)
    t.click(Switch, label="Maple")
    t.run_for(@ui.move_most_ms)
    assert_eq(t.get(Button, label="全部 station").selected, Some(false), msg=at)
    assert_eq(t.get(Button, label="跟随工作区白名单").selected, Some(false), msg=at)
    assert_eq(t.get(Button, label="指定 station").selected, Some(true), msg=at)
    assert_eq(t.get(Switch, label="Maple").check, Some(On), msg=at)
    assert_eq(t.get(Switch, label="Birch").check, Some(Off), msg=at)
    assert_false(t.get(Button, label="已了解，分享账号").disabled, msg=at)
    assert_eq(t.audit(), [], msg="\{at}: " + t.audit().join("; "))
    // Ticking Birch too (now every current station is on) stays in Picked and does NOT jump to All stations
    t.click(Switch, label="Birch")
    t.run_for(@ui.move_most_ms)
    assert_eq(t.get(Button, label="全部 station").selected, Some(false), msg="\{at}: ticking all current stations must not select All stations")
    assert_eq(t.get(Button, label="指定 station").selected, Some(true), msg=at)
    assert_eq(t.get(Switch, label="Maple").check, Some(On), msg=at)
    assert_eq(t.get(Switch, label="Birch").check, Some(On), msg=at)
    // Untick Birch back to partial pick [st1, st2] and confirm
    t.click(Switch, label="Birch")
    t.run_for(@ui.move_most_ms)
    t.click(Button, label="已了解，分享账号")
    t.run_for(@motion.presence_out_ms)
    assert_eq(asked.length(), 1, msg=at)
    assert_eq(field(Some(asked[0]), "on"), Some(Json::boolean(true)), msg=at)
    assert_eq(field(Some(asked[0]), "allowAuto"), None, msg=at)
    assert_eq(field(Some(asked[0]), "allow"), Some(Json::array([Json::string("st1"), Json::string("st2")])), msg=at)
    assert_eq(field(Some(asked[0]), "among"), None, msg="\{at}: initial partial share omits among")
    // Re-open and test All stations -> Picked (keeps current stations ticked) -> All stations
    t.click(Switch, label="分享给其他 station")
    presented_in(t)
    t.click(Button, label="全部 station")
    t.run_for(@ui.move_most_ms)
    assert_eq(t.get(Button, label="全部 station").selected, Some(true), msg=at)
    assert_eq(t.get(Button, label="跟随工作区白名单").selected, Some(false), msg=at)
    assert_eq(t.get(Button, label="指定 station").selected, Some(false), msg=at)
    assert_eq(t.get(Switch, label="Maple").check, Some(On), msg=at)
    assert_eq(t.get(Switch, label="Birch").check, Some(On), msg=at)
    assert_true(t.find("以后新加的 station 也能用") is Some(_), msg=at)
    assert_false(t.get(Button, label="已了解，分享账号").disabled, msg=at)
    assert_eq(t.audit(), [], msg="\{at}: " + t.audit().join("; "))
    t.click(Button, label="指定 station")
    t.frame()
    assert_eq(t.get(Button, label="全部 station").selected, Some(false), msg=at)
    assert_eq(t.get(Button, label="指定 station").selected, Some(true), msg=at)
    assert_eq(t.get(Switch, label="Maple").check, Some(On), msg="\{at}: switching All -> Picked keeps current stations on")
    assert_eq(t.get(Switch, label="Birch").check, Some(On), msg=at)
    assert_false(t.get(Button, label="已了解，分享账号").disabled, msg=at)
    t.click(Switch, label="Maple")
    t.click(Switch, label="Birch")
    t.frame()
    assert_true(t.get(Button, label="已了解，分享账号").disabled, msg="\{at}: Picked with no other station disables initial share")
    t.click(Button, label="全部 station")
    t.frame()
    t.click(Button, label="已了解，分享账号")
    t.run_for(@motion.presence_out_ms)
    assert_eq(asked.length(), 2, msg=at)
    assert_eq(field(Some(asked[1]), "on"), Some(Json::boolean(true)), msg=at)
    assert_eq(field(Some(asked[1]), "allowAuto"), None, msg=at)
    assert_eq(field(Some(asked[1]), "allow"), None, msg="\{at}: All stations omits allow")
    assert_eq(field(Some(asked[1]), "among"), None, msg="\{at}: initial All stations omits among")
  }
}

///|
test "sharing an account with only its own station defaults to whitelist and requires All stations if switched to Picked" {
  let one : Array[Json] = [{ "id": "st1", "name": "Willow", "online": true }]
  for case in page_cases {
    let (w, platform) = case
    let asked : Array[Json] = []
    let t = setting_tester(Profile("ws1/st1", "cc"), w, platform~, over=fn(base) {
      let s = with_share_stations(unshared_claude(base), one)
      { ..s, call: fn(name, params, done) {
        if name == "profile.share" {
          asked.push(params)
          done(Ok(obj([])))
        } else {
          (s.call)(name, params, done)
        }
      } }
    })
    let at = "\{w} platform \{platform}"
    scrolled_to(t, w, "分享给其他 station")
    t.click(Switch, label="分享给其他 station")
    presented_in(t)
    assert_eq(t.get(Button, label="全部 station").selected, Some(false), msg=at)
    assert_eq(t.get(Button, label="跟随工作区白名单").selected, Some(true), msg=at)
    assert_false(t.get(Button, label="已了解，分享账号").disabled, msg=at)
    t.click(Button, label="指定 station")
    t.frame()
    assert_eq(t.get(Button, label="跟随工作区白名单").selected, Some(false), msg=at)
    assert_eq(t.get(Button, label="指定 station").selected, Some(true), msg=at)
    assert_true(t.get(Button, label="已了解，分享账号").disabled, msg=at)
    assert_eq(t.audit(), [], msg="\{at}: " + t.audit().join("; "))
    t.click(Button, label="全部 station")
    t.run_for(@ui.move_most_ms)
    assert_eq(t.get(Button, label="全部 station").selected, Some(true), msg=at)
    assert_true(t.find("以后新加的 station 也能用") is Some(_), msg=at)
    assert_false(t.get(Button, label="已了解，分享账号").disabled, msg=at)
    assert_eq(t.audit(), [], msg="\{at}: " + t.audit().join("; "))
    t.click(Button, label="已了解，分享账号")
    t.run_for(@motion.presence_out_ms)
    assert_eq(asked.length(), 1, msg=at)
    assert_eq(field(Some(asked[0]), "on"), Some(Json::boolean(true)), msg=at)
    assert_eq(field(Some(asked[0]), "allowAuto"), None, msg=at)
    assert_eq(field(Some(asked[0]), "allow"), None, msg=at)
    assert_eq(field(Some(asked[0]), "among"), None, msg=at)
  }
}

///|
test "editing allowed stations supports switching All stations to Picked (keeping all current stations) and picking a subset with among" {
  let three : Array[Json] = [
    { "id": "st1", "name": "Willow", "online": true },
    { "id": "st2", "name": "Maple", "online": true },
    { "id": "st3", "name": "Birch", "online": true },
  ]
  for case in page_cases {
    let (w, platform) = case
    let asked : Array[Json] = []
    let t = setting_tester(Profile("ws1/st1", "cc"), w, platform~, h=2400.0, over=fn(base) {
      let s = with_share_stations(base, three)
      { ..s, call: fn(name, params, done) {
        if name == "profile.share" {
          asked.push(params)
          done(Ok(obj([])))
        } else {
          (s.call)(name, params, done)
        }
      } }
    })
    let at = "\{w} platform \{platform}"
    scrolled_to(t, w, "可用的 station")
    t.tap_text("可用的 station")
    presented_in(t)
    assert_eq(t.get(Button, label="全部 station").selected, Some(true), msg=at)
    assert_eq(t.get(Button, label="指定 station").selected, Some(false), msg=at)
    assert_eq(t.get(Switch, label="Maple").check, Some(On), msg=at)
    assert_eq(t.get(Switch, label="Birch").check, Some(On), msg=at)
    assert_false(t.get(Button, label="完成").disabled, msg=at)
    assert_eq(t.audit(), [], msg="\{at}: " + t.audit().join("; "))
    // Switching from All stations to Picked keeps all current stations ticked and submits explicit allow
    t.click(Button, label="指定 station")
    t.frame()
    assert_eq(t.get(Button, label="全部 station").selected, Some(false), msg=at)
    assert_eq(t.get(Button, label="指定 station").selected, Some(true), msg=at)
    assert_eq(t.get(Switch, label="Maple").check, Some(On), msg=at)
    assert_eq(t.get(Switch, label="Birch").check, Some(On), msg=at)
    assert_false(t.get(Button, label="完成").disabled, msg="\{at}: edit mode keeps Done enabled")
    t.click(Button, label="完成")
    t.run_for(@motion.presence_out_ms)
    assert_eq(asked.length(), 1, msg=at)
    assert_eq(
      field(Some(asked[0]), "allow"),
      Some(Json::array([Json::string("st1"), Json::string("st2"), Json::string("st3")])),
      msg="\{at}: Picked with all current stations submits explicit allow, not null",
    )
    assert_eq(
      field(Some(asked[0]), "among"),
      Some(Json::array([Json::string("st1"), Json::string("st2"), Json::string("st3")])),
      msg=at,
    )
    // Re-open from All stations and untick Birch directly -> switches to Picked with [st1, st2]
    t.tap_text("可用的 station")
    presented_in(t)
    t.click(Switch, label="Birch")
    t.frame()
    assert_eq(t.get(Button, label="全部 station").selected, Some(false), msg=at)
    assert_eq(t.get(Button, label="指定 station").selected, Some(true), msg=at)
    assert_eq(t.get(Switch, label="Maple").check, Some(On), msg=at)
    assert_eq(t.get(Switch, label="Birch").check, Some(Off), msg=at)
    assert_eq(t.audit(), [], msg="\{at}: " + t.audit().join("; "))
    t.click(Button, label="完成")
    t.run_for(@motion.presence_out_ms)
    assert_eq(asked.length(), 2, msg=at)
    assert_eq(field(Some(asked[1]), "allow"), Some(Json::array([Json::string("st1"), Json::string("st2")])), msg=at)
    assert_eq(
      field(Some(asked[1]), "among"),
      Some(Json::array([Json::string("st1"), Json::string("st2"), Json::string("st3")])),
      msg=at,
    )
  }
}

///|
test "sharing other accounts explains how they are used on target stations" {
  for profile in ["cx", "k2"] {
    for case in page_cases {
      let (w, platform) = case
      let asked : Array[Json] = []
      let t = setting_tester(Profile("ws1/st1", profile), w, platform~, over=fn(s) {
        { ..s, call: fn(name, params, done) {
          if name == "profile.share" { asked.push(params) }
          (s.call)(name, params, done)
        } }
      })
      let at = "\{profile} \{w} platform \{platform}"
      scrolled_to(t, w, "分享给其他 station")
      assert_eq(t.get(Switch, label="分享给其他 station").check, Some(Off), msg=at)
      t.click(Switch, label="分享给其他 station")
      t.frame()
      assert_true(@sf.presenting(), msg=at)
      assert_eq(asked.length(), 0, msg=at)
      presented_in(t)
      let body = if profile == "cx" { "借用此账号的登录凭证" } else { "账号配置及其中的密钥会同步" }
      assert_true(t.find(body) is Some(_), msg=at)
      assert_true(t.find("在各自的机器上发送请求") is Some(_), msg=at)
      assert_true(t.find("安全访问 Claude") is None, msg=at)
      assert_eq(t.get(Button, label="全部 station").selected, Some(false), msg=at)
      assert_eq(t.get(Button, label="跟随工作区白名单").selected, Some(true), msg=at)
      assert_eq(t.get(Switch, label="Maple").check, Some(On), msg=at)
      assert_false(t.get(Button, label="分享账号").disabled, msg=at)
      assert_eq(t.audit(), [], msg="\{at}: " + t.audit().join("; "))
      t.click(Button, label="取消")
      t.run_for(@motion.presence_out_ms)
      assert_eq(asked.length(), 0, msg=at)
      assert_eq(t.get(Switch, label="分享给其他 station").check, Some(Off), msg=at)
      t.click(Switch, label="分享给其他 station")
      presented_in(t)
      assert_eq(t.get(Button, label="跟随工作区白名单").selected, Some(true), msg=at)
      assert_false(t.get(Button, label="分享账号").disabled, msg=at)
      assert_eq(t.audit(), [], msg="\{at}: " + t.audit().join("; "))
      t.click(Button, label="分享账号")
      t.frame()
      assert_eq(asked.length(), 1, msg=at)
      assert_eq(text(Some(asked[0]), "id"), profile, msg=at)
      assert_eq(field(Some(asked[0]), "on"), Some(Json::boolean(true)), msg=at)
      assert_eq(field(Some(asked[0]), "allowAuto"), Some(Json::boolean(true)), msg=at)
      assert_eq(field(Some(asked[0]), "among"), None, msg=at)
    }
  }
}

///|
test "stopping a share does not ask for confirmation" {
  let asked : Array[Json] = []
  let t = setting_tester(Profile("ws1/st1", "cc"), 1280.0, over=fn(s) {
    { ..s, call: fn(name, params, done) {
      if name == "profile.share" { asked.push(params) }
      (s.call)(name, params, done)
    } }
  })
  scrolled_to(t, 1280.0, "分享给其他 station")
  t.click(Switch, label="分享给其他 station")
  t.frame()
  assert_false(@sf.presenting())
  assert_eq(asked.length(), 1)
  assert_eq(field(Some(asked[0]), "on"), Some(Json::boolean(false)))
}

///|
test "a subscription's tier is shown on its page at every width" {
  for case in page_cases {
    let (w, platform) = case
    let t = setting_tester(Profile("ws1/st1", "cc"), w, platform~)
    assert_true(t.find("订阅账号 · Ultra") is Some(_), msg="tier at width \{w} platform \{platform}")
  }
}

///|
test "a key's profile's page, wide: its key masked, a new one asked for from its row" {
  let t = setting_tester(Profile("ws1/st1", "k2"), 1280.0)
  assert_true(t.find("备用 key") is Some(_))
  scrolled_to(t, 1280.0, "sk-…a41f")
  assert_true(t.find("sk-…a41f") is Some(_), msg="its key masked")
  // (the row's own: its trouble's 更换 key may be drawn above, out of sight)
  tap_words(t, "更换")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("新的 API key") is Some(_), msg="a new key asked for")
}

///|
test "a profile's page, wide: a profile one of the station's lists no more says so" {
  let t = setting_tester(Profile("ws1/st1", "gone"), 1280.0)
  assert_true(t.find("找不到 ID 为 gone 的 Profile") is Some(_))
}

// A profile's quota reset and its models over ChatGPT 团队: a reset used once asked, its
// models all listed, one named by hand and taken off again.

///|
test "a revoked Codex sign-in offers sign-in from the account check" {
  for (w, platform) in page_cases {
    let t = setting_tester(Profile("ws1/st1", "cx"), w, platform~, mode="settings-profile-quota-login")
    assert_true(t.find("需要登录") is Some(_))
    assert_true(t.find("ChatGPT 登录已失效，请重新登录") is Some(_))
    assert_true(t.find("订阅有效") is None, msg="the earlier account check must not contradict the expired login")
    assert_true(t.find("Willow 可用") is None, msg="this station must not be called usable after its login was refused")
    t.click(Button, label="登录")
    t.frame()
    assert_true(t.find("正在登录 ChatGPT") is Some(_), msg="the sign-in was started at width \{w}")
  }
}

///|
test "a profile's quota, a narrow page with a mouse: its resets left at the row's end; pressed, asks first, then uses one" {
  let t = setting_tester(Profile("ws1/st1", "cx"), 390.0)
  scrolled_to(t, 390.0, "剩 2 次")
  t.click(Link, label="额度重置")
  t.frame()
  assert_true(@sf.presenting(), msg="asked first")
  assert_true(t.find("重置额度？") is Some(_))
  assert_true(t.find("将使用「ChatGPT 团队」的 1 次额度重置，剩余 2 次") is Some(_))
  // (with a mouse: the web's confirm, come in)
  t.run_for(@motion.presence_in_ms)
  t.tap_text("使用一次重置")
  t.frame()
  t.frame()
  assert_true(t.find("剩 1 次") is Some(_))
}

///|
test "reset credits show their separate expiry times at every page width" {
  for (w, platform) in page_cases {
    let t = setting_tester(Profile("ws1/st1", "cx"), w, platform~, mode="settings-profile-quota-expiry")
    let note = "6 小时 35 分钟后、3 天 19 小时后到期"
    scrolled_to(t, w, note)
    assert_true(t.find(note) is Some(_), msg="reset expiries at width \{w}")
    assert_true(t.find("剩 2 次") is Some(_), msg="how many left, on their own, at width \{w}")
  }
}

///|
test "a subscription's resets of two kinds, a row each: what each gives back said, one usable only at a limit not offered, the other used by its kind" {
  for (w, platform) in page_cases {
    let t = setting_tester(Profile("ws1/st1", "cc"), w, platform~, mode="settings-profile-quota-kinds")
    scrolled_to(t, w, "Fable 重置")
    assert_true(t.find("5 小时重置") is Some(_), msg="the 5-hour kind at width \{w}")
    assert_true(t.find("立即恢复 5 小时额度 · 到达它能恢复的上限后才能用") is Some(_), msg="what it gives back, and why not now, at width \{w}")
    assert_true(t.find("把本周 Fable 用掉的额度还回每周额度 · 118 天后到期") is Some(_), msg="what the Fable one gives back at width \{w}")
    assert_true(t.find("剩 1 次") is Some(_), msg="how many left, on their own, at width \{w}")
  }
  let t = setting_tester(Profile("ws1/st1", "cc"), 390.0, mode="settings-profile-quota-kinds")
  scrolled_to(t, 390.0, "Fable 重置")
  assert_true(t.query(Link, label="5 小时重置") is None, msg="usable only at a limit: not offered")
  t.click(Link, label="Fable 重置")
  t.frame()
  assert_true(@sf.presenting(), msg="asked first")
  assert_true(t.find("将使用「Claude 主账号」的 1 次 Fable 重置：把本周 Fable 用掉的额度还回每周额度") is Some(_))
  t.run_for(@motion.presence_in_ms)
  t.click(Button, label="使用一次重置")
  // (its row closing its room on its way)
  t.run_for(@ui.move_most_ms)
  assert_true(t.query(Link, label="Fable 重置") is None, msg="the Fable reset used, by its kind")
  assert_true(t.find("5 小时重置") is Some(_), msg="the other kind left")
}

///|
test "a profile's models, a narrow page with a mouse: how many in a row; all of them in a panel, each a box to enable; one named by hand added there, then taken off by its ×" {
  let t = setting_tester(Profile("ws1/st1", "cx"), 390.0)
  scrolled_to(t, 390.0, "可用模型")
  assert_true(t.find("12 个模型") is Some(_), msg="how many")
  assert_true(t.find("勾选此账号允许使用的模型，或按名称添加自定义模型") is Some(_), msg="what clicking it does")
  assert_true(t.find("GPT-6-MINI") is None, msg="not laid out on the page")
  t.tap_text("可用模型")
  t.run_for(@motion.presence_in_ms)
  assert_true(@sf.presenting(), msg="a panel")
  assert_true(t.find("GPT-6-MINI") is Some(_), msg="every one it runs")
  assert_true(t.query(Checkbox, label="启用 GPT-6-MINI") is Some(_), msg="its box")
  assert_true(t.query(Button, label="移除 GPT-6-MINI") is None, msg="one its provider lists: not taken off")
  // a name typed, then 添加
  t.tap_text("按名称添加模型")
  t.type_text("my-model")
  t.frame()
  // (添加 alone: the field's placeholder has the word too)
  tap_words(t, "添加")
  t.frame()
  t.frame()
  assert_true(t.query(Button, label="移除 MY-MODEL") is Some(_), msg="the model named, among the rest")
  // its × takes it off again (the sheet grown to hold it, on its way from as tall as it was: at rest)
  t.run_for(@ui.move_most_ms)
  t.click(Button, label="移除 MY-MODEL")
  // (its row closing its room on its way)
  t.run_for(@ui.move_most_ms)
  assert_true(t.query(Button, label="移除 MY-MODEL") is None, msg="taken off")
}

///|
test "a profile model's id appears beside the option the pointer is over" {
  let t = setting_tester(Profile("ws1/st1", "cc"), 1280.0)
  scrolled_to(t, 1280.0, "可用模型")
  t.tap_text("可用模型")
  t.run_for(@motion.presence_in_ms)
  for (name, id) in [("Opus 5.5", "claude-opus-5-5"), ("Sonnet 5", "claude-sonnet-5")] {
    // (its name on its box's row in the panel, not where the page under it says it)
    let (bx, by, _, bh) = t.get(Checkbox, label="启用 \{name}").rect
    let (_, x, y, w, h, _) = t.words().filter(fn(e) { e.0 == name && e.1 > bx && (e.2 + e.4 / 2.0 - (by + bh / 2.0)).abs() < 2.0 })[0]
    t.move_to(x + w / 2.0, y + h / 2.0)
    t.run_for(@sf.tip_delay_ms + @motion.presence_in_ms)
    let tip = t.get(Tooltip, label=id).rect
    let gap = tip.0 - (x + w)
    assert_true(gap >= 0.0 && gap <= 24.0, msg="\{name}: tip is directly to its right, gap \{gap}")
    let middle = tip.1 + tip.3 / 2.0 - (y + h / 2.0)
    assert_true(middle >= -1.0 && middle <= 1.0, msg="\{name}: tip is on the same row, offset \{middle}")
  }
}

///|
/// The fixture's Claude subscription as android 0.1.6389 showed one (2026-10-31): named by its long address, four
/// models on, its last 7 days' figures large.
fn long_profile(s : Source) -> Source {
  fn shaped(v : Json) -> Json {
    match v {
      Object(o) if o.get("id") == Some(Json::string("cc")) && o.contains("available") => {
        let p = o.copy()
        let ms : Array[Json] = ["claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5", "claude-haiku-5"]
        p["name"] = "claude5@jimmfly.example.com"
        p["models"] = Json::array(ms)
        p["modelsText"] = "4 个模型"
        p["available"] = Json::array(ms)
        p["names"] = { "claude-fable-5-1": "Fable 5.1", "claude-opus-5-5": "Opus 5.5", "claude-sonnet-5": "Sonnet 5", "claude-haiku-5": "Haiku 5" }
        p["series"] = [{ "name": "Claude", "models": Json::array(ms) }]
        Json::object(p)
      }
      Object(o) => {
        let p = o.copy()
        for k, x in o {
          p[k] = shaped(x)
        }
        if o.contains("lists") && o.contains("tiles") {
          // (in place of the fixture's own accounts)
          let lists = match o.get("lists") { Some(Array(a)) => a.filter(fn(l) {
                match l {
                  Object(m) => !(m.get("key") is Some(String("profiles")))
                  _ => true
                }
              }); _ => [] }
          lists.push({ "key": "profiles", "items": [{ "key": "ws1/st1/cc", "costText": "$1,735", "shareText": "64%", "callsText": "2.2 万", "tokensText": "49.7 亿", "topModel": "最多 Opus 5.5" }] })
          p["lists"] = Json::array(lists)
        }
        Json::object(p)
      }
      Array(a) => Json::array(a.map(shaped))
      _ => v
    }
  }
  {
    ..s,
    topic_read: fn(name, params) {
      let v = s.topic(name, params).get().snapshot()
      match v.value {
        Some(x) => { ..v, value: Some(shaped(x)) }
        None => v
      }
    },
  }
}

///|
test "a profile's page on a phone: its long name and how many models it runs, nothing squeezed" {
  for w in [326.0, 390.0] {
    let t = setting_tester(Profile("ws1/st1", "cc"), w, platform=2, over=long_profile, h=2400.0)
    // (its switches' words, beside their switches, are another's)
    let faults = t.squeeze_faults().filter(fn(f) { !f.contains("for what shares their row") })
    assert_eq(faults, [], msg=w.to_string() + faults.join("; "))
    assert_true(t.find("近 7 天") is None, msg="\{w}: usage removed from profile page")
    assert_true(t.find("4 个模型") is Some(_), msg="\{w}: 4 个模型")
  }
}

///|
test "a Devin profile's models panel asks Fusion pairs on demand, switches lead model chips, deduplicates ticked ones, and syncs pick.like" {
  let calls : Array[(String, Json)] = []
  let existing_uid = "fusion-gpt-6-sol-sidekick-claude-sonnet-5-5-medium"
  let fusion_catalog : Json = {
    "sides": [
      { "id": "swe-2-medium", "name": "SWE-2 · 中", "maker": { "id": "devin", "name": "Cognition" } },
      { "id": "claude-sonnet-5-5-medium", "name": "Sonnet 5.5 · 中", "maker": { "id": "anthropic", "name": "Anthropic" } },
    ],
    "leads": [
      {
        "id": "claude-opus-5-5",
        "name": "Opus 5.5",
        "maker": { "id": "anthropic", "name": "Anthropic" },
        "sides": [0],
      },
      {
        "id": "gpt-6-sol",
        "name": "GPT-6 Sol",
        "maker": { "id": "openai", "name": "OpenAI" },
        "sides": [0, 1],
      },
    ],
  }
  let fusion_profile = fn(s : Source) -> Source {
    fn shaped(v : Json) -> Json {
      match v {
        Object(o) if o.get("id") == Some(Json::string("cc")) && o.contains("available") => {
          let p = o.copy()
          p["runtime"] = "devin"
          p["models"] = ["gemini-4-carbon", existing_uid]
          p["named"] = [existing_uid]
          p["added"] = [existing_uid]
          p["modelsText"] = "2 个模型"
          p["available"] = ["gemini-4-carbon", existing_uid]
          p["names"] = {
            "gemini-4-carbon": "Gemini 4 Carbon",
            "fusion-gpt-6-sol-sidekick-claude-sonnet-5-5-medium": "GPT-6 Sol + Sonnet 5.5 (中)",
          }
          p["series"] = [
            { "name": "Gemini", "models": ["gemini-4-carbon"] },
            { "name": "Sol", "models": [existing_uid] },
          ]
          Json::object(p)
        }
        Object(o) => {
          let p = o.copy()
          for k, x in o {
            p[k] = shaped(x)
          }
          Json::object(p)
        }
        Array(a) => Json::array(a.map(shaped))
        _ => v
      }
    }
    fn shaped_pick(v : Json) -> Json {
      match v {
        Object(o) => {
          let p = o.copy()
          let opts = match o.get("options") {
            Some(Array(a)) => a.copy()
            _ => []
          }
          opts.push({ "model": existing_uid, "ids": [existing_uid], "liked": true })
          p["options"] = Json::array(opts)
          Json::object(p)
        }
        _ => v
      }
    }
    {
      ..s,
      topic_read: fn(name, params) {
        let v = s.topic(name, params).get().snapshot()
        match v.value {
          Some(x) => { ..v, value: Some(if name == "pick" { shaped_pick(x) } else { shaped(x) }) }
          None => v
        }
      },
      call: fn(name, params, done) {
        calls.push((name, params))
        if name == "profile.fusion" {
          done(Ok({ "fusion": fusion_catalog }))
        } else {
          done(Ok(obj([])))
        }
      },
    }
  }
  let t = setting_tester(Profile("ws1/st1", "cc"), 1280.0, over=fusion_profile)
  assert_eq(calls.length(), 0)
  scrolled_to(t, 1280.0, "可用模型")
  t.tap_text("可用模型")
  t.run_for(@motion.presence_in_ms)
  assert_eq(calls.map(fn(x) { x.0 }), ["profile.fusion"])
  assert_true(t.find("Fusion 组合") is Some(_))
  // Already-ticked Fusion pair from another lead (`gpt-6-sol`) is shown in `Fusion 组合`, not duplicated in top series.
  assert_true(t.find("GPT-6 Sol + Sonnet 5.5 (中)") is None)
  assert_true(t.find("GPT-6 Sol + Sonnet 5.5 · 中") is Some(_))
  assert_true(t.query(Checkbox, label="SWE-2 · 中") is Some(_))
  // Unchecking the already-ticked & liked pair removes it from `models` and clears `pick.like`.
  t.click(Checkbox, label="GPT-6 Sol + Sonnet 5.5 · 中")
  t.frame()
  assert_eq(calls.map(fn(x) { x.0 }), ["profile.fusion", "profile.put", "pick.like"])
  assert_true(!calls[1].1.stringify().contains(existing_uid), msg="profile.put drops \{existing_uid}: \{calls[1].1.stringify()}")
  assert_true(calls[2].1.stringify().contains("\"liked\":false"), msg="pick.like clears \{existing_uid}: \{calls[2].1.stringify()}")
  // Switching lead model chip to `GPT-6 Sol` and checking a sidekick saves it and stars it.
  // First verify Lead group is a single RadioGroup supporting arrow keys and sticky selection.
  assert_true(t.query(RadioGroup, label=@sf.t("web-pages.profiles.fusionLead")) is Some(_))
  assert_eq(t.get(Radio, label="Opus 5.5").check, Some(@view.Check::On))
  // Re-pressing already-selected lead keeps it selected.
  t.click(Radio, label="Opus 5.5")
  t.frame()
  assert_eq(t.get(Radio, label="Opus 5.5").check, Some(@view.Check::On))
  // Focusing Lead radio and pressing Right arrow moves to `GPT-6 Sol`, Left arrow moves back.
  t.act(Radio, Focus, label="Opus 5.5")
  t.frame()
  t.key(@ui.key_code_right)
  t.frame()
  assert_eq(t.get(Radio, label="GPT-6 Sol").check, Some(@view.Check::On))
  assert_eq(t.focused().map(fn(s) { s.label }), Some("GPT-6 Sol"))
  t.key(@ui.key_code_left)
  t.frame()
  assert_eq(t.get(Radio, label="Opus 5.5").check, Some(@view.Check::On))
  // Click `GPT-6 Sol` and check/uncheck a sidekick Checkbox chip.
  t.click(Radio, label="GPT-6 Sol")
  t.frame()
  assert_true(t.query(Checkbox, label="SWE-2 · 中") is Some(_))
  t.click(Checkbox, label="SWE-2 · 中")
  t.frame()
  assert_eq(calls.map(fn(x) { x.0 }), ["profile.fusion", "profile.put", "pick.like", "profile.put", "pick.like"])
  let uid = "fusion-gpt-6-sol-sidekick-swe-2-medium"
  assert_true(calls[3].1.stringify().contains(uid), msg="profile.put saves \{uid}: \{calls[3].1.stringify()}")
  assert_true(calls[4].1.stringify().contains("\"liked\":true"), msg="pick.like likes \{uid}: \{calls[4].1.stringify()}")
}

///|
test "profile page shows non-quota explanations and intermediate checking states" {
  // 1. Subscription with unsupported quota (e.g. Devin / Kimi Code) and no usedBy still shows the quota card and detail.
  let t_unsupported = setting_tester(Profile("ws1/st1", "cc"), 1280.0, over=fn(s) {
    fn shaped(v : Json) -> Json {
      match v {
        Object(o) if o.get("id") == Some(Json::string("cc")) => {
          let p = o.copy()
          p["quota"] = {
            "state": "unsupported",
            "detail": "Devin 不向 station 提供套餐用量，请在 app.devin.ai 的 Usage 页查看",
            "windows": [],
          }
          Json::object(p)
        }
        Object(o) if o.get("connects") is Some(_) => {
          let p = o.copy()
          for k, x in o {
            p[k] = shaped(x)
          }
          p["connects"] = Json::array([])
          p["presets"] = Json::array([])
          Json::object(p)
        }
        Object(o) => {
          let p = o.copy()
          for k, x in o {
            p[k] = shaped(x)
          }
          Json::object(p)
        }
        Array(a) => Json::array(a.map(shaped))
        _ => v
      }
    }
    {
      ..s,
      topic_read: fn(name, params) {
        let r = s.topic(name, params).get().snapshot()
        { ..r, value: r.value.map(shaped) }
      },
    }
  })
  assert_true(t_unsupported.find("额度") is Some(_))
  assert_true(t_unsupported.find("Devin 不向 station 提供套餐用量，请在 app.devin.ai 的 Usage 页查看") is Some(_))

  // 2. Subscription with unchecked quota (quota: null) shows 尚未查询额度, modelsReading shows 正在读取, and clicking 重新检查 dispatches both profile.check and profile.quota.
  let calls : Array[String] = []
  let t_unchecked = setting_tester(Profile("ws1/st1", "cc"), 1280.0, h=2400.0, over=fn(s) {
    fn shaped(v : Json) -> Json {
      match v {
        Object(o) if o.get("id") == Some(Json::string("cc")) => {
          let p = o.copy()
          p["quota"] = Json::null()
          p["available"] = Json::array([])
          p["modelsReading"] = Json::boolean(true)
          Json::object(p)
        }
        Object(o) => {
          let p = o.copy()
          for k, x in o {
            p[k] = shaped(x)
          }
          Json::object(p)
        }
        Array(a) => Json::array(a.map(shaped))
        _ => v
      }
    }
    {
      ..s,
      topic_read: fn(name, params) {
        let r = s.topic(name, params).get().snapshot()
        { ..r, value: r.value.map(shaped) }
      },
      call: fn(name, params, done) {
        if name == "profile.check" || name == "profile.quota" {
          calls.push(name)
        }
        (s.call)(name, params, done)
      },
    }
  })
  assert_true(t_unchecked.find("订阅账号 · Ultra") is Some(_))
  assert_true(t_unchecked.find("尚未查询额度") is Some(_))
  assert_true(t_unchecked.find("正在读取") is Some(_))
  t_unchecked.click(Button, label="重新检查")
  t_unchecked.frame()
  assert_eq(calls, ["profile.check", "profile.quota"])

  // 3. Plain API key with check.state == "ok" and quota.detail shows its capabilities in the facts line and quota.detail in the header state line without a quota card.
  let t_key = setting_tester(Profile("ws1/st1", "k2"), 1280.0, over=fn(s) {
    fn shaped(v : Json) -> Json {
      match v {
        Object(o) if o.get("id") == Some(Json::string("k2")) => {
          let p = o.copy()
          p["checkTone"] = Json::string("green")
          p["checkText"] = Json::string("可用")
          p["checkLine"] = Json::string("8 个模型")
          p["check"] = { "state": "ok", "time": { "checkedAt": { "ago": "5 分钟前" } } }
          p["quota"] = { "state": "unsupported", "detail": "按量计费，无额度上限", "windows": [] }
          Json::object(p)
        }
        Object(o) => {
          let p = o.copy()
          for k, x in o {
            p[k] = shaped(x)
          }
          Json::object(p)
        }
        Array(a) => Json::array(a.map(shaped))
        _ => v
      }
    }
    {
      ..s,
      topic_read: fn(name, params) {
        let r = s.topic(name, params).get().snapshot()
        { ..r, value: r.value.map(shaped) }
      },
    }
  })
  assert_true(t_key.find("API key · Anthropic") is Some(_))
  assert_true(t_key.find("可用于：") is Some(_))
  assert_true(t_key.find("Claude Code") is Some(_))
  assert_true(t_key.find("按量计费，无额度上限 · 5 分钟前检查") is Some(_))
  assert_true(t_key.boxes_held().filter(fn(b) { b.text == "额度" }).is_empty())
}

///|
test "a wide profile head aligns its 32 mark with the name's first line and starts the lines below at the mark's left edge" {
  let t = setting_tester(Profile("ws1/st1", "cc"), 1280.0)
  assert_eq(t.first_line_faults(), [])
  assert_eq(t.line_start_faults(), [])
  let name_word = t.words().filter(fn(w) { w.0 == "Claude 主账号" })[0]
  let facts_word = t.words().filter(fn(w) { w.0 == "订阅账号 · Ultra" })[0]
  let uses_word = t.words().filter(fn(w) { w.0 == "可用于：" })[0]
  let state_word = t.words().filter(fn(w) { w.0.contains("订阅有效") })[0]
  let mark_boxes = t.boxes_held().filter(fn(b) {
    (b.w - 32.0).abs() <= 0.5 &&
    (b.h - 32.0).abs() <= 0.5 &&
    b.x < name_word.1 &&
    (b.y - name_word.2).abs() < 20.0
  })
  assert_true(mark_boxes.length() > 0)
  let mark = mark_boxes[0]
  let mark_mid = mark.y + mark.h / 2.0
  let name_mid = name_word.2 + name_word.4 / 2.0
  assert_true(
    (mark_mid - name_mid).abs() <= 2.0,
    msg="mark_mid=\{mark_mid} name_mid=\{name_mid}",
  )
  assert_true(
    (facts_word.1 - mark.x).abs() <= 1.0,
    msg="facts_x=\{facts_word.1} mark_x=\{mark.x}",
  )
  assert_true(
    (uses_word.1 - mark.x).abs() <= 1.0,
    msg="uses_x=\{uses_word.1} mark_x=\{mark.x}",
  )
  assert_true(
    state_word.1 < name_word.1,
    msg="state_x=\{state_word.1} name_x=\{name_word.1}",
  )
}

///|
test "service profile hides model, fast, and env rows while keeping station controls and clean layout" {
  let svc : Json = {
    "id": "svc-gpu",
    "name": "GPU 节点账号",
    "email": "gpu@example.com",
    "runtime": null,
    "service": "fake-gpu",
    "runtimes": [],
    "access": { "kind": "service", "key": "", "service": "fake-gpu", "login": false },
    "usedBy": [],
    "loginCommand": "",
    "machine": false,
    "enabled": true,
    "fast": null,
    "check": { "state": "ok", "time": { "checkedAt": { "ago": "5 分钟前" } } },
    "login": null,
    "quota": null,
    "checkText": "可用",
    "checkTone": "green",
    "trouble": null,
    "makers": {},
    "names": {},
    "series": [],
    "modelsText": "尚未列出模型",
    "available": [],
    "added": [],
    "modelsReading": false,
    "uses": [],
    "canAddModel": false,
    "decisionOnly": false,
    "decisionModels": [],
    "share": null,
    "shareable": false,
    "workspaces": [],
    "kindText": "服务账号",
    "planText": "",
    "signInProvider": "",
    "signInKind": "",
    "checkLine": "连接正常",
  }
  let t = setting_tester(Profile("ws1/st1", "svc-gpu"), 1280.0, over=fn(s) {
    fn inject(v : Json) -> Json {
      match v {
        Object(o) => {
          let copy = o.copy()
          for k, val in o {
            copy[k] = if k == "profiles" && val is Array(arr) {
              Json::array(arr + [svc])
            } else {
              inject(val)
            }
          }
          Json::object(copy)
        }
        Array(a) => Json::array(a.map(inject))
        _ => v
      }
    }
    {
      ..s,
      topic_read: fn(name, params) {
        let r = s.topic(name, params).get().snapshot()
        { ..r, value: r.value.map(inject) }
      },
    }
  })
  assert_true(t.find("GPU 节点账号") is Some(_))
  assert_true(t.find("服务账号") is Some(_))
  assert_true(t.find("可用模型") is None, msg="service profile must not show availableModels")
  assert_true(t.find("默认 Fast") is None, msg="service profile must not show fast toggle")
  assert_true(t.find("编辑环境变量") is None, msg="service profile must not show env editor")
  scrolled_to(t, 1280.0, "分享给其他 station")
  assert_true(t.find("分享给其他 station") is Some(_), msg="service profile keeps sharing row")
  assert_eq(t.audit(), [])
}

///|
test "colab service profile shows CU credits, active VM note, and relogin on expired token" {
  let colab : Json = {
    "id": "colab-1",
    "name": "gpu@example.com",
    "email": "gpu@example.com",
    "runtime": null,
    "service": "colab",
    "runtimes": [],
    "access": { "kind": "service", "key": "", "service": "colab", "login": false },
    "usedBy": [],
    "loginCommand": "",
    "machine": false,
    "enabled": true,
    "fast": null,
    "check": { "state": "ok", "time": { "checkedAt": { "ago": "2 分钟前" } } },
    "login": null,
    "quota": {
      "state": "ok",
      "windows": [],
      "creditsText": "2,500 CU",
      "detail": "1 台运行中 · 10.05 CU/h",
      "time": { "checkedAt": { "ago": "2 分钟前" } },
    },
    "checkText": "可用",
    "checkTone": "green",
    "trouble": null,
    "makers": {},
    "names": {},
    "series": [],
    "modelsText": "尚未列出模型",
    "available": [],
    "added": [],
    "modelsReading": false,
    "uses": [],
    "providerName": "Google Colab",
    "providerMark": "colab",
    "canAddModel": false,
    "decisionOnly": false,
    "decisionModels": [],
    "share": null,
    "shareable": false,
    "workspaces": [],
    "kindText": "Google Colab",
    "planText": "",
    "signInProvider": "Google Colab",
    "signInKind": "colab",
    "checkLine": "已登录",
  }
  let t = setting_tester(Profile("ws1/st1", "colab-1"), 1280.0, over=fn(s) {
    fn inject(v : Json) -> Json {
      match v {
        Object(o) => {
          let copy = o.copy()
          for k, val in o {
            copy[k] = if k == "profiles" && val is Array(arr) {
              Json::array(arr + [colab])
            } else {
              inject(val)
            }
          }
          Json::object(copy)
        }
        Array(a) => Json::array(a.map(inject))
        _ => v
      }
    }
    {
      ..s,
      topic_read: fn(name, params) {
        let r = s.topic(name, params).get().snapshot()
        { ..r, value: r.value.map(inject) }
      },
    }
  })
  assert_true(t.find("gpu@example.com") is Some(_))
  assert_true(t.find("Google Colab") is Some(_))
  assert_true(t.find("2,500 CU") is Some(_), msg="colab profile must show CU balance")
  assert_true(t.find("1 台运行中 · 10.05 CU/h") is Some(_), msg="colab profile must show active VM note")
  assert_true(t.find("无可用额度信息") is None, msg="colab credits row must not fall back to no-quota row")
  assert_true(t.find("可用模型") is None)
  assert_true(t.find("默认 Fast") is None)
  assert_true(t.find("编辑环境变量") is None)
  assert_eq(t.audit(), [])

  // Token expired: check.state == "login" shows sign-in block with primary login button
  let expired : Json = {
    "id": "colab-exp",
    "name": "expired@example.com",
    "email": "expired@example.com",
    "runtime": null,
    "service": "colab",
    "runtimes": [],
    "access": { "kind": "service", "key": "", "service": "colab", "login": false },
    "usedBy": [],
    "loginCommand": "",
    "machine": false,
    "enabled": true,
    "fast": null,
    "check": { "state": "login", "time": { "checkedAt": { "ago": "刚刚" } } },
    "login": null,
    "quota": null,
    "checkText": "需要登录",
    "checkTone": "red",
    "trouble": {
      "title": "需要登录",
      "detail": "未登录",
      "next": "重新登录以继续使用",
      "action": "login",
      "label": "重新登录",
    },
    "makers": {},
    "names": {},
    "series": [],
    "modelsText": "尚未列出模型",
    "available": [],
    "added": [],
    "modelsReading": false,
    "uses": [],
    "providerName": "Google Colab",
    "providerMark": "colab",
    "canAddModel": false,
    "decisionOnly": false,
    "decisionModels": [],
    "share": null,
    "shareable": false,
    "workspaces": [],
    "kindText": "Google Colab",
    "planText": "",
    "signInProvider": "Google Colab",
    "signInKind": "colab",
    "checkLine": "未登录",
  }
  let t2 = setting_tester(Profile("ws1/st1", "colab-exp"), 1280.0, over=fn(s) {
    fn inject(v : Json) -> Json {
      match v {
        Object(o) => {
          let copy = o.copy()
          for k, val in o {
            copy[k] = if k == "profiles" && val is Array(arr) {
              Json::array(arr + [expired])
            } else {
              inject(val)
            }
          }
          Json::object(copy)
        }
        Array(a) => Json::array(a.map(inject))
        _ => v
      }
    }
    {
      ..s,
      topic_read: fn(name, params) {
        let r = s.topic(name, params).get().snapshot()
        { ..r, value: r.value.map(inject) }
      },
    }
  })
  assert_true(t2.find("登录") is Some(_), msg="expired colab profile must show sign-in card")
  assert_eq(t2.audit(), [])
}

///|
test "profiles list shows Google Colab as its own group apart from Google and add profile flow picks colab method under Google" {
  let agy_item : Json = {
    "key": "agy-lin@example.com",
    "group": "agy",
    "groupTitle": "Google",
    "title": "lin@example.com",
    "usable": true,
    "station": "ws1/st1",
    "stationName": "Willow",
    "state": { "text": "", "tone": "neutral" },
    "profile": {
      "id": "agy-1",
      "name": "lin@example.com",
      "runtime": "agy",
      "access": { "kind": "subscription" },
      "providerMark": "gemini",
      "kindText": "Google 订阅",
      "planText": "Ultra 5x",
      "quota": { "state": "ok", "windows": [] },
    },
  }
  let colab_item : Json = {
    "key": "colab-lin@example.com",
    "group": "colab",
    "groupTitle": "Google Colab",
    "title": "lin@example.com",
    "usable": true,
    "station": "ws1/st1",
    "stationName": "Willow",
    "state": { "text": "", "tone": "neutral" },
    "profile": {
      "id": "colab-1",
      "name": "lin@example.com",
      "runtime": null,
      "service": "colab",
      "access": { "kind": "service", "service": "colab" },
      "providerMark": "colab",
      "kindText": "Google Colab",
      "planText": "",
      "quota": {
        "state": "ok",
        "windows": [],
        "creditsText": "2,500 CU",
        "detail": "1 台运行中 · 10.05 CU/h",
      },
    },
  }
  let t_list = setting_tester(Profiles(""), 1280.0, over=fn(s) {
    fn inject_list(v : Json) -> Json {
      match v {
        Object(o) => {
          let copy = o.copy()
          for k, val in o {
            copy[k] = if k == "items" && val is Array(arr) {
              Json::array(arr + [agy_item, colab_item])
            } else {
              inject_list(val)
            }
          }
          Json::object(copy)
        }
        Array(a) => Json::array(a.map(inject_list))
        _ => v
      }
    }
    {
      ..s,
      topic_read: fn(name, params) {
        let r = s.topic(name, params).get().snapshot()
        if name == "profiles" {
          { ..r, value: r.value.map(inject_list) }
        } else {
          r
        }
      },
    }
  })
  assert_true(t_list.find("Google") is Some(_), msg="profiles list shows Google group")
  assert_true(t_list.find("Ultra 5x") is Some(_), msg="profiles list shows Antigravity CLI row")
  scrolled_to(t_list, 1280.0, "Google Colab")
  assert_true(t_list.find("Google Colab") is Some(_), msg="profiles list shows Google Colab tag on Colab row")
  // (its own section's heading and its row's tag: grouped under Google, only the tag would say it)
  assert_true(
    t_list.words().filter(fn(w) { w.0 == "Google Colab" }).length() >= 2,
    msg="profiles list heads Google Colab's own section",
  )
  assert_true(t_list.find("2,500 CU") is Some(_), msg="profiles list shows CU balance")
  assert_true(t_list.find("1 台运行中 · 10.05 CU/h") is Some(_), msg="profiles list shows active VM detail")
  assert_eq(t_list.audit(), [])

  // Add profile flow: Google method step shows Google Colab option and sends profile.flow.edit(method: "colab")
  let edit_calls : Array[Json] = []
  let method_view : Json = {
    "step": "method",
    "title": "连接 Google",
    "tile": {
      "id": "google",
      "name": "Google",
      "kind": "api-provider",
      "runtime": "agy",
      "service": "colab",
      "mark": "gemini",
      "hasPlan": true,
      "hasKey": true,
    },
    "groups": [],
    "choices": [
      { "id": "plan", "title": "订阅 · Google AI", "hint": "Antigravity CLI" },
      { "id": "enterprise", "title": "企业版 · Gemini Enterprise", "hint": "Gemini Enterprise" },
      { "id": "colab", "title": "Google Colab", "hint": "Google Colab / AI Ultra 账号，用于 GPU 算力任务" },
      { "id": "key", "title": "API key", "hint": "使用 Google Gemini 的 API key，按量计费" },
    ],
    "signIn": null,
    "showKey": false,
    "showEndpoint": false,
    "protocols": [],
    "regions": [],
    "canSubmit": false,
    "pending": false,
    "error": null,
  }
  let t_method = setting_tester(NewProfile("ws1/st1"), 1280.0, over=fn(s) {
    {
      ..s,
      topic_read: fn(name, params) {
        if name == "profileFlow" {
          { value: Some(method_view), version: 1, error: None }
        } else {
          s.topic(name, params).get().snapshot()
        }
      },
      call: fn(name, params, done) {
        if name == "profile.flow.edit" {
          edit_calls.push(params)
          done(Ok(obj([])))
        } else {
          (s.call)(name, params, done)
        }
      },
    }
  })
  assert_true(t_method.find("Google Colab") is Some(_), msg="Google method step shows Google Colab choice")
  assert_eq(t_method.audit(), [])
  t_method.tap_text("Google Colab")
  t_method.frame()
  assert_eq(edit_calls.length(), 1, msg="tapping Google Colab calls profile.flow.edit")
  assert_eq(text(field(Some(edit_calls[0]), "input"), "method"), "colab")

  // Connect step for Google Colab (method=colab) starts login.new with service=colab (no runtime)
  let login_calls : Array[Json] = []
  let connect_view : Json = {
    "step": "connect",
    "method": "colab",
    "title": "连接 Google Colab",
    "groups": [],
    "choices": [],
    "signIn": { "service": "colab", "provider": "Google Colab", "kind": "colab" },
    "usesLine": "添加后可用于 Google Colab GPU 算力任务",
    "showKey": false,
    "showEndpoint": false,
    "protocols": [],
    "regions": [],
    "canSubmit": false,
    "pending": false,
    "error": null,
  }
  let t_conn = setting_tester(NewProfile("ws1/st1"), 1280.0, over=fn(s) {
    {
      ..s,
      topic_read: fn(name, params) {
        if name == "profileFlow" {
          { value: Some(connect_view), version: 1, error: None }
        } else {
          s.topic(name, params).get().snapshot()
        }
      },
      call: fn(name, params, done) {
        if name == "login.new" {
          login_calls.push(params)
          done(Ok({ "id": "job-colab-1" }))
        } else {
          (s.call)(name, params, done)
        }
      },
    }
  })
  assert_true(t_conn.find("Google Colab GPU 算力任务") is Some(_), msg="connect step shows usesLine")
  assert_eq(login_calls.length(), 1, msg="connect step starts login.new")
  assert_eq(text(Some(login_calls[0]), "service"), "colab", msg="login.new passes service=colab")
  assert_eq(field(Some(login_calls[0]), "runtime"), None, msg="login.new omits runtime for service")
  assert_eq(t_conn.audit(), [])
}

///|
test "a key's profile with no allowance shown, wide: the connect using it sits in the middle of its card" {
  // (k2 shows no allowance; one connect uses it here)
  let t = setting_tester(Profile("ws1/st1", "k2"), 1280.0, over=fn(s) {
    fn inject(v : Json) -> Json {
      match v {
        Object(o) => {
          let copy = o.copy()
          for k, val in o {
            copy[k] = inject(val)
          }
          if o.get("id") == Some(Json::string("k2")) && o.contains("usedBy") {
            copy["usedBy"] = ["k1"]
          }
          Json::object(copy)
        }
        Array(a) => Json::array(a.map(inject))
        _ => v
      }
    }
    {
      ..s,
      topic_read: fn(name, params) {
        let r = s.topic(name, params).get().snapshot()
        { ..r, value: r.value.map(inject) }
      },
    }
  })
  scrolled_to(t, 1280.0, "星火助手")
  guard t.find("星火助手") is Some((x, y)) else { fail("no connect row: \{Repr(t.words().map(fn(w) { w.0 }))}") }
  // (the card it is on: the least drawn ground round its name as tall as a row and its padding at least)
  let card = t
    .drawn_rects()
    .filter(fn(r) { r.0 <= x && x <= r.0 + r.2 && r.1 <= y && y <= r.1 + r.3 && r.3 >= 40.0 && r.3 < 120.0 })
    .fold(init=None, fn(a : (Double, Double, Double, Double, Int64)?, r) {
      match a {
        Some(b) if b.2 * b.3 <= r.2 * r.3 => a
        _ => Some(r)
      }
    })
  guard card is Some(c) else { fail("no card round 星火助手") }
  let off = y - (c.1 + c.3 / 2.0)
  assert_true(off.abs() < 0.5, msg="its name \{off} off its card's middle: \{Repr(c)}, at \{y}")
  assert_eq(t.audit(), [])
}

///|
/// The fixture with each of its overviews' sharing said by a station from before `shareAllowAuto` (`auto_ok` false), or
/// its Claude subscription's share following the workspace's whitelist (`follows`).
fn with_share_auto(s : Source, auto_ok? : Bool = true, follows? : Bool = false) -> Source {
  fn shaped(v : Json, auto_ok : Bool, follows : Bool) -> Json {
    match v {
      Object(o) => {
        let p = o.copy()
        for k, x in o {
          p[k] = shaped(x, auto_ok, follows)
        }
        if !auto_ok {
          p.remove("shareAllowAuto")
        }
        if follows && o.get("id") == Some(Json::string("cc")) && o.get("share") is Some(Object(sh)) {
          let share = sh.copy()
          share["allowAuto"] = Json::boolean(true)
          share["allow"] = Json::array([Json::string("st1"), Json::string("st2")])
          p["share"] = Json::object(share)
        }
        Json::object(p)
      }
      Array(a) => Json::array(a.map(fn(x) { shaped(x, auto_ok, follows) }))
      _ => v
    }
  }
  {
    ..s,
    topic_read: fn(name, params) {
      let v = s.topic(name, params).get().snapshot()
      match v.value {
        Some(x) => { ..v, value: Some(shaped(x, auto_ok, follows)) }
        None => v
      }
    },
  }
}

///|
/// Three stations of the workspace, Maple alone on its whitelist (it takes automatically assigned chats).
let whitelisted_three : Array[Json] = [
  { "id": "st1", "name": "Willow", "online": true, "acceptAutoChats": false },
  { "id": "st2", "name": "Maple", "online": true, "acceptAutoChats": true },
  { "id": "st3", "name": "Birch", "online": true, "acceptAutoChats": false },
]

///|
test "可用的 station follows the workspace's whitelist: the rows show those on it, one ticked by hand chooses by hand" {
  for case in page_cases {
    let (w, platform) = case
    let asked : Array[Json] = []
    let t = setting_tester(Profile("ws1/st1", "cc"), w, platform~, h=2400.0, over=fn(base) {
      let s = with_share_stations(with_share_auto(base), whitelisted_three)
      { ..s, call: fn(name, params, done) {
        if name == "profile.share" {
          asked.push(params)
          done(Ok(obj([])))
        } else {
          (s.call)(name, params, done)
        }
      } }
    })
    let at = "\{w} platform \{platform}"
    scrolled_to(t, w, "可用的 station")
    t.tap_text("可用的 station")
    presented_in(t)
    assert_eq(t.get(Button, label="全部 station").selected, Some(true), msg=at)
    assert_eq(t.get(Button, label="跟随工作区白名单").selected, Some(false), msg=at)
    assert_eq(t.get(Button, label="指定 station").selected, Some(false), msg=at)
    assert_false(t.get(Button, label="跟随工作区白名单").disabled, msg=at)
    assert_true(t.find("白名单内现有 1 台 station，随白名单同步") is Some(_), msg=at)
    // On: every station off, the rows those on the whitelist (and this one, always)
    t.click(Button, label="跟随工作区白名单")
    t.run_for(@ui.move_most_ms)
    assert_eq(t.get(Button, label="跟随工作区白名单").selected, Some(true), msg=at)
    assert_eq(t.get(Button, label="全部 station").selected, Some(false), msg=at)
    assert_eq(t.get(Button, label="指定 station").selected, Some(false), msg=at)
    assert_eq(t.get(Switch, label="Willow").check, Some(On), msg=at)
    assert_eq(t.get(Switch, label="Maple").check, Some(On), msg=at)
    assert_eq(t.get(Switch, label="Birch").check, Some(Off), msg=at)
    assert_eq(t.audit(), [], msg="\{at}: " + t.audit().join("; "))
    t.click(Button, label="完成")
    t.run_for(@motion.presence_out_ms)
    assert_eq(asked.length(), 1, msg=at)
    assert_eq(field(Some(asked[0]), "allowAuto"), Some(Json::boolean(true)), msg=at)
    assert_eq(field(Some(asked[0]), "allow"), None, msg="\{at}: a rule, no list")
    assert_eq(field(Some(asked[0]), "among"), None, msg=at)
    // Following it, then Maple ticked off by hand: chosen by hand, the rest as it was
    t.tap_text("可用的 station")
    presented_in(t)
    t.click(Button, label="跟随工作区白名单")
    t.frame()
    t.click(Switch, label="Maple")
    t.run_for(@ui.move_most_ms)
    assert_eq(t.get(Button, label="跟随工作区白名单").selected, Some(false), msg=at)
    assert_eq(t.get(Button, label="指定 station").selected, Some(true), msg=at)
    assert_eq(t.get(Switch, label="Maple").check, Some(Off), msg=at)
    t.click(Button, label="完成")
    t.run_for(@motion.presence_out_ms)
    assert_eq(asked.length(), 2, msg=at)
    assert_eq(field(Some(asked[1]), "allowAuto"), None, msg=at)
    assert_eq(field(Some(asked[1]), "allow"), Some(Json::array([Json::string("st1")])), msg=at)
  }
}

///|
test "a share following the whitelist says so on its page and opens following it; a station from before offers it not, saying why" {
  for case in page_cases {
    let (w, platform) = case
    let at = "\{w} platform \{platform}"
    let t = setting_tester(Profile("ws1/st1", "cc"), w, platform~, h=2400.0, over=fn(base) {
      with_share_stations(with_share_auto(base, follows=true), whitelisted_three)
    })
    scrolled_to(t, w, "可用的 station")
    assert_true(t.find("跟随工作区白名单") is Some(_), msg="\{at}: its row's value")
    t.tap_text("可用的 station")
    presented_in(t)
    assert_eq(t.get(Button, label="跟随工作区白名单").selected, Some(true), msg=at)
    assert_eq(t.get(Switch, label="Maple").check, Some(On), msg=at)
    assert_eq(t.get(Switch, label="Birch").check, Some(Off), msg=at)
    assert_eq(t.audit(), [], msg="\{at}: " + t.audit().join("; "))
    let old = setting_tester(Profile("ws1/st1", "cc"), w, platform~, h=2400.0, over=fn(base) {
      with_share_stations(with_share_auto(base, auto_ok=false), whitelisted_three)
    })
    scrolled_to(old, w, "可用的 station")
    old.tap_text("可用的 station")
    presented_in(old)
    assert_true(old.get(Button, label="跟随工作区白名单").disabled, msg=at)
    assert_true(old.find("该 station 版本较旧，更新后可用") is Some(_), msg=at)
  }
}

///|
test "explicit allow naming every current station opens in Picked and stays Picked (not All stations)" {
  let two : Array[Json] = [
    { "id": "st1", "name": "Willow", "online": true, "acceptAutoChats": true },
    { "id": "st2", "name": "Maple", "online": true, "acceptAutoChats": true },
  ]
  for case in page_cases {
    let (w, platform) = case
    let asked : Array[Json] = []
    let t = setting_tester(Profile("ws1/st1", "cc"), w, platform~, h=2400.0, over=fn(base) {
      let s = with_share_stations(with_share_auto(base), two)
      {
        ..s,
        topic_read: fn(name, params) {
          let v = s.topic(name, params).get().snapshot()
          if name == "station" {
            match v.value {
              Some(Object(o)) => {
                let m = o.copy()
                match m.get("overview") {
                  Some(Object(ov)) => {
                    let ov2 = ov.copy()
                    match ov2.get("profiles") {
                      Some(Array(ps)) =>
                        ov2["profiles"] = Json::array(
                          ps.map(fn(p) {
                            if text(Some(p), "id") == "cc" {
                              match p {
                                Object(po) => {
                                  let pm = po.copy()
                                  match pm.get("share") {
                                    Some(Object(sh)) => {
                                      let shm = sh.copy()
                                      shm["allow"] = Json::array([Json::string("st1"), Json::string("st2")])
                                      pm["share"] = Json::object(shm)
                                    }
                                    _ => ()
                                  }
                                  Json::object(pm)
                                }
                                _ => p
                              }
                            } else {
                              p
                            }
                          }),
                        )
                      _ => ()
                    }
                    m["overview"] = Json::object(ov2)
                  }
                  _ => ()
                }
                { ..v, value: Some(Json::object(m)) }
              }
              _ => v
            }
          } else {
            v
          }
        },
        call: fn(name, params, done) {
          if name == "profile.share" {
            asked.push(params)
            done(Ok(obj([])))
          } else {
            (s.call)(name, params, done)
          }
        },
      }
    })
    let at = "\{w} platform \{platform}"
    scrolled_to(t, w, "可用的 station")
    t.tap_text("可用的 station")
    presented_in(t)
    // Opens in Picked (not All stations) even though every current station is allowed.
    assert_eq(t.get(Button, label="全部 station").selected, Some(false), msg="\{at}: fixed list of all current stations must not show All stations")
    assert_eq(t.get(Button, label="跟随工作区白名单").selected, Some(false), msg=at)
    assert_eq(t.get(Button, label="指定 station").selected, Some(true), msg=at)
    assert_eq(t.get(Switch, label="Willow").check, Some(On), msg=at)
    assert_eq(t.get(Switch, label="Maple").check, Some(On), msg=at)
    assert_eq(t.audit(), [], msg="\{at}: " + t.audit().join("; "))
    // Switching to Follow (where every station is on the whitelist) then back to Picked stays Picked, never All.
    t.click(Button, label="跟随工作区白名单")
    t.frame()
    assert_eq(t.get(Button, label="跟随工作区白名单").selected, Some(true), msg=at)
    t.click(Button, label="指定 station")
    t.frame()
    assert_eq(t.get(Button, label="全部 station").selected, Some(false), msg="\{at}: Follow -> Picked with all stations on whitelist must not jump to All")
    assert_eq(t.get(Button, label="指定 station").selected, Some(true), msg=at)
    assert_eq(t.get(Switch, label="Maple").check, Some(On), msg=at)
    // Saving sends explicit allow=[st1, st2] rather than null.
    t.click(Button, label="完成")
    t.run_for(@motion.presence_out_ms)
    assert_eq(asked.length(), 1, msg=at)
    assert_eq(field(Some(asked[0]), "allowAuto"), None, msg=at)
    assert_eq(field(Some(asked[0]), "allow"), Some(Json::array([Json::string("st1"), Json::string("st2")])), msg=at)
  }
}

///|
test "批量管理 shares several accounts, sets stations at once, stops sharing via more menu, edits single row without ticking, and clears hidden picks on filter switch" {
  for case in page_cases {
    let (w, platform) = case
    let at = "\{w} platform \{platform}"
    let asked : Array[(String, Json)] = []
    let t = setting_tester(ProfilesManage(""), w, platform~, h=1400.0, over=fn(base) {
      let s = with_titled(with_share_auto(base), "cc", "lin@claude.example")
      { ..s, call: fn(name, params, done) {
        if name == "profile.share" || name == "profile.move" || name == "profile.check" || name == "profile.quota" || name == "profile.delete" {
          asked.push((name, params))
          done(Ok(obj([])))
        } else {
          (s.call)(name, params, done)
        }
      } }
    })
    t.run_for(@ui.move_most_ms)
    // Initially nothing selected: floating batch bar is hidden.
    assert_true(t.find("已选 ") is None, msg="\{at}: bar hidden with 0 selected")
    assert_true(t.find("Claude 主账号") is Some(_) && t.find("lin@claude.example") is None, msg="\{at}: a row keeps its name")
    // 1. Clicking right policy button (a11y label includes account name) opens pick_stations without ticking the row;
    //    both 取消 and 停止分享 are present when already shared (H1).
    t.click(Button, label="Claude 主账号 · 所有 station")
    presented_in(t)
    assert_true(t.find("已选 ") is None, msg="\{at}: editing policy must not tick row")
    assert_true(t.query(Button, label="取消") is Some(_), msg="\{at}: pick_stations keeps cancel alongside stop")
    assert_true(t.query(Button, label="停止分享") is Some(_), msg="\{at}: pick_stations offers stop sharing when already shared")
    t.click(Button, label="停止分享")
    presented_in(t)
    assert_true(t.find("停止分享此账号？") is Some(_), msg="\{at}: single stop confirmation")
    t.click(Button, label="取消")
    t.run_for(@motion.presence_out_ms)
    // 2. Ticking checkboxes selects rows without opening pick_stations.
    t.click(Checkbox, label="Claude 主账号")
    t.click(Checkbox, label="备用 key")
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("已选 2 项") is Some(_), msg=at)
    assert_false(t.get(Button, label="共享").disabled, msg=at)
    assert_true(t.query(Button, label="迁移") is Some(_), msg=at)
    assert_true(t.query(Button, label="刷新") is Some(_), msg=at)
    assert_true(t.query(Button, label="删除") is Some(_), msg=at)
    assert_true(t.query(Button, label="更多操作") is Some(_), msg=at)
    assert_eq(t.audit(), [], msg="\{at}: " + t.audit().join("; "))
    // 3. Switching sharing filter to 未分享 prunes hidden shared selection (Claude 主账号) while keeping visible unshared (备用 key).
    t.click(Button, label="全部共享")
    presented_in(t)
    t.click(MenuItemCheckbox, label="未分享")
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("已选 1 项") is Some(_), msg="\{at}: switching filter clears hidden selections")
    t.click(Button, label="未分享")
    presented_in(t)
    t.click(MenuItemCheckbox, label="手动")
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("Claude 主账号") is Some(_), msg="\{at}: 手动 filter includes all-stations shared row")
    assert_true(t.find("已选 ") is None, msg="\{at}: switching to 手动 prunes 备用 key")
    t.click(Button, label="手动")
    presented_in(t)
    t.click(MenuItemCheckbox, label="全部共享")
    t.run_for(@ui.move_most_ms)
    t.click(Checkbox, label="Claude 主账号")
    t.click(Checkbox, label="备用 key")
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("已选 2 项") is Some(_), msg=at)
    // 4. Batch apply mixed policies opens neutral undecided state (H2): Primary disabled until user explicitly chooses.
    t.click(Button, label="共享")
    presented_in(t)
    assert_true(t.find("将应用于 2 个 Profile") is Some(_), msg=at)
    assert_true(t.find("保存后将把所选账号统一更新为下方策略") is Some(_), msg=at)
    assert_eq(t.get(Button, label="全部 station").selected, Some(false), msg="\{at}: mixed selection starts neutral undecided")
    assert_eq(t.get(Button, label="跟随工作区白名单").selected, Some(false), msg="\{at}: mixed selection starts neutral undecided")
    assert_eq(t.get(Button, label="指定 station").selected, Some(false), msg="\{at}: mixed selection starts neutral undecided")
    assert_true(t.get(Button, label="完成").disabled, msg="\{at}: neutral undecided disables primary until user chooses")
    t.click(Button, label="跟随工作区白名单")
    t.run_for(@ui.move_most_ms)
    assert_false(t.get(Button, label="完成").disabled, msg=at)
    assert_eq(t.audit(), [], msg="\{at}: " + t.audit().join("; "))
    t.click(Button, label="完成")
    t.run_for(@motion.presence_out_ms)
    assert_eq(asked.length(), 2, msg=at)
    for a in asked {
      assert_eq(a.0, "profile.share", msg=at)
      assert_eq(text(Some(a.1), "station"), "ws1/st1", msg=at)
      assert_eq(field(Some(a.1), "allowAuto"), Some(Json::boolean(true)), msg=at)
    }
    // Wide batch dock is a flow child (`ComeGroup` collapse animation); wait for collapse before checking DOM removal.
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("已选 ") is None, msg="\{at}: selection cleared after batch update")
    // 5. Batch stop sharing via ⋯ more menu asks confirmation and only stops shared rows.
    t.click(Checkbox, label="Claude 主账号")
    t.click(Checkbox, label="备用 key")
    t.run_for(@ui.move_most_ms)
    t.click(Button, label="更多操作")
    presented_in(t)
    let menu_role : @ui.Role = if t.query(MenuItem, label="停止分享") is Some(_) { MenuItem } else { Button }
    t.click(menu_role, label="停止分享")
    presented_in(t)
    assert_eq(asked.length(), 2, msg="\{at}: asked first")
    assert_true(t.find("停止分享账号") is Some(_) && t.find("1") is Some(_), msg="\{at}: the key not shared is left as it is")
    let stops = t.all(Button, label="停止分享")
    let (x, y, bw, bh) = stops[stops.length() - 1].rect
    t.tap(x + bw / 2.0, y + bh / 2.0)
    t.run_for(@motion.presence_out_ms)
    assert_eq(asked.length(), 3, msg=at)
    assert_eq(field(Some(asked[2].1), "on"), Some(Json::boolean(false)), msg=at)
    assert_eq(text(Some(asked[2].1), "id"), "cc", msg=at)
    // 6. Direct batch refresh button calls profile.check (+ profile.quota only when supported).
    t.click(Checkbox, label="Claude 主账号")
    t.click(Checkbox, label="备用 key")
    t.run_for(@ui.move_most_ms)
    t.click(Button, label="刷新")
    t.run_for(@motion.presence_out_ms)
    assert_true(asked.iter().any(fn(a) { a.0 == "profile.check" && text(Some(a.1), "id") == "cc" }), msg=at)
    assert_true(asked.iter().any(fn(a) { a.0 == "profile.quota" && text(Some(a.1), "id") == "cc" }), msg=at)
    assert_true(asked.iter().any(fn(a) { a.0 == "profile.check" && text(Some(a.1), "id") == "k2" }), msg=at)
    assert_false(asked.iter().any(fn(a) { a.0 == "profile.quota" && text(Some(a.1), "id") == "k2" }), msg="\{at}: must not send profile.quota when quota.state == unsupported")
    // 7. Direct batch delete button shows danger confirmation with account & host names and calls profile.delete.
    t.click(Checkbox, label="备用 key")
    t.run_for(@ui.move_most_ms)
    t.click(Button, label="删除")
    presented_in(t)
    assert_true(t.find("删除账号") is Some(_) && t.find("1") is Some(_), msg=at)
    assert_true(t.find("备用 key (Willow)") is Some(_), msg=at)
    let dels = t.all(Button, label="删除")
    let (dx, dy, dw, dh) = dels[dels.length() - 1].rect
    t.tap(dx + dw / 2.0, dy + dh / 2.0)
    t.run_for(@motion.presence_out_ms)
    assert_true(asked.iter().any(fn(a) { a.0 == "profile.delete" && text(Some(a.1), "id") == "k2" }), msg=at)
  }
}

///|
test "批量管理 station filter, batch move with machine skip and partial failure retention" {
  let moves : Array[Json] = []
  let t = setting_tester(ProfilesManage(""), 900.0, platform=0, h=800.0, over=fn(base) {
    let s = with_share_auto(base)
    {
      ..s,
      topic_read: fn(name, params) {
        let v = s.topic(name, params).get().snapshot()
        if name == "stations" {
          match v.value {
            Some(Array(arr)) => {
              let out = arr.map(fn(st) {
                match st {
                  Object(so) => {
                    let sm = so.copy()
                    sm["online"] = Json::boolean(true)
                    Json::object(sm)
                  }
                  _ => st
                }
              })
              { ..v, value: Some(Json::array(out)) }
            }
            _ => v
          }
        } else if name == "profiles" {
          match v.value {
            Some(Object(o)) => {
              let m = o.copy()
              let its = items(v.value, "items").map(fn(r) {
                if text(field(Some(r), "profile"), "id") == "k2" {
                  match r {
                    Object(ro) => {
                      let rm = ro.copy()
                      rm["machine"] = Json::boolean(true)
                      Json::object(rm)
                    }
                    _ => r
                  }
                } else {
                  r
                }
              })
              m["items"] = Json::array(its)
              { ..v, value: Some(Json::object(m)) }
            }
            _ => v
          }
        } else {
          v
        }
      },
      call: fn(name, params, done) {
        if name == "profile.move" {
          moves.push(params)
          if text(Some(params), "id") == "cc" {
            done(Err(Json::object({ "message": Json::string("disk full") })))
          } else {
            done(Ok(obj([])))
          }
        } else {
          (s.call)(name, params, done)
        }
      },
    }
  })
  t.run_for(@ui.move_most_ms)
  // Station dropdown filters by host station.
  t.click(Button, label="全部 station")
  presented_in(t)
  t.click(MenuItemCheckbox, label="Maple")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("当前筛选下没有账号") is Some(_), msg="Maple has no profiles in fixture")
  t.click(Button, label="Maple")
  presented_in(t)
  t.click(MenuItemCheckbox, label="全部 station")
  t.run_for(@ui.move_most_ms)
  // Select 2 movable (cc, cx) + 1 machine (ak): move dialog skips machine and moves remaining to Maple.
  t.click(Checkbox, label="Claude 主账号")
  t.click(Checkbox, label="备用 key")
  t.run_for(@ui.move_most_ms)
  t.click(Button, label="迁移")
  presented_in(t)
  assert_true(t.find("无法迁移") is Some(_) && t.find("自动跳过") is Some(_), msg="machine login skip note shown")
  assert_true(t.find("当前所在") is Some(_), msg="Willow marked as current station")
  t.click(Link, label="Maple")
  presented_in(t)
  assert_true(t.find("迁移账号") is Some(_) && t.find("Maple") is Some(_), msg="move confirm counts movable rows")
  t.click(Button, label="迁移")
  t.run_for(@motion.presence_out_ms)
  assert_eq(moves.length(), 1)
  assert_eq(text(Some(moves[0]), "id"), "cc")
  assert_eq(text(Some(moves[0]), "to"), "st2")
  // Failed move retains failed selection for retry.
  assert_true(t.find("已选 1 项") is Some(_), msg="failed row stays selected for retry")
}

///|
test "批量管理 R2 regressions: SWR version -2 skipped, single-station empty profileGroups, unsupported+offline unselectable, and batch delete skips machine" {
  // 1. SWR cache (version == -2) with allow: null must NOT open pick_stations; fresh version == 1 opens with custom allow.
  let ver : @signals.Signal[Int] = @signals.signal(-2)
  let t1 = setting_tester(ProfilesManage(""), 900.0, platform=0, h=1400.0, over=fn(base) {
    let s = with_share_auto(base)
    {
      ..s,
      topic_read: fn(name, params) {
        let v = s.topic(name, params).get().snapshot()
        if name == "station" {
          let cur_ver = ver.get()
          match v.value {
            Some(Object(o)) => {
              let m = o.copy()
              match field(v.value, "overview") {
                Some(Object(ov)) => {
                  let ovm = ov.copy()
                  let ps = items(Some(Json::object(ov)), "profiles").map(fn(p) {
                    if text(Some(p), "id") == "cc" {
                      match p {
                        Object(po) => {
                          let pm = po.copy()
                          pm["share"] = if cur_ver < 0 {
                            obj([("id", str("sh-1")), ("role", str("host")), ("host", str("st1"))])
                          } else {
                            obj([
                              ("id", str("sh-1")),
                              ("role", str("host")),
                              ("host", str("st1")),
                              ("allow", Json::array([str("st1")])),
                            ])
                          }
                          Json::object(pm)
                        }
                        _ => p
                      }
                    } else {
                      p
                    }
                  })
                  ovm["profiles"] = Json::array(ps)
                  m["overview"] = Json::object(ovm)
                }
                _ => ()
              }
              { ..v, value: Some(Json::object(m)), version: cur_ver }
            }
            _ => { ..v, version: cur_ver }
          }
        } else {
          v
        }
      },
    }
  })
  t1.run_for(@ui.move_most_ms)
  t1.click(Button, label="Claude 主账号 · 所有 station")
  t1.run_for(@sf.open_hold_ms + 100.0)
  assert_false(@sf.presenting(), msg="B1 SWR: version -2 cache must not open pick_stations")
  ver.set(1)
  t1.run_for(@ui.move_most_ms)
  presented_in(t1)
  assert_eq(t1.get(Button, label="全部 station").selected, Some(false), msg="B1 SWR: fresh version 1 preserves custom allow")
  assert_eq(t1.get(Button, label="指定 station").selected, Some(true), msg="B1 SWR: fresh version 1 opens in Picked")
  t1.click(Button, label="取消")
  t1.run_for(@motion.presence_out_ms)

  // 2. Single-station profileGroups: [] with non-empty overview.profiles renders empty state (0 rows).
  let t2 = setting_tester(ProfilesManage("ws1/st1"), 900.0, platform=0, h=800.0, over=fn(base) {
    {
      ..base,
      topic_read: fn(name, params) {
        let v = base.topic(name, params).get().snapshot()
        if name == "station" {
          match v.value {
            Some(Object(o)) => {
              let m = o.copy()
              m["profileGroups"] = Json::array([])
              { ..v, value: Some(Json::object(m)) }
            }
            _ => v
          }
        } else {
          v
        }
      },
    }
  })
  t2.run_for(@ui.move_most_ms)
  assert_true(t2.query(Checkbox, label="Claude 主账号") is None, msg="H1: empty profileGroups must not fall back to overview.profiles")
  assert_true(t2.find("暂无可管理的账号") is Some(_), msg="H1: empty profileGroups shows empty state")

  // 3. unsupported + offline cannot be selected, and going offline clears selection.
  let st1_online : @signals.Signal[Bool] = @signals.signal(true)
  let t3 = setting_tester(ProfilesManage(""), 900.0, platform=0, h=1400.0, over=fn(base) {
    let s = with_share_auto(base)
    {
      ..s,
      topic_read: fn(name, params) {
        let v = s.topic(name, params).get().snapshot()
        let on = st1_online.get()
        if name == "stations" {
          match v.value {
            Some(Array(arr)) => {
              let out = arr.map(fn(st) {
                if text(Some(st), "station") == "ws1/st1" {
                  match st {
                    Object(so) => {
                      let sm = so.copy()
                      sm["online"] = Json::boolean(on)
                      Json::object(sm)
                    }
                    _ => st
                  }
                } else {
                  st
                }
              })
              { ..v, value: Some(Json::array(out)) }
            }
            _ => v
          }
        } else if name == "profiles" {
          match v.value {
            Some(Object(o)) => {
              let m = o.copy()
              let its = items(v.value, "items").map(fn(r) {
                match r {
                  Object(ro) => {
                    let rm = ro.copy()
                    rm["canBatchShare"] = Json::boolean(false)
                    rm["batchShareWhy"] = str("unsupported")
                    Json::object(rm)
                  }
                  _ => r
                }
              })
              m["items"] = Json::array(its)
              { ..v, value: Some(Json::object(m)) }
            }
            _ => v
          }
        } else {
          v
        }
      },
    }
  })
  t3.run_for(@ui.move_most_ms)
  t3.click(Checkbox, label="Claude 主账号")
  t3.run_for(@ui.move_most_ms)
  assert_true(t3.find("已选 1 项") is Some(_), msg="H3: online unsupported row is selectable")
  st1_online.set(false)
  t3.run_for(@ui.move_most_ms)
  assert_true(t3.find("已选 ") is None, msg="H3: going offline clears selection on unsupported row")
  assert_true(t3.get(Checkbox, label="Claude 主账号").disabled, msg="H3: offline unsupported row checkbox is disabled")

  // 4. Batch delete skips machine login and disables delete when only machine login is selected.
  let deleted : Array[String] = []
  let t4 = setting_tester(ProfilesManage(""), 900.0, platform=0, h=1400.0, over=fn(base) {
    let s = with_share_auto(base)
    {
      ..s,
      topic_read: fn(name, params) {
        let v = s.topic(name, params).get().snapshot()
        if name == "profiles" {
          match v.value {
            Some(Object(o)) => {
              let m = o.copy()
              let its = items(v.value, "items").map(fn(r) {
                if text(field(Some(r), "profile"), "id") == "k2" {
                  match r {
                    Object(ro) => {
                      let rm = ro.copy()
                      rm["machine"] = Json::boolean(true)
                      Json::object(rm)
                    }
                    _ => r
                  }
                } else {
                  r
                }
              })
              m["items"] = Json::array(its)
              { ..v, value: Some(Json::object(m)) }
            }
            _ => v
          }
        } else {
          v
        }
      },
      call: fn(name, params, done) {
        if name == "profile.delete" {
          deleted.push(text(Some(params), "id"))
          done(Ok(obj([])))
        } else {
          (s.call)(name, params, done)
        }
      },
    }
  })
  t4.run_for(@ui.move_most_ms)
  t4.click(Checkbox, label="备用 key")
  t4.run_for(@ui.move_most_ms)
  assert_true(t4.get(Button, label="删除").disabled, msg="M1+M6: delete disabled when only machine login selected")
  t4.click(Checkbox, label="Claude 主账号")
  t4.run_for(@ui.move_most_ms)
  t4.click(Button, label="删除")
  presented_in(t4)
  assert_true(t4.find("删除账号") is Some(_) && t4.find("1") is Some(_), msg="M1+M6: confirm title counts only deletable rows")
  assert_true(t4.find("跳过 1 个本机登录") is Some(_), msg="M1+M6: confirm body states skipped machine login")
  let dels = t4.all(Button, label="删除")
  let (dx, dy, dw, dh) = dels[dels.length() - 1].rect
  t4.tap(dx + dw / 2.0, dy + dh / 2.0)
  t4.run_for(@motion.presence_out_ms)
  assert_eq(deleted, ["cc"], msg="M1+M6: only non-machine row deleted")
}

///|
test "批量管理 B1 single-row authoritative read preserves allow, rejects error/missing without fallback, and H2 single custom row reuses it" {
  let station_ready : @signals.Signal[Bool] = @signals.signal(false)
  let station_err : @signals.Signal[Bool] = @signals.signal(false)
  let t = setting_tester(ProfilesManage(""), 900.0, platform=0, h=800.0, over=fn(base) {
    let s = with_share_auto(base)
    {
      ..s,
      topic_read: fn(name, params) {
        let v = s.topic(name, params).get().snapshot()
        if name == "station" {
          if !station_ready.get() {
            { ..v, value: None, error: None }
          } else if station_err.get() {
            { ..v, value: None, error: Some(Json::object({ "message": Json::string("unreachable") })) }
          } else {
            match v.value {
              Some(Object(o)) => {
                let m = o.copy()
                match field(v.value, "overview") {
                  Some(Object(ov)) => {
                    let ovm = ov.copy()
                    let ps = items(Some(Json::object(ov)), "profiles").map(fn(p) {
                      if text(Some(p), "id") == "cc" {
                        match p {
                          Object(po) => {
                            let pm = po.copy()
                            pm["share"] = obj([
                              ("id", str("sh-1")),
                              ("role", str("host")),
                              ("host", str("st1")),
                              ("allow", Json::array([str("st1")])),
                            ])
                            Json::object(pm)
                          }
                          _ => p
                        }
                      } else {
                        p
                      }
                    })
                    ovm["profiles"] = Json::array(ps)
                    m["overview"] = Json::object(ovm)
                  }
                  _ => ()
                }
                { ..v, value: Some(Json::object(m)) }
              }
              _ => v
            }
          }
        } else {
          v
        }
      },
    }
  })
  t.run_for(@ui.move_most_ms)
  // Click single row while station topic is pending: does NOT fall back after open_hold_ms.
  t.click(Button, label="Claude 主账号 · 所有 station")
  t.run_for(@sf.open_hold_ms + 100.0)
  assert_false(@sf.presenting(), msg="B1: must not fall back to lightweight row on slow station read")
  // When error arrives: shows toast and never opens dialog.
  station_err.set(true)
  station_ready.set(true)
  t.run_for(@ui.move_most_ms)
  assert_false(@sf.presenting(), msg="B1: error must not open station picker")
  // Now answer cleanly with custom allow=[st1, st2] and test H2 (ticking 1 row + pressing 设置共享).
  station_err.set(false)
  t.click(Checkbox, label="Claude 主账号")
  t.run_for(@ui.move_most_ms)
  t.click(Button, label="共享")
  presented_in(t)
  // Custom allow list [st1] must be preserved (Maple Off, All stations Off).
  assert_eq(t.get(Button, label="全部 station").selected, Some(false), msg="H2+B1: custom allow preserved, not broadened to all")
  assert_eq(t.get(Button, label="指定 station").selected, Some(true), msg="H2+B1: custom allow opens in Picked")
  assert_eq(t.get(Switch, label="Maple").check, Some(Off), msg="H2+B1: Maple stays excluded by custom allow")
  t.click(Button, label="取消")
  t.run_for(@motion.presence_out_ms)
}

///|
test "H1 account detail pick_stations keeps cancel and never shows duplicate stop sharing" {
  let t = setting_tester(Profile("ws1/st1", "cc"), 900.0, platform=0, h=1400.0, over=fn(base) { with_share_auto(base) })
  t.run_for(@ui.move_most_ms)
  t.click(Link, label="可用的 station")
  presented_in(t)
  assert_true(t.query(Button, label="取消") is Some(_), msg="H1: detail pick_stations keeps cancel")
  assert_true(t.query(Button, label="停止分享") is None, msg="H1: detail pick_stations must not duplicate stop sharing")
  t.click(Button, label="取消")
  t.run_for(@motion.presence_out_ms)
}

///|
/// The fixture's `profiles` rows with the account of profile `id` titled `title` (an account's email, not its profile's
/// name), and that row made one sharing management cannot edit directly on the workspace's list (`several`).
fn with_titled(s : Source, id : String, title : String, several? : Bool = false) -> Source {
  fn shaped(v : Json, id : String, title : String, several : Bool) -> Json {
    match v {
      Object(o) => {
        let p = o.copy()
        for k, x in o {
          p[k] = shaped(x, id, title, several)
        }
        if o.contains("canBatchShare") && text(field(Some(v), "profile"), "id") == id {
          p["title"] = Json::string(title)
          if several {
            p["canBatchShare"] = Json::boolean(false)
            p["batchShareWhy"] = Json::string("several")
          }
        }
        Json::object(p)
      }
      Array(a) => Json::array(a.map(fn(x) { shaped(x, id, title, several) }))
      _ => v
    }
  }
  {
    ..s,
    topic_read: fn(name, params) {
      let v = s.topic(name, params).get().snapshot()
      match v.value {
        Some(x) if name == "profiles" => { ..v, value: Some(shaped(x, id, title, several)) }
        _ => v
      }
    },
  }
}

///|
test "single-station 批量管理 filters via profileGroups, handles deleted/offline/demotion, and role demotion auto-pops" {
  for case in page_cases {
    let (w, platform) = case
    let at = "\{w} platform \{platform}"
    let one = setting_tester(ProfilesManage("ws1/st1"), w, platform~, h=1400.0, over=fn(base) {
      with_titled(with_share_auto(base), "cc", "Claude 主账号", several=true)
    })
    one.run_for(@ui.move_most_ms)
    one.click(Checkbox, label="Claude 主账号")
    one.run_for(@ui.move_most_ms)
    assert_true(one.find("已选 1 项") is Some(_), msg="\{at}: this station's own, taken here")
    assert_true(one.find("多台 station 独立登录，请点进分别设置") is None, msg=at)
    assert_eq(one.audit(), [], msg="\{at}: " + one.audit().join("; "))
  }
  // H4: deleted station shows station-gone instead of spinning forever.
  let gone = setting_tester(ProfilesManage("ws1/deleted-st"), 390.0, platform=2, h=844.0, over=fn(base) { with_share_auto(base) })
  gone.run_for(@ui.move_most_ms)
  assert_true(gone.find("该 station 已从工作区移除") is Some(_), msg="H4: deleted station shows clear message")
  // Role demotion: manages flipping to false pops ProfilesManage automatically.
  let manages : @signals.Signal[Bool] = @signals.signal(true)
  let t = setting_tester(ProfilesManage(""), 390.0, platform=2, h=844.0, over=fn(base) {
    {
      ..base,
      topic_read: fn(name, params) {
        let v = base.topic(name, params).get().snapshot()
        if name == "profiles" {
          match v.value {
            Some(Object(o)) => {
              let m = o.copy()
              m["manages"] = Json::boolean(manages.get())
              { ..v, value: Some(Json::object(m)) }
            }
            _ => v
          }
        } else {
          v
        }
      },
    }
  })
  t.run_for(@ui.move_most_ms)
  assert_true(app.nav.top() == Setting(ProfilesManage("")))
  manages.set(false)
  t.run_for(@ui.move_most_ms)
  assert_true(app.nav.top() != Setting(ProfilesManage("")), msg="losing manages pops ProfilesManage")
}

///|
test "批量管理 320px + 1.3x font scale in zh and en has zero truncation and zero audit faults" {
  for lang in ["zh", "en"] {
    let t = setting_tester(ProfilesManage(""), 320.0, platform=2, h=640.0, over=fn(base) { with_share_auto(base) })
    @sf.set_language(Some(lang))
    t.set_font_scale(1.3)
    t.run_for(@ui.move_most_ms)
    assert_eq(t.fixed_outgrown(), [], msg="\{lang} outgrown: " + t.fixed_outgrown().join("; "))
    assert_eq(t.squeeze_faults(), [], msg="\{lang} squeeze: " + t.squeeze_faults().join("; "))
    assert_eq(t.words_over_now(), [], msg="\{lang} words_over: " + t.words_over_now().join("; "))
    assert_eq(t.corner_faults(), [], msg="\{lang} corners: " + t.corner_faults().join("; "))
  }
  @sf.set_language(None)
}

///|
test "profiles_batch_foot_node (page=true): liquid glass card with outside shadow, 1pt solid fallback, 0 corner faults, and last row scrollable clear of bar" {
  for dark in [false, true] {
    for case in [(900.0, 0), (390.0, 2)] {
      let (w, platform) = case
      let at = "dark=\{dark} w=\{w} platform=\{platform}"
      let t = setting_tester(ProfilesManage(""), w, platform~, h=640.0, over=fn(base) { with_share_auto(base) })
      @sf.set_dark(Some(dark))
      @ui.set_glass_solid(None)
      t.draw()
      assert_eq(@sf.theme().dark, dark, msg="\{at}: theme().dark must match")
      t.click(Checkbox, label="Claude 主账号")
      t.run_for(@ui.move_most_ms)
      assert_true(t.find("已选 1 项") is Some(_), msg=at)
      let share_btn = t.get(Button, label="共享")
      let move_btn = t.get(Button, label="迁移")
      // Card sits below the table (wide flow-child) or at the bottom of the viewport (narrow floating dock)
      let min_bottom = if w <= 390.0 { 450.0 } else { 200.0 }
      let bar_glass = t.drawn_glass().filter(fn(g) { g.1 + g.3 > min_bottom && g.2 > 200.0 })
      let bar_liquid = bar_glass.filter(fn(g) { g.4 == 6 })
      let bar_shadow = t
        .drawn_instances()
        .iter()
        .any(fn(a) { a.length() > 12 && a[5] == 2.0 && a[12] == 1.0 && a[1] + a[3] > min_bottom && a[2] > 200.0 })
      assert_eq((at, bar_glass.length(), bar_liquid.length(), bar_shadow), (at, 1, 1, true))
      assert_eq(t.corner_faults(), [], msg="\{at}: corner faults")
      let g = bar_liquid[0]
      assert_true(
        share_btn.rect.0 >= g.0 + 4.0 &&
        share_btn.rect.1 + share_btn.rect.3 <= g.1 + g.3 - 4.0 &&
        move_btn.rect.0 >= g.0 + 4.0 &&
        move_btn.rect.1 + move_btn.rect.3 <= g.1 + g.3 - 4.0,
        msg="\{at}: buttons inside card g=\{Repr(g)} share=\{Repr(share_btn.rect)} move=\{Repr(move_btn.rect)}",
      )
      if w <= 390.0 {
        t.resize(320.0, 640.0)
        t.set_font_scale(1.3)
        t.run_for(@ui.move_most_ms)
        assert_eq(t.corner_faults(), [], msg="\{at}: 320pt 1.3x corner faults")
        for _ in 0..<12 {
          t.wheel(160.0, 200.0, 200.0)
        }
        t.run_for(@ui.move_most_ms)
        let narrow_bar_top = t.drawn_glass().filter(fn(gl) { gl.1 + gl.3 > 400.0 && gl.2 > 200.0 })[0].1
        guard t.query(Checkbox, label="备用 key") is Some(last_cb) else {
          fail("\{at}: narrow wrapped last row (备用 key) not found after scrolling")
        }
        assert_true(
          last_cb.rect.1 + last_cb.rect.3 <= narrow_bar_top,
          msg="\{at}: narrow wrapped last row bottom \{last_cb.rect.1 + last_cb.rect.3} must be <= bar_top \{narrow_bar_top}",
        )
        t.set_font_scale(1.0)
        t.resize(w, 640.0)
        t.run_for(@ui.move_most_ms)
      } else {
        for _ in 0..<12 {
          t.wheel(w / 2.0, 200.0, 200.0)
        }
        t.run_for(@ui.move_most_ms)
        let wide_bar_top = t.drawn_glass().filter(fn(gl) { gl.1 + gl.3 > 200.0 && gl.2 > 200.0 })[0].1
        guard t.query(Checkbox, label="备用 key") is Some(last_cb) else {
          fail("\{at}: wide last row (备用 key) not found after scrolling")
        }
        assert_true(
          last_cb.rect.1 + last_cb.rect.3 <= wide_bar_top,
          msg="\{at}: wide last row bottom \{last_cb.rect.1 + last_cb.rect.3} must be <= bar_top \{wide_bar_top}",
        )
      }
      // MBUI_GLASS=solid fallback: 0 glass + 1pt border
      @ui.set_glass_solid(Some(true))
      t.draw()
      t.run_for(@ui.move_most_ms)
      assert_eq(@sf.theme().dark, dark, msg="\{at}: solid theme().dark must match")
      let solid_glass = t.drawn_glass().filter(fn(gl) { gl.1 + gl.3 > min_bottom && gl.2 > 200.0 })
      let solid_edges = t
        .boxes_held()
        .filter(fn(b) { b.border_w >= 0.9 && b.y + b.h > min_bottom && b.w > 200.0 })
        .map(fn(b) { b.border_w })
      assert_eq((at, solid_glass.length(), solid_edges), (at, 0, [1.0]))
      assert_eq(t.corner_faults(), [], msg="\{at}: solid corner faults")
      @ui.set_glass_solid(None)
    }
  }
  @ui.set_glass_solid(None)
  @sf.set_dark(None)
}

///|
test "批量管理键盘焦点可分别激活左侧勾选框与右侧策略按钮（无障碍标签含账号名）" {
  let t = setting_tester(ProfilesManage(""), 900.0, platform=0, h=800.0, over=fn(base) { with_share_auto(base) })
  // Focus checkbox and activate with Space
  t.act(Checkbox, Focus, label="Claude 主账号")
  t.frame()
  t.key(@ui.key_space)
  t.run_for(@ui.move_most_ms)
  assert_eq(t.get(Checkbox, label="Claude 主账号").check, Some(On), msg="Space toggles checkbox")
  assert_true(t.find("已选 1 项") is Some(_), msg="keyboard selection updates batch bar")
  // Focus sibling policy button (with account name in a11y label) and activate with Enter
  t.act(Button, Focus, label="Claude 主账号 · 所有 station")
  t.frame()
  t.key(@ui.key_code_enter)
  t.run_for(@motion.presence_in_ms)
  assert_true(@sf.presenting(), msg="Enter on policy button opens station picker")
}

///|
test "批量管理 R3 fixes: workspace None blocks confirm RPC, unchecked subscription refreshes quota, missing host unselectable, online null overview waits" {
  // 1. Astra M2: missing host in non-empty stations roster is unselectable.
  let row_missing : Json = obj([
    ("key", str("k-miss")),
    ("station", str("ws1/gone-st")),
    ("batchShareWhy", str("")),
  ])
  let roster : Array[Json] = [obj([("station", str("ws1/st1")), ("online", Json::boolean(true))])]
  assert_false(can_select_row(row_missing, stations=roster), msg="M2: host absent from roster must not be selectable")
  // 2. Astra High: opening confirm then losing active workspace (workspace_in_view -> None) sends zero RPC.
  let ws_gone : @signals.Signal[Bool] = @signals.signal(false)
  let rpcs : Array[(String, String)] = []
  let t = setting_tester(ProfilesManage(""), 900.0, platform=0, h=800.0, over=fn(base) {
    let s = with_share_auto(base)
    {
      ..s,
      topic_read: fn(name, params) {
        let v = s.topic(name, params).get().snapshot()
        if name == "workspaces" && ws_gone.get() {
          { ..v, value: Some(Json::array([])) }
        } else if name == "profiles" {
          // Strip quota from Claude subscription ("cc") to test Opus M1 (unchecked subscription still queries quota).
          match v.value {
            Some(Object(o)) => {
              let m = o.copy()
              let its = items(v.value, "items").map(fn(r) {
                if text(field(Some(r), "profile"), "id") == "cc" {
                  match r {
                    Object(ro) => {
                      let rm = ro.copy()
                      match field(Some(r), "profile") {
                        Some(Object(po)) => {
                          let pm = po.copy()
                          pm.remove("quota")
                          rm["profile"] = Json::object(pm)
                        }
                        _ => ()
                      }
                      Json::object(rm)
                    }
                    _ => r
                  }
                } else {
                  r
                }
              })
              m["items"] = Json::array(its)
              { ..v, value: Some(Json::object(m)) }
            }
            _ => v
          }
        } else {
          v
        }
      },
      call: fn(name, params, done) {
        rpcs.push((name, text(Some(params), "id")))
        done(Ok(obj([])))
      },
    }
  })
  t.run_for(@ui.move_most_ms)
  // Opus M1: unchecked subscription ("cc" without quota object) triggers BOTH profile.check and profile.quota.
  t.click(Checkbox, label="Claude 主账号")
  t.run_for(@ui.move_most_ms)
  t.click(Button, label="刷新")
  t.run_for(@motion.presence_out_ms)
  assert_true(rpcs.contains(("profile.check", "cc")), msg="Opus M1: sends profile.check for unchecked subscription")
  assert_true(rpcs.contains(("profile.quota", "cc")), msg="Opus M1: sends profile.quota for unchecked subscription")
  rpcs.clear()
  // Astra High: open Delete confirm dialog, then active workspace becomes None -> clicking confirm sends zero RPC.
  t.click(Checkbox, label="Claude 主账号")
  t.run_for(@ui.move_most_ms)
  t.click(Button, label="删除")
  presented_in(t)
  ws_gone.set(true)
  t.run_for(@ui.move_most_ms)
  let dels = t.all(Button, label="删除")
  let (dx, dy, dw, dh) = dels[dels.length() - 1].rect
  t.tap(dx + dw / 2.0, dy + dh / 2.0)
  t.run_for(@motion.presence_out_ms)
  assert_eq(rpcs.length(), 0, msg="Astra High: workspace None must block confirm RPC")
  // 3. Astra M3: online station with overview: null stays waiting (does not show empty state).
  let t2 = setting_tester(ProfilesManage("ws1/st1"), 900.0, platform=0, h=800.0, over=fn(base) {
    let s = with_share_auto(base)
    {
      ..s,
      topic_read: fn(name, params) {
        let v = s.topic(name, params).get().snapshot()
        if name == "station" {
          match v.value {
            Some(Object(o)) => {
              let m = o.copy()
              m.remove("overview")
              { ..v, value: Some(Json::object(m)) }
            }
            _ => v
          }
        } else {
          v
        }
      },
    }
  })
  t2.run_for(@ui.move_most_ms)
  assert_true(t2.find("暂无可管理共享的账号") is None, msg="Astra M3: online station with null overview must wait, not show empty")
}

///|
test "profiles_manage table: master checkbox, filter-empty, conditional whitelist hint, and 320pt 1.3x en dock clearance" {
  // 1. Wide workspace table: master select-all checkbox selects all selectable rows and flips label, then clears.
  let empty_wl = fn(base : Source) {
    let s = with_share_auto(base)
    {
      ..s,
      topic_read: fn(name, params) {
        let v = s.topic(name, params).get().snapshot()
        if name == "stations" {
          match v.value {
            Some(Array(sts)) => {
              let out = sts.map(fn(st) {
                match st {
                  Object(o) => {
                    let m = o.copy()
                    m["acceptAutoChats"] = Json::boolean(false)
                    Json::object(m)
                  }
                  _ => st
                }
              })
              { ..v, value: Some(Json::array(out)) }
            }
            _ => v
          }
        } else {
          v
        }
      },
    }
  }
  let t = setting_tester(ProfilesManage(""), 900.0, platform=0, h=800.0, over=empty_wl)
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("账号") is Some(_), msg="table header shows 账号 column")
  assert_true(t.find("Station") is Some(_), msg="wide table header shows Station column")
  assert_true(t.find("状态") is Some(_), msg="wide table header shows 状态 column")
  assert_true(t.find("共享") is Some(_), msg="table header shows 共享 column")
  assert_true(t.find("白名单暂无 station") is None, msg="whitelist-empty hint hidden by default when no whitelist accounts exist")
  let tbl_h_before = t.get(Table).rect.3
  t.click(Checkbox, label="全选")
  t.run_for(@ui.move_most_ms)
  let tbl_h_selected = t.get(Table).rect.3
  assert_true(
    (tbl_h_before - tbl_h_selected).abs() < 0.5,
    msg="floating glass dock must not change table height: \{tbl_h_before} -> \{tbl_h_selected}",
  )
  assert_true(t.query(Checkbox, label="取消全选") is Some(_), msg="master checkbox label flips to 取消全选 when all selectable rows picked")
  assert_true(t.query(Button, label="共享") is Some(_), msg="floating batch dock appears with 共享 after select-all")
  assert_true(t.query(Button, label="刷新") is Some(_), msg="floating batch dock shows direct 刷新 button")
  assert_true(t.query(Button, label="删除") is Some(_), msg="floating batch dock shows direct 删除 button")
  t.click(Checkbox, label="取消全选")
  t.run_for(@ui.move_most_ms)
  assert_true(t.query(Checkbox, label="全选") is Some(_), msg="master checkbox resets to 全选 after toggling off")
  assert_true(t.query(Button, label="刷新") is None, msg="floating batch dock hides when selection cleared")
  // 2. Switching to 白名单 filter via sharing dropdown when whitelist is empty shows both filter-empty and the conditional whitelist hint.
  t.click(Button, label="全部共享")
  presented_in(t)
  t.click(MenuItemCheckbox, label="白名单")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("当前筛选下没有账号") is Some(_), msg="filter-empty shown when no rows match filter")
  assert_true(t.find("白名单暂无 station") is Some(_), msg="conditional whitelist hint appears on 白名单 filter when whitelist is empty")
  assert_true(t.query(Checkbox, label="全选") is None, msg="table header omitted when filtered list is empty")
  // 3. Narrow 320pt 1.3x English: wrapped batch dock still clears the last scrolled row with 0 audit/corner faults.
  let tn = setting_tester(ProfilesManage(""), 320.0, platform=2, h=640.0, over=fn(s) { with_share_auto(s) })
  @sf.set_language(Some("en"))
  tn.set_font_scale(1.3)
  tn.run_for(@ui.move_most_ms)
  tn.click(Checkbox, label="Claude 主账号")
  tn.run_for(@ui.move_most_ms)
  tn.click(Checkbox, label="ChatGPT 团队")
  tn.run_for(@ui.move_most_ms)
  assert_eq(tn.corner_faults(), [], msg="320pt 1.3x en corner faults")
  assert_eq(tn.first_line_faults(), [], msg="320pt 1.3x en first_line faults")
  assert_eq(tn.fixed_outgrown(), [], msg="320pt 1.3x en outgrown")
  assert_eq(tn.squeeze_faults(), [], msg="320pt 1.3x en squeeze")
  assert_eq(tn.words_over_now(), [], msg="320pt 1.3x en words_over")
  for _ in 0..<14 {
    tn.wheel(160.0, 200.0, 200.0)
  }
  tn.run_for(@ui.move_most_ms)
  let dock_top = tn.drawn_glass().filter(fn(gl) { gl.1 + gl.3 > 400.0 && gl.2 > 180.0 })[0].1
  guard tn.query(Checkbox, label="备用 key") is Some(last_cb) else {
    @sf.set_language(None)
    fail("320pt 1.3x en last row (备用 key) not found after scrolling")
  }
  assert_true(
    last_cb.rect.1 + last_cb.rect.3 <= dock_top,
    msg="320pt 1.3x en last row bottom \{last_cb.rect.1 + last_cb.rect.3} must be <= dock_top \{dock_top}",
  )
  @sf.set_language(None)
  // 4. Wide table with an unshareable 2-line row (`why_text != ""`) has 0 first_line_faults.
  let with_unshareable = fn(base : Source) {
    let s = with_share_auto(base)
    {
      ..s,
      topic_read: fn(name, params) {
        let v = s.topic(name, params).get().snapshot()
        if name == "profiles" {
          match v.value {
            Some(Object(o)) => {
              let m = o.copy()
              let its = items(v.value, "items").map(fn(r) {
                if text(field(Some(r), "profile"), "id") == "cc" {
                  match r {
                    Object(ro) => {
                      let rm = ro.copy()
                      rm["canBatchShare"] = Json::boolean(false)
                      rm["batchShareWhy"] = Json::string("unshareable")
                      Json::object(rm)
                    }
                    _ => r
                  }
                } else {
                  r
                }
              })
              m["items"] = Json::array(its)
              { ..v, value: Some(Json::object(m)) }
            }
            _ => v
          }
        } else {
          v
        }
      },
    }
  }
  let tw = setting_tester(ProfilesManage(""), 900.0, platform=0, h=800.0, over=with_unshareable)
  tw.run_for(@ui.move_most_ms)
  assert_eq(tw.first_line_faults(), [], msg="wide 2-line unshareable row first_line faults")
  assert_eq(tw.corner_faults(), [], msg="wide 2-line unshareable row corner faults")
}

///|
test "批量管理 status column (pm_status_of), health/type filters, and group filter auto-reset" {
  @sfbase.reset()
  @sf.set_words(@sfbase.fill)
  // 1. Direct pm_status_of / pm_row_has_issue coverage across state, usable, look, scoped vs account-wide windows, and core level.
  let state_red = obj([
    ("usable", Json::boolean(false)),
    ("state", obj([("text", str("需要登录")), ("tone", str("red"))])),
  ])
  assert_eq(pm_status_of(Some(state_red)), ("需要登录", "red"))
  assert_true(pm_row_has_issue(state_red))

  let unusable_no_state = obj([("usable", Json::boolean(false))])
  assert_eq(pm_status_of(Some(unusable_no_state)), ("需关注", "red"))
  assert_true(pm_row_has_issue(unusable_no_state))

  let look_no_state = obj([("usable", Json::boolean(true)), ("look", Json::boolean(true))])
  assert_eq(pm_status_of(Some(look_no_state)), ("需关注", "amber"))
  assert_true(pm_row_has_issue(look_no_state))

  // Scoped single-model window (Fable 0% red) is ignored when account-wide windows exist.
  let with_scoped_fable = obj([
    ("usable", Json::boolean(true)),
    ("profile", obj([
      ("quota", obj([
        ("state", str("ok")),
        ("windows", Json::array([
          obj([("mark", str("5H")), ("left", Json::number(80.0)), ("level", str("ok"))]),
          obj([("mark", str("W")), ("left", Json::number(60.0)), ("level", str("ok"))]),
          obj([("mark", str("Fable")), ("scope", str("Fable")), ("left", Json::number(0.0)), ("level", str("red"))]),
        ])),
      ])),
    ])),
  ])
  assert_eq(pm_status_of(Some(with_scoped_fable)), ("W 60%", "ok"))
  assert_false(pm_row_has_issue(with_scoped_fable))

  // When every window has a scope (e.g. Antigravity), fall back to all windows and obey core's red level.
  let all_scoped = obj([
    ("usable", Json::boolean(true)),
    ("profile", obj([
      ("quota", obj([
        ("state", str("ok")),
        ("windows", Json::array([
          obj([("mark", str("Gemini 5H")), ("scope", str("Gemini")), ("left", Json::number(15.0)), ("level", str("amber"))]),
          obj([("mark", str("Claude / GPT 5H")), ("scope", str("Claude / GPT")), ("left", Json::number(0.0)), ("level", str("red"))]),
        ])),
      ])),
    ])),
  ])
  assert_eq(pm_status_of(Some(all_scoped)), ("5H 0%", "red"))
  assert_true(pm_row_has_issue(all_scoped))

  // Empty windows on a usable profile show 正常 (ok).
  let empty_ws = obj([
    ("usable", Json::boolean(true)),
    ("profile", obj([("quota", obj([("state", str("ok")), ("windows", Json::array([]))]))])),
  ])
  assert_eq(pm_status_of(Some(empty_ws)), ("正常", "ok"))
  assert_false(pm_row_has_issue(empty_ws))

  // API key with creditsText displays credits rather than generic 正常.
  let with_credits = obj([
    ("usable", Json::boolean(true)),
    ("group", str("key")),
    ("profile", obj([("quota", obj([("state", str("ok")), ("windows", Json::array([])), ("creditsText", str("余额 $42.80"))]))])),
  ])
  assert_eq(pm_status_of(Some(with_credits)), ("余额 $42.80", "ok"))
  assert_false(pm_row_has_issue(with_credits))

  // 2. Live UI: type dropdown filters by group and auto-resets to 全部类型 when that group disappears; status dropdown filters 正常 vs 需关注.
  let drop_codex : @signals.Signal[Bool] = @signals.signal(false, same=fn(a, b) { a == b })
  let t = setting_tester(ProfilesManage(""), 1100.0, platform=0, h=800.0, over=fn(base) {
    let s = with_share_auto(base)
    {
      ..s,
      topic_read: fn(name, params) {
        let v = s.topic(name, params).get().snapshot()
        if name == "profiles" {
          let hide = drop_codex.get()
          match v.value {
            Some(Object(o)) => {
              let m = o.copy()
              let its = items(v.value, "items").filter_map(fn(r) {
                let pname = text(field(Some(r), "profile"), "name")
                if hide && text(Some(r), "group") == "chatgpt" {
                  None
                } else if pname == "备用 key" {
                  match r {
                    Object(ro) => {
                      let rm = ro.copy()
                      rm["usable"] = Json::boolean(false)
                      rm["state"] = obj([("text", str("key 已失效")), ("tone", str("red"))])
                      Some(Json::object(rm))
                    }
                    _ => Some(r)
                  }
                } else if pname == "Claude 主账号" {
                  match r {
                    Object(ro) => {
                      let rm = ro.copy()
                      rm["usable"] = Json::boolean(true)
                      rm["look"] = Json::boolean(false)
                      rm.remove("state")
                      match field(Some(r), "profile") {
                        Some(Object(po)) => {
                          let pm = po.copy()
                          pm["quota"] = obj([
                            ("state", str("ok")),
                            ("windows", Json::array([obj([("mark", str("W")), ("left", Json::number(80.0)), ("level", str("ok"))])])),
                          ])
                          rm["profile"] = Json::object(pm)
                        }
                        _ => ()
                      }
                      Some(Json::object(rm))
                    }
                    _ => Some(r)
                  }
                } else {
                  Some(r)
                }
              })
              m["items"] = Json::array(its)
              { ..v, value: Some(Json::object(m)) }
            }
            _ => v
          }
        } else {
          v
        }
      },
    }
  })
  t.run_for(@ui.move_most_ms)
  // Filter by status = 需关注 shows 备用 key (key 已失效) and hides healthy Claude 主账号.
  t.click(Button, label="全部状态")
  presented_in(t)
  t.click(MenuItemCheckbox, label="需关注")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("备用 key") is Some(_) && t.find("key 已失效") is Some(_), msg="需关注 filter keeps red row")
  assert_true(t.find("Claude 主账号") is None, msg="需关注 filter hides healthy row")
  t.click(Button, label="需关注")
  presented_in(t)
  t.click(MenuItemCheckbox, label="正常")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("Claude 主账号") is Some(_), msg="正常 filter keeps healthy row")
  assert_true(t.find("备用 key") is None, msg="正常 filter hides red row")
  t.click(Button, label="正常")
  presented_in(t)
  t.click(MenuItemCheckbox, label="全部状态")
  t.run_for(@ui.move_most_ms)
  // Type dropdown filters to ChatGPT 订阅 and auto-resets to 全部类型 when its rows disappear.
  t.click(Button, label="全部类型")
  presented_in(t)
  t.click(MenuItemCheckbox, label="ChatGPT 订阅")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("ChatGPT 团队") is Some(_), msg="type filter keeps ChatGPT row")
  assert_true(t.find("Claude 主账号") is None, msg="type filter hides non-ChatGPT row")
  drop_codex.set(true)
  t.run_for(@ui.move_most_ms)
  assert_true(t.query(Button, label="全部类型") is Some(_), msg="type filter auto-resets to 全部类型 when selected group disappears")
  assert_true(t.find("Claude 主账号") is Some(_), msg="rows reappear after type filter auto-reset")
}

///|
test "批量管理 set_max_sessions_many validation, skip, partial failure, still_here, and reactive wide-narrow dock resize" {
  @sfbase.reset()
  @sf.set_words(@sfbase.fill)
  // 1. Direct parser checks matching ask_max_sessions.
  assert_eq(parse_max_sessions(""), Some(Json::null()))
  assert_eq(parse_max_sessions("  0  "), Some(Json::null()))
  assert_eq(parse_max_sessions("5"), Some(Json::number(5.0)))
  assert_eq(parse_max_sessions("-1"), None)
  assert_eq(parse_max_sessions("abc"), None)
  assert_eq(parse_max_sessions("00"), None)
  assert_eq(parse_max_sessions("1234567890"), None)

  // 2. Batch set_max_sessions_many via ⋯ menu: invalid input sends 0 RPCs; valid input skips unsupported API key row;
  //    blank sends null; partial failure keeps failed selection; still_here=false suppresses toast.
  let asked : Array[(String, Json)] = []
  let fail_id : Ref[String] = Ref("")
  let hold_cb : Ref[((Result[Json, Json]) -> Unit)?] = Ref(None)
  let win_w : @signals.Signal[Double] = @signals.signal(1100.0, same=fn(a, b) { a == b })
  let t = setting_tester(ProfilesManage(""), 1100.0, platform=0, h=800.0, width=fn() { win_w.get() }, over=fn(base) {
    let s = with_share_auto(base)
    {
      ..s,
      call: fn(name, params, done) {
        if name == "profile.put" {
          asked.push((name, params))
          let id = text(Some(params), "id")
          if fail_id.val == "HOLD" {
            hold_cb.val = Some(done)
          } else if fail_id.val != "" && id == fail_id.val {
            done(Err(obj([("message", str("boom"))])))
          } else {
            done(Ok(obj([])))
          }
        } else {
          (s.call)(name, params, done)
        }
      },
    }
  })
  t.run_for(@ui.move_most_ms)
  // Select subscription (Claude 主账号, supports cap) + API key (备用 key, unsupported).
  t.click(Checkbox, label="Claude 主账号")
  t.click(Checkbox, label="备用 key")
  t.run_for(@ui.move_most_ms)

  // 2a. Reactive wide -> narrow -> wide dock layout without rebuilding or leaving corner faults.
  let clear_w = t.get(Button, label="清空").rect
  let share_w = t.get(Button, label="共享").rect
  assert_true((clear_w.1 - share_w.1).abs() < 8.0, msg="wide dock keeps 清空 and 共享 on one row")
  assert_eq(t.corner_faults(), [], msg="wide dock 0 corner faults")
  win_w.set(390.0)
  t.resize(390.0, 800.0)
  t.run_for(@ui.move_most_ms)
  let clear_n = t.get(Button, label="清空").rect
  let share_n = t.get(Button, label="共享").rect
  assert_true(share_n.1 > clear_n.1 + 12.0, msg="narrow dock reactively flips to two rows on resize")
  assert_eq(t.corner_faults(), [], msg="narrow dock after wide->narrow resize has 0 corner faults")
  win_w.set(1100.0)
  t.resize(1100.0, 800.0)
  t.run_for(@ui.move_most_ms)
  let clear_w2 = t.get(Button, label="清空").rect
  let share_w2 = t.get(Button, label="共享").rect
  assert_true((clear_w2.1 - share_w2.1).abs() < 8.0, msg="dock reactively flips back to one row on narrow->wide resize")
  assert_eq(t.corner_faults(), [], msg="wide dock after narrow->wide resize has 0 corner faults")

  // 2b. Invalid input "abc" shows invalid toast and sends 0 profile.put calls.
  t.click(Button, label="更多操作")
  presented_in(t)
  t.click(MenuItem, label="并发上限")
  presented_in(t)
  assert_true(t.find("跳过 1 个不支持并发上限的账号") is Some(_), msg="dialog hint explains skipped unsupported row")
  t.type_text("abc")
  t.click(Button, label="保存")
  t.run_for(@motion.presence_out_ms)
  assert_eq(asked.length(), 0, msg="invalid cap must send 0 RPCs")
  assert_eq(@sfbase.toast_words(), @sf.t("web-pages.profiles.maxConcurrentSessionsInvalid"), msg="invalid cap emits invalid toast")

  // 2c. Valid input "5" updates only eligible subscription row and reports skipped count.
  t.click(Button, label="更多操作")
  presented_in(t)
  t.click(MenuItem, label="并发上限")
  presented_in(t)
  t.type_text("5")
  t.click(Button, label="保存")
  t.run_for(@motion.presence_out_ms)
  assert_eq(asked.length(), 1, msg="only eligible profile receives profile.put")
  assert_eq(text(Some(asked[0].1), "id"), "cc")
  assert_eq(field(field(Some(asked[0].1), "input"), "maxConcurrentSessions"), Some(Json::number(5.0)))
  assert_true(@sfbase.toast_words().contains("跳过 1 个不支持的账号"), msg="completion toast mentions skipped count: " + @sfbase.toast_words())
  // Wide batch dock is a flow child (`ComeGroup` collapse animation); wait for collapse before checking DOM removal.
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("已选 ") is None, msg="selection clears after full success")

  // 2d. Input "0" clears to null, and partial failure keeps only the failed row ticked.
  asked.clear()
  fail_id.val = "cx"
  t.click(Checkbox, label="Claude 主账号")
  t.click(Checkbox, label="ChatGPT 团队")
  t.run_for(@ui.move_most_ms)
  t.click(Button, label="更多操作")
  presented_in(t)
  t.click(MenuItem, label="并发上限")
  presented_in(t)
  t.type_text("0")
  t.click(Button, label="保存")
  t.run_for(@motion.presence_out_ms)
  assert_eq(asked.length(), 2, msg="both subscription rows receive profile.put")
  assert_eq(field(field(Some(asked[0].1), "input"), "maxConcurrentSessions"), Some(Json::null()))
  assert_true(t.find("已选 1 项") is Some(_), msg="partial failure retains failed selection")
  assert_eq(t.get(Checkbox, label="ChatGPT 团队").check, Some(On), msg="failed row remains checked")
  assert_eq(t.get(Checkbox, label="Claude 主账号").check, Some(Off), msg="succeeded row is unchecked")

  // 2e. still_here turning false while in-flight suppresses completion toast.
  fail_id.val = "HOLD"
  t.click(Button, label="更多操作")
  presented_in(t)
  t.click(MenuItem, label="并发上限")
  presented_in(t)
  t.type_text("3")
  t.click(Button, label="保存")
  t.run_for(@motion.presence_out_ms)
  t.click(Link, label="设置")
  t.run_for(@ui.move_most_ms)
  let toast_n_before = @signals.untracked(fn() { app.toast.get().n })
  match hold_cb.val {
    Some(cb) => cb(Ok(obj([])))
    None => fail("expected held profile.put callback")
  }
  t.run_for(@ui.move_most_ms)
  assert_eq(@signals.untracked(fn() { app.toast.get().n }), toast_n_before, msg="completion after leaving page must not emit toast")
}

///|
test "批量管理 narrow rows keep policy button pinned on line 1 across long/short emails, align right edge with header, and omit station in single-station mode" {
  let with_real_emails = fn(base : Source) {
    let s = with_share_auto(base)
    {
      ..s,
      topic_read: fn(name, params) {
        let v = s.topic(name, params).get().snapshot()
        if name == "profiles" {
          match v.value {
            Some(Object(o)) => {
              let m = o.copy()
              let its = items(v.value, "items").map(fn(r) {
                let id = text(field(Some(r), "profile"), "id")
                let renamed = if id == "cc" {
                  Some("Claude76254@proton.me")
                } else if id == "cx" {
                  Some("afkdev1@proton.me")
                } else {
                  None
                }
                match (r, renamed) {
                  (Object(ro), Some(next_name)) => {
                    let rm = ro.copy()
                    rm["title"] = str(next_name)
                    match field(Some(r), "profile") {
                      Some(Object(po)) => {
                        let pm = po.copy()
                        pm["name"] = str(next_name)
                        rm["profile"] = Json::object(pm)
                      }
                      _ => ()
                    }
                    Json::object(rm)
                  }
                  _ => r
                }
              })
              m["items"] = Json::array(its)
              { ..v, value: Some(Json::object(m)) }
            }
            _ => v
          }
        } else {
          v
        }
      },
    }
  }
  for case in [(390.0, 1.0), (320.0, 1.3)] {
    let (w, scale) = case
    let at = "w=\{w} scale=\{scale}"
    let t = setting_tester(ProfilesManage(""), w, platform=2, h=844.0, over=with_real_emails)
    t.set_font_scale(scale)
    t.run_for(@ui.move_most_ms)
    let hdr_share = t.get(Button, label="按 共享 排序").rect
    let cb_long = t.get(Checkbox, label="Claude76254@proton.me").rect
    let btn_long = t.get(Button, label="Claude76254@proton.me · 所有 station").rect
    let cb_short = t.get(Checkbox, label="afkdev1@proton.me").rect
    let btn_short = t.get(Button, label="afkdev1@proton.me · 未分享").rect
    let cy_cb_long = cb_long.1 + cb_long.3 / 2.0
    let cy_btn_long = btn_long.1 + btn_long.3 / 2.0
    let cy_cb_short = cb_short.1 + cb_short.3 / 2.0
    let cy_btn_short = btn_short.1 + btn_short.3 / 2.0
    assert_true(
      (cy_btn_long - cy_cb_long).abs() < 2.0,
      msg="\{at}: long-email policy button must stay on line 1 (cb_cy=\{cy_cb_long}, btn_cy=\{cy_btn_long})",
    )
    assert_true(
      (cy_btn_short - cy_cb_short).abs() < 2.0,
      msg="\{at}: short-email policy button must stay on line 1 (cb_cy=\{cy_cb_short}, btn_cy=\{cy_btn_short})",
    )
    let right_long = btn_long.0 + btn_long.2
    let right_short = btn_short.0 + btn_short.2
    let right_hdr = hdr_share.0 + hdr_share.2
    assert_true(
      (right_long - right_short).abs() < 1.0,
      msg="\{at}: policy buttons must share one right edge (\{right_long} vs \{right_short})",
    )
    assert_true(
      (right_long - right_hdr).abs() <= 1.0,
      msg="\{at}: policy button right edge \{right_long} must align with 共享 header \{right_hdr}",
    )
    if scale == 1.0 {
      assert_eq(t.audit(), [], msg="\{at} audit: " + t.audit().join("; "))
    }
    assert_eq(t.first_line_faults(), [], msg="\{at} first_line: " + t.first_line_faults().join("; "))
    assert_eq(t.line_start_faults(), [], msg="\{at} line_start: " + t.line_start_faults().join("; "))
    assert_eq(t.corner_faults(), [], msg="\{at} corners: " + t.corner_faults().join("; "))
    assert_eq(t.fixed_outgrown(), [], msg="\{at} outgrown: " + t.fixed_outgrown().join("; "))
    assert_eq(t.squeeze_faults(), [], msg="\{at} squeeze: " + t.squeeze_faults().join("; "))
    assert_eq(t.words_over_now(), [], msg="\{at} words_over: " + t.words_over_now().join("; "))
  }
  // Single-station narrow mode omits redundant station name on account rows.
  let one = setting_tester(ProfilesManage("ws1/st1"), 390.0, platform=2, h=844.0, over=fn(base) { with_share_auto(base) })
  one.run_for(@ui.move_most_ms)
  assert_true(one.find("Claude 主账号") is Some(_), msg="single-station narrow renders account")
  assert_true(one.find("Willow") is None, msg="single-station narrow omits redundant station name")
  assert_eq(one.audit(), [], msg="single-station narrow audit: " + one.audit().join("; "))
  // Unselectable `several` row dims the account text but keeps its interactive action button at full opacity (1.0).
  let with_several = fn(base : Source) {
    let s = with_share_auto(base)
    {
      ..s,
      topic_read: fn(name, params) {
        let v = s.topic(name, params).get().snapshot()
        if name == "profiles" {
          match v.value {
            Some(Object(o)) => {
              let m = o.copy()
              let its = items(v.value, "items").map(fn(r) {
                if text(field(Some(r), "profile"), "id") == "cc" {
                  match r {
                    Object(ro) => {
                      let rm = ro.copy()
                      rm["several"] = Json::boolean(true)
                      rm["canBatchShare"] = Json::boolean(false)
                      rm["batchShareWhy"] = str("several")
                      Json::object(rm)
                    }
                    _ => r
                  }
                } else {
                  r
                }
              })
              m["items"] = Json::array(its)
              { ..v, value: Some(Json::object(m)) }
            }
            _ => v
          }
        } else {
          v
        }
      },
    }
  }
  let sev = setting_tester(ProfilesManage(""), 390.0, platform=2, h=844.0, over=with_several)
  sev.run_for(@ui.move_most_ms)
  let sev_action = @sf.t("web-pages.profiles.sharing.severalAction")
  let sev_boxes = sev.boxes_held()
  let sev_title_op = sev_boxes.filter(fn(b) { b.text == "Claude 主账号" }).map(fn(b) { b.opacity })
  let sev_btn_op = sev_boxes.filter(fn(b) { b.text == sev_action }).map(fn(b) { b.opacity })
  assert_true(
    sev_title_op.length() == 1 && sev_title_op[0] < 0.9,
    msg="unselectable several row title must be dimmed, n=\{sev_title_op.length()} op=\{sev_title_op.get(0).unwrap_or(-1.0)}",
  )
  assert_true(
    sev_btn_op.length() == 1 && (sev_btn_op[0] - 1.0).abs() < 0.01,
    msg="interactive several action button must stay at full opacity 1.0, n=\{sev_btn_op.length()} op=\{sev_btn_op.get(0).unwrap_or(-1.0)}",
  )
}

///|
test "批量管理 sorts within or across providers on wide and narrow screens" {
  let row = fn(
    name : String,
    group : String,
    title : String,
    station : String,
    tone : String,
    shared : Bool,
    auto : Bool,
  ) {
    obj([
      ("key", str(name)),
      ("title", str(name)),
      ("group", str(group)),
      ("groupTitle", str(title)),
      ("station", str(station)),
      ("usable", Json::boolean(true)),
      ("state", obj([("text", str(tone)), ("tone", str(tone))])),
      ("canBatchShare", Json::boolean(true)),
      ("shared", Json::boolean(shared)),
      ("shareAuto", Json::boolean(auto)),
      ("profile", obj([("id", str(name)), ("name", str(name))])),
    ])
  }
  let zeta = "zeta@example.com"
  let alpha = "alpha@example.com"
  let middle = "middle@example.com"
  let profiles = obj([
    ("manages", Json::boolean(true)),
    ("items", Json::array([
      row(zeta, "claude", "Claude 订阅", "ws1/st3", "amber", true, false),
      row(alpha, "agy", "Google", "ws1/st1", "red", true, true),
      row(middle, "key", "API Key", "ws1/st2", "ok", false, false),
    ])),
  ])
  let stations : Json = [
    { "station": "ws1/st1", "id": "st1", "name": "Willow", "online": true },
    { "station": "ws1/st2", "id": "st2", "name": "Maple", "online": true },
    { "station": "ws1/st3", "id": "st3", "name": "Birch", "online": true },
  ]
  let extra_pref = @signals.signal(false)
  let over = fn(s : Source) -> Source {
    {
      ..s,
      topic_read: fn(name, params) {
        let v = s.topic(name, params).get().snapshot()
        match name {
          "profiles" => { ..v, value: Some(profiles) }
          "stations" => { ..v, value: Some(stations) }
          "prefs" =>
            match v.value {
              Some(Object(o)) if extra_pref.get() => {
                let m = o.copy()
                m["shareLook"] = str("card")
                { ..v, value: Some(Json::object(m)) }
              }
              _ => v
            }
          _ => v
        }
      },
    }
  }
  for mode in [(1100.0, 0), (390.0, 2)] {
    extra_pref.set(false)
    let (w, platform) = mode
    let t = setting_tester(ProfilesManage(""), w, platform~, h=844.0, over~)
    t.run_for(@ui.move_most_ms)
    let expect_order = fn(first : String, second : String, third : String) raise {
      let positions = [t.find(first), t.find(second), t.find(third)]
      guard positions is [Some((_, y1)), Some((_, y2)), Some((_, y3))] else {
        fail("w=\{w}: missing rows \{first}, \{second}, \{third}\n\{t.semantics_dump()}")
      }
      assert_true(y1 < y2 && y2 < y3, msg="w=\{w}: expected \{first}, \{second}, \{third} at \{y1}, \{y2}, \{y3}")
    }
    let columns = [("账号", alpha, middle, zeta), ("共享", middle, alpha, zeta)]
    if platform == 0 {
      columns.push(("Station", zeta, middle, alpha))
      columns.push(("状态", alpha, zeta, middle))
    }
    t.click(Button, label="按 账号 排序")
    t.run_for(@ui.move_most_ms)
    expect_order(zeta, alpha, middle)
    assert_true(t.find("Google") is Some(_))
    // An unrelated prefs update keeps grouping and current sort order intact.
    extra_pref.set(true)
    t.run_for(@ui.move_most_ms)
    expect_order(zeta, alpha, middle)
    assert_true(t.find("Google") is Some(_))
    t.click(Button, label="按 账号 排序")
    t.click(Button, label="按 账号 排序")
    t.click(Checkbox, label="按服务商分组")
    t.run_for(@ui.move_most_ms)
    for column in columns {
      let (label, first, second, third) = column
      let button = "按 " + label + " 排序"
      expect_order(zeta, alpha, middle)
      assert_true(t.find("Google") is None)
      t.click(Button, label=button)
      t.run_for(@ui.move_most_ms)
      expect_order(first, second, third)
      assert_true(t.find("Google") is None)
      t.click(Button, label=button)
      t.run_for(@ui.move_most_ms)
      expect_order(third, second, first)
      t.click(Button, label=button)
      t.run_for(@ui.move_most_ms)
      expect_order(zeta, alpha, middle)
      assert_true(t.find("Google") is None)
    }
    assert_eq(t.audit(), [])
  }
}

///|
test "批量管理 aligns quota chip columns across sibling rows (including missing 5h) and updates row separators on sort" {
  let with_aligned_siblings = fn(base : Source) {
    let s = with_share_auto(base)
    {
      ..s,
      topic_read: fn(name, params) {
        let v = s.topic(name, params).get().snapshot()
        if name == "profiles" {
          match v.value {
            Some(Object(o)) => {
              let m = o.copy()
              let orig = items(v.value, "items")
              let out : Array[Json] = []
              for r in orig {
                if text(field(Some(r), "profile"), "id") == "cc" {
                  match r {
                    Object(ro) => {
                      let make_row = fn(key : String, id : String, title : String, windows : Array[Json]) -> Json {
                        let rm = ro.copy()
                        rm["key"] = str(key)
                        rm["title"] = str(title)
                        rm["usable"] = Json::boolean(true)
                        rm["look"] = Json::boolean(false)
                        rm.remove("state")
                        match field(Some(r), "profile") {
                          Some(Object(po)) => {
                            let pm = po.copy()
                            pm["id"] = str(id)
                            pm["name"] = str(title)
                            pm["quota"] = obj([("state", str("ok")), ("windows", Json::array(windows))])
                            rm["profile"] = Json::object(pm)
                          }
                          _ => ()
                        }
                        Json::object(rm)
                      }
                      out.push(
                        make_row("ws1/st1/cc-a", "cc-a", "alpha@example.com", [
                          obj([("mark", str("5h")), ("left", Json::number(48.0)), ("level", str("ok"))]),
                          obj([("mark", str("W")), ("left", Json::number(72.0)), ("level", str("ok"))]),
                        ]),
                      )
                      out.push(
                        make_row("ws1/st1/cc-b", "cc-b", "zeta@example.com", [
                          obj([("mark", str("W")), ("left", Json::number(95.0)), ("level", str("ok"))]),
                        ]),
                      )
                    }
                    _ => out.push(r)
                  }
                }
              }
              m["items"] = Json::array(out)
              { ..v, value: Some(Json::object(m)) }
            }
            _ => v
          }
        } else {
          v
        }
      },
    }
  }
  let chip_box_for = fn(t : @ui.Tester, text_label : String) -> Array[@ui.Laid] {
    let boxes = t.boxes_held()
    let by_idx : Map[Int32, @ui.Laid] = Map([])
    for b in boxes {
      by_idx[b.index] = b
    }
    let found : Array[@ui.Laid] = []
    for b in boxes {
      if b.text == text_label {
        match by_idx.get(b.parent) {
          Some(p) => found.push(p)
          None => ()
        }
      }
    }
    found
  }
  for mode in [(390.0, 2), (1100.0, 0)] {
    let (w, platform) = mode
    let at = "w=\{w}"
    let t = setting_tester(ProfilesManage(""), w, platform~, h=844.0, over=with_aligned_siblings)
    t.run_for(@ui.move_most_ms)
    let chips_5h = chip_box_for(t, "5h")
    let chips_w = chip_box_for(t, "周")
    assert_true(chips_5h.length() >= 1, msg="\{at}: expected 5h chip, got \{chips_5h.length()}")
    assert_true(chips_w.length() >= 2, msg="\{at}: expected 2 周 chips across siblings, got \{chips_w.length()}")
    // Sort found 周 chips by y so index 0 is alpha (has 5h + 周) and index 1 is zeta (missing 5h, only 周).
    chips_w.sort_by(fn(a, b) { a.y.compare(b.y) })
    let w_alpha = chips_w[0]
    let w_zeta = chips_w[1]
    assert_true(
      (w_alpha.x - w_zeta.x).abs() < 0.5,
      msg="\{at}: missing-5h row 周 chip must align vertically with sibling 周 column (\{w_alpha.x} vs \{w_zeta.x})",
    )
    assert_true(
      w_zeta.x > chips_5h[0].x + 20.0,
      msg="\{at}: missing-5h row 周 chip (\{w_zeta.x}) must sit in column 2 past 5h (\{chips_5h[0].x})",
    )
  }
  // Narrow mode: sorting flips row order and moves the inter-row hairline separator with `first_in_group`.
  let tn = setting_tester(ProfilesManage(""), 390.0, platform=2, h=844.0, over=with_aligned_siblings)
  tn.run_for(@ui.move_most_ms)
  let rules_between = fn(t : @ui.Tester, y0 : Double, y1 : Double) -> Int {
    let mut n = 0
    for b in t.boxes_held() {
      if b.h > 0.0 && b.h <= 1.5 && b.w > 200.0 && b.bg != 0L && b.y > y0 && b.y < y1 {
        n += 1
      }
    }
    n
  }
  let hdr_y = tn.find("Claude").unwrap().1
  let a0 = tn.get(Checkbox, label="alpha@example.com").rect.1
  let z0 = tn.get(Checkbox, label="zeta@example.com").rect.1
  assert_true(a0 < z0, msg="default order puts alpha before zeta (\{a0} vs \{z0})")
  assert_eq(rules_between(tn, hdr_y, a0), 0, msg="no separator above first row before sort")
  assert_eq(rules_between(tn, a0, z0), 1, msg="exactly one separator between sibling rows before sort")
  // Click 账号 header twice (asc -> desc) to flip zeta above alpha.
  tn.click(Button, label="按 账号 排序")
  tn.run_for(@ui.move_most_ms)
  tn.click(Button, label="按 账号 排序")
  tn.run_for(@ui.move_most_ms)
  let a1 = tn.get(Checkbox, label="alpha@example.com").rect.1
  let z1 = tn.get(Checkbox, label="zeta@example.com").rect.1
  assert_true(z1 < a1, msg="descending sort puts zeta before alpha (\{z1} vs \{a1})")
  assert_eq(rules_between(tn, hdr_y, z1), 0, msg="no separator above new first row after sort")
  assert_eq(rules_between(tn, z1, a1), 1, msg="exactly one separator between flipped sibling rows after sort")
  assert_eq(tn.audit(), [], msg="narrow sort audit: " + tn.audit().join("; "))
}

///|
test "new profile Kiro sign-in keeps fixed title, shows method line above code, and shows Kiro device-code note" {
  let connect_view : Json = {
    "step": "connect",
    "method": "kiro-google",
    "title": "连接 Kiro",
    "groups": [],
    "choices": [],
    "signIn": { "runtime": "kiro", "access": "kiro-google", "provider": "Google", "kind": "kiro" },
    "usesLine": "添加后可用于：Kiro",
    "showKey": false,
    "showEndpoint": false,
    "protocols": [],
    "regions": [],
    "canSubmit": false,
    "pending": false,
    "error": null,
  }
  let job_item : Json = {
    "id": "job-kiro-1",
    "job": {
      "state": "needs_approval",
      "url": "https://app.kiro.dev/account/device?user_code=ABCD-EFGH&login_provider=Google",
      "userCode": "ABCD-EFGH",
    },
  }
  let t = setting_tester(NewProfile("ws1/st1"), 1280.0, over=fn(s) {
    {
      ..s,
      topic_read: fn(name, params) {
        if name == "profileFlow" {
          { value: Some(connect_view), version: 1, error: None }
        } else if name == "stationPart" && text(Some(Json::object(params)), "part") == "logins" {
          { value: Some(Json::array([job_item])), version: 1, error: None }
        } else {
          s.topic(name, params).get().snapshot()
        }
      },
      call: fn(name, params, done) {
        if name == "login.new" {
          done(Ok({ "id": "job-kiro-1" }))
        } else {
          (s.call)(name, params, done)
        }
      },
    }
  })
  t.frame()
  assert_true(t.find("连接 Kiro") is Some(_), msg="connect step keeps fixed title")
  let lead_pos = t.find(@sf.t("web-pages.profiles.kiroSignIn.google"))
  let code_pos = t.find("ABCD-EFGH")
  assert_true(lead_pos is Some(_), msg="method line is shown in connect step")
  assert_true(code_pos is Some(_), msg="device code is shown")
  assert_true(lead_pos.unwrap().1 < code_pos.unwrap().1, msg="method line sits above device code")
  assert_true(
    t.find(@sf.t("web-pages.profiles.deviceCodeNoteKiro")) is Some(_),
    msg="Kiro sign-in shows Kiro device-code note even when signIn.provider is Google",
  )
  assert_true(
    t.find(@sf.t("web-pages.profiles.deviceCodeNote", args=[("name", @sf.product())])) is None,
    msg="Kiro sign-in must not fall back to OpenAI/ChatGPT device-code note",
  )
  assert_eq(t.audit(), [])
}

///|
test "new profile Copilot sign-in shows GitHub's device-code note, from a core that names its kind and one that does not" {
  // (a core of before `kind` names GitHub alone: told from Kiro's GitHub way by its runtime; that second case exercises
  // the old-core shim sign_in_kind, dropped with it)
  let sign_ins : Array[Json] = [
    { "runtime": "copilot", "provider": "GitHub", "kind": "copilot" },
    { "runtime": "copilot", "provider": "GitHub" },
  ]
  for sign_in in sign_ins {
    let connect_view : Json = {
      "step": "connect",
      "method": "plan",
      "title": "连接 GitHub Copilot",
      "groups": [],
      "choices": [],
      "signIn": sign_in,
      "usesLine": "添加后可用于：GitHub Copilot",
      "showKey": false,
      "showEndpoint": false,
      "protocols": [],
      "regions": [],
      "canSubmit": false,
      "pending": false,
      "error": null,
    }
    let job_item : Json = {
      "id": "job-copilot-1",
      "job": { "state": "needs_approval", "url": "https://github.com/login/device", "userCode": "WXYZ-1234" },
    }
    let t = setting_tester(NewProfile("ws1/st1"), 1280.0, over=fn(s) {
      {
        ..s,
        topic_read: fn(name, params) {
          if name == "profileFlow" {
            { value: Some(connect_view), version: 1, error: None }
          } else if name == "stationPart" && text(Some(Json::object(params)), "part") == "logins" {
            { value: Some(Json::array([job_item])), version: 1, error: None }
          } else {
            s.topic(name, params).get().snapshot()
          }
        },
        call: fn(name, params, done) {
          if name == "login.new" {
            done(Ok({ "id": "job-copilot-1" }))
          } else {
            (s.call)(name, params, done)
          }
        },
      }
    })
    t.frame()
    assert_true(t.find("WXYZ-1234") is Some(_), msg="device code is shown")
    assert_true(
      t.find(@sf.t("web-pages.profiles.deviceCodeNoteCopilot")) is Some(_),
      msg="Copilot sign-in shows GitHub's device-code note",
    )
    assert_true(
      t.find(@sf.t("web-pages.profiles.deviceCodeNote", args=[("name", @sf.product())])) is None,
      msg="Copilot sign-in must not fall back to OpenAI/ChatGPT device-code note",
    )
    assert_true(t.find(@sf.t("web-pages.profiles.deviceCodeNoteKiro")) is None, msg="nor Kiro's, though both sign in with GitHub")
    assert_eq(t.audit(), [])
  }
}

///|
test "new profile sign-in steps take the core's kind over whom it names" {
  let connect_view : Json = {
    "step": "connect",
    "method": "plan",
    "title": "连接 Anthropic",
    "groups": [],
    "choices": [],
    "signIn": { "runtime": "claude", "provider": "Claude", "kind": "mystery" },
    "usesLine": "添加后可用于：Claude Code",
    "showKey": false,
    "showEndpoint": false,
    "protocols": [],
    "regions": [],
    "canSubmit": false,
    "pending": false,
    "error": null,
  }
  let job_item : Json = {
    "id": "job-mystery-1",
    "job": { "state": "needs_code", "url": "https://mystery.example/auth" },
  }
  let t = setting_tester(NewProfile("ws1/st1"), 1280.0, over=fn(s) {
    {
      ..s,
      topic_read: fn(name, params) {
        if name == "profileFlow" {
          { value: Some(connect_view), version: 1, error: None }
        } else if name == "stationPart" && text(Some(Json::object(params)), "part") == "logins" {
          { value: Some(Json::array([job_item])), version: 1, error: None }
        } else {
          s.topic(name, params).get().snapshot()
        }
      },
      call: fn(name, params, done) {
        if name == "login.new" {
          done(Ok({ "id": "job-mystery-1" }))
        } else {
          (s.call)(name, params, done)
        }
      },
    }
  })
  t.frame()
  assert_true(t.find(@sf.t("web-pages.profiles.step1Generic", args=[("name", @sf.product())])) is Some(_), msg="generic step 1")
  assert_true(t.find(@sf.t("web-pages.profiles.step1", args=[("name", @sf.product())])) is None, msg="not Claude's")
  assert_eq(t.audit(), [])
}

///|
/// The fixture's Claude subscription (cc) on its page, its sign-in under way, made over as `fields` say, its job as `job`.
fn signing_in_page(fields : Array[(String, Json)], job : Array[(String, Json)]) -> @ui.Tester {
  setting_tester(Profile("ws1/st1", "cc"), 1280.0, mode="settings-profile-login", over=fn(s) {
    fn made_over(v : Json) -> Json {
      match v {
        Object(o) => {
          let copy = o.copy()
          for k, val in o {
            copy[k] = made_over(val)
          }
          if text(Some(v), "id") == "cc" && o.contains("signInProvider") {
            for f in fields {
              copy[f.0] = f.1
            }
            let login : Map[String, Json] = { "profile": "cc" }
            for f in job {
              login[f.0] = f.1
            }
            copy["login"] = Json::object(login)
          }
          Json::object(copy)
        }
        Array(a) => Json::array(a.map(made_over))
        _ => v
      }
    }
    {
      ..s,
      topic_read: fn(name, params) {
        let r = s.topic(name, params).get().snapshot()
        { ..r, value: r.value.map(made_over) }
      },
    }
  })
}

///|
test "an existing Copilot profile's sign-in card names GitHub and shows GitHub's device-code note" {
  let t = signing_in_page(
    [("runtime", "copilot"), ("runtimes", ["copilot"]), ("signInProvider", "GitHub"), ("signInKind", "copilot")],
    [("state", "needs_approval"), ("url", "https://github.com/login/device"), ("userCode", "WXYZ-1234")],
  )
  assert_true(t.find(@sf.t("web-pages.profiles.signingIn", args=[("provider", "GitHub")])) is Some(_), msg="its title names GitHub")
  assert_true(t.find("WXYZ-1234") is Some(_), msg="device code is shown")
  assert_true(t.find(@sf.t("web-pages.profiles.deviceCodeNoteCopilot")) is Some(_), msg="GitHub's device-code note")
  assert_true(
    t.find(@sf.t("web-pages.profiles.deviceCodeNote", args=[("name", @sf.product())])) is None,
    msg="not OpenAI/ChatGPT's",
  )
  assert_true(t.find(@sf.t("web-pages.profiles.deviceCodeNoteKiro")) is None, msg="nor Kiro's")
  assert_eq(t.audit(), [])
}

///|
test "a sign-in of a kind the app does not know names no vendor in its steps; Cursor's, with no code, opens its page" {
  let unknown = [("signInProvider", Json::string("Mystery")), ("signInKind", Json::string("mystery"))]
  // a code to paste back; the core's kind decides over whom it names (Claude: its words had it been asked by name)
  let over_claude = [("signInProvider", Json::string("Claude")), ("signInKind", Json::string("mystery"))]
  for fields in [unknown, over_claude] {
    let t = signing_in_page(fields, [("state", "needs_code"), ("url", "https://mystery.example/auth")])
    assert_true(t.find(@sf.t("web-pages.profiles.step1Generic", args=[("name", @sf.product())])) is Some(_), msg="generic step 1")
    assert_true(t.find(@sf.t("web-pages.profiles.step1", args=[("name", @sf.product())])) is None, msg="not Claude's")
    assert_eq(t.audit(), [])
  }
  // a device's code, given or not
  for code in ["WXYZ-1234", ""] {
    let t = signing_in_page(unknown, [("state", "needs_approval"), ("url", "https://mystery.example/device"), ("userCode", Json::string(code))])
    assert_true(t.find(@sf.t("web-pages.profiles.deviceCodeNoteGeneric")) is Some(_), msg="generic note (code \{code})")
    assert_true(
      t.find(@sf.t("web-pages.profiles.deviceCodeNote", args=[("name", @sf.product())])) is None,
      msg="not ChatGPT's (code \{code})",
    )
    assert_true(t.find(@sf.t("web-pages.profiles.deviceCodeNoteCursor")) is None, msg="nor Cursor's (code \{code})")
    assert_eq(t.audit(), [])
  }
  // Cursor's page only asks to confirm: nothing to copy, its page opened as it is (an older core naming it alone too:
  // the second case exercises the old-core shim sign_in_kind, dropped with it)
  let cursors : Array[Array[(String, Json)]] = [
    [("runtime", "cursor"), ("signInProvider", "Cursor"), ("signInKind", "cursor")],
    [("runtime", "cursor"), ("signInProvider", "Cursor"), ("signInKind", "")],
  ]
  for fields in cursors {
    let t = signing_in_page(fields, [("state", "needs_approval"), ("url", "https://cursor.com/loginDeepControl")])
    assert_true(t.find(@sf.t("web-pages.profiles.deviceCodeNoteCursor")) is Some(_), msg="Cursor's note")
    assert_true(t.query(Button, label=@sf.t("web-pages.profiles.openAuth")) is Some(_), msg="its page opened as it is")
    assert_true(t.query(Button, label=@sf.t("web-pages.profiles.copyOpen")) is None, msg="nothing to copy")
    assert_eq(t.audit(), [])
  }
}

///|
test "sign-in steps' words follow the core's kind, else whom an older core says it goes to" {
  // (the old-core shim sign_in_kind's own table: dropped with it)
  // (the core's kind decides, whatever the provider's name)
  assert_eq(sign_in_kind("copilot", "GitHub", "copilot"), "copilot")
  assert_eq(sign_in_kind("kiro", "GitHub", "kiro"), "kiro")
  // an older core: Kiro's ways and Copilot by their runtime, the rest by whom they go to, none known naming no one
  assert_eq(sign_in_kind("", "GitHub", "kiro"), "kiro")
  assert_eq(sign_in_kind("", "Google", "kiro"), "kiro")
  assert_eq(sign_in_kind("", "GitHub", "copilot"), "copilot")
  assert_eq(sign_in_kind("", "", "copilot"), "copilot")
  assert_eq(sign_in_kind("", "Google", "agy"), "google")
  assert_eq(sign_in_kind("", "Claude", "claude"), "claude")
  assert_eq(sign_in_kind("", "Kimi", "claude"), "kimi")
  assert_eq(sign_in_kind("", "OpenCode", "claude"), "opencode")
  assert_eq(sign_in_kind("", "ChatGPT", "codex"), "chatgpt")
  assert_eq(sign_in_kind("", "Cursor", "cursor"), "cursor")
  assert_eq(sign_in_kind("", "", "dsh"), "")
}

///|
test "new profile Kiro method step renders Google, GitHub, and AWS Builder ID with own marks" {
  let method_view : Json = {
    "step": "method",
    "title": "连接 Kiro",
    "tile": { "id": "kiro", "label": "Kiro", "kind": "subscription", "runtime": "kiro", "mark": "kiro" },
    "groups": [],
    "choices": [
      { "id": "kiro-google", "title": "Google 账号", "hint": "用 Google 账号登录的 Kiro 账号" },
      { "id": "kiro-github", "title": "GitHub 账号", "hint": "用 GitHub 账号登录的 Kiro 账号" },
      { "id": "kiro-builder-id", "title": "AWS Builder ID", "hint": "用 AWS Builder ID 登录的 Kiro 账号" },
    ],
    "showKey": false,
    "showEndpoint": false,
    "protocols": [],
    "regions": [],
    "canSubmit": false,
    "pending": false,
    "error": null,
  }
  let t = setting_tester(NewProfile("ws1/st1"), 1280.0, over=fn(s) {
    {
      ..s,
      topic_read: fn(name, params) {
        if name == "profileFlow" {
          { value: Some(method_view), version: 1, error: None }
        } else {
          s.topic(name, params).get().snapshot()
        }
      },
    }
  })
  t.frame()
  assert_true(@sf.has_drawable("maker_google"), msg="maker_google drawable is registered")
  assert_true(@sf.has_drawable("maker_github"), msg="maker_github drawable is registered")
  assert_true(@sf.has_drawable("maker_kiro"), msg="maker_kiro drawable is registered")
  assert_true(t.find("Google 账号") is Some(_), msg="Google method card shown")
  assert_true(t.find("GitHub 账号") is Some(_), msg="GitHub method card shown")
  assert_true(t.find("AWS Builder ID") is Some(_), msg="AWS Builder ID method card shown")
  assert_eq(t.audit(), [])
}

///|
test "account sharing settings annotate unprotected target stations, allow 1-click in-place protect in picker dialog, and clear once protected" {
  let unprotected_on : @signals.Signal[Bool] = @signals.signal(true)
  let rpcs : Array[(String, Json)] = []
  let t = setting_tester(Profile("ws1/st1", "cc"), 900.0, platform=0, h=1400.0, over=fn(base) {
    let s = with_share_auto(base)
    {
      ..s,
      topic_read: fn(name, params) {
        let r = (s.topic_read)(name, params)
        if name == "profile" {
          match r.value {
            Some(Object(m)) => {
              let copy = m.copy()
              let sts = items(r.value, "stations").map(fn(st) {
                match st {
                  Object(sm) if text(Some(st), "id") != "st1" => {
                    let sc = sm.copy()
                    if unprotected_on.get() {
                      sc["unprotected"] = Json::boolean(true)
                      sc["canProtect"] = Json::boolean(true)
                    } else {
                      sc.remove("unprotected") |> ignore
                      sc.remove("canProtect") |> ignore
                    }
                    Json::object(sc)
                  }
                  _ => st
                }
              })
              copy["stations"] = Json::array(sts)
              { ..r, value: Some(Json::object(copy)), version: r.version + (if unprotected_on.get() { 1 } else { 2 }) }
            }
            _ => r
          }
        } else {
          r
        }
      },
      call: fn(name, params, done) {
        rpcs.push((name, params))
        if name == "lock.joinStation" {
          done(Ok(Json::object({})))
        } else {
          (s.call)(name, params, done)
        }
      },
    }
  })
  t.run_for(@ui.move_most_ms)
  // On account detail page, 可用的 station row notes that unprotected target station can't receive shares
  assert_true(t.find("未受保护，暂无法接收分享") is Some(_), msg="detail row notes unprotected target station")
  assert_eq(t.audit(), [], msg="detail page audit: " + t.audit().join("; "))

  // Open 可用的 station dialog -> target station row shows 1-click 保护 button; clicking it protects in place
  t.click(Link, label="可用的 station")
  presented_in(t)
  assert_true(
    t.find(@sf.t("web-pages.profiles.share.stationUnprotected")) is Some(_),
    msg="pick_stations marks unprotected target station",
  )
  assert_true(t.query(Button, label=@sf.t("web-pages.security.join")) is Some(_), msg="pick_stations shows 1-click protect button")
  assert_eq(t.audit(), [], msg="pick_stations dialog audit: " + t.audit().join("; "))
  t.click(Button, label=@sf.t("web-pages.security.join"))
  t.run_for(@ui.move_most_ms)
  assert_true(rpcs.iter().any(fn(c) { c.0 == "lock.joinStation" }), msg="1-click protect called lock.joinStation inside share dialog")
  assert_true(t.query(Button, label=@sf.t("web-pages.security.join")) is None, msg="protect button disappears in place once protected")
  assert_eq(t.audit(), [], msg="pick_stations post-protect audit: " + t.audit().join("; "))
  t.click(Button, label="取消")
  t.run_for(@motion.presence_out_ms)

  // Once target station is protected, detail row warning disappears
  unprotected_on.set(false)
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("未受保护，暂无法接收分享") is None, msg="warning clears once target station is protected")
}

///|
test "unprotected host flags protected target stations (not unprotected siblings) and lets owner protect host in place" {
  let rpcs : Array[(String, Json)] = []
  let t = setting_tester(Profile("ws1/st1", "cc"), 900.0, platform=0, h=1400.0, over=fn(base) {
    let three : Array[Json] = [
      { "id": "st1", "name": "Willow", "online": true, "unprotected": true, "canProtect": true },
      { "id": "st2", "name": "Maple", "online": true },
      { "id": "st3", "name": "Birch", "online": true, "unprotected": true },
    ]
    let s = with_share_stations(with_share_auto(base), three)
    {
      ..s,
      topic_read: fn(name, params) {
        let r = (s.topic_read)(name, params)
        if name == "station" {
          match r.value {
            Some(Object(m)) => {
              let copy = m.copy()
              copy["unprotected"] = Json::boolean(true)
              { ..r, value: Some(Json::object(copy)), version: r.version + 1 }
            }
            _ => r
          }
        } else {
          r
        }
      },
      call: fn(name, params, done) {
        rpcs.push((name, params))
        if name == "lock.joinStation" {
          done(Ok(Json::object({})))
        } else {
          (s.call)(name, params, done)
        }
      },
    }
  })
  t.run_for(@ui.move_most_ms)
  // On account detail page: Maple (protected) is flagged as mismatch, Birch (unprotected) is NOT flagged
  assert_true(
    t.find(@sf.t("web-pages.profiles.share.stationsHostUnprotectedNote", args=[("stations", "Maple")])) is Some(_),
    msg="unprotected host flags protected Maple only (not unprotected Birch)",
  )
  assert_true(t.find(@sf.t("web-pages.profiles.share.hostUnprotectedNote")) is Some(_), msg="switch note explains host is unprotected")
  assert_eq(t.audit(), [], msg="unprotected host detail audit: " + t.audit().join("; "))

  // Open 可用的 station dialog: Maple has stationHostUnprotected note (no protect button), Birch has no unprotected warning, Willow (host) has 1-click 保护
  t.click(Link, label="可用的 station")
  presented_in(t)
  assert_true(t.find(@sf.t("web-pages.profiles.share.hostUnprotectedNote")) is Some(_), msg="dialog top note shown for unprotected host")
  assert_true(t.find(@sf.t("web-pages.profiles.share.stationHostUnprotected")) is Some(_), msg="protected target Maple shows host-unprotected mismatch note")
  assert_true(t.find(@sf.t("web-pages.profiles.share.stationUnprotected")) is None, msg="unprotected sibling Birch must not be flagged as blocked")
  assert_eq(t.all(Button).filter(fn(b) { b.label == @sf.t("web-pages.security.join") }).length(), 1, msg="only unprotected host Willow offers 1-click protect")
  assert_eq(t.audit(), [], msg="unprotected host dialog audit: " + t.audit().join("; "))

  // Protect host Willow in place -> dialog host warning disappears (only 1 instance left on background detail page), Maple clears mismatch, Birch now flips to unprotected mismatch!
  let host_notes_before = t.words().filter(fn(w) { w.0.contains(@sf.t("web-pages.profiles.share.hostUnprotectedNote")) }).length()
  assert_eq(host_notes_before, 2, msg="host warning shown on detail page and inside dialog")
  t.click(Button, label=@sf.t("web-pages.security.join"))
  t.run_for(@ui.move_most_ms)
  assert_true(rpcs.iter().any(fn(c) { c.0 == "lock.joinStation" && text(Some(c.1), "station") == "st1" }), msg="protected host st1 in place")
  let host_notes_after = t.words().filter(fn(w) { w.0.contains(@sf.t("web-pages.profiles.share.hostUnprotectedNote")) }).length()
  assert_eq(host_notes_after, 1, msg="dialog host warning clears in place")
  assert_true(t.find(@sf.t("web-pages.profiles.share.stationHostUnprotected")) is None, msg="Maple mismatch clears once host is protected")
  assert_true(t.find(@sf.t("web-pages.profiles.share.stationUnprotected")) is Some(_), msg="Birch now shows unprotected target mismatch")
  assert_eq(t.audit(), [], msg="post-host-protect dialog audit: " + t.audit().join("; "))
}

///|
test "profile available models panel toggles per-profile disabledModels instead of global pick.like" {
  let calls : Array[(String, Json)] = []
  let t = setting_tester(Profile("ws1/st1", "cc"), 1280.0, over=fn(s) {
    {
      ..s,
      call: fn(name, params, done) {
        calls.push((name, params))
        (s.call)(name, params, done)
      },
    }
  })
  scrolled_to(t, 1280.0, "可用模型")
  assert_true(t.find("3 个模型") is Some(_), msg="all 3 models enabled initially")
  t.tap_text("可用模型")
  t.run_for(@motion.presence_in_ms)
  assert_eq(t.get(Checkbox, label="启用 Sonnet 5").check, Some(@view.Check::On))
  assert_eq(t.get(Checkbox, label="启用 Opus 5.5").check, Some(@view.Check::On))
  // Uncheck Sonnet 5 on profile cc -> calls profile.put with disabledModels, never pick.like.
  t.click(Checkbox, label="启用 Sonnet 5")
  t.frame()
  assert_eq(calls.map(fn(x) { x.0 }), ["profile.put"])
  assert_true(
    calls[0].1.stringify().contains("\"disabledModels\":[\"claude-sonnet-5\"]"),
    msg="expected disabledModels payload, got: \{calls[0].1.stringify()}",
  )
  assert_eq(t.get(Checkbox, label="启用 Sonnet 5").check, Some(@view.Check::Off))
  assert_eq(t.get(Checkbox, label="启用 Opus 5.5").check, Some(@view.Check::On))
  // Re-check Sonnet 5 -> clears disabledModels.
  t.click(Checkbox, label="启用 Sonnet 5")
  t.frame()
  assert_eq(calls.map(fn(x) { x.0 }), ["profile.put", "profile.put"])
  assert_true(
    calls[1].1.stringify().contains("\"disabledModels\":[]"),
    msg="expected empty disabledModels payload, got: \{calls[1].1.stringify()}",
  )
  assert_eq(t.get(Checkbox, label="启用 Sonnet 5").check, Some(@view.Check::On))
  assert_eq(t.audit(), [])
}

///|
test "disabling a model on one profile updates its enabled count without affecting sibling profiles, and keeps checkboxes interactive while modelsSaving" {
  let t_cc = setting_tester(Profile("ws1/st1", "cc"), 1280.0)
  scrolled_to(t_cc, 1280.0, "可用模型")
  t_cc.tap_text("可用模型")
  t_cc.run_for(@motion.presence_in_ms)
  t_cc.click(Checkbox, label="启用 Sonnet 5")
  t_cc.frame()
  assert_eq(t_cc.get(Checkbox, label="启用 Sonnet 5").check, Some(@view.Check::Off))
  // Close panel and check row summary shows 2 / 3 on cc.
  t_cc.click(Button, label="关闭")
  t_cc.run_for(@motion.presence_out_ms)
  assert_true(t_cc.find("2 / 3 个模型") is Some(_), msg="cc shows enabled/total count")

  // Sibling profile cx keeps all its own models enabled.
  let t_cx = setting_tester(Profile("ws1/st1", "cx"), 1280.0)
  scrolled_to(t_cx, 1280.0, "可用模型")
  assert_true(t_cx.find("12 个模型") is Some(_), msg="sibling profile cx unaffected")

  // While modelsSaving is reported for one model, other checkboxes remain enabled and interactive.
  let calls : Array[(String, Json)] = []
  let t_saving = setting_tester(Profile("ws1/st1", "cc"), 1280.0, over=fn(s) {
    fn as_saving(v : Json) -> Json {
      match v {
        Object(o) if o.get("id") == Some(Json::string("cc")) && o.contains("available") => {
          let p = o.copy()
          p["modelsSaving"] = ["claude-sonnet-5"]
          Json::object(p)
        }
        Object(o) => {
          let p = o.copy()
          for k, x in o {
            p[k] = as_saving(x)
          }
          Json::object(p)
        }
        Array(a) => Json::array(a.map(as_saving))
        _ => v
      }
    }
    {
      ..s,
      topic_read: fn(name, params) {
        let v = s.topic(name, params).get().snapshot()
        match v.value {
          Some(x) => { ..v, value: Some(as_saving(x)) }
          None => v
        }
      },
      call: fn(name, params, done) {
        calls.push((name, params))
        done(Ok(obj([])))
      },
    }
  })
  scrolled_to(t_saving, 1280.0, "可用模型")
  t_saving.tap_text("可用模型")
  t_saving.run_for(@motion.presence_in_ms)
  assert_false(t_saving.get(Checkbox, label="启用 Sonnet 5").disabled, msg="saving model checkbox stays interactive")
  assert_false(t_saving.get(Checkbox, label="启用 Opus 5.5").disabled, msg="sibling model checkbox stays interactive")
  t_saving.click(Checkbox, label="启用 Opus 5.5")
  t_saving.frame()
  assert_eq(calls.length(), 1, msg="clicking sibling checkbox dispatches profile.put immediately")
  assert_eq(t_saving.get(Checkbox, label="启用 Opus 5.5").check, Some(@view.Check::Off))
  assert_eq(t_saving.audit(), [])
}

///|
test "rapid model checkbox toggles do not block each other and coalesce in-flight profile.put writes" {
  let calls : Array[(String, Json)] = []
  let pending : Array[(String, Json, (Result[Json, Json]) -> Unit)] = []
  let t = setting_tester(Profile("ws1/st1", "cc"), 1280.0, over=fn(s) {
    {
      ..s,
      call: fn(name, params, done) {
        calls.push((name, params))
        if name == "profile.put" {
          pending.push((name, params, fn(res) {
            if res is Ok(_) {
              (s.call)(name, params, done)
            } else {
              done(res)
            }
          }))
        } else {
          (s.call)(name, params, done)
        }
      },
    }
  })
  scrolled_to(t, 1280.0, "可用模型")
  t.tap_text("可用模型")
  t.run_for(@motion.presence_in_ms)
  assert_true(t.find("3 / 3") is Some(_))
  // First click starts PUT #1 (held in flight); all checkboxes remain enabled.
  t.click(Checkbox, label="启用 Sonnet 5")
  t.frame()
  assert_eq(calls.length(), 1)
  assert_eq(t.get(Checkbox, label="启用 Sonnet 5").check, Some(@view.Check::Off))
  assert_false(t.get(Checkbox, label="启用 Opus 5.5").disabled, msg="Opus 5.5 not disabled while Sonnet 5 saves")
  assert_false(t.get(Checkbox, label="启用 Haiku 5").disabled, msg="Haiku 5 not disabled while Sonnet 5 saves")
  assert_true(t.find("2 / 3") is Some(_))
  // Second and third clicks arrive before PUT #1 completes: UI updates immediately, coalesced into one follow-up.
  t.click(Checkbox, label="启用 Opus 5.5")
  t.frame()
  t.click(Checkbox, label="启用 Haiku 5")
  t.frame()
  assert_eq(calls.length(), 1, msg="at most one profile.put in flight at a time")
  assert_eq(t.get(Checkbox, label="启用 Opus 5.5").check, Some(@view.Check::Off))
  assert_eq(t.get(Checkbox, label="启用 Haiku 5").check, Some(@view.Check::Off))
  assert_true(t.find("0 / 3") is Some(_))
  // Settle PUT #1 -> dispatches one coalesced PUT #2 with all three models disabled; checkboxes never flicker back.
  let (_, _, finish1) = pending.remove(0)
  finish1(Ok(obj([])))
  t.frame()
  assert_eq(calls.length(), 2, msg="single coalesced follow-up dispatched")
  let body2 = calls[1].1.stringify()
  assert_true(body2.contains("claude-sonnet-5") && body2.contains("claude-opus-5-5") && body2.contains("claude-haiku-5"), msg="coalesced body has all three: \{body2}")
  assert_eq(t.get(Checkbox, label="启用 Sonnet 5").check, Some(@view.Check::Off))
  assert_eq(t.get(Checkbox, label="启用 Opus 5.5").check, Some(@view.Check::Off))
  assert_eq(t.get(Checkbox, label="启用 Haiku 5").check, Some(@view.Check::Off))
  let (_, _, finish2) = pending.remove(0)
  finish2(Ok(obj([])))
  t.frame()
  assert_eq(t.get(Checkbox, label="启用 Sonnet 5").check, Some(@view.Check::Off))
  assert_eq(t.get(Checkbox, label="启用 Opus 5.5").check, Some(@view.Check::Off))
  assert_eq(t.get(Checkbox, label="启用 Haiku 5").check, Some(@view.Check::Off))
  assert_eq(t.audit(), [])
}

///|
test "two models named by hand taken off by their × before the first is saved: the second starts from the first taken off, never bringing it back" {
  let calls : Array[(String, Json)] = []
  let pending : Array[(Result[Json, Json]) -> Unit] = []
  let t = setting_tester(Profile("ws1/st1", "cc"), 1280.0, over=fn(s) {
    fn named_two(v : Json) -> Json {
      match v {
        Object(o) if o.get("id") == Some(Json::string("cc")) && o.contains("available") => {
          let p = o.copy()
          let models = match o.get("models") {
            Some(Array(a)) => a.copy()
            _ => []
          }
          models.push("my-a")
          models.push("my-b")
          p["models"] = Json::array(models)
          p["named"] = ["my-a", "my-b"]
          p["added"] = ["my-a", "my-b"]
          let names = match o.get("names") {
            Some(Object(n)) => n.copy()
            _ => Map([])
          }
          names["my-a"] = "My A"
          names["my-b"] = "My B"
          p["names"] = Json::object(names)
          let series = match o.get("series") {
            Some(Array(a)) => a.copy()
            _ => []
          }
          series.push({ "name": "Mine", "models": ["my-a", "my-b"] })
          p["series"] = Json::array(series)
          Json::object(p)
        }
        Object(o) => {
          let p = o.copy()
          for k, x in o {
            p[k] = named_two(x)
          }
          Json::object(p)
        }
        Array(a) => Json::array(a.map(named_two))
        _ => v
      }
    }
    {
      ..s,
      topic_read: fn(name, params) {
        let v = s.topic(name, params).get().snapshot()
        match v.value {
          Some(x) => { ..v, value: Some(named_two(x)) }
          None => v
        }
      },
      call: fn(name, params, done) {
        calls.push((name, params))
        if name == "profile.put" {
          pending.push(done)
        } else {
          done(Ok(obj([])))
        }
      },
    }
  })
  scrolled_to(t, 1280.0, "可用模型")
  t.tap_text("可用模型")
  t.run_for(@motion.presence_in_ms)
  // (an object's field read by its key, not a nested object pattern: the Pion port's transpiler drops that arm)
  let models_of = fn(i : Int) -> Array[String] {
    let input = match calls[i].1 {
      Object(o) => o.get("input")
      _ => None
    }
    let models = match input {
      Some(Object(o)) => o.get("models")
      _ => None
    }
    match models {
      Some(Array(a)) => a.map(fn(x) { if x is String(m) { m } else { "" } })
      _ => ["(no models in \{calls[i].1.stringify()})"]
    }
  }
  t.click(Button, label="移除 My A")
  t.frame()
  assert_eq(calls.length(), 1, msg="the first × writes at once")
  assert_eq(models_of(0), ["my-b"])
  // (the core has not pushed the first back yet: the profile still names both)
  t.click(Button, label="移除 My B")
  t.frame()
  assert_eq(calls.length(), 1, msg="the second waits behind the first")
  pending.remove(0)(Ok(obj([])))
  t.frame()
  assert_eq(calls.length(), 2, msg="then follows it")
  assert_eq(models_of(1), [], msg="from the first taken off: \{calls[1].1.stringify()}")
  pending.remove(0)(Ok(obj([])))
  t.frame()
  assert_eq(t.audit(), [])
}

///|
test "available models panel supports select-all, deselect-all, cherry-pick while saving, and error rollback" {
  for (w, platform) in [(390.0, 2), (1280.0, 0)] {
    let calls : Array[(String, Json)] = []
    let pending : Array[(String, Json, (Result[Json, Json]) -> Unit)] = []
    let t = setting_tester(Profile("ws1/st1", "cc"), w, platform~, over=fn(s) {
      {
        ..s,
        call: fn(name, params, done) {
          calls.push((name, params))
          if name == "profile.put" {
            pending.push((name, params, fn(res) {
              if res is Ok(_) {
                (s.call)(name, params, done)
              } else {
                done(res)
              }
            }))
          } else {
            (s.call)(name, params, done)
          }
        },
      }
    })
    let at = "\{w} platform \{platform}"
    scrolled_to(t, w, "可用模型")
    t.tap_text("可用模型")
    t.run_for(@motion.presence_in_ms)
    // Initially 3 / 3 enabled: 全选 disabled, 全不选 enabled.
    assert_true(t.get(Button, label="全选").disabled, msg="\{at}: select-all disabled when all enabled")
    assert_false(t.get(Button, label="全不选").disabled, msg="\{at}: deselect-all enabled when all enabled")
    assert_eq(t.audit(), [], msg="\{at}: initial audit")
    // Click 全不选 -> all 3 uncheck immediately.
    t.click(Button, label="全不选")
    t.frame()
    assert_eq(calls.length(), 1, msg="\{at}: deselect-all sends profile.put")
    assert_eq(t.get(Checkbox, label="启用 Opus 5.5").check, Some(@view.Check::Off))
    assert_eq(t.get(Checkbox, label="启用 Sonnet 5").check, Some(@view.Check::Off))
    assert_eq(t.get(Checkbox, label="启用 Haiku 5").check, Some(@view.Check::Off))
    assert_false(t.get(Button, label="全选").disabled, msg="\{at}: select-all enabled when none enabled")
    assert_true(t.get(Button, label="全不选").disabled, msg="\{at}: deselect-all disabled when none enabled")
    // Immediately re-enable Opus 5.5 while PUT #1 is still held.
    t.click(Checkbox, label="启用 Opus 5.5")
    t.frame()
    assert_eq(t.get(Checkbox, label="启用 Opus 5.5").check, Some(@view.Check::On))
    assert_false(t.get(Button, label="全选").disabled, msg="\{at}: select-all enabled when partially enabled")
    assert_false(t.get(Button, label="全不选").disabled, msg="\{at}: deselect-all enabled when partially enabled")
    assert_eq(calls.length(), 1, msg="\{at}: cherry-pick coalesced behind deselect-all")
    // Settle PUT #1 -> sends PUT #2 with only Sonnet 5 & Haiku 5 disabled.
    let (_, _, finish1) = pending.remove(0)
    finish1(Ok(obj([])))
    t.frame()
    assert_eq(calls.length(), 2, msg="\{at}: coalesced cherry-pick dispatched")
    let body2 = calls[1].1.stringify()
    assert_false(body2.contains("claude-opus-5-5"), msg="\{at}: Opus 5.5 re-enabled in \{body2}")
    assert_true(body2.contains("claude-sonnet-5") && body2.contains("claude-haiku-5"), msg="\{at}: remaining two disabled in \{body2}")
    let (_, _, finish2) = pending.remove(0)
    finish2(Ok(obj([])))
    t.frame()
    // Click 全选 -> re-enables all 3 models, then test rollback on failure.
    t.click(Button, label="全选")
    t.frame()
    assert_eq(t.get(Checkbox, label="启用 Sonnet 5").check, Some(@view.Check::On))
    assert_eq(t.get(Checkbox, label="启用 Haiku 5").check, Some(@view.Check::On))
    let (_, _, finish3) = pending.remove(0)
    finish3(Err(obj([("message", str("boom"))])))
    t.frame()
    // Rolled back to server state (only Opus 5.5 enabled).
    assert_eq(t.get(Checkbox, label="启用 Opus 5.5").check, Some(@view.Check::On))
    assert_eq(t.get(Checkbox, label="启用 Sonnet 5").check, Some(@view.Check::Off))
    assert_eq(t.get(Checkbox, label="启用 Haiku 5").check, Some(@view.Check::Off))
    assert_eq(t.audit(), [], msg="\{at}: final audit")
  }
}

///|
test "older station without profileDisabledModels disables model checkboxes and shows update note" {
  let calls : Array[(String, Json)] = []
  let t = setting_tester(Profile("ws1/st1", "cc"), 1280.0, over=fn(s) {
    fn strip_cap(v : Json) -> Json {
      match v {
        Object(o) => {
          let p = o.copy()
          for k, x in o {
            p[k] = strip_cap(x)
          }
          p.remove("profileDisabledModels")
          Json::object(p)
        }
        Array(a) => Json::array(a.map(strip_cap))
        _ => v
      }
    }
    {
      ..s,
      topic_read: fn(name, params) {
        let v = s.topic(name, params).get().snapshot()
        match v.value {
          Some(x) => { ..v, value: Some(strip_cap(x)) }
          None => v
        }
      },
      call: fn(name, params, done) {
        calls.push((name, params))
        done(Ok(obj([])))
      },
    }
  })
  scrolled_to(t, 1280.0, "可用模型")
  t.tap_text("可用模型")
  t.run_for(@motion.presence_in_ms)
  assert_true(t.find("更新此 station 后可按账号启用或禁用模型") is Some(_), msg="update-station note shown")
  assert_true(t.query(Button, label="全选") is None, msg="select-all hidden on older station")
  assert_true(t.query(Button, label="全不选") is None, msg="deselect-all hidden on older station")
  assert_true(t.get(Checkbox, label="启用 Sonnet 5").disabled, msg="checkbox disabled on older station")
  t.click(Checkbox, label="启用 Sonnet 5")
  t.frame()
  assert_eq(calls.length(), 0, msg="clicking disabled checkbox on older station sends no call")
  assert_eq(t.audit(), [])
}

///|
test "profile detail keeps the header as it was and shows 所在 station read-only when the profile cannot move" {
  // Single-station unshared API key profile (no online target station to move to): the header carries no station
  // tag or label, and Settings still says where it is as a read-only row without the move note.
  for (w, platform) in [(390.0, 2), (1280.0, 0)] {
    let t = setting_tester(Profile("ws1/st1", "k2"), w, platform~, h=2400.0)
    let at = "\{w} platform \{platform}"
    assert_true(t.find("所属 station：") is None, msg="\{at}: header has no station label")
    assert_true(t.find("所在 station") is Some(_), msg="\{at}: settings keeps 所在 station row")
    assert_true(t.words().iter().any(fn(x) { x.0 == "Willow" }), msg="\{at}: settings row names the station")
    assert_true(t.find("将此账号迁移到其他 station") is None, msg="\{at}: unmovable profile omits move note")
    assert_true(t.query(Button, label="所在 station") is None, msg="\{at}: unmovable row is not a button")
    assert_eq(t.first_line_faults(), [], msg="\{at}: first_line_faults")
    assert_eq(t.line_start_faults(), [], msg="\{at}: line_start_faults")
    assert_eq(t.audit(), [], msg="\{at}: audit")
  }
}

///|
test "profileWithheld station manages all full workspaces in the disable modal and toggles withheld per workspace" {
  let calls : Array[(String, Json)] = []
  let t = setting_tester(Profile("ws1/st1", "cc"), 1280.0, h=2400.0, mode="settings-profile-workspaces", over=fn(s) {
    {
      ..s,
      call: fn(name, params, done) {
        calls.push((name, params))
        (s.call)(name, params, done)
      },
    }
  })
  assert_true(t.find("可用 workspace") is Some(_), msg="available workspaces row shown in settings")
  assert_true(t.find("全部") is Some(_), msg="summary shows all when every workspace is enabled")
  assert_true(t.find("对此 workspace 停用") is None, msg="no disabledHere pill while enabled")
  assert_true(t.query(Switch, label="星火工作室") is None, msg="duplicate bottom workspace section is removed on profileWithheld stations")
  // Open disable management modal from the settings row.
  t.tap_text("可用 workspace")
  presented_in(t)
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::On), msg="home workspace starts enabled")
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::On), msg="joined workspace starts enabled")
  assert_true(t.find("当前 workspace") is Some(_), msg="current workspace tag shown")
  // Turn off home workspace ws1
  t.click(Switch, label="星火工作室")
  t.frame()
  assert_eq(calls.length(), 1)
  assert_eq(calls[0].0, "profile.put")
  assert_eq(field(field(Some(calls[0].1), "input"), "withheld"), Some(Json::array([Json::string("ws1")])))
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::Off), msg="home workspace toggled off")
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::On), msg="joined workspace unaffected")
  // Turn home workspace ws1 back on
  t.click(Switch, label="星火工作室")
  t.frame()
  assert_eq(calls.length(), 2)
  assert_eq(field(field(Some(calls[1].1), "input"), "withheld"), Some(Json::array([])))
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::On), msg="home workspace re-enabled")
  t.click(Button, label="完成")
  t.run_for(@motion.presence_out_ms)
  assert_true(t.find("对此 workspace 停用") is None, msg="disabledHere pill cleared")
  assert_eq(t.audit(), [])
}

///|
test "borrowed profile has no workspace switches or available workspaces row" {
  let t = setting_tester(Profile("ws1/st1", "bx"), 1280.0, h=2400.0, mode="settings-profile-copy-workspaces")
  assert_true(t.find("可用 workspace") is None)
  assert_true(t.find("Workspace") is None)
  assert_true(t.find("星火工作室") is None)
  assert_true(t.find("个人") is None)
  assert_eq(t.audit(), [])
}

///|
test "a withheld home workspace keeps its modal row when the other workspace only runs tasks" {
  let t = setting_tester(Profile("ws1/st1", "cc"), 1280.0, h=2400.0, mode="settings-profile-workspaces-off-home-only")
  assert_true(t.find("对此 workspace 停用") is Some(_))
  assert_true(t.find("可用 workspace") is Some(_))
  t.tap_text("可用 workspace")
  presented_in(t)
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::Off))
  assert_true(t.query(Switch, label="个人") is None)
  t.click(Switch, label="星火工作室")
  t.frame()
  t.click(Button, label="完成")
  t.run_for(@motion.presence_out_ms)
  assert_true(t.find("对此 workspace 停用") is None)
  assert_true(t.find("可用 workspace") is None)
  assert_eq(t.audit(), [])
}

///|
test "workspace switches and global disable stay synchronized in the disable management modal" {
  let calls : Array[(String, Json)] = []
  let t = setting_tester(Profile("ws1/st1", "cc"), 1280.0, h=2400.0, mode="settings-profile-workspaces", over=fn(s) {
    {
      ..s,
      call: fn(name, params, done) {
        calls.push((name, params))
        (s.call)(name, params, done)
      },
    }
  })
  t.tap_text("可用 workspace")
  presented_in(t)
  // Turning off the first workspace withholds it only.
  t.click(Switch, label="星火工作室")
  t.frame()
  assert_eq(calls.length(), 1)
  assert_eq(field(field(Some(calls[0].1), "input"), "withheld"), Some(Json::array([Json::string("ws1")])))
  assert_eq(field(field(Some(calls[0].1), "input"), "enabled"), None)
  // Turning off the last remaining workspace collapses to global disable (enabled: false, withheld: []).
  t.click(Switch, label="个人")
  t.frame()
  assert_eq(calls.length(), 2)
  assert_eq(field(field(Some(calls[1].1), "input"), "enabled"), Some(Json::boolean(false)))
  assert_eq(field(field(Some(calls[1].1), "input"), "withheld"), Some(Json::array([])))
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::Off))
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::Off))
  assert_false(t.get(Button, label="全部启用").disabled, msg="enable-all button enabled when disabled")
  assert_true(t.get(Button, label="全部停用").disabled, msg="disable-all button disabled when already disabled")
  // Turning on one workspace from global disable enables only that workspace.
  t.click(Switch, label="星火工作室")
  t.frame()
  assert_eq(calls.length(), 3)
  assert_eq(field(field(Some(calls[2].1), "input"), "enabled"), Some(Json::boolean(true)))
  assert_eq(field(field(Some(calls[2].1), "input"), "withheld"), Some(Json::array([Json::string("ws2")])))
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::On))
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::Off))
  assert_false(t.get(Button, label="全部启用").disabled)
  assert_false(t.get(Button, label="全部停用").disabled)
  t.click(Button, label="完成")
  t.run_for(@motion.presence_out_ms)
  assert_true(t.find("对此 workspace 停用") is None)
  assert_eq(t.audit(), [])
}

///|
test "multi-workspace profile menu opens disable management modal with bulk disable confirm and enable all" {
  let calls : Array[(String, Json)] = []
  let t = setting_tester(Profile("ws1/st1", "cc"), 1280.0, h=2400.0, mode="settings-profile-workspaces", over=fn(s) {
    {
      ..s,
      call: fn(name, params, done) {
        calls.push((name, params))
        (s.call)(name, params, done)
      },
    }
  })
  // 1. Header overflow menu has a single "管理启停" item instead of bare "停用".
  t.click(Button, label="更多")
  presented_in(t)
  assert_true(t.query(MenuItem, label="管理启停") is Some(_))
  assert_true(t.query(MenuItem, label="停用") is None, msg="ambiguous bare Disable item is replaced")
  t.click(MenuItem, label="管理启停")
  presented_in(t)
  // 2. Disable all opens a confirm listing all affected workspaces.
  t.click(Button, label="全部停用")
  presented_in(t)
  assert_true(t.find("星火工作室、个人") is Some(_), msg="confirm lists affected workspaces")
  let confirms = t.all(Button, label="全部停用")
  let (cx, cy, cw, ch) = confirms[confirms.length() - 1].rect
  t.tap(cx + cw / 2.0, cy + ch / 2.0)
  t.run_for(@motion.presence_out_ms)
  assert_eq(calls.length(), 1)
  assert_eq(field(field(Some(calls[0].1), "input"), "enabled"), Some(Json::boolean(false)))
  assert_eq(field(field(Some(calls[0].1), "input"), "withheld"), Some(Json::array([])))
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::Off))
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::Off))
  // 3. Enable all restores every workspace in one request.
  t.click(Button, label="全部启用")
  t.frame()
  assert_eq(calls.length(), 2)
  assert_eq(field(field(Some(calls[1].1), "input"), "enabled"), Some(Json::boolean(true)))
  assert_eq(field(field(Some(calls[1].1), "input"), "withheld"), Some(Json::array([])))
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::On))
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::On))
  assert_eq(t.audit(), [])
}

///|
test "disable management modal supports rapid consecutive toggles of different switches while requests are in flight" {
  let srv_enabled = @signals.signal(true)
  let srv_withheld : @signals.Signal[Array[String]] = @signals.signal([])
  let in_flight_doing = @signals.signal(false)
  let pending : Array[(Json, (Result[Json, Json]) -> Unit)] = []
  let sent_inputs : Array[Json] = []
  let memberships_three : Json = {
    "manages": true,
    "workspaces": [
      { "workspace": "ws1", "name": "星火工作室", "home": true, "mode": "full" },
      { "workspace": "", "name": "个人", "home": false },
      { "workspace": "", "name": "实验室", "home": false },
    ],
    "stationWorkspaces": [
      { "workspace": "ws1", "name": "星火工作室", "home": true, "mode": "full" },
      { "workspace": "ws2", "name": "个人", "home": false, "mode": "full" },
      { "workspace": "ws3", "name": "实验室", "home": false, "mode": "full" },
    ],
  }
  fn patch_cc(v : Json, en : Bool, wh : Array[String]) -> Json {
    match v {
      Object(o) if o.get("id") == Some(Json::string("cc")) && o.contains("available") => {
        let p = o.copy()
        p["enabled"] = Json::boolean(en)
        p["checkTone"] = Json::string(if en { "green" } else { "neutral" })
        p["checkText"] = Json::string(if en { "可用" } else { "已停用" })
        if en && wh.length() > 0 {
          p["withheld"] = Json::array(wh.map(Json::string))
        } else {
          p.remove("withheld")
        }
        p["serves"] = Json::boolean(en && !wh.contains("ws1"))
        Json::object(p)
      }
      Object(o) => {
        let p = o.copy()
        for k, x in o {
          p[k] = patch_cc(x, en, wh)
        }
        Json::object(p)
      }
      Array(a) => Json::array(a.map(fn(x) { patch_cc(x, en, wh) }))
      _ => v
    }
  }
  fn finish_next(ok : Bool) -> Unit {
    let (params, done) = pending.remove(0)
    in_flight_doing.set(pending.length() > 0)
    if ok {
      let input = field(Some(params), "input")
      let next_en = if has(input, "enabled") { flag(input, "enabled") } else { @signals.untracked(fn() { srv_enabled.get() }) }
      let next_wh = if !next_en {
        []
      } else if field(input, "withheld") is Some(Array(_)) {
        strings(input, "withheld")
      } else {
        @signals.untracked(fn() { srv_withheld.get() })
      }
      srv_enabled.set(next_en)
      srv_withheld.set(next_wh)
      done(Ok(obj([])))
    } else {
      done(Err(obj([("message", Json::string("network failed"))])))
    }
    in_flight_doing.set(pending.length() > 0)
  }
  let t = setting_tester(Profile("ws1/st1", "cc"), 1280.0, h=2400.0, mode="settings-profile-workspaces", over=fn(s) {
    {
      ..s,
      topic_read: fn(name, params) {
        if name == "memberships" {
          return { value: Some(memberships_three), version: 1, error: None }
        }
        if name == "doing" {
          let list : Array[Json] = if in_flight_doing.get() {
            [{ "call": "profile.put", "params": { "station": "ws1/st1", "id": "cc" } }]
          } else {
            []
          }
          return { value: Some({ "doing": Json::array(list) }), version: 1, error: None }
        }
        let r = s.topic(name, params).get().snapshot()
        let en = srv_enabled.get()
        let wh = srv_withheld.get()
        { ..r, value: r.value.map(fn(v) { patch_cc(v, en, wh) }) }
      },
      call: fn(name, params, done) {
        if name == "profile.put" {
          sent_inputs.push(field(Some(params), "input").unwrap_or(obj([])))
          pending.push((params, done))
          in_flight_doing.set(true)
        } else {
          (s.call)(name, params, done)
        }
      },
    }
  })
  t.tap_text("可用 workspace")
  presented_in(t)
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::On))
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::On))
  assert_eq(t.get(Switch, label="实验室").check, Some(@view.Check::On))

  // 1. Toggle ws1 OFF -> Req 1 in flight, all other switches remain enabled & interactive (no loading lock).
  t.click(Switch, label="星火工作室")
  t.frame()
  assert_eq(sent_inputs.length(), 1)
  assert_eq(field(Some(sent_inputs[0]), "withheld"), Some(Json::array([Json::string("ws1")])))
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::Off))
  assert_false(t.get(Switch, label="星火工作室").disabled, msg="toggled switch stays interactive")
  assert_false(t.get(Switch, label="个人").disabled, msg="other switch must not be blocked by loading")
  assert_false(t.get(Switch, label="实验室").disabled, msg="third switch must not be blocked by loading")

  // 2. While Req 1 is STILL in flight, rapidly toggle ws2 OFF then ws3 OFF.
  t.click(Switch, label="个人")
  t.frame()
  assert_eq(sent_inputs.length(), 1, msg="queued while Req 1 is in flight (no overlapping RPC)")
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::Off))
  assert_eq(t.get(Switch, label="实验室").check, Some(@view.Check::On))
  t.click(Switch, label="实验室")
  t.frame()
  assert_eq(sent_inputs.length(), 1, msg="still serialized behind Req 1")
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::Off))
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::Off))
  assert_eq(t.get(Switch, label="实验室").check, Some(@view.Check::Off))
  assert_false(t.get(Button, label="全部启用").disabled, msg="optimistic collapse enables enable-all immediately")
  assert_true(t.get(Button, label="全部停用").disabled, msg="optimistic collapse disables disable-all immediately")

  // 3. Req 1 returns (server only has ws1 withheld): ws2 & ws3 must NOT flicker back on, and Req 2 coalesces ws2+ws3 -> global disable.
  finish_next(true)
  t.frame()
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::Off))
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::Off), msg="ws2 must not flicker back on when Req 1 resolves")
  assert_eq(t.get(Switch, label="实验室").check, Some(@view.Check::Off), msg="ws3 must not flicker back on when Req 1 resolves")
  assert_eq(sent_inputs.length(), 2, msg="coalesced follow-up dispatched once Req 1 settled")
  assert_eq(field(Some(sent_inputs[1]), "enabled"), Some(Json::boolean(false)))
  assert_eq(field(Some(sent_inputs[1]), "withheld"), Some(Json::array([])))
  finish_next(true)
  t.frame()
  assert_eq(pending.length(), 0)
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::Off))
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::Off))
  assert_eq(t.get(Switch, label="实验室").check, Some(@view.Check::Off))

  // 4. From globally disabled, rapidly turn ON ws1 then ws2 while Req 3 is in flight.
  t.click(Switch, label="星火工作室")
  t.frame()
  assert_eq(sent_inputs.length(), 3)
  assert_eq(field(Some(sent_inputs[2]), "enabled"), Some(Json::boolean(true)))
  assert_eq(field(Some(sent_inputs[2]), "withheld"), Some(Json::array([Json::string("ws2"), Json::string("ws3")])))
  t.click(Switch, label="个人")
  t.frame()
  assert_eq(sent_inputs.length(), 3)
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::On))
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::On))
  assert_eq(t.get(Switch, label="实验室").check, Some(@view.Check::Off))
  finish_next(true)
  t.frame()
  assert_eq(sent_inputs.length(), 4)
  assert_eq(field(Some(sent_inputs[3]), "enabled"), None, msg="profile is already enabled after Req 3, so Req 4 sends withheld only")
  assert_eq(field(Some(sent_inputs[3]), "withheld"), Some(Json::array([Json::string("ws3")])))
  finish_next(true)
  t.frame()
  assert_eq(pending.length(), 0)

  // 5. Toggle ws3 ON -> OFF -> ON while Req 5 is in flight: final desired equals Req 5, so no redundant Req 6.
  t.click(Switch, label="实验室")
  t.frame()
  assert_eq(sent_inputs.length(), 5)
  assert_eq(field(Some(sent_inputs[4]), "withheld"), Some(Json::array([])))
  t.click(Switch, label="实验室")
  t.frame()
  t.click(Switch, label="实验室")
  t.frame()
  finish_next(true)
  t.frame()
  assert_eq(sent_inputs.length(), 5, msg="no redundant request when desired matches confirmed state")
  assert_eq(pending.length(), 0)

  // 6. Failure rolls back optimistic switches to confirmed server state and unlocks queue.
  t.click(Switch, label="星火工作室")
  t.frame()
  t.click(Switch, label="个人")
  t.frame()
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::Off))
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::Off))
  assert_eq(sent_inputs.length(), 6)
  finish_next(false)
  t.frame()
  assert_eq(pending.length(), 0)
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::On), msg="rolls back to confirmed server state on error")
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::On), msg="queued switch also rolls back on error")
  assert_eq(t.audit(), [])
}

///|
test "non-manager profile overflow menu hides bare disable and enable items" {
  let memberships_member : Json = { "manages": false, "loading": false, "canJoin": false, "workspaces": [] }
  fn as_member(v : Json) -> Json {
    match v {
      Object(o) if o.contains("role") && o.get("role") == Some(Json::string("owner")) => {
        let p = o.copy()
        p["role"] = Json::string("member")
        Json::object(p)
      }
      _ => v
    }
  }
  let t = setting_tester(Profile("ws1/st1", "cc"), 1280.0, h=2400.0, mode="settings-profile-workspaces", over=fn(s) {
    {
      ..s,
      topic_read: fn(name, params) {
        if name == "memberships" {
          return { value: Some(memberships_member), version: 1, error: None }
        }
        let r = s.topic(name, params).get().snapshot()
        if name == "workspace" {
          { ..r, value: r.value.map(as_member) }
        } else {
          r
        }
      },
    }
  })
  assert_true(t.find("可用 workspace") is None, msg="non-manager does not see available workspaces row")
  t.click(Button, label="更多")
  presented_in(t)
  assert_true(t.query(MenuItem, label="管理启停") is None, msg="non-manager cannot open disable management")
  assert_true(t.query(MenuItem, label="停用") is None, msg="non-manager cannot see bare Disable fallback")
  assert_true(t.query(MenuItem, label="启用") is None, msg="non-manager cannot see bare Enable fallback")
  assert_eq(t.audit(), [])
}

///|
test "legacy station without profileWithheld keeps workspace switches reflecting workspaces while disabled" {
  let srv_ws : @signals.Signal[Array[String]] = @signals.signal([])
  let sent_inputs : Array[Json] = []
  let memberships_legacy : Json = {
    "manages": true,
    "workspaces": [
      { "workspace": "ws1", "name": "星火工作室", "home": true, "mode": "full" },
      { "workspace": "", "name": "个人", "home": false },
    ],
    "stationWorkspaces": [
      { "workspace": "ws1", "name": "星火工作室", "home": true, "mode": "full" },
      { "workspace": "ws2", "name": "个人", "home": false, "mode": "full" },
    ],
  }
  fn patch_legacy(v : Json, ws_list : Array[String]) -> Json {
    match v {
      Object(o) => {
        let p = o.copy()
        if o.contains("profileWithheld") {
          p["profileWithheld"] = Json::boolean(false)
        }
        if o.get("id") == Some(Json::string("cc")) && o.contains("available") {
          p["enabled"] = Json::boolean(false)
          p["checkTone"] = Json::string("neutral")
          p["checkText"] = Json::string("已停用")
          p["workspaces"] = Json::array(ws_list.map(Json::string))
          p.remove("withheld")
        }
        for k, x in o {
          if k != "profileWithheld" && k != "enabled" && k != "workspaces" {
            p[k] = patch_legacy(x, ws_list)
          }
        }
        Json::object(p)
      }
      Array(a) => Json::array(a.map(fn(x) { patch_legacy(x, ws_list) }))
      _ => v
    }
  }
  let t = setting_tester(Profile("ws1/st1", "cc"), 1280.0, h=2400.0, mode="settings-profile-workspaces", over=fn(s) {
    {
      ..s,
      topic_read: fn(name, params) {
        if name == "memberships" {
          return { value: Some(memberships_legacy), version: 1, error: None }
        }
        let r = s.topic(name, params).get().snapshot()
        let ws_list = srv_ws.get()
        { ..r, value: r.value.map(fn(v) { patch_legacy(v, ws_list) }) }
      },
      call: fn(name, params, done) {
        if name == "profile.put" {
          let input = field(Some(params), "input").unwrap_or(obj([]))
          sent_inputs.push(input)
          srv_ws.set(strings(Some(input), "workspaces"))
          done(Ok(obj([])))
        } else {
          (s.call)(name, params, done)
        }
      },
    }
  })
  assert_true(t.find("可用 workspace") is None, msg="legacy station keeps bottom Workspace section")
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::Off))
  // Tapping the legacy switch while globally disabled updates workspaces and reflects On (not stuck Off).
  t.click(Switch, label="个人")
  t.frame()
  assert_eq(sent_inputs.length(), 1)
  assert_eq(field(Some(sent_inputs[0]), "workspaces"), Some(Json::array([Json::string("ws2")])))
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::On), msg="legacy switch turns on even while profile is globally disabled")
  // Tapping again turns it back off.
  t.click(Switch, label="个人")
  t.frame()
  assert_eq(sent_inputs.length(), 2)
  assert_eq(field(Some(sent_inputs[1]), "workspaces"), Some(Json::array([])))
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::Off))
  assert_eq(t.audit(), [])
}

///|
test "disable modal keeps optimistic switch state after put succeeds until SSE overview catches up" {
  let srv_enabled = @signals.signal(true)
  let srv_withheld : @signals.Signal[Array[String]] = @signals.signal([])
  let sent_inputs : Array[Json] = []
  let memberships_two : Json = {
    "manages": true,
    "workspaces": [
      { "workspace": "ws1", "name": "星火工作室", "home": true, "mode": "full" },
      { "workspace": "", "name": "个人", "home": false },
    ],
    "stationWorkspaces": [
      { "workspace": "ws1", "name": "星火工作室", "home": true, "mode": "full" },
      { "workspace": "ws2", "name": "个人", "home": false, "mode": "full" },
    ],
  }
  fn patch_cc(v : Json, en : Bool, wh : Array[String]) -> Json {
    match v {
      Object(o) if o.get("id") == Some(Json::string("cc")) && o.contains("available") => {
        let p = o.copy()
        p["enabled"] = Json::boolean(en)
        p["checkTone"] = Json::string(if en { "green" } else { "neutral" })
        p["checkText"] = Json::string(if en { "可用" } else { "已停用" })
        if en && wh.length() > 0 {
          p["withheld"] = Json::array(wh.map(Json::string))
        } else {
          p.remove("withheld")
        }
        p["serves"] = Json::boolean(en && !wh.contains("ws1"))
        Json::object(p)
      }
      Object(o) => {
        let p = o.copy()
        for k, x in o {
          p[k] = patch_cc(x, en, wh)
        }
        Json::object(p)
      }
      Array(a) => Json::array(a.map(fn(x) { patch_cc(x, en, wh) }))
      _ => v
    }
  }
  let srv_ver = @signals.signal(1)
  let t = setting_tester(Profile("ws1/st1", "cc"), 1280.0, h=2400.0, mode="settings-profile-workspaces", over=fn(s) {
    {
      ..s,
      topic_read: fn(name, params) {
        if name == "memberships" {
          return { value: Some(memberships_two), version: 1, error: None }
        }
        let r = s.topic(name, params).get().snapshot()
        let en = srv_enabled.get()
        let wh = srv_withheld.get()
        { ..r, version: r.version + srv_ver.get(), value: r.value.map(fn(v) { patch_cc(v, en, wh) }) }
      },
      call: fn(name, params, done) {
        if name == "profile.put" {
          sent_inputs.push(field(Some(params), "input").unwrap_or(obj([])))
          // Pion returns `{id, profile}` without mutating overview immediately; SSE arrives later.
          done(Ok({ "id": "cc", "profile": { "id": "cc" } }))
        } else {
          (s.call)(name, params, done)
        }
      },
    }
  })
  t.tap_text("可用 workspace")
  presented_in(t)
  // 1. Toggle ws1 OFF -> Pion returns Ok immediately, overview has NOT updated yet. Switch must NOT flick back On.
  t.click(Switch, label="星火工作室")
  t.frame()
  assert_eq(sent_inputs.length(), 1)
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::Off), msg="switch stays Off while awaiting SSE overview")
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::On))

  // 2. Toggle ws2 OFF before SSE arrives -> collapses to global disable using awaiting state (not stale overview).
  t.click(Switch, label="个人")
  t.frame()
  assert_eq(sent_inputs.length(), 2)
  assert_eq(field(Some(sent_inputs[1]), "enabled"), Some(Json::boolean(false)))
  assert_eq(field(Some(sent_inputs[1]), "withheld"), Some(Json::array([])))
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::Off))
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::Off))

  // 3. Re-enable ws1 BEFORE SSE arrives -> sends enabled: true because awaiting state is disabled.
  t.click(Switch, label="星火工作室")
  t.frame()
  assert_eq(sent_inputs.length(), 3)
  assert_eq(field(Some(sent_inputs[2]), "enabled"), Some(Json::boolean(true)))
  assert_eq(field(Some(sent_inputs[2]), "withheld"), Some(Json::array([Json::string("ws2")])))
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::On))
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::Off))

  // 4. Fail open on coalesced remote SSE: another device disables the profile so overview never matches
  //    our sent `{enabled: true, withheld: ["ws2"]}`. The next overview update clears `awaiting` immediately.
  srv_enabled.set(false)
  srv_withheld.set([])
  srv_ver.set(2)
  t.frame()
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::Off), msg="coalesced remote SSE clears awaiting and applies")
  assert_eq(t.get(Switch, label="个人").check, Some(@view.Check::Off))

  // 5. Fail open when a workspace leaves and `profilesView` filters it out: overview version advances even
  //    though the profile's `(enabled, withheld)` matches the pre-put snapshot, clearing `awaiting`.
  srv_enabled.set(true)
  srv_withheld.set([])
  srv_ver.set(3)
  t.frame()
  t.click(Switch, label="星火工作室")
  t.frame()
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::Off), msg="holds optimistic Off until next overview arrives")
  srv_ver.set(4)
  t.frame()
  assert_eq(t.get(Switch, label="星火工作室").check, Some(@view.Check::On), msg="next overview update clears awaiting even if filtered profile state matches pre-put snapshot")
  assert_eq(t.audit(), [])
}

///|
test "modern and legacy profile editors toggle peer workspace via stationWorkspaces even when cloud display workspaces omit peer id and mode" {
  // 1) Modern profileWithheld editor: toggle peer workspace ws2 off -> withheld: ["ws2"].
  let modern_calls : Array[(String, Json)] = []
  let tm = setting_tester(Profile("ws1/st1", "cc"), 1280.0, h=2400.0, mode="settings-profile-workspaces", over=fn(s) {
    {
      ..s,
      call: fn(name, params, done) {
        modern_calls.push((name, params))
        (s.call)(name, params, done)
      },
    }
  })
  tm.tap_text("可用 workspace")
  presented_in(tm)
  assert_eq(tm.get(Switch, label="星火工作室").check, Some(@view.Check::On), msg="modern home switch starts on")
  assert_eq(tm.get(Switch, label="个人").check, Some(@view.Check::On), msg="modern peer switch starts on despite minimal cloud workspaces")
  tm.click(Switch, label="个人")
  tm.frame()
  assert_eq(modern_calls.length(), 1)
  assert_eq(modern_calls[0].0, "profile.put")
  assert_eq(field(field(Some(modern_calls[0].1), "input"), "withheld"), Some(Json::array([Json::string("ws2")])))
  assert_eq(tm.get(Switch, label="个人").check, Some(@view.Check::Off), msg="modern peer switch toggled off")
  assert_eq(tm.audit(), [])

  // 2) Legacy editor (no profileWithheld): joined peer workspace ws2 (already enabled on cc) still appears and can be turned off via input.workspaces.
  let legacy_calls : Array[(String, Json)] = []
  let tl = setting_tester(Profile("ws1/st1", "cc"), 1280.0, h=2400.0, over=fn(s) {
    {
      ..s,
      call: fn(name, params, done) {
        legacy_calls.push((name, params))
        done(Ok(obj([])))
      },
    }
  })
  assert_eq(tl.get(Switch, label="个人").check, Some(@view.Check::On), msg="legacy joined peer switch shown from stationWorkspaces")
  tl.click(Switch, label="个人")
  tl.frame()
  assert_eq(legacy_calls.length(), 1)
  assert_eq(legacy_calls[0].0, "profile.put")
  assert_eq(field(field(Some(legacy_calls[0].1), "input"), "workspaces"), Some(Json::array([])))
  assert_eq(tl.audit(), [])

  // 3) Display-only memberships without stationWorkspaces never masquerade as editable peer switches.
  let td = setting_tester(Profile("ws1/st1", "cc"), 1280.0, h=2400.0, mode="settings-profile-workspaces", over=fn(base) {
    {
      ..base,
      topic_read: fn(name, params) {
        if name == "memberships" {
          {
            value: Some({
              "manages": true,
              "loading": false,
              "canJoin": true,
              "workspaces": [
                { "workspace": "ws1", "name": "星火工作室", "home": true, "here": true, "mode": "full" },
                { "workspace": "", "name": "个人", "home": false, "here": false },
              ],
            }),
            error: None,
            version: 1,
          }
        } else {
          base.topic(name, params).get().snapshot()
        }
      },
    }
  })
  assert_true(td.find("可用 workspace") is None, msg="display-only rows without stationWorkspaces do not show available workspaces row")
  assert_true(td.query(Switch, label="个人") is None, msg="display-only rows without stationWorkspaces do not render peer switch")
  assert_eq(td.audit(), [])
}
