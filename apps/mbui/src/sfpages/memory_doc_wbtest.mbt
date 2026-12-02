// One of a station's memory pages (memory_doc.mbt) alone, at each width, with a finger and with a mouse: a skill, what
// it is and when it is read, sharing it, its pages picked by their pills; the global memory a part at a time.

///|
test "a skill's memory page, at each width and with either hand: what it is and when it is read, its pages picked by their pills" {
  for case in page_cases {
    let (w, platform) = case
    let t = setting_tester(MemoryDoc("ws1/st1", "发布流程", 0), w, platform~)
    let at = "\{w} platform \{platform}"
    assert_true(t.find("项目记忆 · 读取时机") is Some(_), msg="\{at}: what it is, the core's")
    assert_true(t.find("发布新版本时") is Some(_), msg=at)
    // its SKILL.md first, then the file picked: every pill there, none out of the row
    assert_true(t.find("总览") is Some(_) && t.find("checklist") is Some(_), msg=at)
    assert_eq(t.squeeze_faults(), [], msg=at)
    t.click(Tab, label="checklist")
    t.draw()
    assert_true(t.find("签名") is Some(_), msg="\{at}: the file's text")
  }
}

///|
test "the global memory's page, at each width and with either hand: when it is read, its parts picked by their pills" {
  for case in page_cases {
    let (w, platform) = case
    let t = setting_tester(MemoryDoc("ws1/st1", "", 0), w, platform~)
    let at = "\{w} platform \{platform}"
    assert_true(t.find("全局记忆") is Some(_), msg=at)
    assert_true(t.find("习惯") is Some(_), msg="\{at}: its parts' pills")
    assert_eq(t.squeeze_faults(), [], msg=at)
  }
}

///|
/// A memory page's tester whose calls to the core are kept in `calls` as they go on to the fixture.
fn memory_edit_tester(
  route : @settings.Route,
  w : Double,
  platform : Int,
  calls : Array[(String, Json)],
  mode? : String = "settings",
) -> @ui.Tester {
  setting_tester(route, w, platform~, mode~, over=fn(base) {
    {
      ..base,
      call: fn(name, params, done) {
        calls.push((name, params))
        (base.call)(name, params, done)
      },
    }
  })
}

///|
fn memory_puts(calls : Array[(String, Json)]) -> Array[Json] {
  calls.filter(fn(c) { c.0 == "memory.put" }).map(fn(c) { c.1 })
}

///|
test "the global memory edited, at each width and with either hand: its whole Markdown in a field, saved with the hash of what was read, back to reading" {
  let text = "# 记忆\n\n这台机器上的 agent 共用的记忆。\n\n## 习惯\n\n- 提交前先跑测试\n- 说明写成完整的句子\n"
  for case in page_cases {
    let (w, platform) = case
    let at = "\{w} platform \{platform}"
    let calls : Array[(String, Json)] = []
    let t = memory_edit_tester(MemoryDoc("ws1/st1", "", 1), w, platform, calls)
    t.click(Button, label="编辑")
    t.run_for(@ui.move_most_ms)
    // which file and how large, the pills gone (what is edited is the whole file, not a part)
    assert_true(t.find("MEMORY.md · 120 B") is Some(_), msg=at)
    assert_true(t.find("开头") is None, msg="\{at}: no pills while editing")
    assert_true(t.find("保存") is Some(_) && t.find("取消") is Some(_), msg=at)
    t.click(TextField, label="全局记忆")
    assert_eq(t.field_words(), text, msg="\{at}: the whole file, its headings and all")
    t.type_text("- 新的一条\n")
    t.click(Button, label="保存")
    t.run_for(@ui.move_most_ms)
    let puts = memory_puts(calls)
    assert_eq(puts.length(), 1, msg=at)
    assert_eq(@settings.text(Some(puts[0]), "path"), "MEMORY.md", msg=at)
    assert_eq(@settings.text(Some(puts[0]), "station"), "ws1/st1", msg=at)
    let sent = @settings.text(Some(puts[0]), "text")
    assert_true(sent.contains("- 新的一条\n") && sent.contains("## 习惯") && sent.length() == text.length() + 7, msg="\{at}: \{sent}")
    assert_eq(@settings.text(Some(puts[0]), "baseHash"), @zip.sha256(@utf8.encode(text)), msg="\{at}: the hash of what was read")
    // saved: reading again, 编辑 back at its head
    assert_true(t.find("MEMORY.md ·") is None, msg=at)
    assert_true(t.find("习惯") is Some(_), msg=at)
  }
}

///|
test "a skill's SKILL.md and a page beside it edited as they are, front matter and all" {
  let calls : Array[(String, Json)] = []
  let t = memory_edit_tester(MemoryDoc("ws1/st1", "发布流程", 0), 390.0, 2, calls)
  t.click(Button, label="编辑")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("skills/发布流程/SKILL.md · 140 B") is Some(_))
  t.click(TextField, label="发布流程")
  assert_true(t.field_words().has_prefix("---\nname: 发布流程\ndescription: 项目记忆：发布新版本时\n---\n"))
  // 取消 with nothing changed: back to reading at once, nothing asked
  t.click(Button, label="取消")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("总览") is Some(_))
  t.click(Tab, label="checklist")
  t.draw()
  t.click(Button, label="编辑")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("skills/发布流程/checklist.md · 17 B") is Some(_))
  t.click(TextField, label="发布流程")
  t.type_text("\n- 公证")
  t.click(Button, label="保存")
  t.run_for(@ui.move_most_ms)
  let puts = memory_puts(calls)
  assert_eq(puts.length(), 1)
  assert_eq(@settings.text(Some(puts[0]), "path"), "skills/发布流程/checklist.md")
  let sent = @settings.text(Some(puts[0]), "text")
  assert_true(sent.contains("- 签名") && sent.contains("- 截图") && sent.contains("- 公证"), msg=sent)
}

///|
test "no 编辑 where the file is not the person's to write: a station's built-in skill" {
  let t = setting_tester(MemoryDoc("ws1/st1", "pdf", 0), 390.0, platform=2)
  assert_true(t.find("读写 PDF") is Some(_))
  assert_true(t.find("编辑") is None)
}

///|
test "an edit changed since it was read: refused, said, read again or written over at the person's word" {
  let calls : Array[(String, Json)] = []
  let t = memory_edit_tester(MemoryDoc("ws1/st1", "", 0), 390.0, 2, calls, mode="settings-memory-conflict")
  t.click(Button, label="编辑")
  t.run_for(@ui.move_most_ms)
  t.click(TextField, label="全局记忆")
  t.type_text("- 我的修改\n")
  t.click(Button, label="保存")
  t.run_for(@ui.move_most_ms)
  // refused (409): still editing, the conflict told with its two ways on, 保存 held back
  assert_true(t.find("重新加载") is Some(_) && t.find("覆盖保存") is Some(_))
  assert_true(t.words().any(fn(w) { w.0.contains("编辑期间这个文件被改动了") }))
  // read again, asked of the station (the page's read, not brought up to date by the refusal, still the old one): the
  // agent's change in the field, the person's let go, no conflict told again
  t.click(Button, label="重新加载")
  t.run_for(@ui.move_most_ms)
  assert_true(calls.any(fn(c) { c.0 == "memory.get" }))
  assert_true(t.find("重新加载") is None)
  t.click(TextField, label="全局记忆")
  assert_true(t.field_words().contains("agent 刚补的一条"))
  assert_false(t.field_words().contains("我的修改"))
  // and written over, sent without a hash
  t.type_text("- 再改一次\n")
  t.click(Button, label="保存")
  t.run_for(@ui.move_most_ms)
  let puts = memory_puts(calls)
  assert_eq(puts.length(), 2)
  assert_true(@settings.text(Some(puts[1]), "baseHash") != "")
  assert_true(t.find("MEMORY.md ·") is None, msg="saved with the hash of what was read again")
}

///|
test "覆盖保存 sends no hash" {
  let calls : Array[(String, Json)] = []
  let t = memory_edit_tester(MemoryDoc("ws1/st1", "", 0), 390.0, 2, calls, mode="settings-memory-conflict")
  t.click(Button, label="编辑")
  t.run_for(@ui.move_most_ms)
  t.click(TextField, label="全局记忆")
  t.type_text("- 我的修改\n")
  t.click(Button, label="保存")
  t.run_for(@ui.move_most_ms)
  t.click(Button, label="覆盖保存")
  t.run_for(@ui.move_most_ms)
  let puts = memory_puts(calls)
  assert_eq(puts.length(), 2)
  assert_eq(@settings.text(Some(puts[1]), "baseHash"), "")
  assert_true(@settings.text(Some(puts[1]), "text").contains("我的修改"))
  assert_true(t.find("覆盖保存") is None)
}

///|
test "leaving an edit with changes asks first; without, it goes at once" {
  let calls : Array[(String, Json)] = []
  let t = memory_edit_tester(MemoryDoc("ws1/st1", "", 0), 390.0, 2, calls)
  t.click(Button, label="编辑")
  t.run_for(@ui.move_most_ms)
  t.click(TextField, label="全局记忆")
  t.type_text("x")
  t.click(Button, label="取消")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("放弃修改？") is Some(_))
  t.click(Button, label="放弃修改")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("放弃修改？") is None && t.find("MEMORY.md ·") is None)
  assert_eq(memory_puts(calls).length(), 0)
}

///|
test "no 编辑 for a read-only member" {
  let t = setting_tester(MemoryDoc("ws1/st1", "", 0), 390.0, platform=2, over=fn(base) {
    {
      ..base,
      topic_read: fn(name, params) {
        let read = (base.topic_read)(name, params)
        match (name, read.value) {
          ("workspace", Some(Object(m))) => {
            let v = m.copy()
            v["role"] = Json::string("viewer")
            { ..read, value: Some(Json::object(v)) }
          }
          _ => read
        }
      },
    }
  })
  assert_true(t.find("全局记忆") is Some(_))
  assert_true(t.find("编辑") is None)
}

///|
test "no 编辑 while the viewer's role is not known yet; an old station's refusal says to update it" {
  let t = setting_tester(MemoryDoc("ws1/st1", "", 0), 390.0, platform=2, over=fn(base) {
    {
      ..base,
      topic_read: fn(name, params) {
        let read = (base.topic_read)(name, params)
        match (name, read.value) {
          ("workspace", Some(Object(m))) => {
            let v = m.copy()
            v.remove("role")
            { ..read, value: Some(Json::object(v)) }
          }
          _ => read
        }
      },
    }
  })
  assert_true(t.find("全局记忆") is Some(_))
  assert_true(t.find("编辑") is None, msg="no role yet")
  let old = setting_tester(MemoryDoc("ws1/st1", "", 0), 390.0, platform=2, over=fn(base) {
    {
      ..base,
      call: fn(name, params, done) {
        if name == "memory.put" {
          done(Err(Json::object({ "code": Json::string("http_404"), "status": Json::number(404.0), "message": Json::string("no route") })))
        } else {
          (base.call)(name, params, done)
        }
      },
    }
  })
  old.click(Button, label="编辑")
  old.run_for(@ui.move_most_ms)
  old.click(TextField, label="全局记忆")
  old.type_text("x")
  old.click(Button, label="保存")
  old.run_for(@ui.move_most_ms)
  assert_true(old.words().any(fn(w) { w.0.contains("这台 station 版本较旧") }), msg=old.drawn_text())
}

///|
test "a page of a skill being edited, another page put before it meanwhile: no conflict told, the file followed by its path" {
  let more : @signals.Signal[Bool] = @signals.signal(false)
  let t = setting_tester(MemoryDoc("ws1/st1", "发布流程", 0), 390.0, platform=2, over=fn(base) {
    {
      ..base,
      topic_read: fn(name, params) {
        let read = (base.topic_read)(name, params)
        guard name == "memory" && more.get() else { return read }
        // (a.md put before checklist.md: the pages one more, checklist's place moved on)
        let skills = items(read.value, "skills").map(fn(k) {
          guard text(Some(k), "name") == "发布流程" else { return k }
          guard k is Object(m) else { return k }
          let m = m.copy()
          let page_a = Json::object({ "key": Json::string("a.md"), "label": Json::string("a"), "text": Json::string("- 另一页") })
          let file_a = Json::object({ "name": Json::string("a.md"), "label": Json::string("a"), "text": Json::string("- 另一页") })
          let pages = items(Some(k), "pages")
          m["pages"] = Json::array([pages[0], page_a, ..pages[1:]])
          m["files"] = Json::array([file_a, ..items(Some(k), "files")])
          Json::object(m)
        })
        match read.value {
          Some(Object(v)) => {
            let v = v.copy()
            v["skills"] = Json::array(skills)
            { ..read, value: Some(Json::object(v)) }
          }
          _ => read
        }
      },
    }
  })
  t.click(Tab, label="checklist")
  t.draw()
  t.click(Button, label="编辑")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("skills/发布流程/checklist.md ·") is Some(_))
  more.set(true)
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("重新加载") is None, msg="no conflict: \{t.drawn_text()}")
}

///|
test "a skill gone meanwhile (the station's 404 says so) is told as gone, not as an old station" {
  let t = setting_tester(MemoryDoc("ws1/st1", "发布流程", 0), 390.0, platform=2, over=fn(base) {
    {
      ..base,
      call: fn(name, params, done) {
        if name == "memory.put" {
          done(Err(Json::object({ "code": Json::string("http_404"), "status": Json::number(404.0), "message": Json::string("no such skill") })))
        } else {
          (base.call)(name, params, done)
        }
      },
    }
  })
  t.click(Button, label="编辑")
  t.run_for(@ui.move_most_ms)
  t.click(TextField, label="发布流程")
  t.type_text("x")
  t.click(Button, label="保存")
  t.run_for(@ui.move_most_ms)
  assert_true(t.words().any(fn(w) { w.0.contains("此 station 上已不存在该项") }), msg=t.drawn_text())
  assert_false(t.words().any(fn(w) { w.0.contains("版本较旧") }))
}
