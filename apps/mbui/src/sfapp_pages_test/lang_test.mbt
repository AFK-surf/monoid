///|
/// The app over a fixture, the device's language `locale` (its host's MBUI_LOCALE), the core's prefs saying `lang` when
/// given.
fn lang_tester(mode : String, locale : String, lang? : String) -> @ui.Tester {
  new_run()
  let base = fixture(mode)
  let src : Source = {
    ..base,
    topic_read: fn(name, params) {
      let got = base.topic(name, params).get().snapshot()
      match (name, lang, got.value) {
        ("prefs", Some(l), Some(Object(m))) => {
          let o = m.copy()
          o["lang"] = Json::string(l)
          { ..got, value: Some(Json::object(o)) }
        }
        _ => got
      }
    },
  }
  @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=844.0, env=[("MBUI_LOCALE", locale)], platform=2)
}

///|
test "English: the sign-in page of a phone in English, as still.fail's Android app says it" {
  let t = lang_tester("signin", "en-US")
  assert_true(t.find("Keep your agents working") is Some(_))
  assert_true(t.find("Sign in or sign up") is Some(_))
  assert_true(t.find("让 agent 持续工作") is None)
}

///|
test "Chinese: a phone in Chinese, or one that says no language" {
  for locale in ["zh-Hans-CN", ""] {
    let t = lang_tester("signin", locale)
    assert_true(t.find("让 agent 持续工作") is Some(_))
    assert_true(t.find("登录或注册") is Some(_))
  }
}

///|
test "English: chosen in the core's prefs (its `lang`), over a phone in Chinese; Home and its words" {
  let t = lang_tester("home", "zh-CN", lang="en")
  assert_true(t.find("Search everything") is Some(_))
  assert_true(t.find("搜索全部内容") is None)
  // the core's own words (the rows', the days', the workspace's name) as it said them
  assert_true(t.find("整理发布清单") is Some(_))
  assert_true(t.find("今天") is Some(_))
  // and back to Chinese as the core says so
  let t = lang_tester("home", "en-US", lang="zh")
  assert_true(t.find("搜索全部内容") is Some(_))
}

///|
test "Traditional Chinese, Japanese, and Korean: device locale and prefs override" {
  for case in [
    ("zh-Hant-TW", "zh-TW", "common.language.system"),
    ("zh-HK", "zh-TW", "common.language.system"),
    ("ja-JP", "ja", "common.language.system"),
    ("ko-KR", "ko", "common.language.system"),
  ] {
    let (locale, expected, probe_key) = case
    let t = lang_tester("signin", locale)
    assert_eq(@sf.language(), expected, msg=locale)
    let word = @sf.t(probe_key)
    assert_true(word != "" && word != probe_key, msg=locale)
    assert_true(t.audit().is_empty(), msg="\{locale}: \{Repr(t.audit())}")
  }
  // Core prefs override device locale for all 5 languages
  for case in [
    ("zh", "搜索全部内容"),
    ("zh-TW", "搜尋全部內容"),
    ("en", "Search everything"),
    ("ja", "すべて検索"),
    ("ko", "전체 검색"),
  ] {
    let (lang, search_word) = case
    let t = lang_tester("home", "en-US", lang~)
    assert_eq(@sf.language(), lang, msg=lang)
    assert_true(t.find(search_word) is Some(_), msg="\{lang}: \{search_word}")
    assert_true(t.audit().is_empty(), msg="\{lang}: \{Repr(t.audit())}")
  }
}

///|
test "Appearance language picker lists all 6 options and passes audit at narrow 320pt and 1.3x font scale" {
  for (w, h, scale, platform) in [(320.0, 844.0, 1.0, 2), (390.0, 844.0, 1.3, 2), (1280.0, 840.0, 1.0, 0)] {
    new_run()
    let sets : Array[Json] = []
    let base = fixture("settings")
    let src : Source = {
      ..base,
      call: fn(name, params, done) {
        if name == "prefs.set" {
          sets.push(params)
        }
        (base.call)(name, params, done)
      },
    }
    let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h~, platform~)
    t.set_font_scale(scale)
    open_setting("appearance")
    t.draw()
    t.run_for(@ui.move_most_ms)
    if platform == 2 {
      t.drag(w / 2.0, 700.0, 0.0, -520.0)
      t.run_for(@ui.move_most_ms)
      if t.find(@sf.t("common.language")) is None {
        t.drag(w / 2.0, 700.0, 0.0, -400.0)
        t.run_for(@ui.move_most_ms)
      }
    } else {
      t.wheel(w - 200.0, 450.0, 1200.0)
      t.run_for(@ui.move_most_ms)
    }
    let page_faults = fn() {
      t.audit().filter(fn(f) { !(f.contains("ui/src/controls/edge_node.mbt:") && f.contains("sfdesk/pane_view.mbt:")) })
    }
    assert_eq(page_faults(), [], msg="closed \{w}x\{scale}: \{Repr(page_faults())}")
    // Open the language picker button (the button on the 语言 row)
    let (_, ly) = t.find(@sf.t("common.language")).unwrap()
    let lang_btn = t.all(Button).filter(fn(n) { (n.rect.1 - ly).abs() < 80.0 && n.label == @sf.t("common.language.system") })
    assert_eq(lang_btn.length(), 1, msg="language button at \{w}x\{scale}")
    let (bx, by, bw, bh) = lang_btn[0].rect
    t.tap(bx + bw / 2.0, by + bh / 2.0)
    t.draw()
    t.run_for(@ui.move_most_ms)
    for autonym in ["简体中文", "繁體中文", "English", "日本語", "한국어"] {
      assert_true(t.find(autonym) is Some(_), msg="picker option \{autonym} at \{w}x\{scale}")
    }
    assert_eq(page_faults(), [], msg="open \{w}x\{scale}: \{Repr(page_faults())}")
    t.tap_text("日本語")
    assert_true(sets.iter().any(fn(j) { j.stringify().contains("\"language\":\"ja\"") }), msg="picked ja at \{w}x\{scale}")
    assert_eq(@sf.language(), "ja", msg="live language switched at \{w}x\{scale}")
    @sf.set_language(None)
  }
}
