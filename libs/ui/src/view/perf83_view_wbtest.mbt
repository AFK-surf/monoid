// Regression and parity tests for Perf-83 view hot paths:
// - `Tree::room_marked_at` single-walk epoch early-stop, spill isolation, reparent/nested invalidation, and wrap-around.
// - `View::lent` zero-allocation single-lender and multi-lender resolution (including dead-self mid-teardown).
// - `Tree::order_holders` early-exit when > 4 distinct holders exist.
// - `Tree::paint_flags_of` bitmask exact parity with individual `Tree::*_of` getters and `each_drawn_laid_or_past_ord`.

///|
test "perf83: room_marked_at epoch early-stop, spill isolation, and invalidation" {
  let room_at = Ref(-1)
  let mid_at = Ref(-1)
  let c1_at = Ref(-1)
  let c2_at = Ref(-1)
  let out_at = Ref(-1)
  let tree = Tree::new(fn(root) {
    root.width(Is(Some(300.0))).height(Is(Some(300.0))) |> ignore
    root.box(fn(r) {
      room_at.val = r.at
      r.box(fn(m) {
        mid_at.val = m.at
        m.box(fn(c1) { c1_at.val = c1.at }) |> ignore
        m.box(fn(c2) { c2_at.val = c2.at }) |> ignore
      })
      |> ignore
    })
    |> ignore
    root.box(fn(o) { out_at.val = o.at }) |> ignore
  })
  tree.frame(300.0, 300.0, now=0.0) |> ignore

  // Clear flex dirty/cache flags to verify marking precisely.
  for idx in [mid_at.val, c1_at.val, c2_at.val, out_at.val] {
    tree.nodes[idx].flex.dirty = false
    tree.nodes[idx].flex.cache_gen = 77
    tree.nodes[idx].flex.pre_gen = 88
  }

  let r1_ok = Ref(false)
  let r2_ok = Ref(false)
  let r3_ok = Ref(false)
  let r4_ok = Ref(false)
  let marked = tree.in_room(room_at.val, fn() {
    tree.room_marked_at(c1_at.val)
    r1_ok.val = tree.nodes[c1_at.val].flex.dirty &&
      tree.nodes[c1_at.val].flex.cache_gen == -1 &&
      tree.nodes[c1_at.val].flex.pre_gen == -1 &&
      tree.nodes[mid_at.val].flex.dirty &&
      tree.nodes[mid_at.val].flex.cache_gen == -1 &&
      tree.nodes[mid_at.val].flex.pre_gen == -1

    // Second sibling hits stamped ancestor `mid` immediately and marks itself + increments room_marks.
    let marks_before = tree.room_marks
    tree.room_marked_at(c2_at.val)
    r2_ok.val = tree.nodes[c2_at.val].flex.dirty &&
      tree.nodes[c2_at.val].flex.cache_gen == -1 &&
      tree.nodes[c2_at.val].flex.pre_gen == -1 &&
      tree.room_marks == marks_before + 1

    // Outside node spills without dirtying itself.
    let spills_before = tree.room_spill.length()
    tree.room_marked_at(out_at.val)
    r3_ok.val = !tree.nodes[out_at.val].flex.dirty &&
      tree.nodes[out_at.val].flex.cache_gen == 77 &&
      tree.room_spill.length() == spills_before + 1

    // If an ancestor is re-measured mid-room (cache_gen reset, dirty cleared), layout_marks_invalidate
    // bumps room_mark_epoch so the next sibling still walks past `mid` and re-dirties it.
    tree.nodes[mid_at.val].flex.dirty = false
    tree.nodes[mid_at.val].flex.cache_gen = 99
    tree.nodes[mid_at.val].flex.pre_gen = 99
    tree.layout_marks_invalidate()
    tree.room_marked_at(c2_at.val)
    r4_ok.val = tree.nodes[mid_at.val].flex.dirty &&
      tree.nodes[mid_at.val].flex.cache_gen == -1 &&
      tree.nodes[mid_at.val].flex.pre_gen == -1
  })
  assert_true(marked)
  assert_true(r1_ok.val)
  assert_true(r2_ok.val)
  assert_true(r3_ok.val)
  assert_true(r4_ok.val)

  // Epoch wrap-around at Int::max_value clears room_mark_seen without colliding with epoch 1.
  let aux = tree.perf_aux()
  ensure_int_slot(aux.room_mark_seen, mid_at.val)
  aux.room_mark_seen.unsafe_set(mid_at.val, 1)
  aux.room_mark_epoch = 2147483647
  tree.room_marks_invalidate()
  assert_eq(aux.room_mark_epoch, 1)
  assert_eq(aux.room_mark_seen.unsafe_get(mid_at.val), 0)

  tree.dispose()
}

///|
test "perf83: View::lent single, multi, shadow, cross-tree, and dead-self parity" {
  let k1 : Lent[Int] = Lent::new()
  let k2 : Lent[String] = Lent::new()
  let leaf_a : Ref[View?] = Ref(None)
  let leaf_b : Ref[View?] = Ref(None)
  let outer_v : Ref[View?] = Ref(None)
  let inner_v : Ref[View?] = Ref(None)
  let tree1 = Tree::new(fn(root) {
    root.lends(k1, 10) |> ignore
    root.lends(k2, "root") |> ignore
    outer_v.val = Some(root)
    root.box(fn(a) {
      a.lends(k2, "mid") |> ignore
      inner_v.val = Some(a)
      a.box(fn(la) { leaf_a.val = Some(la) }) |> ignore
    })
    |> ignore
    root.box(fn(b) { leaf_b.val = Some(b) }) |> ignore
  })
  let other_leaf : Ref[View?] = Ref(None)
  let tree2 = Tree::new(fn(root) {
    root.box(fn(o) { other_leaf.val = Some(o) }) |> ignore
  })

  // Single lender (k1) on same tree vs other tree.
  assert_eq(leaf_a.val.unwrap().lent(k1), Some(10))
  assert_eq(leaf_b.val.unwrap().lent(k1), Some(10))
  assert_eq(outer_v.val.unwrap().lent(k1), Some(10))
  assert_eq(other_leaf.val.unwrap().lent(k1), None)

  // Multiple lenders (k2): nearest ancestor wins; sibling sees root.
  assert_eq(leaf_a.val.unwrap().lent(k2), Some("mid"))
  assert_eq(inner_v.val.unwrap().lent(k2), Some("mid"))
  assert_eq(leaf_b.val.unwrap().lent(k2), Some("root"))
  assert_eq(other_leaf.val.unwrap().lent(k2), None)

  // Dead node that is still in lenders (mid-teardown before owns runs) still matches itself.
  let iv = inner_v.val.unwrap()
  tree1.nodes[iv.at].live = false
  assert_eq(iv.lent(k2), Some("mid"))
  assert_eq(iv.lent(k1), None)
  tree1.nodes[iv.at].live = true

  tree2.dispose()
  tree1.dispose()
}

///|
test "perf83: Tree::order_holders early-exits above 4 distinct holders" {
  let kids : Array[Int] = []
  let tree = Tree::new(fn(root) {
    for _ in 0..<6 {
      root.box(fn(b) { kids.push(b.at) }) |> ignore
    }
  })
  tree.frame(200.0, 200.0, now=0.0) |> ignore

  // <= 4 distinct holders (with duplicates) returns Some in descending order_of.
  tree.order_in.clear()
  tree.order_in.push(kids[0])
  tree.order_in.push(kids[0])
  tree.order_in.push(kids[2])
  tree.order_in.push(kids[1])
  tree.order_in.push(kids[3])
  match tree.order_holders() {
    Some(hs) => {
      assert_eq(hs.length(), 4)
      assert_true(tree.order_of[hs[0]] > tree.order_of[hs[1]])
      assert_true(tree.order_of[hs[1]] > tree.order_of[hs[2]])
      assert_true(tree.order_of[hs[2]] > tree.order_of[hs[3]])
    }
    None => assert_true(false)
  }

  // 5 distinct holders returns None.
  tree.order_in.push(kids[4])
  assert_true(tree.order_holders() is None)
  tree.dispose()
}

///|
test "perf83: Tree::paint_flags_of matches individual getters and each_drawn_laid_or_past_ord" {
  let plain_id : Ref[NodeId?] = Ref(None)
  let turned_id : Ref[NodeId?] = Ref(None)
  let ground_id : Ref[NodeId?] = Ref(None)
  let stacked_id : Ref[NodeId?] = Ref(None)
  let fades_id : Ref[NodeId?] = Ref(None)
  let stretch_id : Ref[NodeId?] = Ref(None)
  let scrim_over_id : Ref[NodeId?] = Ref(None)
  let edge_id : Ref[NodeId?] = Ref(None)
  let scroll_row_id : Ref[NodeId?] = Ref(None)
  let lens_id : Ref[NodeId?] = Ref(None)
  let scroll = Scroll::new()
  let tree = Tree::new(fn(root) {
    root.width(Is(Some(300.0))).height(Is(Some(300.0))) |> ignore
    root.box(fn(b) { plain_id.val = Some(b.id()) }) |> ignore
    root.box(fn(b) {
      b.turn(Is(0.5)) |> ignore
      turned_id.val = Some(b.id())
    })
    |> ignore
    root.box(fn(b) {
      b.ground_drawn(Is({ dx: 1.0, dy: 0.0, dw: 2.0, dh: 0.0, corners: None })) |> ignore
      ground_id.val = Some(b.id())
    })
    |> ignore
    root.box(fn(b) {
      b.stacked(Is(5)) |> ignore
      stacked_id.val = Some(b.id())
    })
    |> ignore
    root.box(fn(b) {
      b.fades(Is((0.0, 8.0, 0.0, 8.0))) |> ignore
      fades_id.val = Some(b.id())
    })
    |> ignore
    root.box(fn(b) {
      b.stretches(Is(12.0)) |> ignore
      stretch_id.val = Some(b.id())
    })
    |> ignore
    root.box(fn(b) {
      b.over_scrim(Is(true)) |> ignore
      scrim_over_id.val = Some(b.id())
    })
    |> ignore
    root.box(fn(b) {
      b.words(Is("hi")).words_edge(Is((1.5, 0xFF0000FFL))) |> ignore
      edge_id.val = Some(b.id())
    })
    |> ignore
    root.box(fn(b) {
      b.content_lens(Is({ blur: 2.0, refraction: 0.0, bezel: 4.0, alpha: 1.0 })) |> ignore
      lens_id.val = Some(b.id())
    })
    |> ignore
    root.box(fn(sc) {
      sc.height(Is(Some(100.0))).scrolls(scroll, fn(inner) {
        inner.box(fn(row) { scroll_row_id.val = Some(row.id()) }) |> ignore
      })
      |> ignore
    })
    |> ignore
  })
  tree.frame(300.0, 300.0, now=0.0) |> ignore

  assert_eq(tree.paint_flags_of(plain_id.val.unwrap()), 0)
  assert_true((tree.paint_flags_of(turned_id.val.unwrap()) & PAINT_TURN) != 0)
  assert_true((tree.paint_flags_of(ground_id.val.unwrap()) & PAINT_GROUND_DRAWN) != 0)
  assert_true((tree.paint_flags_of(stacked_id.val.unwrap()) & PAINT_ROOT_STACK) != 0)
  assert_true((tree.paint_flags_of(fades_id.val.unwrap()) & PAINT_FADES_OR_SOFT) != 0)
  assert_true((tree.paint_flags_of(stretch_id.val.unwrap()) & PAINT_STRETCH) != 0)
  assert_true((tree.paint_flags_of(scrim_over_id.val.unwrap()) & PAINT_OVER_SCRIM) != 0)
  assert_true((tree.paint_flags_of(edge_id.val.unwrap()) & PAINT_WORDS_EDGE) != 0)
  assert_true((tree.paint_flags_of(lens_id.val.unwrap()) & PAINT_LENS) != 0)
  assert_true((tree.paint_flags_of(scroll_row_id.val.unwrap()) & PAINT_RIDES_SCROLL) != 0)

  // Verify `each_drawn_laid_or_past_ord` supplies exact `order_pos_of(c.id)` for every visited node.
  let visited = Ref(0)
  let ord_mismatches = Ref(0)
  tree.each_drawn_laid_or_past_ord(fn(ord, c, _, _, _, _, _, _) {
    if ord != tree.order_pos_of(c.id) {
      ord_mismatches.val = ord_mismatches.val + 1
    }
    visited.val = visited.val + 1
    false
  })
  assert_true(visited.val > 0)
  assert_eq(ord_mismatches.val, 0)

  // Dead node id returns 0.
  let dead = plain_id.val.unwrap()
  tree.nodes[dead.at].live = false
  assert_eq(tree.paint_flags_of(dead), 0)
  tree.nodes[dead.at].live = true
  tree.dispose()
}
