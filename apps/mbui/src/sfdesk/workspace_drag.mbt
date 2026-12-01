// The row stays in the list as its key follows the pointer. Drop tests use the
// stationary rows so moving the key cannot change the destination under it.

///|
fn workspace_drag(
  row : @view.View,
  key : @view.View,
  src : Source,
  id : String,
  rows : Map[String, @view.View],
  add : @view.View,
  viewport : @view.View,
  scroll : @view.Scroll,
  dragging : @signals.Signal[String],
  over_hide : @signals.Signal[Bool],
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
  let over_add = fn(x : Double, y : Double) {
    inside(viewport, x, y) && inside(add, x, y) && @sfbase.workspace_in_view(src).1.length() > 1
  }
  key.offset(By(fn() {
    let (dx, dy) = delta.get()
    if dx == 0.0 && dy == 0.0 { (0.0, 0.0) } else { (dx, dy + scroll.at(row.tree) - scroll_start.val) }
  }))
  .alpha(By(fn() { if delta.get() == (0.0, 0.0) { 1.0 } else if over_hide.get() { 0.15 } else { 0.6 } }))
  |> ignore
  row.stacked(By(fn() { if delta.get() == (0.0, 0.0) { 0 } else { 1 } }))
  .claims(fn(dx, dy) {
    if dx.abs() <= rail_slop && dy.abs() <= rail_slop { return false }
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
        over_hide.set(over_add(d.wx, d.wy))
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
        over_hide.set(over_add(d.wx, d.wy))
      }
      Up | Off => {
        scroll.edge_toward(0.0)
        delta.set((0.0, 0.0))
        dragging.set("")
        over_hide.set(false)
        claimed.val = (0.0, 0.0)
        if d.kind == Up && inside(viewport, d.wx, d.wy) {
          if over_add(d.wx, d.wy) {
            @sfbase.set_workspace_hidden(src, id, true)
          } else {
            for target, place in rows {
              if target != id && inside(place, d.wx, d.wy) {
                @sfbase.move_workspace(src, id, target)
                break
              }
            }
          }
        }
      }
    }
  })
  .owns(fn() {
    rows.remove(id)
    if dragging.untracked() == id {
      dragging.set("")
      scroll.edge_toward(0.0)
      over_hide.set(false)
    }
  })
  |> ignore
}
