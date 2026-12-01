///|
test "perf85: reach inlined fast paths match expected bounds for rect, bubble tail, shadow, and lens" {
  // Normal rect clipped to (15, 25, 45, 48)
  let r = make_rect_inst(10.0, 20.0, 50.0, 40.0)
  r[16] = 15.0
  r[17] = 25.0
  r[18] = 45.0
  r[19] = 48.0
  let out = Rect::none()
  reach(r, 0, out)
  assert_eq(out.x0, 15.0 - reach_pad)
  assert_eq(out.y0, 25.0 - reach_pad)
  assert_eq(out.x1, 45.0 + reach_pad)
  assert_eq(out.y1, 48.0 + reach_pad)

  // Kind 0 solid bubble tail (slot 23 = -1.0, slots 21..22 = 0.0 => +8pt)
  let tail = make_rect_inst(100.0, 100.0, 40.0, 30.0)
  tail[23] = -1.0
  let out_t = Rect::none()
  reach(tail, 0, out_t)
  assert_eq(out_t.x0, 100.0 - (reach_pad + 8.0))
  assert_eq(out_t.y0, 100.0 - (reach_pad + 8.0))
  assert_eq(out_t.x1, 140.0 + (reach_pad + 8.0))
  assert_eq(out_t.y1, 130.0 + (reach_pad + 8.0))

  // Kind 2 shadow (3*blur + 2 + reach_pad)
  let sh = make_rect_inst(100.0, 100.0, 40.0, 30.0, kind=2.0)
  sh[7] = 5.0
  let out_s = Rect::none()
  reach(sh, 0, out_s)
  assert_eq(out_s.x0, 100.0 - (reach_pad + 17.0))
  assert_eq(out_s.x1, 140.0 + (reach_pad + 17.0))

  // Kind 8 content lens (3*max(blur,0) + max(refr,0) + 4 + reach_pad)
  let ln = make_rect_inst(100.0, 100.0, 40.0, 30.0, kind=8.0)
  ln[7] = 4.0
  ln[14] = 6.0
  let out_l = Rect::none()
  reach(ln, 0, out_l)
  assert_eq(out_l.x0, 100.0 - (reach_pad + 22.0))
  assert_eq(out_l.x1, 140.0 + (reach_pad + 22.0))
}
