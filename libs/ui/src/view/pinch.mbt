// Two fingers on what scrolls: a pinch (View::on_pinch). One finger on a page's list is the list's (or a gesture's
// over it, waiting on a tap or a hold: View::gesture), as ever; a second one down while the first is held there by the
// node that pinches or by anything it holds hands the hold to that node: what had it called off (Off, as a hold is:
// Tree::hold_lost_in), and from then the node told where the two are and how far apart, at each of their events,
// till one is let go (Up) or the hold is called off (Off); the rest of the hold (a finger still down, more down) none's
// till all are let go. What a pinch does is its node's (a document zoomed, its rows laid out larger), so one finger
// still scrolls the list by its own feel (its fling, its edges), never a copy of it.

///|
/// Two fingers on a node that pinches (View::on_pinch), as one of their events leaves them: `x`, `y` the point between
/// them in the node's own terms, `apart` how far apart in the window's points, at `at` (the event's moment), the node
/// `w` by `h` as laid out then.
#derive(Eq, Debug)
pub(all) struct Pinch {
  kind : DragIs
  x : Double
  y : Double
  apart : Double
  at : Double
  w : Double
  h : Double
}

///|
/// A pinch going on: its node, the two fingers (each where it is in the window), whether it is still told (not once one
/// is let go), and the fingers of the hold still down.
priv struct PinchHold {
  node : NodeId
  fingers : Map[Int, (Double, Double)]
  mut told : Bool
}

///|
/// Per-tree pinches, kept off `Tree` and `Node` so their C layouts stay as they are (as TreeMotionAux).
priv struct TreePinchAux {
  tree : Tree
  takes : Map[Int, (Int, (Pinch) -> Unit)]
  mut hold : PinchHold?
}

///|
// kept across runs: each tree owns its entry until disposal (Tree::pinch_aux)
let tree_pinch_auxs : Array[TreePinchAux] = []

///|
fn Tree::pinch_aux(self : Tree) -> TreePinchAux {
  for aux in tree_pinch_auxs {
    if physical_equal(aux.tree, self) {
      return aux
    }
  }
  let aux : TreePinchAux = { tree: self, takes: Map([]), hold: None }
  tree_pinch_auxs.push(aux)
  self.root().owns_while(fn() {
    if tree_pinch_auxs.search_by(fn(it) { physical_equal(it, aux) }) is Some(i) {
      tree_pinch_auxs.remove(i) |> ignore
    }
  })
  |> ignore
  aux
}

///|
/// Two fingers down on it, or on anything it holds while the first is held there, are its pinch (`f`, at each of their
/// events, outside any tracking): one finger is never its, whatever holds it keeps it (a page's list scrolled by it, a
/// gesture's tap or hold).
pub fn View::on_pinch(self : View, f : (Pinch) -> Unit) -> View {
  guard self.alive() else { return self }
  let id = self.id()
  let aux = self.tree.pinch_aux()
  aux.takes[id.at] = (id.gen, f)
  self.owns(fn() {
    match aux.takes.get(id.at) {
      Some((gen, _)) if gen == id.gen => aux.takes.remove(id.at)
      _ => ()
    }
  })
}

///|
/// Finger `finger`'s event (`kind` at (x, y) in the window, at `t`) to node `id` held, as a pinch takes it: one more down
/// while the hold's one finger is on what pinches or in it, the hold handed to it; one of a pinch going on, its. Whether
/// it was a pinch's (none of the hold's else).
fn Tree::pinch_took(self : Tree, id : NodeId, kind : DragIs, finger : Int, x : Double, y : Double, t : Double) -> Bool {
  guard !tree_pinch_auxs.is_empty() else { return false }
  let aux = self.pinch_aux()
  match aux.hold {
    Some(h) => {
      if kind == Down {
        // (a third down: none of it anyone's till all are let go)
        h.fingers[finger] = (x, y)
        return true
      }
      guard h.fingers.contains(finger) else { return false }
      match kind {
        Moved => {
          h.fingers[finger] = (x, y)
          if h.told {
            self.pinch_tell(aux, Moved, t)
          }
        }
        _ => {
          if h.told {
            h.fingers[finger] = (x, y)
            self.pinch_tell(aux, kind, t)
            h.told = false
          }
          h.fingers.remove(finger)
          if h.fingers.is_empty() || kind == Off {
            aux.hold = None
          }
        }
      }
      true
    }
    None => {
      guard kind == Down &&
        self.held == Some(id) &&
        self.downs.length() == 1 &&
        !self.downs.contains(finger) else {
        return false
      }
      // (what pinches: it or the innermost holding it that does)
      let mut at = id.at
      let mut found : NodeId? = None
      while at >= 0 && at < self.nodes.length() {
        match aux.takes.get(at) {
          Some((gen, _)) if self.nodes[at].live && self.nodes[at].gen == gen && !self.pressless_own_at(at) => {
            found = Some({ at, gen })
            break
          }
          _ => ()
        }
        at = self.nodes[at].parent
      }
      guard found is Some(node) else { return false }
      let first = self.downs[0]
      // (where the first is: its last event's place)
      let was = match self.held_tracks.get(first) {
        Some((tx, ty)) if tx.n > 0 && ty.n > 0 => (tx.vals[tx.index], ty.vals[ty.index])
        _ => (x, y)
      }
      self.hold_lost_in(id.at)
      let fingers : Map[Int, (Double, Double)] = Map([])
      fingers[first] = was
      fingers[finger] = (x, y)
      aux.hold = Some({ node, fingers, told: true })
      self.pinch_tell(aux, Down, t)
      true
    }
  }
}

///|
/// The pinch going on told `kind` at `t`, where its first two fingers are (its node let go: nothing told).
fn Tree::pinch_tell(self : Tree, aux : TreePinchAux, kind : DragIs, t : Double) -> Unit {
  guard aux.hold is Some(h) else { return }
  let id = h.node
  guard aux.takes.get(id.at) is Some((gen, f)) &&
    gen == id.gen &&
    self.nodes[id.at].live &&
    self.nodes[id.at].gen == gen else {
    return
  }
  let at = h.fingers.values().to_array()
  guard at.length() >= 2 else { return }
  let (ax, ay) = at[0]
  let (bx, by) = at[1]
  let (nx, ny, ns) = self.placed(id.at)
  let n = self.nodes[id.at]
  let s = if ns > 0.0 { ns } else { 1.0 }
  @signals.untracked(fn() {
    f({
      kind,
      x: ((ax + bx) / 2.0 - nx) / s,
      y: ((ay + by) / 2.0 - ny) / s,
      apart: ((ax - bx) * (ax - bx) + (ay - by) * (ay - by)).sqrt(),
      at: t,
      w: n.flex.width,
      h: n.flex.height,
    })
  })
}
