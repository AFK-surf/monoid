// The bar's notch on its way, drawn as each frame is painted (bar.mbt: bar_drawn reads what goes in the phase that draws
// it): back from a chat laid out Small, the bar comes back and its notch opens (a chat's page offers no action, the
// chats' 令), after the stack's slide is over the only thing that moves. Each frame draws the notch, the discs in it
// and the places beside it where the notch has them then, nothing of the bar built or laid out again for it; a place
// pressed where it is drawn then is that place; and each frame painted so is the frame built whole (the Tester's
// looks_check, on wherever nothing is counted).

///|
/// The fixture's chat open laid out Small with a finger, gone back from (the system's back): the notch opening from
/// then, the display's frames on.
fn bar_backed() -> @ui.Tester raise {
  let t = tape_chat(2, 390.0, 844.0)
  assert_eq(bar.k.to, 0.0)
  t.set_frame_period(t.frame_period())
  t.back()
  assert_eq(bar.k.to, 1.0)
  t
}

///|
/// The fixture's chat open laid out Small with a finger, gone back from: drawn on to the end of the stack's slide (the
/// slide across the window), the display's frames from then on.
fn bar_back() -> @ui.Tester raise {
  let t = tape_chat(2, 390.0, 844.0)
  // (a chat's page: the bar gone, its notch closed)
  assert_eq(bar.k.to, 0.0)
  t.back()
  t.run_for(@ui.move_ms(390.0))
  t.set_frame_period(t.frame_period())
  // (the notch still opening, for a few frames more at least)
  assert_true(bar.k.to == 1.0 && bar.k.end() > t.time() + t.frame_period() * 4.0, msg="\{bar.k.end()} \{t.time()}")
  t
}

///|
/// How wide the last frame drew the bar's capsule of glass (Tester::drawn_glass: the glass as high as the bar, the
/// widest), its right end in by the action's room as far as the notch is open; 0 none.
fn glass_notch(t : @ui.Tester) -> Double {
  t.drawn_glass().fold(init=0.0, fn(a, g) {
    // (as high as the bar, and a little larger about its middle where a lifted lens grows the bar)
    if (g.0 - 22.0).abs() < 9.0 && (g.3 - bar_track).abs() < 4.0 && g.2 > a {
      g.2
    } else {
      a
    }
  })
}

///|
/// How wide the bar draws its capsule with the notch `k` open, on a 390 window's bar.
fn notch_of(k : Double) -> Double {
  bar_capsule_w(390.0 - 44.0, k)
}

///|
/// Where the bar's place `key` is at the last frame, across, in the window: where it is said to be (its middle), where
/// its icon is drawn (the middle of the shapes drawn across its room, at or below it, in a place's inks, dim or lit: not
/// what slides under it; the bar coming up drawn lower than it is laid out), and where the notch as it is at the frame's moment has it (bar_centres, in the bar's frame 22 in).
fn place_across(t : @ui.Tester, key : String) -> (Double, Double, Double) raise {
  let told = bar.told.unwrap()
  let items = bar_laid(told).items
  let j = items.search(key).unwrap()
  let (x, _, w, _) = said_at(t, place_label(key)).unwrap()
  // The bar may rise or enter from below; find its actual painted glass instead of assuming the distance moved.
  let bottom = t.drawn_glass_corners().fold(init=0.0, fn(a, g) {
    if (g.0 - 22.0).abs() < 9.0 && g.2 > told.width / 2.0 { dmax(a, g.1 + g.3) } else { a }
  })
  assert_true(bottom > 0.0, msg="bar glass not drawn")
  let top = bottom - bar_track - 2.0
  let mut lo = @double.infinity
  let mut hi = -@double.infinity
  for s in t.drawn_shapes() {
    let (cx, cy) = (s.0 + s.2 / 2.0, s.1 + s.3 / 2.0)
    let ink = s.5 >> 8
    if cx >= x && cx <= x + w && cy >= top && cy <= bottom + 2.0 && (ink == 0x6B7280L || ink == 0x111827L) {
      lo = dmin(lo, s.0)
      hi = dmax(hi, s.0 + s.2)
    }
  }
  assert_true(hi > lo, msg="no icon drawn in \{key}'s room")
  (x + w / 2.0, (lo + hi) / 2.0, 22.0 + bar_centres(told.width, bar.k_at(t.time()), items.length())[j])
}

///|
test "bar: back from a chat, the notch opening frame by frame: drawn where it is then, nothing of the bar built or laid out for it" {
  let t = bar_back()
  // (counted: each frame as it is drawn, none built whole beside it)
  t.check_looks(false)
  // (two frames after the stack's slide: built whole for what came from outside as it ended (an old view's watch told,
  // what it told outside), on main as on this; the bar not among them)
  t.frame_at(t.next_frame_time())
  let warm1 = "\{t.frame_perf().nodes} \{t.built_why()}"
  t.frame_at(t.next_frame_time())
  let warm2 = "\{t.frame_perf().nodes} \{t.built_why()}"
  let first = glass_notch(t)
  t.frame_at(t.next_frame_time())
  let p1 = t.frame_perf()
  let why1 = t.built_why()
  let second = glass_notch(t)
  let at = t.time()
  t.frame_at(t.next_frame_time())
  let p2 = t.frame_perf()
  let third = glass_notch(t)
  t.check_looks(true)
  // it moves: the notch drawn where it is at each frame's moment
  assert_true(first != second && second != third, msg="\{Repr(first)} \{Repr(second)} \{Repr(third)}")
  assert_true((second - notch_of(bar.k_at(at))).abs() < 0.01, msg="\{second} \{notch_of(bar.k_at(at))}")
  // and nothing of the bar is built or laid out for it
  assert_eq((p1.nodes, p1.laid, p2.nodes, p2.laid), (0, 0, 0, 0), msg="before: \{warm1} / \{warm2}; counted: \{Repr(p1)} \{why1} / \{Repr(p2)} \{t.built_why()}")
}

///|
test "bar: the notch opening, each frame painted so is the frame built whole; the places drawn and read out where it has them" {
  let t = bar_backed()
  // (the bar coming up from below the window: its places in it from the third frame on)
  t.frame_at(t.next_frame_time())
  t.frame_at(t.next_frame_time())
  t.frame_at(t.next_frame_time())
  let one = place_across(t, "profiles")
  t.frame_at(t.next_frame_time())
  let two = place_across(t, "profiles")
  // its icon drawn where the notch has it at each frame, moving with it (on the device's pixels: half a point at the
  // Tester's scale of 2; the icon's drawing as off its middle at both), and read out there
  let off = one.1 - one.2
  assert_true(one.1 != two.1 && off.abs() <= 2.0 && (two.1 - two.2 - off).abs() <= 0.5, msg="\{Repr(one)} \{Repr(two)}")
  assert_true((one.0 - one.2).abs() <= 0.5 && (two.0 - two.2).abs() <= 0.5, msg="\{Repr(one)} \{Repr(two)}")
  // to its end, each frame compared with the frame built whole (looks_check)
  t.run_for(bar_rest() - t.time())
  assert_true((glass_notch(t) - notch_of(1.0)).abs() < 0.01)
}

///|
test "bar: a place pressed where it is drawn as the notch opens is that place" {
  let t = bar_back()
  t.frame_at(t.next_frame_time())
  // (where its icon is drawn then, the middle of its row)
  let (_, drawn, _) = place_across(t, "profiles")
  let (_, y, _, h) = said_at(t, place_label("profiles")).unwrap()
  t.tap(drawn, y + h / 2.0)
  t.run_for(@ui.move_most_ms)
  assert_true(app.nav.top() == Place("profiles"))
}

///|
test "bar: a hold keeps the action's room and the places where they are, held and let go" {
  let during_rise_ms = 100.0
  let held_frame_ms = 1000.0
  let t = tester("home")
  let (xs, y) = bar_places_at()
  let open = glass_notch(t)
  let before = place_across(t, "profiles")
  assert_true((open - notch_of(1.0)).abs() < 0.01, msg="\{open}")
  t.press_at(xs[0], y)
  t.run_for(bar_hold_ms)
  t.frame()
  t.run_for(during_rise_ms)
  // (held, the lens lifted: the whole bar a little larger about its middle, the action's room and the places as they
  // were in it)
  let grown = bar.grown_at(t.time())
  let mid = 22.0 + open / 2.0
  assert_true(grown > 1.0 && (glass_notch(t) - open * grown).abs() < 0.01, msg="\{open} \{glass_notch(t)} \{grown}")
  let during = place_across(t, "profiles")
  assert_true(
    (during.0 - (mid + (before.0 - mid) * grown)).abs() <= 0.5 && (during.2 - before.2).abs() <= 0.01,
    msg="\{Repr(before)} \{Repr(during)}",
  )
  t.run_for(held_frame_ms)
  assert_true((glass_notch(t) - open * (1.0 + press_growth)).abs() < 0.01)
  t.release(xs[0], y)
  t.run_for(held_frame_ms)
  let after = place_across(t, "profiles")
  assert_true((glass_notch(t) - open).abs() < 0.001)
  assert_true((after.0 - before.0).abs() <= 0.5 && (after.1 - before.1).abs() <= 0.5, msg="\{Repr(before)} \{Repr(after)}")
}

///|
test "bar: sliding chooses the place under the finger, either side of the line between two places" {
  for ms in [100.0, 1000.0] {
    let t = tester("home")
    let (xs, y) = bar_places_at()
    let items = bar_laid(bar.told.unwrap()).items
    assert_eq(items[0], "chats")
    assert_eq(items[1], "profiles")
    t.press_at(xs[2], y)
    t.run_for(bar_hold_ms)
    t.frame()
    t.run_for(ms)
    let boundary = (xs[0] + xs[1]) / 2.0
    t.move_to(boundary + 4.0, y)
    assert_eq(bar.hovered, 1, msg="\{ms}")
    t.move_to(boundary - 4.0, y)
    assert_eq(bar.hovered, 0, msg="\{ms}")
    t.release(boundary - 4.0, y)
    assert_true(app.nav.top() == Home, msg="\{ms}")
  }
}

///|
test "bar: capsule and action circle share one liquid glass backdrop capture" {
  let t = tester("home")
  let (_, h) = t.size()
  let liquids = t.drawn_glass().filter(fn(g) { g.4 == 6 && g.1 >= h / 2.0 })
  assert_eq(liquids.length(), 2, msg="\{Repr(liquids)}")
  assert_true(liquids[0].5 > 0, msg="\{Repr(liquids)}")
  assert_eq(liquids[1].5, liquids[0].5, msg="\{Repr(liquids)}")
}

///|
test "glass capture sharing: Small home and chat each use at most 2 distinct liquid glass captures" {
  for mode in ["home", "chat"] {
    let t = tester(mode)
    let runs : Set[Int] = Set([])
    let liquids = t.drawn_glass().filter(fn(g) { g.4 == 6 })
    for g in liquids {
      assert_true(g.5 > 0, msg="\{mode}: \{Repr(liquids)}")
      runs.insert(g.5)
    }
    assert_true(liquids.length() >= 3, msg="\{mode}: expected >= 3 liquid glasses, got \{Repr(liquids)}")
    assert_true(runs.length() <= 2, msg="\{mode}: expected <= 2 distinct liquid captures, got \{runs.length()} in \{Repr(liquids)}")
  }
}

///|
test "bar: tab switch obeys capillary contact/break hysteresis" {
  let settle_ms = 1000.0
  let t = tester("home")
  assert_eq((bar.k.to, bar_merge_at(t.time())), (1.0, 0.0))
  // 1. Tab switch: Chats -> Remote (k: 1 -> 0)
  let t_tab0 = t.time()
  assert_true(@sfbase.go_place("remote"))
  t.draw()
  assert_eq(bar.k.to, 0.0)
  let t_tab_end = dmax(bar_rest(), t.time())
  let mut touched_tab = false
  let mut early_magnet_tab = false
  let mut peak_tab_fuse = 0.0
  let mut s = t_tab0
  while s <= t_tab_end {
    let gap = (bar_track + act_gap) * bar.k_at(s) - bar_track
    let m = bar_merge_at(s)
    if gap <= bar_bond_contact_gap {
      touched_tab = true
    } else if !touched_tab && m > 0.0 {
      early_magnet_tab = true
    }
    if gap >= -12.0 && gap <= 0.0 {
      peak_tab_fuse = dmax(peak_tab_fuse, m)
    }
    s += 2.0
  }
  t.run_for(settle_ms)
  let tab_closed_rest = (bar.k_at(t.time()) <= 0.002, bar_merge_at(t.time()) == 0.0)
  // 2. Tab switch back: Remote -> Chats (k: 0 -> 1)
  let t_back0 = t.time()
  assert_true(@sfbase.go_place("chats"))
  t.draw()
  assert_eq(bar.k.to, 1.0)
  let t_back_end = dmax(bar_rest(), t.time())
  let mut peak_tab_split = 0.0
  let mut tab_snap_zero = false
  let mut c = t_back0
  while c <= t_back_end {
    let gap = (bar_track + act_gap) * bar.k_at(c) - bar_track
    let m = bar_merge_at(c)
    if gap >= 2.0 && gap <= 7.5 {
      peak_tab_split = dmax(peak_tab_split, m)
    }
    if peak_tab_split >= 25.0 && gap >= bar_bond_break_gap && m == 0.0 {
      tab_snap_zero = true
    }
    c += 2.0
  }
  t.run_for(settle_ms)
  let tab_open_rest = ((bar.k_at(t.time()) - 1.0).abs() < 0.001, bar_merge_at(t.time()) == 0.0)
  assert_eq(
    (early_magnet_tab, peak_tab_fuse >= 18.0, tab_closed_rest, peak_tab_split >= 25.0, tab_snap_zero, tab_open_rest),
    (false, true, (true, true), true, true, (true, true)),
    msg="tab_fuse=\{peak_tab_fuse} tab_split=\{peak_tab_split}",
  )
}

///|
fn bar_test_sd_rr(px : Double, py : Double, x : Double, y : Double, w : Double, h : Double, r : Double) -> Double {
  let cx = x + w * 0.5
  let cy = y + h * 0.5
  let qx = (px - cx).abs() - (w * 0.5 - r)
  let qy = (py - cy).abs() - (h * 0.5 - r)
  let ox = dmax(qx, 0.0)
  let oy = dmax(qy, 0.0)
  (ox * ox + oy * oy).sqrt() + dmin(dmax(qx, qy), 0.0) - r
}

///|
fn bar_test_smin_k(a : Double, b : Double, k : Double) -> Double {
  if k <= 0.0 {
    dmin(a, b)
  } else {
    let h = dmax(k - (a - b).abs(), 0.0) / k
    dmin(a, b) - h * h * k * 0.25
  }
}

///|
/// Measures how far the merged liquid glass SDF (`smin_k(capsule, disc, merge)`) bulges past the panel's outer right
/// edge (`x = w`) or bottom edge (`y = row_top + bar_track`) at moment `t`, matching the GPU `sd_group` shader.
fn bar_test_sdf_overshoot(t : Double, w : Double, row_top : Double) -> (Double, Double) {
  let k = bar.k_at(t)
  let panel = row_top + bar_track
  let clip_top = panel - bar_menu.height_at(t)
  let cap_w = bar_cur_capsule_w(w, k, bar.collapse_at(t))
  let cap_h = panel - clip_top
  let cap_r = dmin(bar_rad(bar_track), cap_h * 0.5)
  let (alpha, sc) = bar_disc_look_at(t)
  let merge = bar_merge_at(t)
  let dx = bar_disc_dx_at(t)
  let ds = bar_track * sc
  let dcx = w - bar_track * 0.5 + dx
  let dcy = row_top + bar_track * 0.5
  let sd_g = fn(px : Double, py : Double) {
    let da = bar_test_sd_rr(px, py, 0.0, clip_top, cap_w, cap_h, cap_r)
    if alpha <= 0.001 || ds <= 0.001 {
      da
    } else {
      let db = bar_test_sd_rr(px, py, dcx - ds * 0.5, dcy - ds * 0.5, ds, ds, ds * 0.5)
      bar_test_smin_k(da, db, merge)
    }
  }
  let bound_right = if alpha > 0.001 && ds > 0.001 { dmax(w, dcx + ds * 0.5) } else { w }
  let bound_bot = if alpha > 0.001 && ds > 0.001 { dmax(panel, dcy + ds * 0.5) } else { panel }
  let mut max_right = 0.0
  let mut yi = clip_top
  while yi <= bound_bot + 1.0 {
    if sd_g(bound_right, yi) <= 0.0 {
      let mut lo = bound_right
      let mut hi = bound_right + 16.0
      for _ in 0..<14 {
        let mid = 0.5 * (lo + hi)
        if sd_g(mid, yi) <= 0.0 {
          lo = mid
        } else {
          hi = mid
        }
      }
      max_right = dmax(max_right, lo - bound_right)
    }
    yi += 2.0
  }
  let mut max_bot = 0.0
  let mut xi = dmax(0.0, w - 90.0)
  while xi <= bound_right + 12.0 {
    if sd_g(xi, bound_bot) <= 0.0 {
      let mut lo = bound_bot
      let mut hi = bound_bot + 16.0
      for _ in 0..<14 {
        let mid = 0.5 * (lo + hi)
        if sd_g(xi, mid) <= 0.0 {
          lo = mid
        } else {
          hi = mid
        }
      }
      max_bot = dmax(max_bot, lo - bound_bot)
    }
    xi += 2.0
  }
  (max_right, max_bot)
}

///|
test "bar: ＋ buds smoothly from capsule with zero single-frame corner bloat across a tab switch" {
  let settle_ms = 1000.0
  let t = tester("home")
  let told = bar.told.unwrap()
  let l = bar_laid(told)
  let mut max_right = 0.0
  let mut max_bot = 0.0
  let mut max_step_right = 0.0
  let mut max_step_bot = 0.0
  let prev_r = Ref(-1.0)
  let prev_b = Ref(-1.0)
  let reset_step = fn() {
    prev_r.val = -1.0
    prev_b.val = -1.0
  }
  let sample_span = fn(t0 : Double, t1 : Double) {
    let mut s = t0
    while s <= t1 {
      let (r, b) = bar_test_sdf_overshoot(s, l.w, l.row_top)
      max_right = dmax(max_right, r)
      max_bot = dmax(max_bot, b)
      if prev_r.val >= 0.0 {
        max_step_right = dmax(max_step_right, (r - prev_r.val).abs())
        max_step_bot = dmax(max_step_bot, (b - prev_b.val).abs())
      }
      prev_r.val = r
      prev_b.val = b
      s += 8.0
    }
  }
  // Tab switch: Chats -> Remote -> Chats
  reset_step()
  let s0 = t.time()
  assert_true(@sfbase.go_place("remote"))
  t.draw()
  sample_span(s0, dmax(bar_rest(), t.time()))
  t.run_for(settle_ms)
  reset_step()
  let s1 = t.time()
  assert_true(@sfbase.go_place("chats"))
  t.draw()
  sample_span(s1, dmax(bar_rest(), t.time()))
  t.run_for(settle_ms)
  assert_true(
    max_right <= 0.5 && max_bot <= 1.2 && max_step_right <= 0.6 && max_step_bot <= 0.6,
    msg="liquid glass corner bloat: max_right=\{max_right}pt max_bot=\{max_bot}pt step_r=\{max_step_right}pt step_b=\{max_step_bot}pt",
  )
}

///|
test "perf86: bar_ball_shown_at matches bar_ball_at -> bar_ball_frame across transitions" {
  let check_at = fn(s : Double) raise {
    let l = bar_laid_now()
    let got = bar_ball_shown_at(l, s)
    let a = bar_ball_at(s)
    let (cx, cy, sw, sh) = bar_ball_frame(a, l)
    let g = bar.grown_at(s)
    let gx = g * bar_menu.major_at(s)
    let mid = bar_cur_capsule_w(l.w, a.k, a.collapse) / 2.0
    let want = (mid + (cx - mid) * gx, cy, sw * gx * a.scale, sh * g * a.scale)
    assert_eq(got.0.reinterpret_as_int64(), want.0.reinterpret_as_int64())
    assert_eq(got.1.reinterpret_as_int64(), want.1.reinterpret_as_int64())
    assert_eq(got.2.reinterpret_as_int64(), want.2.reinterpret_as_int64())
    assert_eq(got.3.reinterpret_as_int64(), want.3.reinterpret_as_int64())
  }
  let t = bar_back()
  // Sample mid-notch opening and post-settle.
  let t0 = t.time()
  for i in 0..<8 {
    check_at(t0 + i.to_double() * 24.0)
  }
  let settle_ms = dmax(0.0, bar_rest() - t.time())
  t.run_for(settle_ms)
  // Sample tab switch with ball flex/scale motion.
  assert_true(@sfbase.go_place("remote"))
  t.draw()
  let t1 = t.time()
  for i in 0..<10 {
    check_at(t1 + i.to_double() * 20.0)
  }
  // Sample pressed/lifted lens state (held > 0) and collapsed state.
  let prev_held = bar.ball_held_up.value_at(t1)
  let prev_collapse = bar.collapse.value_at(t1)
  for h in [0.0, 0.5, 1.0] {
    bar.ball_held_up.put(h)
    for c in [0.0, 0.25, 0.75] {
      bar.collapse.put(c)
      check_at(t1 + 40.0)
      check_at(t1 + 200.0)
    }
  }
  bar.ball_held_up.put(prev_held)
  bar.collapse.put(prev_collapse)
}
