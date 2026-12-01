// Perf-86 regression tests for `libs/ui/src/view`:
// - `Tree::hand_at_end` / `Tree::ways_end` zero-alloc max tracking across out-of-order removals.
// - `Tree::place_marked_at` scalar comparison parity and `zero_quad_d` reuse.
// - `View::bind` unchanged value `same` fast path without boxing `Some(v)`.
// - `Tree::paint_flags_of` parent slot walk and empty-map fast path.
// - `each_kept_settle` empty `put_by`/`wakes` guard parity.

///|
test "perf86: Tree::hand_at_end and ways_end track max across out-of-order ends" {
  let tree = Tree::new(fn(_) {  })
  assert_eq(tree.ways_end(), -1.0)
  let hand_at : Array[Double] = []
  tree.on_hand(fn(at) { hand_at.push(at) })
  // Settle initial layout before testing deferred hand_at_end scheduling.
  tree.frame(200.0, 200.0, now=0.0) |> ignore
  tree.hand_now()
  hand_at.clear()
  tree.hand_at_end(300.0)
  tree.hand_at_end(100.0)
  tree.hand_at_end(200.0)
  assert_eq(tree.ways_end(), 300.0)
  // Advancing past 100 and 200 keeps max at 300 and defers on_hand until all ways rest.
  tree.frame(200.0, 200.0, now=100.0) |> ignore
  tree.hand_now()
  assert_eq(tree.ways_end(), 300.0)
  assert_eq(hand_at, [])
  tree.frame(200.0, 200.0, now=200.0) |> ignore
  tree.hand_now()
  assert_eq(tree.ways_end(), 300.0)
  assert_eq(hand_at, [])
  // Advancing to 300 clears hand_ends and fires on_hand at 300.
  tree.frame(200.0, 200.0, now=300.0) |> ignore
  tree.hand_now()
  assert_eq(tree.ways_end(), -1.0)
  assert_eq(hand_at, [300.0])
  // New later end after idle works cleanly.
  tree.hand_at_end(500.0)
  tree.hand_at_end(400.0)
  assert_eq(tree.ways_end(), 500.0)
  tree.frame(200.0, 200.0, now=500.0) |> ignore
  tree.hand_now()
  assert_eq(tree.ways_end(), -1.0)
  assert_eq(hand_at, [300.0, 500.0])
  tree.dispose()
}

///|
test "perf86: View::bind same counter and place_marked_at zero_quad_d parity" {
  let s = @signals.signal(10.0)
  let node_at = Ref(-1)
  let tree = Tree::new(fn(root) {
    root.box(fn(b) {
      node_at.val = b.at
      b.width(Is(Some(100.0))).height(Is(Some(40.0))).alpha(By(fn() { if s.get() > 0.0 { 1.0 } else { 0.5 } })) |> ignore
    })
    |> ignore
  })
  tree.laid_out(200.0)
  let same0 = tree.work.same
  // Trigger binding with same output value (1.0) twice.
  s.set(20.0)
  tree.laid_out(200.0)
  assert_true(tree.work.same > same0)
  let n = tree.nodes[node_at.val]
  n.look.dx = 5.0
  tree.place_marked_at(node_at.val)
  assert_eq(n.drawn_off, (5.0, 0.0, 0.0, 0.0))
  n.look.dx = 0.0
  tree.place_marked_at(node_at.val)
  assert_eq(n.drawn_off, (0.0, 0.0, 0.0, 0.0))
  assert_true(physical_equal(n.drawn_off, zero_quad_d))
  tree.dispose()
}

///|
test "perf86: Tree::paint_flags_of preserves slot-chain root-stack and scroll-row detection" {
  let scroll = Scroll::new()
  let plain_id : Ref[NodeId] = Ref({ at: -1, gen: 0 })
  let over_id : Ref[NodeId] = Ref({ at: -1, gen: 0 })
  let row_id : Ref[NodeId] = Ref({ at: -1, gen: 0 })
  let tree = Tree::new(fn(root) {
    root.box(fn(r) {
      plain_id.val = r.id()
      r.scrolls(scroll, fn(s) {
        s.box(fn(row) { row_id.val = row.id() }) |> ignore
      })
      |> ignore
    })
    |> ignore
    root.box(fn(layer) {
      over_id.val = layer.id()
      layer.over_all(Is(true)) |> ignore
    })
    |> ignore
  })
  tree.laid_out(200.0)
  assert_eq(tree.paint_flags_of(plain_id.val) & PAINT_ROOT_STACK, 0)
  assert_true((tree.paint_flags_of(over_id.val) & PAINT_ROOT_STACK) != 0)
  assert_true((tree.paint_flags_of(row_id.val) & PAINT_RIDES_SCROLL) != 0)
  tree.dispose()
}

///|
test "perf86: View::each with keeps handles empty and non-empty put_by transitions identically" {
  let items : @signals.Signal[Array[Int]] = @signals.signal([1, 2, 3])
  let kept_keys : @signals.Signal[Array[Int]] = @signals.signal([2])
  let made : Array[Int] = []
  let tree = Tree::new(fn(root) {
    root.each(
      fn() { items.get() },
      fn(k) { k },
      keeps=fn() { kept_keys.get() },
      fn(row, _it) {
        made.push(row.at)
        row.height(Is(Some(20.0))) |> ignore
      },
    )
    |> ignore
  })
  tree.laid_out(200.0)
  assert_eq(made.length(), 3)
  // Reorder with empty put_by (hits empty guard in each_kept_settle).
  items.set([3, 2, 1])
  tree.laid_out(200.0)
  assert_eq(made.length(), 3)
  // Remove kept key 2 -> parked in put_by, then restore -> reused without remaking.
  items.set([3, 1])
  tree.laid_out(200.0)
  items.set([3, 2, 1])
  tree.laid_out(200.0)
  assert_eq(made.length(), 3)
  // Park again and drop from kept_keys -> retired cleanly.
  items.set([3, 1])
  tree.laid_out(200.0)
  kept_keys.set([])
  tree.laid_out(200.0)
  tree.dispose()
}
