///|
priv struct MenuDrag {
  mut tracking : Bool
  mut layer : @view.View?
  mut cancel : () -> Unit
  over : @signals.Signal[@view.NodeId?]
}

///|
let menu_drag_lent : @view.Lent[MenuDrag] = @view.Lent::new()

///|
/// Update the highlighted item during a touch menu drag/scrub and emit one `TextHandleMove` haptic
/// whenever the finger enters a different enabled item.
fn menu_drag_set_over(over : @signals.Signal[@view.NodeId?], next : @view.NodeId?) -> Unit {
  if over.untracked() != next {
    over.set(next)
    if next is Some(_) {
      @ui.haptic(TextHandleMove)
    }
  }
}

///|
/// Install on a button that opens a menu. Each menu takes input only from its opener.
pub fn menu_drag_button(
  button : @view.View,
  count? : () -> Int = fn() { 1 },
  presented? : Bool = true,
  search? : Bool = false,
  can? : () -> Bool = fn() { true },
  side? : @ui.Side = Bottom,
) -> @view.View {
  let drag : MenuDrag = { tracking: false, layer: None, cancel: fn() {  }, over: @signals.signal(None) }
  button.lends(menu_drag_lent, drag)
  .claims(fn(dx, dy) {
    let toward = if side == Top { -dy } else { dy }
    guard menu_pull_down(dx, toward) && can() else { return false }
    let options = count()
    options > 0 && (!presented || menu_drag_pick_fits(button, options, search~))
  }, from=fn(x, y) { button.finger_target_local(x, y) })
  .on_drag(fn(d) {
    match d.kind {
      Down => {
        drag.tracking = true
        button.press() |> ignore
      }
      Moved => menu_drag_set_over(drag.over, drag.item_at(d.wx, d.wy).map(fn(v) { v.id() }))
      Up | Off => {
        let target = if d.kind == Up { drag.item_at(d.wx, d.wy) } else { None }
        let cancel = match drag.layer {
          Some(layer) if layer.alive() && !layer.leaving_now() => Some(drag.cancel)
          _ => None
        }
        drag.tracking = false
        drag.layer = None
        drag.cancel = fn() {  }
        drag.over.set(None)
        // (let go over an item: it pressed; let go elsewhere: the menu closed. Called off (another finger, something
        // presented over the menu, the system's cancel): nothing done, what is open left as it is)
        match target {
          Some(v) => v.press() |> ignore
          None => if d.kind == Up && cancel is Some(close) { close() }
        }
      }
    }
  })
}

///|
fn MenuDrag::item_at(self : MenuDrag, x : Double, y : Double) -> @view.View? {
  guard self.layer is Some(layer) && !layer.leaving_now() &&
    layer.finger_target_id(x, y) is Some(id) && layer.tree.holds(layer.id(), id) &&
    layer.tree.said_of(id) is Some(s) else { return None }
  match s.role {
    MenuItem | MenuItemCheckbox | MenuItemRadio => layer.tree.view_of(id)
    _ => None
  }
}

///|
/// Match the presenter's short-list and placement rules before claiming a scrolling finger.
fn menu_drag_pick_fits(button : @view.View, count : Int, search? : Bool = true) -> Bool {
  guard count > 0 && pick_menu_of(count, search) else { return false }
  layout(button.window_w()) != Small || small_menu_popover(Node(button), button.window_h(), count)
}
