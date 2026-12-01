// Perf-87 parity tests for `libs/ui/src/view`:
// - `Tree::each_drawn_paint_ord` pflags parity against `Tree::paint_flags_of` across every `PAINT_*` flag,
//   including `PAINT_RIDES_SCROLL` via `PAINT_MAP_SCROLL_HELD`, slot chains, and root stack layers.
// - `Tree::transition_holds` index-loop parity (empty, nested, `transitions_only=true` vs `false`).

///|
test "perf87: Tree::each_drawn_paint_ord pflags match paint_flags_of across all PAINT_* flags" {
  let scroll = Scroll::new()
  let row_id : Ref[NodeId] = Ref({ at: -1, gen: 0 })
  let turn_id : Ref[NodeId] = Ref({ at: -1, gen: 0 })
  let fade_id : Ref[NodeId] = Ref({ at: -1, gen: 0 })
  let scrim_id : Ref[NodeId] = Ref({ at: -1, gen: 0 })
  let over_id : Ref[NodeId] = Ref({ at: -1, gen: 0 })
  let tree = Tree::new(fn(root) {
    root.box(fn(col) {
      col.width(Is(Some(300.0))).height(Is(Some(400.0))) |> ignore
      col.scrolls(scroll, fn(s) {
        s.box(fn(row) {
          row_id.val = row.id()
          row.width(Is(Some(280.0))).height(Is(Some(40.0))) |> ignore
          row.box(fn(t) {
            turn_id.val = t.id()
            t.width(Is(Some(20.0))).height(Is(Some(20.0))).turn(Is(0.5)) |> ignore
          })
          |> ignore
          row.box(fn(f) {
            fade_id.val = f.id()
            f.width(Is(Some(20.0))).height(Is(Some(20.0))).fades(Is((0.0, 8.0, 0.0, 0.0))) |> ignore
          })
          |> ignore
        })
        |> ignore
      })
      |> ignore
      col.box(fn(ov) {
        scrim_id.val = ov.id()
        ov.width(Is(Some(50.0))).height(Is(Some(20.0))).over_scrim(Is(true)) |> ignore
      })
      |> ignore
    })
    |> ignore
    root.box(fn(layer) {
      over_id.val = layer.id()
      layer.width(Is(Some(100.0))).height(Is(Some(100.0))).over_all(Is(true)) |> ignore
    })
    |> ignore
  })
  tree.laid_out(300.0)
  let visited = Ref(0)
  let mismatches : Array[(Int, Int, Int)] = []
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
  assert_eq(tree.paint_flags_of(turn_id.val) & PAINT_RIDES_SCROLL, 0)
  assert_eq(tree.paint_flags_of(scrim_id.val) & PAINT_RIDES_SCROLL, 0)
  assert_eq(tree.paint_flags_of(over_id.val) & PAINT_RIDES_SCROLL, 0)
  assert_true((tree.paint_flags_of(turn_id.val) & PAINT_TURN) != 0)
  assert_true((tree.paint_flags_of(fade_id.val) & PAINT_FADES_OR_SOFT) != 0)
  assert_true((tree.paint_flags_of(scrim_id.val) & PAINT_OVER_SCRIM) != 0)
  assert_true((tree.paint_flags_of(over_id.val) & PAINT_ROOT_STACK) != 0)
  tree.dispose()
}

///|
test "perf87: Tree::transition_holds respects ancestor scope and transitions_only boundary" {
  let outer_at = Ref(-1)
  let inner_at = Ref(-1)
  let isolated_at = Ref(-1)
  let child_in_iso_at = Ref(-1)
  let other_at = Ref(-1)
  let tree = Tree::new(fn(root) {
    root.box(fn(outer) {
      outer_at.val = outer.at
      outer.width(Is(Some(200.0))).height(Is(Some(100.0))) |> ignore
      outer.box(fn(inner) {
        inner_at.val = inner.at
        inner.width(Is(Some(100.0))).height(Is(Some(40.0))) |> ignore
      })
      |> ignore
      outer.box(fn(iso) {
        isolated_at.val = iso.at
        iso.transitions_only().width(Is(Some(100.0))).height(Is(Some(40.0))) |> ignore
        iso.box(fn(ch) {
          child_in_iso_at.val = ch.at
          ch.width(Is(Some(50.0))).height(Is(Some(20.0))) |> ignore
        })
        |> ignore
      })
      |> ignore
    })
    |> ignore
    root.box(fn(o) {
      other_at.val = o.at
      o.width(Is(Some(200.0))).height(Is(Some(100.0))) |> ignore
    })
    |> ignore
  })
  tree.laid_out(300.0)
  assert_false(tree.transition_holds(inner_at.val))
  assert_false(tree.transition_holds(child_in_iso_at.val))
  // Active scope on `outer` reaches `inner` and `outer`, stops at `transitions_only` boundary `iso`, misses `other`.
  transition_depth.val += 1
  transition_scopes.push(outer_at.val)
  assert_true(tree.transition_holds(outer_at.val))
  assert_true(tree.transition_holds(inner_at.val))
  assert_false(tree.transition_holds(isolated_at.val))
  assert_false(tree.transition_holds(child_in_iso_at.val))
  assert_false(tree.transition_holds(other_at.val))
  // Scope directly on `iso` reaches `iso` and `child_in_iso_at`.
  transition_scopes.push(isolated_at.val)
  assert_true(tree.transition_holds(isolated_at.val))
  assert_true(tree.transition_holds(child_in_iso_at.val))
  transition_scopes.pop() |> ignore
  transition_scopes.pop() |> ignore
  transition_depth.val -= 1
  // Global scope (-1) in transition_held reaches every node.
  let prev_held = transition_held.val
  transition_held.val = [-1]
  assert_true(tree.transition_holds(child_in_iso_at.val))
  assert_true(tree.transition_holds(other_at.val))
  transition_held.val = prev_held
  tree.dispose()
}
