///|
fn snap_tree(n : @flex.Node, out : Array[(Double, Double, Double, Double, Int)]) -> Unit {
  out.push((n.left, n.top, n.width, n.height, n.line))
  for c in n.children {
    snap_tree(c, out)
  }
}

///|
fn make_complex_tree(align_row : @flex.Align, col_overflow : @flex.Overflow, row_max_h : @flex.Dim) -> @flex.Node {
  let root = @flex.Node::new()
  root.style.set_width(Pt(420.0))
  root.style.set_height(Pt(600.0))
  root.style.overflow = col_overflow
  for i in 0..<12 {
    let r = @flex.Node::new()
    r.style.direction = Row
    r.style.align_items = align_row
    r.style.set_padding_left(Pt(12.0))
    r.style.set_padding_right(Pt(12.0))
    r.style.set_padding_top(Pt(6.0))
    r.style.set_padding_bottom(Pt(6.0))
    r.style.set_gap_col(Pt(8.0))
    if row_max_h != Auto {
      r.style.set_max_height(row_max_h)
    }
    let av = @flex.Node::new()
    av.style.set_width(Pt(32.0))
    av.style.set_height(Pt(32.0))
    r.add(av)

    let col = @flex.Node::new()
    col.style.grow = 1.0
    col.style.shrink = 1.0
    col.style.set_basis(Pt(0.0))
    col.style.set_gap_row(Pt(4.0))
    let hdr = @flex.Node::new()
    hdr.style.direction = Row
    hdr.style.align_items = Center
    hdr.style.set_gap_col(Pt(6.0))
    let nm = @flex.Node::new()
    nm.measure = Some(fn(w, wm, _h, _hm) {
      let full = 56.0
      let rw = match wm {
        Exactly => w
        AtMost => if w < full { w } else { full }
        Undefined => full
      }
      (rw, 18.0)
    })
    let tm = @flex.Node::new()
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

    let body = @flex.Node::new()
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
      let badge = @flex.Node::new()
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
test "flex pre fast path parity across row alignments, column overflow, max-height, and absolute children" {
  let aligns : Array[@flex.Align] = [FlexStart, Center, FlexEnd, Stretch]
  let overflows : Array[@flex.Overflow] = [Visible, Scroll]
  let max_hs : Array[@flex.Dim] = [Auto, Pt(40.0)]
  for al in aligns {
    for ov in overflows {
      for mh in max_hs {
        let a = make_complex_tree(al, ov, mh)
        let b = make_complex_tree(al, ov, mh)
        @flex.compute(a, width=420.0, height=600.0, round=false, reuse=false)
        @flex.compute(b, width=420.0, height=600.0, round=false, reuse=true)
        let sa = []
        let sb = []
        snap_tree(a, sa)
        snap_tree(b, sb)
        assert_eq(sa, sb)
      }
    }
  }
}

///|
test "flex pre fast path activates on rows and columns" {
  let root = make_complex_tree(FlexStart, Scroll, Auto)
  @flex.compute(root, width=420.0, height=600.0, round=false, reuse=true)
  let g = @flex.computes()
  // Every row (known basis on col, FlexStart align), its col (NoWrap column), and its hdr (Center row) should populate pre_gen.
  // Note: row 0 has an Absolute badge at children[1], so col is children[2]; row 1 has col at children[1].
  assert_eq(root.children[0].pre_gen, g)
  let col0 = root.children[0].children[2]
  assert_eq(col0.pre_gen, g)
  let hdr0 = col0.children[0]
  assert_eq(hdr0.pre_gen, g)
  let col1 = root.children[1].children[1]
  assert_eq(col1.pre_gen, g)
}
