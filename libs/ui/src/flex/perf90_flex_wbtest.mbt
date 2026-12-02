// Perf-90 parity tests for `libs/ui/src/flex/layout.mbt`:
// - `box_of` bitwise edge/size fast paths match reference calculation bit-for-bit across LEN_AUTO/LEN_PT/LEN_PCT/
//   LEN_WITHIN, BorderBox/ContentBox, and `gone_empty`.
// - `basis_said` + `layout_flex` deferred `basis_style` + `flow_children` + `size_node` cache lookup parity.

///|
fn perf90_ref_box_of(s : Style, cb_w : Double, cb_h : Double) -> Box {
  let pad_l = edge_of(s.padding_left_k, s.padding_left_v, cb_w)
  let pad_r = edge_of(s.padding_right_k, s.padding_right_v, cb_w)
  let pad_t = edge_of(s.padding_top_k, s.padding_top_v, cb_w)
  let pad_b = edge_of(s.padding_bottom_k, s.padding_bottom_v, cb_w)
  let bor_l = edge_of(s.border_left_k, s.border_left_v, cb_w)
  let bor_r = edge_of(s.border_right_k, s.border_right_v, cb_w)
  let bor_t = edge_of(s.border_top_k, s.border_top_v, cb_w)
  let bor_b = edge_of(s.border_bottom_k, s.border_bottom_v, cb_w)
  let pbw = pad_l + pad_r + bor_l + bor_r
  let pbh = pad_t + pad_b + bor_t + bor_b
  let content_box = s.box_sizing == ContentBox
  let adj_w = if content_box { pbw } else { 0.0 }
  let adj_h = if content_box { pbh } else { 0.0 }
  let mut min_w = resolve_of(s.min_width_k, s.min_width_v, cb_w) + adj_w
  let mut min_h = resolve_of(s.min_height_k, s.min_height_v, cb_h) + adj_h
  min_w = if known(min_w) { fmax(min_w, pbw) } else { pbw }
  min_h = if known(min_h) { fmax(min_h, pbh) } else { pbh }
  if s.gone_empty {
    min_h = fmax(resolve_of(s.min_height_k, s.min_height_v, cb_h) + adj_h, bor_t + bor_b)
    min_h = if known(min_h) { min_h } else { bor_t + bor_b }
  }
  let mar_l = edge_of(s.margin_left_k, s.margin_left_v, cb_w)
  let mar_t = edge_of(s.margin_top_k, s.margin_top_v, cb_w)
  let mar_r = edge_of(s.margin_right_k, s.margin_right_v, cb_w)
  let mar_b = edge_of(s.margin_bottom_k, s.margin_bottom_v, cb_w)
  let w = resolve_of(s.width_k, s.width_v, cb_w) + adj_w
  let h = resolve_of(s.height_k, s.height_v, cb_h) + adj_h
  let max_w = resolve_of(s.max_width_k, s.max_width_v, cb_w) + adj_w
  let max_h = resolve_of(s.max_height_k, s.max_height_v, cb_h) + adj_h
  let of_cb_w = s.padding_left_k == LEN_PCT ||
    s.padding_right_k == LEN_PCT ||
    s.padding_top_k == LEN_PCT ||
    s.padding_bottom_k == LEN_PCT ||
    s.border_left_k == LEN_PCT ||
    s.border_right_k == LEN_PCT ||
    s.border_top_k == LEN_PCT ||
    s.border_bottom_k == LEN_PCT ||
    s.margin_left_k == LEN_PCT ||
    s.margin_right_k == LEN_PCT ||
    s.margin_top_k == LEN_PCT ||
    s.margin_bottom_k == LEN_PCT ||
    s.width_k >= LEN_PCT ||
    s.min_width_k >= LEN_PCT ||
    s.max_width_k >= LEN_PCT
  let of_cb_h = s.height_k >= LEN_PCT || s.min_height_k >= LEN_PCT || s.max_height_k >= LEN_PCT
  {
    pad_l,
    pad_t,
    pad_r,
    pad_b,
    bor_l,
    bor_t,
    bor_r,
    bor_b,
    mar_l,
    mar_t,
    mar_r,
    mar_b,
    w,
    h,
    min_w,
    min_h,
    max_w,
    max_h,
    of_cb_w,
    of_cb_h,
    laid_grid: undef,
  }
}

///|
fn perf90_assert_d_eq(a : Double, b : Double, label : String) -> Unit raise {
  if !known(a) && !known(b) {
    return
  }
  assert_eq(a.reinterpret_as_int64(), b.reinterpret_as_int64(), msg=label)
}

///|
test "perf90: box_of bitwise edge/size fast paths match reference across all Dim kinds" {
  let dims : Array[Dim] = [Auto, Pt(12.5), Pct(25.0), Within(160.0), Pt(undef)]
  let cbs : Array[(Double, Double)] = [(320.0, 640.0), (100.0, undef), (undef, 200.0), (undef, undef)]
  for di in 0..<dims.length() {
    let d = dims[di]
    for ci in 0..<cbs.length() {
      let (cb_w, cb_h) = cbs[ci]
      for gone in [false, true] {
        for content in [false, true] {
          let s = Style::new()
          s.gone_empty = gone
          if content {
            s.set_box_sizing(ContentBox)
          }
          // Case A: default all-auto edges, varied size dims.
          s.set_width(d)
          s.set_height(dims[(di + 1) % dims.length()])
          s.set_min_width(dims[(di + 2) % dims.length()])
          s.set_min_height(dims[(di + 3) % dims.length()])
          s.set_max_width(dims[(di + 4) % dims.length()])
          s.set_max_height(d)
          let got_a = box_of(s, cb_w, cb_h)
          let ref_a = perf90_ref_box_of(s, cb_w, cb_h)
          assert_eq(got_a.of_cb_w, ref_a.of_cb_w)
          assert_eq(got_a.of_cb_h, ref_a.of_cb_h)
          perf90_assert_d_eq(got_a.min_w, ref_a.min_w, "a.min_w")
          perf90_assert_d_eq(got_a.min_h, ref_a.min_h, "a.min_h")
          perf90_assert_d_eq(got_a.w, ref_a.w, "a.w")
          perf90_assert_d_eq(got_a.h, ref_a.h, "a.h")
          perf90_assert_d_eq(got_a.max_w, ref_a.max_w, "a.max_w")
          perf90_assert_d_eq(got_a.max_h, ref_a.max_h, "a.max_h")

          // Case B: mixed padding/border/margin edges (including Within edge which sets bit 1 without being LEN_PCT).
          s.set_padding_left(d)
          s.set_padding_top(Pt(8.0))
          s.set_border_right(dims[(di + 1) % dims.length()])
          s.set_border_bottom(Pt(2.0))
          s.set_margin_bottom(dims[(di + 2) % dims.length()])
          let got_b = box_of(s, cb_w, cb_h, into=Some(got_a))
          let ref_b = perf90_ref_box_of(s, cb_w, cb_h)
          assert_eq(got_b.of_cb_w, ref_b.of_cb_w)
          assert_eq(got_b.of_cb_h, ref_b.of_cb_h)
          perf90_assert_d_eq(got_b.pad_l, ref_b.pad_l, "b.pad_l")
          perf90_assert_d_eq(got_b.pad_t, ref_b.pad_t, "b.pad_t")
          perf90_assert_d_eq(got_b.bor_r, ref_b.bor_r, "b.bor_r")
          perf90_assert_d_eq(got_b.bor_b, ref_b.bor_b, "b.bor_b")
          perf90_assert_d_eq(got_b.mar_b, ref_b.mar_b, "b.mar_b")
          perf90_assert_d_eq(got_b.min_w, ref_b.min_w, "b.min_w")
          perf90_assert_d_eq(got_b.min_h, ref_b.min_h, "b.min_h")
        }
      }
    }
  }
}

///|
test "perf90: grows_in_unknown with explicit flex-basis vs auto basis and flow_children parity" {
  // Row container with unknown width (fit-content) holding a growing item with explicit Pt(0) basis
  // and a Contents wrapper + DisplayNone sibling.
  let root = Node::new()
  root.style.direction = Row
  root.style.set_max_width(Pt(180.0))

  let hidden = Node::new()
  hidden.style.display = DisplayNone
  hidden.style.set_width(Pt(500.0))

  let grow_child = Node::new()
  grow_child.style.grow = 1.0
  grow_child.style.shrink = 1.0
  grow_child.style.set_basis(Pt(0.0))
  grow_child.measure = Some(fn(w, wm, _h, _hm) {
    let used = match wm {
      Undefined => 240.0
      _ => if w < 240.0 { w } else { 240.0 }
    }
    (used, 20.0)
  })

  let contents = Node::new()
  contents.style.display = Contents
  let fixed = Node::new()
  fixed.style.set_width(Pt(60.0))
  fixed.style.set_height(Pt(20.0))
  contents.children.push(fixed)

  root.children.push(hidden)
  root.children.push(grow_child)
  root.children.push(contents)

  compute(root, width=undef, height=undef, round=false)
  assert_eq(root.width, 180.0)
  assert_eq(grow_child.width, 120.0)
  assert_eq(fixed.width, 60.0)

  // Second pass with reuse exercises `size_node` cache lookup using `unsafe_get`.
  compute(root, width=undef, height=undef, round=false, reuse=true)
  assert_eq(root.width, 180.0)
  assert_eq(grow_child.width, 120.0)
  assert_eq(fixed.width, 60.0)
}
