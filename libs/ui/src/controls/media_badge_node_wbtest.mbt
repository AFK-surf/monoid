// Media corner badges (`video_capsule_node`, `media_ring_node`):
// 24pt scrim capsule concentric in 26pt media cards (no glass), 12pt ring centered at left semicircle (x + h/2)
// across font scales 1.0x..2.0x, icon-only stays 24x24 circle statically and dynamically, round-capped progress
// arc easing smoothly, zero layout/audit faults.

///|
fn video_shade_u64() -> Int64 {
  match video_shade {
    Data(v) => v
    _ => @halt.saying("video_shade is a colour")
  }
}

///|
fn media_badge_tester(
  duration : Double,
  coming : (() -> Double?)?,
  dark? : Bool = false,
  scale? : Double = 1.0,
) -> @ui.Tester {
  let t = @ui.Tester::new(fn(_c) {  }, w=320.0, h=240.0, dark~)
  set_dark(Some(dark))
  @ui.set_view_app(fn(root) {
    @ui.set_tree_theme(ui_theme_now)
    root.padding(Is((24.0, 24.0, 24.0, 24.0))) |> ignore
    root.box(fn(card) {
      card
      .width(Is(Some(240.0)))
      .height(Is(Some(160.0)))
      .radius(Is(message_file_corner))
      .ground(By(fn() { theme().p.card }))
      .clips(Is(true))
      |> ignore
      match coming {
        Some(f) => video_capsule_node(card, duration, corner=message_file_corner, coming=f)
        None => video_capsule_node(card, duration, corner=message_file_corner)
      }
    })
    |> ignore
  })
  t.set_font_scale(scale)
  t.draw()
  t
}

///|
test "video_capsule_node: 24pt scrim capsule, concentric ring across 1x..2x, icon-only 24x24 circle statically and dynamically" {
  let shade = video_shade_u64()
  for scale in [1.0, 1.3, 1.8, 2.0] {
    for dark in [false, true] {
      let part = @signals.signal(Some(0.37))
      let t = media_badge_tester(42000.0, Some(fn() { part.get() }), dark~, scale~)
      assert_true(t.find("37%") is Some(_), msg="scale=\{scale} dark=\{dark}: 37% shown")
      assert_eq(
        t.drawn_instances().filter(fn(a) { a.length() > 5 && a[5] == 6.0 }).length(),
        0,
        msg="scale=\{scale} dark=\{dark}: no glass on media badge",
      )
      let pills = t.drawn_rect_corners().filter(fn(r) { r.4 == shade })
      assert_eq(pills.length(), 1, msg="scale=\{scale} dark=\{dark}: 1 video_shade pill")
      let (px, py, _pw, ph, _, _) = pills[0]
      let expected_h = words_box_high(video_capsule_h, video_capsule_words, scale)
      assert_true((ph - expected_h).abs() <= 0.5, msg="scale=\{scale} dark=\{dark}: h=\{ph} vs \{expected_h}")
      let ring = t.get(ProgressBar)
      let rx = ring.rect.0 + ring.rect.2 / 2.0
      let ry = ring.rect.1 + ring.rect.3 / 2.0
      assert_true(
        (rx - (px + ph / 2.0)).abs() <= 0.5 && (ry - (py + ph / 2.0)).abs() <= 0.5,
        msg="scale=\{scale} dark=\{dark}: ring center (\{rx}, \{ry}) vs left arc (\{px + ph / 2.0}, \{py + ph / 2.0})",
      )
      let audit = t.audit()
      assert_eq(audit, [], msg="scale=\{scale} dark=\{dark}: audit=\{Repr(audit)}")
      assert_eq(t.fixed_outgrown(), [], msg="scale=\{scale} dark=\{dark}: fixed_outgrown")
      t.set_font_scale(1.0)
    }
  }
  // Idle duration mode (duration in milliseconds: 125000 ms -> 2:05)
  let t_idle = media_badge_tester(125000.0, None, dark=false)
  assert_true(t_idle.find("2:05") is Some(_))
  let idle_audit = t_idle.audit()
  assert_eq(idle_audit, [], msg="idle audit=\{Repr(idle_audit)}")
  // Static icon-only (duration == 0) stays a symmetric 24x24 circle across 1x..2x font scales
  for scale in [1.0, 1.3, 1.8, 2.0] {
    let t_icon = media_badge_tester(0.0, None, dark=false, scale~)
    let icon_pills = t_icon.drawn_rect_corners().filter(fn(r) { r.4 == shade })
    assert_eq(icon_pills.length(), 1, msg="icon scale=\{scale}")
    let (_, _, pw, ph, _, _) = icon_pills[0]
    assert_true(
      (pw - media_badge_h).abs() <= 0.5 && (ph - media_badge_h).abs() <= 0.5,
      msg="icon scale=\{scale}: expected 24x24 circle, got \{pw}x\{ph}",
    )
    let icon_audit = t_icon.audit()
    assert_eq(icon_audit, [], msg="icon scale=\{scale} audit=\{Repr(icon_audit)}")
    t_icon.set_font_scale(1.0)
  }
  // Dynamic coming Some(0.37) -> None with duration == 0 eases smoothly without a 5pt jump and settles to a 24x24 circle
  let dyn_part : @signals.Signal[Double?] = @signals.signal(Some(0.37))
  let t_dyn = media_badge_tester(0.0, Some(fn() { dyn_part.get() }), dark=false)
  assert_true(t_dyn.find("37%") is Some(_))
  let w_start = t_dyn.drawn_rect_corners().filter(fn(r) { r.4 == shade })[0].2
  dyn_part.set(None)
  t_dyn.draw()
  let w_immediate = t_dyn.drawn_rect_corners().filter(fn(r) { r.4 == shade })[0].2
  assert_true(
    (w_start - w_immediate).abs() <= 0.5,
    msg="duration=0 coming->None should not jump on frame 0: before=\{w_start}, immediate=\{w_immediate}",
  )
  t_dyn.run_for(@ui.move_most_ms)
  let dyn_pills = t_dyn.drawn_rect_corners().filter(fn(r) { r.4 == shade })
  assert_eq(dyn_pills.length(), 1)
  let (_, _, dpw, dph, _, _) = dyn_pills[0]
  assert_true(
    (dpw - media_badge_h).abs() <= 0.5 && (dph - media_badge_h).abs() <= 0.5,
    msg="dynamic icon-only after coming=None: expected 24x24 circle, got \{dpw}x\{dph}",
  )
  let dyn_audit = t_dyn.audit()
  assert_eq(dyn_audit, [], msg="dyn audit=\{Repr(dyn_audit)}")
  set_dark(None)
}

///|
test "media_ring_node: smooth SDF border track and round-capped arc line ease smoothly when progress advances" {
  let part = @signals.signal(0.0)
  let t = @ui.Tester::new(fn(_c) {  }, w=100.0, h=100.0)
  t.check_looks(false)
  @ui.set_view_app(fn(root) {
    root.row(Is(true)).lines_up(Is(Some(Start))) |> ignore
    media_ring_node(root, fn() { part.get() }, label=fn() { "下载进度" }) |> ignore
  })
  t.draw()
  assert_eq(t.drawn_lines().length(), 0, msg="at 0%: no arc line yet (track is SDF border)")
  part.set(0.5)
  t.run_for(@motion.progress_ms)
  assert_true(t.drawn_lines().length() > 0, msg="at 50%: round-capped arc line drawn")
  let ring_audit = t.audit()
  assert_eq(ring_audit, [], msg="ring audit=\{Repr(ring_audit)}")
}

///|
let badge_real_latin : FixedArray[Double] = [
  0.350, 0.350, 0.474, 0.633, 0.642, 0.982, 0.700, 0.350, 0.365, 0.365, 0.501, 0.662, 0.350, 0.460, 0.350, 0.413, 0.631,
  0.600, 0.610, 0.618, 0.646, 0.608, 0.620, 0.600, 0.619, 0.620, 0.350, 0.350, 0.662, 0.662, 0.662, 0.600, 1.015, 0.690,
  0.667, 0.730, 0.728, 0.667, 0.611, 0.778, 0.743, 0.304, 0.571, 0.672, 0.565, 0.903, 0.753, 0.778, 0.667, 0.778, 0.722,
  0.667, 0.646, 0.744, 0.690, 0.985, 0.682, 0.679, 0.629, 0.365, 0.411, 0.365, 0.604, 0.559, 0.606, 0.575, 0.618, 0.571,
  0.620, 0.583, 0.370, 0.613, 0.607, 0.275, 0.301, 0.552, 0.284, 0.926, 0.610, 0.606, 0.620, 0.620, 0.430, 0.528, 0.377,
  0.607, 0.562, 0.818, 0.546, 0.562, 0.552, 0.426, 0.350, 0.426, 0.680,
]

///|
let badge_real_latin_bold : FixedArray[Double] = [
  0.350, 0.350, 0.551, 0.649, 0.655, 1.016, 0.722, 0.350, 0.382, 0.382, 0.559, 0.679, 0.350, 0.468, 0.350, 0.388, 0.674,
  0.600, 0.629, 0.646, 0.676, 0.639, 0.652, 0.600, 0.651, 0.652, 0.350, 0.350, 0.679, 0.679, 0.679, 0.611, 1.016, 0.747,
  0.722, 0.740, 0.728, 0.667, 0.611, 0.778, 0.747, 0.304, 0.584, 0.722, 0.611, 0.932, 0.762, 0.778, 0.667, 0.778, 0.722,
  0.667, 0.667, 0.732, 0.747, 1.038, 0.738, 0.731, 0.664, 0.382, 0.422, 0.382, 0.647, 0.576, 0.500, 0.581, 0.630, 0.588,
  0.630, 0.596, 0.398, 0.632, 0.623, 0.278, 0.301, 0.580, 0.278, 0.913, 0.623, 0.613, 0.630, 0.630, 0.430, 0.560, 0.366,
  0.623, 0.600, 0.850, 0.580, 0.602, 0.573, 0.469, 0.372, 0.469, 0.679,
]

///|
test "video_capsule_node: download pill holds steady width across 5% -> 37% -> 88% -> 100% at 1.0x..1.8x" {
  let shade = video_shade_u64()
  for scale in [1.0, 1.3, 1.8] {
    let part : @signals.Signal[Double?] = @signals.signal(Some(0.05))
    let t = media_badge_tester(42000.0, Some(fn() { part.get() }), dark=false, scale~)
    t.latin_advances(badge_real_latin, badge_real_latin_bold)
    t.draw()
    let pill_of = fn() raise {
      let pills = t.drawn_rect_corners().filter(fn(r) { r.4 == shade })
      assert_eq(pills.length(), 1, msg="scale=\{scale}: 1 pill")
      pills[0]
    }
    let (x0, _, w0, _, _, _) = pill_of()
    for pair in [(0.05, "5%"), (0.37, "37%"), (0.88, "88%"), (1.0, "100%")] {
      let (p, label) = pair
      part.set(Some(p))
      t.draw()
      assert_true(t.find(label) is Some(_), msg="scale=\{scale} \{label}: label missing")
      let (px, _, pw, _, _, _) = pill_of()
      assert_true(
        (px - x0).abs() < 0.01 && (pw - w0).abs() < 0.01,
        msg="scale=\{scale} \{label}: pill moved from (\{x0}, \{w0}) to (\{px}, \{pw})",
      )
      assert_eq(t.audit(), [], msg="scale=\{scale} \{label}")
      assert_eq(t.fixed_outgrown(), [], msg="scale=\{scale} \{label}: fixed_outgrown")
    }
    t.set_font_scale(1.0)
  }
}
