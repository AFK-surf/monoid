///|
fn ref_estimate_row_before(
  tree : Tree,
  kids : Array[Int],
  target : Int,
  gap_col : Double,
  acc : Ref[Double],
  count : Ref[Int],
) -> Bool {
  for k in kids {
    if k == target {
      return true
    }
    let s = tree.nodes[k]
    if !s.live || s.out {
      continue
    }
    if s.slot {
      if ref_estimate_row_before(tree, s.kids, target, gap_col, acc, count) {
        return true
      }
      continue
    }
    let st = s.flex.style
    if st.position is @flex.Absolute || st.display is @flex.DisplayNone {
      continue
    }
    let w_opt : Double? = if s.placed {
      Some(s.lw)
    } else if st.width_kind() == @flex.LEN_PT {
      Some(st.width_value())
    } else {
      None
    }
    match w_opt {
      Some(w) => {
        if count.val > 0 {
          acc.val = acc.val + gap_col
        }
        let ml = if st.margin_left_kind() == @flex.LEN_PT { st.margin_left_value() } else { 0.0 }
        let mr = if st.margin_right_kind() == @flex.LEN_PT { st.margin_right_value() } else { 0.0 }
        acc.val = acc.val + ml + w + mr
        count.val = count.val + 1
      }
      None => ()
    }
  }
  false
}

///|
fn ref_estimate_origin_x(tree : Tree, at : Int) -> Double {
  if at < 0 || at >= tree.nodes.length() {
    return 0.0
  }
  let mut x = 0.0
  let mut placed_seen = false
  let n = tree.nodes[at]
  if n.placed {
    x = x + n.lx
    if n.scroll_off is Some(_) {
      x = x + tree.scroll_off_now(n).0
    }
    placed_seen = true
  } else if n.flex.style.margin_left_kind() == @flex.LEN_PT {
    x = x + n.flex.style.margin_left_value()
  }
  let mut child = at
  let mut cur = n.parent
  while cur >= 0 && cur < tree.nodes.length() {
    let m = tree.nodes[cur]
    if m.slot {
      cur = m.parent
      continue
    }
    if !placed_seen {
      let st = m.flex.style
      if st.padding_left_kind() == @flex.LEN_PT {
        x = x + st.padding_left_value()
      }
      if st.border_left_kind() == @flex.LEN_PT {
        x = x + st.border_left_value()
      }
      if st.direction is @flex.Row {
        let gap_col = if st.gap_col_kind() == @flex.LEN_PT { st.gap_col_value() } else { 0.0 }
        let acc : Ref[Double] = Ref(0.0)
        let count : Ref[Int] = Ref(0)
        if ref_estimate_row_before(tree, m.kids, child, gap_col, acc, count) && count.val > 0 {
          x = x + acc.val + gap_col
        }
      }
      if m.placed {
        x = x + m.lx
        if m.scroll_off is Some(_) {
          x = x + tree.scroll_off_now(m).0
        }
        placed_seen = true
      } else if st.margin_left_kind() == @flex.LEN_PT {
        x = x + st.margin_left_value()
      }
    } else {
      x = x + m.lx
      if m.scroll_off is Some(_) {
        x = x + tree.scroll_off_now(m).0
      }
    }
    child = cur
    cur = m.parent
  }
  x
}

///|
test "perf_aux: layout_marked_at alone boundary and reparenting" {
  let alone_at = Ref(-1)
  let child_a = Ref(-1)
  let child_b = Ref(-1)
  let h_sig : @signals.Signal[Double?] = @signals.signal(Some(100.0))
  let tree = Tree::new(fn(root) {
    root.width(Is(Some(400.0))).height(Is(Some(400.0))) |> ignore
    root.box(fn(outer) {
      outer.box(fn(box_alone) {
        alone_at.val = box_alone.at
        box_alone.lays_out_alone().width(Is(Some(200.0))).height(By(fn() { h_sig.get() })) |> ignore
        box_alone.box(fn(a) {
          child_a.val = a.at
          a.height(Is(Some(20.0))) |> ignore
        }) |> ignore
        box_alone.box(fn(b) {
          child_b.val = b.at
          b.height(Is(Some(20.0))) |> ignore
        }) |> ignore
      }) |> ignore
    }) |> ignore
  })
  tree.frame(400.0, 400.0, now=0.0) |> ignore
  assert_false(tree.nodes[0].flex.dirty)
  assert_true(tree.nodes[alone_at.val].flex.laid_given())

  // Marking many descendants under an alone boundary queues it once and leaves root clean.
  tree.layout_marked_at(child_a.val)
  tree.layout_marked_at(child_b.val)
  tree.layout_marked_at(child_a.val)
  assert_eq(tree.alone_due.length(), 1)
  assert_eq(tree.alone_due[0], alone_at.val)
  assert_false(tree.nodes[0].flex.dirty)

  // Marking the alone node itself (within=false) must propagate above alone up to root.
  tree.layout_marked_at(alone_at.val)
  assert_true(tree.nodes[0].flex.dirty)

  tree.frame(400.0, 400.0, now=16.0) |> ignore
  assert_false(tree.nodes[0].flex.dirty)

  // Switching alone node to auto height disables laid_given(); descendant marks must reach root.
  h_sig.set(None)
  tree.frame(400.0, 400.0, now=32.0) |> ignore
  assert_false(tree.nodes[alone_at.val].flex.laid_given())
  tree.layout_marked_at(child_b.val)
  assert_true(tree.nodes[0].flex.dirty)

  tree.dispose()
}

///|
test "perf_aux: drawn_pivots counter lifecycle" {
  let show_sig = @signals.signal(true)
  let scale_sig = @signals.signal(1.0)
  let drawn_node = Ref(-1)
  let leaf_node = Ref(-1)
  let tree = Tree::new(fn(root) {
    root.width(Is(Some(300.0))).height(Is(Some(300.0))) |> ignore
    root.show(at_once=true, fn() { show_sig.get() }, fn(box) {
      drawn_node.val = box.at
      box.scale(By(fn() { scale_sig.get() }), about=Drawn) |> ignore
      box.box(fn(leaf) {
        leaf_node.val = leaf.at
        leaf.width(Is(Some(40.0))).height(Is(Some(20.0))).ground(Is(0xFF112233L)) |> ignore
      }) |> ignore
    }) |> ignore
  })
  assert_true(tree.has_drawn_pivots())
  assert_true(tree.has_drawn_pivot_ancestor(leaf_node.val))
  tree.frame(300.0, 300.0, now=0.0) |> ignore
  tree.nodes[drawn_node.val].drawn_stale = false
  tree.drawn_stale_from(leaf_node.val)
  assert_true(tree.nodes[drawn_node.val].drawn_stale)

  // Switching pivot back to At decrements counter to 0.
  tree.handle(drawn_node.val).scale(Is(1.0), about=At(0.5, 0.5)) |> ignore
  assert_false(tree.has_drawn_pivots())
  assert_false(tree.has_drawn_pivot_ancestor(leaf_node.val))

  // Re-enabling Drawn pivot and then letting the subtree go decrements back to 0.
  tree.handle(drawn_node.val).scale(Is(1.0), about=Drawn) |> ignore
  assert_true(tree.has_drawn_pivots())
  show_sig.set(false)
  assert_false(tree.has_drawn_pivots())

  tree.dispose()
}

///|
test "perf_aux: kids_seek_seen tracks dynamic View::says and said_pass" {
  let say_mid = @signals.signal(false)
  let mid_at = Ref(-1)
  let leaf_at = Ref(-1)
  let tree = Tree::new(fn(root) {
    root.width(Is(Some(300.0))).height(Is(Some(300.0))) |> ignore
    root.box(fn(outer) {
      outer.box(fn(mid) {
        mid_at.val = mid.at
        mid.says(By(fn() { if say_mid.get() { Some(said(Group, label="Mid")) } else { None } })) |> ignore
        mid.box(fn(inner) {
          inner.box(fn(leaf) {
            leaf_at.val = leaf.at
            leaf.words(Is("Hello")) |> ignore
          }) |> ignore
        }) |> ignore
      }) |> ignore
    }) |> ignore
  })
  tree.frame(300.0, 300.0, now=0.0) |> ignore
  let _ = tree.said_pass(fn(_) { false }, fn(_) { "" })
  // Now root is the nearest said_entry; marking leaf with kids=true must update root.kids_rev.
  let sr1 = tree.said_revs
  tree.touched(leaf_at.val, kids=true)
  assert_eq(tree.nodes[0].kids_rev, sr1)

  // Now turn mid into a said_entry; after said_pass bumps said_revs, marking leaf must hit mid.kids_rev.
  say_mid.set(true)
  tree.frame(300.0, 300.0, now=16.0) |> ignore
  let _ = tree.said_pass(fn(_) { false }, fn(_) { "" })
  let sr2 = tree.said_revs
  tree.touched(leaf_at.val, kids=true)
  assert_eq(tree.nodes[mid_at.val].kids_rev, sr2)

  tree.dispose()
}

///|
test "perf_aux: memoized estimate_origin_x exact parity with reference" {
  let show_sig = @signals.signal(true)
  let pad_sig = @signals.signal(12.0)
  let scroll_x = Ref(0.0)
  let observed : Array[(Int, Double, Bool)] = []
  let tree_ref : Ref[Tree?] = Ref(None)
  let row_leaves : Array[Int] = []
  let scroller_at = Ref(-1)

  let tree = Tree::new(
    measure=fn(s, _look, _max_w, _scale) {
      match tree_ref.val {
        Some(t) => {
          let ox = t.measuring_origin_x()
          observed.push((s.length(), ox, t.measuring_origin_known()))
        }
        None => ()
      }
      ((s.length() * 8).to_double(), 20.0)
    },
    fn(root) {
      root.width(Is(Some(600.0))).height(Is(Some(400.0))) |> ignore
      root.box(fn(padbox) {
        padbox.padding(By(fn() { (pad_sig.get(), 4.0, 8.0, 4.0) })).edge(Is((2.0, 0xFF000000L))) |> ignore
        padbox.box(fn(sc) {
          scroller_at.val = sc.at
          sc.box(fn(row) {
            row.row(Is(true)).gap(Is(6.0)).padding(Is((5.0, 0.0, 5.0, 0.0))) |> ignore
            row.box(fn(a) {
              a.width(Is(Some(30.0))).height(Is(Some(20.0))).margin(Is((3.0, 0.0, 4.0, 0.0))) |> ignore
            }) |> ignore
            row.show(at_once=true, fn() { show_sig.get() }, fn(slot_kid) {
              slot_kid.width(Is(Some(25.0))).height(Is(Some(20.0))) |> ignore
            }) |> ignore
            row.box(fn(abs_box) {
              abs_box.over(Is(true)).width(Is(Some(99.0))) |> ignore
            }) |> ignore
            row.box(fn(t1) {
              row_leaves.push(t1.at)
              t1.margin(Is((2.0, 0.0, 0.0, 0.0))).words(Is("Alpha")) |> ignore
            }) |> ignore
            row.box(fn(t2) {
              row_leaves.push(t2.at)
              t2.words(Is("Beta")) |> ignore
            }) |> ignore
          }) |> ignore
        }) |> ignore
      }) |> ignore
    },
  )
  tree_ref.val = Some(tree)

  // Before first frame (unplaced): exact match on every node.
  for at in 0..<tree.nodes.length() {
    if tree.nodes[at].live && !tree.nodes[at].slot {
      let got = tree.estimate_origin_x_with_aux(tree.perf_aux(), at)
      let want = ref_estimate_origin_x(tree, at)
      assert_true((got - want).abs() < 1.0e-9)
    }
  }

  // First frame lays out and places everything; also verifies lazy measuring_origin_x inside measure.
  tree.frame(600.0, 400.0, now=0.0) |> ignore
  assert_true(observed.length() > 0)
  for entry in observed {
    assert_true(entry.2)
  }
  assert_false(tree.measuring_origin_known())
  assert_eq(tree.measuring_origin_x(), 0.0)

  // After placement: exact match on every node (placed path).
  for at in 0..<tree.nodes.length() {
    if tree.nodes[at].live && !tree.nodes[at].slot {
      let got = tree.estimate_origin_x_with_aux(tree.perf_aux(), at)
      let want = ref_estimate_origin_x(tree, at)
      assert_true((got - want).abs() < 1.0e-9)
    }
  }

  // Dynamic scroll_off must never return stale cached values when scroll_x changes.
  tree.nodes[scroller_at.val].scroll_off = Some(fn(_t) { (scroll_x.val, 0.0) })
  tree.layout_marks_invalidate()
  scroll_x.val = -17.5
  for at in row_leaves {
    let got = tree.estimate_origin_x_with_aux(tree.perf_aux(), at)
    let want = ref_estimate_origin_x(tree, at)
    assert_true((got - want).abs() < 1.0e-9)
  }
  // Changing scroll_x again WITHOUT any invalidation must still return the fresh offset (never cached).
  scroll_x.val = -42.25
  for at in row_leaves {
    let got = tree.estimate_origin_x_with_aux(tree.perf_aux(), at)
    let want = ref_estimate_origin_x(tree, at)
    assert_true((got - want).abs() < 1.0e-9)
  }

  // Padding change invalidates ox cache cleanly.
  pad_sig.set(24.0)
  tree.frame(600.0, 400.0, now=16.0) |> ignore
  for at in 0..<tree.nodes.length() {
    if tree.nodes[at].live && !tree.nodes[at].slot {
      let got = tree.estimate_origin_x_with_aux(tree.perf_aux(), at)
      let want = ref_estimate_origin_x(tree, at)
      assert_true((got - want).abs() < 1.0e-9)
    }
  }

  tree.dispose()
}
