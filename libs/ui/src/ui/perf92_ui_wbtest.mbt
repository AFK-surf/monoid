// Perf-92 whitebox parity tests for `libs/ui/src/ui/glass_layer.mbt` (`merge_liquid_layers` bounded `[lo ..< hi]`
// permutation window) and `libs/ui/src/ui/view_host.mbt` (`view_blit` cached row_y / pure-glyph fast paths).

///|
test "perf92: merge_liquid_layers bounded [lo..<hi] preserves untouched prefix/suffix instances and remaps ride_spans" {
  let c = Ctx::new()
  // Emit 12 untouched prefix instances, then 2 close glass slots (indices 12..14 and 16..18 with 1 unrelated
  // instance at 15 between them), then 10 untouched suffix instances.
  let total_inst = 29
  for k in 0..<total_inst {
    c.push_inst(
      k.to_double() * 10.0,
      5.0,
      20.0,
      20.0,
      4.0,
      if k == 12 || k == 16 { 6.0 } else if k == 13 || k == 17 { 2.0 } else { 0.0 },
      0.0,
      0.0,
      0xFFFFFFFFL,
      1.0,
      0.0,
      0.0,
      0.0,
      0.0,
    )
    // Stamp unique marker in slot 12 so we can verify exact instance identity after permutation.
    c.inst[k * inst_size + 12] = k.to_double()
    if k == 12 || k == 16 {
      c.inst[k * inst_size + 15] = if k == 12 { 0.9 } else { 0.5 }
    }
  }
  let saved_ride_spans = ride_spans.copy()
  ride_spans.clear()
  ride_spans.push(3) // untouched prefix (< lo)
  ride_spans.push(15) // inside [lo ..< hi], moves before merged cluster
  ride_spans.push(24) // untouched suffix (>= hi)
  let s0 : GlassSlot = {
    layer: 1,
    nav_scope: 0,
    id: { at: 1, gen: 0 },
    glass_idx: 12,
    shadow_idx: 13,
    sub_start: 12,
    sub_end: 15,
    x0: 10.0,
    y0: 10.0,
    x1: 60.0,
    y1: 50.0,
    cx0: 0.0,
    cy0: 0.0,
    cx1: 400.0,
    cy1: 300.0,
    merge_max: 24.0,
    break_gap: 32.0,
  }
  let s1 : GlassSlot = {
    layer: 1,
    nav_scope: 0,
    id: { at: 2, gen: 0 },
    glass_idx: 16,
    shadow_idx: 17,
    sub_start: 16,
    sub_end: 19,
    x0: 64.0,
    y0: 10.0,
    x1: 114.0,
    y1: 50.0,
    cx0: 0.0,
    cy0: 0.0,
    cx1: 400.0,
    cy1: 300.0,
    merge_max: 24.0,
    break_gap: 32.0,
  }
  c.merge_liquid_layers(0, [s0, s1])
  let remapped_ride_spans = ride_spans.copy()
  ride_spans.clear()
  for v in saved_ride_spans {
    ride_spans.push(v)
  }
  // Prefix [0..12) and suffix [19..29) must remain strictly untouched in-place.
  for k in 0..<12 {
    assert_eq(c.inst[k * inst_size + 12], k.to_double())
  }
  for k in 19..<total_inst {
    assert_eq(c.inst[k * inst_size + 12], k.to_double())
  }
  // Inside [12..19): untouched instance 15 moves to 12; then cluster at anchor 19 emits
  // shadows [13, 17], adjacent glasses [12 (higher alpha), 16], then children [14, 18].
  let got : Array[Int] = []
  for k in 12..<19 {
    got.push(c.inst[k * inst_size + 12].to_int())
  }
  assert_eq(got, [15, 13, 17, 12, 16, 14, 18])
  // Shared negative capture id on the two adjacent glass instances (indices 15 and 16).
  assert_true(c.inst[15 * inst_size + 20] < 0.0)
  assert_eq(c.inst[15 * inst_size + 20], c.inst[16 * inst_size + 20])
  // `ride_spans` remapped accurately across prefix, interior, and suffix.
  assert_eq(remapped_ride_spans, [3, 12, 24])
}
