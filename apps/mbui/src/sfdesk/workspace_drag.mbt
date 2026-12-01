// The row stays in the list as its key follows the pointer. Drop tests use the
// stationary rows so moving the key cannot change the destination under it.

///|
fn workspace_drag(
  row : @view.View,
  key : @view.View,
  src : Source,
  id : String,
  rows : Map[String, @view.View],
  viewport : @view.View,
  scroll : @view.Scroll,
  dragging : @signals.Signal[String],
) -> Unit {
  rows[id] = row
  let delta = @signals.signal((0.0, 0.0), same=fn(a, b) { a == b })
  let claimed = Ref((0.0, 0.0))
  let scroll_start = Ref(0.0)
  let start = Ref((0.0, 0.0))
  let inside = fn(node : @view.View, x : Double, y : Double) {
    let (l, t, w, h) = node.placed_window_now()
    x >= l && x < l + w && y >= t && y < t + h
  }
  key.offset(By(fn() {
    if dragging.get() != id {
      (0.0, 0.0)
    } else {
      let (dx, dy) = delta.get()
      (dx, dy + scroll.at(row.tree) - scroll_start.val)
    }
  }))
  .alpha(By(fn() { if dragging.get() == id { 0.6 } else { 1.0 } }))
  |> ignore
  row.stacked(By(fn() { if dragging.get() == id { 1 } else { 0 } }))
  |> ignore
  key.claims(fn(dx, dy) {
    if !@sf.pointer_rests() || (dx.abs() <= rail_slop && dy.abs() <= rail_slop) {
      return false
    }
    claimed.val = (dx, dy)
    true
  })
  .on_drag(fn(d) {
    match d.kind {
      Down => {
        dragging.set(id)
        scroll_start.val = scroll.at(row.tree)
        start.val = (d.wx - claimed.val.0, d.wy - claimed.val.1)
        delta.set(claimed.val)
      }
      Moved => {
        if scroll.goes() {
          let (_, top, _, height) = viewport.placed_window_now()
          let speed = if !inside(viewport, d.wx, d.wy) { 0.0 } else if d.wy < top + rail_sq_side / 2.0 {
            -0.25
          } else if d.wy > top + height - rail_sq_side / 2.0 { 0.25 } else { 0.0 }
          scroll.edge_toward(speed)
        }
        delta.set((d.wx - start.val.0, d.wy - start.val.1))
      }
      Up | Off => {
        scroll.edge_toward(0.0)
        delta.set((0.0, 0.0))
        dragging.set("")
        claimed.val = (0.0, 0.0)
        if d.kind == Up && inside(viewport, d.wx, d.wy) {
          for target, place in rows {
            if target != id && inside(place, d.wx, d.wy) {
              @sfbase.move_workspace(src, id, target)
              break
            }
          }
        }
      }
    }
  })
  .owns(fn() {
    match rows.get(id) {
      Some(v) if physical_equal(v, row) => rows.remove(id)
      _ => ()
    }
    if dragging.untracked() == id {
      dragging.set("")
      scroll.edge_toward(0.0)
    }
  })
  |> ignore
}
