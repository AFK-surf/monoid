///|
fn rmc_visible_rows(t : @ui.Tester) -> Array[@ui.SemNode] {
  t.semantics().filter(fn(s) {
    !s.hidden &&
    s.role is Link &&
    s.rect.0 >= 40.0 &&
    s.rect.0 < 300.0 &&
    s.rect.2 > 80.0 &&
    s.rect.3 > 20.0 &&
    s.rect.1 >= 110.0 &&
    s.rect.1 + s.rect.3 <= 740.0
  })
}

///|
fn rmc_check_rows(t : @ui.Tester, phase : String, click_each? : Bool = true) -> Unit raise {
  let tree = @ui.view_tree().unwrap()
  let labels = rmc_visible_rows(t).map(fn(s) { s.label })
  assert_true(labels.length() > 0, msg="[\{phase}] expected visible chat rows in sidebar")
  for label in labels {
    // Re-query current row rect so timer-driven list shifts never use stale coordinates
    let cur = rmc_visible_rows(t).filter(fn(s) { s.label == label })
    assert_true(!cur.is_empty(), msg="[\{phase}] expected visible row '\{label}' to remain in sidebar")
    let s = cur[0]
    let cx = s.rect.0 + s.rect.2 * 0.45
    let cy = s.rect.1 + s.rect.3 * 0.5
    for frac in [0.10, 0.35, 0.60, 0.78] {
      let px = s.rect.0 + s.rect.2 * frac
      let target = tree.target_at(px, cy)
      match target {
        Dragged(_) => ()
        other =>
          assert_true(
            false,
            msg="[\{phase}] row '\{s.label}' at (\{px}, \{cy}) frac=\{frac} rect=\{Repr(s.rect)} target_at=\{Repr(other)}",
          )
      }
    }
    if click_each {
      t.move_to(cx, cy)
      t.run_for(@sf.dur_ms)
      t.tap(cx, cy)
      t.run_for(@ui.move_most_ms)
      let opened = match app.nav.top() {
        Chat(r) => r.title
        _ => "<not-chat>"
      }
      assert_eq(opened, s.label, msg="[\{phase}] clicking row '\{s.label}' opened '\{opened}'")
    }
  }
}

///|
fn rmc_make_source(order : @signals.Signal[Array[Int]], ver : Ref[Int]) -> Source {
  let base = fixture_app("home")
  {
    ..base,
    topic_read: fn(name, params) {
      if name == "chats" {
        let items : Array[Json] = []
        for idx in order.get() {
          items.push(
            @sffixture.row("c\{idx}", "对话-\{idx}", "ws1/st1", "1 分钟前", {
              "unread": Json::boolean(idx % 3 == 0),
              "last": { "preview": Json::string("msg \{idx}"), "seq": Json::number(1.0) },
            }),
          )
        }
        return {
          value: Some({
            "days": [{ "daysAgo": 0, "at": 0, "label": "今天", "items": Json::array(items) }],
          }),
          error: None,
          version: ver.val,
        }
      }
      if name == "chatRow" {
        let sess = match params.get("session") {
          Some(String(s)) => s
          _ => "s-c0"
        }
        let num_s = if sess.has_prefix("s-c") { sess.exact_view(start=3).to_owned() } else { "0" }
        return {
          value: Some(
            @sffixture.row("c" + num_s, "对话-" + num_s, "ws1/st1", "1 分钟前", {
              "ago": Json::string("1m"),
              "full": Json::string("今天 10:00"),
            }),
          ),
          error: None,
          version: 1,
        }
      }
      if name == "chat" {
        let sess = match params.get("session") {
          Some(String(s)) => s
          _ => "s-c0"
        }
        return {
          value: Some({
            "station": "ws1/st1",
            "session": Json::string(sess),
            "title": Json::string("对话-" + sess),
            "items": [],
          }),
          error: None,
          version: 1,
        }
      }
      (base.topic_read)(name, params)
    },
  }
}

///|
test "desktop chat row remains clickable after repeated right-click menus and inline rename" {
  // Regression for macOS report where clicking around the sidebar eventually made a specific visible chat row
  // unclickable (`target_at = Nothing` while sibling rows stayed clickable): closing a row's context menu tore down
  // the presenter slot inside `layer.owns(gone)` and immediately recycled its freed node index into the row's
  // re-mounted corner badge, causing `layer.let_go()`'s late `inputs_count(self.at, -1)` to subtract from the row
  // until its `inputs_in` reached 0.
  let order = @signals.signal(Array::makei(16, fn(i) { i }))
  let ver = Ref(1)
  let src = rmc_make_source(order, ver)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=800.0, platform=0)
  t.run_for(@ui.move_most_ms * 2.0)

  // 1. Repeated right-click menu open + outside dismiss on the same row (previously zeroed `row.inputs_in` in <=3 cycles)
  for cycle in 0..<4 {
    let r2 = rmc_visible_rows(t)[2]
    t.right_click(r2.rect.0 + r2.rect.2 * 0.45, r2.rect.1 + r2.rect.3 * 0.5)
    t.run_for(@ui.move_most_ms * 2.0)
    let menu_items = t.semantics().filter(fn(s) { !s.hidden && s.label.contains("重命名") })
    assert_true(!menu_items.is_empty(), msg="cycle \{cycle}: expected context menu to open on right-click")
    t.tap(900.0, 400.0)
    t.run_for(@ui.move_most_ms * 2.0)
    rmc_check_rows(t, "after-rc-dismiss-cycle-\{cycle}", click_each=cycle == 3)
  }

  // 2. Right-click -> inline rename -> Escape
  let r2b = rmc_visible_rows(t)[2]
  t.right_click(r2b.rect.0 + r2b.rect.2 * 0.45, r2b.rect.1 + r2b.rect.3 * 0.5)
  t.run_for(@ui.move_most_ms * 2.0)
  let rb = t.semantics().filter(fn(s) { !s.hidden && s.label.contains("重命名") })[0]
  t.tap(rb.rect.0 + rb.rect.2 * 0.5, rb.rect.1 + rb.rect.3 * 0.5)
  t.run_for(@ui.move_most_ms)
  t.key(@ui.key_escape)
  t.run_for(@ui.move_most_ms * 2.0)
  rmc_check_rows(t, "after-rename-esc")

  // 3. Right-click -> inline rename -> click another row directly
  let r2c = rmc_visible_rows(t)[2]
  t.right_click(r2c.rect.0 + r2c.rect.2 * 0.45, r2c.rect.1 + r2c.rect.3 * 0.5)
  t.run_for(@ui.move_most_ms * 2.0)
  let rb2 = t.semantics().filter(fn(s) { !s.hidden && s.label.contains("重命名") })[0]
  t.tap(rb2.rect.0 + rb2.rect.2 * 0.5, rb2.rect.1 + rb2.rect.3 * 0.5)
  t.run_for(@ui.move_most_ms)
  let r4 = rmc_visible_rows(t)[4]
  t.tap(r4.rect.0 + r4.rect.2 * 0.45, r4.rect.1 + r4.rect.3 * 0.5)
  t.run_for(@ui.move_most_ms * 2.0)
  rmc_check_rows(t, "after-rename-click-other-row")
}
