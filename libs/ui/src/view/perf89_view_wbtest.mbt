// Perf-89 parity & regression tests for `libs/ui/src/view`:
// - `lent_remove_view` O(1) linear-probing backward-shift deletion and swap-index update,
//   including head/mid/tail removals, hash-cluster wraparound, interleaved add/remove/find,
//   and multi-tree duplicate `at` (`-2`) fallback.
// - `@signals.rest_opt` zero-alloc fast path and `Tree::rest_subtree_dfs` skipping empty
//   scopes while preserving `sig_bits` across double-rest and `covered -> deep -> wake`.
// - `Tree::order_holders` stamp memoization across deep newly-built subtrees, detached
//   subtrees, root (`0`), and > 4 distinct holders.

///|
test "perf89: lent_remove_view maintains open-addressed index incrementally across interleaved add/remove" {
  let key : Lent[Int] = Lent::new()
  let lenders : Array[View] = []
  let children : Array[View] = []
  let tree = Tree::new(fn(root) {
    root.width(Is(Some(300.0))).height(Is(Some(300.0))) |> ignore
    for i in 0..<24 {
      root.box(fn(b) {
        b.lends(key, i * 10 + 1) |> ignore
        lenders.push(b)
        b.box(fn(c) { children.push(c) }) |> ignore
      })
      |> ignore
    }
  })
  tree.frame(300.0, 300.0, now=0.0) |> ignore

  // Trigger index build via `lent_find`.
  for i in 0..<24 {
    assert_eq(children[i].lent(key), Some(i * 10 + 1))
  }
  assert_false(key.index.idx_dirty, msg="index should be clean after initial build")
  assert_true(key.index.idx_keys.length() >= 24 * 2 + 4)

  // Remove head (index 0), middle, and tail lenders one by one; verify `idx_dirty` stays false
  // and every remaining & removed lender resolves identically.
  let gone : Array[Bool] = Array::make(24, false)
  let drop_order = [0, 12, 23, 5, 1, 18, 7, 22, 3, 15, 0, 11, 19, 2, 14]
  for idx in drop_order {
    if gone[idx] {
      continue
    }
    lenders[idx].let_go()
    gone[idx] = true
    assert_false(key.index.idx_dirty, msg="single-tree removal must stay incremental without dirtying index")
    for j in 0..<24 {
      if gone[j] {
        assert_eq(lenders[j].lent(key), None)
        assert_eq(children[j].lent(key), None)
      } else {
        assert_eq(lenders[j].lent(key), Some(j * 10 + 1))
        assert_eq(children[j].lent(key), Some(j * 10 + 1))
      }
    }
  }

  // Interleave fresh lends while index is clean and remove all remaining lenders down to empty.
  let extra_lenders : Array[View] = []
  let extra_children : Array[View] = []
  for i in 0..<8 {
    let parent = lenders[4]
    parent.box(fn(b) {
      b.lends(key, 1000 + i) |> ignore
      extra_lenders.push(b)
      b.box(fn(c) { extra_children.push(c) }) |> ignore
    })
    |> ignore
  }
  for i in 0..<8 {
    assert_eq(extra_children[i].lent(key), Some(1000 + i))
  }
  for i in 0..<24 {
    if !gone[i] {
      lenders[i].let_go()
      gone[i] = true
    }
  }
  assert_eq(key.index.views.length(), 0)
  assert_eq(key.index.idx_keys.length(), 0)
  assert_false(key.index.idx_dirty)
  tree.dispose()
}

///|
test "perf89: lent_remove_view handles multi-tree duplicate node indices (-2 sentinel) safely" {
  let key : Lent[String] = Lent::new()
  let a_lenders : Array[View] = []
  let b_lenders : Array[View] = []
  let t1 = Tree::new(fn(root) {
    for i in 0..<8 {
      root.box(fn(b) {
        b.lends(key, "t1-\{i}") |> ignore
        a_lenders.push(b)
      })
      |> ignore
    }
  })
  let t2 = Tree::new(fn(root) {
    for i in 0..<8 {
      root.box(fn(b) {
        b.lends(key, "t2-\{i}") |> ignore
        b_lenders.push(b)
      })
      |> ignore
    }
  })
  // Both trees share node indices 1..8, so all index slots collide as `-2`.
  for i in 0..<8 {
    assert_eq(a_lenders[i].lent(key), Some("t1-\{i}"))
    assert_eq(b_lenders[i].lent(key), Some("t2-\{i}"))
  }
  assert_false(key.index.idx_dirty)

  // Removing a duplicate-`at` entry falls back cleanly to `idx_dirty = true`, and subsequent lookup rebuilds accurately.
  a_lenders[2].let_go()
  assert_true(key.index.idx_dirty)
  assert_eq(a_lenders[2].lent(key), None)
  assert_eq(b_lenders[2].lent(key), Some("t2-2"))
  for i in 0..<8 {
    if i != 2 {
      assert_eq(a_lenders[i].lent(key), Some("t1-\{i}"))
    }
    assert_eq(b_lenders[i].lent(key), Some("t2-\{i}"))
  }
  t1.dispose()
  t2.dispose()
  assert_eq(key.index.views.length(), 0)
}

///|
test "perf89: rest_opt skips empty scopes and preserves sig_bits across double-rest and covered->deep" {
  let empty_scope = @signals.scope_new()
  assert_true(@signals.rest_opt(empty_scope) is None, msg="empty scope must return None without allocating")
  @signals.scope_stop(empty_scope)

  let sig = @signals.signal(1, same=fn(a, b) { a == b })
  let root_box = Ref((None : View?))
  let plain_box = Ref((None : View?))
  let bound_box = Ref((None : View?))
  let tree = Tree::new(fn(root) {
    root.width(Is(Some(200.0))).height(Is(Some(200.0))) |> ignore
    root.box(fn(holder) {
      root_box.val = Some(holder)
      // Plain node with an owner scope holding only an owns cleanup (zero reactive watches).
      holder.box(fn(plain) {
        plain.owns(fn() {  }) |> ignore
        plain_box.val = Some(plain)
      })
      |> ignore
      // Bound node with a live reactive watch.
      holder.box(fn(bound) {
        bound.words(By(fn() { "v=\{sig.get()}" })) |> ignore
        bound_box.val = Some(bound)
      })
      |> ignore
    })
    |> ignore
  })
  tree.frame(200.0, 200.0, now=0.0) |> ignore
  let holder = root_box.val.unwrap()
  let plain = plain_box.val.unwrap()
  let bound = bound_box.val.unwrap()

  // First rest (covered, freeze_bindings=true): plain node must not populate `signal_wakes`.
  let wake1 = tree.rest_begin(holder.at, drop_holds=false, freeze_bindings=true)
  let book = tree.rest_book_opt().unwrap()
  assert_true(book.signal_wakes.get(plain.at) is None, msg="watch-less scope must not insert into signal_wakes")
  assert_true(book.signal_wakes.get(bound.at) is Some(_), msg="watched node must register wake closure")

  // Second overlapping rest (covered -> deep upgrade) where `rest_opt` returns None for already-resting watches.
  let wake2 = tree.rest_begin(holder.at, drop_holds=true, freeze_bindings=true)
  sig.set(2)
  tree.frame(200.0, 200.0, now=16.0) |> ignore
  assert_eq(tree.nodes[bound.at].look.words, "v=1", msg="bound node stays frozen while doubly resting")

  // Release first rest first, then second rest: second rest MUST still wake `bound` via preserved `sig_bits`.
  wake1()
  tree.frame(200.0, 200.0, now=32.0) |> ignore
  assert_eq(tree.nodes[bound.at].look.words, "v=1", msg="still resting until last rest ends")
  wake2()
  tree.frame(200.0, 200.0, now=48.0) |> ignore
  assert_eq(tree.nodes[bound.at].look.words, "v=2", msg="final wake must restore reactive binding")

  sig.set(3)
  tree.frame(200.0, 200.0, now=64.0) |> ignore
  assert_eq(tree.nodes[bound.at].look.words, "v=3", msg="binding remains active after wake")
  tree.dispose()
}

///|
test "perf89: order_holders stamp memoization matches reference on deep unordered subtrees and edge cases" {
  let holders : Array[Int] = []
  let deep_nodes : Array[Int] = []
  let tree = Tree::new(fn(root) {
    root.width(Is(Some(300.0))).height(Is(Some(300.0))) |> ignore
    for _ in 0..<5 {
      root.box(fn(h) { holders.push(h.at) }) |> ignore
    }
  })
  tree.frame(300.0, 300.0, now=0.0) |> ignore

  // Build a deep chain under holders[1] and push every new node (all with `order_of == -1`) into `order_in`.
  let mut cur = tree.handle(holders[1])
  for _ in 0..<20 {
    let next_ref = Ref(cur)
    cur.box(fn(c) {
      deep_nodes.push(c.at)
      next_ref.val = c
    })
    |> ignore
    cur = next_ref.val
  }
  tree.order_in.clear()
  for idx in deep_nodes {
    tree.order_in.push(idx)
  }
  tree.order_in.push(holders[3])
  tree.order_in.push(deep_nodes[deep_nodes.length() - 1])
  match tree.order_holders() {
    Some(hs) => {
      assert_eq(hs.length(), 2)
      assert_eq(hs[0], holders[3])
      assert_eq(hs[1], holders[1])
    }
    None => assert_true(false, msg="expected 2 distinct holders")
  }

  // Adding root (0) must return None.
  tree.order_in.push(0)
  assert_true(tree.order_holders() is None, msg="root in order_in must force full reorder")

  // > 4 distinct holders must return None.
  tree.order_in.clear()
  for h in holders {
    tree.order_in.push(h)
  }
  assert_true(tree.order_holders() is None, msg="5 distinct holders must return None")
  tree.dispose()
}

///|
test "perf89: lent_delete_slot and lent_update_slot preserve wraparound collision clusters" {
  // With cap=16 (mask=15) and multiplier 0x9e3779b1 (=== 1 mod 16), home(k) == k & 15.
  // Cluster across wraparound boundary [15 -> 0 -> 1 -> 2]:
  //   slot 15: key 15 (home 15), val 0
  //   slot  0: key 31 (home 15), val 1
  //   slot  1: key  1 (home  1), val 2  (must stay pinned at its home slot 1!)
  //   slot  2: key 47 (home 15), val 3  (must jump over slot 1 into slot 0 when 15 is deleted!)
  let keys = FixedArray::make(16, -1)
  let vals = FixedArray::make(16, -1)
  lent_insert_slot(keys, vals, 15, 0)
  lent_insert_slot(keys, vals, 31, 1)
  lent_insert_slot(keys, vals, 1, 2)
  lent_insert_slot(keys, vals, 47, 3)
  assert_eq(keys[15], 15)
  assert_eq(keys[0], 31)
  assert_eq(keys[1], 1)
  assert_eq(keys[2], 47)

  assert_true(lent_delete_slot(keys, vals, 15))
  // Key 31 shifts 0 -> 15, key 1 stays at home slot 1, key 47 jumps 2 -> 0, slot 2 becomes empty (-1).
  assert_eq(keys[15], 31)
  assert_eq(vals[15], 1)
  assert_eq(keys[0], 47)
  assert_eq(vals[0], 3)
  assert_eq(keys[1], 1)
  assert_eq(vals[1], 2)
  assert_eq(keys[2], -1)
  assert_eq(vals[2], -1)

  assert_eq(lent_index_get(keys, vals, 15), -1)
  assert_eq(lent_index_get(keys, vals, 31), 1)
  assert_eq(lent_index_get(keys, vals, 1), 2)
  assert_eq(lent_index_get(keys, vals, 47), 3)

  // Update swapped index on wrapped key 47 (3 -> 0) and verify duplicate `-2` handling.
  assert_true(lent_update_slot(keys, vals, 47, 3, 0))
  assert_eq(lent_index_get(keys, vals, 47), 0)
  lent_insert_slot(keys, vals, 31, 9) // marks key 31 as duplicate `-2`
  assert_eq(lent_index_get(keys, vals, 31), -2)
  assert_true(lent_update_slot(keys, vals, 31, 9, 4)) // `-2` remains valid `-2`
  assert_eq(lent_index_get(keys, vals, 31), -2)
  assert_false(lent_delete_slot(keys, vals, 31)) // `-2` deletion falls back cleanly
}

