///|
/// How many times a glyph of `g` as nodes (station_glyph_node) works out what it draws over `ms` after a breath
/// (its ink asked again: its shapes made anew), its frames drawn the while.
fn glyph_builds(g : GlyphCounts, ms : Double) -> Int {
  let builds = Ref(0)
  let t = @ui.Tester::new(fn(_c) {  })
  @ui.set_view_app(fn(root) {
    station_glyph_node(root, fn() { g }, 28.0, fn() {
      builds.val = builds.val + 1
      0x24272BFFL
    }, fn() { 0xDC5929FFL })
    |> ignore
  })
  t.draw()
  // (a breath: each step's frame, of the look alone, drawn as the frame built whole draws it)
  t.run_for(glyph_breath_period)
  t.check_looks(false)
  let was = builds.val
  t.run_for(ms)
  builds.val - was
}

///|
test "a station's link on its way: its arc breathes as a look by the clock, its shapes made no more than a glyph standing still's" {
  let breathing : GlyphCounts = { online: 1, dim: 1, failing: 0, working: 0, asleep: false, connecting: 1 }
  let still : GlyphCounts = { online: 1, dim: 1, failing: 0, working: 0, asleep: false, connecting: 0 }
  // (a breath and a half: every step of it on the resident clock drawn)
  assert_eq(glyph_builds(breathing, glyph_breath_period * 1.5), glyph_builds(still, glyph_breath_period * 1.5))
}

///|
test "station_glyph_node sleeps through its static 2.29 s open-eye phase and still blinks on the exact steps" {
  let working : GlyphCounts = { online: 1, dim: 0, failing: 0, working: 1, asleep: false, connecting: 0 }
  let t = @ui.Tester::new(fn(_c) {  }, w=80.0, h=80.0, platform=0)
  @ui.set_view_app(fn(root) {
    station_glyph_node(root, fn() { working }, 28.0, fn() { 0x24272BFFL }, fn() { 0xDC5929FFL }) |> ignore
  })
  t.draw()
  let tree = @ui.view_tree().unwrap()
  assert_true(tree.resident_read())
  // Tester starts at t=1000 ms; eyes stay static (1.0) until 2288 ms, so resident_next sleeps directly to 2300 ms.
  assert_eq(tree.resident_next(), 2300.0)
  let woken : Array[Double] = []
  let limit = t.time() + glyph_blink_period
  while true {
    let next = t.wanted_after()
    if next == @double.infinity || next <= t.time() || next > limit {
      break
    }
    t.frame_at(next)
    woken.push(next)
  }
  // Only the 3 blink steps (2300, 2400, 2500) + reopen at 2600 instead of 26 frames at 10 Hz.
  assert_eq(woken, [2300.0, 2400.0, 2500.0, 2600.0], msg="unexpected blink wake timestamps: \{Repr(woken)}")
  // After reopening at 2600 ms, sleeps again until 4900 ms.
  assert_eq(tree.resident_next(), 4900.0)
}

///|
test "station_glyph_node keeps 10 Hz resident wakes when a breathing connecting arc is also active" {
  let both : GlyphCounts = { online: 1, dim: 1, failing: 0, working: 1, asleep: false, connecting: 1 }
  let t = @ui.Tester::new(fn(_c) {  }, w=80.0, h=80.0, platform=0)
  @ui.set_view_app(fn(root) {
    station_glyph_node(root, fn() { both }, 28.0, fn() { 0x24272BFFL }, fn() { 0xDC5929FFL }) |> ignore
  })
  t.draw()
  let tree = @ui.view_tree().unwrap()
  assert_true(tree.resident_read())
  assert_eq(tree.resident_next(), (t.time() / @view.resident_step_ms).floor() * @view.resident_step_ms + @view.resident_step_ms)
}
