// 记忆 (memory.mbt) alone, at each width, with a finger and with a mouse: the workspace's shared memory by its parts,
// each row with its recent diff and change tag, opening its page.

///|
test "记忆, at each width and with either hand: the workspace's shared memory by its parts, each row opening its page" {
  for case in page_cases {
    let (w, platform) = case
    let t = setting_tester(Memories, w, platform~)
    let at = "\{w} platform \{platform}"
    // the workspace's memory: its global memory by its parts, its projects, the other skills, the station's own folded
    assert_true(t.find("全局记忆") is Some(_), msg=at)
    assert_true(t.find("习惯") is Some(_), msg=at)
    assert_true(t.find("发布流程") is Some(_), msg=at)
    assert_true(t.find("周报") is Some(_), msg=at)
    assert_true(t.find("pdf、xlsx") is Some(_), msg=at)
    t.tap_text("发布流程")
    t.run_for(@ui.move_most_ms)
    assert_true(app.nav.top() == Setting(MemoryDoc("ws1/st1", "发布流程", 0)), msg=at)
  }
}

///|
test "记忆: the station's own skills folded open and shut again" {
  let t = setting_tester(Memories, 390.0, platform=2)
  let row = fn() { t.words().any(fn(w) { w.0 == "xlsx" && w.5 > 0.5 }) }
  assert_true(t.find("pdf、xlsx") is Some(_))
  assert_false(row())
  t.tap_text("内置 skill")
  t.run_for(@ui.move_most_ms)
  assert_true(row())
  t.tap_text("内置 skill")
  t.run_for(@ui.move_most_ms)
  assert_false(row())
}

///|
fn memory_many_json(n_skills : Int) -> Json {
  let skills : Array[Json] = []
  for i in 0..<n_skills {
    let grp = if i < 2 { "project" } else { "skill" }
    let diff : Array[Json] = if i % 4 == 0 {
      [
        Json::array([Json::string("@"), Json::string("@@ -1,2 +1,2 @@")]),
        Json::array([Json::string("-"), Json::string("旧规则 \{i}")]),
        Json::array([Json::string("+"), Json::string("新规则 \{i}")]),
      ]
    } else {
      []
    }
    skills.push(
      {
        "name": Json::string("skill-\{i}"),
        "group": Json::string(grp),
        "line": Json::string("说明行 \{i}"),
        "size": Json::string("4 KB"),
        "whenChanged": Json::string(if i % 4 == 0 { "今天" } else { "" }),
        "diff": Json::array(diff),
        "pages": [
          {
            "key": Json::string(""),
            "label": Json::string("总览"),
            "text": Json::string("## 步骤\n\n1. 改版本号\n2. 写更新说明\n3. 打包并上传"),
          },
        ],
      },
    )
  }
  skills.push(
    {
      "name": Json::string("builtin-alpha"),
      "group": Json::string("builtin"),
      "line": Json::string("内置说明"),
      "size": Json::string("2 KB"),
      "pages": [
        {
          "key": Json::string(""),
          "label": Json::string("总览"),
          "text": Json::string("## 步骤\n\n1. 改版本号\n2. 写更新说明\n3. 打包并上传"),
        },
      ],
    },
  )
  {
    "global": {
      "size": Json::string("12 KB"),
      "sections": [
        {
          "title": Json::string("总原则"),
          "text": Json::string("- 第一条规则\n- 第二条规则"),
          "note": Json::string("6 KB"),
        },
      ],
    },
    "skills": Json::array(skills),
  }
}

///|
fn memory_window_open(n_skills : Int, w? : Double = 390.0, platform? : Int = 2) -> (@ui.Tester, Int) {
  let payload = memory_many_json(n_skills)
  let t = setting_tester(
    Memories,
    w,
    platform~,
    h=844.0,
    host=fn(h) { h.tree_frames_from_now() },
    over=fn(base) {
      {
        ..base,
        topic_read: fn(name, params) {
          if name == "memory" {
            { value: Some(payload), error: None, version: 1 }
          } else {
            (base.topic_read)(name, params)
          }
        },
      }
    },
  )
  t.run_for(@ui.move_most_ms)
  let made = t.tree_frames().fold(init=0, fn(s, f) { s + f.made })
  (t, made)
}

///|
test "记忆: opening with 24 vs 60 skills with diffs builds O(viewport) nodes, recycles on scroll, and routes recycled taps accurately" {
  let (_, made_few) = memory_window_open(3)
  let (t24, made_24) = memory_window_open(24)
  assert_true(t24.find("skill-0") is Some(_), msg="first skill visible")
  assert_true(t24.find("skill-23") is None, msg="far off-screen skill not built on open")
  let (t60, made_60) = memory_window_open(60)
  assert_true(t60.find("skill-0") is Some(_), msg="first skill of 60 visible")
  assert_true(t60.find("skill-59") is None, msg="last skill of 60 not built on open")
  assert_true(made_24 > made_few, msg="24 skills make more than 3: \{made_24} vs \{made_few}")
  assert_eq(made_24, made_60, msg="opening 24 vs 60 skills must build equal O(viewport) nodes: \{made_24} vs \{made_60}")
  assert_eq(t60.audit().filter(fn(f) { !f.has_prefix("info:") }), [], msg="no audit faults on 60-skill narrow page")

  // Scroll to the bottom of the 60-skill list, verify recycling bounds new nodes, and tap the last recycled skill.
  t60.tree_frames_from_now()
  let mut steps = 0
  while t60.find("skill-59") is None && steps < 40 {
    t60.wheel(195.0, 422.0, 600.0)
    t60.run_for(@ui.move_most_ms)
    steps += 1
  }
  assert_true(t60.find("skill-59") is Some(_), msg="scrolled to last skill-59")
  assert_true(t60.find("skill-0") is None, msg="top skill-0 recycled out of viewport")
  assert_true(t60.find("新规则 56") is Some(_), msg="recycled diff row refreshed content to skill-56")
  assert_true(t60.find("新规则 0") is None, msg="old diff content from skill-0 evicted")
  let scroll_made = t60.tree_frames().fold(init=0, fn(s, f) { s + f.made })
  assert_true(
    scroll_made < made_60 * 2,
    msg="scrolling through all 60 skills (15 with inline diffs) must recycle blocks: scroll_made=\{scroll_made}, open=\{made_60}",
  )
  // Tap recycled diff row (skill-56) on narrow.
  t60.tap_text("skill-56")
  t60.run_for(@ui.move_most_ms)
  assert_true(app.nav.top() == Setting(MemoryDoc("ws1/st1", "skill-56", 0)), msg="recycled diff row tap must open skill-56")

  // Wide layout also stays O(viewport) with zero audit faults, recycles on scroll, and routes recycled plain row taps.
  let (_, wide_24) = memory_window_open(24, w=1280.0, platform=0)
  let (tw60, wide_60) = memory_window_open(60, w=1280.0, platform=0)
  assert_eq(wide_24, wide_60, msg="wide 24 vs 60 skills must build equal O(viewport) nodes: \{wide_24} vs \{wide_60}")
  assert_eq(tw60.audit().filter(fn(f) { !f.has_prefix("info:") }), [], msg="no audit faults on 60-skill wide page")
  let mut wsteps = 0
  while tw60.find("skill-59") is None && wsteps < 40 {
    tw60.wheel(640.0, 422.0, 600.0)
    tw60.run_for(@ui.move_most_ms)
    wsteps += 1
  }
  assert_true(tw60.find("skill-59") is Some(_), msg="wide scrolled to last skill-59")
  tw60.tap_text("skill-59")
  tw60.run_for(@ui.move_most_ms)
  assert_true(app.nav.top() == Setting(MemoryDoc("ws1/st1", "skill-59", 0)), msg="recycled plain row tap must open skill-59")
}

///|
test "记忆: duplicate skill names with #suffix, global section 0 fallback diff, and plain-to-diff live refresh" {
  let make_payload = fn(with_diff : Bool) -> Json {
    let foo_diff : Array[Json] = if with_diff {
      [
        Json::array([Json::string("-"), Json::string("旧内容")]),
        Json::array([Json::string("+"), Json::string("新内容")]),
      ]
    } else {
      []
    }
    {
      "global": {
        "size": Json::string("4 KB"),
        "whenChanged": Json::string("刚刚"),
        "diff": [
          Json::array([Json::string("-"), Json::string("全局旧行")]),
          Json::array([Json::string("+"), Json::string("全局新行")]),
        ],
        "sections": [
          { "title": Json::string("开头"), "text": Json::string("全局摘要"), "note": Json::string("1 KB") },
        ],
      },
      "skills": [
        { "name": Json::string("foo#1"), "group": Json::string("skill"), "line": Json::string("带井号"), "size": Json::string("1 KB") },
        { "name": Json::string("foo"), "group": Json::string("skill"), "line": Json::string("第一个"), "size": Json::string("1 KB"), "diff": Json::array(foo_diff) },
        { "name": Json::string("foo"), "group": Json::string("skill"), "line": Json::string("第二个"), "size": Json::string("1 KB") },
      ],
    }
  }
  let payload : @signals.Signal[Json] = @signals.signal(make_payload(false))
  let t = setting_tester(
    Memories,
    390.0,
    platform=2,
    h=844.0,
    over=fn(base) {
      {
        ..base,
        topic_read: fn(name, params) {
          if name == "memory" {
            { value: Some(payload.get()), error: None, version: 1 }
          } else {
            (base.topic_read)(name, params)
          }
        },
      }
    },
  )
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("全局新行") is Some(_), msg="global section 0 inherits global.diff")
  assert_true(t.find("刚刚") is Some(_), msg="global section 0 inherits global.whenChanged")
  assert_true(t.find("带井号") is Some(_), msg="foo#1 rendered")
  assert_true(t.find("第一个") is Some(_), msg="first foo rendered")
  assert_true(t.find("第二个") is Some(_), msg="second duplicate foo rendered without key collision")
  assert_true(t.find("新内容") is None, msg="foo initially plain")
  assert_eq(t.audit().filter(fn(f) { !f.has_prefix("info:") }), [], msg="no faults before plain->diff transition")

  // Live refresh transitions first `foo` from plain (kind 0) to diff (kind 1) and back cleanly.
  payload.set(make_payload(true))
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("新内容") is Some(_), msg="foo transitioned to diff block")
  assert_true(t.find("第二个") is Some(_), msg="duplicate foo still rendered")
  assert_eq(t.audit().filter(fn(f) { !f.has_prefix("info:") }), [], msg="no faults after plain->diff transition")

  payload.set(make_payload(false))
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("新内容") is None, msg="foo transitioned back to plain block")
  assert_true(t.find("第一个") is Some(_), msg="foo summary restored")
  assert_eq(t.audit().filter(fn(f) { !f.has_prefix("info:") }), [], msg="no faults after diff->plain transition")
}

///|
/// 记忆 with no global memory yet, the viewer a member of `role`.
fn memory_none_tester(w : Double, platform : Int, role : String) -> @ui.Tester {
  let none : Json = {
    "global": { "path": "MEMORY.md", "text": "", "size": "0 B", "sections": [] },
    "skills": [],
  }
  setting_tester(Memories, w, platform~, over=fn(base) {
    {
      ..base,
      topic_read: fn(name, params) {
        if name == "memory" {
          { value: Some(none), error: None, version: 1 }
        } else if name == "workspace" {
          let read = (base.topic_read)(name, params)
          match read.value {
            Some(Object(m)) => {
              let v = m.copy()
              v["role"] = Json::string(role)
              { ..read, value: Some(Json::object(v)) }
            }
            _ => read
          }
        } else {
          (base.topic_read)(name, params)
        }
      },
    }
  })
}

///|
test "记忆 with no global memory yet: who may write it adds it there, its page opening; a read-only member sees it is empty" {
  for case in page_cases {
    let (w, platform) = case
    let at = "\{w} platform \{platform}"
    let t = memory_none_tester(w, platform, "owner")
    assert_true(t.find("添加全局记忆") is Some(_), msg=at)
    t.tap_text("添加全局记忆")
    t.run_for(@ui.move_most_ms)
    assert_true(app.nav.top() == Setting(MemoryDoc("ws1/st1", "", 0)), msg=at)
    // (its page opens to be written: no second press on 编辑)
    t.run_for(@ui.move_most_ms)
    assert_true(t.find("MEMORY.md ·") is Some(_), msg="\{at}: editing at once: \{t.drawn_text()}")
    let ro = memory_none_tester(w, platform, "viewer")
    assert_true(ro.find("添加全局记忆") is None, msg=at)
    assert_true(ro.find("（空）") is Some(_), msg=at)
  }
}
