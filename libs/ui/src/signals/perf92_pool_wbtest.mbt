// Perf-92 whitebox tests for intrusive `Link` free-list pooling and quarantine in `libs/ui/src/signals/system.mbt`:
// - Unlinked `Link`s are recycled cleanly with `dep`/`sub` reset to `pool_sentinel` and no stale graph edges.
// - Re-entrant `unlink` during any active Link traversal (`propagate`, `check_dirty`, `shallow_propagate`, `purge_deps`,
//   `trigger`, `HAS_CHILD_EFFECT` teardown) quarantines links with intact pointers until `link_walk_depth` returns to 0.
// - Pool length stays strictly bounded by `LINK_POOL_MAX` and quarantine drains empty on walk exit.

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
  assert_true(link_quarantine_buf.is_empty(), msg="quarantine buffer must drain on walk exit")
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
  assert_true(link_quarantine_buf.is_empty())
}

///|
test "perf92: re-entrant unlink inside computed update (check_dirty) stays sound" {
  let toggle = signal(true)
  let x = signal(1)
  let y = signal(100)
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
  assert_true(link_quarantine_buf.is_empty())
}

///|
test "perf92: link held by purge_deps is quarantined when on_unwatched stops host and spawns new effect" {
  let gate = signal(true)
  let s1 = signal(0)
  let s2 = signal(0)
  let o1 = signal(0)
  let o2 = signal(0)
  let stop1 : Ref[() -> Unit] = Ref(fn() {  })
  let stop3 : Ref[() -> Unit] = Ref(fn() {  })
  let runs3 = Ref(0)
  let made = Ref(false)
  s1.on_unwatched(fn() {
    if !made.val {
      made.val = true
      (stop1.val)()
      stop3.val = effect(fn() {
        o1.get() |> ignore
        o2.get() |> ignore
        runs3.val += 1
      })
    }
  })
  stop1.val = effect(fn() {
    if gate.get() {
      s1.get() |> ignore
      s2.get() |> ignore
    }
  })
  gate.set(false)
  assert_eq(runs3.val, 1)
  o2.set(1)
  assert_eq(runs3.val, 2)
  o1.set(1)
  assert_eq(runs3.val, 3)
  (stop3.val)()
  assert_eq(link_walk_depth.val, 0)
  assert_true(link_quarantine_buf.is_empty())
}

///|
test "perf92: purge_deps still purges trailing deps when on_unwatched disposes an intermediate sibling" {
  let gate = signal(true)
  let s1 = signal(0)
  let s3 = signal(0)
  let o1 = signal(0)
  let s3_unwatched = Ref(0)
  let stop_child : Ref[() -> Unit] = Ref(fn() {  })
  let stop_new : Ref[() -> Unit] = Ref(fn() {  })
  let new_runs = Ref(0)
  let fired = Ref(false)
  s3.on_unwatched(fn() { s3_unwatched.val += 1 })
  s1.on_unwatched(fn() {
    if !fired.val {
      fired.val = true
      // Dispose child effect whose Link sits between s1 and s3 in outer effect's deps, then allocate a new effect.
      (stop_child.val)()
      stop_new.val = effect(fn() {
        o1.get() |> ignore
        new_runs.val += 1
      })
    }
  })
  let stop_outer = effect(fn() {
    if gate.get() {
      s1.get() |> ignore
      stop_child.val = effect(fn() {  })
      s3.get() |> ignore
    }
  })
  gate.set(false)
  assert_eq(s3_unwatched.val, 1, msg="trailing dep s3 must still be unlinked after sibling child disposal")
  assert_eq(new_runs.val, 1)
  o1.set(1)
  assert_eq(new_runs.val, 2, msg="new effect allocated during purge_deps must keep its subscription")
  stop_outer()
  (stop_new.val)()
  assert_eq(link_walk_depth.val, 0)
  assert_true(link_quarantine_buf.is_empty())
}

///|
test "perf92: HAS_CHILD_EFFECT backward teardown quarantines sibling links during re-entrant cleanup" {
  let outer_tick = signal(0)
  let o1 = signal(0)
  let o2 = signal(0)
  let stop_c1 : Ref[() -> Unit] = Ref(fn() {  })
  let stop_new : Ref[() -> Unit] = Ref(fn() {  })
  let c1_cleaned = Ref(0)
  let new_runs = Ref(0)
  let spawned = Ref(false)
  let stop_outer = effect(fn() {
    let _ = outer_tick.get()
    stop_c1.val = effect_cleanup(fn() { fn() { c1_cleaned.val += 1 } })
    effect_cleanup(fn() {
      fn() {
        if !spawned.val {
          spawned.val = true
          // Dispose earlier sibling child effect while outer HAS_CHILD_EFFECT loop holds `prev`, then spawn new effect.
          (stop_c1.val)()
          stop_new.val = effect(fn() {
            o1.get() |> ignore
            o2.get() |> ignore
            new_runs.val += 1
          })
        }
      }
    })
    |> ignore
  })
  outer_tick.set(1)
  assert_eq(c1_cleaned.val, 1)
  assert_eq(new_runs.val, 1)
  o1.set(1)
  assert_eq(new_runs.val, 2)
  o2.set(1)
  assert_eq(new_runs.val, 3)
  stop_outer()
  (stop_new.val)()
  assert_eq(link_walk_depth.val, 0)
  assert_true(link_quarantine_buf.is_empty())
}

///|
test "perf92: trigger unlink loop quarantines links across on_unwatched re-entrancy" {
  let s1 = signal(0)
  let s2 = signal(0)
  let o1 = signal(0)
  let o2 = signal(0)
  let stop_new : Ref[() -> Unit] = Ref(fn() {  })
  let new_runs = Ref(0)
  let spawned = Ref(false)
  s1.on_unwatched(fn() {
    if !spawned.val {
      spawned.val = true
      stop_new.val = effect(fn() {
        o1.get() |> ignore
        o2.get() |> ignore
        new_runs.val += 1
      })
    }
  })
  trigger(fn() {
    s1.get() |> ignore
    s2.get() |> ignore
  })
  assert_eq(new_runs.val, 1)
  o1.set(1)
  assert_eq(new_runs.val, 2)
  o2.set(1)
  assert_eq(new_runs.val, 3)
  (stop_new.val)()
  assert_eq(link_walk_depth.val, 0)
  assert_true(link_quarantine_buf.is_empty())
}
