// Hiding a workspace from navigation on this device (the prefs' hiddenWorkspaces), and showing it again: a row of the
// workspaces' sheet held by a finger or right clicked (sfpages workspace.mbt ws_row_menu), the sheet's foot under
// 已隐藏的 workspace; a workspace at the rail's foot right clicked, the rail's menu (sfdesk rail_overlays_node.mbt
// rail_menu_items). The one in view is never offered.

///|
/// Where `words` are drawn inside the last dialog shown (the workspaces' sheet), their middle.
fn in_sheet(t : @ui.Tester, words : String) -> (Double, Double)? {
  guard t.semantics().iter().filter(fn(s) { !s.hidden && s.role == @ui.Role::Dialog }).last() is Some(sheet) else {
    return None
  }
  let (sx, sy, sw, sh) = sheet.rect
  t.words().iter().filter(fn(w) { w.0 == words && w.1 >= sx && w.1 <= sx + sw && w.2 >= sy && w.2 <= sy + sh }).last().map(fn(w) {
    (w.1, w.2)
  })
}

///|
/// Held on (`x`, `y`) by a finger as long as a row's menu takes, then let go; what it opened risen.
fn held_at(t : @ui.Tester, x : Double, y : Double) -> Unit {
  t.press_at(x, y)
  t.run_for(@ui.long_press_ms)
  t.release(x, y)
  t.run_for(@ui.move_most_ms)
}

///|
/// The workspaces in navigation, by name.
fn shown_names(src : Source) -> Array[String] {
  @signals.untracked(fn() { @sfbase.workspace_in_view(src).1.map(fn(w) { w.name }) })
}

///|
test "小屏: a finger held on another workspace's row hides it, under 已隐藏的 workspace, and its end shows it again" {
  new_run()
  let src = fixture("home")
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=844.0, platform=2)
  t.tap_text("星火工作室")
  t.run_for(@ui.move_most_ms)
  assert_true(in_sheet(t, "切换 workspace") is Some(_))
  assert_true(in_sheet(t, "已隐藏的 workspace") is None, msg="nothing hidden: no such heading")
  // (the one in view: held, no menu)
  let (cx, cy) = in_sheet(t, "星火工作室").unwrap()
  held_at(t, cx, cy)
  assert_true(t.find("在此设备上隐藏") is None, msg="the workspace in view is never offered to hide")
  // (another: its menu, from the row)
  let (px, py) = in_sheet(t, "个人").unwrap()
  held_at(t, px, py)
  assert_true(t.find("在此设备上隐藏") is Some(_), msg="the held row's menu")
  t.tap_text("在此设备上隐藏")
  t.run_for(@ui.move_most_ms)
  assert_eq(shown_names(src), ["星火工作室"])
  assert_true(@signals.untracked(fn() { @sfbase.workspaces_hidden(src) }).map(fn(w) { w.name }) == ["个人"])
  // (the sheet, opened again: 个人 under 已隐藏的 workspace with its end)
  @sf.close_all_presented()
  t.run_for(@ui.move_most_ms)
  t.tap_text("星火工作室")
  t.run_for(@ui.move_most_ms)
  assert_true(in_sheet(t, "已隐藏的 workspace") is Some(_), msg="hidden ones at the sheet's foot")
  let (hx, hy) = in_sheet(t, "个人").unwrap()
  let (_, ly) = in_sheet(t, "已隐藏的 workspace").unwrap()
  assert_true(hy > ly && hx >= 0.0, msg="个人 under the heading: \{hy} vs \{ly}")
  t.tap_text("在此设备上显示")
  t.run_for(@ui.move_most_ms)
  assert_eq(shown_names(src), ["星火工作室", "个人"])
  assert_true(in_sheet(t, "已隐藏的 workspace") is None, msg="none hidden: the heading gone")
}

///|
test "a hidden workspace's row at the sheet's foot, pressed, is switched to" {
  new_run()
  let src = fixture("home")
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=844.0, platform=2)
  @sfbase.workspace_hide(src, "ws2", true)
  t.frame()
  assert_eq(shown_names(src), ["星火工作室"])
  let held = t.audit()
  t.tap_text("星火工作室")
  t.run_for(@ui.move_most_ms)
  // (its foot, the hidden one's row and its button beside it, held to the layout rules)
  assert_eq(t.audit().filter(fn(f) { !held.contains(f) }), [])
  let (hx, hy) = in_sheet(t, "个人").unwrap()
  t.tap(hx, hy)
  t.run_for(@ui.move_most_ms)
  assert_false(@sf.presenting())
  assert_true(@signals.untracked(fn() { @sfbase.workspace_in_view(src).0 }).map(fn(w) { w.name }) == Some("个人"))
}

///|
test "a mouse's right click on a row of the workspaces' panel: its menu, never for the one in view" {
  let calls : Array[Made] = []
  let src : Ref[Source?] = Ref(None)
  let t = wide_tester(calls, before=fn(s) { src.val = Some(s) })
  t.host_says_finger(Some(false))
  @sfpages.open_workspaces(src.val.unwrap(), At(80.0, 600.0, 40.0, 40.0), compact=true)
  t.run_for(@ui.move_most_ms)
  let (cx, cy) = in_sheet(t, "星火工作室").unwrap()
  t.right_click(cx, cy)
  t.run_for(@motion.pop_ms)
  assert_true(t.find("在此设备上隐藏") is None, msg="the workspace in view is never offered to hide")
  let (px, py) = in_sheet(t, "个人").unwrap()
  t.right_click(px, py)
  t.run_for(@motion.pop_ms)
  t.tap_text("在此设备上隐藏")
  t.run_for(@ui.move_most_ms)
  let set = named(calls, "prefs.set").filter(fn(c) { field(Some(c.params), "hiddenWorkspaces") is Some(_) })
  assert_eq(set.length(), 1)
  assert_true(field(field(Some(set[0].params), "hiddenWorkspaces"), "ws2") is Some(True))
}

///|
test "大屏 rail: right clicking another workspace hides it, gone from the rail; the rail's menu shows it again" {
  let calls : Array[Made] = []
  let t = wide_tester(calls)
  t.host_says_finger(Some(false))
  // (the one in view: no hiding it)
  let (cx, cy, cw, ch) = rail_workspace_shown(t, "星火工作室")
  t.right_click(cx + cw / 2.0, cy + ch / 2.0)
  t.run_for(@motion.pop_ms)
  assert_true(t.query(MenuItem, label="自定义侧边条") is Some(_))
  assert_true(t.query(MenuItem, label="在此设备上隐藏星火工作室") is None)
  t.key_told(@ui.key_escape, 0, t.time())
  t.run_for(@motion.pop_out_ms)
  // (another: hidden from here)
  let (x, y, w, h) = rail_workspace_shown(t, "个人")
  t.right_click(x + w / 2.0, y + h / 2.0)
  t.run_for(@motion.pop_ms)
  assert_true(t.query(MenuItem, label="已隐藏的 workspace") is None, msg="nothing hidden: no such heading")
  let (ix, iy, iw, ih) = t.query(MenuItem, label="在此设备上隐藏个人").unwrap().rect
  t.tap(ix + iw / 2.0, iy + ih / 2.0)
  t.run_for(@ui.move_most_ms)
  let set = named(calls, "prefs.set").filter(fn(c) { field(Some(c.params), "hiddenWorkspaces") is Some(_) })
  assert_eq(set.length(), 1)
  assert_true(field(field(Some(set[0].params), "hiddenWorkspaces"), "ws2") is Some(True))
  assert_true(t.query(Button, label="个人") is None, msg="gone from the rail's foot")
  // (the rail's menu again: 个人 under 已隐藏的 workspace, its end shows it again)
  let (fx, fy, fw, fh) = t.query(Button, label="文件").unwrap().rect
  t.right_click(fx + fw / 2.0, fy + fh / 2.0)
  t.run_for(@motion.pop_ms)
  assert_true(t.find("已隐藏的 workspace") is Some(_), msg="the heading of those hidden")
  let (mx, my, mw, mh) = t.query(MenuItem, label="个人").unwrap().rect
  // (its end shown on the row under the pointer, as a place's ＋ is)
  t.move_to(mx + mw / 2.0, my + mh / 2.0)
  t.frame()
  let (px, py, pw, ph) = t.query(Button, label="在此设备上显示").unwrap().rect
  t.tap(px + pw / 2.0, py + ph / 2.0)
  t.run_for(@ui.move_most_ms)
  let shown = named(calls, "prefs.set").filter(fn(c) { field(Some(c.params), "hiddenWorkspaces") is Some(_) })
  assert_eq(shown.length(), 2)
  assert_true(field(field(Some(shown[1].params), "hiddenWorkspaces"), "ws2") is Some(Null))
  t.run_for(@ui.move_most_ms)
  assert_true(t.query(Button, label="个人") is Some(_), msg="back at the rail's foot")
}

///|
test "an iPad with the system's bars: its workspace button's panel holds rows to hide and those hidden" {
  let t = native_chat(951.0, 669.0, true, side=84.0)
  t.post(@hostapi.system_channel, "{\"nav\":\"workspace-switch\"}")
  t.frame()
  t.run_for(@ui.move_most_ms)
  let (px, py) = in_sheet(t, "个人").unwrap()
  held_at(t, px, py)
  t.tap_text("在此设备上隐藏")
  t.run_for(@ui.move_most_ms)
  @sf.close_all_presented()
  t.run_for(@ui.move_most_ms)
  t.post(@hostapi.system_channel, "{\"nav\":\"workspace-switch\"}")
  t.frame()
  t.run_for(@ui.move_most_ms)
  assert_true(in_sheet(t, "已隐藏的 workspace") is Some(_), msg="hidden ones at the panel's foot")
  assert_true(in_sheet(t, "在此设备上显示") is Some(_))
}
