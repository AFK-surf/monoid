// Whitebox tests for collaborative bookmarks (default-OFF feature gate, outside-chat discovery,
// inside-chat Scheme 1 persistent flags + top jump pill + message beacon, human-only Mini-IM
// strictly isolated from AI agents, docked side panel, and Tester::audit() zero-fault checks).

///|
fn bm_tester(calls : Array[Made], mode : String, w? : Double = 1280.0, h? : Double = 800.0) -> (@ui.Tester, Source) {
  new_run()
  let base = fixture(mode)
  let src : Source = {
    ..base,
    call: fn(name, params, done) {
      calls.push({ name, params, bytes: None, done })
      (base.call)(name, params, done)
    },
  }
  open_fixture_over(mode, src)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h~, platform=0)
  t.host_says_finger(Some(false))
  t.draw()
  t.run_for(@ui.move_most_ms)
  (t, src)
}

///|
test "bookmarks: default OFF renders zero bookmark UI and subscribes no bookmark topics" {
  let calls : Array[Made] = []
  let (t, _) = bm_tester(calls, "bookmarks-off")
  assert_false(@sfbase.bookmarks_feature.get())
  assert_true(t.query(Button, label="同事书签 @我") is None, msg="rail bookmark icon must stay hidden when OFF")
  assert_true(t.find("有人在书签 @你") is None, msg="sidebar pinned mentions must stay hidden when OFF")
  assert_true(t.find("在上方书签 @了你") is None, msg="top jump pill must stay hidden when OFF")
  assert_true(t.find("上线前复核") is None, msg="right-edge flags must stay hidden when OFF")
  assert_true(t.find("仅空间成员可见") is None, msg="mini-IM must stay hidden when OFF")
}

///|
test "bookmarks: Settings > Experimental shows opt-in toggle OFF by default and toggles live" {
  let calls : Array[Made] = []
  let (t, src) = bm_tester(calls, "settings-experimental")
  assert_false(@sfbase.bookmarks_feature.get())
  assert_true(t.find("协作书签") is Some(_), msg="Settings > Experimental must list 协作书签")
  // Toggle bookmarks ON via prefs.set just as the Switch does
  (src.call)("prefs.set", { "experimental": { "bookmarks": true } }, fn(_) {  })
  t.draw()
  t.run_for(@ui.move_most_ms)
  assert_true(@sfbase.bookmarks_feature.get(), msg="turning switch ON must activate bookmarks live without restart")
  // Toggle back OFF: must immediately clear feature flag and any transient popovers
  @sfbase.bookmark_inbox_open.set(true)
  (src.call)("prefs.set", { "experimental": { "bookmarks": Json::null() } }, fn(_) {  })
  t.draw()
  assert_false(@sfbase.bookmarks_feature.get())
  assert_false(@sfbase.bookmark_inbox_open.get())
}

///|
test "bookmarks: outside-chat strong discovery shows rail badge, sidebar pinned mentions, and live toast; clicking jumps to chat" {
  let calls : Array[Made] = []
  let (t, _) = bm_tester(calls, "bookmarks-outside")
  assert_true(@sfbase.bookmarks_feature.get())
  assert_true(t.query(Button, label="同事书签 @我") is Some(_), msg="dedicated left-rail bookmarks icon must appear")
  assert_true(t.find("有人在书签 @你") is Some(_), msg="sidebar top pinned section must appear")
  assert_true(t.find("吕启 在书签 @了你") is Some(_), msg="floating top-right toast must appear when viewing another chat")
  // Click 「立刻去看」 on the floating toast -> navigates to s-c1, opens Mini-IM, marks read, never wakes AI
  let go_btn = t.query(Button, label="立刻去看").unwrap()
  let (gx, gy, gw, gh) = go_btn.rect
  t.tap(gx + gw / 2.0, gy + gh / 2.0)
  t.draw()
  t.run_for(@ui.move_most_ms)
  assert_true(calls.iter().any(fn(c) { c.name == "bookmark.read" }), msg="jumping to bookmark must call bookmark.read")
  assert_false(calls.iter().any(fn(c) { c.name == "chat.send" }), msg="bookmark actions must never call chat.send")
  assert_true(@sfbase.bookmark_pop_open.get() is Some(_), msg="jumping from toast must open Mini-IM popover")
}

///|
test "bookmarks: inside-chat Scheme 1 flags, Mini-IM reply isolation, bring-to-composer, and resolve flow" {
  let calls : Array[Made] = []
  let (t, src) = bm_tester(calls, "bookmarks-inchat")
  let rich : ChatRef = { station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" }
  assert_true(t.find("在上方书签 @了你") is Some(_), msg="top WeChat-style jump pill must render")
  assert_true(t.find("仅空间成员可见 · 不触发 AI") is Some(_), msg="Mini-IM human-only isolation pill must render")
  assert_true(t.find("徐梓勋") is Some(_), msg="Mini-IM colleague reply must render")
  assert_true(t.find("✓") is Some(_), msg="resolved bookmark must render quiet ✓ marker")
  // Post a human-only reply inside Mini-IM
  @sfbase.bookmark_reply_submit(src, rich, 7.0, "bm-1", "同意按 90px 估高口径上线", ["qilyu1225@gmail.com"])
  t.draw()
  assert_true(calls.iter().any(fn(c) { c.name == "bookmark.comment" }))
  assert_false(calls.iter().any(fn(c) { c.name == "chat.send" }), msg="Mini-IM reply must NEVER wake AI agents")
  assert_true(t.find("同意按 90px 估高口径上线") is Some(_), msg="new human comment must appear reactively")
  // Bring conclusion back to main composer (without sending!)
  let bms = @sfbase.chat_bookmarks_of(src, rich, 7.0)
  let bm1 = bms.iter().find_first(fn(b) { b.id == "bm-1" }).unwrap()
  @sfbase.bookmark_bring_to_composer(src, rich, bm1)
  t.draw()
  let quotes = @sfbase.writing(src, "ws1/st1:s-c1").quotes.get()
  assert_true(quotes.length() > 0, msg="bringing conclusion must insert quote into main composer")
  assert_false(calls.iter().any(fn(c) { c.name == "chat.send" }), msg="bringing conclusion must NOT auto-send to AI")
  // Resolve bookmark
  @sfbase.bookmark_set_resolved(src, rich, 7.0, "bm-1", true)
  t.draw()
  assert_true(calls.iter().any(fn(c) { c.name == "bookmark.resolve" }))
  let after = @sfbase.chat_bookmarks_of(src, rich, 7.0).iter().find_first(fn(b) { b.id == "bm-1" }).unwrap()
  assert_true(after.resolved)
  assert_false(after.unread)
}

///|
test "bookmarks: docked Side Panel renders filters and inline Mini-IM" {
  let calls : Array[Made] = []
  let (t, _) = bm_tester(calls, "bookmarks-sidepanel")
  assert_true(t.find("全部") is Some(_))
  assert_true(t.find("进行中") is Some(_))
  assert_true(t.find("已解决") is Some(_))
  assert_true(t.find("书签结论") is Some(_), msg="conclusion quote in main composer must be visible")
}

///|
test "bookmarks: all bookmark UI modes pass Tester::audit() with zero new faults" {
  let modes = [
    "settings-experimental",
    "bookmarks-off",
    "bookmarks-outside",
    "bookmarks-inbox",
    "bookmarks-create",
    "bookmarks-inchat-clean",
    "bookmarks-inchat",
    "bookmarks-sidepanel",
  ]
  for mode in modes {
    let calls : Array[Made] = []
    let (t, _) = bm_tester(calls, mode)
    // Filter out the pre-existing desktop split-pane drag-handle straddle (`edge_node.mbt`), keeping any fault from our UI
    let faults = t.audit().filter(fn(f) { !f.contains("edge_node.mbt") })
    assert_true(faults.is_empty(), msg="mode \{mode} audit faults: " + faults.join(" | "))
  }
}
