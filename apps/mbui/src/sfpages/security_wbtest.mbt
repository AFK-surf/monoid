// 安全 and 开启安全模式 (security.mbt) alone, at each width, with a finger and with a mouse: its people and their
// devices, its stations; turning it off asked first; what turning it on would sign, and back. A new device is approved
// only by the code typed on it (lock_wait_node.mbt): nothing here approves one with a press.

///|
test "安全码: a wrong code keeps the keyboard for another try; approval puts it away" {
  let approved = Ref(false)
  let answers : Array[(Result[Json, Json]) -> Unit] = []
  let t = setting_tester(Security, 390.0, platform=2, mode="lock-upgrade", over=fn(base) {
    {
      ..base,
      call: fn(name, params, done) {
        if name == "lock.pairCode" {
          answers.push(done)
        } else {
          (base.call)(name, params, done)
        }
      },
      topic_read: fn(name, params) {
        // (`approved` is the test's own: told by fixture_changed, which this read follows)
        @settings.fixture_followed()
        let topic = base.topic(name, params).get().snapshot()
        if name == "lock" && approved.val {
          {
            ..topic,
            value: Some({
              "available": Json::boolean(true),
              "locked": Json::boolean(true),
              "signs": Json::boolean(true),
              "me": { "waiting": Json::boolean(false), "unsigned": Json::boolean(false) },
            }),
            version: topic.version + 1,
          }
        } else {
          topic
        }
      },
    }
  })
  assert_true(t.ime().0)
  assert_eq(t.ime_action(), @hostapi.ime_action_number)
  t.type_text("123456")
  assert_eq(answers.length(), 1)
  answers[0](Err(Json::string("wrong")))
  t.frame()
  assert_true(t.ime().0)
  assert_eq(t.ime().1, "")
  t.type_text("654321")
  assert_eq(answers.length(), 2)
  // The core can publish approval before the call's answer arrives.
  approved.val = true
  @settings.fixture_changed()
  t.frame()
  assert_false(t.ime().0)
  answers[1](Ok(Json::object({})))
}

///|
test "安全, at each width and with either hand: the viewer's own devices, the other members, the stations" {
  for case in page_cases {
    let (w, platform) = case
    let t = setting_tester(Security, w, platform~)
    let at = "\{w} platform \{platform}"
    // (我的设备: a row each, this one marked 此设备 after its name, not said again under it)
    assert_true(drawn_whole(t, "我的设备"), msg=at)
    assert_true(drawn_whole(t, "此设备"), msg=at)
    assert_true(drawn_whole(t, "still.fail Android · 受信任"), msg=at)
    // (this one first, then the most lately used, whatever app each is: no app's name over them, no person's)
    scrolled_to(t, w, "客户端")
    let order = ["林的 MacBook Pro", "Chrome · macOS", "示例工作站", "客户端"].map(fn(n) {
      t.find(n).map(fn(p) { p.1 }).unwrap_or(-1.0)
    })
    for i in 1..<order.length() {
      assert_true(order[i - 1] >= 0.0 && order[i - 1] < order[i], msg="\{at}: \{Repr(order)}")
    }
    assert_false(drawn_whole(t, "still.fail 桌面版"), msg=at)
    assert_false(drawn_whole(t, "其他"), msg=at)
    assert_false(drawn_whole(t, "林"), msg=at)
    // (其他成员: their devices counted, their role at the end; their devices only in their panel)
    scrolled_to(t, w, "1 台受信任设备")
    assert_true(drawn_whole(t, "其他成员"), msg=at)
    assert_true(drawn_whole(t, "Ana"), msg=at)
    assert_true(drawn_whole(t, "管理员"), msg=at)
    assert_true(t.find("Ana 的 MacBook Air") is None, msg=at)
    scrolled_to(t, w, "受保护")
    assert_true(t.find("受保护") is Some(_), msg=at)
    assert_true(t.find("成员和设备") is None, msg=at)
  }
}

///|
/// The inks the glyphs of `words` are drawn in (each glyph's top left within their box), as drawn last.
fn inks_of(t : @ui.Tester, words : String) -> Array[Int64] {
  match t.rect_of(words) {
    Some((x, y, w, h)) =>
      t.drawn_glyphs().filter(fn(g) { g.0 >= x - 2.0 && g.0 <= x + w + 2.0 && g.1 >= y - 2.0 && g.1 <= y + h + 2.0 }).map(fn(g) { g.2 })
    None => []
  }
}

///|
test "安全, at each width and with either hand: a web page's days left alone in amber, at its row's end" {
  for (w, platform) in page_cases {
    let t = setting_tester(Security, w, platform~)
    let at = "\{w} platform \{platform}"
    scrolled_to(t, w, "Chrome · macOS")
    let warn = @sf.theme().p.warn_ink >> 8
    let left = inks_of(t, "剩余 4 天")
    assert_true(left.length() > 0 && left.iter().all(fn(c) { c >> 8 == warn }), msg="\{at}: \{Repr(left)}")
    let rest = inks_of(t, "still.fail 网页版 · 2 天前使用过")
    assert_true(rest.length() > 0 && !rest.iter().any(fn(c) { c >> 8 == warn }), msg="\{at}: \{Repr(rest)}")
    // (on its row's line, after its name)
    let (lx, ly, _, _) = t.rect_of("剩余 4 天").unwrap()
    let (nx, ny, nw, nh) = t.rect_of("Chrome · macOS").unwrap()
    assert_true(lx > nx + nw && ly < ny + nh, msg=at)
  }
}

///|
test "安全, at each width and with either hand: a device of one's own opens 续期 and 移除 beside it, 移除 in red; this one and someone else's open nothing" {
  for (w, platform) in page_cases {
    let t = setting_tester(Security, w, platform~)
    let at = "\{w} platform \{platform}"
    // (this device: nothing to do about it from here)
    tap_words(t, "Pixel 9")
    t.run_for(@ui.move_most_ms)
    assert_false(@sf.presenting(), msg=at)
    scrolled_to(t, w, "Chrome · macOS")
    tap_words(t, "Chrome · macOS")
    t.run_for(@ui.move_most_ms)
    assert_true(@sf.presenting(), msg=at)
    assert_true(drawn_whole(t, "续期"), msg=at)
    assert_true(drawn_whole(t, "移除"), msg=at)
    let renew = inks_of(t, "续期")
    let remove = inks_of(t, "移除")
    // (its glyphs red; under a sheet the page's own words there stay drawn under it)
    assert_true(remove.filter(fn(c) { c >> 8 == @sf.theme().p.red >> 8 }).length() >= 2, msg="\{at}: \{Repr(remove)}")
    assert_true(renew.length() > 0 && !renew.iter().any(fn(c) { c >> 8 == @sf.theme().p.red >> 8 }), msg="\{at}: \{Repr(renew)}")
    @sf.close_presented()
    t.run_for(@ui.move_most_ms)
  }
}

///|
test "安全, at each width and with either hand: another member opens their devices in a panel, nothing to take out there" {
  for (w, platform) in page_cases {
    let t = setting_tester(Security, w, platform~)
    let at = "\{w} platform \{platform}"
    scrolled_to(t, w, "1 台受信任设备")
    tap_words(t, "Ana")
    t.run_for(@ui.move_most_ms)
    assert_true(@sf.presenting(), msg=at)
    assert_true(drawn_whole(t, "Ana 的 MacBook Air"), msg=at)
    assert_true(drawn_whole(t, "still.fail 桌面版 · 5 天前使用过 · 受信任"), msg=at)
    assert_true(drawn_whole(t, "ana@example.com · 管理员"), msg=at)
    assert_false(drawn_whole(t, "移除"), msg=at)
    assert_false(drawn_whole(t, "续期"), msg=at)
    @sf.close_presented()
    t.run_for(@ui.move_most_ms)
  }
}

///|
test "安全, at each width and with either hand: a station's own mark before its name" {
  for (w, platform) in page_cases {
    let t = setting_tester(Security, w, platform~)
    let at = "\{w} platform \{platform}"
    scrolled_to(t, w, "Maple")
    // (what is drawn small before a station's name on its line: Willow's mark more than Maple's, which has none)
    let before = fn(name : String) {
      let (nx, ny, _, nh) = t.rect_of(name).unwrap()
      t.drawn_instances().filter(fn(i) { i[2] < 32.0 && i[3] < 32.0 && i[0] + i[2] <= nx && i[1] < ny + nh && i[1] + i[3] > ny }).length()
    }
    assert_true(before("Willow") > before("Maple"), msg="\{at}: \{before("Willow")} \{before("Maple")}")
  }
}

///|
test "安全, at each width and with either hand: no row of a lock of one's own, the workspace's safe mode alone" {
  // (to people there is one safe mode, the user, 2026-11-10: its row was at the page's top, on every app but the web)
  for case in page_cases {
    let (w, platform) = case
    let t = setting_tester(Security, w, platform~)
    let at = "\{w} platform \{platform}"
    assert_true(t.find("安全模式已开启") is Some(_), msg=at)
    let named = t.words().filter(fn(x) { x.0.contains("个人锁") || x.0.contains("以你的名义批准") })
    assert_eq(named.length(), 0, msg="\{at}: \{Repr(named)}")
  }
}

///|
test "protecting a station keeps its button and label, with the spinner inside and no repeated press" {
  for (w, platform) in page_cases {
    let at = "\{w} platform \{platform}"
    let idle = setting_tester(Security, w, platform~)
    scrolled_to(idle, w, "Maple")
    assert_false(idle.get(Button, label="保护").disabled, msg=at)
    tap_words(idle, "保护")
    idle.frame()
    assert_true(@sf.presenting(), msg=at)
    assert_true(idle.find("保护 Station") is Some(_) && idle.find("Maple") is Some(_), msg=at)
    @sf.close_presented()

    let busy = setting_tester(Security, w, platform~, mode="settings-security-protecting")
    scrolled_to(busy, w, "Maple")
    busy.run_for(@ui.move_most_ms)
    let button = busy.get(Button, label="保护")
    assert_true(button.disabled, msg=at)
    assert_true(busy.find("保护") is Some(_), msg=at)
    let (x, y, width, height) = button.rect
    assert_true(busy.drawn_rects().iter().any(fn(r) {
      r.4 == @sf.theme().p.hover && r.0 <= x && r.1 <= y && r.0 + r.2 >= x + width && r.1 + r.3 >= y + height
    }), msg="button ground: \{at}")
    assert_true(busy.drawn_instances().iter().any(fn(i) {
      i[5] == 10.0 && i[0] >= x && i[1] >= y && i[0] + i[2] <= x + width && i[1] + i[3] <= y + height
    }), msg="spinner inside the button: \{at}")
    busy.tap(x + width / 2.0, y + height / 2.0)
    busy.frame()
    assert_false(@sf.presenting(), msg=at)
  }
}

///|
test "a station's protect button follows its request through failure, retry and success" {
  for (w, platform) in page_cases {
    let running = Ref(false)
    let joined = Ref(false)
    let requests : Array[Json] = []
    let answers : Array[(Result[Json, Json]) -> Unit] = []
    let t = setting_tester(Security, w, platform~, over=fn(base) {
      {
        ..base,
        call: fn(name, params, done) {
          if name == "lock.joinStation" {
            requests.push(params)
            running.val = true
            answers.push(done)
            @settings.fixture_changed()
          } else {
            (base.call)(name, params, done)
          }
        },
        topic_read: fn(name, params) {
          // (`running` and `joined` are the test's own: told by fixture_changed, which this read follows)
          @settings.fixture_followed()
          let read = base.topic(name, params).get().snapshot()
          if name == "doing" && running.val {
            { ..read, value: Some({ "doing": [{ "call": "lock.joinStation", "stage": "running", "params": { "workspace": "ws1", "station": "st2" } }] }) }
          } else if name == "lock" && joined.val {
            match read.value {
              Some(Object(lock)) => {
                let changed = lock.copy()
                changed["stations"] = Json::array(items(read.value, "stations").map(fn(st) {
                  match st {
                    Object(fields) if text(Some(st), "id") == "st2" => {
                      let fields = fields.copy()
                      fields["protected"] = Json::boolean(true)
                      Json::object(fields)
                    }
                    _ => st
                  }
                }))
                { ..read, value: Some(Json::object(changed)) }
              }
              _ => read
            }
          } else {
            read
          }
        },
      }
    })
    scrolled_to(t, w, "Maple")
    tap_words(t, "保护")
    t.frame()
    let (x, y, width, height) = t.get(Button, label="保护").rect
    t.tap(x + width / 2.0, y + height / 2.0)
    t.frame()
    assert_eq(answers.length(), 1)
    assert_eq(requests[0], { "workspace": "ws1", "station": "st2" })
    assert_true(t.get(Button, label="保护").disabled)
    running.val = false
    @settings.fixture_changed()
    answers[0](Err({ "message": "offline" }))
    t.frame()
    assert_false(t.get(Button, label="保护").disabled)
    // The first confirmation is still drawn as it closes; retry at a declared later moment.
    t.run_for(@ui.move_most_ms)
    tap_words(t, "保护")
    t.frame()
    assert_true(@sf.presenting())
    let (x, y, width, height) = t.get(Button, label="保护").rect
    t.tap(x + width / 2.0, y + height / 2.0)
    t.frame()
    assert_eq(answers.length(), 2)
    joined.val = true
    running.val = false
    @settings.fixture_changed()
    answers[1](Ok({}))
    t.frame()
    assert_true(t.query(Button, label="保护") is None)
    assert_eq(t.words().filter(fn(word) { word.0 == "受保护" && word.5 > 0.5 }).length(), 2)
  }
}

///|
/// The menu of the viewer's own device `name` opened by its row (its name pressed), then 移除 in it pressed.
fn removed_from_menu(t : @ui.Tester, w : Double, name : String) -> Unit raise {
  scrolled_to(t, w, name)
  tap_words(t, name)
  t.run_for(@ui.move_most_ms)
  tap_words(t, "移除")
  t.run_for(@ui.move_most_ms)
}

///|
test "安全, at each width and with either hand: another device of one's own taken out, asked first; not this one, nor someone else's" {
  for case in page_cases {
    let (w, platform) = case
    let t = setting_tester(Security, w, platform~)
    let at = "\{w} platform \{platform}"
    removed_from_menu(t, w, "林的 MacBook Pro")
    assert_true(@sf.presenting(), msg=at)
    assert_true(t.find("移除受信任设备") is Some(_) && t.find("林的 MacBook Pro · still.fail 桌面版") is Some(_), msg=at)
    assert_true(t.find("该设备将无法再访问受保护的 station，重新批准后才能使用") is Some(_), msg=at)
    @sf.close_presented()
    t.frame()
    // (no 移除 on the page itself: what is done about a device is in its menu; someone else's is theirs alone to take
    // out, so their panel has none either, though the viewer owns the workspace; the user, 2026-11-10)
    let t = setting_tester(Security, w, platform~)
    scrolled_to(t, w, "1 台受信任设备")
    assert_false(drawn_whole(t, "移除"), msg=at)
  }
}

///|
test "安全, at each width and with either hand: 关闭安全模式 asks first, the workspace's name typed" {
  for case in page_cases {
    let (w, platform) = case
    let t = setting_tester(Security, w, platform~)
    let at = "\{w} platform \{platform}"
    scrolled_to(t, w, "关闭安全模式")
    tap_words(t, "关闭安全模式")
    t.frame()
    assert_true(@sf.presenting(), msg=at)
    assert_true(t.find("关闭安全模式？") is Some(_), msg=at)
  }
}

///|
test "开启安全模式, at each width and with either hand: its people, the devices and stations it would sign; 取消 goes back" {
  for case in page_cases {
    let (w, platform) = case
    let t = setting_tester(SecurityOpen, w, platform~)
    let at = "\{w} platform \{platform}"
    assert_true(t.find("Ana · MacBook") is Some(_), msg=at)
    assert_true(t.find("林 · 此设备") is Some(_), msg=at)
    scrolled_to(t, w, "批准并开启")
    assert_true(t.find("Willow") is Some(_), msg=at)
    assert_true(t.find("批准并开启") is Some(_), msg=at)
    tap_words(t, "取消")
    t.draw()
    assert_false(app.nav.pages().contains(Setting(SecurityOpen)), msg=at)
  }
}

///|
/// What the fixture's `settings-security-pending` has pending (its sentences, as the core makes them).
let pending_waiting : String = "移除设备 林的 MacBook Pro（2024 款 · 公司配的那台 · 放在办公室）：已记下，等 Willow、Maple 上线后生效"

///|
let pending_failed : String = "把 Ana 改为成员：没有生效。「Ana」在这之后又被改过，请查看现在的状态，仍然需要的话再操作一次"

///|
let pending_why : String = "这台设备已不在安全模式中"

///|
/// What `t.audit()` says of the pending section: its faults that name its words (the page's others, a device's 续期 under
/// 44 on a tablet, are the sweeps' bars').
fn pending_faults(t : @ui.Tester) -> Array[String] {
  let marks = ["移除设备 林的", "把 Ana 改为", "续期 Chrome", pending_why, "知道了", "以下改动"]
  t.audit().filter(fn(f) { marks.iter().any(fn(m) { f.contains(m) }) })
}

///|
test "安全, at each width and with either hand: nothing pending, no section of it" {
  for (w, platform) in page_cases {
    let t = setting_tester(Security, w, platform~)
    let at = "\{w} platform \{platform}"
    assert_true(t.find("安全模式已开启") is Some(_), msg=at)
    assert_true(t.find("以下改动还没有生效") is None, msg=at)
    assert_true(t.find("知道了") is None, msg=at)
  }
}

///|
test "安全, at each width and with either hand: what is pending under the state, each sentence whole, a failed one's 知道了" {
  for (w, platform) in page_cases {
    let t = setting_tester(Security, w, platform~, mode="settings-security-pending")
    t.run_for(@ui.move_most_ms)
    let at = "\{w} platform \{platform}"
    let (_, state) = t.find("安全模式已开启").unwrap()
    let (_, head) = t.find("以下改动还没有生效").unwrap()
    let (_, waiting) = t.find(pending_waiting).unwrap()
    let (_, failed) = t.find(pending_failed).unwrap()
    assert_true(t.find("续期 Chrome · macOS：没有生效。请查看现在的状态，仍然需要的话再操作一次") is Some(_), msg=at)
    assert_true(t.find(pending_why) is Some(_), msg=at)
    // (first after the state, before 成员; oldest first)
    assert_true(state < head && head < waiting && waiting < failed, msg=at)
    scrolled_to(t, w, "Pixel 9")
    let (_, failed) = t.find(pending_failed).unwrap()
    let (_, people) = t.find("Pixel 9").unwrap()
    assert_true(failed < people, msg=at)
    // (whole: no word of it cut, nothing over another)
    let faults = pending_faults(t)
    assert_eq(faults.length(), 0, msg="\{at}: \{Repr(faults)}")
    // (two failed ones' buttons; the waiting one has none)
    let drawn = t.words().filter(fn(x) { x.0 == "知道了" && x.5 > 0.5 })
    assert_eq(drawn.length(), 2, msg=at)
  }
}

///|
test "安全, at each width and with either hand: 知道了 drops its failed change by its id, the others where they were" {
  for (w, platform) in page_cases {
    let asked : Array[(String, Json)] = []
    let t = setting_tester(Security, w, platform~, mode="settings-security-pending", over=fn(base) {
      {
        ..base,
        call: fn(name, params, done) {
          asked.push((name, params))
          (base.call)(name, params, done)
        },
      }
    })
    t.run_for(@ui.move_most_ms)
    let at = "\{w} platform \{platform}"
    let (_, waiting) = t.find(pending_waiting).unwrap()
    let (_, why) = t.find(pending_why).unwrap()
    // (the first 知道了, the failed change's that is not the last)
    let shown = t.words().filter(fn(x) { x.0 == "知道了" && x.5 > 0.5 })
    guard shown.length() == 2 else { fail("\{at}: \{shown.length()} 知道了 drawn") }
    let first = if shown[0].2 < shown[1].2 { shown[0] } else { shown[1] }
    t.tap(first.1 + first.3 / 2.0, first.2 + first.4 / 2.0)
    t.frame()
    let dropped = asked.filter(fn(c) { c.0 == "lock.pendingDismiss" })
    assert_eq(dropped.length(), 1, msg=at)
    assert_eq(dropped[0].1, { "workspace": "ws1", "id": "p2" }, msg=at)
    t.run_for(@ui.move_most_ms)
    assert_true(t.find(pending_failed) is None, msg=at)
    // (the one above it where it was; the heading stays while some are left)
    assert_eq(t.find(pending_waiting).unwrap().1, waiting, msg=at)
    assert_true(t.find(pending_why).unwrap().1 < why, msg=at)
    assert_true(t.find("以下改动还没有生效") is Some(_), msg=at)
    let faults = pending_faults(t)
    assert_eq(faults.length(), 0, msg="\{at}: \{Repr(faults)}")
  }
}

///|
test "安全, at each width and with either hand: a change gone as the core says so goes, the section with the last" {
  for (w, platform) in page_cases {
    let t = setting_tester(Security, w, platform~, mode="settings-security-pending")
    t.run_for(@ui.move_most_ms)
    let at = "\{w} platform \{platform}"
    let (_, failed) = t.find(pending_failed).unwrap()
    // (a station took the waiting one: the core drops it)
    @settings.fixture_pending_set(["p2", "p3"])
    t.run_for(@ui.move_most_ms)
    assert_true(t.find(pending_waiting) is None, msg=at)
    assert_true(t.find(pending_failed).unwrap().1 < failed, msg=at)
    @settings.fixture_pending_set([])
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("以下改动还没有生效") is None, msg=at)
    assert_true(t.find(pending_failed) is None, msg=at)
    assert_true(t.find("安全模式已开启") is Some(_), msg=at)
    let faults = pending_faults(t)
    assert_eq(faults.length(), 0, msg="\{at}: \{Repr(faults)}")
  }
}

///|
/// The fixture's pending changes by id, each by words of its sentence.
let pending_words : Array[(String, String)] = [
  ("p1", "移除设备 林的"),
  ("p2", "把 Ana 改为"),
  ("p3", "续期 Chrome"),
]

///|
/// The corners of the piece of the section's card change `id` is drawn on (the smallest ground drawn round its
/// sentence: top left, then round it), and whether they are what its place among `ids` makes them: the first rounded
/// at the top, the last at the foot, one alone both, none between.
fn pending_corners_wrong(t : @ui.Tester, ids : Array[String], at : String) -> Array[String] {
  let wrong = []
  let rects = t.drawn_rect_corners().filter(fn(r) { (r.4 & 0xFFL) > 0L })
  for j, id in ids {
    guard pending_words.search_by(p => p.0 == id) is Some(k) else { continue }
    guard t.rect_of(pending_words[k].1) is Some((x, y, w, h)) else {
      wrong.push("\{at} \{id}: not drawn")
      continue
    }
    let round = rects.filter(fn(r) { r.0 <= x && r.1 <= y && r.0 + r.2 >= x + w && r.1 + r.3 >= y + h })
    guard round.length() > 0 else {
      wrong.push("\{at} \{id}: no ground round it")
      continue
    }
    let mut piece = round[0]
    for r in round {
      if r.2 * r.3 < piece.2 * piece.3 {
        piece = r
      }
    }
    let (tl, tr, br, bl) = piece.5
    let top = j == 0
    let foot = j == ids.length() - 1
    let ok = (tl > 0.0) == top && (tr > 0.0) == top && (br > 0.0) == foot && (bl > 0.0) == foot
    if !ok {
      wrong.push("\{at} \{id} (\{j + 1} of \{ids.length()}): corners \{tl}, \{tr}, \{br}, \{bl}")
    }
  }
  wrong
}

///|
test "安全, at each width and with either hand: a change taken from the middle or the top leaves the card's corners right" {
  for (w, platform) in page_cases {
    for gone in [["p1", "p3"], ["p2", "p3"]] {
      let t = setting_tester(Security, w, platform~, mode="settings-security-pending")
      t.run_for(@ui.move_most_ms)
      let at = "\{w} platform \{platform}"
      let before = pending_corners_wrong(t, ["p1", "p2", "p3"], at)
      assert_eq(before, [], msg=at)
      @settings.fixture_pending_set(gone)
      t.run_for(@ui.move_most_ms)
      let after = pending_corners_wrong(t, gone, "\{at}, left \{Repr(gone)}")
      assert_eq(after, [], msg=at)
    }
  }
}

///|
test "安全, at each width and with either hand: a removal answered pending says its sentence, not 已移除" {
  for (w, platform) in page_cases {
    let said = "移除设备 林的 MacBook Pro：已记下，等 Maple 上线后生效"
    let t = setting_tester(Security, w, platform~, over=fn(base) {
      {
        ..base,
        call: fn(name, params, done) {
          if name == "lock.removeDevice" {
            done(Ok({ "pending": { "id": "p9", "text": said, "state": "waiting", "stations": ["Maple"] } }))
          } else {
            (base.call)(name, params, done)
          }
        },
      }
    })
    let at = "\{w} platform \{platform}"
    removed_from_menu(t, w, "林的 MacBook Pro")
    assert_true(@sf.presenting(), msg=at)
    t.run_for(@ui.move_most_ms)
    // (the dialog's own 移除: its button, the last made)
    let buttons = t.all(Button, label="移除")
    guard buttons.length() > 0 else { fail("\{at}: no 移除 button in the dialog") }
    let (x, by, bw, bh) = buttons[buttons.length() - 1].rect
    t.tap(x + bw / 2.0, by + bh / 2.0)
    t.frame()
    assert_eq(@sfbase.toast_words(), said, msg=at)
  }
}

///|
test "people added, answered with a change of the lock no station took yet: its sentence in the done words' place" {
  let said = "添加成员 new@example.com：已记下，等 Maple 上线后生效"
  let made : Ref[Source?] = Ref(None)
  let t = setting_tester(Workspace, 390.0, platform=2, over=fn(base) {
    let src : Source = {
      ..base,
      call: fn(name, params, done) {
        if name == "workspace.addMembers" {
          done(Ok({ "joined": [], "added": [Json::string("new@example.com")], "already": [], "pending": { "id": "p9", "text": said, "state": "waiting", "stations": ["Maple"] } }))
        } else {
          (base.call)(name, params, done)
        }
      },
    }
    made.val = Some(src)
    src
  })
  let core = @sfbase.settings_core(made.val.unwrap(), rig_workspace)
  let here = @settings.here_of(core, rig_workspace.id, rig_workspace.name)
  @settings.open_add_people(core, here, Some({ "role": "owner", "members": [], "added": [] }))
  t.run_for(@ui.move_most_ms)
  let (x, y) = t.find("name@example.com，可粘贴多个").unwrap()
  t.tap(x + 4.0, y + 4.0)
  t.frame()
  t.type_text("new@example.com")
  t.frame()
  t.click(Button, label="添加")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find(said) is Some(_), msg=t.words().map(fn(w) { w.0 }).join("|"))
  // (not the done words: 「1 人首次登录 still.fail 时自动加入。」)
  assert_true(t.find("1 人首次登录") is None, msg=t.words().map(fn(w) { w.0 }).join("|"))
}

///|
/// Adding people over the made-up settings, `w` wide, to a workspace whose member is ana@example.com and that has
/// he@example.com added to join at first sign-in; the emails field pressed and `typed` typed in. What each call of
/// `workspace.addMembers` was asked to add is kept in `asked`. `lang`, `scale`: the language and the size of words set
/// before it opens.
fn add_people_typing(
  w : Double,
  platform : Int,
  typed : String,
  asked : Array[Array[String]],
  lang? : String,
  scale? : Double = 1.0,
) -> @ui.Tester {
  let made : Ref[Source?] = Ref(None)
  let t = setting_tester(Workspace, w, platform~, over=fn(base) {
    let src : Source = {
      ..base,
      call: fn(name, params, done) {
        if name == "workspace.addMembers" {
          let emails : Array[String] = []
          match params {
            Object(o) =>
              match o.get("emails") {
                Some(Array(a)) =>
                  for e in a {
                    if e is String(x) {
                      emails.push(x)
                    }
                  }
                _ => ()
              }
            _ => ()
          }
          asked.push(emails)
          done(Ok({ "joined": [], "added": Json::array(emails.map(Json::string)), "already": [] }))
        } else {
          (base.call)(name, params, done)
        }
      },
    }
    made.val = Some(src)
    src
  })
  @sf.set_language(lang)
  t.set_font_scale(scale)
  t.run_for(@ui.move_most_ms)
  let core = @sfbase.settings_core(made.val.unwrap(), rig_workspace)
  let here = @settings.here_of(core, rig_workspace.id, rig_workspace.name)
  @settings.open_add_people(
    core,
    here,
    Some({ "role": "owner", "members": [{ "email": "ana@example.com", "role": "member" }], "added": [{ "email": "he@example.com", "role": "member" }] }),
  )
  t.run_for(@ui.move_most_ms)
  let (x, y) = t.find(if lang == Some("en") { "name@example.com (you can paste several)" } else { "name@example.com，可粘贴多个" }).unwrap()
  t.tap(x + 4.0, y + 4.0)
  t.frame()
  t.type_text(typed)
  t.run_for(@ui.move_most_ms)
  t
}

///|
/// The words drawn whole and shown, each once.
fn add_people_shown(t : @ui.Tester) -> Array[String] {
  t.words().filter(fn(x) { x.5 > 0.5 }).map(fn(x) { x.0 })
}

///|
/// What adding people says under its field (its sentences' marks) and what `t.audit()` says of them.
let add_people_marks : Array[String] = ["已是成员", "已在待加入名单中", "不是有效的邮箱", "请填写完整的邮箱"]

///|
fn add_people_marks_shown(t : @ui.Tester) -> Array[String] {
  add_people_shown(t).filter(fn(w) { add_people_marks.iter().any(fn(m) { w.contains(m) }) })
}

///|
test "people added, an email typed of a member already: said so under the field, 添加 not lit (FB-78)" {
  for (w, platform) in page_cases {
    let asked : Array[Array[String]] = []
    let t = add_people_typing(w, platform, "Ana@Example.com", asked)
    let at = "\{w} platform \{platform}: " + add_people_shown(t).join("|")
    assert_eq(add_people_marks_shown(t), ["ana@example.com 已是成员。"], msg=at)
    assert_true(t.get(Button, label="添加").disabled, msg=at)
    assert_eq(t.audit().filter(fn(f) { add_people_marks.iter().any(fn(m) { f.contains(m) }) }), [], msg=at)
  }
}

///|
test "people added, an email typed of one added already who joins at first sign-in: said so under the field, 添加 not lit (FB-78)" {
  for (w, platform) in page_cases {
    let asked : Array[Array[String]] = []
    let t = add_people_typing(w, platform, "he@example.com", asked)
    let at = "\{w} platform \{platform}: " + add_people_shown(t).join("|")
    assert_eq(add_people_marks_shown(t), ["he@example.com 已在待加入名单中，首次登录 \{@sf.product()} 时自动加入。"], msg=at)
    assert_true(t.get(Button, label="添加").disabled, msg=at)
  }
}

///|
test "people added, words with an @ that are no email: how one is written said gently while it is still typed, in red once more follows it, 添加 not lit (FB-78)" {
  for (w, platform) in page_cases {
    let asked : Array[Array[String]] = []
    let t = add_people_typing(w, platform, "bob@company", asked)
    let at = "\{w} platform \{platform}"
    assert_eq(add_people_marks_shown(t), ["请填写完整的邮箱，如 name@example.com。"], msg=at + add_people_shown(t).join("|"))
    assert_true(t.get(Button, label="添加").disabled, msg=at)
    t.type_text(", ")
    t.run_for(@ui.move_most_ms)
    assert_eq(add_people_marks_shown(t), ["bob@company 不是有效的邮箱，请写成 name@example.com 这样。"], msg=at + add_people_shown(t).join("|"))
    assert_true(t.get(Button, label="添加").disabled, msg=at)
    assert_eq(t.audit().filter(fn(f) { add_people_marks.iter().any(fn(m) { f.contains(m) }) }), [], msg=at)
  }
}

///|
test "people added, a new email typed beside one in already and a word that is no email: only the new one added (FB-78)" {
  for (w, platform) in page_cases {
    let asked : Array[Array[String]] = []
    let t = add_people_typing(w, platform, "ana@example.com, bob@, new@example.com", asked)
    let at = "\{w} platform \{platform}"
    assert_eq(
      add_people_marks_shown(t),
      ["ana@example.com 已是成员。", "bob@ 不是有效的邮箱，请写成 name@example.com 这样。"],
      msg=at + add_people_shown(t).join("|"),
    )
    assert_false(t.get(Button, label="添加").disabled, msg=at)
    t.click(Button, label="添加")
    t.run_for(@ui.move_most_ms)
    assert_eq(asked, [["new@example.com"]], msg=at)
  }
}

///|
test "people added, only new emails typed: nothing said under the field (FB-78)" {
  for (w, platform) in page_cases {
    let asked : Array[Array[String]] = []
    let t = add_people_typing(w, platform, "Ana Li <new@example.com>; other@example.com", asked)
    let at = "\{w} platform \{platform}"
    assert_eq(add_people_marks_shown(t), [], msg=at + add_people_shown(t).join("|"))
    assert_eq(t.get(Button, label="添加 2 人").disabled, false, msg=at)
  }
}

///|
test "people added, 320 wide at 1.3x the words in zh and en: what is said under the field whole, no fault (FB-78)" {
  let typed = "ana@example.com, he@example.com, bob@, carol@company, new@example.com"
  for lang in ["zh", "en"] {
    let asked : Array[Array[String]] = []
    let t = add_people_typing(320.0, 2, typed, asked, lang~, scale=1.3)
    let at = "\{lang}: " + add_people_shown(t).join("|")
    let said = if lang == "en" {
      [
        "ana@example.com is already a member.", "he@example.com is already added and joins on first sign-in to \{@sf.product()}.",
        "bob@, carol@company aren't valid emails; write them like name@example.com.",
      ]
    } else {
      [
        "ana@example.com 已是成员。", "he@example.com 已在待加入名单中，首次登录 \{@sf.product()} 时自动加入。", "bob@、carol@company 不是有效的邮箱，请写成 name@example.com 这样。",
      ]
    }
    // (each sentence however its lines are cut: all that is shown run together, without spaces)
    let shown = add_people_shown(t).join("").replace_all(old=" ", new="")
    for x in said {
      assert_true(shown.contains(x.replace_all(old=" ", new="")), msg=at + " lacks " + x)
    }
    assert_eq(add_people_shown(t).filter(fn(w) { w.contains("…") }), [], msg=at)
    assert_eq(t.fixed_outgrown(), [], msg=at)
    assert_eq(t.words_over_now(), [], msg=at)
    assert_eq(t.audit().filter(fn(f) { said.iter().any(fn(m) { f.contains(m) }) }), [], msg=at)
  }
  @sf.set_language(None)
}

///|
/// The upgrade of safe mode as the fixture's `settings-security-upgrade-…` say it (the core's sentences).
let upgrade_title : String = "安全模式有一项升级尚未完成"

///|
let upgrade_maple : String = "等待 station Maple：请将它更新到最新版本并保持在线；已不再使用的话，请在它的页面上选择「从 workspace 移除」"

///|
let upgrade_ana : String = "等待 Ana：请其在自己的受信任设备上将 still.fail 更新到最新版本并打开一次"

///|
let upgrade_device : String = "等待 Ana 的设备「Pixel 8 · still.fail Android」：请其在另一台受信任设备上打开「设置 › 安全」并完成一次验证；该设备已不再使用的话，请其将它移除"

///|
let upgrade_mini : String = "等待「个人」的 station 家里的 mini：请将它更新到最新版本并保持在线；已不再使用的话，请在它的页面上选择「从 workspace 移除」"

///|
/// Each state of the upgrade the fixture has: its mode's end, the first line it shows, and how many 更新 are drawn.
let upgrade_states : Array[(String, String, Int)] = [
  ("station", upgrade_maple, 1),
  ("station-not", upgrade_maple, 0),
  ("member", upgrade_ana, 0),
  ("device", upgrade_device, 0),
  ("many", upgrade_maple, 1),
  ("other", upgrade_mini, 1),
  ("updating", upgrade_maple, 0),
]

///|
/// What `t.audit()` says of the upgrade's section: its faults that name its words.
fn upgrade_faults(t : @ui.Tester) -> Array[String] {
  let marks = ["安全模式有一项升级", "等待", "以及另外"]
  t.audit().filter(fn(f) { marks.iter().any(fn(m) { f.contains(m) }) })
}

///|
/// The 更新 drawn whole and shown.
fn updates_drawn(t : @ui.Tester) -> Array[(String, Double, Double, Double, Double, Double)] {
  t.words().filter(fn(x) { x.0 == "更新" && x.5 > 0.5 }).map(fn(x) { (x.0, x.1, x.2, x.3, x.4, x.5) })
}

///|
test "安全, at each width and with either hand: no upgrade waited for, no section of it" {
  for (w, platform) in page_cases {
    let t = setting_tester(Security, w, platform~)
    let at = "\{w} platform \{platform}"
    assert_true(t.find("安全模式已开启") is Some(_), msg=at)
    assert_true(t.find(upgrade_title) is None, msg=at)
  }
}

///|
test "安全, at each width and with either hand: the upgrade's title and what it waits for under the state, above its people, each sentence whole, 更新 beside a station this person may update" {
  for state in upgrade_states {
    let (mode, first, updates) = state
    for (w, platform) in page_cases {
      let t = setting_tester(Security, w, platform~, mode="settings-security-upgrade-" + mode)
      t.run_for(@ui.move_most_ms)
      let at = "\{mode} \{w} platform \{platform}"
      guard t.find("安全模式已开启") is Some((_, state_y)) else { fail("\{at}: no state") }
      guard t.find(upgrade_title) is Some((_, title_y)) else { fail("\{at}: no title") }
      guard t.find(first) is Some((_, first_y)) else { fail("\{at}: no \{first}") }
      // (first after the state, before its people)
      assert_true(state_y < title_y && title_y < first_y, msg=at)
      assert_eq(updates_drawn(t).length(), updates, msg=at)
      if mode == "many" {
        scrolled_to(t, w, "以及另外 3 项")
        assert_true(t.find("等待 周宁 的设备「周宁的 MacBook Air · still.fail 桌面版」：请其在另一台受信任设备上打开「设置 › 安全」并完成一次验证；该设备已不再使用的话，请其将它移除") is Some(_), msg=at)
      }
      let last = if mode == "many" { "以及另外 3 项" } else { first }
      scrolled_to(t, w, "Pixel 9")
      let (_, last_y) = t.find(last).unwrap()
      let (_, people_y) = t.find("Pixel 9").unwrap()
      assert_true(last_y < people_y, msg=at)
      let faults = upgrade_faults(t)
      assert_eq(faults.length(), 0, msg="\{at}: \{Repr(faults)}")
    }
  }
}

///|
test "安全, at each width and with either hand: 更新 sends software.update for that station once, and nothing while it is asked" {
  for case in [("station", "ws1/st2"), ("other", "ws2/st9")] {
    let (mode, station) = case
    for (w, platform) in page_cases {
      let asked : Array[Json] = []
      let answers : Array[(Result[Json, Json]) -> Unit] = []
      let t = setting_tester(Security, w, platform~, mode="settings-security-upgrade-" + mode, over=fn(base) {
        {
          ..base,
          call: fn(name, params, done) {
            if name == "software.update" {
              asked.push(params)
              answers.push(done)
            } else {
              (base.call)(name, params, done)
            }
          },
        }
      })
      t.run_for(@ui.move_most_ms)
      let at = "\{mode} \{w} platform \{platform}"
      let shown = updates_drawn(t)
      guard shown.length() == 1 else { fail("\{at}: \{shown.length()} 更新 drawn") }
      let (_, x, y, bw, bh, _) = shown[0]
      t.tap(x + bw / 2.0, y + bh / 2.0)
      t.frame()
      assert_eq(asked.length(), 1, msg=at)
      assert_eq(asked[0], { "station": Json::string(station), "id": "station" }, msg=at)
      // (pressed again where it was while asked: nothing more sent, a ring in its place)
      t.tap(x + bw / 2.0, y + bh / 2.0)
      t.frame()
      t.run_for(@ui.move_most_ms)
      assert_eq(asked.length(), 1, msg=at)
      assert_eq(updates_drawn(t).length(), 0, msg=at)
      // (answered: 更新 again, as the core says it may be)
      answers[0](Ok(Json::object({})))
      t.run_for(@ui.move_most_ms)
      assert_eq(updates_drawn(t).length(), 1, msg=at)
    }
  }
}

///|
/// What an upgraded workspace's safe mode says to an owner who cannot turn it off or on again (the fixture's `rootText`).
let root_said : String = "安全模式由 Ana 开启"

///|
/// The words of the page that start with `start` (a sentence's first line), drawn and shown.
fn lock_said_from(t : @ui.Tester, start : String) -> Bool {
  t.words().iter().any(fn(x) { x.0.has_prefix(start) && x.5 > 0.5 })
}

///|
/// Whether `words` are drawn whole and shown (not as part of longer words: 开启安全模式 in 重新开启安全模式).
fn drawn_whole(t : @ui.Tester, words : String) -> Bool {
  t.words().iter().any(fn(x) { x.0 == words && x.5 > 0.5 })
}

///|
/// The page in `mode`, safe mode's calls of this device held: each asked of the made-up core as it would be (at work),
/// answered only as the test says (`answer`).
fn lock_held_tester(mode : String, w : Double, platform : Int, asked : Array[(String, Json)], answers : Array[(Result[Json, Json]) -> Unit]) -> @ui.Tester {
  setting_tester(Security, w, platform~, mode~, over=fn(base) {
    {
      ..base,
      call: fn(name, params, done) {
        if name == "lock.confirmSigner" || name == "lock.open" || name == "lock.pair" {
          asked.push((name, params))
          @settings.fixture_lock_doing(name, params) |> ignore
          answers.push(done)
        } else {
          (base.call)(name, params, done)
        }
      },
    }
  })
}

///|
test "安全, at each width and with either hand: let in by its person's own lock without its signer, 验证 asks lock.confirmSigner once, a ring on it meanwhile, then trusted; no approval asked" {
  for (w, platform) in page_cases {
    let asked : Array[(String, Json)] = []
    let answers : Array[(Result[Json, Json]) -> Unit] = []
    let t = lock_held_tester("settings-security-confirm", w, platform, asked, answers)
    t.run_for(@ui.move_most_ms)
    let at = "\{w} platform \{platform}"
    assert_true(lock_said_from(t, "此设备需完成一次验证"), msg=at)
    // (no approval asked: none would let it in, the core refusing it as waiting in no workspace)
    assert_true(t.find("发送批准请求") is None, msg=at)
    let faults = t.audit()
    assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
    scrolled_to(t, w, "验证")
    tap_words(t, "验证")
    t.frame()
    // (pressed again while asked: nothing more sent)
    tap_words(t, "验证")
    t.run_for(@ui.move_most_ms)
    assert_eq(asked.length(), 1, msg=at)
    assert_eq(asked[0].0, "lock.confirmSigner", msg=at)
    assert_eq(asked[0].1, { "workspace": "ws1" }, msg=at)
    @settings.fixture_lock_done()
    answers[0](Ok(Json::null()))
    t.run_for(@ui.move_most_ms)
    assert_false(lock_said_from(t, "此设备需完成一次验证"), msg=at)
    assert_true(t.find("安全模式已开启") is Some(_), msg=at)
  }
}

///|
test "安全, at each width and with either hand: an upgraded workspace on by another owner alone: who and the way out, no 关闭安全模式" {
  for (w, platform) in page_cases {
    let t = setting_tester(Security, w, platform~, mode="settings-security-root")
    let at = "\{w} platform \{platform}"
    assert_true(t.find("安全模式已开启") is Some(_), msg=at)
    scrolled_to(t, w, root_said)
    t.run_for(@ui.move_most_ms)
    assert_true(lock_said_from(t, root_said), msg=at)
    assert_false(drawn_whole(t, "关闭安全模式"), msg=at)
  }
}

///|
test "安全, at each width and with either hand: an upgraded workspace off by another owner alone: who and the way out, no 开启安全模式" {
  for (w, platform) in page_cases {
    let t = setting_tester(Security, w, platform~, mode="settings-security-root-off")
    let at = "\{w} platform \{platform}"
    t.run_for(@ui.move_most_ms)
    assert_true(lock_said_from(t, root_said), msg=at)
    assert_false(drawn_whole(t, "开启安全模式"), msg=at)
    assert_false(drawn_whole(t, "重新开启安全模式"), msg=at)
    let faults = t.audit()
    assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
  }
}

///|
test "安全, at each width and with either hand: off by this person, 重新开启安全模式 asks lock.open once with no page of its own, a ring on it meanwhile, then on" {
  for (w, platform) in page_cases {
    let asked : Array[(String, Json)] = []
    let answers : Array[(Result[Json, Json]) -> Unit] = []
    let t = lock_held_tester("settings-security-again", w, platform, asked, answers)
    t.run_for(@ui.move_most_ms)
    let at = "\{w} platform \{platform}"
    assert_false(drawn_whole(t, "开启安全模式"), msg=at)
    let faults = t.audit()
    assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
    tap_words(t, "重新开启安全模式")
    t.frame()
    tap_words(t, "重新开启安全模式")
    t.run_for(@ui.move_most_ms)
    assert_eq(asked.length(), 1, msg=at)
    assert_eq(asked[0].0, "lock.open", msg=at)
    assert_eq(asked[0].1, { "workspace": "ws1" }, msg=at)
    assert_false(app.nav.pages().contains(Setting(SecurityOpen)), msg=at)
    @settings.fixture_lock_done()
    answers[0](Ok(Json::null()))
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("安全模式已开启") is Some(_), msg=at)
    assert_false(drawn_whole(t, "重新开启安全模式"), msg=at)
  }
}

///|
test "安全, at each width and with either hand: none of its person's devices answering, 我的其它设备都不在了 asks lock.restartOwn once, then whom to ask and nothing to press; their lock begun anew elsewhere, 是我做的，继续 asks lock.forgetOwn once, then the ask to join" {
  for (w, platform) in page_cases {
    for case in [("lock-restart", "我的其它设备都不在了", "lock.restartOwn", "先将你移出再重新添加；"), ("lock-replaced", "是我做的，继续", "lock.forgetOwn", "发送批准请求")] {
      let (mode, label, call, after) = case
      let asked : Array[String] = []
      let t = setting_tester(Security, w, platform~, mode~, over=fn(base) {
        {
          ..base,
          call: fn(name, params, done) {
            if name == call {
              asked.push(name)
            }
            (base.call)(name, params, done)
          },
        }
      })
      t.run_for(@ui.move_most_ms)
      let at = "\{mode} \{w} platform \{platform}"
      assert_true(drawn_whole(t, label), msg=at)
      let faults = t.audit()
      assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
      scrolled_to(t, w, label)
      t.click(Button, label~)
      t.run_for(@ui.move_most_ms)
      assert_eq(asked, [call], msg=at)
      assert_false(drawn_whole(t, label), msg=at)
      let shown = t.words().filter(fn(x) { x.5 > 0.5 }).map(fn(x) { x.0 }).join("")
      assert_true(shown.contains(after), msg="\{at}: \{shown}")
    }
  }
}

///|
test "安全, at each width and with either hand: trusted here, its person's own lock begun elsewhere not naming it: 完成此设备的批准 and 发送批准请求 offered, nothing waiting in front, lock.pair asked (FB-45)" {
  for (w, platform) in page_cases {
    let asked : Array[(String, Json)] = []
    let answers : Array[(Result[Json, Json]) -> Unit] = []
    let t = lock_held_tester("settings-security-own-outside", w, platform, asked, answers)
    t.run_for(@ui.move_most_ms)
    let at = "\{w} platform \{platform}"
    // (still trusted here: its settings page, not the page that waits)
    assert_true(t.find("安全模式已开启") is Some(_), msg=at)
    assert_true(drawn_whole(t, "完成此设备的批准"), msg=at)
    assert_true(lock_said_from(t, "你的其他设备更新了受信任设备列表"), msg=at)
    let faults = t.audit()
    assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
    scrolled_to(t, w, "发送批准请求")
    tap_words(t, "发送批准请求")
    t.run_for(@ui.move_most_ms)
    assert_eq(asked.length(), 1, msg=at)
    assert_eq(asked[0].0, "lock.pair", msg=at)
    assert_eq(asked[0].1, { "workspace": "ws1" }, msg=at)
  }
}

///|
test "安全 trusted here, its own lock not naming it, at 1.3x words on a narrow window: nothing cut or overlapping (FB-45)" {
  let asked : Array[(String, Json)] = []
  let answers : Array[(Result[Json, Json]) -> Unit] = []
  let t = lock_held_tester("settings-security-own-outside", 390.0, 2, asked, answers)
  t.set_font_scale(1.3)
  t.run_for(@ui.move_most_ms)
  assert_true(drawn_whole(t, "完成此设备的批准"))
  let faults = t.audit()
  assert_true(faults.is_empty(), msg=faults.join(" | "))
}

///|
test "工作区设置: legacyOrigin shows 切换为 monoid card and confirm dialog with facts, calls lock.switchToMonoid, hides when cleared, and does not appear in 安全" {
  for (w, platform) in page_cases {
    let legacy = Ref(true)
    let asked : Array[(String, Json)] = []
    let t = setting_tester(Workspace, w, platform~, over=fn(base) {
      {
        ..base,
        call: fn(name, params, done) {
          if name == "lock.switchToMonoid" {
            asked.push((name, params))
            legacy.val = false
            @settings.fixture_changed()
            done(Ok(Json::null()))
          } else {
            (base.call)(name, params, done)
          }
        },
        topic_read: fn(name, params) {
          @settings.fixture_followed()
          let r = (base.topic_read)(name, params)
          if name == "lock" && legacy.val {
            match r.value {
              Some(Object(m)) => {
                let copy = m.copy()
                copy["legacyOrigin"] = Json::string("https://app.still.fail")
                { ..r, value: Some(Json::object(copy)), version: r.version + 1 }
              }
              _ => r
            }
          } else {
            r
          }
        },
      }
    })
    t.run_for(@ui.move_most_ms)
    let at = "\{w} platform \{platform}"
    assert_true(drawn_whole(t, "切换为 monoid"), msg=at)
    assert_true(t.words().map(fn(x) { x.0 }).join("").contains("app.still.fail"), msg=at)
    let faults = t.audit()
    assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
    // Tap the card's primary button to open the iOS 27 confirmation dialog.
    t.click(Button, label="切换为 monoid")
    t.run_for(@ui.move_most_ms)
    assert_true(@sf.presenting(), msg=at)
    assert_true(drawn_whole(t, "当前域名"), msg=at)
    assert_true(drawn_whole(t, "切换后域名"), msg=at)
    assert_true(drawn_whole(t, "app.still.fail"), msg=at)
    assert_true(drawn_whole(t, "app.monoid.build"), msg=at)
    let dlg_faults = t.audit()
    assert_true(dlg_faults.is_empty(), msg=at + " dialog: " + dlg_faults.join(" | "))
    // Confirm inside the dialog (top-most matching button).
    let (bx, by, bw, bh) = t.get(Button, label="切换为 monoid").rect
    t.tap(bx + bw / 2.0, by + bh / 2.0)
    t.run_for(@ui.move_most_ms)
    assert_eq(asked.length(), 1, msg=at)
    assert_eq(asked[0].0, "lock.switchToMonoid", msg=at)
    assert_eq(asked[0].1, { "workspace": "ws1" }, msg=at)
    assert_false(@sf.presenting(), msg=at)
    assert_false(drawn_whole(t, "切换为 monoid"), msg=at)
  }
  // 安全 page must NOT show the workspace switch-to-monoid card even when legacyOrigin is set.
  let sec = setting_tester(Security, 1024.0, platform=0, over=fn(base) {
    {
      ..base,
      topic_read: fn(name, params) {
        let r = (base.topic_read)(name, params)
        if name == "lock" {
          match r.value {
            Some(Object(m)) => {
              let copy = m.copy()
              copy["legacyOrigin"] = Json::string("https://app.still.fail")
              { ..r, value: Some(Json::object(copy)) }
            }
            _ => r
          }
        } else {
          r
        }
      },
    }
  })
  sec.run_for(@ui.move_most_ms)
  assert_false(drawn_whole(sec, "切换为 monoid"))
  // 1.3x font scale on narrow phone passes audit cleanly.
  let narrow = setting_tester(Workspace, 390.0, platform=2, over=fn(base) {
    {
      ..base,
      topic_read: fn(name, params) {
        let r = (base.topic_read)(name, params)
        if name == "lock" {
          match r.value {
            Some(Object(m)) => {
              let copy = m.copy()
              copy["legacyOrigin"] = Json::string("https://app.still.fail")
              { ..r, value: Some(Json::object(copy)) }
            }
            _ => r
          }
        } else {
          r
        }
      },
    }
  })
  narrow.set_font_scale(1.3)
  narrow.run_for(@ui.move_most_ms)
  assert_true(drawn_whole(narrow, "切换为 monoid"))
  let faults = narrow.audit()
  assert_true(faults.is_empty(), msg=faults.join(" | "))
}

///|
test "等待批准页: approver rows show ownerText and appText subtitle cleanly" {
  for (w, platform) in page_cases {
    let t = setting_tester(Security, w, platform~, mode="lock-upgrade", over=fn(base) {
      {
        ..base,
        topic_read: fn(name, params) {
          let r = (base.topic_read)(name, params)
          if name == "lock" {
            let pair : Json = {
              "state": Json::string("code"),
              "approvers": Json::array([
                {
                  "id": Json::string("dev1"),
                  "kind": Json::string("computer"),
                  "nameText": Json::string("Lin 的 MacBook"),
                  "appText": Json::string("still.fail 桌面版"),
                  "showing": Json::boolean(true),
                },
                {
                  "id": Json::string("dev2"),
                  "kind": Json::string("phone"),
                  "nameText": Json::string("Pixel 9"),
                  "ownerText": Json::string("Ana"),
                  "appText": Json::string("monoid Android"),
                  "showing": Json::boolean(true),
                },
              ]),
            }
            let me : Json = { "waiting": Json::boolean(true), "unsigned": Json::boolean(false), "pair": pair }
            { ..r, value: Some({ "available": Json::boolean(true), "locked": Json::boolean(true), "me": me }) }
          } else {
            r
          }
        },
      }
    })
    t.run_for(@ui.move_most_ms)
    let at = "\{w} platform \{platform}"
    assert_true(drawn_whole(t, "Lin 的 MacBook"), msg=at)
    assert_true(drawn_whole(t, "still.fail 桌面版"), msg=at)
    assert_true(drawn_whole(t, "Pixel 9"), msg=at)
    assert_true(drawn_whole(t, "Ana · monoid Android"), msg=at)
    let faults = t.audit()
    assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
  }
}

///|
test "安全: tooOld unprotected station shows tooOld warning without offering 保护 button" {
  for (w, platform) in page_cases {
    let t = setting_tester(Security, w, platform~, over=fn(base) {
      {
        ..base,
        topic_read: fn(name, params) {
          let r = (base.topic_read)(name, params)
          if name == "lock" {
            match r.value {
              Some(Object(m)) => {
                let copy = m.copy()
                copy["owner"] = Json::boolean(true)
                copy["signs"] = Json::boolean(true)
                copy["stations"] = Json::array([
                  { "id": "st1", "name": "Willow", "protected": true },
                  { "id": "st2", "name": "OldBox", "protected": false, "tooOld": true },
                  { "id": "st3", "name": "FreshBox", "protected": false },
                ])
                { ..r, value: Some(Json::object(copy)), version: r.version + 1 }
              }
              _ => r
            }
          } else {
            r
          }
        },
      }
    })
    t.run_for(@ui.move_most_ms)
    let at = "\{w} platform \{platform}"
    scrolled_to(t, w, "OldBox")
    assert_true(t.find(@sf.t("web-pages.security.tooOld")) is Some(_), msg="tooOld note shown: \{at}")
    // Only FreshBox gets a 保护 button; OldBox (tooOld) must NOT get one
    assert_eq(t.all(Button).filter(fn(b) { b.label == @sf.t("web-pages.security.join") }).length(), 1, msg="only non-tooOld station offers Protect: \{at}")
    let faults = t.audit()
    assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
  }
}

///|
/// 等待批准页 dialling devices of several geneses its person's stations keep, none pinned (the core's
/// `pair.approversUnverifiedText`): their names said to be the stations' word alone while it looks and while a code
/// shows, as the personal code step says it; nothing said where the core says nothing.
test "等待批准页: devices named by the stations alone are said unverified while finding, on the code step and once none answered" {
  let words = "这些设备名称来自 station，尚未核实：只输入你面前那台设备上显示的安全码"
  for (w, platform) in page_cases {
    for state in ["finding", "code", "none", "plain"] {
      let t = setting_tester(Security, w, platform~, mode="lock-upgrade", over=fn(base) {
        {
          ..base,
          topic_read: fn(name, params) {
            let r = (base.topic_read)(name, params)
            if name == "lock" {
              let pair : Json = {
                "state": Json::string(if state == "plain" { "finding" } else { state }),
                "approvers": Json::array([
                  {
                    "id": Json::string("dev1"),
                    "kind": Json::string("computer"),
                    "nameText": Json::string("Lin 的 MacBook"),
                    "showing": Json::boolean(state == "code"),
                  },
                ]),
              }
              let pair = match pair {
                Object(m) if state != "plain" => {
                  let copy = m.copy()
                  copy["approversUnverifiedText"] = Json::string(words)
                  Json::object(copy)
                }
                _ => pair
              }
              let me : Json = { "waiting": Json::boolean(true), "unsigned": Json::boolean(false), "pair": pair }
              { ..r, value: Some({ "available": Json::boolean(true), "locked": Json::boolean(true), "me": me }) }
            } else {
              r
            }
          },
        }
      })
      t.run_for(@ui.move_most_ms)
      let at = "\{w} platform \{platform} \{state}"
      assert_true(drawn_whole(t, "Lin 的 MacBook"), msg=at)
      assert_eq(t.find(words) is Some(_), state != "plain", msg=at)
      let faults = t.audit()
      assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
    }
  }
}

///|
/// 安全 in `mode` at `w` (platform `platform`), the calls of the person's own lock asked of it kept in `asked` (answered
/// at once), each topic it reads named in `read`.
fn own_off_tester(mode : String, w : Double, platform : Int, asked : Array[(String, Json)], read : Array[String]) -> @ui.Tester {
  setting_tester(Security, w, platform~, mode~, over=fn(base) {
    {
      ..base,
      call: fn(name, params, done) {
        if name.has_prefix("adb.personal") {
          asked.push((name, params))
          done(Ok(Json::null()))
        } else {
          (base.call)(name, params, done)
        }
      },
      topic_read: fn(name, params) {
        read.push(name)
        (base.topic_read)(name, params)
      },
    }
  })
}

///|
test "安全 with safe mode off, this device off its person's own lock and none of theirs to ask: 发送批准请求 and 我的其它设备都不在了 over the off card, at each width and with either hand (FB-99)" {
  for (w, platform) in page_cases {
    let asked : Array[(String, Json)] = []
    let read : Array[String] = []
    let t = own_off_tester("settings-security-own-off", w, platform, asked, read)
    t.run_for(@ui.move_most_ms)
    let at = "\{w} platform \{platform}"
    assert_true(t.find(@sf.t("web-pages.security.off")) is Some(_), msg=at)
    assert_true(drawn_whole(t, "此设备尚未获批"), msg=at)
    assert_true(lock_said_from(t, "在你的受信任设备上批准这台设备后"), msg=at)
    assert_true(t.find("发送批准请求") is Some(_), msg=at)
    assert_true(t.find("我的其它设备都不在了") is Some(_), msg=at)
    let faults = t.audit()
    assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
    scrolled_to(t, w, "发送批准请求")
    tap_words(t, "发送批准请求")
    t.run_for(@ui.move_most_ms)
    assert_eq(asked.map(fn(a) { a.0 }), ["adb.personalJoin"], msg=at)
    assert_eq(asked[0].1, { "sub": "s" }, msg=at)
    scrolled_to(t, w, "我的其它设备都不在了")
    tap_words(t, "我的其它设备都不在了")
    t.run_for(@ui.move_most_ms)
    assert_eq(asked.map(fn(a) { a.0 }), ["adb.personalJoin", "adb.personalRestart"], msg=at)
  }
}

///|
test "安全 with safe mode off, its person's trusted devices set up again elsewhere: 是我做的，继续 asks adb.personalForget (FB-99)" {
  for (w, platform) in page_cases {
    let asked : Array[(String, Json)] = []
    let read : Array[String] = []
    let t = own_off_tester("settings-security-own-off-replaced", w, platform, asked, read)
    t.run_for(@ui.move_most_ms)
    let at = "\{w} platform \{platform}"
    assert_true(drawn_whole(t, "你的受信任设备被重新设置过"), msg=at)
    assert_true(t.find("发送批准请求") is None, msg=at)
    let faults = t.audit()
    assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
    scrolled_to(t, w, "是我做的，继续")
    tap_words(t, "是我做的，继续")
    t.run_for(@ui.move_most_ms)
    assert_eq(asked.map(fn(a) { a.0 }), ["adb.personalForget"], msg=at)
  }
}

///|
test "安全 with safe mode off, this device on its person's own lock or with none (no `ownStep`): no step offered, 共享调试's topic never read (FB-99)" {
  for (w, platform) in page_cases {
    let asked : Array[(String, Json)] = []
    let read : Array[String] = []
    let t = own_off_tester("settings-security-off-owner", w, platform, asked, read)
    t.run_for(@ui.move_most_ms)
    let at = "\{w} platform \{platform}"
    assert_true(t.find(@sf.t("web-pages.security.off")) is Some(_), msg=at)
    assert_true(t.find("发送批准请求") is None, msg=at)
    assert_false(read.contains("adbShare"), msg=at)
    // (an owner's 开启安全模式 at the card's foot, concentric with its corner: before, 24 from both edges of a corner of 26)
    assert_true(t.find("开启安全模式") is Some(_), msg=at)
    let faults = t.audit()
    assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
  }
}

///|
test "安全 off, this device off its own lock, at 1.3x words on a narrow window: nothing cut or overlapping (FB-99)" {
  let asked : Array[(String, Json)] = []
  let read : Array[String] = []
  let t = own_off_tester("settings-security-own-off", 390.0, 2, asked, read)
  t.set_font_scale(1.3)
  t.run_for(@ui.move_most_ms)
  assert_true(drawn_whole(t, "此设备尚未获批"))
  let faults = t.audit()
  assert_true(faults.is_empty(), msg=faults.join(" | "))
}

///|
test "安全: mixed-brand card shows on still.fail with guide button and on monoid without guide button, preserving still.fail brand name" {
  for (w, platform) in page_cases {
    let at = "\{w} platform \{platform}"
    // still.fail client: warning card + migration guide button above 我的设备
    let t = setting_tester(Security, w, platform~, mode="settings-security-mixed")
    t.run_for(@ui.move_most_ms)
    assert_true(drawn_whole(t, "检测到混用 still.fail 与 monoid"), msg=at)
    assert_true(t.find("建议在下方移除旧的 still.fail 设备并停用当前客户端") is Some(_), msg=at)
    assert_true(t.query(Button, label="查看迁移指引") is Some(_), msg=at)
    let faults = t.audit()
    assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
    t.click(Button, label="查看迁移指引")
    t.run_for(@ui.move_most_ms)
    assert_true(@sf.presenting(), msg=at)
    assert_true(t.find("迁移至 monoid") is Some(_), msg=at)
    assert_true(t.find("无需迁移数据") is Some(_), msg=at)
    @sf.close_presented()
    t.run_for(@ui.move_most_ms)

    // monoid client: warning card preserves literal "still.fail" (not replaced by branded()), no guide button
    let m = setting_tester(Security, w, platform~, mode="settings-security-mixed", env=[("MBUI_PRODUCT", "monoid")])
    m.run_for(@ui.move_most_ms)
    assert_true(drawn_whole(m, "检测到混用 still.fail 与 monoid"), msg=at + " monoid")
    assert_true(m.find("建议在下方移除旧的 still.fail 设备。") is Some(_), msg=at + " monoid")
    assert_true(m.find("停用当前客户端") is None, msg=at + " monoid")
    assert_true(m.query(Button, label="查看迁移指引") is None, msg=at + " monoid")
    let m_faults = m.audit()
    assert_true(m_faults.is_empty(), msg=at + " monoid: " + m_faults.join(" | "))
  }
  // 1.3x font scale on narrow phone: zero clip or overlap
  let big = setting_tester(Security, 390.0, platform=2, mode="settings-security-mixed")
  big.set_font_scale(1.3)
  big.run_for(@ui.move_most_ms)
  assert_true(drawn_whole(big, "检测到混用 still.fail 与 monoid"))
  let big_faults = big.audit()
  assert_true(big_faults.is_empty(), msg=big_faults.join(" | "))
}
