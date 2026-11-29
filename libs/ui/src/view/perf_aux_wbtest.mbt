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
test "perf_aux: memoized estimate_origin_x matches reference within floating-point tolerance" {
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

  // Non-binary decimals (0.1 / 0.2 / 0.3): root-to-leaf vs leaf-to-root addition stays within 1e-12.
  let dec_leaf = Ref(-1)
  let dec_tree = Tree::new(fn(root) {
    root.width(Is(Some(100.0))).height(Is(Some(100.0))).padding(Is((0.3, 0.0, 0.0, 0.0))) |> ignore
    root.box(fn(p) {
      p.padding(Is((0.2, 0.0, 0.0, 0.0))) |> ignore
      p.box(fn(c) {
        dec_leaf.val = c.at
        c.margin(Is((0.1, 0.0, 0.0, 0.0))) |> ignore
      }) |> ignore
    }) |> ignore
  })
  let dec_got = dec_tree.estimate_origin_x_with_aux(dec_tree.perf_aux(), dec_leaf.val)
  let dec_want = ref_estimate_origin_x(dec_tree, dec_leaf.val)
  assert_true((dec_got - dec_want).abs() <= 1.0e-12)
  dec_tree.dispose()

  tree.dispose()
}

///|
test "perf_aux: measured_height_of outside compute invalidates layout_mark_epoch (counterexample a: same leaf)" {
  let text_l1 = @signals.signal("short")
  let text_l2 = @signals.signal("a")
  let q_h = @signals.signal(20.0)
  let p_at = Ref(-1)
  let l1_at = Ref(-1)
  let tree = Tree::new(
    measure=fn(s, _look, _max_w, _scale) { (100.0, (s.length() * 10).to_double()) },
    fn(root) {
      root.width(Is(Some(200.0))).height(Is(Some(400.0))) |> ignore
      // Intermediate wrapper A so mutating sibling Q advances `@flex.computes()` while A hits `p_ok`
      // and skips P completely (keeping `P.flex.cache_gen < @flex.computes()`).
      root.box(fn(a) {
        a.box(fn(p) {
          p_at.val = p.at
          p.box(fn(l1) {
            l1_at.val = l1.at
            l1.words(By(fn() { text_l1.get() })) |> ignore
          }) |> ignore
          p.box(fn(l2) {
            l2.words(By(fn() { text_l2.get() })) |> ignore
          }) |> ignore
        }) |> ignore
      }) |> ignore
      // Unrelated sibling Q so mutating Q forces a new `@flex.compute` generation while A/P are skipped via `p_ok`.
      root.box(fn(q) {
        q.height(By(fn() { Some(q_h.get()) })) |> ignore
      }) |> ignore
    },
  )
  // Initial layout so A and P have p_ok=true.
  tree.frame(200.0, 400.0, now=0.0) |> ignore

  // Mutate Q to advance @flex.computes() while A hits p_ok and skips P (P.cache_gen < computes()).
  q_h.set(24.0)
  tree.frame(200.0, 400.0, now=16.0) |> ignore
  assert_true(tree.nodes[p_at.val].flex.cache_gen < @flex.computes())

  // Counterexample a: mark L1 dirty -> measure P outside compute (touch clears P & L1 dirty and caches h1) ->
  // mutate L1 again -> layout_marked_at must NOT early-exit on stale epoch, so layout recomputes h2.
  text_l1.set("123456") // h=60
  tree.pull()
  assert_true(tree.nodes[p_at.val].flex.dirty)
  let h1 = tree.measured_height_of(tree.nodes[p_at.val].flex, 200.0)
  assert_eq(h1, 70.0) // 60 + 10
  assert_false(tree.nodes[p_at.val].flex.dirty)
  text_l1.set("1234567890") // h=100
  tree.pull()
  assert_true(tree.nodes[l1_at.val].flex.dirty)
  assert_true(tree.nodes[p_at.val].flex.dirty)
  tree.frame(200.0, 400.0, now=32.0) |> ignore
  assert_eq(tree.nodes[l1_at.val].flex.height, 100.0)
  assert_eq(tree.nodes[p_at.val].flex.height, 110.0)
  tree.dispose()
}

///|
test "perf_aux: measured_height_of outside compute invalidates layout_mark_epoch (counterexample b: sibling leaf)" {
  let text_l1 = @signals.signal("short")
  let text_l2 = @signals.signal("a")
  let q_h = @signals.signal(20.0)
  let p_at = Ref(-1)
  let l2_at = Ref(-1)
  let tree = Tree::new(
    measure=fn(s, _look, _max_w, _scale) { (100.0, (s.length() * 10).to_double()) },
    fn(root) {
      root.width(Is(Some(200.0))).height(Is(Some(400.0))) |> ignore
      root.box(fn(a) {
        a.box(fn(p) {
          p_at.val = p.at
          p.box(fn(l1) {
            l1.words(By(fn() { text_l1.get() })) |> ignore
          }) |> ignore
          p.box(fn(l2) {
            l2_at.val = l2.at
            l2.words(By(fn() { text_l2.get() })) |> ignore
          }) |> ignore
        }) |> ignore
      }) |> ignore
      root.box(fn(q) {
        q.height(By(fn() { Some(q_h.get()) })) |> ignore
      }) |> ignore
    },
  )
  tree.frame(200.0, 400.0, now=0.0) |> ignore

  // Advance @flex.computes() via Q so A hits p_ok and skips P (P.cache_gen < computes()).
  q_h.set(28.0)
  tree.frame(200.0, 400.0, now=16.0) |> ignore
  assert_true(tree.nodes[p_at.val].flex.cache_gen < @flex.computes())

  // Counterexample b: mark L1 dirty -> measure P outside compute (touch clears P dirty) -> mark NEVER-marked
  // sibling L2 -> P must be marked dirty too (cannot early-exit on P's stale layout_mark_seen).
  text_l1.set("12345678") // h=80
  tree.pull()
  assert_true(tree.nodes[p_at.val].flex.dirty)
  let _ = tree.measured_height_of(tree.nodes[p_at.val].flex, 200.0)
  assert_false(tree.nodes[p_at.val].flex.dirty)
  text_l2.set("12345") // h=50
  tree.pull()
  assert_true(tree.nodes[p_at.val].flex.dirty)
  tree.frame(200.0, 400.0, now=32.0) |> ignore
  assert_eq(tree.nodes[l2_at.val].flex.height, 50.0)
  assert_eq(tree.nodes[p_at.val].flex.height, 130.0)
  tree.dispose()
}

///|
test "perf_aux: room_marked_at invalidates ox_rev and pre_gen" {
  let pad_left = Ref(10.0)
  let child_at = Ref(-1)
  let room_at = Ref(-1)
  let tree = Tree::new(fn(root) {
    root.width(Is(Some(300.0))).height(Is(Some(300.0))) |> ignore
    root.box(fn(r) {
      room_at.val = r.at
      r.box(fn(c) {
        child_at.val = c.at
        c.padding(Is((pad_left.val, 0.0, 0.0, 0.0))) |> ignore
      }) |> ignore
    }) |> ignore
  })
  let ox_before = tree.estimate_origin_x_with_aux(tree.perf_aux(), child_at.val)
  let rev_before = tree.perf_aux().ox_rev
  tree.nodes[child_at.val].flex.pre_gen = 999
  tree.rooming = room_at.val
  tree.room_marked_at(child_at.val)
  tree.rooming = -1
  assert_eq(tree.nodes[child_at.val].flex.pre_gen, -1)
  assert_true(tree.perf_aux().ox_rev > rev_before)
  let _ = ox_before
  tree.dispose()
}

///|
test "perf_aux: epoch wrap-around clears stamp arrays and prevents stale cache hits" {
  let pad_sig = @signals.signal(10.0)
  let child_at = Ref(-1)
  let tree = Tree::new(fn(root) {
    root.width(Is(Some(300.0))).height(Is(Some(300.0))) |> ignore
    root.box(fn(p) {
      p.padding(By(fn() { (pad_sig.get(), 0.0, 0.0, 0.0) })) |> ignore
      p.box(fn(c) {
        child_at.val = c.at
        c.width(Is(Some(40.0))).height(Is(Some(20.0))) |> ignore
      }) |> ignore
    }) |> ignore
  })
  let aux = tree.perf_aux()

  // Seed all 4 stamp tables with stale epoch=1 entries and push epochs to Int::max_value.
  ensure_int_slot(aux.layout_mark_seen, child_at.val)
  aux.layout_mark_seen.unsafe_set(child_at.val, 1)
  aux.layout_mark_epoch = 2147483647

  ensure_int_slot(aux.alone_queued_epoch, child_at.val)
  aux.alone_queued_epoch.unsafe_set(child_at.val, 1)
  aux.alone_epoch = 2147483647

  ensure_int_slot(aux.kids_seek_seen, child_at.val)
  aux.kids_seek_seen.unsafe_set(child_at.val, 1)
  aux.kids_seek_epoch = 2147483647

  // Populate ox cache (computes 10.0), then plant poisoned stale epoch=1 entries and push ox_cache_epoch
  // to Int::max_value before mutating pad to 25.0.
  assert_eq(tree.estimate_origin_x_with_aux(aux, child_at.val), 10.0)
  ensure_ox_slot(aux.ox_unplaced_epoch, aux.ox_unplaced_val, child_at.val)
  aux.ox_unplaced_epoch.unsafe_set(child_at.val, 1)
  aux.ox_unplaced_val.unsafe_set(child_at.val, 999.0)
  ensure_ox_slot(aux.ox_placed_epoch, aux.ox_placed_val, child_at.val)
  aux.ox_placed_epoch.unsafe_set(child_at.val, 1)
  aux.ox_placed_val.unsafe_set(child_at.val, 999.0)
  aux.ox_cache_epoch = 2147483647
  pad_sig.set(25.0)
  tree.pull()

  // Wrap-around must reset epochs to 1 and clear stale stamp=1 entries instead of colliding.
  tree.alone_marks_invalidate()
  assert_eq(aux.alone_epoch, 1)
  assert_eq(aux.alone_queued_epoch[child_at.val], 0)
  assert_eq(aux.layout_mark_epoch, 1)
  assert_eq(aux.layout_mark_seen[child_at.val], 0)

  tree.kids_seek_invalidate()
  assert_eq(aux.kids_seek_epoch, 1)
  assert_eq(aux.kids_seek_seen[child_at.val], 0)

  // ox_cache_epoch wraps 2147483647 -> 1, clearing poisoned epoch=1 stamps so we compute 25.0 (not 999.0).
  let ox_after = tree.estimate_origin_x_with_aux(aux, child_at.val)
  assert_eq(aux.ox_cache_epoch, 1)
  assert_eq(aux.ox_placed_epoch[child_at.val], 0)
  assert_eq(ox_after, 25.0)

  // Negative epoch sentinel also safely resets to 1 and clears stamps.
  aux.layout_mark_seen.unsafe_set(child_at.val, 1)
  aux.layout_mark_epoch = -1
  tree.layout_marks_invalidate()
  assert_eq(aux.layout_mark_epoch, 1)
  assert_eq(aux.layout_mark_seen[child_at.val], 0)

  tree.dispose()
}
