// Unit & UI tests for chat color dot labels: right-click menu & touch sheet swatches,
// classic filter menu (projects OFF), chats_view_panel (projects ON), active_filter_bar_node,
// and chat row color indicator dot.

///|
fn cc_source(projects_on : Bool, calls : Array[(String, Json)]) -> Source {
  let base = @sffixture.fixture("home")
  {
    ..base,
    read_only: false,
    topic_read: fn(name, params) {
      if name == "chats" {
        let j : Json = {
          "stations": [{ "station": "ws1/st1", "state": "online" }],
          "leading": "agents",
          "projects": Json::boolean(projects_on),
          "projectsWritable": Json::boolean(projects_on),
          "days": [],
        }
        { value: Some(j), error: None, version: 1 }
      } else if name == "prefs" {
        { value: Some(Json::object({})), error: None, version: 1 }
      } else if name == "projects" {
        { value: Some({ "items": [{ "name": "monoid", "chatCount": 4.0 }], "total": 1.0, "unclassifiedCount": 0.0 }), error: None, version: 1 }
      } else if name == "tags" {
        { value: Some({ "items": [{ "name": "ops", "chatCount": 2.0 }], "total": 1.0 }), error: None, version: 1 }
      } else {
        (base.topic_read)(name, params)
      }
    },
    call: fn(op, body, done) {
      calls.push((op, body))
      done(Ok(Json::object({})))
    },
  }
}

///|
test "chat context menu color dot row sets & clears color with zero audit faults on desktop and small sheet" {
  @sf.set_words(@sfbase.fill)
  @sfbase.projects_reset()
  sidebar_reset()
  let calls : Array[(String, Json)] = []
  let src = cc_source(false, calls)
  let base_item = @sfbase.chat_item({
    "id": "ws1/st1/s1",
    "session": "s1",
    "thread": 42.0,
    "station": "ws1/st1",
    "title": "Color test chat",
    "pinned": false,
  })
  // Desktop popover menu
  let t = @ui.Tester::new(
    fn(_) {  },
    tree=fp_tree(fn(root) {
      @sf.action_box_node(root, fn() { "open-uncolored" }, fn(btn) {
        @sf.menu(chat_menu_items(src, base_item, share_from=fn() { Node(btn) }), from=Node(btn))
      }, fn(b) { b.width(Is(Some(44.0))).height(Is(Some(44.0))) |> ignore })
      |> ignore
      let red_item = { ..base_item, color: Some("red") }
      @sf.action_box_node(root, fn() { "open-red" }, fn(btn) {
        @sf.menu(chat_menu_items(src, red_item, share_from=fn() { Node(btn) }), from=Node(btn))
      }, fn(b) { b.width(Is(Some(44.0))).height(Is(Some(44.0))) |> ignore })
      |> ignore
    }),
    w=800.0,
    h=700.0,
  )
  t.run_for(@ui.move_most_ms)
  t.click(Button, label="open-uncolored")
  t.run_for(@ui.move_most_ms)
  assert_eq(t.audit(), [], msg="desktop context menu audit: " + t.audit().join("; "))
  t.click(Button, label=@sfbase.color_label("red"))
  t.run_for(@ui.move_most_ms)
  assert_eq(calls.length(), 1)
  assert_eq(calls[0].0, "chat.color")
  assert_eq(text(Some(calls[0].1), "color"), "red")
  assert_eq(number(Some(calls[0].1), "thread"), 42.0)

  // Clicking the active color dot clears it (sends color: "")
  t.click(Button, label="open-red")
  t.run_for(@ui.move_most_ms)
  t.click(Button, label=@sfbase.color_label("red"))
  t.run_for(@ui.move_most_ms)
  assert_eq(calls.length(), 2)
  assert_eq(calls[1].0, "chat.color")
  assert_eq(text(Some(calls[1].1), "color"), "")

  // Small screen bottom sheet (390x844, Finger pointing, 1.3x font scale)
  let t_sm = @ui.Tester::new(
    fn(_) {  },
    tree=fp_tree(fn(root) {
      @sf.action_box_node(root, fn() { "open-sheet" }, fn(btn) {
        @sf.menu(chat_menu_items(src, base_item, share_from=fn() { Node(btn) }), from=Node(btn))
      }, fn(b) { b.width(Is(Some(44.0))).height(Is(Some(44.0))) |> ignore })
      |> ignore
    }),
    w=390.0,
    h=844.0,
    pointing=Finger,
  )
  defer {
    t_sm.set_font_scale(1.0)
    @sfbase.projects_reset()
    sidebar_reset()
  }
  t_sm.set_font_scale(1.3)
  t_sm.run_for(@ui.move_most_ms)
  t_sm.click(Button, label="open-sheet")
  t_sm.run_for(@ui.move_most_ms)
  assert_eq(t_sm.audit(), [], msg="small sheet context menu audit: " + t_sm.audit().join("; "))
  t_sm.click(Button, label=@sfbase.color_label("blue"))
  t_sm.run_for(@ui.move_most_ms)
  assert_eq(calls.length(), 3)
  assert_eq(calls[2].0, "chat.color")
  assert_eq(text(Some(calls[2].1), "color"), "blue")
}

///|
test "classic filter menu (projects OFF) filters by color and shows active_filter_bar pill with zero audit faults" {
  @sf.set_words(@sfbase.fill)
  @sfbase.projects_reset()
  sidebar_reset()
  let calls : Array[(String, Json)] = []
  let src = cc_source(false, calls)
  let t = @ui.Tester::new(
    fn(_) {  },
    tree=fp_tree(fn(root) {
      root.box(fn(col) {
        col.row(Is(false)).width_share(Is(1.0)) |> ignore
        @sf.action_box_node(col, fn() { "open-classic-filter" }, fn(btn) {
          filter_menu(Node(btn), "all", fn(_) {  }, src=Some(src), ws="ws1")
        }, fn(b) { b.width(Is(Some(44.0))).height(Is(Some(44.0))) |> ignore })
        |> ignore
        col.show(at_once=true, fn() { @sfbase.active_filter_bar_shown(src, "ws1") }, fn(bar) {
          active_filter_bar_node(bar, src, fn() { "ws1" }, px=8.0)
        })
      })
      |> ignore
    }),
    w=420.0,
    h=600.0,
  )
  defer {
    @sfbase.projects_reset()
    sidebar_reset()
  }
  t.run_for(@ui.move_most_ms)
  assert_false(filter_narrowed(src, "ws1", "all"))
  assert_eq(active_filter_bar_h(src, "ws1"), 0.0)

  t.click(Button, label="open-classic-filter")
  t.run_for(@ui.move_most_ms)
  assert_eq(t.audit(), [], msg="classic filter menu audit: " + t.audit().join("; "))
  t.click(Button, label=@sfbase.color_label("green"))
  t.run_for(@ui.move_most_ms)

  assert_eq(@sfbase.color_filter_of("ws1"), Some("green"))
  assert_true(filter_narrowed(src, "ws1", "all"))
  assert_true(filter_summary(src, "ws1", "all").contains(@sfbase.color_label("green")))
  assert_eq(active_filter_bar_h(src, "ws1"), @sf.theme().items.least)
  let q = @sfbase.pane_list_query(src, "ws1", "all")
  assert_eq(q.color, Some("green"))
  assert_eq(text(Some(Json::object(@sfbase.chats_params_query("ws1", q))), "color"), "green")
  let bq = @sfbase.board_list_query(src, "ws1")
  assert_eq(bq.color, Some("green"))
  assert_eq(t.audit(), [], msg="active color pill audit: " + t.audit().join("; "))

  // Clear via concentric × button on color pill
  t.click(Button, label=@sf.t("web-main.projects.clear_color_filter"))
  t.run_for(@ui.move_most_ms)
  assert_eq(@sfbase.color_filter_of("ws1"), None)
  assert_false(filter_narrowed(src, "ws1", "all"))
  assert_eq(active_filter_bar_h(src, "ws1"), 0.0)
}

///|
test "chats_view_panel (projects ON) toggles color filter live orthogonally with project and tag filters" {
  @sf.set_words(@sfbase.fill)
  @sfbase.projects_reset()
  sidebar_reset()
  let calls : Array[(String, Json)] = []
  let src = cc_source(true, calls)
  let t = @ui.Tester::new(
    fn(_) {  },
    tree=fp_tree(fn(root) {
      root.box(fn(col) {
        col.row(Is(false)).width_share(Is(1.0)) |> ignore
        @sf.action_box_node(col, fn() { "open-panel" }, fn(btn) {
          filter_menu(Node(btn), "all", fn(_) {  }, src=Some(src), ws="ws1")
        }, fn(b) { b.width(Is(Some(44.0))).height(Is(Some(44.0))) |> ignore })
        |> ignore
        col.show(at_once=true, fn() { @sfbase.active_filter_bar_shown(src, "ws1") }, fn(bar) {
          active_filter_bar_node(bar, src, fn() { "ws1" }, px=8.0)
        })
      })
      |> ignore
    }),
    w=800.0,
    h=700.0,
  )
  defer {
    @sfbase.projects_reset()
    sidebar_reset()
  }
  t.run_for(@ui.move_most_ms)
  t.click(Button, label="open-panel")
  t.run_for(@ui.move_most_ms)
  // Pick color purple + project monoid + tag #ops; panel stays open
  t.click(Button, label=@sfbase.color_label("purple"))
  t.run_for(@ui.move_most_ms)
  assert_true(filter_menu_open())
  assert_eq(@sfbase.color_filter_of("ws1"), Some("purple"))
  t.click(Button, label="monoid")
  t.run_for(@ui.move_most_ms)
  t.click(Button, label="#ops")
  t.run_for(@ui.move_most_ms)
  assert_eq(@sfbase.color_filter_of("ws1"), Some("purple"))
  assert_true(@sfbase.project_filter_of("ws1") == Named("monoid"))
  assert_eq(@sfbase.tag_filter_of("ws1"), Some("ops"))
  assert_eq(t.audit(), [], msg="panel + combined pills audit: " + t.audit().join("; "))
  // Clear filters clears color, project, and tag together
  t.click(Button, label=@sf.t("web-main.projects.filter_clear"))
  t.run_for(@ui.move_most_ms)
  assert_eq(@sfbase.color_filter_of("ws1"), None)
  assert_true(@sfbase.project_filter_of("ws1") == All)
  assert_eq(@sfbase.tag_filter_of("ws1"), None)
  t.key(@ui.key_escape)
  t.run_for(@ui.move_most_ms)
}

///|
test "chat_row_node displays color dot mark only when color is set" {
  @sf.set_words(@sfbase.fill)
  @sfbase.projects_reset()
  let calls : Array[(String, Json)] = []
  let src = cc_source(false, calls)
  let tips = @sf.TipLayer::new(fn() { None })
  let colored = @sfbase.chat_item({
    "id": "ws1/st1/c1",
    "session": "c1",
    "thread": 1.0,
    "station": "ws1/st1",
    "title": "Urgent incident",
    "color": "orange",
  })
  let plain = @sfbase.chat_item({
    "id": "ws1/st1/c2",
    "session": "c2",
    "thread": 2.0,
    "station": "ws1/st1",
    "title": "Routine check",
  })
  let cur : @signals.Signal[ChatItem] = @signals.signal(colored)
  let t = @ui.Tester::new(
    fn(_) {  },
    tree=fp_tree(fn(root) {
      root.box(fn(box) {
        box.width(Is(Some(280.0))) |> ignore
        chat_row_node(box, src, tips, fn() { cur.get() }, "agents", fn() { false }, @sf.ListAt::Side, fn() { 0 }) |> ignore
      })
      |> ignore
    }),
    w=320.0,
    h=200.0,
  )
  t.run_for(@ui.move_most_ms)
  assert_true(t.query(Image, label=@sfbase.color_label("orange")) is Some(_))
  cur.set(plain)
  t.run_for(@ui.move_most_ms)
  assert_true(t.query(Image, label=@sfbase.color_label("orange")) is None)
}
