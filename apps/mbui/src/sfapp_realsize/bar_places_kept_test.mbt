// A place of the bottom bar on 小屏 switched away from is kept (its nodes put by at rest: sfbase's nav_root_kept,
// mbui's View::each `keeps`) and taken back as it is switched to again. Held here: it comes back as it was left, its
// list scrolled where it was (the owner, 2026-11-12: 「三样都记得」; 连接's 我的: bar_places_today); one left at its top with
// nothing chosen draws what a page made anew draws at the same moment, with the same data (go_place_by not `kept`: the
// page let go and made again, as every switch was till 2026-11-12), also where what it shows changed as it rested, and
// as it is switched back within its way in (place_comes_in: where the clock has it, at any rate of frames); and nothing
// of it takes input as it rests: not pressed, focused or read out, its field given no focus as a layer elsewhere closes.

///|
/// The bar the switches are made on (home_again's): 对话, 额度 (an old view's), 连接, 用量.
let kept_bar : Array[String] = ["chats", "profiles", "connects", "usage"]

///|
/// The place `place` gone to at an event now, as the bar's switch goes (go_place_by: kept or made anew).
fn kept_go(t : @ui.Tester, place : String, kept : Bool) -> Unit {
  @ui.view_tree().unwrap().event(t.time(), fn() { @sfapp.go_place_by(t.time(), place, [kept_bar], 0, kept) })
}

///|
/// What is drawn now: the words (each where and how opaque) and the plain rectangles.
fn kept_drawn(
  t : @ui.Tester,
) -> (Array[(String, Double, Double, Double, Double, Double)], Array[(Double, Double, Double, Double, Int64)]) {
  (t.words(), t.drawn_rects())
}

///|
/// On the workspace of real size in the phone's window (home_again_open), place `place` opened (from Home), left for 额度
/// and switched to again, each switch kept or made anew (`kept`); with `changed`, a change of the real workspace to a
/// topic the page reads taken as it rests (its first cause's messages, real_size_changed's). What is drawn `soon` ms
/// after the switch back (its way in under way) and once it is at rest; and the topic changed ("" none).
fn kept_walk(
  place : String,
  kept : Bool,
  changed : String,
  soon : Double,
) -> (
  (Array[(String, Double, Double, Double, Double, Double)], Array[(Double, Double, Double, Double, Int64)]),
  (Array[(String, Double, Double, Double, Double, Double)], Array[(Double, Double, Double, Double, Int64)]),
  String,
) {
  let (t, c, _) = home_again_open("kept \{place} \{kept}", @ui.frame_period_default)
  @sfbase.bars_picked.set(Some(([kept_bar], 0)))
  t.run_for(@sfapptest.kept_switch_over_ms)
  if place != "chats" {
    kept_go(t, place, kept)
    t.run_for(@sfapptest.kept_switch_over_ms)
  }
  kept_go(t, "profiles", kept)
  t.run_for(@sfapptest.kept_switch_over_ms)
  let mut told = ""
  if changed != "" {
    for i, way in c.ways() {
      if way.0 == changed && told == "" {
        match c.changed(i).get(0) {
          Some((cause, messages)) => {
            for m in messages {
              c.put(i, m)
            }
            told = changed + " " + cause
          }
          None => ()
        }
      }
    }
    t.run_for(@sfapptest.kept_few_frames_ms)
  }
  kept_go(t, place, kept)
  t.run_for(soon)
  let early = kept_drawn(t)
  t.run_for(@sfapptest.kept_switch_over_ms)
  let late = kept_drawn(t)
  (early, late, told)
}

///|
test "bar places kept: each place taken back draws what the page made anew draws at the same moment, its way in under way and at rest" {
  // (each left at its top with nothing chosen: a page made anew is so too. What a kept place remembers, its scroll and
  // 连接's 我的, a page made anew has not: that is held by "comes back as it was left" below)
  for place in ["chats", "connects", "usage"] {
    let (k_early, k_late, _) = kept_walk(place, true, "", 60.0)
    let (n_early, n_late, _) = kept_walk(place, false, "", 60.0)
    assert_eq(k_early, n_early, msg="\{place}: 60 ms into its way in")
    assert_eq(k_late, n_late, msg="\{place}: at rest")
    // (its way in under way then: something of it drawn neither gone nor whole)
    assert_true(k_early.0.iter().any(fn(w) { w.5 > 0.0 && w.5 < 1.0 }), msg="\{place}: its way in under way at 60 ms")
  }
}

///|
test "bar places kept: a place taken back after what it shows changed as it rested draws what the page made anew draws" {
  // (left at its top with nothing chosen, as one made anew would be: what it remembers is none of what differs)
  for pt in [("chats", "chats"), ("connects", "connects"), ("usage", "usage")] {
    let (place, topic) = pt
    let (k_early, k_late, k_told) = kept_walk(place, true, topic, 60.0)
    let (n_early, n_late, n_told) = kept_walk(place, false, topic, 60.0)
    println("bar-kept \{place}: changed as it rested: \{k_told} (made anew: \{n_told})")
    assert_eq(k_told, n_told)
    assert_eq(k_early, n_early, msg="\{place} changed: 60 ms into its way in")
    assert_eq(k_late, n_late, msg="\{place} changed: at rest")
  }
}

///|
/// The first word drawn in the middle of the page (between 200 and 600 down, the bar's and the top bar's words not among
/// them) and where each drawn of the same words is: how far the page is scrolled, by its words.
fn kept_mark(t : @ui.Tester) -> (String, Array[Double]) {
  match t.words().iter().find_first(fn(w) { w.1 >= 0.0 && w.1 < 360.0 && w.2 >= 200.0 && w.2 <= 600.0 && w.0.length() > 1 }) {
    Some(m) => (m.0, kept_mark_at(t, m.0))
    None => ("", [])
  }
}

///|
/// Where each drawn of words `words` is, down the window.
fn kept_mark_at(t : @ui.Tester, words : String) -> Array[Double] {
  t.words().filter(fn(w) { w.0 == words && w.1 >= 0.0 && w.1 < 360.0 }).map(fn(w) { w.2 })
}

///|
/// Home left for 连接 `away` ms after it was switched to from 连接 (its way in under way), and switched to again `back`
/// ms after that, each switch kept or made anew: what is drawn `then` ms after the last switch.
fn kept_within(
  kept : Bool,
  away : Double,
  back : Double,
  then : Double,
) -> (Array[(String, Double, Double, Double, Double, Double)], Array[(Double, Double, Double, Double, Int64)]) {
  let (t, _, _) = home_again_open("kept within \{kept}", @ui.frame_period_default)
  @sfbase.bars_picked.set(Some(([kept_bar], 0)))
  t.run_for(@sfapptest.kept_switch_over_ms)
  kept_go(t, "connects", kept)
  t.run_for(@sfapptest.kept_switch_over_ms)
  kept_go(t, "chats", kept)
  t.run_for(away)
  kept_go(t, "connects", kept)
  t.run_for(back)
  kept_go(t, "chats", kept)
  t.run_for(then)
  kept_drawn(t)
}

///|
test "bar places kept: Home switched away from and back within its way in shows that way where the clock has it, at every rate of frames" {
  // (the rate the run's frames are drawn at is MBUI_TEST_FPS's: the same at 60, 120, 24 and 7 a second)
  let kept = kept_within(true, 50.0, 40.0, 70.0)
  let anew = kept_within(false, 50.0, 40.0, 70.0)
  assert_eq(kept, anew)
  assert_true(kept.0.iter().any(fn(w) { w.5 > 0.0 && w.5 < 1.0 }), msg="its way in under way")
}

///|
/// What a screen reader is told now (Tester::a11y_dump), and the labels of what takes the keyboard's focus as Tab goes
/// round (`tabs` presses), each once, with the node of the window's tree that had it (the first, by label).
fn kept_reachable(t : @ui.Tester, tabs : Int) -> (String, Array[String], Map[String, @view.NodeId]) {
  let focused : Array[String] = []
  let nodes : Map[String, @view.NodeId] = Map([])
  for _ in 0..<tabs {
    t.tab()
    t.run_for(@sfapptest.kept_tab_gap_ms)
    match t.focused() {
      Some(s) =>
        if !focused.contains(s.label) {
          focused.push(s.label)
          match @ui.view_tree().unwrap().focused_now().0 {
            Some(id) => nodes[s.label] = id
            None => ()
          }
        }
      None => ()
    }
  }
  (t.a11y_dump(), focused, nodes)
}

///|
test "bar places kept: Home at rest on the shelf is not pressed, focused or read out, and its search field takes no focus back as a layer elsewhere closes" {
  @sfapp.new_run()
  let src = @sffixture.fixture("home")
  let t = @ui.Tester::new(fn(c) { @sfapp.view(c, src) }, tree=@sfapp.app_tree(src), w=390.0, h=844.0, platform=2)
  t.set_a11y(true)
  @sfbase.bars_picked.set(Some(([kept_bar], 0)))
  t.run_for(@sfapptest.kept_switch_over_ms)
  let w = @signals.untracked(fn() { @sfbase.workspace_in_view(src).0.unwrap() })
  // (Home's own: its filter's label, a row's title, read out and reached by Tab)
  let (home_said, home_tabs, home_nodes) = kept_reachable(t, 12)
  let filter_label = home_tabs.iter().find_first(fn(l) { l.contains("筛选会话") })
  assert_true(filter_label is Some(_), msg="Home's filter reached by Tab: \{Repr(home_tabs)}")
  assert_true(home_said.contains("给设置页加一个深色模式开关"), msg="Home's row read out")
  // (its search field come up and typed in, then the place switched with no finger: 连接)
  t.drag(195.0, 300.0, 195.0, 420.0, steps=20)
  t.run_for(@sfapptest.kept_glide_over_ms)
  match t.words().iter().find_first(fn(x) { x.0.contains("搜索") && x.2 > 60.0 }) {
    Some(f) => {
      t.tap(f.1 + 4.0, f.2 + 4.0)
      t.run_for(@sfapptest.kept_switch_over_ms)
      t.type_text("abcq")
      t.run_for(@sfapptest.kept_switch_over_ms)
    }
    None => ()
  }
  assert_eq(t.focused().map(fn(s) { s.value }), Some("abcq"))
  kept_go(t, "connects", true)
  t.run_for(@sfapptest.kept_switch_over_ms)
  // (on 连接, Home on the shelf: none of it read out, reached by Tab or pressed where it was)
  let (said, tabs, _) = kept_reachable(t, 12)
  // (what of Home took the focus there takes none on the shelf: Tree::takes_keys, what Tab and what gives focus ask)
  for e in home_nodes {
    assert_false(@ui.view_tree().unwrap().takes_keys(e.1), msg="\{e.0} takes no keys on the shelf")
  }
  assert_false(said.contains("给设置页加一个深色模式开关"), msg="Home's row not read out")
  assert_false(tabs.iter().any(fn(l) { l.contains("筛选会话") || l.contains("搜索") }), msg="nothing of Home's reached by Tab: \{Repr(tabs)}")
  let filter = @sfbase.filter_of(src, w.id)
  t.tap(40.0, 120.0)
  t.run_for(@sfapptest.kept_switch_over_ms)
  assert_eq(@sfbase.filter_of(src, w.id), filter)
  // (a layer opened on 连接 and closed: what had the focus before it, nothing of Home's)
  @ui.view_tree()
  .unwrap()
  .event(t.time(), fn() { @sfpages.filter_menu(@sf.Beside::At(20.0, 60.0, 34.0, 34.0), @sfbase.filter_of(src, w.id), fn(_) {  }) })
  t.run_for(@sfapptest.kept_switch_over_ms)
  assert_true(@sf.presenting())
  t.back()
  t.run_for(@sfapptest.kept_switch_over_ms)
  assert_false(@sf.presenting())
  assert_false(t.focused().map(fn(s) { s.value }) == Some("abcq"), msg="Home's field took no focus back")
  // (back on Home: its words as they were typed, its field not focused till it is pressed, as any switch leaves it)
  kept_go(t, "chats", true)
  t.run_for(@sfapptest.kept_switch_over_ms)
  assert_true(t.words().iter().any(fn(x) { x.0.contains("abcq") }) || @sfpages.search_bar_away(), msg="its search as it was left")
  assert_true(t.a11y_dump().contains("给设置页加一个深色模式开关") || @sfpages.search_bar_away(), msg="read out again")
}

///|
test "bar places kept: on 大屏 explicit kept=false replaces without parking on the shelf" {
  let t = @sfapptest.wide_tester([])
  t.run_for(@sfapptest.kept_switch_over_ms)
  let first = @sfbase.app.nav.top_stay().0
  @ui.view_tree().unwrap().event(t.time(), fn() { @sfbase.go_place("connects", kept=false) |> ignore })
  t.run_for(@sfapptest.kept_switch_over_ms)
  @ui.view_tree().unwrap().event(t.time(), fn() { @sfbase.go_place("chats", kept=false) |> ignore })
  t.run_for(@sfapptest.kept_switch_over_ms)
  // (Home made anew in its place: another entry, none on the shelf)
  println("bar-kept wide unkept: \{Repr(@sfbase.app.nav.pages().map(@sfapp.place_of))}")
  assert_true(@sfbase.app.nav.pages()[0] == Home)
  assert_true(@sfbase.app.nav.top_stay().0 != first)
  assert_eq(@sfbase.app.nav.shelved(Home), None)
  assert_eq(@sfbase.app.nav.shelved(Place("connects")), None)
}

///|
test "bar places kept: on 大屏 rail switch parks Place(profiles) with zero rebuilds and restores Chat from kept_left" {
  let c = @sfrealsize.RealSizeChanging::new()
  let (_, w, h, platform, _) = real_size_windows[1]
  let src_ref : Ref[@sfbase.Source?] = Ref(None)
  let made = fn() {
    match src_ref.val {
      Some(s) => s
      None => {
        @sfapp.reset()
        let s = c.source(@sffixture.fixture("home"))
        @sfapp.open_fixture_over("home", s)
        src_ref.val = Some(s)
        s
      }
    }
  }
  let t = @ui.Tester::new(
    fn(x) { @sfapp.view(x, made()) },
    tree=fn(root) { @sfapp.app_tree(made())(root) },
    w~,
    h~,
    platform~,
    window_corner=@sfapptest.test_window_corner(platform),
    corners_held=false,
    words_over_held=false,
    env=[("MBUI_LOCALE", "zh")],
  )
  t.motion_unjudged(true)
  t.set_a11y(true)
  t.run_for(@sfapptest.squeeze_opening)
  t.run_for(@sfapptest.kept_switch_over_ms)
  let src = made()
  let chat_ref = match @sfbase.app.nav.top() {
    Chat(r) => r
    _ => {
      let w = @signals.untracked(fn() { @sfbase.workspace_in_view(src).0.unwrap() })
      let first = @signals.untracked(fn() { @sfbase.chats_of(src, w.id, "all").0.unwrap().days[0].items[0] })
      let r : @sfbase.ChatRef = {
        station: first.station,
        session: first.session,
        title: first.title,
        station_name: first.station_name,
      }
      @ui.view_tree().unwrap().event(t.time(), fn() { @sfbase.nav_over_home([Chat(r)]) })
      t.run_for(@sfapptest.kept_switch_over_ms)
      r
    }
  }
  assert_true(@sfbase.app.nav.top() == Chat(chat_ref))
  // 1. Chat -> Place("profiles") (kept=true): first open builds profiles page
  t.tree_frames_from_now()
  @ui.view_tree().unwrap().event(t.time(), fn() { @sfbase.go_place("profiles", kept=true) |> ignore })
  t.run_for(@sfapptest.kept_switch_over_ms)
  let first_made = t.tree_frames().fold(init=0, fn(n, f) { n + f.made })
  let first_let_go = t.tree_frames().fold(init=0, fn(n, f) { n + f.let_go })
  assert_true(@sfbase.app.nav.top() == Place("profiles"))
  let profiles_serial = @sfbase.app.nav.top_stay().0
  assert_eq(t.unasked_faults(), [], msg="wide profiles first open unasked")
  // 2. Place("profiles") -> 对话 (go_place("chats", kept=true) + nav_over_home([Chat(chat_ref)])):
  //    profiles stays shelved, Chat restores from kept_left
  t.tree_frames_from_now()
  @ui.view_tree().unwrap().event(t.time(), fn() {
    @sfbase.go_place("chats", kept=true) |> ignore
    @sfbase.nav_over_home([Chat(chat_ref)])
  })
  t.run_for(@sfapptest.kept_switch_over_ms)
  let back_chat_made = t.tree_frames().fold(init=0, fn(n, f) { n + f.made })
  let back_chat_let_go = t.tree_frames().fold(init=0, fn(n, f) { n + f.let_go })
  assert_true(@sfbase.app.nav.top() == Chat(chat_ref))
  assert_true(@sfbase.app.nav.shelved(Place("profiles")) is Some(_), msg="profiles parked on shelf when returning to chat")
  assert_eq(t.unasked_faults(), [], msg="wide back to chat unasked")
  let (chat_a11y, chat_tabs, _) = kept_reachable(t, 8)
  assert_false(chat_a11y.is_empty(), msg="chat a11y populated")
  assert_false(chat_tabs.iter().any(fn(l) { l.contains("添加账号") }), msg="no shelved profiles focus on chat")
  // Clear focus (and any focus-triggered tooltip) left by kept_reachable before measuring the parked switch.
  @ui.view_tree().unwrap().event(t.time(), fn() { @ui.view_tree().unwrap().focus_to(None) |> ignore })
  t.run_for(@sfapptest.kept_switch_over_ms)
  // 3. Second switch back to Place("profiles") (kept=true): reuses exact entry serial with zero rebuilds/drops
  t.tree_frames_from_now()
  @ui.view_tree().unwrap().event(t.time(), fn() { @sfbase.go_place("profiles", kept=true) |> ignore })
  t.run_for(@sfapptest.kept_switch_over_ms)
  let second_made = t.tree_frames().fold(init=0, fn(n, f) { n + f.made })
  let second_let_go = t.tree_frames().fold(init=0, fn(n, f) { n + f.let_go })
  println(
    "bar-kept wide profiles: first=(made \{first_made}, let_go \{first_let_go}), back_chat=(made \{back_chat_made}, let_go \{back_chat_let_go}), second=(made \{second_made}, let_go \{second_let_go})",
  )
  assert_true(@sfbase.app.nav.top() == Place("profiles"))
  assert_eq(@sfbase.app.nav.top_stay().0, profiles_serial, msg="second switch reuses same profiles entry serial")
  assert_eq((second_made, second_let_go), (0, 0), msg="second switch to parked profiles builds/drops zero nodes")
  assert_eq(t.unasked_faults(), [], msg="wide profiles second open unasked")
  t.run_for(@sfapptest.kept_glide_over_ms)
  t.assert_idle()
}

///|
test "bar places kept: a place switched away from while its way in goes, and not come back to: the app at rest once the bar's own ways end" {
  @sfapp.new_run()
  let src = @sffixture.fixture("home")
  let t = @ui.Tester::new(fn(c) { @sfapp.view(c, src) }, tree=@sfapp.app_tree(src), w=390.0, h=844.0, platform=2)
  @sfbase.bars_picked.set(Some(([kept_bar], 0)))
  t.run_for(@sfapptest.kept_switch_over_ms)
  kept_go(t, "connects", true)
  t.run_for(@sfapptest.kept_switch_over_ms)
  // (Home again, then 连接 again within Home's way in: Home put by with its way in going)
  kept_go(t, "chats", true)
  t.run_for(@sfapptest.kept_tab_gap_ms)
  kept_go(t, "connects", true)
  t.run_for(@sfapptest.kept_switch_over_ms)
  @sfapptest.to_bar_rest(t)
  t.assert_idle()
  assert_eq(t.idle_said(), None)
}

///|
/// Place `place` opened on the workspace of real size in the phone's window (home_again_open), `choose` done on it,
/// then a finger up the page and left at rest, switched to 额度 and back, each switch kept: the words in the middle at
/// its top, as it was left and where those are once it is come back to, and where the top's are as it is left.
fn kept_remember(place : String, choose : (@ui.Tester) -> Unit) -> ((String, Array[Double]), (String, Array[Double]), Array[Double], Array[Double]) {
  let (t, _, _) = home_again_open("remember \{place}", @ui.frame_period_default)
  @sfbase.bars_picked.set(Some(([kept_bar], 0)))
  t.run_for(@sfapptest.kept_switch_over_ms)
  kept_go(t, place, true)
  t.run_for(@sfapptest.kept_switch_over_ms)
  choose(t)
  let top = kept_mark(t)
  t.drag(180.0, 560.0, 180.0, 260.0, steps=20)
  t.run_for(@sfapptest.kept_glide_over_ms)
  let left = kept_mark(t)
  let top_now = kept_mark_at(t, top.0)
  kept_go(t, "profiles", true)
  t.run_for(@sfapptest.kept_switch_over_ms)
  kept_go(t, place, true)
  t.run_for(@sfapptest.kept_switch_over_ms)
  let back = kept_mark_at(t, left.0)
  println("bar-kept remember \{place}: at its top \{Repr(top)}, left \{Repr(left)} (the top's words then at \{Repr(top_now)}), come back \{Repr(back)}")
  (top, left, top_now, back)
}

///|
/// Scrolled before it was left: what was in the middle at its top is drawn higher by most of the finger's way, or gone.
fn kept_scrolled(top : (String, Array[Double]), left : (String, Array[Double]), top_now : Array[Double]) -> Bool {
  top.1.length() > 0 && left.1.length() > 0 && (top_now.length() == 0 || top_now[0] < top.1[0] - 100.0)
}

///|
test "bar places kept: 用量 comes back scrolled where it was left" {
  // (on the workspace of real size: its activity, its people and their chats, longer than the phone's window; the owner,
  // 2026-11-12: 「三样都记得」. 连接 is not walked so here yet: 我的 picked on it there, the connects that go leave by
  // sf's keyed_rows_node, whose row reads the clock in a binding (its `going()`, made at parts_node.mbt:36), which the
  // Tester stops on (clock_read.mbt). 连接's 我的 kept is held by bar_places_today, on the fixture's two connects)
  let (top, left, top_now, back) = kept_remember("usage", fn(_) {  })
  assert_true(kept_scrolled(top, left, top_now), msg="用量 scrolled before it was left")
  assert_eq(back, left.1, msg="用量 scrolled where it was left")
}

///|
/// Each change of the real workspace's chats' lists taken (by every cause, real_size_changed's), or with `back` each
/// put back as it was first; whether any was.
fn kept_chats_changed(c : @sfrealsize.RealSizeChanging, back : Bool) -> Bool {
  let mut any = false
  for i, way in c.ways() {
    if way.0 == "chats" {
      if back {
        c.put_back(i)
        any = true
      } else {
        for change in c.changed(i) {
          for m in change.1 {
            c.put(i, m)
            any = true
          }
        }
      }
    }
  }
  any
}

///|
test "bar places kept: Home's rows changed as it rested are there at once as it is taken back, as on Home made anew; changed after, they move" {
  // (the owner's phone, 2026-11-12: back to 对话 from Station, the rows under 今天 drawn only as they came in, over
  // row_size_ms, as were each new to the list)
  for kept in [true, false] {
    let (t, c, _) = home_again_open("kept rows \{kept}", @ui.frame_period_default)
    @sfbase.bars_picked.set(Some(([kept_bar], 0)))
    t.run_for(@sfapptest.kept_switch_over_ms)
    kept_go(t, "connects", kept)
    t.run_for(@sfapptest.kept_switch_over_ms)
    assert_true(kept_chats_changed(c, false))
    t.run_for(@sfapptest.kept_few_frames_ms)
    kept_go(t, "chats", kept)
    t.run_for(@ui.frame_period_default)
    assert_true(@sfpages.rows_rest() <= t.time(), msg="kept \{kept}: no row coming or going as Home is switched back to")
    // (changed again while it is the page shown: its rows make their way as ever)
    t.run_for(@sfapptest.kept_switch_over_ms)
    assert_true(kept_chats_changed(c, true))
    t.run_for(@ui.frame_period_default)
    assert_true(@sfpages.rows_rest() > t.time(), msg="kept \{kept}: rows moving as the list changes in view")
  }
}

///|
/// How late the core answers in the test below: a phone's, a little more (PLP110's `bar_switch`, 2026-11-12: Home's
/// topics answered 9–16 ms after they were asked again).
let kept_core_late_ms : Double = 40.0

///|
test "bar places kept: Home taken back over a core that answers late shows what it showed, nothing made again, no row coming in" {
  // (the owner's phone, 2026-11-12, 0.1.8722: back to 对话 from 额度, Home's lists, let go of as it rested, were asked
  // again and shown only as the core answered: the long jobs and the rows under 今天 gone for the frames between, every
  // row then made again (2202 nodes, 50–68 ms) and coming in as were it new, drawn as slivers through that frame)
  let c = @sfrealsize.RealSizeChanging::new()
  let src : Ref[@sfbase.Source?] = Ref(None)
  let made = fn() {
    match src.val {
      Some(s) => s
      None => {
        @sfapp.reset()
        let s = { ..@sffixture.round_trip_again(c.source(@sffixture.fixture("home")), kept_core_late_ms), reads_ahead: fn() { true } }
        @sfapp.open_fixture_over("home", s)
        src.val = Some(s)
        s
      }
    }
  }
  let t = @ui.Tester::new(
    fn(x) { @sfapp.view(x, made()) },
    tree=fn(root) { @sfapp.app_tree(made())(root) },
    w=home_again_window.1,
    h=home_again_window.2,
    platform=home_again_window.3,
    window_corner=@sfapptest.test_window_corner(home_again_window.3),
    corners_held=false,
    words_over_held=false,
    env=[("MBUI_LOCALE", "zh")],
  )
  // (the core's client keeping what the places open on as it lets it go, as src/stillfail's main has it)
  @core.client.keep(@sfbase.topic_kept)
  t.motion_unjudged(true)
  t.run_for(@sfapptest.kept_switch_over_ms * 3.0)
  @sfbase.bars_picked.set(Some(([kept_bar], 0)))
  t.run_for(@sfapptest.kept_switch_over_ms)
  let rows_before = t.words().filter(fn(w) { w.2 > 120.0 && w.2 < home_again_window.2 - 120.0 && w.5 > 0.99 }).length()
  t.tree_frames_from_now()
  kept_go(t, "profiles", true)
  t.run_for(@sfapptest.kept_switch_over_ms)
  // (what 额度 made, a place made once as nodes since the profiles' list was: put by as it is left, kept)
  let away_made = t.tree_frames().fold(init=0, fn(n, f) { n + f.made })
  t.tree_frames_from_now()
  kept_go(t, "chats", true)
  let start = t.time()
  let mut made_all = 0
  let mut let_go_all = 0
  let mut moving = false
  while t.time() < start + @sfapptest.kept_switch_over_ms {
    t.frame()
    if @sfpages.rows_rest() > t.time() {
      moving = true
    }
  }
  for f in t.tree_frames() {
    made_all += f.made
    let_go_all += f.let_go
  }
  let seen = t.words().filter(fn(w) { w.2 > 120.0 && w.2 < home_again_window.2 - 120.0 && w.5 > 0.99 }).length()
  @core.client.keep(fn(_, _) { 0 })
  println("bar-kept late core: back to Home made \{made_all}, let go \{let_go_all} (额度 made \{away_made}), rows moving \{moving}; words \{rows_before} then \{seen}")
  assert_eq(seen, rows_before, msg="Home as it was left")
  assert_false(moving, msg="no row coming in as Home is taken back")
  // (but a node of Home's made while it was away, let go as it is back: bar_places_today's)
  assert_eq((made_all, let_go_all), (0, 1), msg="nothing of Home made again or let go, 额度 put by")
}

///|
test "bar places kept: a place's tab tapped while the ball is on its way from it: the ball turns back at the rate it went, its stretch not gone in a frame" {
  // (taps on a frame's moment, as a device's input is taken: the ball's speed, which its stretch and height draw, was
  // taken off in the frame after the second tap by a spring stiffer than the one that gave it, its height up 3.6 then
  // 0.2 at 60 a second: sizes_steady's, as the bar's way is judged at 60 and 120)
  @sfapp.new_run()
  let src = @sffixture.fixture("home")
  let t = @ui.Tester::new(fn(c) { @sfapp.view(c, src) }, tree=@sfapp.app_tree(src), w=390.0, h=844.0, platform=2)
  @sfbase.bars_picked.set(Some(([kept_bar], 0)))
  t.run_for(@sfapptest.kept_switch_over_ms)
  let (xs, y) = @sfapptest.today_bar_at()
  let connects = kept_bar.search("connects").unwrap()
  t.tap(xs[connects], y)
  t.run_for(@sfapptest.kept_switch_over_ms)
  t.tap(xs[0], y)
  t.run_for(@sfapptest.kept_tab_gap_ms)
  t.tap(xs[connects], y)
  t.run_for(@sfapptest.kept_switch_over_ms)
  @sfapptest.to_bar_rest(t)
  assert_eq(@sfapp.place_of(@sfbase.app.nav.top()), Some("connects"))
  t.assert_idle()
}
