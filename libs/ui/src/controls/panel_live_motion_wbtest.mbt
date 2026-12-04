// Live panel header motion (panel_centred_node and panel_node `live`): toggling title, step and says on an already-open
// panel must animate smoothly under both transitions_only=false and transitions_only=true (real app trees), with no
// single-frame height/horizontal snap, no negative-margin reversal on hide, no close-button clipping during untitled <->
// titled, and exact 428pt title wrapping width parity with non-live dialogs.

///|
fn panel_live_motion_tester(
  w : Double,
  h : Double,
  transitions_only : Bool,
  open : (Anchor) -> Unit,
) -> @ui.Tester {
  presenters_reset()
  let t = @ui.Tester::new(
    fn(c) { c.with_theme(ui_theme(), fn() { @ui.old_views_here(c) }) },
    tree=fn(root) {
      if transitions_only {
        root.transitions_only() |> ignore
      }
      presented_tree(presenting_view(open))(root)
    },
    w~,
    h~,
    platform=0,
  )
  t.check_looks(false)
  t.draw()
  t
}

///|
fn sample_live_frames(t : @ui.Tester, f : () -> Double) -> Array[Double] {
  let step_ms = @ui.move_most_ms / 24.0
  let out : Array[Double] = []
  out.push(f())
  for _ in 0..<24 {
    t.run_for(step_ms)
    out.push(f())
  }
  t.run_for(@ui.move_most_ms)
  out.push(f())
  out
}

///|
fn assert_smooth_monotonic(
  samples : Array[Double],
  name : String,
) -> Unit raise {
  let first = samples[0]
  let last = samples[samples.length() - 1]
  let total = (last - first).abs()
  assert_true(total > 5.0, msg="\{name}: expected measurable delta, got \{first} -> \{last}")
  let mut mid_count = 0
  let mut max_step = 0.0
  let dir = if last > first { 1.0 } else { -1.0 }
  for i in 1..<samples.length() {
    let prev = samples[i - 1]
    let cur = samples[i]
    let d = cur - prev
    // No reversal against travel direction (catches negative-margin unmount snap / overshoot)
    assert_true(
      d * dir >= -0.75,
      msg="\{name}: reversed at step \{i}: \{prev} -> \{cur} (first=\{first}, last=\{last})",
    )
    if d.abs() > max_step {
      max_step = d.abs()
    }
    let lo = if first < last { first } else { last }
    let hi = if first < last { last } else { first }
    if cur > lo + 1.0 && cur < hi - 1.0 {
      mid_count = mid_count + 1
    }
  }
  // Must have intermediate frames and never snap in a single frame.
  // At 7fps a single frame spans ~143ms (~65-80% of a ~200ms move); at >=24fps max_step stays well under 55%.
  assert_true(
    mid_count >= 1,
    msg="\{name}: snapped without intermediate frames (\{first} -> \{last}, max_step=\{max_step})",
  )
  let cap = if mid_count >= 3 { total * 0.55 } else { total * 0.90 }
  assert_true(
    max_step < cap,
    msg="\{name}: single-frame jump \{max_step} >= cap \{cap} of total \{total} (\{first} -> \{last}, mids=\{mid_count})",
  )
}

///|
test "panel_centred_node live header: smooth height, step-x glide, unclipped close key, and 428pt title wrapping parity" {
  let step_ms = @ui.move_most_ms / 24.0
  let close_lbl = t("common.close")
  for transitions_only in [false, true] {
    let title = @signals.signal("")
    let step = @signals.signal("")
    let says = @signals.signal("")
    let t = panel_live_motion_tester(1280.0, 800.0, transitions_only, fn(_) {
      panel_nodes(
        "",
        fn(v, _) {
          words_node(v, fn() { "面板里的话" }, fn() { paragraph }) |> ignore
        },
        from=Unanchored,
        live=fn() { (title.get(), step.get(), says.get()) },
      )
    })
    t.tap_text("打开")
    t.run_for(@ui.move_most_ms)
    let dialog_h = fn() {
      match t.query(Dialog) {
        Some(d) => d.rect.3
        None => 0.0
      }
    }
    let step_x = fn() {
      let xs = t.words().filter(fn(w) { w.0 == "第 1 步" }).map(fn(w) { w.1 })
      if xs.length() > 0 { xs[0] } else { 0.0 }
    }
    // 1. untitled -> titled: height grows smoothly (+22pt) AND close key stays full 36x36 unclipped on every frame
    title.set("任务")
    let s1 : Array[Double] = []
    s1.push(dialog_h())
    for _ in 0..<24 {
      t.run_for(step_ms)
      s1.push(dialog_h())
      let d = t.get(Dialog).rect
      let closes = t.all(Button, label=close_lbl)
      assert_eq(closes.length(), 1)
      let c = closes[0].rect
      let want_x = d.0 + d.2 - @ui.capsule_in(dialog_r, dialog_corner_key_side) - dialog_corner_key_side
      let want_y = d.1 + @ui.capsule_in(dialog_r, dialog_corner_key_side)
      assert_true(
        (c.0 - want_x).abs() < 0.5 && (c.1 - want_y).abs() < 0.5 && (c.2 - dialog_corner_key_side).abs() < 0.5 && (c.3 - dialog_corner_key_side).abs() < 0.5,
        msg="close key shifted/clipped during untitled->titled (to=\{transitions_only}): got (\{c.0}, \{c.1}, \{c.2}, \{c.3}), want (\{want_x}, \{want_y}, 36, 36)",
      )
      // Verify every drawn instance inside the 36x36 close key is unclipped (drawn_cut uses (x0, y0, x1, y1))
      let mut saw_drawn = false
      for dc in t.drawn_cut() {
        let (_, ix, iy, iw, ih, cut) = dc
        if ix >= want_x - 1.0 && iy >= want_y - 1.0 && ix + iw <= want_x + dialog_corner_key_side + 1.0 && iy + ih <= want_y + dialog_corner_key_side + 1.0 && iw > 4.0 && ih > 4.0 {
          saw_drawn = true
          let (_, cy0, _, cy1) = cut
          let vis_top = if cy0 > iy { cy0 } else { iy }
          let vis_bot = if cy1 < iy + ih { cy1 } else { iy + ih }
          let frac = (vis_bot - vis_top) / ih
          assert_true(
            frac >= 0.99,
            msg="close key drawn instance clipped during untitled->titled (to=\{transitions_only}): inst y=\{iy}..\{iy + ih}, cut y=\{cy0}..\{cy1}, visible=\{frac}",
          )
        }
      }
      assert_true(saw_drawn, msg="expected drawn close key instance during untitled->titled (to=\{transitions_only})")
    }
    t.run_for(@ui.move_most_ms)
    s1.push(dialog_h())
    assert_smooth_monotonic(s1, "centred show title (to=\{transitions_only})")
    // 2. add step + says: height grows smoothly (+26pt)
    step.set("第 1 步")
    says.set("说的话")
    let s2 = sample_live_frames(t, dialog_h)
    assert_smooth_monotonic(s2, "centred show says (to=\{transitions_only})")
    // 3. drop title + says while keeping step: height shrinks smoothly (-26pt) AND step x glides smoothly (-34pt)
    title.set("")
    says.set("")
    let h3 : Array[Double] = []
    let x3 : Array[Double] = []
    h3.push(dialog_h())
    x3.push(step_x())
    for _ in 0..<24 {
      t.run_for(step_ms)
      h3.push(dialog_h())
      x3.push(step_x())
    }
    t.run_for(@ui.move_most_ms)
    h3.push(dialog_h())
    x3.push(step_x())
    assert_smooth_monotonic(h3, "centred hide says (to=\{transitions_only})")
    assert_smooth_monotonic(x3, "centred step x glide (to=\{transitions_only})")
    // 4. step -> says alone -> empty: final hide shrinks smoothly (-26pt)
    step.set("")
    says.set("说的话")
    t.run_for(@ui.move_most_ms)
    says.set("")
    let s4 = sample_live_frames(t, dialog_h)
    assert_smooth_monotonic(s4, "centred hide says-only (to=\{transitions_only})")
  }
  // 5. Static 428pt title wrapping width parity: 25-char CJK title must fit on 1 line identically in live vs non-live
  let long_title = "一二三四五六七八九十一二三四五六七八九十一二三四五"
  let measure = fn(is_live : Bool) -> (Double, Double, Double) {
    let t = panel_live_motion_tester(1280.0, 800.0, true, fn(_) {
      if is_live {
        panel_nodes(
          "",
          fn(v, _) { words_node(v, fn() { "面板里的话" }, fn() { paragraph }) |> ignore },
          from=Unanchored,
          live=fn() { (long_title, "", "") },
        )
      } else {
        panel_nodes(
          long_title,
          fn(v, _) { words_node(v, fn() { "面板里的话" }, fn() { paragraph }) |> ignore },
          from=Unanchored,
        )
      }
    })
    t.tap_text("打开")
    t.run_for(@ui.move_most_ms)
    let dh = t.get(Dialog).rect.3
    let tw = t.words().filter(fn(w) { w.0 == long_title })
    let (ww, wh) = if tw.length() > 0 { (tw[0].3, tw[0].4) } else { (0.0, 0.0) }
    (dh, ww, wh)
  }
  let static_m = measure(false)
  let live_m = measure(true)
  assert_true(
    (static_m.0 - live_m.0).abs() < 0.5 && (static_m.1 - live_m.1).abs() < 0.5 && (static_m.2 - live_m.2).abs() < 0.5,
    msg="25-char live vs non-live title wrap parity mismatch: static=(\{static_m.0},\{static_m.1},\{static_m.2}), live=(\{live_m.0},\{live_m.1},\{live_m.2})",
  )
}

///|
test "panel_node beside live header: smooth monotonic height in tall and scrolled short windows across transitions_only false and true" {
  for transitions_only in [false, true] {
    for win_h in [800.0, 400.0] {
      let title = @signals.signal("")
      let t = panel_live_motion_tester(1280.0, win_h, transitions_only, fn(_) {
        panel_nodes(
          "",
          fn(v, _) {
            for i in 0..<12 {
              words_node(v, fn() { "第 \{i} 行" }, fn() { paragraph }) |> ignore
            }
          },
          from=At(600.0, 100.0, 0.0, 0.0),
          live=fn() { (title.get(), "", "") },
        )
      })
      t.tap_text("打开")
      t.run_for(@ui.move_most_ms)
      let dialog_h = fn() {
        match t.query(Dialog) {
          Some(d) => d.rect.3
          None => 0.0
        }
      }
      // Show title
      title.set("任务")
      let s_show = sample_live_frames(t, dialog_h)
      assert_smooth_monotonic(s_show, "beside show (h=\{win_h}, to=\{transitions_only})")
      // Hide title: must be strictly monotonic (no +6pt negative-margin unmount snap)
      title.set("")
      let s_hide = sample_live_frames(t, dialog_h)
      assert_smooth_monotonic(s_hide, "beside hide (h=\{win_h}, to=\{transitions_only})")
    }
  }
}
