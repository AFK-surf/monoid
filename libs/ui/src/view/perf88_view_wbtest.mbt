// Perf-88 parity tests for `libs/ui/src/view`:
// - Exact-range O(len) slot release helpers (`clear_props`, `remove_prop`, `clear_runs`, `truncate_runs`,
//   `remove_run`, `clear_bounds`, `compact_live_marked_bounds`) and `View::owns_while` teardown.
// - Single-pass zero-alloc `Tree::cycle_read` pruning dead/stale readers while reporting visible awake cycles.
// - `PAINT_MAP_STICKY`/`PAINT_MAP_SEC_STICKY`/`PAINT_MAP_REVEAL` bitmask and `node_paint_flags_fast`
//   parity against `Tree::paint_flags_of` across sticky, sticky_section, lifted (`over_all`), and scroll-held nodes.

///|
test "perf88: exact-range slot release helpers preserve order, length, and removals" {
  // props: remove middle, remove last, clear
  let ran : Array[Int] = []
  let props : Array[(Int, () -> Unit)] = [
    (1, fn() { ran.push(1) }),
    (2, fn() { ran.push(2) }),
    (3, fn() { ran.push(3) }),
  ]
  remove_prop(props, 1)
  assert_eq(props.length(), 2)
  assert_eq(props[0].0, 1)
  assert_eq(props[1].0, 3)
  remove_prop(props, 1)
  assert_eq(props.length(), 1)
  assert_eq(props[0].0, 1)
  clear_props(props)
  assert_eq(props.length(), 0)
  clear_props(props)
  assert_eq(props.length(), 0)

  // runs: remove_run, truncate_runs, clear_runs
  let runs : Array[() -> Unit] = [
    fn() { ran.push(10) },
    fn() { ran.push(20) },
    fn() { ran.push(30) },
    fn() { ran.push(40) },
  ]
  let popped = remove_run(runs, 1)
  popped()
  assert_eq(ran, [20])
  assert_eq(runs.length(), 3)
  truncate_runs(runs, 2)
  assert_eq(runs.length(), 2)
  runs[0]()
  runs[1]()
  assert_eq(ran, [20, 10, 30])
  clear_runs(runs)
  assert_eq(runs.length(), 0)

  // bounds: compact_live_marked_bounds + clear_bounds
  let mk_bound = fn(at : Int, live : Bool, marked : Bool) -> Bound {
    {
      at,
      moves_hits: false,
      may_draw: false,
      pointer_pass: 0,
      queued: false,
      marked,
      live,
      told_at: -1.0,
      by_clock: false,
      answered: false,
      moved: None,
      watch: None,
      run: fn() {  },
    }
  }
  let bs : Array[Bound] = [
    mk_bound(1, true, true),
    mk_bound(2, false, true),
    mk_bound(3, true, false),
    mk_bound(4, true, true),
    mk_bound(5, false, false),
  ]
  compact_live_marked_bounds(bs)
  assert_eq(bs.length(), 2)
  assert_eq(bs[0].at, 1)
  assert_eq(bs[1].at, 4)
  // Vacated slots [2..5) must hold `bound_gone` so no stale closures are retained past `length()`.
  for i in 2..<5 {
    assert_true(physical_equal(bs.unsafe_get(i), bound_gone), msg="compact vacated slot \{i}")
  }
  clear_bounds(bs)
  assert_eq(bs.length(), 0)
  for i in 0..<5 {
    assert_true(physical_equal(bs.unsafe_get(i), bound_gone), msg="clear vacated slot \{i}")
  }
}

///|
test "perf88: room_bindings_run clears vacated bindings_due slots to bound_gone" {
  let target_at = Ref(-1)
  let other_at = Ref(-1)
  let tree = Tree::new(fn(root) {
    root.box(fn(a) {
      target_at.val = a.at
      a.width(Is(Some(100.0))).height(Is(Some(40.0))) |> ignore
    })
    |> ignore
    root.box(fn(b) {
      other_at.val = b.at
      b.width(Is(Some(100.0))).height(Is(Some(40.0))) |> ignore
    })
    |> ignore
  })
  tree.laid_out(200.0)
  let ran : Array[Int] = []
  let mk_queued = fn(at : Int, tag : Int) -> Bound {
    {
      at,
      moves_hits: false,
      may_draw: false,
      pointer_pass: 0,
      queued: true,
      marked: false,
      live: true,
      told_at: -1.0,
      by_clock: false,
      answered: false,
      moved: None,
      watch: None,
      run: fn() { ran.push(tag) },
    }
  }
  tree.bindings_due.push(mk_queued(target_at.val, 1))
  tree.bindings_due.push(mk_queued(other_at.val, 2))
  tree.bindings_due.push(mk_queued(target_at.val, 3))
  tree.rooming = target_at.val
  tree.room_bindings_run()
  tree.rooming = -1
  assert_eq(ran, [1, 3])
  assert_eq(tree.bindings_due.length(), 1)
  assert_eq(tree.bindings_due[0].at, other_at.val)
  // Vacated slots [1, 2] past new length must hold `bound_gone`.
  assert_true(physical_equal(tree.bindings_due.unsafe_get(1), bound_gone))
  assert_true(physical_equal(tree.bindings_due.unsafe_get(2), bound_gone))
  clear_bounds(tree.bindings_due)
  tree.dispose()
}

///|
test "perf88: View::owns_while disarms mid-array drop cleanly and dispose runs only remaining drops" {
  let log : Array[String] = []
  let rel1 : Ref[() -> Unit] = Ref(fn() {  })
  let rel2 : Ref[() -> Unit] = Ref(fn() {  })
  let box_v : Ref[View?] = Ref(None)
  let tree = Tree::new(fn(root) {
    root.box(fn(b) {
      box_v.val = Some(b)
      rel1.val = b.owns_while(fn() { log.push("d1") })
      rel2.val = b.owns_while(fn() { log.push("d2") })
      b.owns_while(fn() { log.push("d3") }) |> ignore
    })
    |> ignore
  })
  tree.laid_out(200.0)
  assert_eq(box_v.val.unwrap().owned_count(), 3)
  assert_eq(log, [])
  // Disarm middle drop (d2) — removes from n.drops without running it; repeat disarm is a no-op.
  (rel2.val)()
  (rel2.val)()
  assert_eq(box_v.val.unwrap().owned_count(), 2)
  assert_eq(log, [])
  // Disarm first drop (d1).
  (rel1.val)()
  assert_eq(box_v.val.unwrap().owned_count(), 1)
  assert_eq(log, [])
  // Disposing the tree runs only remaining d3 (never runs disarmed d1/d2).
  tree.dispose()
  assert_eq(log, ["d3"])
}

///|
test "perf88: single-pass Tree::cycle_read tracks visible readers and prunes stale/dead entries" {
  let show_a = @signals.signal(true)
  let spin_b = @signals.signal(true)
  let tree = Tree::new(fn(root) {
    root.box(fn(box) {
      box.width(Is(Some(200.0))).height(Is(Some(200.0))) |> ignore
      box.each(at_once=true, fn() { if show_a.get() { [1] } else { [] } }, fn(k) { k }, fn(s, _) {
        s.width(Is(Some(20.0))).height(Is(Some(20.0))).turn(By(fn() { s.cycle(1000.0) }), drawn=true) |> ignore
      })
      |> ignore
      box.box(fn(s2) {
        s2
        .width(Is(Some(20.0)))
        .height(Is(Some(20.0)))
        .turn(By(fn() { if spin_b.get() { s2.cycle(1000.0) } else { 0.0 } }), drawn=true)
        |> ignore
      })
      |> ignore
    })
    |> ignore
  })
  tree.laid_out(200.0)
  assert_true(tree.cycle_read())
  // Remove reader A; B still cycles -> cycle_read stays true and A is pruned.
  show_a.set(false)
  tree.at(16.0)
  tree.laid_out(200.0)
  assert_true(tree.cycle_read())
  assert_eq(tree.cycle_readers_opt().map(fn(m) { m.length() }).unwrap_or(0), 1)
  // Stop B from reading cycle -> settled frame advances beat, cycle_read prunes B and returns false.
  spin_b.set(false)
  tree.at(32.0)
  tree.laid_out(200.0)
  assert_false(tree.cycle_read())
  tree.dispose()
}

///|
test "perf88: node_paint_flags_fast and PAINT_MAP_* match paint_flags_of across sticky, lifted, and scroll-held" {
  let scroll = Scroll::new()
  let sticky_id : Ref[NodeId] = Ref({ at: -1, gen: 0 })
  let lifted_id : Ref[NodeId] = Ref({ at: -1, gen: 0 })
  let root_lift_id : Ref[NodeId] = Ref({ at: -1, gen: 0 })
  let row_id : Ref[NodeId] = Ref({ at: -1, gen: 0 })
  let tree = Tree::new(fn(root) {
    root.box(fn(col) {
      col.width(Is(Some(300.0))).height(Is(Some(300.0))) |> ignore
      col.scrolls(scroll, fn(s) {
        s.box(fn(st) {
          sticky_id.val = st.id()
          st.width(Is(Some(280.0))).height(Is(Some(36.0))).sticky(Is(Some(0.0))) |> ignore
        })
        |> ignore
        s.box(fn(row) {
          row_id.val = row.id()
          row.width(Is(Some(280.0))).height(Is(Some(40.0))) |> ignore
          row.box(fn(lift) {
            lifted_id.val = lift.id()
            lift.width(Is(Some(40.0))).height(Is(Some(20.0))).over_all(Is(true)) |> ignore
          })
          |> ignore
        })
        |> ignore
      })
      |> ignore
    })
    |> ignore
    root.box(fn(rl) {
      root_lift_id.val = rl.id()
      rl.width(Is(Some(60.0))).height(Is(Some(30.0))).over_all(Is(true)) |> ignore
    })
    |> ignore
  })
  tree.laid_out(300.0)
  let aux = tree.perf_aux()
  assert_true((aux.paint_map_bits[sticky_id.val.at] & PAINT_MAP_STICKY) != 0)
  let row_bits = if row_id.val.at < aux.paint_map_bits.length() { aux.paint_map_bits[row_id.val.at] } else { 0 }
  assert_eq(row_bits & PAINT_MAP_STICKY, 0)
  let mismatches : Array[(Int, Int, Int)] = []
  let visited = Ref(0)
  tree.each_drawn_paint_ord(fn(_ord, pflags, c, _x, _y, _a, _s, _ux, _uy) {
    if c.id.at != 0 {
      let want = tree.paint_flags_of(c.id)
      if pflags != want {
        mismatches.push((c.id.at, pflags, want))
      }
      visited.val += 1
    }
    false
  })
  assert_eq(mismatches, [])
  assert_true(visited.val >= 6)
  assert_true((tree.paint_flags_of(row_id.val) & PAINT_RIDES_SCROLL) != 0)
  assert_true((tree.paint_flags_of(root_lift_id.val) & PAINT_ROOT_STACK) != 0)
  assert_eq(tree.paint_flags_of(lifted_id.val) & PAINT_RIDES_SCROLL, 0)
  tree.dispose()
}
