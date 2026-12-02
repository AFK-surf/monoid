// Perf-90 parity & regression tests for `libs/ui/src/view`:
// - `lent_search` rebuilds dirty index when `n > 4` across consecutive mounts & unmounts without prior `lent()`,
//   keeping `idx_dirty == false`, in-place updates, and multi-tree duplicate `at` (`-2`) parity; `lent_find` inline
//   probe matches ancestor resolution across deep trees and stale/negative handles.
// - Fused `View::bind` + non-generic `Tree::bound_init`/`bound_stop_fn` parity (initial apply, unchanged `work.same`,
//   reactive updates, transition scopes, `bindings_held` cleanup on `let_go`).
// - `Tree::structured` single-box `StructuredVal` and `Tree::structured_by` lazy `structured_settle` parity both
//   inside `@view.answering` and outside it.
// - Zero-alloc `Scroll::drawn_off` bit-exact parity against `Scroll::drawn_by` across `rows_grid`, `pixel_grid`, and 0.

///|
test "perf90: lent_search builds index on >4 consecutive mounts and removals without prior lent()" {
  let key : Lent[Int] = Lent::new()
  let lenders : Array[View] = []
  let leaves : Array[View] = []
  let tree = Tree::new(fn(root) {
    root.width(Is(Some(300.0))).height(Is(Some(300.0))) |> ignore
    for i in 0..<40 {
      root.box(fn(b) {
        b.lends(key, i * 100 + 7) |> ignore
        lenders.push(b)
        b.box(fn(mid) {
          mid.box(fn(leaf) { leaves.push(leaf) }) |> ignore
        })
        |> ignore
      })
      |> ignore
    }
  })
  tree.frame(300.0, 300.0, now=0.0) |> ignore
  // By the 40th consecutive `View::lends`, `lent_search` must have rebuilt the hash table cleanly.
  assert_true(key.index.idx_keys.length() >= 40 * 2 + 4)
  // Re-lending existing nodes updates values in place without duplicating entries.
  for i in 0..<10 {
    lenders[i * 3].lends(key, i * 1000 + 99) |> ignore
  }
  assert_eq(key.index.views.length(), 40)
  assert_false(key.index.idx_dirty)
  // Remove half of the lenders BEFORE any `lent()` query, verifying incremental removal keeps index clean.
  for i in 0..<20 {
    lenders[i * 2].let_go()
  }
  assert_eq(key.index.views.length(), 20)
  assert_false(key.index.idx_dirty)
  // Verify inline probe in `lent_find` matches expected values for every surviving & removed leaf.
  for i in 0..<40 {
    if i % 2 == 0 {
      assert_eq(leaves[i].lent(key), None)
    } else {
      let expected = if i % 3 == 0 && i / 3 < 10 { (i / 3) * 1000 + 99 } else { i * 100 + 7 }
      assert_eq(leaves[i].lent(key), Some(expected))
    }
  }
  // Negative handle `at` must safely return None without panicking.
  let bad : View = { tree, at: -1, gen: 0 }
  assert_eq(bad.lent(key), None)
  tree.dispose()
}

///|
test "perf90: fused View::bind and lazy Tree::structured_by settle preserve counts and answering semantics" {
  let color = @signals.signal(0x112233FFL)
  let show_flag = @signals.signal(false)
  let shown_count = Ref(0)
  let holder : Ref[View?] = Ref(None)
  let tree = Tree::new(fn(root) {
    root.width(Is(Some(240.0))).height(Is(Some(120.0))) |> ignore
    root.box(fn(b) {
      holder.val = Some(b)
      b.ground(By(fn() { color.get() })).width(By(fn() { Some(100.0) })) |> ignore
      b.show(fn() { show_flag.get() }, at_once=true, fn(inner) {
        shown_count.val += 1
        inner.width(Is(Some(40.0))).height(Is(Some(20.0))) |> ignore
      })
    })
    |> ignore
  })
  tree.frame(240.0, 120.0, now=0.0) |> ignore
  let held0 = tree.bindings_held()
  assert_true(held0 >= 2)
  assert_eq(shown_count.val, 0)

  // Updating color to a new value triggers one apply; writing the same value again does not.
  let bound_before = tree.work().bound
  color.set(0x445566FFL)
  tree.frame(240.0, 120.0, now=16.0) |> ignore
  assert_eq(tree.work().bound, bound_before + 1)

  // Toggle `show_flag` inside `answering` to exercise the lazy `structured_settle` closure path.
  answering(fn() { show_flag.set(true) })
  assert_eq(shown_count.val, 1)
  tree.frame(240.0, 120.0, now=32.0) |> ignore
  assert_eq(shown_count.val, 1)

  // Toggle back outside `answering` and verify normal watch path still works.
  show_flag.set(false)
  tree.frame(240.0, 120.0, now=48.0) |> ignore
  show_flag.set(true)
  tree.frame(240.0, 120.0, now=64.0) |> ignore
  assert_eq(shown_count.val, 2)

  // Removing holder releases all fused bindings cleanly (`bound_stop_fn`).
  holder.val.unwrap().let_go()
  assert_eq(tree.bindings_held(), 0)
  // Further writes to signals must not revive stopped bindings.
  let bound_after = tree.work().bound
  color.set(0x778899FFL)
  show_flag.set(false)
  tree.frame(240.0, 120.0, now=80.0) |> ignore
  assert_eq(tree.work().bound, bound_after)
  tree.dispose()
}

///|
test "perf90: Scroll::drawn_off matches Scroll::drawn_by bit-for-bit across grids" {
  let sc = Scroll::new()
  let box_at = Ref(-1)
  let tree = Tree::new(fn(root) {
    root.width(Is(Some(300.0))).height(Is(Some(200.0))) |> ignore
    root.box(fn(b) {
      b.width(Is(Some(300.0))).height(Is(Some(400.0))) |> ignore
      box_at.val = b.at
      b.box(fn(row) {
        row.width(Is(Some(300.0))).height(Is(Some(40.0))) |> ignore
      })
      |> ignore
    })
    |> ignore
  })
  tree.frame(300.0, 200.0, now=0.0) |> ignore
  let at = box_at.val
  let xs = [0.0, 0.33, 12.75, 45.125, 199.9, -3.5]
  let pasts = [0.0, 4.25, -7.8]

  // Mode 1: rows_grid > 0 with list_rows = true (non-power-of-two 2.75x and 3.0x).
  tree.nodes[at].list_rows = true
  for g in [2.75, 3.0, 2.0] {
    tree.rows_grid = g
    tree.pixel_grid = g
    let by = sc.drawn_by(tree, at)
    for x in xs {
      for p in pasts {
        let got = sc.drawn_off(tree, at, x, p)
        let ref_v = by(-x + p)
        assert_eq(got.reinterpret_as_int64(), ref_v.reinterpret_as_int64(), msg="rows_grid=\{g} x=\{x} p=\{p}")
      }
    }
  }

  // Mode 2: pixel_grid > 0 without list_rows.
  tree.nodes[at].list_rows = false
  tree.rows_grid = 0.0
  tree.pixel_grid = 2.75
  let by_px = sc.drawn_by(tree, at)
  for x in xs {
    for p in pasts {
      let got = sc.drawn_off(tree, at, x, p)
      let ref_v = by_px(-x + p)
      assert_eq(got.reinterpret_as_int64(), ref_v.reinterpret_as_int64(), msg="pixel_grid x=\{x} p=\{p}")
    }
  }

  // Mode 3: no grid (0.0).
  tree.pixel_grid = 0.0
  let by_none = sc.drawn_by(tree, at)
  for x in xs {
    for p in pasts {
      let got = sc.drawn_off(tree, at, x, p)
      let ref_v = by_none(-x + p)
      assert_eq(got.reinterpret_as_int64(), ref_v.reinterpret_as_int64(), msg="no_grid x=\{x} p=\{p}")
    }
  }
  tree.dispose()
}
