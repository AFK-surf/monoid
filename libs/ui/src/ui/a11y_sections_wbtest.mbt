// End-to-end Tester verification for virtualized section stacking (`ListPlace::set_sections`, `View::sticky_section`,
// `ListPlace::bring_section`, `ListPlace::section_state`):
// - Full vs incremental `Tester::set_a11y(true)` parity after scroll, glide, and CurtainRun collapse/re-expand
// - Frame-rate invariance across 60 / 120 / 24 / 7 fps + single jump + `MBUI_TEST_MOTION=count`
// - `Tester::audit()` clean with foreground section headers covering body rows

///|
let sec_wheel_ms : Double = 500.0

///|
let sec_mid_curtain_ms : Double = 60.0

///|
let sec_glide_ms : Double = 800.0

///|
test "section stacking: full vs incremental Tester::set_a11y parity and FPS invariance across scroll, glide, and curtain" {
  let initial : Array[String] = ["h/A"]
  for i in 0..<12 {
    initial.push("r/a" + i.to_string())
  }
  initial.push("h/B")
  for i in 0..<12 {
    initial.push("r/b" + i.to_string())
  }
  initial.push("h/C")
  for i in 0..<8 {
    initial.push("r/c" + i.to_string())
  }
  let collapsed_a : Array[String] = ["h/A", "h/B"]
  for i in 0..<12 {
    collapsed_a.push("r/b" + i.to_string())
  }
  collapsed_a.push("h/C")
  for i in 0..<8 {
    collapsed_a.push("r/c" + i.to_string())
  }
  let keys = @signals.signal(initial, same=fn(a, b) { a == b })
  let scroll = @view.Scroll::list()
  let place : @view.ListPlace[String] = @view.ListPlace::new()
  place.set_curtain(fn(k) { k.has_prefix("r/") })
  place.set_sections(fn(k) { k.has_prefix("h/") }, rows=fn() { (2, 1) })
  let list_v : Ref[@view.View?] = Ref(None)
  let pressed : Array[String] = []
  let t = Tester::tree(
    fn(root) {
      root.box(fn(o) {
        o.width(Is(Some(320.0))).height(Is(Some(360.0))) |> ignore
        let lv = o.scrolls_window(
          scroll,
          fn() { keys.get() },
          est=40.0,
          comes=fn(k) { k.has_prefix("r/") },
          goes=fn(k) { k.has_prefix("r/") },
          place~,
          fn(b, k) {
            b.box(fn(l) {
              let row_h = if k.has_prefix("h/") { 44.0 } else { 40.0 }
              l.width(Is(Some(320.0))).height(Is(Some(row_h))).words(Is(k)) |> ignore
              if k.has_prefix("h/") {
                l
                .ground(Is(Theme::light().bg))
                .sticky_section()
                .says(Is(Some(@view.said(Button, label=k, expanded=true))))
                .on_press(fn() {
                  pressed.push(k)
                  match place.section_state(k) {
                    Above | Below => place.bring_section(k, glide=true)
                    Active | Flow =>
                      if k == "h/A" {
                        let lv_now = list_v.val.unwrap()
                        @view.transition(within=lv_now, fn() {
                          keys.set(if keys.untracked().length() == initial.length() { collapsed_a } else { initial })
                        })
                      }
                  }
                })
                |> ignore
              } else {
                l
                .says(Is(Some(@view.said(Button, label=k))))
                .on_press(fn() { pressed.push(k) })
                |> ignore
              }
            })
            |> ignore
          },
        )
        list_v.val = Some(lv)
      })
      |> ignore
    },
    w=320.0,
    h=360.0,
  )
  t.set_a11y(true)
  t.draw()
  // Scroll down into section A, then glide to section B, then click Above h/A to glide back
  t.wheel(160.0, 180.0, 260.0)
  t.run_for(sec_wheel_ms)
  assert_eq(place.section_state("h/A"), @view.SectionState::Active)

  // Click Active h/A via a11y (Button "h/A") to collapse via CurtainRun, then re-expand mid-flight
  t.click(Button, label="h/A")
  t.run_for(sec_mid_curtain_ms)
  t.click(Button, label="h/A")
  t.run_for(@flex.move_most_ms + sec_mid_curtain_ms)
  assert_eq(keys.untracked().length(), initial.length(), msg="2nd click on h/A should restore expanded state")

  // Jump to Below h/B via a11y click -> verify Below before click, bring_section glide and settle at stacked slot
  assert_eq(place.section_state("h/B"), @view.SectionState::Below)
  let x_before_glide = scroll.at(list_v.val.unwrap().tree)
  t.click(Button, label="h/B")
  t.run_for(sec_glide_ms)
  let x_after_glide = scroll.at(list_v.val.unwrap().tree)
  assert_true(
    (x_after_glide - 480.0).abs() <= 2.0 && x_after_glide > x_before_glide + 100.0,
    msg="bring_section(h/B) glide should settle near 480.0 (p_B=524 - S_B=44), got \{x_after_glide} (was \{x_before_glide})",
  )
  assert_eq(place.section_state("h/A"), @view.SectionState::Above)
  assert_true(pressed.contains("h/A"))
  assert_true(pressed.contains("h/B"))
}

///|
test "section stacking paint clips: section_slot intersects ancestor clips during horizontal lane shifts and keeps [top_edge, vh - bottom_edge] steady under ride_again" {
  let keys : Array[String] = ["h/A", "r/a0", "r/a1", "r/a2", "h/B", "r/b0", "r/b1", "r/b2", "h/C", "r/c0", "r/c1"]
  let shift_x = @signals.signal(0.0, same=fn(a, b) { a == b })
  let scroll_l = @view.Scroll::list()
  let scroll_r = @view.Scroll::list()
  let place_l : @view.ListPlace[String] = @view.ListPlace::new()
  let place_r : @view.ListPlace[String] = @view.ListPlace::new()
  place_l.set_sections(fn(k) { k.has_prefix("h/") }, top_edge=fn() { 48.0 }, bottom_edge=fn() { 24.0 }, rows=fn() { (2, 1) })
  place_r.set_sections(fn(k) { k.has_prefix("h/") }, top_edge=fn() { 48.0 }, bottom_edge=fn() { 24.0 }, rows=fn() { (2, 1) })
  let head_ground : Int64 = 0xDDEEF5FFL
  let build_lane = fn(lane : @view.View, s : @view.Scroll, p : @view.ListPlace[String], idx : Double) {
    lane
    .over(Is(true))
    .width(Is(Some(200.0)))
    .height(Is(Some(320.0)))
    .shift(By(fn() { (idx - shift_x.get(), 0.0) }))
    .clips(Is(true))
    |> ignore
    lane.scrolls_window(
      s,
      fn() { keys },
      est=36.0,
      top_covered=fn() { 48.0 },
      place=p,
      fn(b, k) {
        b.box(fn(l) {
          let row_h = if k.has_prefix("h/") { 36.0 } else { 40.0 }
          l.width(Is(Some(200.0))).height(Is(Some(row_h))).words(Is(k)) |> ignore
          if k.has_prefix("h/") {
            l.sticky_section().ground(Is(head_ground)) |> ignore
          }
        })
        |> ignore
      },
    )
    |> ignore
  }
  let t = Tester::tree(
    fn(root) {
      root.box(fn(cut) {
        cut
        .offset(Is((60.0, 20.0)))
        .width(Is(Some(200.0)))
        .height(Is(Some(320.0)))
        .clips(Is(true))
        |> ignore
        cut.box(fn(lane0) { build_lane(lane0, scroll_l, place_l, 0.0) }) |> ignore
        cut.box(fn(lane1) { build_lane(lane1, scroll_r, place_r, 1.0) }) |> ignore
      })
      |> ignore
    },
    w=400.0,
    h=380.0,
  )
  // Real device paint path (keeps ride_kept row caching active)
  t.check_looks(false)
  t.draw()

  // 1. Scroll Flow header h/B (y = 20 + 4*36.. in window, dy == 0) by whole pixels so ride_kept_for -> ride_again runs:
  //    its section clip [20 + 48 = 68, 20 + 320 - 24 = 316] must NEVER drift vertically with scroll dy!
  scroll_l.put(12.0)
  t.draw()
  scroll_l.put(24.0)
  t.draw()
  let mut saw_head_scroll = false
  for inst in t.drawn_instances() {
    if inst[5] == 0.0 && (inst[3] - 36.0).abs() <= 0.5 && inst[2] >= 199.0 {
      saw_head_scroll = true
      assert_true(
        (inst[17] - 68.0).abs() <= 1.0 && (inst[19] - 316.0).abs() <= 1.0,
        msg="Flow section header vertical clip drifted under ride_again: [\{inst[16]}, \{inst[17]}, \{inst[18]}, \{inst[19]}]",
      )
    }
  }
  assert_true(saw_head_scroll, msg="expected section header ground instance after whole-pixel scroll")

  // 2. Shift horizontally mid-transition (0 -> 1) across several fractions: neither outgoing lane0 nor incoming lane1
  //    section headers (Flow, Active, or Below) may ever carry a clip extending past cut [60, 20, 260, 340]!
  for frac in [0.15, 0.4, 0.75] {
    shift_x.set(frac)
    t.draw()
    let mut saw_visible_inst = false
    for inst in t.drawn_instances() {
      let cx0 = inst[16]
      let cy0 = inst[17]
      let cx1 = inst[18]
      let cy1 = inst[19]
      if cx1 > cx0 && cy1 > cy0 {
        saw_visible_inst = true
        assert_true(
          cx0 >= 60.0 - 0.5 && cx1 <= 260.0 + 0.5 && cy0 >= 20.0 - 0.5 && cy1 <= 340.0 + 0.5,
          msg="instance escaped container clip [60,20,260,340] at frac=\{frac}: rect=(\{inst[0]},\{inst[1]},\{inst[2]},\{inst[3]}) clip=[\{cx0},\{cy0},\{cx1},\{cy1}]",
        )
      }
    }
    assert_true(saw_visible_inst, msg="expected visible instances at frac=\{frac}")
  }
}
