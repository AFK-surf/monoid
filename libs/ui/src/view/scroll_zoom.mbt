// A page's list that zooms what it holds (View::zooms: a document's pages laid out larger, moved across as the zoom
// says). One finger is the list's as ever, by its own feel (its fling, its edges, a glide caught as the finger comes
// down); zoomed, it takes a finger's move whichever way it goes, up and down its own, across told (how far, and how fast
// as it is let go). Two fingers on it are a pinch told, not a scroll: the point between them and how far apart, till one
// is let go, the one left scrolling on from where it is; a second finger down on a gesture over it still waiting on a
// tap or a hold hands both to it (Tree::zoom_hand), so a pinch never has to move first to be the list's. The fingers are
// the tree's hold's (Tree::held, Tree::downs): what the list keeps of them is where each is.

///|
/// What the hand does on a list that zooms (View::zooms), each at its event's moment `at`: a finger down on it (what
/// moves it across by itself stopped there), one finger moved across by `dx` (window points), let go moving across at
/// `vx` (window points a ms), and two fingers' pinch: the point between them (`x`, `y`, in the window) and how far apart.
#derive(Eq, Debug)
pub(all) enum ScrollHand {
  HandDown(Double)
  HandAcross(Double, Double)
  HandLetGo(Double, Double)
  HandPinch(DragIs, Double, Double, Double, Double)
}

///|
/// A list's zoom: whether a finger's move across is its now, what it tells, the fingers on it where each is in the
/// window, whether two pinch it.
priv struct ScrollZoom {
  across : () -> Bool
  told : (ScrollHand) -> Unit
  fingers : Map[Int, (Double, Double)]
  mut pinching : Bool
}

///|
// kept across runs: each list's zoom by its scroll's serial, let go with the node that said it (View::zooms)
let scroll_zooms : Map[Int, ScrollZoom] = Map([])

///|
/// A hold handed to a list that zooms by a second finger (Tree::zoom_hand): the tree, the node the host still tells the
/// hold's events to, and the list's; for as long as the hold is the list's.
priv struct ZoomHanded {
  tree : Tree
  from : NodeId
  to : NodeId
}

///|
// kept across runs: put back as the hold it is of ends (Tree::handed_to)
let zoom_handed : Ref[ZoomHanded?] = Ref(None)

///|
/// Scroll `s`, the page's list this node holds, zooms what it holds (Scroll's list alone): zoomed (`across()`), a
/// finger's move is its whichever way it goes, what of it goes across told; two fingers pinch it (`told`, outside any
/// tracking, at each event of the hand). Let go with this node.
pub fn View::zooms(self : View, s : Scroll, across : () -> Bool, told : (ScrollHand) -> Unit) -> View {
  guard self.alive() else { return self }
  let serial = s.serial
  scroll_zooms[serial] = { across, told, fingers: Map([]), pinching: false }
  self.owns(fn() { scroll_zooms.remove(serial) })
}

///|
/// Whether a list's zoom takes a hold that moved (dx, dy) from where it went down: zoomed, past the slop whichever way.
fn Scroll::zoom_claims(self : Scroll, dx : Double, dy : Double, slop : Double) -> Bool {
  guard !self.across && scroll_zooms.get(self.serial) is Some(z) else { return false }
  @signals.untracked(fn() { (z.across)() }) && dx * dx + dy * dy > slop * slop
}

///|
/// Finger event `d` on a list that zooms (`first`: the hold's first finger down), before the list moves by it (its
/// hand's `fingers` its own: (finger, along, in the window), the last the leading one): whether it was the zoom's (a
/// pinch's), the list kept where its fingers are and moved by none of it. One finger across told as it goes; let go,
/// how fast across.
fn Scroll::zoom_hand(self : Scroll, d : Drag, first : Bool) -> Bool {
  guard scroll_zooms.get(self.serial) is Some(z) else { return false }
  let pinch = fn(kind : DragIs) {
    let at = z.fingers.values().to_array()
    if at.length() >= 2 {
      let (ax, ay) = at[0]
      let (bx, by) = at[1]
      (z.told)(HandPinch(kind, (ax + bx) / 2.0, (ay + by) / 2.0, ((ax - bx) * (ax - bx) + (ay - by) * (ay - by)).sqrt(), d.at))
    }
  }
  match d.kind {
    Down => {
      // (the hold's first finger: a hold anew, nothing kept of one before)
      if first {
        z.fingers.clear()
        z.pinching = false
        (z.told)(HandDown(d.at))
      }
      z.fingers[d.finger] = (d.wx, d.wy)
      if z.fingers.length() >= 2 && !z.pinching {
        z.pinching = true
        pinch(Down)
      }
      false
    }
    Moved => {
      let (px, _) = z.fingers.get(d.finger).unwrap_or((d.wx, d.wy))
      z.fingers[d.finger] = (d.wx, d.wy)
      if z.pinching {
        pinch(Moved)
        // (where it is kept, moving nothing: the one left after goes on from here)
        let along = if self.across { d.x } else { d.y }
        let wa = if self.across { d.wx } else { d.wy }
        for k = 0; k < self.hand_fingers.length(); k = k + 1 {
          if self.hand_fingers[k].0 == d.finger {
            self.hand_fingers[k] = (d.finger, along, wa)
          }
        }
        true
      } else {
        if z.fingers.length() == 1 && d.wx != px {
          (z.told)(HandAcross(d.wx - px, d.at))
        }
        false
      }
    }
    Up | Off => {
      let was = z.pinching
      if was {
        z.fingers[d.finger] = (d.wx, d.wy)
        pinch(d.kind)
        z.pinching = false
        // (the one left goes on from where it is now, at its own speed from here)
        self.hand_cum = 0.0
        self.hand_track.reset()
        self.hand_track.add(d.at, 0.0)
      }
      let alone = z.fingers.length() == 1
      z.fingers.remove(d.finger)
      if d.kind == Off {
        z.fingers.clear()
      } else if alone && !was {
        (z.told)(HandLetGo(d.vx(), d.at))
      }
      false
    }
  }
}

///|
/// A second finger (`finger`, down at (x, y) in the window at `t`) on node `id` holding one and taking no more: where
/// that is a gesture still waiting on a tap, a hold or its slop (Tree::yields) over a page's list that zooms, the hold
/// handed to that list with both, what had it called off (Off). Whether it was.
fn Tree::zoom_hand(self : Tree, id : NodeId, finger : Int, x : Double, y : Double, t : Double) -> Bool {
  guard !scroll_zooms.is_empty() && self.downs.length() == 1 && self.nodes[id.at].yields else { return false }
  let mut at = self.nodes[id.at].parent
  let mut to : NodeId? = None
  while at >= 0 && at < self.nodes.length() {
    match self.scrolls_at.get(at) {
      Some(s) if scroll_zooms.contains(s.serial) && self.nodes[at].live && !self.pressless_own_at(at) => {
        to = Some({ at, gen: self.nodes[at].gen })
        break
      }
      _ => ()
    }
    at = self.nodes[at].parent
  }
  guard to is Some(list) else { return false }
  let first = self.downs[0]
  // (where the first is: its last event's place)
  let (fx, fy) = match self.held_tracks.get(first) {
    Some((tx, ty)) if tx.n > 0 && ty.n > 0 => (tx.vals[tx.index], ty.vals[ty.index])
    _ => (x, y)
  }
  self.hold_lost_in(id.at)
  self.held_to(Some(list))
  self.held_tracks.clear()
  zoom_handed.val = Some({ tree: self, from: id, to: list })
  self.downs.push(first)
  self.zoom_down(list, first, fx, fy, t)
  self.downs.push(finger)
  self.zoom_down(list, finger, x, y, t)
  true
}

///|
/// Finger `finger` told down on node `id` at (x, y) in the window at `t`, as Tree::drag_at tells one.
fn Tree::zoom_down(self : Tree, id : NodeId, finger : Int, x : Double, y : Double, t : Double) -> Unit {
  guard self.alive_id(id) && self.nodes[id.at].on_drag is Some(f) else { return }
  let n = self.nodes[id.at]
  let (nx, ny, ns) = self.placed(id.at)
  let s = if ns > 0.0 { ns } else { 1.0 }
  let speed = self.tracked(finger, true, [], t, x, y)
  @signals.untracked(fn() {
    f({
      kind: Down,
      x: (x - nx) / s,
      y: (y - ny) / s,
      at: t,
      wx: x,
      wy: y,
      ox: (x - nx) / s,
      oy: (y - ny) / s,
      finger,
      since: t,
      w: n.flex.width,
      h: n.flex.height,
      speed,
    })
  })
}

///|
/// The node a hold's event the host tells to node `id` goes to: the list a second finger handed it to (Tree::zoom_hand)
/// while the hold is that list's; else `id`.
fn Tree::handed_to(self : Tree, id : NodeId) -> NodeId {
  match zoom_handed.val {
    Some(h) if physical_equal(h.tree, self) && h.from == id =>
      if self.held == Some(h.to) {
        h.to
      } else {
        zoom_handed.val = None
        id
      }
    _ => id
  }
}
