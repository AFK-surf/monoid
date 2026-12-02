// Perf-91 parity tests for `libs/ui/src/view/{perf_aux,view}.mbt`:
// - `PAINT_MAP_{MAGNIFIES,CUT_ACROSS,NOTCH,SHADOW_OUT,EDGE_DASHED}` bitmask set/clear/cleanup lifecycle
//   and exact parity on `Tree::{magnifies,cut_across,notch,shadow_outside,edge_dashed}_of`.
// - `node_paint_flags_fast` parity with `paint_flags_of` across `map_bits == 0 / != 0` and `flip_in`.

///|
test "perf91: PAINT_MAP_* side-map bits track edge_dashed, notch, shadow_outside, cut_across, and magnifies" {
  let dashed = @signals.signal(true)
  let notch = @signals.signal((2.0, 8.0, 4.0))
  let shadow_out = @signals.signal(true)
  let cut_across = @signals.signal(Some((4.0, 40.0)))
  let mag = @signals.signal(Some((10.0, 20.0, 1.5)))
  let show_target = @signals.signal(true)
  let target_id : Ref[NodeId] = Ref({ at: -1, gen: 0 })
  let plain_id : Ref[NodeId] = Ref({ at: -1, gen: 0 })
  let tree = Tree::new(fn(root) {
    root.show(fn() { show_target.get() }, fn(host) {
      host.box(fn(b) {
        target_id.val = b.id()
        b
        .width(Is(Some(80.0)))
        .height(Is(Some(40.0)))
        .edge_dashed(By(fn() { dashed.get() }))
        .notch(By(fn() { notch.get() }))
        .shadow_outside(By(fn() { shadow_out.get() }))
        .cut_across(By(fn() { cut_across.get() }))
        .magnifies(By(fn() { mag.get() }))
        |> ignore
      })
      |> ignore
    })
    |> ignore
    root.box(fn(p) {
      plain_id.val = p.id()
      p.width(Is(Some(80.0))).height(Is(Some(40.0))) |> ignore
    })
    |> ignore
  })
  tree.laid_out(200.0)
  let tid = target_id.val
  let pid = plain_id.val
  // Target has all 5 bits set and getters return live values; plain sibling has 0 bits and defaults.
  assert_true(tree.edge_dashed_of(tid))
  assert_eq(tree.notch_of(tid), (2.0, 8.0, 4.0))
  assert_true(tree.shadow_outside_of(tid))
  assert_eq(tree.cut_across_of(tid), Some((4.0, 40.0)))
  assert_eq(tree.magnifies_of(tid), Some((10.0, 20.0, 1.5)))
  assert_false(tree.edge_dashed_of(pid))
  assert_eq(tree.notch_of(pid), (0.0, 0.0, 0.0))
  assert_false(tree.shadow_outside_of(pid))
  assert_eq(tree.cut_across_of(pid), None)
  assert_eq(tree.magnifies_of(pid), None)
  assert_false(tree.paint_map_has(pid.at, PAINT_MAP_MAGNIFIES))
  assert_false(tree.paint_map_has(pid.at, PAINT_MAP_EDGE_DASHED))

  // Reactive toggle off clears both maps and paint_map_bits.
  dashed.set(false)
  notch.set((0.0, 0.0, 0.0))
  shadow_out.set(false)
  cut_across.set(None)
  mag.set(None)
  tree.laid_out(200.0)
  assert_false(tree.edge_dashed_of(tid))
  assert_eq(tree.notch_of(tid), (0.0, 0.0, 0.0))
  assert_false(tree.shadow_outside_of(tid))
  assert_eq(tree.cut_across_of(tid), None)
  assert_eq(tree.magnifies_of(tid), None)
  assert_false(tree.paint_map_has(tid.at, PAINT_MAP_EDGE_DASHED))
  assert_false(tree.paint_map_has(tid.at, PAINT_MAP_NOTCH))
  assert_false(tree.paint_map_has(tid.at, PAINT_MAP_SHADOW_OUT))
  assert_false(tree.paint_map_has(tid.at, PAINT_MAP_CUT_ACROSS))
  assert_false(tree.paint_map_has(tid.at, PAINT_MAP_MAGNIFIES))

  // Toggle back on then unmount via `show(false)` -> owns cleanup clears all 5 bits.
  dashed.set(true)
  notch.set((1.0, 6.0, 2.0))
  shadow_out.set(true)
  cut_across.set(Some((2.0, 20.0)))
  mag.set(Some((5.0, 6.0, 2.0)))
  tree.laid_out(200.0)
  assert_true(tree.paint_map_has(tid.at, PAINT_MAP_MAGNIFIES))
  show_target.set(false)
  tree.laid_out(200.0)
  assert_false(tree.paint_map_has(tid.at, PAINT_MAP_EDGE_DASHED))
  assert_false(tree.paint_map_has(tid.at, PAINT_MAP_NOTCH))
  assert_false(tree.paint_map_has(tid.at, PAINT_MAP_SHADOW_OUT))
  assert_false(tree.paint_map_has(tid.at, PAINT_MAP_CUT_ACROSS))
  assert_false(tree.paint_map_has(tid.at, PAINT_MAP_MAGNIFIES))
  assert_eq(tree.magnifies_of(tid), None)
  tree.dispose()
}

///|
test "perf91: node_paint_flags_fast matches paint_flags_of across flip_in signs and map_bits" {
  let tree = Tree::new(fn(root) {
    root.box(fn(b) {
      b.width(Is(Some(120.0))).height(Is(Some(40.0))).words_edge(Is((1.5, 0xFF0000FFL))) |> ignore
    })
    |> ignore
    root.box(fn(b) {
      b.width(Is(Some(120.0))).height(Is(Some(40.0))) |> ignore
    })
    |> ignore
  })
  tree.laid_out(200.0)
  let checked = Ref(0)
  let mismatches : Array[(Int, Int, Int)] = []
  tree.each_drawn_paint_ord(fn(_ord, pflags, c, _x, _y, _a, _s, _ux, _uy) {
    if c.id.at != 0 {
      let want = tree.paint_flags_of(c.id)
      if pflags != want {
        mismatches.push((c.id.at, pflags, want))
      }
      checked.val += 1
    }
    false
  })
  assert_eq(mismatches.length(), 0)
  assert_true(checked.val >= 2)
  tree.dispose()
}
