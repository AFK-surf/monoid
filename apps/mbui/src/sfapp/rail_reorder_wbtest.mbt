// The rail's lists put in another order by the hand (sfdesk's rail_reorder.mbt), each frame: the key held drawn where
// the hand has it from where it went down, within its list and what scrolls it; those it passes making way without a
// step; let go, gliding into its slot, the order kept, nothing jumping as the order comes back; a finger's long press
// lifting it (felt), a finger's swipe scrolling, a finger held and let go asking for its menu; no tip meanwhile.

///|
/// The key named `label`'s middle as it is drawn now.
fn rr_mid(t : @ui.Tester, label : String) -> (Double, Double) {
  let (x, y, w, h) = t.query(Button, label~).unwrap().rect
  (x + w / 2.0, y + h / 2.0)
}

///|
/// Whether a frame may step what makes way or glides this far, at most (points): what the spring moves in a 60 fps frame
/// at its fastest, over a slot (rows making way: @motion.move_damped), with room. A frame `dt` ms long at another rate
/// may step as much more or less (rr_step).
let rr_step_most : Double = 8.0

///|
/// A step of `d` points in a frame `dt` ms long, as much as it would be in a 60 fps frame at that speed (what
/// rr_step_most bounds).
fn rr_step(d : Double, dt : Double) -> Double {
  if dt <= 0.0 {
    d
  } else {
    d * (1000.0 / 60.0) / dt
  }
}

///|
/// A frame drawn on `t`: how long it was (ms).
fn rr_frame(t : @ui.Tester) -> Double {
  let t0 = t.time()
  t.frame()
  t.time() - t0
}

///|
/// Whether key `held` is drawn over key `under` where they overlap, read off the last frame's instances: its ground
/// drawn after the other's ground and all drawn after that before the next ground (the other's mark, letter or icon)
/// (true where they do not overlap).
fn rr_drawn_over(t : @ui.Tester, held : String, under : String) -> Bool {
  let ground = fn(label : String) {
    let (kx, ky, kw, kh) = t.query(Button, label~).unwrap().rect
    let side = if kw > 34.0 { 30.0 * kw / 38.0 } else { kw }
    (kx + (kw - side) / 2.0, ky + (kh - side) / 2.0, side)
  }
  let (hx, hy, hs) = ground(held)
  let (ux, uy, us) = ground(under)
  if hy + hs <= uy + 1.0 || uy + us <= hy + 1.0 {
    return true
  }
  let ins = t.drawn_instances()
  let is_ground = fn(a : Array[Double]) { a[5].to_int() == 0 && a[11] > 0.01 }
  let at = fn(gx : Double, gy : Double, side : Double) {
    let mut found = -1
    for i, a in ins {
      if is_ground(a) &&
        (a[0] - gx).abs() < 1.0 &&
        (a[1] - gy).abs() < 1.0 &&
        (a[2] - side).abs() < 1.0 &&
        (a[3] - side).abs() < 1.0 {
        found = i
      }
    }
    found
  }
  let h0 = at(hx, hy, hs)
  let u0 = at(ux, uy, us)
  if h0 < 0 || u0 < 0 {
    return false
  }
  // (the other's own: from its ground to the next ground drawn)
  let mut u1 = ins.length()
  for i in (u0 + 1)..<ins.length() {
    if is_ground(ins[i]) {
      u1 = i
      break
    }
  }
  h0 >= u1
}

///|
/// Every drawn piece of the key named `label` as it is drawn now (its ground, its letter, mark or icon, its bar) cut by
/// what clips it: what was cut, else "". Its ground is the 30 square in its middle (a place's 38 key round it, what
/// the rail being changed draws round that its own, cut as ever at the list's ends).
fn rr_cut(t : @ui.Tester, label : String) -> String {
  let (kx, ky, kw, kh) = t.query(Button, label~).unwrap().rect
  // (its ground as drawn now: as much larger than 30 as the key is than it was laid out)
  let side = if kw > 34.0 { 30.0 * kw / 38.0 } else { kw }
  let (gx, gy) = (kx + (kw - side) / 2.0, ky + (kh - side) / 2.0)
  let mut cut = ""
  for a in t.drawn_instances() {
    let (x, y, w, h) = (a[0], a[1], a[2], a[3])
    if a[5].to_int() == 12 || w <= 0.0 || h <= 0.0 || a[11] <= 0.01 {
      continue
    }
    // (within its ground as it is drawn, or its bar beside it: what is its)
    if x < gx - rail_bar_room - 0.5 || x + w > gx + side + 0.5 || y < gy - 0.5 || y + h > gy + side + 0.5 {
      continue
    }
    let (c0, c1, c2, c3) = (a[16], a[17], a[18], a[19])
    if x < c0 - 0.01 || y < c1 - 0.01 || x + w > c2 + 0.01 || y + h > c3 + 0.01 {
      cut = cut + " (\{x},\{y} \{w}x\{h}) by (\{c0},\{c1},\{c2},\{c3})"
    }
  }
  cut
}

///|
/// How much of the ground of the key named `label` shows at its top and foot at least, as it is drawn now, faded as
/// what scrolls it fades toward an end it goes on past (an instance's 52-55: where the fade at its top begins and how
/// long it is, the same at its foot); 1 where none of it is faded, 0 where it is not drawn.
fn rr_shown(t : @ui.Tester, label : String) -> Double {
  let (kx, ky, kw, kh) = t.query(Button, label~).unwrap().rect
  let side = if kw > 34.0 { 30.0 * kw / 38.0 } else { kw }
  let (gx, gy) = (kx + (kw - side) / 2.0, ky + (kh - side) / 2.0)
  let mut shown = 0.0
  for a in t.drawn_instances() {
    if a[5].to_int() == 0 &&
      a[11] > 0.01 &&
      a.length() >= 56 &&
      (a[0] - gx).abs() < 1.0 &&
      (a[1] - gy).abs() < 1.0 &&
      (a[2] - side).abs() < 1.0 &&
      (a[3] - side).abs() < 1.0 {
      let at = fn(y : Double) {
        let top = if a[53] > 0.0 { dmax(0.0, dmin(1.0, (y - a[52]) / a[53])) } else { 1.0 }
        let foot = if a[55] > 0.0 { dmax(0.0, dmin(1.0, (a[54] - y) / a[55])) } else { 1.0 }
        top * foot
      }
      shown = dmin(at(a[1]), at(a[1] + a[3]))
    }
  }
  shown
}

///|
/// How long a key is held still past the foot of its list in a short window while the list scrolls on by itself (as
/// far as it goes, those it passes made way for it).
let rr_held_still_ms : Double = 800.0

///|
/// How far out of its key's left the bar of the workspace in view is drawn (sfdesk's rail_bar_out and its width).
let rail_bar_room : Double = 10.0

///|
/// How far the hand goes before a key is taken from it (sfdesk's rail_slop).
let rr_slop : Double = 4.0

///|
/// A wide window `w` by `h` (on `platform`), held by a finger or the mouse, the rail at rest.
fn rr_tester(calls : Array[Made], w : Double, h : Double, platform : Int, finger : Bool) -> @ui.Tester {
  let t = wide_tester(calls, w~, h~, platform~)
  t.host_says_finger(Some(finger))
  t.run_for(@ui.move_most_ms)
  t
}

///|
/// What a drag along a list said each frame, and of the list's other keys how far each frame stepped them at most.
priv struct RrSeen {
  // (the key held: its middle each frame and where the hand had it)
  mut most_off : Double
  mut most_step : Double
  mut cuts : String
  // (frames it was taken by the hand but not drawn lifted)
  mut unlifted : Int
  // (frames it was drawn under one of the others it overlapped)
  mut under : Int
}

///|
/// Held by the hand at the middle of `label` (a finger: held still a long press first; a mouse: pointed at first), moved
/// along `path` (from where it went down, a step a frame), let go at its end and drawn till it rests: each frame the key
/// drawn where the hand has it (clamped to `lo` … `hi`, the middles of the list's first and last slots, once it is
/// taken: past the slop, or lifted), the others (`others`) stepping no more than a spring does, nothing of the key cut.
fn rr_drag(
  t : @ui.Tester,
  label : String,
  others : Array[String],
  path : Array[(Double, Double)],
  lo : Double,
  hi : Double,
  finger : Bool,
) -> RrSeen {
  let (sx, sy) = rr_mid(t, label)
  let seen : RrSeen = { most_off: 0.0, most_step: 0.0, cuts: "", unlifted: 0, under: 0 }
  let before = Map::from_array(others.map(fn(o) { (o, rr_mid(t, o).1) }))
  let step = fn(dt : Double) {
    for o in others {
      let y = rr_mid(t, o).1
      let d = rr_step((y - before.get(o).unwrap()).abs(), dt)
      if d > seen.most_step {
        seen.most_step = d
      }
      before[o] = y
      if @sfdesk.rail_lifted.get() != "" && !rr_drawn_over(t, label, o) {
        seen.under = seen.under + 1
      }
    }
    let c = rr_cut(t, label)
    if c != "" {
      seen.cuts = seen.cuts + " [\{label}" + c + "]"
    }
  }
  if finger {
    t.touch_at(0, sx, sy, t.time())
    t.run_for(@ui.long_press_ms + 1.0)
  } else {
    t.move_to(sx, sy)
    t.frame()
    t.touch_at(0, sx, sy, t.time())
    t.frame()
  }
  // (taken past the slop: a mouse's drag, or a finger's once it lifted it; till then where it is)
  let mut taken = false
  let mut last = (sx, sy)
  for d in path {
    let (px, py) = (sx + d.0, sy + d.1)
    if d.0.abs() > rr_slop || d.1.abs() > rr_slop {
      taken = true
    }
    t.touch_at(1, px, py, t.time())
    let dt = rr_frame(t)
    last = (px, py)
    let want = if taken { dmax(lo, dmin(hi, py)) } else { sy }
    let off = (rr_mid(t, label).1 - want).abs()
    if off > seen.most_off {
      seen.most_off = off
    }
    if taken && @sfdesk.rail_lifted.get() == "" {
      seen.unlifted = seen.unlifted + 1
    }
    step(dt)
  }
  t.touch_at(2, last.0, last.1, t.time())
  let others_and_it = others.copy()
  others_and_it.push(label)
  let at = Map::from_array(others_and_it.map(fn(o) { (o, rr_mid(t, o).1) }))
  let t0 = t.time()
  while t.time() - t0 < @ui.move_most_ms + 100.0 {
    let dt = rr_frame(t)
    for o in others_and_it {
      let y = rr_mid(t, o).1
      let d = rr_step((y - at.get(o).unwrap()).abs(), dt)
      if d > seen.most_step {
        seen.most_step = d
      }
      at[o] = y
    }
    let c = rr_cut(t, label)
    if c != "" {
      seen.cuts = seen.cuts + " [let go: \{label}" + c + "]"
    }
  }
  t.run_for(@ui.move_most_ms)
  seen
}

///|
/// A path from `from` to `to`, `steps` steps.
fn rr_line(from : (Double, Double), to : (Double, Double), steps : Int) -> Array[(Double, Double)] {
  Array::makei(steps, fn(i) {
    let f = (i + 1).to_double() / steps.to_double()
    (from.0 + (to.0 - from.0) * f, from.1 + (to.1 - from.1) * f)
  })
}

///|
/// The workspaces' order the last prefs.set said, if one did.
fn rr_ws_order(calls : Array[Made]) -> Array[String]? {
  let said = named(calls, "prefs.set").filter(fn(c) { field(Some(c.params), "workspaceOrder") is Some(_) })
  match said.last() {
    Some(c) =>
      Some(
        items(Some(c.params), "workspaceOrder").map(fn(j) {
          match j {
            String(p) => p
            _ => ""
          }
        }),
      )
    None => None
  }
}

///|
test "a workspace dragged by a mouse (1280x800) or a finger after a long press (an iPad, 1024x768): drawn where the hand has it, within its list, past the ＋ and the foot and across, never cut; let go, glides into the slot it went to, nothing jumping" {
  for cfg in [(1280.0, 800.0, 0, false), (1024.0, 768.0, 1, true), (1366.0, 1024.0, 1, true)] {
    let (w, h, platform, finger) = cfg
    let calls : Array[Made] = []
    let t = rr_tester(calls, w, h, platform, finger)
    let lo = rr_mid(t, "星火工作室").1
    let hi = rr_mid(t, "个人").1
    // up past the ＋ and over, down past the foot, across both ways, back up a slot
    let path = rr_line((0.0, 0.0), (0.0, -100.0), 40)
    path.append(rr_line((0.0, -100.0), (0.0, 80.0), 40))
    path.append(rr_line((0.0, 80.0), (60.0, 0.0), 12))
    path.append(rr_line((60.0, 0.0), (-60.0, -10.0), 12))
    path.append(rr_line((-60.0, -10.0), (0.0, hi - lo - 6.0), 10))
    path.append(rr_line((0.0, hi - lo - 6.0), (0.0, lo - hi), 12))
    let seen = rr_drag(t, "个人", ["星火工作室"], path, lo, hi, finger)
    let tag = "\{w}x\{h} finger=\{finger}"
    assert_true(seen.most_off < 0.01, msg="\{tag}: the key held off the hand by \{seen.most_off}")
    assert_true(seen.most_step <= rr_step_most, msg="\{tag}: a key stepped \{seen.most_step} in a frame")
    assert_eq(seen.cuts, "", msg="\{tag}: cut")
    assert_eq(seen.unlifted, 0, msg="\{tag}: lifted all the way")
    assert_eq(seen.under, 0, msg="\{tag}: drawn over those it overlaps")
    assert_true(rr_ws_order(calls) is Some(_), msg="\{tag}: kept")
    assert_true(rr_mid(t, "个人").1 < rr_mid(t, "星火工作室").1, msg="\{tag}: moved")
    assert_eq(rr_mid(t, "个人").1, lo, msg="\{tag}: in the first slot")
    assert_eq(@sfdesk.rail_lifted.get(), "", msg="\{tag}: set down")
  }
}

///|
test "places dragged while the rail is changed: let go between two slots, past the first or past the last, each lands in the nearest slot, those passed made way" {
  let calls : Array[Made] = []
  let t = rr_tester(calls, 1280.0, 800.0, 0, false)
  @sfdesk.wide.editing.set(true)
  t.run_for(@ui.move_most_ms)
  let names = ["待处理", "对话", "文件", "远程", "Station：Station", "Profile", "连接", "用量"]
  let lo = rr_mid(t, names[0]).1
  let hi = rr_mid(t, names[names.length() - 1]).1
  let kept = fn() {
    let said = named(calls, "prefs.set").filter(fn(c) { field(Some(c.params), "rails") is Some(_) })
    match said.last() {
      Some(c) =>
        items(field(Some(c.params), "rails"), "ws1").map(fn(j) {
          match j {
            String(p) => p
            _ => ""
          }
        })
      None => []
    }
  }
  // 文件 down a slot and most of the gap after it (1.45 slots): the next slot
  let others = names.filter(fn(n) { n != "文件" })
  let seen = rr_drag(t, "文件", others, rr_line((0.0, 0.0), (0.0, @sfdesk.rail_pitch * 1.45), 16), lo, hi, false)
  assert_true(seen.most_off < 0.01 && seen.most_step <= rr_step_most && seen.cuts == "" && seen.under == 0, msg="\{Repr(seen.most_off)} \{Repr(seen.most_step)} \{seen.cuts} under \{seen.under}")
  assert_eq(kept().search("files"), Some(3), msg="into the gap: \{Repr(kept())}")
  // 文件 (now 4th) up far past the first: the first slot
  let seen = rr_drag(t, "文件", others, rr_line((0.0, 0.0), (0.0, -400.0), 24), lo, hi, false)
  assert_true(seen.most_off < 0.01 && seen.most_step <= rr_step_most && seen.cuts == "" && seen.under == 0, msg="\{Repr(seen.most_off)} \{Repr(seen.most_step)} \{seen.cuts} under \{seen.under}")
  assert_eq(kept().search("files"), Some(0), msg="past the first: \{Repr(kept())}")
  // and down far past the last: the last slot
  let seen = rr_drag(t, "文件", others, rr_line((0.0, 0.0), (0.0, 600.0), 24), lo, hi, false)
  assert_true(seen.most_off < 0.01 && seen.most_step <= rr_step_most && seen.cuts == "" && seen.under == 0, msg="\{Repr(seen.most_off)} \{Repr(seen.most_step)} \{seen.cuts} under \{seen.under}")
  assert_eq(kept().search("files"), Some(7), msg="past the last: \{Repr(kept())}")
  assert_eq(rr_mid(t, "文件").1, hi, msg="drawn in the last slot")
  @sfdesk.wide.editing.set(false)
}

///|
test "a place held by a finger a long press and moved a slot down while the rail is changed (an iPad): lifted, felt, moved there; one let go without moving: its menu, no move; the rail not being changed, a finger's long press its menu at once, as ever" {
  let calls : Array[Made] = []
  let t = rr_tester(calls, 1024.0, 768.0, 1, true)
  @sfdesk.wide.editing.set(true)
  t.run_for(@ui.move_most_ms)
  let names = ["待处理", "对话", "文件", "远程", "Station：Station", "Profile", "连接", "用量"]
  let lo = rr_mid(t, names[0]).1
  let hi = rr_mid(t, names[names.length() - 1]).1
  let others = names.filter(fn(n) { n != "文件" })
  let seen = rr_drag(t, "文件", others, rr_line((0.0, 0.0), (0.0, @sfdesk.rail_pitch), 12), lo, hi, true)
  assert_true(seen.most_off < 0.01 && seen.most_step <= rr_step_most && seen.cuts == "" && seen.under == 0, msg="\{Repr(seen.most_off)} \{Repr(seen.most_step)} \{seen.cuts} under \{seen.under}")
  assert_true(t.haptics().contains(LongPress), msg="felt as it lifted")
  let said = named(calls, "prefs.set").filter(fn(c) { field(Some(c.params), "rails") is Some(_) })
  assert_eq(said.length(), 1)
  assert_eq(items(field(Some(said[0].params), "rails"), "ws1")[3], Json::string("files"))
  assert_true(@sfdesk.wide.rail_menu.get() is None, msg="no menu for a move")
  // held still and let go: its menu, as a right click there
  let (x, y) = rr_mid(t, "远程")
  t.touch_at(0, x, y, t.time())
  t.run_for(@ui.long_press_ms + 1.0)
  assert_eq(@sfdesk.rail_lifted.get(), "remote", msg="lifted")
  assert_true(@sfdesk.wide.rail_menu.get() is None, msg="no menu while held")
  t.touch_at(2, x, y, t.time())
  t.run_for(@ui.move_most_ms)
  assert_true(@sfdesk.wide.rail_menu.get() is Some(("remote", _)), msg="its menu once let go")
  assert_eq(@sfdesk.rail_lifted.get(), "", msg="set down")
  assert_eq(named(calls, "prefs.set").filter(fn(c) { field(Some(c.params), "rails") is Some(_) }).length(), 1)
  // the rail not being changed: a finger's long press on a place is the tree's, its menu while it is held, nothing lifted
  @sfdesk.wide.rail_menu.set(None)
  @sfdesk.wide.editing.set(false)
  t.run_for(@ui.move_most_ms)
  let (x, y) = rr_mid(t, "文件")
  t.touch_at(0, x, y, t.time())
  t.run_for(@ui.long_press_ms + 50.0)
  assert_eq(@sfdesk.rail_lifted.get(), "", msg="not lifted outside the rail being changed")
  assert_true(@sfdesk.wide.rail_menu.get() is Some(("files", _)), msg="its menu at the hold")
  t.touch_at(2, x, y, t.time())
  t.run_for(@ui.move_most_ms)
  assert_eq(named(calls, "prefs.set").filter(fn(c) { field(Some(c.params), "rails") is Some(_) }).length(), 1)
}

///|
test "a workspace a finger swipes at once (an iPad): not lifted, not moved, no menu; a mouse's slow click on one: its press" {
  let calls : Array[Made] = []
  let t = rr_tester(calls, 1024.0, 768.0, 1, true)
  let (sx, sy) = rr_mid(t, "个人")
  t.touch_at(0, sx, sy, t.time())
  t.frame()
  for d in rr_line((0.0, 0.0), (0.0, -40.0), 8) {
    t.touch_at(1, sx, sy + d.1, t.time())
    t.frame()
    assert_eq(@sfdesk.rail_lifted.get(), "", msg="not lifted by a swipe")
  }
  t.touch_at(2, sx, sy - 40.0, t.time())
  t.run_for(@ui.move_most_ms)
  assert_true(rr_ws_order(calls) is None, msg="a swipe moved nothing")
  assert_true(@sfdesk.wide.rail_menu.get() is None)
  assert_true(rr_mid(t, "个人").1 > rr_mid(t, "星火工作室").1)
  // a mouse held still on 个人 longer than a long press and let go on it: pressed (switched to it), not lifted
  t.host_says_finger(Some(false))
  t.move_to(sx, sy)
  t.frame()
  let picked = app.picked.get()
  t.touch_at(0, sx, sy, t.time())
  t.run_for(@ui.long_press_ms + 100.0)
  assert_eq(@sfdesk.rail_lifted.get(), "", msg="a mouse lifts nothing by holding")
  t.touch_at(2, sx, sy, t.time())
  t.run_for(@ui.move_most_ms)
  assert_true(app.picked.get() != picked, msg="pressed: switched to it")
}

///|
test "no tip of the rail while a key is dragged, nor on it after it is let go till the pointer leaves it" {
  let calls : Array[Made] = []
  let t = rr_tester(calls, 1280.0, 800.0, 0, false)
  let tip_of = fn() { t.words().iter().any(fn(w) { w.0.has_prefix("个人") }) }
  let (sx, sy) = rr_mid(t, "个人")
  t.move_to(sx, sy)
  t.run_for(@sf.tip_delay_ms * 2.0)
  assert_true(tip_of(), msg="its tip at rest, pointed at")
  t.touch_at(0, sx, sy, t.time())
  t.frame()
  for d in rr_line((0.0, 0.0), (0.0, -36.0), 12) {
    t.touch_at(1, sx, sy + d.1, t.time())
    t.frame()
  }
  t.run_for(@sf.tip_delay_ms * 2.0)
  assert_false(tip_of(), msg="no tip while dragged")
  t.touch_at(2, sx, sy - 36.0, t.time())
  t.run_for(@sf.tip_delay_ms * 2.0)
  assert_false(tip_of(), msg="no tip after it is let go, the pointer still on it")
}

///|
/// wide_tester's window (1280x800, a mouse), its prefs.set answered only as `answer` is told to (each held there till
/// then: `true` the core's answer, `false` a refusal).
fn rr_held_tester(calls : Array[Made], held : Array[(Bool) -> Unit]) -> @ui.Tester {
  new_run()
  let base = fixture("home")
  let src : Source = {
    ..base,
    call: fn(name, params, done) {
      calls.push({ name, params, bytes: None, done })
      if name == "prefs.set" {
        held.push(fn(ok) {
          if ok {
            (base.call)(name, params, done)
          } else {
            done(Err(Json::string("refused")))
          }
        })
      } else {
        (base.call)(name, params, done)
      }
    },
  }
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=800.0)
  t.host_says_finger(Some(false))
  t.run_for(@ui.move_most_ms)
  t
}

///|
/// 个人 dragged a slot up by the mouse and let go on `t`, then drawn `frames` frames: how far a frame stepped either
/// key at most (`answer` told at the fourth of them).
fn rr_up_and_answer(t : @ui.Tester, held : Array[(Bool) -> Unit], ok : Bool) -> Double {
  let (sx, sy) = rr_mid(t, "个人")
  t.move_to(sx, sy)
  t.frame()
  t.touch_at(0, sx, sy, t.time())
  t.frame()
  for d in rr_line((0.0, 0.0), (0.0, -36.0), 12) {
    t.touch_at(1, sx, sy + d.1, t.time())
    t.frame()
  }
  t.touch_at(2, sx, sy - 36.0, t.time())
  let at = Map::from_array(["个人", "星火工作室"].map(fn(o) { (o, rr_mid(t, o).1) }))
  let mut most = 0.0
  for i in 0..<40 {
    if i == 4 {
      for h in held {
        h(ok)
      }
      held.clear()
    }
    let dt = rr_frame(t)
    for o in ["个人", "星火工作室"] {
      let y = rr_mid(t, o).1
      most = dmax(most, rr_step((y - at.get(o).unwrap()).abs(), dt))
      at[o] = y
    }
  }
  t.run_for(@ui.move_most_ms)
  most
}

///|
test "the order kept comes back a few frames after the key is let go: nothing jumps as it comes; not kept, each glides back" {
  let calls : Array[Made] = []
  let held : Array[(Bool) -> Unit] = []
  let t = rr_held_tester(calls, held)
  let (top, foot) = (rr_mid(t, "星火工作室").1, rr_mid(t, "个人").1)
  let most = rr_up_and_answer(t, held, true)
  assert_true(most <= rr_step_most, msg="a key stepped \{most} as the order came back")
  assert_eq((rr_mid(t, "个人").1, rr_mid(t, "星火工作室").1), (top, foot), msg="moved")
  // and back down, refused: back where they were, gliding
  let calls : Array[Made] = []
  let held : Array[(Bool) -> Unit] = []
  let t = rr_held_tester(calls, held)
  let most = rr_up_and_answer(t, held, false)
  assert_true(most <= rr_step_most, msg="a key stepped \{most} as the refusal came")
  assert_eq((rr_mid(t, "个人").1, rr_mid(t, "星火工作室").1), (foot, top), msg="back")
}

///|
test "a short window (1280x420): a workspace dragged past the foot of its list is held at the edge of what shows of it, never cut nor faded, the list scrolled on under it; let go, the last slot" {
  let calls : Array[Made] = []
  let t = rr_tester(calls, 1280.0, 420.0, 0, false)
  let (sx, sy) = rr_mid(t, "星火工作室")
  let foot_before = rr_mid(t, "个人").1
  t.move_to(sx, sy)
  t.frame()
  t.touch_at(0, sx, sy, t.time())
  t.frame()
  let mut cuts = ""
  let mut under = 0
  let mut faded = 1.0
  let held_at = fn(d : (Double, Double)) {
    t.touch_at(1, sx + d.0, sy + d.1, t.time())
    t.frame() |> ignore
    cuts = cuts + rr_cut(t, "星火工作室")
    faded = dmin(faded, rr_shown(t, "星火工作室"))
    if !rr_drawn_over(t, "星火工作室", "个人") {
      under = under + 1
    }
  }
  for d in rr_line((0.0, 0.0), (0.0, 120.0), 20) {
    held_at(d)
  }
  // (held past the foot a third of a second, at whatever rate: the list scrolled on meanwhile)
  let t1 = t.time()
  while t.time() - t1 < 333.0 {
    held_at((0.0, 120.0))
  }
  for d in rr_line((0.0, 120.0), (40.0, 100.0), 6) {
    held_at(d)
  }
  assert_eq(under, 0, msg="drawn under 个人 where it overlapped it")
  assert_eq(cuts, "", msg="cut while held past the foot: \{cuts}")
  assert_true(rr_mid(t, "个人").1 < foot_before, msg="the list scrolled on under it")
  assert_true(faded > 0.999, msg="faded out toward the edge while held there: \{faded} of it shows")
  t.touch_at(2, sx + 40.0, sy + 100.0, t.time())
  t.each_frame(Some(fn() { cuts = cuts + rr_cut(t, "星火工作室") }))
  t.run_shown(500.0)
  t.each_frame(None)
  assert_eq(cuts, "", msg="cut as it was let go")
  t.run_for(@ui.move_most_ms)
  assert_true(rr_mid(t, "星火工作室").1 > rr_mid(t, "个人").1, msg="the last slot")
  assert_true(rr_ws_order(calls) is Some(_))
}

///|
/// The workspaces' order of the rail in view, as the frame has it now.
fn rr_ws_ids(src : Source) -> Array[String] {
  @signals.untracked(fn() { @sfbase.workspace_in_view(src).1.map(fn(w) { w.id }) })
}

///|
test "the workspaces' order changed by anything but a drop (another device's order, a workspace hidden on this one): each drawn in its slot in it" {
  new_run()
  let base = fixture("home")
  let t = @ui.Tester::new(fn(c) { view(c, base) }, tree=app_tree(base), w=1280.0, h=800.0)
  t.host_says_finger(Some(false))
  t.run_for(@ui.move_most_ms)
  let (top, foot) = (rr_mid(t, "星火工作室").1, rr_mid(t, "个人").1)
  // another device's order
  let rev = rr_ws_ids(base).rev()
  (base.call)("prefs.set", { "workspaceOrder": Json::array(rev.map(fn(w) { Json::string(w) })) }, fn(_) {  })
  t.run_for(@ui.move_most_ms * 2.0)
  assert_eq(rr_ws_ids(base), rev, msg="the order changed")
  assert_eq((rr_mid(t, "个人").1, rr_mid(t, "星火工作室").1), (top, foot), msg="drawn in the new order")
  // 星火工作室 hidden on this device, 个人 in view
  let (x, y) = rr_mid(t, "个人")
  t.move_to(x, y)
  t.frame()
  t.touch_at(0, x, y, t.time())
  t.frame()
  t.touch_at(2, x, y, t.time())
  t.run_for(@ui.move_most_ms * 2.0)
  (base.call)("prefs.set", { "workspaceOrder": Json::array([]) }, fn(_) {  })
  t.run_for(@ui.move_most_ms * 2.0)
  assert_eq((rr_mid(t, "星火工作室").1, rr_mid(t, "个人").1), (top, foot), msg="back in the first order")
  (base.call)("prefs.set", { "hiddenWorkspaces": { "ws1": true } }, fn(_) {  })
  t.run_for(@ui.move_most_ms * 2.0)
  assert_eq(rr_ws_ids(base), ["ws2"], msg="hidden")
  // (the list stands on the rail's foot: 个人 stays in the last slot, the ＋ coming down a slot to it)
  let plus = rr_mid(t, @sf.t("web-main.rail.addWorkspace")).1
  assert_eq((plus, rr_mid(t, "个人").1), (top, foot), msg="个人 drawn in its slot, a slot under the ＋")
}

///|
test "the places' order changed by anything but a drop (a place taken out, another order kept): each drawn in its slot in it" {
  let calls : Array[Made] = []
  let srcs : Array[Source] = []
  let t = wide_tester(calls, before=fn(s) { srcs.push(s) })
  t.host_says_finger(Some(false))
  t.run_for(@ui.move_most_ms)
  let src = srcs[0]
  let names = ["待处理", "对话", "文件", "远程", "Station：Station", "Profile", "连接", "用量"]
  let at = names.map(fn(n) { rr_mid(t, n).1 })
  // 文件 taken out: those after it a slot up
  (src.call)("prefs.set", { "rails": { "ws1": ["attention", "chats", "remote", "stations", "profiles", "connects", "usage"] } }, fn(_) {  })
  t.run_for(@ui.move_most_ms * 2.0)
  assert_true(t.query(Button, label="文件") is None, msg="taken out")
  for i, n in names {
    if i > 2 {
      assert_eq(rr_mid(t, n).1, at[i - 1], msg="\{n} a slot up")
    } else if i < 2 {
      assert_eq(rr_mid(t, n).1, at[i], msg="\{n} where it was")
    }
  }
  // 对话 put first
  (src.call)("prefs.set", { "rails": { "ws1": ["chats", "attention", "remote", "stations", "profiles", "connects", "usage"] } }, fn(_) {  })
  t.run_for(@ui.move_most_ms * 2.0)
  assert_eq((rr_mid(t, "对话").1, rr_mid(t, "待处理").1, rr_mid(t, "远程").1), (at[0], at[1], at[2]), msg="in the new order")
  // none kept (the whole field let go): the rail every workspace starts with
  (src.call)("prefs.set", { "rails": Json::null() }, fn(_) {  })
  t.run_for(@ui.move_most_ms * 2.0)
  assert_eq(names.map(fn(n) { rr_mid(t, n).1 }), at, msg="back as it starts")
}

///|
test "a workspace taken again before its order came back: still where the hand has it as the order comes" {
  let calls : Array[Made] = []
  let held : Array[(Bool) -> Unit] = []
  let t = rr_held_tester(calls, held)
  let (sx, sy) = rr_mid(t, "个人")
  t.move_to(sx, sy)
  t.frame()
  t.touch_at(0, sx, sy, t.time())
  t.frame()
  for d in rr_line((0.0, 0.0), (0.0, -36.0), 12) {
    t.touch_at(1, sx, sy + d.1, t.time())
    t.frame()
  }
  t.touch_at(2, sx, sy - 36.0, t.time())
  t.run_for(@ui.move_most_ms)
  assert_eq(held.length(), 1, msg="its order not answered yet")
  // taken again, moved, and the order comes
  let (gx, gy) = rr_mid(t, "个人")
  t.move_to(gx, gy)
  t.frame()
  t.touch_at(0, gx, gy, t.time())
  t.frame()
  for d in [3.0, 6.0, 10.0] {
    t.touch_at(1, gx, gy + d, t.time())
    t.frame()
  }
  let offs = [rr_mid(t, "个人").1 - (gy + 10.0)]
  for h in held {
    h(true)
  }
  held.clear()
  t.frame()
  offs.push(rr_mid(t, "个人").1 - (gy + 10.0))
  for d in [14.0, 20.0, 26.0, 30.0] {
    t.touch_at(1, gx, gy + d, t.time())
    t.frame()
    offs.push(rr_mid(t, "个人").1 - (gy + d))
  }
  assert_true(offs.iter().all(fn(o) { o.abs() < 0.01 }), msg="off the hand: \{Repr(offs)}")
  t.touch_at(2, gx, gy + 30.0, t.time())
  for h in held {
    h(true)
  }
  held.clear()
  t.run_for(@ui.move_most_ms * 2.0)
  assert_true(rr_mid(t, "个人").1 > rr_mid(t, "星火工作室").1, msg="back in the last slot")
}

///|
test "a workspace held by the mouse as another device's order comes: still where the hand has it" {
  let calls : Array[Made] = []
  let srcs : Array[Source] = []
  let t = wide_tester(calls, before=fn(s) { srcs.push(s) })
  t.host_says_finger(Some(false))
  t.run_for(@ui.move_most_ms)
  let src = srcs[0]
  let (sx, sy) = rr_mid(t, "个人")
  t.move_to(sx, sy)
  t.frame()
  t.touch_at(0, sx, sy, t.time())
  t.frame()
  for d in [-3.0, -6.0, -10.0] {
    t.touch_at(1, sx, sy + d, t.time())
    t.frame()
  }
  let offs = [rr_mid(t, "个人").1 - (sy - 10.0)]
  let ids = rr_ws_ids(src)
  (src.call)("prefs.set", { "workspaceOrder": Json::array(ids.rev().map(fn(w) { Json::string(w) })) }, fn(_) {  })
  t.frame()
  offs.push(rr_mid(t, "个人").1 - (sy - 10.0))
  for d in [-12.0, -20.0, -30.0] {
    t.touch_at(1, sx, sy + d, t.time())
    t.frame()
    offs.push(rr_mid(t, "个人").1 - (sy + d))
  }
  assert_true(offs.iter().all(fn(o) { o.abs() < 0.01 }), msg="off the hand: \{Repr(offs)}")
  t.touch_at(2, sx, sy - 30.0, t.time())
  t.run_for(@ui.move_most_ms * 2.0)
}

///|
test "a workspace a finger lifts by a long press (an iPad): let go still, the rail's menu; the touch called off, set down, nothing asked" {
  let calls : Array[Made] = []
  let t = rr_tester(calls, 1024.0, 768.0, 1, true)
  let (x, y) = rr_mid(t, "个人")
  let picked = app.picked.get()
  t.touch_at(0, x, y, t.time())
  t.run_for(@ui.long_press_ms + 1.0)
  assert_true(@sfdesk.rail_lifted.get() != "", msg="lifted by the hold")
  t.touch_at(2, x, y, t.time())
  t.run_for(@ui.move_most_ms)
  assert_true(@sfdesk.wide.rail_menu.get() is Some(_), msg="its menu once let go")
  assert_true(app.picked.get() == picked, msg="not pressed")
  @sfdesk.wide.rail_menu.set(None)
  t.run_for(@ui.move_most_ms)
  t.touch_at(0, x, y, t.time())
  t.run_for(@ui.long_press_ms + 1.0)
  assert_true(@sfdesk.rail_lifted.get() != "", msg="lifted by the hold again")
  t.touch_at(3, x, y, t.time())
  t.run_for(@ui.move_most_ms)
  assert_eq(@sfdesk.rail_lifted.get(), "", msg="set down")
  assert_true(@sfdesk.wide.rail_menu.get() is None, msg="a touch called off asked for the rail's menu")
  assert_true(app.picked.get() == picked, msg="not pressed")
  assert_true(rr_ws_order(calls) is None, msg="nothing moved")
}

///|
test "a place held as another workspace comes into view: set down, nothing kept in either workspace's rail" {
  let calls : Array[Made] = []
  let srcs : Array[Source] = []
  let t = wide_tester(calls, before=fn(s) { srcs.push(s) })
  t.host_says_finger(Some(false))
  @sfdesk.wide.editing.set(true)
  t.run_for(@ui.move_most_ms)
  let (sx, sy) = rr_mid(t, "远程")
  t.move_to(sx, sy)
  t.frame()
  t.touch_at(0, sx, sy, t.time())
  t.frame()
  for d in rr_line((0.0, 0.0), (0.0, 31.0), 8) {
    t.touch_at(1, sx, sy + d.1, t.time())
    t.frame()
  }
  assert_eq(@sfdesk.rail_lifted.get(), "remote", msg="held")
  @sfbase.switch_workspace_to(srcs[0], "ws2")
  t.run_for(@sfbase.switch_wait_ms + @ui.move_most_ms)
  assert_eq(@sfdesk.rail_lifted.get(), "", msg="set down as the rail became another's")
  t.touch_at(2, sx, sy + 31.0, t.time())
  t.run_for(@ui.move_most_ms)
  assert_eq(named(calls, "prefs.set").filter(fn(c) { field(Some(c.params), "rails") is Some(_) }).length(), 0, msg="no rail kept")
  @sfdesk.wide.editing.set(false)
}

///|
test "a workspace let go quickly past where it last moved: the slot where the hand let go, from where it was drawn" {
  let calls : Array[Made] = []
  let t = rr_tester(calls, 1280.0, 800.0, 0, false)
  let (top, foot) = (rr_mid(t, "星火工作室").1, rr_mid(t, "个人").1)
  let (sx, sy) = rr_mid(t, "个人")
  t.move_to(sx, sy)
  t.frame()
  t.touch_at(0, sx, sy, t.time())
  t.frame()
  t.touch_at(1, sx, sy - 6.0, t.time())
  t.frame()
  let drawn = rr_mid(t, "个人").1
  t.touch_at(2, sx, top, t.time())
  let dt = rr_frame(t)
  let step = rr_step((rr_mid(t, "个人").1 - drawn).abs(), dt)
  assert_true(step <= rr_step_most, msg="glides from where it was drawn: stepped \{step}")
  t.run_for(@ui.move_most_ms)
  assert_eq(rr_ws_order(calls), Some(["ws2", "ws1"]), msg="kept in the slot let go at")
  assert_eq((rr_mid(t, "个人").1, rr_mid(t, "星火工作室").1), (top, foot), msg="drawn there")
}

///|
test "a place held as one above it is taken out: still under the hand; at rest, one taken out and another put first in the same change: each in its slot at once" {
  let calls : Array[Made] = []
  let srcs : Array[Source] = []
  let t = wide_tester(calls, before=fn(s) { srcs.push(s) })
  t.host_says_finger(Some(false))
  @sfdesk.wide.editing.set(true)
  t.run_for(@ui.move_most_ms)
  let src = srcs[0]
  let (sx, sy) = rr_mid(t, "远程")
  t.move_to(sx, sy)
  t.frame()
  t.touch_at(0, sx, sy, t.time())
  t.frame()
  for d in [3.0, 6.0, 10.0] {
    t.touch_at(1, sx, sy + d, t.time())
    t.frame()
  }
  // 文件, above it, taken out while it is held
  (src.call)("prefs.set", { "rails": { "ws1": ["attention", "chats", "remote", "stations", "profiles", "connects", "usage"] } }, fn(_) {  })
  let offs = []
  for d in [10.0, 12.0, 16.0] {
    t.touch_at(1, sx, sy + d, t.time())
    t.frame()
    offs.push(rr_mid(t, "远程").1 - (sy + d))
  }
  assert_true(offs.iter().all(fn(o) { o.abs() < 0.01 }), msg="off the hand: \{Repr(offs)}")
  t.touch_at(2, sx, sy + 16.0, t.time())
  t.run_for(@ui.move_most_ms * 2.0)
  // at rest: 远程 put first as 连接 is taken out, in one change: each in its slot at once, with what comes and goes
  // (none gliding apart from the rest of the column)
  let names = ["待处理", "对话", "远程", "Station：Station", "Profile", "用量"]
  (src.call)("prefs.set", { "rails": { "ws1": ["remote", "attention", "chats", "stations", "profiles", "usage"] } }, fn(_) {  })
  t.frame()
  let first = names.map(fn(n) { rr_mid(t, n).1 })
  t.run_for(@ui.move_most_ms * 2.0)
  assert_eq(first, names.map(fn(n) { rr_mid(t, n).1 }), msg="in its slot at once")
  assert_eq(rr_mid(t, "远程").1, rr_mid(t, "待处理").1 - @sfdesk.rail_pitch, msg="first")
  @sfdesk.wide.editing.set(false)
}

///|
test "a short window (1280x420): a place held still past the foot as the list scrolls on under it: those it passes make way all the same" {
  let calls : Array[Made] = []
  let t = rr_tester(calls, 1280.0, 420.0, 0, false)
  @sfdesk.wide.editing.set(true)
  t.run_for(@ui.move_most_ms)
  let names = ["待处理", "对话", "文件", "远程", "Station：Station", "Profile", "连接", "用量"]
  let (sx, sy) = rr_mid(t, "文件")
  t.move_to(sx, sy)
  t.frame()
  t.touch_at(0, sx, sy, t.time())
  t.frame()
  let foot = 420.0 - 30.0
  for d in rr_line((0.0, 0.0), (0.0, foot - sy), 12) {
    t.touch_at(1, sx, sy + d.1, t.time())
    t.frame()
  }
  // held there, not moved: the list goes on by itself
  t.run_for(rr_held_still_ms)
  let held = rr_mid(t, "文件").1
  let near = names.filter(fn(n) { n != "文件" && (rr_mid(t, n).1 - held).abs() < @sfdesk.rail_pitch * 0.5 })
  assert_eq(near, [], msg="a place left under the held one as the list scrolled on")
  t.touch_at(2, sx, foot, t.time())
  t.run_for(@ui.move_most_ms * 2.0)
  @sfdesk.wide.editing.set(false)
}

///|
test "a workspace a finger lifts by a long press (an iPad), joined by a second finger, then let go still: set down, no menu" {
  let calls : Array[Made] = []
  let t = rr_tester(calls, 1024.0, 768.0, 1, true)
  let (x, y) = rr_mid(t, "个人")
  t.touch_raw(0, 1, x, y, t.time())
  t.run_for(@ui.long_press_ms + 1.0)
  assert_true(@sfdesk.rail_lifted.get() != "", msg="lifted by the hold")
  t.touch_raw(0, 2, 600.0, 400.0, t.time())
  t.frame()
  t.touch_raw(2, 2, 600.0, 400.0, t.time())
  t.frame()
  t.touch_raw(2, 1, x, y, t.time())
  t.run_for(@ui.move_most_ms)
  assert_eq(@sfdesk.rail_lifted.get(), "", msg="set down")
  assert_true(@sfdesk.wide.rail_menu.get() is None, msg="a touch joined by another finger asked for the rail's menu")
  assert_true(rr_ws_order(calls) is None, msg="nothing moved")
}

///|
test "a workspace hidden or shown with none held: each key and the ＋ in its slot at once, none drawn over another" {
  let calls : Array[Made] = []
  let srcs : Array[Source] = []
  let t = wide_tester(calls, before=fn(s) { srcs.push(s) })
  t.host_says_finger(Some(false))
  t.run_for(@ui.move_most_ms)
  let src = srcs[0]
  let plus = @sf.t("web-main.rail.addWorkspace")
  // 个人 in view, so 星火工作室 may be hidden
  let (x, y) = rr_mid(t, "个人")
  t.move_to(x, y)
  t.frame()
  t.touch_at(0, x, y, t.time())
  t.frame()
  t.touch_at(2, x, y, t.time())
  t.run_for(@ui.move_most_ms * 2.0)
  for hidden in [true, false] {
    (src.call)("prefs.set", { "hiddenWorkspaces": { "ws1": if hidden { Json::boolean(true) } else { Json::null() } } }, fn(_) {  })
    t.frame()
    let keys = if hidden { [plus, "个人"] } else { [plus, "星火工作室", "个人"] }
    let first = keys.map(fn(k) { rr_mid(t, k).1 })
    t.run_for(@ui.move_most_ms * 2.0)
    assert_eq(first, keys.map(fn(k) { rr_mid(t, k).1 }), msg="hidden=\{hidden}: in its slot at once")
  }
}

///|
test "a key held as its list has it no more (hidden, taken out): set down, the others each in its slot" {
  let calls : Array[Made] = []
  let srcs : Array[Source] = []
  let t = wide_tester(calls, before=fn(s) { srcs.push(s) })
  t.host_says_finger(Some(false))
  t.run_for(@ui.move_most_ms)
  let src = srcs[0]
  let foot = rr_mid(t, "个人").1
  // 个人 held a slot up, hidden as it is held
  let (sx, sy) = rr_mid(t, "个人")
  t.move_to(sx, sy)
  t.frame()
  t.touch_at(0, sx, sy, t.time())
  t.frame()
  for d in rr_line((0.0, 0.0), (0.0, -30.0), 8) {
    t.touch_at(1, sx, sy + d.1, t.time())
    t.frame()
  }
  (src.call)("prefs.set", { "hiddenWorkspaces": { "ws2": true } }, fn(_) {  })
  t.run_for(@ui.move_most_ms * 2.0)
  assert_eq(@sfdesk.rail_lifted.get(), "", msg="set down")
  assert_eq(rr_mid(t, "星火工作室").1, foot, msg="the one left in its slot, the last")
  t.touch_at(2, sx, sy - 30.0, t.time())
  t.run_for(@ui.move_most_ms)
  assert_true(rr_ws_order(calls) is None, msg="nothing kept")
  // places, the rail being changed: 远程 held two slots down, taken out as it is held
  @sfdesk.wide.editing.set(true)
  t.run_for(@ui.move_most_ms)
  let names = ["待处理", "对话", "文件", "远程", "Station：Station", "Profile", "连接", "用量"]
  let at = names.map(fn(n) { rr_mid(t, n).1 })
  let (px, py) = rr_mid(t, "远程")
  t.move_to(px, py)
  t.frame()
  t.touch_at(0, px, py, t.time())
  t.frame()
  for d in rr_line((0.0, 0.0), (0.0, 50.0), 10) {
    t.touch_at(1, px, py + d.1, t.time())
    t.frame()
  }
  (src.call)("prefs.set", { "rails": { "ws1": ["attention", "chats", "files", "stations", "profiles", "connects", "usage"] } }, fn(_) {  })
  t.run_for(@ui.move_most_ms * 2.0)
  assert_eq(@sfdesk.rail_lifted.get(), "", msg="the place set down")
  let left = names.filter(fn(n) { n != "远程" })
  assert_eq(left.map(fn(n) { rr_mid(t, n).1 }), [at[0], at[1], at[2], at[3], at[4], at[5], at[6]], msg="each in its slot")
  t.touch_at(2, px, py + 50.0, t.time())
  t.run_for(@ui.move_most_ms)
  @sfdesk.wide.editing.set(false)
}

///|
test "the first of three workspaces held as the last is hidden and shown again, in short windows the list fits or no more as it does: under the hand all along; let go, the slot nearest where it is drawn" {
  for h in [500.0, 550.0, 600.0, 800.0] {
    let calls : Array[Made] = []
    let srcs : Array[Source] = []
    // (screen modes hold three workspaces: 星火工作室 (ws1, in view), another 星火工作室 (ws-1), 个人 (ws2))
    let t = wide_tester(calls, mode="screen-live", h~, before=fn(s) { srcs.push(s) })
    t.host_says_finger(Some(false))
    t.run_for(@ui.move_most_ms)
    let src = srcs[0]
    let (sx, sy) = rr_mid(t, "星火工作室")
    let last = rr_mid(t, "个人").1
    let middle = (sy + last) / 2.0
    // held down to just past the middle slot
    let down = middle - sy + 4.0
    t.move_to(sx, sy)
    t.frame()
    t.touch_at(0, sx, sy, t.time())
    t.frame()
    for d in rr_line((0.0, 0.0), (0.0, down), 10) {
      t.touch_at(1, sx, sy + d.1, t.time())
      t.frame()
    }
    assert_eq(@sfdesk.rail_lifted.get(), "ws1", msg="\{h}: lifted")
    let held = rr_mid(t, "星火工作室").1
    let mut most = 0.0
    t.each_frame(Some(fn() { most = dmax(most, (rr_mid(t, "星火工作室").1 - held).abs()) }))
    for hidden in [true, false] {
      (src.call)("prefs.set", { "hiddenWorkspaces": { "ws2": if hidden { Json::boolean(true) } else { Json::null() } } }, fn(_) {  })
      t.run_shown(100.0)
    }
    t.run_shown(@ui.move_most_ms * 2.0)
    t.each_frame(None)
    assert_true(most < 0.5, msg="\{h}: held drawn \{most} off the hand as 个人 was hidden and shown")
    t.touch_at(2, sx, sy + down, t.time())
    t.run_for(@ui.move_most_ms * 2.0)
    assert_eq(rr_ws_order(calls), Some(["ws-1", "ws1", "ws2"]), msg="\{h}: kept in the middle slot")
  }
}

///|
test "a workspace let go, lifted again before its order is kept, then refused: those that made way for it make way still, under the hand" {
  let calls : Array[Made] = []
  let held : Array[(Bool) -> Unit] = []
  let t = rr_held_tester(calls, held)
  let (top, foot) = (rr_mid(t, "星火工作室").1, rr_mid(t, "个人").1)
  let (sx, sy) = rr_mid(t, "个人")
  t.move_to(sx, sy)
  t.frame()
  t.touch_at(0, sx, sy, t.time())
  t.frame()
  for d in rr_line((0.0, 0.0), (0.0, -36.0), 12) {
    t.touch_at(1, sx, sy + d.1, t.time())
    t.frame()
  }
  t.touch_at(2, sx, sy - 36.0, t.time())
  t.run_for(@ui.move_most_ms)
  assert_eq((rr_mid(t, "个人").1, rr_mid(t, "星火工作室").1), (top, foot), msg="glided into the first slot")
  // lifted again where it is drawn, held still past the slop
  t.move_to(sx, top)
  t.frame()
  t.touch_at(0, sx, top, t.time())
  t.frame()
  for d in rr_line((0.0, 0.0), (0.0, 8.0), 4) {
    t.touch_at(1, sx, top + d.1, t.time())
    t.frame()
  }
  let hand = rr_mid(t, "个人").1
  for h in held {
    h(false)
  }
  held.clear()
  let mut most = 0.0
  let mut off = 0.0
  t.each_frame(Some(fn() {
    most = dmax(most, (rr_mid(t, "星火工作室").1 - foot).abs())
    off = dmax(off, (rr_mid(t, "个人").1 - hand).abs())
  }))
  t.run_shown(@ui.move_most_ms * 2.0)
  t.each_frame(None)
  assert_true(off < 0.5, msg="个人 drawn \{off} off the hand")
  assert_true(most < 0.5, msg="星火工作室 moved \{most} out of the slot it made way to, under the held one")
  t.touch_at(2, sx, top + 8.0, t.time())
  t.run_for(@ui.move_most_ms * 2.0)
}
