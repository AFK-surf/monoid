///|
fn snap_tree(n : Node, out : Array[(Double, Double, Double, Double, Int)]) -> Unit {
  out.push((n.left, n.top, n.width, n.height, n.line))
  for c in n.children {
    snap_tree(c, out)
  }
}

///|
fn assert_pre_parity(build : () -> Node, w : Double, h : Double) -> Unit raise {
  let slow = build()
  pre_enabled.val = false
  compute(slow, width=w, height=h, round=false, reuse=false)
  pre_enabled.val = true

  let fast = build()
  compute(fast, width=w, height=h, round=false, reuse=true)

  let sa : Array[(Double, Double, Double, Double, Int)] = []
  let sb : Array[(Double, Double, Double, Double, Int)] = []
  snap_tree(slow, sa)
  snap_tree(fast, sb)
  assert_eq(sa, sb)
}

///|
fn make_complex_tree(
  align_row : Align,
  justify_row : Align,
  justify_col : Align,
  col_overflow : Overflow,
  row_max_h : Dim,
) -> Node {
  let root = Node::new()
  root.style.set_width(Pt(420.0))
  root.style.set_height(Pt(600.0))
  root.style.overflow = col_overflow
  for i in 0..<12 {
    let r = Node::new()
    r.style.direction = Row
    r.style.align_items = align_row
    r.style.justify = justify_row
    r.style.set_padding_left(Pt(12.0))
    r.style.set_padding_right(Pt(12.0))
    r.style.set_padding_top(Pt(6.0))
    r.style.set_padding_bottom(Pt(6.0))
    r.style.set_gap_col(Pt(8.0))
    if row_max_h != Auto {
      r.style.set_max_height(row_max_h)
    }
    let av = Node::new()
    av.style.set_width(Pt(32.0))
    av.style.set_height(Pt(32.0))
    if i % 4 == 1 {
      av.style.set_margin_top(Auto)
      av.style.set_margin_bottom(Auto)
    }
    if i % 4 == 2 {
      av.style.position = Relative
      av.style.set_inset_top(Pct(10.0))
    }
    r.add(av)

    let col = Node::new()
    col.style.grow = 1.0
    col.style.shrink = 1.0
    col.style.set_basis(Pt(0.0))
    col.style.set_gap_row(Pt(4.0))
    col.style.justify = justify_col
    if i % 5 == 0 {
      col.style.set_min_height(Pt(48.0))
    }
    let hdr = Node::new()
    hdr.style.direction = Row
    hdr.style.align_items = Center
    hdr.style.set_gap_col(Pt(6.0))
    let nm = Node::new()
    nm.measure = Some(fn(w, wm, _h, _hm) {
      let full = 56.0
      let rw = match wm {
        Exactly => w
        AtMost => if w < full { w } else { full }
        Undefined => full
      }
      (rw, 18.0)
    })
    let tm = Node::new()
    tm.measure = Some(fn(w, wm, _h, _hm) {
      let full = 40.0
      let rw = match wm {
        Exactly => w
        AtMost => if w < full { w } else { full }
        Undefined => full
      }
      (rw, 18.0)
    })
    hdr.add(nm)
    hdr.add(tm)
    col.add(hdr)

    let body = Node::new()
    let len = 30 + i * 19 % 110
    body.measure = Some(fn(w, wm, _h, _hm) {
      let full = len.to_double() * 7.0
      let rw = match wm {
        Exactly => w
        AtMost => if w < full { w } else { full }
        Undefined => full
      }
      let lines = if rw > 0.0 { (full / rw).ceil() } else { 1.0 }
      (rw, lines * 18.0)
    })
    col.add(body)

    if i % 3 == 0 {
      let badge = Node::new()
      badge.style.position = Absolute
      badge.style.set_inset_right(Pt(4.0))
      badge.style.set_inset_top(Pt(4.0))
      badge.style.set_width(Pt(10.0))
      badge.style.set_height(Pt(10.0))
      r.add(badge)
    }
    r.add(col)
    root.add(r)
  }
  root
}

///|
test "flex pre fast path true slow-path parity across alignments, justify, overflow, max-height, margins, relative insets, and absolute children" {
  let aligns : Array[Align] = [FlexStart, Center, FlexEnd, Stretch, Baseline]
  let justifies : Array[Align] = [FlexStart, Center, FlexEnd, SpaceBetween, SpaceAround, SpaceEvenly]
  let overflows : Array[Overflow] = [Visible, Scroll]
  let max_hs : Array[Dim] = [Auto, Pt(40.0)]
  for al in aligns {
    for ov in overflows {
      for mh in max_hs {
        assert_pre_parity(fn() { make_complex_tree(al, FlexStart, FlexStart, ov, mh) }, 420.0, 600.0)
      }
    }
  }
  for j in justifies {
    assert_pre_parity(fn() { make_complex_tree(Center, j, j, Visible, Auto) }, 420.0, 600.0)
    assert_pre_parity(fn() { make_complex_tree(Stretch, j, j, Scroll, Auto) }, 420.0, 600.0)
  }
}

///|
test "flex pre fast path parity on negative column margin, negative gap_row, shrink, and aspect_ratio" {
  // Negative column margin counterexample (must match slow path bit-for-bit).
  assert_pre_parity(
    fn() {
      let root = Node::new()
      root.style.set_width(Pt(100.0))
      root.style.set_height(Pt(600.0))
      let n = Node::new()
      let a = Node::new()
      let inner = Node::new()
      inner.style.set_height(Pt(100.0))
      inner.style.shrink = 1.0
      a.add(inner)
      let b = Node::new()
      b.style.set_height(Pt(20.0))
      b.style.set_margin_top(Pt(-80.0))
      n.add(a)
      n.add(b)
      root.add(n)
      root
    },
    100.0,
    600.0,
  )

  // Negative gap_row counterexample.
  assert_pre_parity(
    fn() {
      let root = Node::new()
      root.style.set_width(Pt(100.0))
      root.style.set_height(Pt(600.0))
      let n = Node::new()
      n.style.set_gap_row(Pt(-60.0))
      let a = Node::new()
      let inner = Node::new()
      inner.style.set_height(Pt(100.0))
      inner.style.shrink = 1.0
      a.add(inner)
      let b = Node::new()
      b.style.set_height(Pt(20.0))
      n.add(a)
      n.add(b)
      root.add(n)
      root
    },
    100.0,
    600.0,
  )

  // Aspect ratio on row and column items.
  assert_pre_parity(
    fn() {
      let root = Node::new()
      root.style.set_width(Pt(300.0))
      root.style.set_height(Pt(400.0))
      let r = Node::new()
      r.style.direction = Row
      r.style.align_items = Stretch
      let sq = Node::new()
      sq.style.set_width(Pt(50.0))
      sq.style.aspect = 2.0
      let tall = Node::new()
      tall.style.set_width(Pt(40.0))
      tall.style.set_height(Pt(80.0))
      r.add(sq)
      r.add(tall)
      root.add(r)
      root
    },
    300.0,
    400.0,
  )
}

///|
test "flex pre fast path invalidated safely when room adds children mid-compute" {
  let make_room_tree = fn() -> Node {
    let root = Node::new()
    root.style.set_width(Pt(230.0))
    root.style.set_height(Pt(500.0))
    let header = Node::new()
    header.room = true
    let row1 = Node::new()
    row1.style.direction = Row
    let label = Node::new()
    label.style.set_width(Pt(120.0))
    label.style.set_height(Pt(24.0))
    row1.add(label)
    header.add(row1)
    let expanded = Ref(false)
    header.measure = Some(fn(w, _wm, _h, _hm) {
      if w <= 240.0 && !expanded.val {
        expanded.val = true
        // Simulate room adding a second row and marking header dirty/cache_gen=-1/pre_gen=-1.
        let row2 = Node::new()
        row2.style.set_height(Pt(36.0))
        header.add(row2)
        header.dirty = true
        header.cache_gen = -1
        header.pre_gen = -1
        (1.0, 0.0)
      } else {
        (0.0, 0.0)
      }
    })
    root.add(header)
    let body = Node::new()
    body.style.grow = 1.0
    root.add(body)
    root
  }
  assert_pre_parity(make_room_tree, 230.0, 500.0)

  // Regression (P0): auto-height child's `room` callback fires during parent Column's MEASURE pass and appends a
  // non-zero-height sibling directly to `bar.children` (while `bar` has an Absolute child, so `flow` aliases
  // `bar.children` and grows mid-loop without dirtying `bar` yet). `can_pre` must reject stale `pre` (`pre_gen == -1`)
  // and match the slow path bit-for-bit.
  let make_mid_loop_append_tree = fn() -> Node {
    let root = Node::new()
    root.style.set_width(Pt(230.0))
    root.style.set_height(Pt(500.0))
    let bar = Node::new()
    let row1 = Node::new()
    row1.room = true
    // Auto height driven by inner child so `bar` must measure `row1` during its basis (measure) phase.
    let row1_inner = Node::new()
    row1_inner.style.set_height(Pt(50.0))
    row1.add(row1_inner)
    let badge = Node::new()
    badge.style.position = Absolute
    badge.style.set_width(Pt(10.0))
    badge.style.set_height(Pt(10.0))
    let appended = Ref(false)
    row1.measure = Some(fn(_w, _wm, _h, _hm) {
      if !appended.val {
        appended.val = true
        let row2 = Node::new()
        let inner = Node::new()
        inner.style.set_height(Pt(36.0))
        row2.add(inner)
        bar.add(row2)
      }
      (0.0, 0.0)
    })
    bar.add(row1)
    bar.add(badge)
    root.add(bar)
    root
  }
  assert_pre_parity(make_mid_loop_append_tree, 230.0, 500.0)
  let checked_append = make_mid_loop_append_tree()
  compute(checked_append, width=230.0, height=500.0, round=false, reuse=true)
  assert_eq(checked_append.children[0].pre_gen, -1)
  // Verify the appended row2 got its real slow-path layout (top=50, width=230, height=36), not (0, 0, 0).
  let appended_row2 = checked_append.children[0].children[2]
  assert_eq(appended_row2.top, 50.0)
  assert_eq(appended_row2.width, 230.0)
  assert_eq(appended_row2.height, 36.0)

  // Regression (P2-C): equal-length replacement of an earlier sibling via room spill during parent's measure pass
  // (`[old(h=20), room(50)]` -> room replaces `old` with `new(h=40)` and notifies `note_room_spill()`).
  // `can_pre` must reject `pre` (`pre_gen == -1`) and match the slow path bit-for-bit.
  let make_equal_len_replace_tree = fn() -> Node {
    let root = Node::new()
    root.style.set_width(Pt(230.0))
    root.style.set_height(Pt(500.0))
    let bar = Node::new()
    let old_sib = Node::new()
    old_sib.style.set_height(Pt(20.0))
    let row_room = Node::new()
    row_room.room = true
    let row_inner = Node::new()
    row_inner.style.set_height(Pt(50.0))
    row_room.add(row_inner)
    let replaced = Ref(false)
    row_room.measure = Some(fn(_w, _wm, _h, _hm) {
      if !replaced.val {
        replaced.val = true
        let new_sib = Node::new()
        new_sib.style.set_height(Pt(40.0))
        bar.children[0] = new_sib
        note_room_spill()
      }
      (0.0, 0.0)
    })
    bar.add(old_sib)
    bar.add(row_room)
    root.add(bar)
    root
  }
  assert_pre_parity(make_equal_len_replace_tree, 230.0, 500.0)
  let checked_replace = make_equal_len_replace_tree()
  compute(checked_replace, width=230.0, height=500.0, round=false, reuse=true)
  assert_eq(checked_replace.children[0].pre_gen, -1)
  assert_eq(checked_replace.children[0].children[0].height, 40.0)
}

///|
test "flex pre fast path activates on rows and columns" {
  let root = make_complex_tree(FlexStart, FlexStart, FlexStart, Scroll, Auto)
  compute(root, width=420.0, height=600.0, round=false, reuse=true)
  let g = computes()
  // Row 0 has an Absolute badge at children[1], so col0 is children[2]; col0 has min_height=48 > natural height,
  // so col0 correctly stays off the pre fast path (-1), while row0, hdr0, col1, and hdr1 all populate pre_gen == g.
  assert_eq(root.children[0].pre_gen, g)
  let col0 = root.children[0].children[2]
  assert_eq(col0.pre_gen, -1)
  let hdr0 = col0.children[0]
  assert_eq(hdr0.pre_gen, g)
  let col1 = root.children[1].children[1]
  assert_eq(col1.pre_gen, g)
  let hdr1 = col1.children[0]
  assert_eq(hdr1.pre_gen, g)
}

///|
test "flex pre fast path stays off on rows_grid columns and matches slow path" {
  let make_rows_grid_tree = fn() -> Node {
    let root = Node::new()
    root.style.set_width(Pt(100.0))
    root.style.set_height(Pt(400.0))
    let col = Node::new()
    col.style.rows_grid = 1.0
    let a = Node::new()
    a.style.set_height(Pt(20.0))
    a.style.set_max_height(Pt(10.5))
    a.style.shrink = 1.0
    let b = Node::new()
    b.style.set_height(Pt(10.0))
    b.style.shrink = 1.0
    col.add(a)
    col.add(b)
    root.add(col)
    root
  }
  assert_pre_parity(make_rows_grid_tree, 100.0, 400.0)
  let checked = make_rows_grid_tree()
  compute(checked, width=100.0, height=400.0, round=false, reuse=true)
  let col = checked.children[0]
  assert_eq(col.pre_gen, -1)
  assert_eq(col.height, 21.0)
  assert_eq(col.children[0].height, 10.5)
  assert_eq(col.children[1].top, 11.0)
  assert_eq(col.children[1].height, 11.0)
}
