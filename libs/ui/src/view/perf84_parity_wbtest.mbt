///|
test "NodeId direct Hash::hash matches Map and Set semantics across at/gen pairs" {
  let m : Map[NodeId, Int] = Map([])
  let s : Set[NodeId] = Set([])
  for at in 0..<64 {
    for gen in 1..<5 {
      let id : NodeId = { at, gen }
      let v = at * 100 + gen
      m[id] = v
      s.insert(id)
    }
  }
  assert_eq(m.length(), 256)
  assert_eq(s.length(), 256)
  for at in 0..<64 {
    for gen in 1..<5 {
      let id : NodeId = { at, gen }
      assert_eq(m.get(id), Some(at * 100 + gen))
      assert_true(s.contains(id))
      assert_eq(m.get({ at, gen: gen + 10 }), None)
    }
  }
  m.remove({ at: 7, gen: 2 })
  assert_eq(m.get({ at: 7, gen: 2 }), None)
  assert_eq(m.get({ at: 7, gen: 3 }), Some(703))
}

///|
test "Lent flat index handles >4 lenders, updates, multi-tree at collisions, and swap-remove teardown" {
  let key : Lent[Int] = Lent::new()
  let t1 = Tree::new(fn(_) { () })
  let t2 = Tree::new(fn(_) { () })
  let nodes1 : Array[View] = []
  let mut cur = t1.root()
  // Build a chain of 10 nested lenders (>4 triggers flat open-addressed index).
  for i in 0..<10 {
    let mut made = cur
    cur.box(fn(v) {
      v.lends(key, i * 10) |> ignore
      made = v
    })
    |> ignore
    nodes1.push(made)
    cur = made
  }
  // Build a second tree with nodes sharing the exact same `at` indices to exercise collision sentinel `-2`.
  let nodes2 : Array[View] = []
  let mut cur2 = t2.root()
  for i in 0..<6 {
    let mut made = cur2
    cur2.box(fn(v) {
      v.lends(key, 1000 + i) |> ignore
      made = v
    })
    |> ignore
    nodes2.push(made)
    cur2 = made
  }
  // Verify self and ancestor lookups across both trees.
  for i in 0..<10 {
    assert_eq(nodes1[i].lent(key), Some(i * 10))
  }
  for i in 0..<6 {
    assert_eq(nodes2[i].lent(key), Some(1000 + i))
  }
  // Update an existing lender in place.
  nodes1[4].lends(key, 444) |> ignore
  assert_eq(nodes1[4].lent(key), Some(444))
  // Verify incremental insert reuses the existing flat index array when capacity suffices.
  let keys_before = key.index.idx_keys
  let mut extra = nodes1[9]
  nodes1[9].box(fn(v) {
    v.lends(key, 999) |> ignore
    extra = v
  })
  |> ignore
  assert_eq(extra.lent(key), Some(999))
  assert_true(physical_equal(key.index.idx_keys, keys_before))
  // Add a non-lending leaf under extra and verify nearest ancestor resolution.
  let mut leaf = extra
  extra.box(fn(v) { leaf = v }) |> ignore
  assert_eq(leaf.lent(key), Some(999))
  // Dispose middle subtree (nodes1[5]..nodes1[9] + extra + leaf) and verify remaining lenders + fallback.
  nodes1[5].let_go()
  assert_eq(leaf.lent(key), None)
  assert_eq(nodes1[4].lent(key), Some(444))
  assert_eq(nodes2[5].lent(key), Some(1005))
  // Dispose both trees completely so lenders drops to 0 and clears its index, then re-lend on a fresh tree.
  t1.dispose()
  t2.dispose()
  assert_eq(key.index.views.length(), 0)
  assert_eq(key.values.length(), 0)
  assert_eq(key.index.idx_keys.length(), 0)
  let t3 = Tree::new(fn(_) { () })
  let mut fresh = t3.root()
  t3.root().box(fn(v) {
    v.lends(key, 777) |> ignore
    fresh = v
  })
  |> ignore
  assert_eq(fresh.lent(key), Some(777))
  t3.dispose()
}

///|
test "Tree::structured_by consolidated state tracks changes, transitions, answering, and stop" {
  let t = Tree::new(fn(_) { () })
  let sig = @signals.signal(1)
  let seen : Array[Int] = []
  let stop = t.structured_by(fn() { sig.get() }, fn(v) { seen.push(v) }, at_start=true, draws=true)
  assert_eq(seen, [1])
  // Setting the same value does not re-trigger.
  sig.set(1)
  assert_eq(seen, [1])
  // Updating inside transition preserves transition scope and triggers once.
  transition(fn() { sig.set(2) })
  assert_eq(seen, [1, 2])
  // Updating inside answering settles cleanly.
  answering(fn() { sig.set(3) })
  assert_eq(seen, [1, 2, 3])
  // After stop, further updates do not run.
  stop()
  sig.set(4)
  assert_eq(seen, [1, 2, 3])
  t.dispose()
}
