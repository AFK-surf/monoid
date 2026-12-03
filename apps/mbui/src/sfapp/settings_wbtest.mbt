// The settings' pages (src/sfapp/settings) over the made-up ones (settings/fixture.mbt), as the app shows them.

///|
/// The app over the settings' fixture, a page of them open (by its name, @settings.route_of); `shows`: a fixture mode
/// of the settings' (MBUI_FIXTURE=settings-…) whose page this is, as it sets its fixture up (a step of a flow).
fn settings_tester(
  page : String,
  mode? : String = "settings",
  shows? : String = "",
  platform? : Int = 0,
  w? : Double = 390.0,
  h? : Double = 844.0,
) -> @ui.Tester {
  new_run()
  if shows != "" {
    @settings.fixture_page(shows) |> ignore
  }
  let src = fixture(mode)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h~, platform~)
  open_setting(page)
  // the pages opened slide in from the frame that takes them
  t.draw()
  t.run_for(@ui.move_most_ms)
  t
}

///|
test "settings from Home come in from the right and go back to the right" {
  new_run()
  let src = fixture("settings")
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=844.0)
  t.draw()
  // The gear is at Home's right edge. Once the core has said what the settings show, they come from that side.
  open_setting("home")
  t.draw()
  t.draw()
  let end = @ui.nav_rest()
  assert_true(end - t.time() <= @ui.move_most_ms)
  // from a page's width to the right of where they stand, leftwards
  let x0 = t.find("lin@example.com").unwrap().0
  t.run_for(end - @ui.move_most_ms / 2.0 - t.time())
  let x1 = t.find("lin@example.com").unwrap().0
  t.run_for(end - t.time())
  let x = t.find("lin@example.com").unwrap().0
  assert_eq((x0 - x).round(), 390.0)
  assert_true(x0 > x1 && x1 > x)
  // a page opened inside settings comes from the right as any does
  t.tap_text("lin@example.com")
  nav_rested(t)
  t.back()
  nav_rested(t)
  // back to the list: out to the right again
  t.back()
  t.draw()
  let end = @ui.nav_rest()
  t.run_for(end - @ui.move_most_ms / 2.0 - t.time())
  assert_true(t.find("lin@example.com").unwrap().0 > x + 195.0)
  t.run_for(end - t.time())
  assert_true(t.find("lin@example.com") is None)
}

///|
test "settings opened by Home's gear follow the system's back gesture to the right" {
  let t = tester("settings")
  let (gx, gy, gw, gh) = t.query(Button, label="设置").unwrap().rect
  t.tap(gx + gw / 2.0, gy + gh / 2.0)
  t.run_for(@ui.move_most_ms)
  let x = t.find("lin@example.com").unwrap().0
  t.back_gesture(195.0, true)
  let during = t.find("lin@example.com").unwrap().0
  assert_true(during > x && during < x + 390.0)
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("lin@example.com") is None)
}

///|
test "settings from another place come from its gear at the bar's right edge and return right" {
  for place in ["stations", "usage"] {
    let t = tester("settings")
    assert_true(@sfbase.go_place(place), msg=place)
    t.run_for(switch_fade_ms)
    let (gx, gy, gw, gh) = t.query(Button, label="设置").unwrap().rect
    // the gear right of the place's name, at the bar's right edge as Home's is
    let tx = bar_title_x(t, place_label(place))
    assert_true(tx < gx && gx + gw <= 390.0 && gx + gw >= 390.0 - 16.0 - 1.0, msg="\{place}: \{tx}, \{gx}")
    t.tap(gx + gw / 2.0, gy + gh / 2.0)
    t.draw()
    t.draw()
    let x0 = t.find("lin@example.com").unwrap().0
    t.run_for(@ui.move_most_ms)
    let x = t.find("lin@example.com").unwrap().0
    assert_eq((x0 - x).round(), 390.0, msg=place)
    t.back()
    t.draw()
    t.run_for(@ui.move_ms(390.0) / 2.0)
    assert_true(t.find("lin@example.com").unwrap().0 > x + 195.0, msg=place)
  }
}

///|
test "settings: the account, the workspace's rows and how each stands, this device's" {
  let t = settings_tester("home")
  assert_true(t.find("设置") is Some(_))
  assert_true(t.find("lin@example.com") is Some(_))
  // the workspace's card: its name, the viewer's role and its people (3 members, an email added and an invitation out)
  assert_true(t.find("星火工作室") is Some(_))
  assert_true(t.find("Owner · 3 人 · 2 人待加入") is Some(_))
  assert_true(t.find("1/2 在线") is Some(_))
  // this device's, under the first screen since a card's rows are their words 24 in (2026-11-04): scrolled to, and back
  t.wheel(195.0, 422.0, 3000.0)
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("外观") is Some(_))
  t.wheel(195.0, 422.0, -3000.0)
  t.run_for(@ui.move_most_ms)
  // a tap on the account's card: the account
  t.tap_text("lin@example.com")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("lin@example.com · Google 账号") is Some(_))
  assert_true(t.find("Chrome · macOS") is Some(_))
  // the bottom bar going out of the way, on its own springs and glides, to where it rests
  t.run_for(bar.rest() - t.time())
  // the last tap's ripple shown whole, its way in and out
  t.run_for(@motion.ripple_tap_ms)
  t.assert_idle()
}

///|
/// How late a phone's core gives each topic's first value, in the test below (round_trip): well after a page has slid
/// in (@ui.move_most_ms).
let core_late_ms : Double = 600.0

///|
test "settings: the vault's row there before the core has said how it stands, the page under it not moved when it does" {
  new_run()
  // a phone's core: each topic's first value a while late (the lock's read on Home already, the vaults' first by
  // settings)
  let src = round_trip(fixture("settings"), core_late_ms)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=1600.0)
  t.draw()
  // Home, its topics one after another (the accounts, the workspaces, the workspace's)
  t.run_for(core_late_ms * 5.0)
  open_setting("home")
  t.draw()
  t.run_for(@ui.move_most_ms)
  // in, the core yet to answer: the rows there, their words not yet
  assert_true(t.find("1/2 在线") is None)
  assert_true(t.find("安全") is Some(_))
  assert_true(t.find("密钥") is Some(_))
  let at = t.find("外观").unwrap()
  // answered (the workspace's view, then what its stations say): what each says, nothing under them moved
  t.run_for(core_late_ms * 3.0)
  t.draw()
  assert_true(t.find("1/2 在线") is Some(_))
  assert_true(t.find("1 个待批准") is Some(_))
  assert_eq(t.find("外观").unwrap(), at)
}

///|
test "settings: 关于 says the build, as Android's versionName (0.1.<build>), its page the app's name before it; the line alone where the host has none" {
  for case in [(4566, "0.1.4566"), (0, "0.1")] {
    new_run()
    let src = fixture("settings")
    let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=1700.0, app_version=case.0)
    open_setting("home")
    t.draw()
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("关于") is Some(_))
    assert_true(t.find(case.1) is Some(_))
    t.tap_text("关于")
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("still.fail " + case.1) is Some(_))
    assert_true(t.find("更新日志") is Some(_))
  }
}

///|
test "settings: the workspace's card opens its page" {
  let t = settings_tester("home")
  t.tap_text("星火工作室")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("zhou@example.com") is Some(_))
}

///|
test "appearance: 深色 chosen, the app is drawn dark at once and the core keeps it" {
  let t = settings_tester("appearance")
  assert_true(t.find("跟随系统") is Some(_))
  assert_false(@sf.theme().dark)
  t.tap_text("深色")
  assert_true(@sf.theme().dark)
  t.tap_text("浅色")
  assert_false(@sf.theme().dark)
  // (not idle yet: the choice's thumb is on a Ctx::spring (settings/parts.mbt), whose end the app cannot read)
}

///|
test "appearance: another theme picked, it spreads from where it was picked, the page as it was under it" {
  let t = settings_tester("appearance")
  t.tap_text("深色")
  t.frame()
  assert_true(@sf.theme().dark)
  assert_true(@ui.reveal_spreading())
  t.run_for(@ui.reveal_ms)
  t.frame()
  assert_false(@ui.reveal_spreading())
}

///|
test "appearance: 动画 减少 chosen, motion is reduced at once whatever the system says; 不减少, it is not" {
  let t = settings_tester("appearance")
  assert_false(@ui.reduced_motion())
  t.tap_text("减少")
  t.draw()
  assert_true(@ui.reduced_motion())
  // the system's own reduced: 不减少 holds motion all the same, 跟随系统 follows it
  t.set_reduce_motion(true)
  t.tap_text("不减少")
  t.draw()
  assert_false(@ui.reduced_motion())
  t.tap_text("跟随系统")
  t.draw()
  t.set_reduce_motion(false)
}

///|
test "a station renamed from its page's …: the new name is the station's" {
  let t = settings_tester("stations")
  assert_true(t.find("Willow") is Some(_))
  assert_true(t.find("Maple") is Some(_))
  t.tap_text("Willow")
  t.run_for(@ui.move_most_ms)
  // its page (src/sfpages station_page.mbt), its overview first
  assert_true(t.find("概览") is Some(_))
  // its ⋯ (the presenters' menu, a sheet on a phone) → 重命名, the name asked
  let log = t.drive(
    "tap icon:more\nuntil 重命名\ntap =重命名\nuntil station 名称\nclear\ntype 工作室\ntap =保存\ngone 保存\n",
  )
  assert_true(log.contains("EXIT 0"), msg=log.join("\n"))
  sheet_rested(t, "sf-present")
  t.draw()
  assert_true(t.find("工作室") is Some(_))
}

///|
test "a sheet asking goes down on the sheet's spring, only drawn: its 保存 tapped meanwhile renames nothing" {
  // (touch's: keyboard and mouse's asks in a dialog, gone at once as it closes)
  let t = settings_tester("profile:ws1/st1#cx", platform=2)
  let name = "ChatGPT 团队"
  assert_true(t.find(name) is Some(_))
  // its rename (its name pressed, a phone's head's title): the name asked in the presenters' sheet (src/sfdesk
  // accounts.mbt profile_head)
  let (x, y) = t.find(name).unwrap()
  t.tap(x, y)
  sheet_rested(t, "sf-present")
  for _ in 0..<name.length() {
    t.backspace()
  }
  t.type_text("没改成的名字")
  assert_true(t.find("保存") is Some(_))
  // the scrim, tapped: it goes down, drawn as it goes, the keyboard let go of
  t.tap_once(195.0, 60.0)
  t.frame()
  t.frame()
  let (sx, sy) = t.find("保存").unwrap()
  let (active, _, _, _) = t.ime()
  assert_true(!active)
  t.tap_once(sx, sy)
  // down at once (only drawn as it sinks), the profile's name as it was
  sheet_rested(t, "sf-present")
  t.draw()
  assert_true(t.find("没改成的名字") is None)
  // (the sheet sinking takes no press: the tap is the page's under it, which opens what stands there, a row of the
  // profile's: back on the profile, its name)
  if t.find(name) is None {
    t.back()
    nav_rested(t)
  }
  assert_true(t.find(name) is Some(_))
}

///|
test "the archive: its chats by day; one restored leaves it" {
  let t = settings_tester("archive")
  assert_true(t.find("已归档") is Some(_))
  assert_true(t.find("整理上个月的发票") is Some(_))
  assert_true(t.find("周会纪要") is Some(_))
  assert_true(t.find("昨天") is Some(_))
  // 还原 at the row's end (its first round button, before 删除), said with the chat's title
  assert_true(t.query(Button, label="删除「整理上个月的发票」") is Some(_))
  let (x, y, w, h) = t.query(Button, label="恢复「整理上个月的发票」").unwrap().rect
  t.tap(x + w / 2.0, y + h / 2.0)
  // (its row closing its way, the list's: gone once that is over)
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("整理上个月的发票") is None)
  assert_true(t.find("周会纪要") is Some(_))
  // the bottom bar going out of the way, on its own springs and glides, to where it rests
  if bar.rest() > t.time() {
    t.run_for(bar.rest() - t.time())
  }
  // the last tap's ripple shown whole, its way in and out
  t.run_for(@motion.ripple_tap_ms)
  t.assert_idle()
}

///|
test "the workspace: its people, those added, the invitations out" {
  let t = settings_tester("workspace")
  assert_true(t.find("星火工作室") is Some(_))
  assert_true(t.find("Ana") is Some(_))
  assert_true(t.find("zhou@example.com") is Some(_))
  assert_true(t.find("he@example.com") is Some(_))
  assert_true(t.find("qin@example.com") is Some(_))
  assert_true(t.find("撤回") is Some(_))
  // the bottom bar going out of the way, on its own springs and glides, to where it rests
  t.run_for(bar.rest() - t.time())
  t.assert_idle()
}

///|
test "the workspace left: asked first, then another workspace's Home at once while still.fail cloud is asked" {
  new_run()
  let base = fixture("settings")
  let asked : Array[(String, Json, (Result[Json, Json]) -> Unit)] = []
  let src : Source = {
    ..base,
    call: fn(name, params, done) {
      match name {
        "workspace.removeMember" => asked.push((name, params, done))
        _ => (base.call)(name, params, done)
      }
    },
  }
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=2400.0)
  open_setting("workspace")
  t.draw()
  t.run_for(@ui.move_most_ms)
  t.tap_text("退出此 workspace")
  t.frame()
  t.run_for(@sf.presented_rest() - t.time())
  assert_true(t.find("退出工作区") is Some(_) && t.find("星火工作室") is Some(_), msg=t.drawn_text())
  let (x, y) = words_node(t, "退出").unwrap()
  t.tap(x, y)
  t.frame()
  assert_eq(asked.length(), 1)
  assert_eq(text(Some(asked[0].1), "workspace"), "ws1")
  // before the cloud answers: Home, on 个人
  assert_eq(app.picked.get(), "ws2")
  nav_rested(t)
  assert_eq(app.nav.depth(), 1)
  assert_eq(@sfbase.toast_words(), "")
  (asked[0].2)(Ok(Json::null()))
  t.frame()
  assert_eq(@sfbase.toast_words(), "已退出 workspace")
}

///|
test "memory: a station's global memory, its projects, a skill's page" {
  let t = settings_tester("memory:ws1/st1")
  assert_true(t.find("全局记忆") is Some(_))
  assert_true(t.find("发布流程") is Some(_))
  t.tap_text("发布流程")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("步骤") is Some(_))
  assert_true(t.find("checklist") is Some(_))
  // the bottom bar going out of the way, on its own springs and glides, to where it rests
  t.run_for(bar.rest() - t.time())
  // the last tap's ripple shown whole, its way in and out
  t.run_for(@motion.ripple_tap_ms)
  t.assert_idle()
}

///|
test "usage: the totals, the days, 30 天 picked" {
  let t = settings_tester("usage")
  assert_true(t.find("$118") is Some(_))
  // the chats that cost the most, each its share
  assert_true(t.find("26%") is Some(_))
  t.tap_text("30 天")
  assert_true(t.find("$486") is Some(_))
  // (not idle yet: a Ctx::spring still moves, till mbui#25 declares its end)
}

///|
test "usage: the days split by model, a model named there pressed seen alone" {
  let t = settings_tester("usage")
  assert_true(t.find("↑18%") is Some(_) && t.find("比前 7 天") is Some(_))
  // split by model: each named over the days; GPT-6 pressed there (its name over the bars, above the chats that say
  // it too): everything of it alone, said under the cost. The page scrolled by the mouse's wheel to it (its list the
  // window's tree's, as the platform's lists scroll), and back to its top after
  let shown = fn(w : String) { t.words().iter().any(fn(x) { x.0 == w && x.2 >= 0.0 && x.2 + x.4 <= 844.0 }) }
  let wheel_till = fn(w : String, dy : Double) {
    for _ in 0..<20 {
      if shown(w) {
        break
      }
      t.wheel(195.0, 400.0, dy)
      t.run_for(@ui.move_most_ms)
    }
  }
  wheel_till("按模型", 300.0)
  assert_true(shown("按模型"), msg="按模型 in the window")
  t.tap_text("按模型")
  t.run_for(@ui.move_most_ms)
  assert_true(shown("GPT-6"), msg="GPT-6 in the window")
  let (x, y) = t.find("GPT-6").unwrap()
  t.tap(x, y)
  t.run_for(@ui.move_most_ms)
  wheel_till("用量", -300.0)
  assert_true(shown("用量"), msg="back at its top")
  assert_true(t.find("$50") is Some(_))
  assert_true(t.find("只看 GPT-6") is Some(_))
  assert_true(t.find("$118") is None)
}

///|
test "profiles, connects, the vault: their lists" {
  let t = settings_tester("profiles")
  assert_true(t.find("Claude 主账号") is Some(_))
  assert_true(t.find("Claude 订阅") is Some(_))
  assert_true(t.find("Ultra") is Some(_), msg="the subscription's tier in its row")
  assert_true(t.find("Pro 200") is Some(_), msg="the Codex subscription's tier in its row")
  // its allowance a line of its own under its words, at the row's start; its plan right after its name, on its line
  let run = fn(words : String) { t.text_runs().filter(fn(r) { r.text == words })[0] }
  let name = run("Claude 主账号")
  let plan = run("Ultra")
  let chips = t.text_runs().filter(fn(r) { r.top >= name.bottom + 2.0 && r.top < name.bottom + 40.0 })
  assert_true(chips.iter().any(fn(r) { r.text.has_suffix("62%") }), msg="\{Repr(chips.map(fn(r) { r.text }))}")
  assert_true(plan.x0 > name.x1 && plan.x0 - name.x1 < 12.0, msg="name \{Repr(name)}, plan \{Repr(plan)}")
  let t2 = settings_tester("connects")
  // (its Slack workspace after its name)
  assert_true(t2.find("星火助手") is Some(_))
  assert_true(t2.find("星火") is Some(_))
  assert_true(t2.find("值班机器人") is Some(_))
  // 密钥: the request waiting on the viewer, its secrets a page under it (全部密钥)
  let t3 = settings_tester("vault")
  assert_true(t3.find("git push origin main") is Some(_))
  assert_true(t3.find("部署机") is None)
  // the bottom bar going out of the way, on its own springs and glides, to where it rests
  t3.run_for(bar.rest() - t3.time())
  t3.assert_idle()
  // (read last: a Tester made after t3 is the one every read reads)
  assert_true(settings_tester("vault-items").find("部署机") is Some(_))
}

///|
test "profiles on a phone: a short plan stays whole beside a long account email" {
  let specs : Array[(Double, Double, String, Bool)] = [
    (360.0, 1.0, "zuozijian1994@gmail.com", false),
    (360.0, 1.3, "zuozijian1994@gmail.com", true),
    (320.0, 1.0, "zuozijian1994.account.supergrok@gmail.com", true),
    (390.0, 1.0, "zuozijian1994@gmail.com", false),
  ]
  for spec in specs {
    new_run()
    let base = fixture("settings")
    let email = spec.2
    let src : Source = {
      ..base,
      topic_read: fn(name, params) {
        if name == "profiles" {
          {
            value: Some({
              "items": [
                {
                  "key": "ws1/st1/grok",
                  "group": "grok",
                  "groupTitle": "SuperGrok 订阅",
                  "title": Json::string(email),
                  "station": "ws1/st1",
                  "usable": true,
                  "state": Json::null(),
                  "where": "Willow 可用",
                  "profile": {
                    "id": "grok",
                    "name": Json::string(email),
                    "runtime": "grok",
                    "access": { "kind": "subscription" },
                    "planText": "SuperGrok",
                    "quota": {
                      "state": "ok",
                      "windows": [{ "label": "每周", "mark": "W", "left": 100.0, "level": "ok" }],
                    },
                  },
                },
              ],
              "wait": { "reading": false, "failing": [], "empty": false },
            }),
            error: None,
            version: 1,
          }
        } else {
          base.topic(name, params).get().snapshot()
        }
      },
    }
    let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=spec.0, h=844.0)
    if spec.1 != 1.0 {
      t.set_font_scale(spec.1)
    }
    open_setting("profiles")
    t.draw()
    t.run_for(@ui.move_most_ms)
    let shown = t.text_runs().map(fn(r) { r.text })
    assert_true(shown.contains("SuperGrok"), msg="\{Repr(spec)}: \{Repr(shown)}")
    let email_shown = shown.iter().any(fn(s) {
      s == email ||
      (s.has_suffix("…") && email.has_prefix(s[:s.length() - 1].to_owned()))
    })
    assert_true(email_shown, msg="\{Repr(spec)}: \{Repr(shown)}")
    // (cut short on its line as it is laid out: a node's words are said whole, drawn cut)
    if spec.3 {
      assert_false(t.lines_of(email) == [email], msg="expected email clipped at \{Repr(spec)}: \{Repr(t.lines_of(email))}")
    }
    assert_eq(t.squeeze_faults(), [], msg=Repr(spec).to_string())
    assert_eq(t.words_over_now(), [], msg=Repr(spec).to_string())
  }
}

///|
test "an account on several stations shows its subscription tier" {
  let t = settings_tester("profiles", shows="settings-profile-hosts")
  t.tap_text("Claude 主账号")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("订阅账号 · Ultra") is Some(_))
}

///|
test "a Google subscription's page has the switch for filling in its quota from Google; a Claude one's does not" {
  let said = fn(t : @ui.Tester) { t.words().map(fn(w) { w.0 }).join("") }
  // off unless turned on: only the Antigravity CLI is asked
  let off = settings_tester("profile:ws1/st1#gp", shows="settings-profile-google", h=1600.0)
  assert_true(off.find("直接调用 Google 接口查额度") is Some(_))
  assert_true(said(off).contains("开启后将直接调用"), msg=said(off))
  let on = settings_tester("profile:ws1/st1#gp", shows="settings-profile-google-direct", h=1600.0)
  assert_true(on.find("直接调用 Google 接口查额度") is Some(_))
  assert_true(said(on).contains("关闭后将只用"), msg=said(on))
  let claude = settings_tester("profile:ws1/st1#cc", shows="settings-profile", h=1600.0)
  assert_true(claude.find("直接调用 Google 接口查额度") is None)
}

///|
test "Google subscription tiers appear beside the account names with four quota windows" {
  for w in [360.0, 1280.0] {
    let list = settings_tester("profiles:ws1/st1", shows="settings-profiles-google", w~, h=1300.0)
    assert_true(list.find("Ultra 5x") is Some(_), msg="station profiles at \{w}")
    assert_true(list.find("Enterprise Ultra") is Some(_), msg="station profiles at \{w}")
    assert_true(list.find("lin@gmail.example") is Some(_), msg="account name at \{w}")
    assert_true(list.find("Claude / GPT") is Some(_), msg="grouped quota at \{w}")
  }
}

///|
test "profiles on a phone: an allowance of three windows said one way for all, each slot whole (OpenCode Go's)" {
  let t = settings_tester("profiles", shows="settings-profiles-monthly")
  // compact fixed-column slots fit all three windows on one line with short marks (`5h`, `周`, `月`)
  let shown = t.words().filter(fn(w) { w.5 > 0.5 }).map(fn(w) { w.0 })
  for words in ["5h", "62%", "周", "19%", "月", "97%"] {
    assert_true(shown.contains(words), msg="\{words}: \{Repr(shown)}")
    assert_eq(t.lines_of(words), [words], msg=words)
  }
  assert_eq(t.squeeze_faults(), [])
}

///|
test "a model's own week (Fable's) is a slot and a dial of its own, after the account's week" {
  let t = settings_tester("profiles", shows="settings-profiles-fable")
  // compact fixed-column slots keep `周` and `Fable` on the same line, `46%` beside `Fable`
  let shown = fn(t : @ui.Tester) { t.words().filter(fn(w) { w.5 > 0.5 }) }
  let at = fn(t : @ui.Tester, words : String) { shown(t).filter(fn(w) { w.0 == words })[0] }
  for words in ["周", "Fable"] {
    assert_true(shown(t).filter(fn(w) { w.0 == words }).length() >= 1, msg="\{words}: \{Repr(shown(t).map(fn(w) { w.0 }))}")
  }
  assert_true(shown(t).iter().any(fn(w) { w.0.has_suffix("46%") && w.1 > at(t, "Fable").1 }))
  assert_true(at(t, "Fable").1 > at(t, "周").1 && at(t, "Fable").2 == at(t, "周").2)
  assert_eq(t.squeeze_faults(), [])
  // on its page a dial after the account's, under the same heading: beside them, or on the line under where one
  // line has not the room for all three whole (dials_node's `lines`)
  let t = settings_tester("profile:ws1/st1#cc", shows="settings-profile-fable")
  let (week, fable) = (at(t, "每周"), at(t, "每周 · Fable"))
  assert_true((fable.2 == week.2 && fable.1 > week.1) || (fable.2 > week.2 && fable.1 == at(t, "5 小时").1), msg="\{Repr(week)} \{Repr(fable)}")
  assert_true(shown(t).iter().any(fn(w) { w.0.has_prefix("46") }), msg="\{Repr(shown(t).map(fn(w) { w.0 }))}")
  assert_eq(t.squeeze_faults(), [])
}

///|
test "an account across stations shows its station controls in settings without per-station status rows" {
  for platform in [0, 2] {
    let t = settings_tester("profile:ws1/st1#cc", shows="settings-profile-hosts", platform~)
    assert_true(t.find("所在 station") is Some(_), msg="station row, platform \{platform}")
    assert_true(t.find("分享给其他 station") is Some(_), msg="share switch, platform \{platform}")
    assert_true(t.find("可用的 station") is Some(_), msg="allowed stations row, platform \{platform}")
    assert_true(t.find("Cedar") is None && t.find("向 Willow 借用") is None, msg="no per-station rows, platform \{platform}")
  }
}

///|
test "下方栏: a place's \"−\" takes it off the bar list (the bars kept as the workspace's)" {
  let t = settings_tester("bars")
  bars_picked.set(None)
  assert_true(t.find("固定在底栏") is Some(_))
  assert_true(t.find("第 4 格菜单") is Some(_))
  assert_true(t.find("第 1 栏") is None)
  assert_true(t.find("新建栏") is None)
  // under the title, what the bars are of
  assert_true(t.find("此设备") is Some(_))
  // Station's "−", said as what it takes off
  let (x, y, w, h) = t.query(Button, label="从此栏移除Station").unwrap().rect
  t.tap(x + w / 2.0, y + h / 2.0)
  match bars_picked.get() {
    Some((sets, _)) => {
      let flat = @sfbase.bars_flat(sets)
      assert_eq(flat.length(), 7)
      assert_false(flat.contains("stations"))
      assert_eq(flat[0:3].to_owned(), ["chats", "profiles", "files"])
    }
    None => fail("the bars were not changed")
  }
}

///|
test "下方栏: a place held and slid down goes where it is let go, including across 固定在底栏 and 第 4 格菜单; a tap moves nothing" {
  let t = settings_tester("bars")
  bars_picked.set(None)
  let (x, y, w, h) = t.query(@ui.Role::Group, label="对话").unwrap().rect
  // a tap: nothing (only its drag)
  t.tap(x + w / 2.0, y + h / 2.0)
  assert_true(bars_picked.get() is None)
  // held and slid down past Profile: after Profile
  t.drag(x + w / 2.0, y + h / 2.0, x + w / 2.0, y + h * 1.8)
  match bars_picked.get() {
    Some((sets, _)) => assert_eq(@sfbase.bars_flat(sets)[0:4].to_owned(), ["profiles", "chats", "stations", "files"])
    None => fail("the bars were not changed")
  }
  // drag a menu place (文件) up into the 2nd fixed slot (over 对话)
  t.run_for(@ui.move_most_ms)
  let (fx, fy, fw, fh) = t.query(@ui.Role::Group, label="文件").unwrap().rect
  let (_, cy, _, ch) = t.query(@ui.Role::Group, label="对话").unwrap().rect
  t.drag(fx + fw / 2.0, fy + fh / 2.0, fx + fw / 2.0, cy + ch * 0.25)
  match bars_picked.get() {
    Some((sets, _)) => assert_eq(@sfbase.bars_flat(sets)[0:4].to_owned(), ["profiles", "files", "chats", "stations"])
    None => fail("the bars were not changed on cross-section drag")
  }
  // drag a fixed place (Profile) into the gap between 固定在底栏 and 第 4 格菜单 -> lands last in 固定在底栏 (index 2)
  t.run_for(@ui.move_most_ms)
  let (px, py, pw, ph) = t.query(@ui.Role::Group, label="Profile").unwrap().rect
  let (_, chy, _, chh) = t.query(@ui.Role::Group, label="对话").unwrap().rect
  let (_, sty, _, sth) = t.query(@ui.Role::Group, label="Station").unwrap().rect
  let gap_y = (chy + chh + sty) / 2.0
  t.drag(px + pw / 2.0, py + ph / 2.0, px + pw / 2.0, gap_y)
  match bars_picked.get() {
    Some((sets, _)) => assert_eq(@sfbase.bars_flat(sets)[0:4].to_owned(), ["files", "chats", "profiles", "stations"])
    None => fail("the bars were not changed on drag into section gap")
  }
  // drag Profile down past Station into 第 4 格菜单 -> promotes Station to 固定在底栏 and puts Profile first in menu
  t.run_for(@ui.move_most_ms)
  let (px2, py2, pw2, ph2) = t.query(@ui.Role::Group, label="Profile").unwrap().rect
  t.drag(px2 + pw2 / 2.0, py2 + ph2 / 2.0, px2 + pw2 / 2.0, sty + sth * 0.85)
  match bars_picked.get() {
    Some((sets, _)) => assert_eq(@sfbase.bars_flat(sets)[0:4].to_owned(), ["files", "chats", "stations", "profiles"])
    None => fail("the bars were not changed on drag past first menu item")
  }
}

///|
test "下方栏: 5 -> 4 collapses 第 4 格菜单 into 固定在底栏 with 添加, 4 -> 5 restores it, and 1 place hides remove" {
  let t = settings_tester("bars")
  bars_picked.set(None)
  // Start with 8 places; remove 4 menu places down to 4 -> 第 4 格菜单 disappears and 添加 moves into 固定在底栏
  for name in ["连接", "用量", "已归档", "远程"] {
    let (x, y, w, h) = t.query(Button, label="从此栏移除" + name).unwrap().rect
    t.tap(x + w / 2.0, y + h / 2.0)
    t.run_for(@ui.move_most_ms)
  }
  assert_true(t.find("固定在底栏") is Some(_))
  assert_true(t.words().filter(fn(x) { x.0 == "第 4 格菜单" && x.5 > 0.5 }).is_empty(), msg="menu section gone at 4 places")
  assert_true(t.find("添加") is Some(_), msg="添加 shown inside 固定在底栏 at 4 places")
  match bars_picked.get() {
    Some((sets, _)) => assert_eq(sets, [["chats", "profiles", "stations", "files"]])
    None => fail("expected 4 places packed in 1 set")
  }
  // Add 1 place back (4 -> 5) -> 第 4 格菜单 reappears with 2 places and 固定在底栏 keeps 3
  t.tap_text("添加")
  t.run_for(@ui.move_most_ms)
  t.tap_text("远程")
  t.run_for(@ui.move_most_ms)
  assert_false(t.words().filter(fn(x) { x.0 == "第 4 格菜单" && x.5 > 0.5 }).is_empty(), msg="menu section back at 5 places")
  match bars_picked.get() {
    Some((sets, _)) => assert_eq(sets, [["chats", "profiles", "stations"], ["files", "remote"]])
    None => fail("expected 5 places split into 3 fixed + 2 menu")
  }
  // Remove down to 1 place -> the last remaining place has no remove button
  for name in ["远程", "文件", "Station", "Profile"] {
    let (x, y, w, h) = t.query(Button, label="从此栏移除" + name).unwrap().rect
    t.tap(x + w / 2.0, y + h / 2.0)
    t.run_for(@ui.move_most_ms)
  }
  assert_true(t.query(Button, label="从此栏移除对话") is None, msg="single remaining place cannot be removed")
}

///|
test "下方栏: touch hold-and-drag lifts a menu row and reorders it across sections into 固定在底栏" {
  new_run()
  let src = fixture("settings-bars")
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=844.0, platform=2, pointing=Finger)
  open_setting("bars")
  t.draw()
  t.run_for(@ui.move_most_ms)
  bars_picked.set(None)
  let (fx, fy, fw, fh) = t.query(@ui.Role::Group, label="文件").unwrap().rect
  let (_, py, _, ph) = t.query(@ui.Role::Group, label="Profile").unwrap().rect
  // Hold still for long_press_ms so touch claims the drag over page scroll, then slide up over Profile and release
  t.press_at(fx + fw / 2.0, fy + fh / 2.0)
  t.run_for(@ui.long_press_ms + 20.0)
  t.move_to(fx + fw / 2.0, py + ph * 0.25)
  t.run_for(@ui.move_most_ms)
  t.release(fx + fw / 2.0, py + ph * 0.25)
  t.run_for(@ui.move_most_ms)
  match bars_picked.get() {
    Some((sets, _)) => assert_eq(@sfbase.bars_flat(sets)[0:4].to_owned(), ["chats", "files", "profiles", "stations"])
    None => fail("touch hold-and-drag did not reorder 文件 into 固定在底栏")
  }
}

///|
test "下方栏: a screen reader moves a place one slot along, including across sections" {
  let t = settings_tester("bars")
  bars_picked.set(None)
  t.act(@ui.Role::Group, @ui.Action::Increment, label="Profile")
  t.draw()
  match bars_picked.get() {
    Some((sets, _)) => assert_eq(@sfbase.bars_flat(sets)[0:4].to_owned(), ["chats", "stations", "profiles", "files"])
    None => fail("the bars were not changed")
  }
  // stepping Profile down one more moves it into 第 4 格菜单 and promotes 文件 into 固定在底栏
  t.act(@ui.Role::Group, @ui.Action::Increment, label="Profile")
  t.draw()
  match bars_picked.get() {
    Some((sets, _)) => assert_eq(@sfbase.bars_flat(sets)[0:4].to_owned(), ["chats", "stations", "files", "profiles"])
    None => fail("the bars were not changed across sections")
  }
}

///|
test "添加成员: what is typed counts at once, 添加 lit by it" {
  let t = settings_tester("workspace")
  // (the ＋ at the title's end)
  let (x, y, w, h) = t.query(Button, label="添加成员").unwrap().rect
  t.tap(x + w / 2.0, y + h / 2.0)
  assert_true(t.find("添加成员") is Some(_))
  // (its sheet risen: its field where a finger finds it)
  t.run_for(@sf.presented_rest() - t.time())
  t.tap_text("name@example.com")
  t.type_text("he2@example.com")
  // the sheet's 添加 (the page's 添加中继 lies under it; the sheet's title 添加成员 over it)
  t.click(Button, label="添加")
  // the fixture adds them: the sheet says what came of it
  assert_true(t.find("完成") is Some(_))
}

///|
test "添加成员: 完成 closes what came of it, opened again and again in one run" {
  let t = settings_tester("workspace", w=1280.0, h=800.0)
  for i in 0..<3 {
    let (x, y, w, h) = t.query(Button, label="添加成员").unwrap().rect
    t.tap(x + w / 2.0, y + h / 2.0)
    t.run_for(@ui.move_most_ms + 600.0)
    t.tap_text("name@example.com")
    t.type_text("he\{i}@example.com")
    t.click(Button, label="添加")
    t.run_for(@ui.move_most_ms + 600.0)
    assert_true(t.find("添加成员") is Some(_))
    t.click(Button, label="完成")
    t.run_for(@ui.move_most_ms + 600.0)
    if t.find("完成") is Some(_) {
      fail("round \{i}: 完成 pressed, what came of it still shown")
    }
  }
}

///|
test "飞书: a new connect picks its platform first, Slack's and 飞书's said (FeishuConnect.kt)" {
  let t = settings_tester("connects", mode="settings-new-connect-platform", shows="settings-new-connect-platform")
  assert_true(t.find("选择平台") is Some(_))
  assert_true(t.find("在 Slack 的频道和私信中使用") is Some(_))
  assert_true(t.find("在飞书的群和私聊中使用，含 Lark") is Some(_))
  assert_true(t.find("下一步") is Some(_))
  // no QR code before the bot is being made
  assert_true(t.find("在飞书中打开") is None)
}

///|
test "飞书: scanning, its QR code drawn on white and 在飞书中打开 handed to the system" {
  let t = settings_tester("connects", mode="settings-new-connect-scan", shows="settings-new-connect-scan")
  assert_true(t.find("使用飞书扫描二维码，按提示创建机器人") is Some(_))
  assert_true(t.find("本机已登录飞书时，也可直接打开") is Some(_))
  // the code's dark runs, black on the white square (its one shape), all of them in it
  let code = t.query(Image, label="创建飞书机器人的二维码").unwrap().rect
  let dark = t.drawn_shapes().filter(fn(r) { r.5 == 0x000000FFL })
  assert_true(dark.length() > 10, msg="\{dark.length()}")
  assert_true(
    dark.iter().all(fn(r) { r.0 >= code.0 && r.1 >= code.1 && r.0 + r.2 <= code.0 + code.2 + 0.5 && r.1 + r.3 <= code.1 + code.3 + 0.5 }),
    msg="\{Repr(code)}",
  )
  t.tap_text("在飞书中打开")
  assert_eq(t.opened(), ["https://open.feishu.cn/page/launcher?code=made-up"])
}

///|
test "Comma: a new connect's 绑定模型 step shows its model and no 会话方式, which a Comma connect has not" {
  for w in [390.0, 1280.0] {
    let t = settings_tester("connects", mode="settings-new-connect-comma", shows="settings-new-connect-comma", w~)
    assert_true(t.find("绑定模型") is Some(_), msg="its step at \{w}")
    // (the model's field, its label the words 模型 alone)
    assert_true(t.words().iter().any(fn(x) { x.0 == "模型" }), msg="its model at \{w}: " + t.words().map(fn(x) { x.0 }).join("|"))
    // (its choices' words: the connects behind the sheet say 每个 thread 一个会话 of their own)
    for gone in ["会话方式", "在 thread 中 @ 它即开启一个新会话", "它看到的所有 thread 都进入同一个会话"] {
      assert_true(t.find(gone) is None, msg="\{gone} at \{w}")
    }
  }
}

///|
test "Comma: a connect's page says Comma's words, no way of making sessions and no Slack" {
  let t = settings_tester("connect:ws1/st1#k1", mode="settings-connect-comma", w=1280.0)
  for w in ["Comma 助手", "Comma · Willow", "运行方式", "最近会话", "暂无会话。Comma 交给它的每个 Task 各开启一个会话。"] {
    assert_true(t.find(w) is Some(_), msg=w + ": " + t.words().map(fn(x) { x.0 }).join("|"))
  }
  assert_true(t.query(Link, label="会话") is None, msg="its way of making sessions is one: no row to change it")
  // (its note under the model, of a station that lets its runtime change: no single session to switch)
  assert_true(t.find("运行于 Claude Code。新会话用新设置。") is Some(_), msg=t.words().map(fn(x) { x.0 }).join("|"))
  assert_true(t.find("单会话") is None)
  assert_true(t.find("Slack") is None, msg=t.words().map(fn(x) { x.0 }).join("|"))
  t.click(Button, label="更多")
  t.frame()
  t.tap_text("删除连接")
  t.run_for(@ui.move_most_ms)
  assert_true(
    t.find("断开 Comma 连接；如需移除设备，请在 Comma 的 still.fail 页面操作。") is Some(_),
    msg=t.words().map(fn(x) { x.0 }).join("|"),
  )
  assert_true(t.find("Slack") is None)
}

///|
test "Comma: a connect's Workers on the Router's model, said so; their own picked in one step beside its ×, which puts them back; none for a Slack, Feishu or group connect" {
  for w in [390.0, 1280.0] {
    let t = settings_tester("connect:ws1/st1#k1", mode="settings-connect-comma", w~)
    let said = fn() { t.words().map(fn(x) { x.0 }).join("|") }
    let worker_y = t.find("Worker 模型").unwrap().1
    let model_y = t.words().iter().find_first(fn(x) { x.0 == "模型" }).unwrap().2
    assert_true(model_y < worker_y, msg="under its model at \{w}: " + said())
    let worker_value = fn(name : String) {
      t.words().iter().find_first(fn(x) { x.0 == name && (x.2 - worker_y).abs() < 30.0 })
    }
    let cross = fn() { t.query(Button, label="恢复使用 Router 模型") }
    // (the page's own rules for what this row draws: none broken; another part's aside)
    let row_faults = fn() {
      t.audit().filter(fn(f) { f.contains("Worker") || f.contains("Router") || f.contains("GPT-6.2") || f.contains("sfpages/connect.mbt") || f.contains("sfpages/model_triple.mbt") })
    }
    // by default: the Router's, said so, no ×
    assert_true(worker_value("使用 Router 模型") is Some(_), msg="the Router's at \{w}: " + said())
    assert_true(cross() is None, msg="no × at \{w}")
    assert_eq(row_faults(), [], msg="by default at \{w}")
    // picked in one step: its control's panel, another model; the × beside it
    let (_, x, y, ww, hh, _) = worker_value("使用 Router 模型").unwrap()
    t.tap(x + ww / 2.0, y + hh / 2.0)
    t.run_for(@ui.move_most_ms)
    t.tap_text("GPT-6.2 Sol")
    t.run_for(@ui.move_most_ms)
    assert_true(worker_value("GPT-6.2 Sol") is Some(_), msg="the Workers' own at \{w}: " + said())
    assert_true(worker_value("使用 Router 模型") is None)
    let (cx, cy, cw, ch) = cross().unwrap().rect
    assert_true(cw >= 28.0 && ch >= 28.0, msg="its × at \{w}: \{cw}x\{ch}")
    assert_eq(row_faults(), [], msg="with its own at \{w}")
    // its ×: back on the Router's, the × gone
    t.tap(cx + cw / 2.0, cy + ch / 2.0)
    t.run_for(@ui.move_most_ms)
    assert_true(worker_value("使用 Router 模型") is Some(_) && worker_value("GPT-6.2 Sol") is None, msg="the Router's again at \{w}: " + said())
    assert_true(cross() is None, msg="its × gone at \{w}")
  }
  for mode in ["settings-connect", "settings-connect-feishu", "settings-connect-group"] {
    let t = settings_tester("connect:ws1/st1#k1", mode~, w=1280.0)
    assert_true(t.find("运行方式") is Some(_), msg=mode)
    assert_true(t.find("Worker 模型") is None, msg=mode)
  }
}

///|
test "Comma: with nothing to run on its station, the Workers' own model still shows with its ×, which puts them back" {
  for w in [390.0, 1280.0] {
    let t = settings_tester("connect:ws1/st1#k1", mode="settings-connect-comma", w~)
    let said = fn() { t.words().map(fn(x) { x.0 }).join("|") }
    // none of their own: no row while nothing runs here
    @settings.fixture_runs_none("")
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("Worker 模型") is None, msg="no row without one of their own at \{w}: " + said())
    @settings.fixture_runs_none("gpt-6.2-sol")
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("Worker 模型") is Some(_), msg="their own still shown at \{w}: " + said())
    let (cx, cy, cw, ch) = t.query(Button, label="恢复使用 Router 模型").unwrap().rect
    assert_true(cw >= 28.0 && ch >= 28.0, msg="its × at \{w}")
    t.tap(cx + cw / 2.0, cy + ch / 2.0)
    t.run_for(@ui.move_most_ms)
    assert_eq(@settings.fixture_worker_model(), "", msg="× put them back at \{w}")
    assert_true(t.find("Worker 模型") is None, msg="back on the Router's, nothing runs here: no row at \{w}: " + said())
  }
}

///|
test "飞书: a connect's page with no sessions yet, and its delete, say nothing of Slack" {
  let t = settings_tester("connect:ws1/st1#k1", mode="settings-connect-feishu", w=1280.0)
  for w in ["飞书助手", "飞书 · Willow", "每个群一个会话", "暂无会话，在群里 @飞书助手 或私聊它即可开始"] {
    assert_true(t.find(w) is Some(_), msg=w + ": " + t.words().map(fn(x) { x.0 }).join("|"))
  }
  assert_true(t.find("Slack") is None, msg=t.words().map(fn(x) { x.0 }).join("|"))
  t.click(Button, label="更多")
  t.frame()
  t.tap_text("删除连接")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("连接将断开。开放平台中的应用需要你手动删除。") is Some(_), msg=t.words().map(fn(x) { x.0 }).join("|"))
  assert_true(t.find("Slack") is None)
}

///|
test "settings: the account's page has the accounts on this device on its one card (Me.kt): 退出登录 beside who it is" {
  let t = settings_tester("me")
  assert_true(t.find("此设备上的账号") is None)
  let (_, name_y) = t.find("lin@example.com · Google 账号").unwrap()
  let (_, out_y) = t.find("退出登录").unwrap()
  // on the account's own row, not on one of its own below it
  assert_true((out_y - name_y).abs() < row_h)
  assert_true(t.find("登录另一个账号") is Some(_))
}

///|
/// The card drawn under the box at `rect` (the smallest of the card's ground holding it, however faded: in its bones
/// as well), as (x, y, w, h).
fn card_under(t : @ui.Tester, rect : (Double, Double, Double, Double)) -> (Double, Double, Double, Double)? {
  let (x, y, w, h) = rect
  let card = @sf.ui_theme().card
  let mut best : (Double, Double, Double, Double)? = None
  for r in t.drawn_rects() {
    let (rx, ry, rw, rh, color) = r
    if color >> 8 == card >> 8 && rx <= x && ry <= y && rx + rw >= x + w && ry + rh >= y + h {
      match best {
        Some((_, _, bw, bh)) if bw * bh <= rw * rh => ()
        _ => best = Some((rx, ry, rw, rh))
      }
    }
  }
  best
}

///|
test "settings: where the account is signed in, read the first time, is its card in its bones where the card will be, no words" {
  // (2026-10-26, 「这个 loading 很怪」: a wait's line stood in its place, at the card's edge, 注销账号's card right
  // under it; then 「骨架对不上实际内容的轮廓」: the card itself, in its bones)
  let read = settings_tester("me")
  let (_, read_delete, _, _) = read.rect_of("注销账号").unwrap()
  let (read_x, read_y, read_w, read_h) = card_under(read, read.rect_of("Pixel 9 · still.fail").unwrap()).unwrap()
  let t = settings_tester("me", mode="settings-me-reading")
  t.run_for(@sf.later_ms)
  assert_true(t.find("正在读取") is None)
  let (x, y, w, _) = t.get(Status, label="正在读取").rect
  // its card where the card will be, no glyph in it
  let (card_x, card_y, card_w, card_h) = card_under(t, (x, y, w, 1.0)).unwrap()
  assert_eq((card_x, card_y, card_w), (read_x, read_y, read_w))
  assert_true(t.drawn_glyphs().iter().all(fn(g) { g.1 < card_y || g.1 > card_y + card_h }))
  // 注销账号's card as far under it as under the card once read
  let (_, delete, _, _) = t.rect_of("注销账号").unwrap()
  assert_eq(delete - (card_y + card_h), read_delete - (read_y + read_h))
}

///|
/// A row of a settings card, at most (its two lines and its 12 above and below).
let row_h : Double = 64.0

///|
/// The stations' list over the settings' made-up data, no station's network open yet (stationNet's null): Willow online,
/// its memory low, Maple offline.
fn stations_unread_net() -> @ui.Tester {
  new_run()
  let base = fixture("settings")
  let src : Source = {
    ..base,
    topic_read: fn(name, params) {
      if name == "stationNet" {
        { value: Some(Json::null()), error: None, version: 1 }
      } else {
        base.topic(name, params).get().snapshot()
      }
    },
  }
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=844.0)
  open_setting("stations")
  t.draw()
  t.run_for(@ui.move_most_ms)
  t
}

///|
/// The chip whose words are `words` and its ground's fill as drawn: the fill's width (0: none) and
/// the chip's, the fill from the chip's left, as tall as it.
fn chip_fill(t : @ui.Tester, words : String) -> (Double, Double) {
  let (x, y) = t.find(words).unwrap()
  let rects = t.drawn_rects()
  let mut chip = (0.0, 0.0, 0.0, 0.0)
  for r in rects {
    if (r.3 == @sf.fill_chip_h || r.3 == @sf.fill_chip_small_h) && r.0 <= x && x <= r.0 + r.2 && r.1 <= y && y <= r.1 + r.3 && r.2 > chip.2 {
      chip = (r.0, r.1, r.2, r.3)
    }
  }
  let mut fill = 0.0
  for r in rects {
    if (r.0 - chip.0).abs() < 0.01 && (r.1 - chip.1).abs() < 0.01 && (r.3 - chip.3).abs() < 0.01 && r.2 < chip.2 - 0.01 {
      fill = r.2
    }
  }
  (fill, chip.2)
}

///|
test "settings: a station's network not open yet (stationNet's null) waits as its line's bones, no arrows over nothing" {
  let t = stations_unread_net()
  assert_true(t.find("Willow") is Some(_))
  // (the line it would be is there, unseen, keeping its room; its bones over it draw no words)
  let shown = fn(s : String) { t.words().filter(fn(w) { w.0 == s && w.5 > 0.0 }).length() > 0 }
  assert_false(shown("↑"))
  assert_false(shown("↓"))
}

///|
test "settings: a station's network not open yet waits at the end of its metric line as compact bones" {
  let t = stations_unread_net()
  // Willow's line 2: semantic meters on the left, compact network waiting bones flush right on the same line band
  let (mem_x, mem_y, mem_w, mem_h) = t.rect_of("5.8G").unwrap()
  let line = @sf.theme().p.line >> 8
  let bars = t.drawn_rects().filter(fn(r) {
    r.4 >> 8 == line && r.0 > mem_x + mem_w && r.1 >= mem_y - 2.0 && r.1 + r.3 <= mem_y + mem_h + 4.0
  })
  assert_eq(bars.length(), 1, msg="expected the latency's one bone bar on line 2, got \{bars.length()}")
  // Bars stay strictly to the right of the meters and inside the 390pt viewport
  for r in bars {
    assert_true(r.0 > mem_x + mem_w && r.0 + r.2 < 390.0, msg="bar out of place: \{r.0}, \{r.2}")
  }
}

///|
test "settings: an offline station keeps the same 2-line structure and summary line under its name" {
  let t = stations_unread_net()
  let (_, y_willow, _, _) = t.rect_of("Willow").unwrap()
  let (_, y_mem, _, _) = t.rect_of("5.8G").unwrap()
  let (_, y_maple, _, _) = t.rect_of("Maple").unwrap()
  let (_, y_off, _, _) = t.rect_of("离线 · 2 天前").unwrap()
  let online_gap = y_mem - y_willow
  let offline_gap = y_off - y_maple
  assert_true(y_maple > y_mem, msg="Maple should sit below Willow's line 2")
  assert_true(
    (online_gap - offline_gap).abs() < 1.0,
    msg="online line gap \{online_gap} vs offline line gap \{offline_gap}",
  )
}

///|
test "settings: a station's row with its CPU, memory and disk all low keeps every shown warning whole, never cut with an ellipsis" {
  // (on a phone they were cut to CPU 空闲…, 内存剩 9.2 G, 磁盘剩 19…, 2026-11-06)
  for w in [390.0, 320.0] {
    let t = settings_tester("stations", shows="settings-stations-low")
    t.resize(w, 844.0)
    t.draw()
    let shown = t.words().filter(fn(x) { x.5 > 0.5 }).map(fn(x) { x.0 })
    // Each in its own place on 390pt and 320pt alike, whole beside the latency: the CPU's an icon alone (its words read
    // out), memory's and disk's what is left.
    assert_true(shown.contains("5.8G"), msg="\{w}: \{Repr(shown)}")
    assert_true(shown.contains("19.4G"), msg="\{w}: \{Repr(shown)}")
    assert_true(!shown.iter().any(fn(x) { x.contains("…") }), msg="\{w}: \{Repr(shown)}")
    let chips = t.squeeze_faults().filter(fn(f) { ["空闲", "剩", "%", "G」"].iter().any(fn(x) { f.contains(x) }) })
    assert_eq(chips, [], msg="\{w}")
  }
}

///|
test "settings: a station's low box filled as far as is used (FillChip): 内存 18% left, 82% of it" {
  // FillChip meter boxes live on the station peek card (station_peek.mbt); open from workspace so "剩 5.8 G"
  // resolves uniquely to the peek card's FillChip rather than the list behind it.
  let t = settings_tester("workspace")
  @settings.open_station_peek("ws1/st1", from=Unanchored)
  t.draw()
  t.run_for(@ui.move_most_ms)
  let (fill, chip) = chip_fill(t, "剩 5.8 G")
  assert_true(chip > 0.0)
  assert_true((fill - chip * 0.82).abs() < 0.5, msg="the fill \{fill} of \{chip}")
}

///|
test "an agent's allowance in its sheet filled as far as is left (QuotaChips): 5H 62%, W 18%" {
  let calls : Array[Made] = []
  let t = decide_core(calls, "chat-agent")
  for each in [("62%", 0.62), ("18%", 0.18)] {
    let (words, part) = each
    let (fill, chip) = chip_fill(t, words)
    assert_true(chip > 0.0, msg=words)
    assert_true((fill - chip * part).abs() < 0.5, msg="\{words}: the fill \{fill} of \{chip}")
  }
}

///|
test "a chat's info on a phone: each agent's name whole and its allowance under how it is, a line of its own" {
  let calls : Array[Made] = []
  let t = decide_core(calls, "chat-info")
  // (beside its name the allowance cut the name to 「Claud…」, then left the row on a phone: the allowance gone,
  // 2026-10-26)
  let name_y = t.words().filter(fn(w) { w.0 == "Claude · Opus 5.5" && w.5 > 0.5 && w.2 < 680.0 })[0].2
  let (_, chip_y) = t.find("62%").unwrap()
  assert_true(t.find("18%") is Some(_))
  assert_true(chip_y > name_y, msg="its allowance \{chip_y} under its name \{name_y}")
  // and in its sheet, its account's allowance under the account
  let t = decide_core(calls, "chat-agent")
  let (_, account_y) = t.find("林的 Max · 自动").unwrap()
  let (_, chip_y) = t.find("62%").unwrap()
  assert_true(chip_y > account_y, msg="its allowance \{chip_y} under its account \{account_y}")
}

///|
test "a subscription signing in: what to do in the browser, then the code typed and 完成登录 sends it (Accounts.tsx LoginSteps)" {
  let t = settings_tester("profile:ws1/st1#cc", shows="settings-profile-login")
  let y = fn(words : String) { t.find(words).unwrap().1 }
  // first on its page, under its head: what is under way, the browser's step, the code's field
  assert_true(y("正在登录 Claude") > y("订阅有效") && y("额度") > y("正在登录 Claude"))
  assert_true(t.find("打开授权页面，用 still.fail 要使用的 Claude 账号登录并同意授权") is Some(_))
  assert_true(y("粘贴授权码") > y("打开授权页面"))
  // nothing typed: 完成登录 there, but not to be pressed
  assert_true(t.find("完成登录") is Some(_))
  t.tap_text("粘贴授权码")
  t.type_text("abc-123#st8")
  t.tap_text("完成登录")
  t.draw()
  assert_true(t.semantics().iter().all(fn(s) { s.value != "abc-123#st8" }), msg="sent, its field emptied")
}

///|
test "a subscription's code the station refuses (no # and what follows) is said under its field, kept there to mend, gone as it is edited, then the whole code signs in" {
  let incomplete = "授权码不完整，请复制授权页面上的完整授权码（含 # 及后面的部分）"
  let phone = corner_windows[corner_windows.search_by(w => w.0 == "phone").unwrap()]
  let wide = corner_windows[corner_windows.search_by(w => w.0 == "wide").unwrap()]
  for mode in ["settings-profile-login", "settings-new-profile-login"] {
    for c in [(phone, 1.0), (wide, 1.0), (phone, words_large_scale)] {
      let (win, scale) = c
      let at = "\{mode} \{win.0} at \{scale}"
      let t = screen_in(mode, win, "zh", font_scale=scale)
      // (the code's field, by what is in it)
      let field = fn(value : String) { t.semantics().iter().find_first(fn(s) { s.role == TextField && s.value == value }) }
      let before = t.audit()
      t.tap_text("粘贴授权码")
      t.type_text("abc123")
      t.tap_text("完成登录")
      t.run_for(@ui.move_most_ms)
      // refused: still at the code's step, the code kept in its field, why said right under it
      assert_true(t.find("正在完成登录") is None, msg="\{at}: not waiting on the station")
      guard field("abc123") is Some(code) else { fail("\{at}: the code not kept in its field") }
      guard t.find(incomplete) is Some((_, bad_y)) else { fail("\{at}: no reason under the field") }
      assert_true(bad_y > code.rect.1 + code.rect.3 / 2.0, msg="\{at}: why \{bad_y} under the field \{Repr(code.rect)}")
      assert_eq(t.audit().filter(fn(f) { !before.map(aw_plain).contains(aw_plain(f)) }), [], msg=at)
      assert_eq(t.squeeze_faults() + t.words_over_now() + t.fixed_outgrown(), [], msg=at)
      // edited: the reason gone
      t.tap(code.rect.0 + code.rect.2 - 8.0, code.rect.1 + code.rect.3 / 2.0)
      t.type_text("#st8")
      t.run_for(@ui.move_most_ms)
      assert_true(field("abc123#st8") is Some(_), msg="\{at}: the code mended")
      assert_true(t.find(incomplete) is None, msg="\{at}: gone as it is edited")
      // the whole code: signed in
      t.tap_text("完成登录")
      t.run_for(@ui.move_most_ms)
      t.draw()
      t.run_for(@ui.move_most_ms)
      assert_true(field("abc123#st8") is None, msg="\{at}: taken")
      assert_true(t.find("完成登录") is None, msg="\{at}: no code asked any more")
      assert_true(t.find(incomplete) is None, msg=at)
    }
  }
}

///|
test "a subscription signing in: its page's address copied from the ⋯ beside 打开授权页面 (a browser elsewhere)" {
  let t = settings_tester("profile:ws1/st1#cc", shows="settings-profile-login")
  t.click(Button, label="其他方式")
  t.run_for(@ui.move_most_ms)
  t.tap_text("复制链接")
  assert_true(t.clipboard().has_prefix("https://"), msg=t.clipboard())
  assert_true(t.opened().is_empty(), msg="copied, nothing opened")
}

///|
test "adding a company's Google account: Google's three ways, its sign-in's code, then the Google Cloud project it asks for, sent as a code is" {
  let t = settings_tester("new-profile:ws1/st1", shows="settings-new-profile-google-ways", platform=2)
  let y = fn(words : String) { t.find(words).unwrap().1 }
  assert_true(y("订阅 · Google AI") < y("企业版 · Gemini Enterprise") && y("企业版 · Gemini Enterprise") < y("API key"))
  t.tap_text("企业版 · Gemini Enterprise")
  t.run_for(@ui.move_most_ms)
  // the person's Google account, not Claude's, in its step
  assert_true(t.find("打开授权页面，用 still.fail 要使用的 Google 账号登录并同意授权") is Some(_))
  t.tap_text("粘贴授权码")
  t.type_text("4/0Ab-code")
  t.tap_text("完成登录")
  t.run_for(@ui.move_most_ms)
  // no licence: its project asked, under what it is for
  assert_true(y("项目 ID，例如 my-project") > y("这个账号没有分到 Gemini Enterprise 许可证。填写要使用的 Google Cloud 项目 ID："))
  assert_true(t.find("粘贴授权码") is None)
  t.tap_text("项目 ID，例如 my-project")
  t.type_text("my-project")
  t.tap_text("完成登录")
  t.run_for(@ui.move_most_ms)
  // its project taken: signed in, on to the profile it made, its plan beside it
  assert_true(t.find("my-project") is None)
  t.draw()
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("订阅账号 · Enterprise Ultra") is Some(_))
  assert_true(t.find("已登录，已添加 Profile") is Some(_))
}

///|
test "adding an Anthropic subscription asks before opening its authorization page" {
  let t = settings_tester("new-profile:ws1/st1", shows="settings-new-profile-login", platform=2)
  t.click(Button, label="打开授权页面")
  sheet_rested(t, "sf-present")
  assert_true(t.find("请确认登录环境") is Some(_))
  assert_true(t.find(@sf.t("common.login.confirmClaudeWarning")) is Some(_))
  assert_true(t.opened().is_empty(), msg="nothing opened before confirmation")
  t.back()
  sheet_rested(t, "sf-present")
  assert_true(t.opened().is_empty(), msg="cancelling leaves the page closed")
  t.click(Button, label="打开授权页面")
  sheet_rested(t, "sf-present")
  t.tap_text("确认并登录")
  assert_eq(t.opened().length(), 1)
}

///|
test "本机缓存: the drives' files kept, counted with the chats', let go when asked" {
  let t = settings_tester("kept")
  // (what is kept asked of the core as the page is first built: drawn with its answer)
  t.draw()
  // all of it first: 文件浏览, 38.5 MB of them; with the chats' 18.3 MB and the 900 KB of no chat known, 57.7 MB
  assert_true(t.find("文件浏览") is Some(_))
  assert_true(t.find("38.5 MB") is Some(_))
  assert_true(t.find("57.7 MB") is Some(_))
  // tapped, asked first; 删除: let go, read again
  t.tap_text("文件浏览")
  sheet_rested(t, "sf-present")
  // (its button: the words 删除 alone, not those that tell what it does)
  match t.words().iter().find_first(fn(w) { w.0 == "删除" }) {
    Some((_, x, y, w, h, _)) => t.tap(x + w / 2.0, y + h / 2.0)
    None => fail("no 删除")
  }
  // (asked again once it is let go, drawn with the answer: nothing of it left, its row gone on its way)
  t.draw()
  t.draw()
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("38.5 MB") is None)
  assert_true(t.find("19.2 MB") is Some(_))
}

///|
test "本机缓存 with many chats: the ones keeping most first, all when asked, only the rows in view laid out" {
  let t = settings_tester("kept", shows="settings-kept-many")
  t.draw()
  // the first few, the one keeping most first: of the 200 made up the biggest, not the smallest
  let built = fn() { t.words().filter(fn(w) { w.0.has_prefix("测试会话 ") }).length() }
  let shows = fn(words : String) { t.words().iter().any(fn(w) { w.0 == words }) }
  assert_true(shows("整理发布清单"))
  assert_true(shows("测试会话 200"))
  assert_true(!shows("测试会话 1"))
  assert_eq(t.corner_faults(), [])
  t.scroll_to_end()
  t.draw()
  t.tap_text("显示全部 203 个")
  // (the rows it brings make their way, the list's: looked at once that is over)
  t.run_for(@ui.move_most_ms)
  // a block each: of 203 rows a screen's (one block of them all was built whole each frame, every row's words with it)
  t.scroll_to_end()
  t.draw()
  assert_true(shows("测试会话 1"))
  assert_true(built() > 0 && built() < 20)
  assert_eq(t.corner_faults(), [])
  // the last row taps as any (by its own words: tap_text's find takes 测试会话 12 above the screen, laid out in the
  // list's margin, for 测试会话 1)
  match t.words().filter(fn(w) { w.0 == "测试会话 1" }) {
    [w, ..] => t.tap(w.1 + w.3 / 2.0, w.2 + w.4 / 2.0)
    [] => fail("no 测试会话 1 on screen")
  }
  nav_rested(t)
  assert_true(t.find("测试会话 1") is Some(_))
  assert_true(t.find("消息记录") is Some(_))
}

///|
test "本机缓存: a chat's files opened, each let go by its bin; those of no chat known apart" {
  let t = settings_tester("kept")
  t.draw()
  // the chat: its messages and its 2 files, what is kept of it all
  assert_true(t.find("消息 2.3 MB · 2 个文件 15.2 MB") is Some(_))
  assert_true(t.find("17.5 MB") is Some(_))
  // a chat of its messages alone: its size once, at its end
  assert_true(t.find("夜里的构建又失败了") is Some(_))
  assert_true(t.find("消息 40 KB") is None)
  // of no chat known: a part of all that is kept, of its own, its page named in full
  t.tap_text("其他文件")
  nav_rested(t)
  assert_true(t.find("无法确定所属对话的文件") is Some(_))
  t.back()
  nav_rested(t)
  t.tap_text("整理发布清单")
  t.run_for(@ui.move_most_ms)
  // its files: how much, when opened, or only a part of it come
  assert_true(t.find("已打开的文件") is Some(_))
  assert_true(t.find("2 个 · 15.2 MB") is Some(_))
  assert_true(t.find("季度报告.pdf") is Some(_))
  assert_true(t.find("3.2 MB · 5 分钟前打开") is Some(_))
  assert_true(t.find("12 MB · 未下载完成") is Some(_))
  // its bin: let go, read again
  let (x, y, w, h) = t.query(Button, label="删除「季度报告.pdf」").unwrap().rect
  t.tap(x + w / 2.0, y + h / 2.0)
  // (its row closing its way, the list's: gone once that is over)
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("季度报告.pdf") is None)
  assert_true(t.find("1 个 · 12 MB") is Some(_))
}

///|
test "a secret's longest grant: on its page its own or its vault's, in its editor 跟随默认 or one of its own" {
  // its page: none of its own, its vault's
  let t = settings_tester("vault-item:v1#it1")
  t.draw()
  assert_true(t.find("最长授权") is Some(_))
  assert_true(t.find("跟随默认 · 直到对话归档") is Some(_))
  // its editor, agents let ask for it: 跟随默认 first, what it means under it; each of its own offered from it (Small:
  // the editor a sheet the window's width, its four side by side; seg_wbtest.mbt has them in a pick where they do not
  // fit)
  let e = settings_tester("vault-items", shows="settings-vault-editor")
  sheet_rested(e, "sf-present")
  assert_true(e.find("跟随默认") is None)
  e.click(Switch, label="允许 agent 申请")
  e.draw()
  assert_true(e.find("跟随默认") is Some(_))
  assert_true(e.find("批准这个密钥的申请时") is Some(_))
  assert_true(e.find("仅一次") is Some(_))
}

///|
/// A profile's page in a window tall enough for all of it (the order of what it holds read off at once).
fn profile_whole(page : String) -> @ui.Tester {
  new_run()
  let src = fixture("settings")
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=2400.0)
  open_setting(page)
  t.draw()
  t.run_for(@ui.move_most_ms)
  t
}

///|
test "a profile's page: who it is and whether it works, then its allowance and who uses it, its stations and sharing, its settings" {
  let t = profile_whole("profile:ws1/st1#cc")
  let y = fn(words : String) { t.find(words).unwrap().1 }
  // its head is its title: its name, what it is, its last check and when (no title over it)
  assert_true(y("订阅账号 · Ultra") > y("Claude 主账号"))
  assert_true(y("订阅有效 · 5 分钟前检查") > y("订阅账号 · Ultra"))
  // then its parts by what it is come to for: how much is left and who uses it, whom it is shared with, and its settings
  assert_true(y("额度") > y("订阅有效 · 5 分钟前检查"))
  assert_true(y("5 小时") > y("额度") && t.find("本周") is Some(_))
  assert_true(y("星火助手") > y("5 小时"))
  assert_true(t.find("近 7 天") is None)
  assert_true(y("分享给其他 station") > y("星火助手"))
  // The other workspaces of its station a section of their own after its settings, why they are there said once over
  // them; a workspace without its own mark is named once, without a repeated initial beside it.
  let lead = "这台 station 也加入了下面的 workspace。打开后，那里的对话也能使用这个账号。"
  assert_true(y("可用模型") > y("分享给其他 station"))
  assert_true(y("默认 Fast") > y("可用模型"))
  assert_true(y("其他 workspace") > y("默认 Fast") && y(lead) > y("其他 workspace") && y("个人") > y(lead))
  assert_true(t.boxes().filter(fn(b) { b.text == "个" }).is_empty())
  // its models one row, how many; all of them a press away
  assert_true(t.find("3 个模型") is Some(_) && t.find("Sonnet 5") is None)
}

///|
test "a profile in trouble: what is wrong a pill in its head before when it was checked; its key masked on its settings card" {
  let t = profile_whole("profile:ws1/st1#k2")
  let (px, py) = t.find("没能使用").unwrap()
  let (cx, cy) = t.find("5 分钟前检查").unwrap()
  assert_true(t.find("订阅有效") is None)
  assert_true(t.find("额度") is None)
  assert_true((py - cy).abs() < 2.0 && cx > px)
  assert_true(t.find("sk-…a41f").unwrap().1 > t.find("API key").unwrap().1)
}

///|
test "an API key can be disabled and enabled again from its page" {
  new_run()
  let calls : Array[Made] = []
  let base = fixture("settings")
  let src : Source = {
    ..base,
    call: fn(name, params, done) {
      calls.push({ name, params, bytes: None, done })
      (base.call)(name, params, done)
    },
  }
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=844.0, platform=2)
  open_setting("profile:ws1/st1#k2")
  t.draw()
  t.run_for(@ui.move_most_ms)
  let log = t.drive("tap icon:more\nuntil 停用\ntap =停用\nuntil 停用账号\nuntil 备用 key\ntap =停用\n")
  assert_true(log.contains("EXIT 0"), msg=log.join("\n"))
  t.draw()
  assert_true(named(calls, "profile.put").iter().any(fn(c) { !flag(field(Some(c.params), "input"), "enabled") }))
  assert_true(t.find("已停用") is Some(_))
  let again = t.drive("tap icon:more\nuntil 启用\ntap =启用\n")
  assert_true(again.contains("EXIT 0"), msg=again.join("\n"))
  assert_true(named(calls, "profile.put").iter().any(fn(c) { flag(field(Some(c.params), "input"), "enabled") }))
}

///|
test "a subscription profile can be disabled and enabled again from its page" {
  new_run()
  let calls : Array[Made] = []
  let base = fixture("settings")
  let src : Source = {
    ..base,
    call: fn(name, params, done) {
      calls.push({ name, params, bytes: None, done })
      (base.call)(name, params, done)
    },
  }
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=844.0, platform=2)
  open_setting("profile:ws1/st1#cc")
  t.draw()
  t.run_for(@ui.move_most_ms)
  let log = t.drive("tap icon:more\nuntil 停用\ntap =停用\nuntil 停用账号\nuntil Claude 主账号\nuntil 账号和配置会保留\ntap =停用\n")
  assert_true(log.contains("EXIT 0"), msg=log.join("\n"))
  t.draw()
  assert_true(named(calls, "profile.put").iter().any(fn(c) { text(Some(c.params), "id") == "cc" && !flag(field(Some(c.params), "input"), "enabled") }))
  assert_true(t.find("已停用") is Some(_))
  let again = t.drive("tap icon:more\nuntil 启用\ntap =启用\n")
  assert_true(again.contains("EXIT 0"), msg=again.join("\n"))
  assert_true(named(calls, "profile.put").iter().any(fn(c) { text(Some(c.params), "id") == "cc" && flag(field(Some(c.params), "input"), "enabled") }))
}

///|
test "a copy of another station's profile is paused here from its page and used again, nothing else of it offered" {
  new_run()
  @settings.fixture_page("settings-profile-copy") |> ignore
  let calls : Array[Made] = []
  let base = fixture("settings")
  let src : Source = {
    ..base,
    call: fn(name, params, done) {
      calls.push({ name, params, bytes: None, done })
      (base.call)(name, params, done)
    },
  }
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=844.0, platform=2)
  open_setting("profile:ws1/st1#bx")
  t.draw()
  t.run_for(@ui.move_most_ms)
  let log = t.drive("tap icon:more\nuntil 停用\n")
  assert_true(log.contains("EXIT 0"), msg=log.join("\n"))
  assert_true(t.find("重命名") is None, msg="a copy is renamed on its host")
  assert_true(t.find("删除") is None, msg="a copy is taken away by its host, not deleted here")
  let on = t.drive("tap =停用\nuntil 停用账号\nuntil maple@example.com\nuntil 分享它的 station 不受影响\ntap =停用\n")
  assert_true(on.contains("EXIT 0"), msg=on.join("\n"))
  t.draw()
  assert_true(named(calls, "profile.put").iter().any(fn(c) { text(Some(c.params), "id") == "bx" && !flag(field(Some(c.params), "input"), "enabled") }))
  assert_true(t.find("已停用") is Some(_))
  let again = t.drive("tap icon:more\nuntil 启用\ntap =启用\n")
  assert_true(again.contains("EXIT 0"), msg=again.join("\n"))
  assert_true(named(calls, "profile.put").iter().any(fn(c) { text(Some(c.params), "id") == "bx" && flag(field(Some(c.params), "input"), "enabled") }))
}

///|
test "a subscription's page signed in: 重新登录 and the way by hand in its ⋯ menu" {
  let t = profile_whole("profile:ws1/st1#cc")
  let log = t.drive("tap icon:more\nuntil 重新登录\n")
  assert_true(log.contains("EXIT 0"), msg=log.join("\n"))
  let (_, by) = t.find("重新登录").unwrap()
  let (_, my) = t.find("也可以在服务器上手动登录").unwrap()
  assert_true(my > by)
  // the command to run by hand, shown once asked
  assert_true(t.find("claude setup-token") is None)
  let manual = t.drive("tap =也可以在服务器上手动登录\nuntil claude setup-token\n")
  assert_true(manual.contains("EXIT 0"), msg=manual.join("\n"))
  assert_true(t.find("claude setup-token") is Some(_))
  t.key(@ui.key_escape)
  t.run_for(@ui.move_most_ms)
  // 重新登录: begun on the station, its steps on the page
  let again = t.drive("tap icon:more\nuntil 重新登录\ntap =重新登录\n")
  assert_true(again.contains("EXIT 0"), msg=again.join("\n"))
  t.draw()
  t.draw()
  t.draw()
  assert_true(t.find("打开授权页面") is Some(_))
}

///|
test "a subscription's sign-in that failed: why, then 重新登录 with the way by hand beside it (Accounts.tsx SignIn)" {
  let t = settings_tester("profile:ws1/st1#cc", shows="settings-profile-login-failed")
  shown_on_page(t, "在机器上手动登录")
  let (_, why_y) = t.find("上次登录失败：授权码已过期").unwrap()
  let (bx, by) = t.find("重新登录").unwrap()
  let (mx, my) = t.find("在机器上手动登录").unwrap()
  assert_true(by > why_y)
  assert_true((my - by).abs() < 2.0 && mx > bx)
}

///|
test "a connect's page: its model the one its station's profiles turned on, at its effort and account" {
  let t = settings_tester("connect:ws1/st1#k1")
  assert_true(t.find("星火助手") is Some(_))
  assert_true(t.find("Opus 5.5") is Some(_))
  assert_true(t.find("自动分配") is Some(_))
  assert_true(t.find("尚未启用模型") is None)
}

///|
test "a connect's page says what another runtime reaches where its station lets it change" {
  new_run()
  @settings.fixture_page("settings-connect-switch") |> ignore
  let src = fixture("settings-connect-switch")
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=844.0, platform=0)
  open_setting("connect:ws1/st1#k1")
  t.draw()
  // (a multi-session connect: nothing of a single session's)
  assert_true(t.find("运行于 Claude Code。新会话用新设置。") is Some(_))
  assert_true(t.find("单会话") is None)
  let before = settings_tester("connect:ws1/st1#k1")
  assert_true(before.find("运行于 Claude Code。新会话用新设置。") is None)
}

///|
test "a station's permissions: each grant's mark across the middle of its title's line, a 申请 beside it or not" {
  for w in [390.0, 1280.0] {
    new_run()
    let src = fixture("settings")
    let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h=4000.0, platform=0)
    @sfbase.open_page(Setting(@settings.Route::Station("ws1/st1")))
    t.draw()
    t.run_for(@ui.move_most_ms)
    // (its 设置 tab: what it is let do)
    t.click(Radio, label="设置")
    t.run_for(@ui.move_most_ms)
    for g in [("monitor", "屏幕录制"), ("cursor", "辅助功能"), ("file-text", "文稿")] {
      let title = match t.words().search_by(fn(x) { x.0 == g.1 }) {
        Some(i) => {
          let x = t.words()[i]
          (x.1, x.2, x.3, x.4)
        }
        None => fail("no \{g.1} at \{w}")
      }
      // (its mark: the one just before its title, not the settings' side's of the same name; by what it is drawn as,
      // its middle, as the page's nodes draw it)
      let marks = t.locate("icon:" + g.0).filter(fn(p) { p.0 < title.0 && p.0 > title.0 - 48.0 })
      assert_true(marks.length() == 1, msg="\{g.1}'s mark at \{w}")
      let mark = marks[0]
      let off = (mark.1 - (title.1 + title.3 / 2.0)).abs()
      assert_true(off < 1.0, msg="\{g.1}'s mark \{off} off its title's middle at \{w}")
    }
  }
}

///|
/// The station's page's parts pressed in turn in each mode (sfpages station_node's choice, sfbase's switch_answered),
/// from the part the mode opens on, each by its label; and in 设置 of a station up, words that come of what follows an
/// answer (a login under way's card, `machineLogin` of an id its logins' answer says) and of its variables' draft (opened
/// by the press), there in the frame the part comes.
let station_press_modes : Array[(String, Array[String])] = [
  ("settings-station", ["设置", "进程", "概览"]),
  ("settings-station-offline", ["设置", "进程", "概览"]),
  ("settings-station-updated", ["进程", "设置", "概览"]),
]

///|
/// Words 设置 of the made-up station up shows once whole: its software and permissions.
let station_settings_whole : Array[String] = ["软件与更新", "权限"]

///|
/// The choice's own words (what the pressed control answers with), left out of what is compared.
let station_press_labels : Array[String] = ["概览", "进程", "设置"]

///|
/// Every word drawn now and where (Tester::words, as usage_words_placed), the choice's own left out, none faded out.
fn station_words_placed(t : @ui.Tester) -> Array[String] {
  t
  .words()
  .filter(fn(w) { w.5 > 0.01 && !station_press_labels.contains(w.0) })
  .map(fn(w) { "\{w.0}@\{(w.1 * 10.0).round() / 10.0},\{(w.2 * 10.0).round() / 10.0}" })
}

///|
/// A frame's words not as in `want`, a short line each (usage_words_told's, said as the station's).
fn station_words_told(at : String, ms : Double, want : Array[String], now : Array[String]) -> Unit {
  for w in want.filter(fn(w) { !now.contains(w) }).iter().take(8) {
    println("STATION_WORD \{at} +\{ms.round()} was \{w}")
  }
  for w in now.filter(fn(w) { !want.contains(w) }).iter().take(8) {
    println("STATION_WORD \{at} +\{ms.round()} now \{w}")
  }
}

///|
/// What the client subscribed to in `heard` from its `from`th, each its topic and params (as sent), and whether it was
/// let go after.
fn station_subscribed(heard : Array[String], from : Int) -> Array[(String, Bool)] {
  let out : Array[(Int, String)] = []
  let gone : Map[Int, Bool] = Map([])
  for i in from..<heard.length() {
    let h = heard[i]
    guard h.has_prefix("out ") else { continue }
    let j = @json.parse(h.exact_view(start=4).to_owned()) catch { _ => continue }
    guard j is Object(m) && m.get("id") is Some(Number(n, ..)) else { continue }
    let id = n.to_int()
    match (m.get("subscribe"), m.get("unsubscribe")) {
      (Some(Object(_) as s), _) => out.push((id, s.stringify()))
      (_, Some(_)) => gone[id] = true
      _ => ()
    }
  }
  out.map(fn(o) { (o.1, gone.contains(o.0)) })
}

///|
/// The station's page's parts pressed in turn (概览, 进程, 设置: station_press_modes), 小屏 by touch and 大屏 with a mouse,
/// the page opened over a core answering at once and each press over one answering 0 to 700 ms late (sfpages
/// station_node's press, sfbase's switch_answered): from the press till the part comes, in every frame as a host draws
/// it, every word but the choice's own where it was at the press and no bones drawn; from the frame it comes in, every
/// word where it is at rest; nothing sets out after the press's own moment; the choice shows what was pressed from the
/// press; what the press asked asked once and held at rest by the part.
test "the station's page's parts pressed: the page as it was till the part pressed comes, then whole" {
  // (each press that was not so, said at the end: every one of them printed first)
  let failed : Array[String] = []
  for s in [daily_small, daily_large] {
    for ms in usage_press_lates {
      for mode in station_press_modes {
        let heard : Array[String] = []
        let pace = Ref(0.0)
        new_run()
        let src = round_trip_again(fixture_app(mode.0), 0.0, heard=fn(h) { heard.push(h) }, late=fn(_, _) { pace.val })
        let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=s.w, h=s.h, platform=s.platform)
        t.check_looks(false)
        t.draw()
        t.run_for(@ui.move_most_ms + 1000.0)
        t.ways_set_out() |> ignore
        pace.val = ms
        for press in mode.1 {
          let label = press
          let at = "\{s.name}, \{ms} ms, \{mode.0}, \{label}"
          let (x, y) = usage_choice_shown(t, s, label)
          let before = station_words_placed(t)
          let bones_before = t.bones_drawn()
          let asked_from = heard.length()
          let from = t.time()
          t.tap(x, y)
          let frames : Array[(Double, Array[String], Int)] = []
          let faults : Array[String] = []
          let ways : Array[String] = []
          let n = ((ms * 3.0 + @ui.move_most_ms * 2.0) / @ui.frame_period_default).ceil().to_int()
          for i in 0..=n {
            if i > 0 {
              t.run_for(@ui.frame_period_default)
            }
            let now = t.time() - from
            for w in t.ways_set_out() {
              if w.at > from + 0.5 {
                ways.push("\{w.kind} +\{(w.at - from).round()} ms \{w.made} \{w.part}")
              }
            }
            if t.bones_drawn() > bones_before {
              faults.push("+\{now.round()} ms: \{t.bones_drawn()} bones drawn, \{bones_before} before the press")
            }
            if t.query(Radio, label~, checked=On) is None {
              faults.push("+\{now.round()} ms: \{label} not shown chosen")
            }
            frames.push((now, station_words_placed(t), heard.length()))
          }
          let rest = station_words_placed(t)
          // (as at the press till the part comes, then as at rest from that frame on)
          let mut came = -1.0
          let mut asked_by = heard.length()
          for i, f in frames {
            if came < 0.0 && f.1 == rest {
              came = f.0
              // (what was sent by the frame before it: the press's and what followed its answers)
              asked_by = if i == 0 { frames[0].2 } else { frames[i - 1].2 }
            } else if came < 0.0 && f.1 != before {
              station_words_told(at, f.0, before, f.1)
              faults.push("+\{f.0.round()} ms: words not where they were at the press")
            } else if came >= 0.0 && f.1 != rest {
              station_words_told(at, f.0, rest, f.1)
              faults.push("+\{f.0.round()} ms: words not where they rest, after it came")
            }
          }
          // (asked once, and held at rest by the part)
          let asked = station_subscribed(heard, asked_from)
          for i, a in asked {
            if a.1 {
              faults.push("asked and let go: \{a.0}")
            }
            if asked.iter().take(i).any(fn(b) { b.0 == a.0 }) {
              faults.push("asked again: \{a.0}")
            }
          }
          // (nothing asked as the part came or after it: all of it was asked ahead)
          for a in station_subscribed(heard, asked_by) {
            faults.push("asked as it came or after: \{a.0}")
          }
          // (where it is up, its 设置 whole as it comes: the login's card, the draft's words)
          if label == "设置" && mode.0 != "settings-station-offline" && came >= 0.0 {
            for w in station_settings_whole {
              if !rest.iter().any(fn(r) { r.has_prefix(w) }) {
                faults.push("\{w} not there at rest")
              }
            }
          }
          for a in asked {
            println("STATION_ASK \{at}: \{a.0.unsafe_substring(start=0, end=@cmp.minimum(a.0.length(), 90))}\{if a.1 { " let go" } else { "" }}")
          }
          for f in faults {
            println("STATION_FAULT \{at} \{f}")
          }
          for w in ways {
            println("STATION_WAY \{at} \{w}")
          }
          println("STATION_PRESS \{at}: came at +\{came.round()} ms, asked \{asked.length()}, ways \{ways.length()}")
          if faults.length() > 0 || ways.length() > 0 || t.query(Radio, label~, checked=On) is None {
            failed.push(at)
          }
        }
      }
    }
  }
  assert_eq(failed, [], msg="presses not as at the press till the part came, then whole")
}

///|
test "关闭安全模式: its dialog has the keys in the field the workspace's name is typed in as it opens, on a sheet and in the window's middle (as the old dialog's focus_editor)" {
  for way in [("小屏", 390.0, 844.0), ("大屏", 1280.0, 800.0)] {
    let (at, w, h) = way
    let t = settings_tester("security", shows="settings-security-off", w~, h~)
    t.run_for(@ui.move_most_ms)
    assert_true(t.focus_said().has_prefix("TextField"), msg="\{at}: \{t.focus_said()}")
  }
}

///|
test "profile: new-account protection card, one-click disable, and maxConcurrentSessions row" {
  let t = settings_tester("profile:ws1/st1#cc", w=1280.0, h=1300.0)
  assert_true(t.find("新号保护期已开启（并发上限 8）") is Some(_))
  assert_true(t.find("关闭新号保护") is Some(_))
  assert_true(t.find("调整上限") is Some(_))
  assert_true(t.find("并发上限") is Some(_))
  assert_true(t.find("8") is Some(_))
  assert_eq(t.squeeze_faults(), [])
  let (x, y) = t.find("调整上限").unwrap()
  t.tap(x, y)
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("输入正整数（留空或填 0 表示不限）") is Some(_))
  assert_true(t.find("保存") is Some(_))
  let t_off = settings_tester("profile:ws1/st1#cc", w=1280.0, h=1300.0)
  let (ox, oy) = t_off.find("关闭新号保护").unwrap()
  t_off.tap(ox, oy)
  t_off.run_for(@ui.move_most_ms)
  assert_true(t_off.find("新号保护期已开启（并发上限 8）") is None)
  assert_true(t_off.find("调整上限") is None)
  assert_true(t_off.find("已关闭新号保护，恢复不限并发") is Some(_))
  assert_true(t_off.find("并发上限") is Some(_))
  assert_true(t_off.find("8") is None)
  assert_true(t_off.find("不限") is Some(_))
  assert_eq(t_off.squeeze_faults(), [])
  let (rx, ry) = t_off.find("并发上限").unwrap()
  t_off.tap(rx, ry)
  t_off.run_for(@ui.move_most_ms)
  assert_true(t_off.find("输入正整数（留空或填 0 表示不限）") is Some(_))
  assert_true(t_off.find("保存") is Some(_))
  let t_narrow = settings_tester("profile:ws1/st1#cc", w=390.0, h=1350.0)
  assert_true(t_narrow.find("新号保护期已开启（并发上限 8）") is Some(_))
  assert_true(t_narrow.find("关闭新号保护") is Some(_))
  assert_true(t_narrow.find("并发上限") is Some(_))
  assert_true(t_narrow.find("8") is Some(_))
  assert_eq(t_narrow.squeeze_faults(), [])
  let t_cx = settings_tester("profile:ws1/st1#cx", w=1280.0, h=1400.0)
  assert_true(t_cx.find("新号保护期已开启") is None)
  assert_true(t_cx.find("并发上限") is Some(_))
  assert_true(t_cx.find("不限") is Some(_))
  assert_eq(t_cx.squeeze_faults(), [])
  let t_k2 = settings_tester("profile:ws1/st1#k2", w=1280.0, h=1400.0)
  assert_true(t_k2.find("新号保护期已开启") is None)
  assert_true(t_k2.find("并发上限") is None)
  let t_bx = settings_tester("profile:ws1/st1#bx", shows="settings-profile-copy", w=1280.0, h=1100.0)
  assert_true(t_bx.find("新号保护期已开启") is None)
  assert_true(t_bx.find("并发上限") is None)
}
