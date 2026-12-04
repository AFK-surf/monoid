// Live panel header motion (panel_centred_node and panel_node `live`): toggling title, step and says on an already-open
// panel must animate smoothly under both transitions_only=false and transitions_only=true (real app trees), with no
// single-frame height/horizontal snap and no negative-margin reversal on hide.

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
  // Must have intermediate frames (never a single-frame snap)
  assert_true(
    mid_count >= 1,
    msg="\{name}: snapped without intermediate frames (\{first} -> \{last}, max_step=\{max_step})",
  )
  assert_true(
    max_step < total * 0.95,
    msg="\{name}: single-frame jump \{max_step} >= 95% of total \{total} (\{first} -> \{last})",
  )
}

///|
test "panel_centred_node live header: smooth height and step-x motion across transitions_only false and true" {
  let step_ms = @ui.move_most_ms / 24.0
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
    // 1. untitled -> titled: height grows smoothly (+22pt)
    title.set("任务")
    let s1 = sample_live_frames(t, dialog_h)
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
