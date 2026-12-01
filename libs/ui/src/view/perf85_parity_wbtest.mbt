///|
test "perf85: Lent O(1) teardown handles index 0, middle, last, and single-element removals cleanly" {
  let key : Lent[Int] = Lent::new()
  let t = Tree::new(fn(_) { () })
  let vs : Array[View] = []
  for i in 0..<8 {
    let mut made = t.root()
    t.root().box(fn(v) {
      v.lends(key, i * 100) |> ignore
      made = v
    })
    |> ignore
    vs.push(made)
  }
  assert_eq(key.index.views.length(), 8)
  assert_eq(key.values.length(), 8)
  // Remove index 0 first (exercises i == 0 release_unused path).
  vs[0].let_go()
  assert_eq(key.index.views.length(), 7)
  assert_eq(vs[0].lent(key), None)
  for i in 1..<8 {
    assert_eq(vs[i].lent(key), Some(i * 100))
  }
  // Remove middle element (exercises O(1) overwrite-tail-with-index-0 path).
  vs[3].let_go()
  assert_eq(key.index.views.length(), 6)
  assert_eq(vs[3].lent(key), None)
  // Remove current last element.
  vs[7].let_go()
  assert_eq(key.index.views.length(), 5)
  assert_eq(vs[7].lent(key), None)
  for i in [1, 2, 4, 5, 6] {
    assert_eq(vs[i].lent(key), Some(i * 100))
  }
  // Remove remaining elements one by one down to 0 (exercises last == 0 shrink_to_fit).
  for i in [2, 1, 5, 4, 6] {
    vs[i].let_go()
  }
  assert_eq(key.index.views.length(), 0)
  assert_eq(key.values.length(), 0)
  assert_eq(key.index.idx_keys.length(), 0)
  t.dispose()
}

///|
test "perf85: paint_map_bits stays in sync with shown_bys, words_edges, and slot recycling" {
  let t = Tree::new(fn(_) { () })
  let edge_sig = @signals.signal((2.0, 0xFF0000FFL))
  let mut host = t.root()
  let mut child = t.root()
  t.root().box(fn(h) {
    host = h
    h.box(fn(c) {
      c.shown_by(h, fn(ht) { { dx: 0.0, dy: 0.0, dw: 0.0, dh: ht * 0.5, corners: None } }) |> ignore
      c.words_edge(By(fn() { edge_sig.get() })) |> ignore
      child = c
    })
    |> ignore
  })
  |> ignore
  t.laid_out(200.0)
  let cid = child.id()
  let flags = t.paint_flags_of(cid)
  assert_true((flags & PAINT_GROUND_DRAWN) != 0)
  assert_true((flags & PAINT_WORDS_EDGE) != 0)
  assert_eq(t.words_edge_of(cid), (2.0, 0xFF0000FFL))
  // Turn off words_edge reactively: bit and map both clear.
  edge_sig.set((0.0, 0L))
  t.laid_out(200.0)
  assert_true((t.paint_flags_of(cid) & PAINT_WORDS_EDGE) == 0)
  assert_eq(t.words_edge_of(cid), (0.0, 0L))
  // Turn back on, then dispose child and verify recycled slot starts clean.
  edge_sig.set((1.5, 0x00FF00FFL))
  t.laid_out(200.0)
  assert_true((t.paint_flags_of(cid) & PAINT_WORDS_EDGE) != 0)
  let old_at = cid.at
  child.let_go()
  let mut recycled = t.root()
  host.box(fn(v) { recycled = v }) |> ignore
  assert_eq(recycled.id().at, old_at)
  let rflags = t.paint_flags_of(recycled.id())
  assert_true((rflags & PAINT_GROUND_DRAWN) == 0)
  assert_true((rflags & PAINT_WORDS_EDGE) == 0)
  assert_eq(t.words_edge_of(recycled.id()), (0.0, 0L))
  t.dispose()
}

///|
test "perf85: View::drawn_until matches drawn_while and clock_to compacts drawn_marks in place" {
  let t = Tree::new(fn(_) { () })
  let mut v1 = t.root()
  let mut v2 = t.root()
  t.root().box(fn(v) { v1 = v }) |> ignore
  t.root().box(fn(v) { v2 = v }) |> ignore
  t.at(100.0)
  t.logic = 100.0
  assert_eq(v1.drawn_until(200.0), v1.drawn_while(fn(x) { x < 200.0 }))
  assert_eq(v1.drawn_until(100.0), v1.drawn_while(fn(x) { x < 100.0 }))
  assert_eq(v1.drawn_until(50.0), v1.drawn_while(fn(x) { x < 50.0 }))
  assert_eq(v1.drawn_until(200.0), 100.0)
  assert_eq(v1.drawn_until(100.0), @double.infinity)
  // Watch drawn_past on v1 and v2, then drop v1 and verify in-place compaction preserves v2 and prunes v1.
  let seen_v2 : Array[Bool] = []
  let stop1 = @signals.effect(fn() { ignore(v1.drawn_past(150.0)) })
  let stop2 = @signals.effect(fn() { seen_v2.push(v2.drawn_past(150.0)) })
  assert_eq(t.drawn_marks.length(), 2)
  assert_eq(seen_v2, [false])
  // Repeat read returns same mark without duplicating.
  assert_eq(v2.drawn_past(150.0), false)
  assert_eq(t.drawn_marks.length(), 2)
  v1.let_go()
  t.at(160.0)
  assert_eq(t.drawn_marks.length(), 1)
  assert_eq(seen_v2, [false, true])
  // Stop remaining watcher and advance clock: marks compact to empty.
  stop1()
  stop2()
  t.at(200.0)
  assert_eq(t.drawn_marks.length(), 0)
  t.dispose()
}
