// Perf-92 whitebox tests for intrusive `Link` free-list pooling in `libs/ui/src/signals/system.mbt`:
// - Unlinked `Link`s are recycled cleanly with `dep`/`sub` reset to `pool_sentinel` and no stale graph edges.
// - Re-entrant `unlink` during active `check_dirty` / `propagate` (`link_walk_depth > 0`) skips pooling so live
//   traversal frames never observe recycled links.
// - Pool length stays strictly bounded by `LINK_POOL_MAX`.

///|
test "perf92: intrusive Link pool reuses unlinked edges without corrupting reactive graph" {
  let a = signal(1)
  let b = signal(10)
  let hits = Ref(0)
  let last = Ref(0)
  // Build and dispose 200 short-lived watches to populate and reuse the Link pool.
  for i in 0..<200 {
    let w = watch(fn() { hits.val = hits.val + 1 })
    let v = w.read(fn() { a.get() + b.get() })
    last.val = v + i
    w.stop()
  }
  assert_true(link_pool_len.val > 0, msg="expected unlinked Links to enter intrusive pool")
  assert_true(link_pool_len.val <= LINK_POOL_MAX, msg="pool size must respect LINK_POOL_MAX")
  assert_eq(link_walk_depth.val, 0, msg="link_walk_depth must be balanced at 0")
  // Verify pooled links work identically for live propagation and diamond computeds.
  let c = computed(fn(_) { a.get() * 2 })
  let d = computed(fn(_) { c.get() + b.get() })
  let seen : Array[Int] = []
  let w2 = watch(fn() { seen.push(d.get()) })
  assert_eq(w2.read(fn() { d.get() }), 12)
  a.set(3)
  assert_eq(seen, [16])
  assert_eq(w2.read(fn() { d.get() }), 16)
  b.set(20)
  assert_eq(seen, [16, 26])
  w2.stop()
  assert_eq(link_walk_depth.val, 0)
}

///|
test "perf92: re-entrant unlink inside computed update (check_dirty) stays sound" {
  let toggle = signal(true)
  let x = signal(1)
  let y = signal(100)
  // Computed switches its dependency during `check_dirty` -> `update_computed` -> `purge_deps` -> `unlink`
  // while `link_walk_depth > 0`.
  let c = computed(fn(_) {
    if toggle.get() {
      x.get()
    } else {
      y.get()
    }
  })
  let out = Ref(0)
  let w = watch(fn() { out.val = c.get() })
  assert_eq(w.read(fn() { c.get() }), 1)
  toggle.set(false)
  assert_eq(out.val, 100)
  assert_eq(w.read(fn() { c.get() }), 100)
  // Old dependency `x` must no longer notify `w`.
  x.set(999)
  assert_eq(out.val, 100)
  // New dependency `y` must notify `w`.
  y.set(200)
  assert_eq(out.val, 200)
  w.stop()
  assert_eq(link_walk_depth.val, 0)
}
