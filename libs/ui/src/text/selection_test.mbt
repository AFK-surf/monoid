///|
test "visual_selection_spans: left to right, one stretch from the first picked to the last" {
  // "hello world" at 5 each: picked 2..7 ("llo w")
  let starts = Array::makei(11, fn(i) { i })
  let adv = Array::make(11, 5.0)
  let xs = Array::makei(11, fn(i) { i.to_double() * 5.0 })
  let cu = "hello world".to_array().map(fn(ch) { ch.to_int() })
  assert_eq(@text.visual_selection_spans(starts, adv, xs, [], cu, 0, 11, 2, 7), [(10.0, 35.0)])
  // nothing picked on the line, or past its clusters: none
  assert_eq(@text.visual_selection_spans(starts, adv, xs, [], cu, 0, 11, 11, 20), [])
  // a line asked for past what was laid out: only what there is
  assert_eq(@text.visual_selection_spans(starts, adv, xs, [], cu, -3, 40, 9, 11), [(45.0, 55.0)])
}

///|
test "visual_selection_spans: a line's terminator and a cluster drawn as nothing cover none" {
  // "ab\n": the line's break picked with b, b alone covered; a zero-width joiner after a covered nothing
  let starts = [0, 1, 2]
  let adv = [5.0, 5.0, 0.0]
  let xs = [0.0, 5.0, 10.0]
  let cu = [0x61, 0x62, 0x0A]
  assert_eq(@text.visual_selection_spans(starts, adv, xs, [], cu, 0, 3, 1, 3), [(5.0, 10.0)])
  assert_eq(@text.visual_selection_spans(starts, adv, xs, [], cu, 0, 3, 2, 3), [])
  let cu2 = [0x61, 0x2028, 0x200D]
  let adv2 = [5.0, 5.0, 0.0]
  assert_eq(@text.visual_selection_spans(starts, adv2, xs, [0, 0, 0], cu2, 0, 3, 0, 3), [(0.0, 5.0)])
}

///|
test "visual_selection_spans: right to left, the whole of what is picked, never a sliver" {
  // "אבגד" in a right-to-left paragraph: alef rightmost, dalet leftmost
  let starts = [0, 1, 2, 3]
  let adv = [5.0, 5.0, 5.0, 5.0]
  let xs = [15.0, 10.0, 5.0, 0.0]
  let lv = [1, 1, 1, 1]
  let cu = [0x5D0, 0x5D1, 0x5D2, 0x5D3]
  assert_eq(@text.visual_selection_spans(starts, adv, xs, lv, cu, 0, 4, 0, 3), [(5.0, 20.0)])
  assert_eq(@text.visual_selection_spans(starts, adv, xs, lv, cu, 0, 4, 0, 4), [(0.0, 20.0)])
  assert_eq(@text.visual_selection_spans(starts, adv, xs, lv, cu, 0, 4, 2, 3), [(5.0, 10.0)])
}

///|
test "visual_selection_spans: picked across a right-to-left word's edge, two stretches, what is not picked between" {
  // "ab אבג": a, b, space left to right, then alef, bet, gimel right to left (alef at 25, gimel at 15)
  let starts = [0, 1, 2, 3, 4, 5]
  let adv = [5.0, 5.0, 5.0, 5.0, 5.0, 5.0]
  let xs = [0.0, 5.0, 10.0, 25.0, 20.0, 15.0]
  let lv = [0, 0, 0, 1, 1, 1]
  let cu = [0x61, 0x62, 0x20, 0x5D0, 0x5D1, 0x5D2]
  // b, the space and alef: bet and gimel (15..25) left as they were
  assert_eq(@text.visual_selection_spans(starts, adv, xs, lv, cu, 0, 6, 1, 4), [(5.0, 15.0), (25.0, 30.0)])
  // b, the space, alef and bet: gimel (15..20) between
  assert_eq(@text.visual_selection_spans(starts, adv, xs, lv, cu, 0, 6, 1, 5), [(5.0, 15.0), (20.0, 30.0)])
  // all: one stretch
  assert_eq(@text.visual_selection_spans(starts, adv, xs, lv, cu, 0, 6, 0, 6), [(0.0, 30.0)])
  // the Hebrew word alone: one
  assert_eq(@text.visual_selection_spans(starts, adv, xs, lv, cu, 0, 6, 3, 6), [(15.0, 30.0)])
}
