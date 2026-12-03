// Zooming and panning a PDF's pages on the stage (viewer_stage_node.mbt pdf_stage_node): two-finger pinch and
// double-tap on touch (Android, iOS), trackpad pinch, Ctrl/Cmd+wheel, Shift+wheel / horizontal wheel, double-click,
// and + / - / 0 keys on desktop, with 2D panning and inertia fling while keeping word/area marking (viewer_pdf_marks.mbt)
// aligned at every scale.

///|
/// The least, most and double-tap zoom factors for a PDF's pages (relative to their fitted width).
pub let pdf_zoom_min : Double = 1.0

///|
pub let pdf_zoom_max : Double = 5.0

///|
pub let pdf_zoom_double_tap : Double = 2.5

///|
/// Minimum release velocity (points per ms) before a touch pan coasts into an inertia fling.
let pdf_fling_least_v : Double = 0.05

///|
/// Where a vertical anchor lies along the PDF's pages: in the unscaled head above page 0, as a fraction `v` down page
/// `j`, or `off` points into the unscaled gap under page `j`.
priv enum PdfZoomAnchor {
  Head(Double)
  Page(Int, Double)
  Gap(Int, Double)
}

///|
/// The zoom and horizontal pan state of one viewer's PDF stage.
pub(all) struct PdfZoom {
  /// scale factor relative to the fitted page width (pdf_zoom_min .. pdf_zoom_max)
  scale : @signals.Signal[Double]
  /// horizontal offset of each page's centre from the stage's centre (points; 0.0 when centred)
  pan_x : @motion.Way
  /// active touch/pointer fingers on the stage (finger id -> stage-local (x, y))
  fingers : Map[Int, (Double, Double)]
  /// pinch start snapshot (zero-drift across batched multi-touch moves and frame rates)
  mut pinch_d0 : Double
  mut pinch_s0 : Double
  mut pinch_px0 : Double
  mut pinch_cx0 : Double
  mut pinch_cy0 : Double
  priv mut pinch_anchor : PdfZoomAnchor?
  /// anchor kept while a ListPlace::bring from zoom is still pending layout (rapid back-to-back keys/wheels)
  priv mut pending_anchor : (PdfZoomAnchor, Double)?
  /// whether the current press ever had two fingers down
  mut pinched : Bool
  /// whether the current single-finger press is panning (vs waiting for hold / selecting)
  mut panning : Bool
  /// whether the current press began while a scroll glide or horizontal fling was running
  mut caught : Bool
  /// whether the current press is picking words or framing an area
  mut selecting : Bool
  /// whether a touch long-press has slid past its initial hold point
  mut slid : Bool
  /// whether the current press started from a resting pointer (@sf.pointer_rests())
  mut down_pointer : Bool
  /// stage-local down/last coordinates for the single active pointer
  mut down_x : Double
  mut down_y : Double
  mut last_x : Double
  mut last_y : Double
  /// finger velocity tracker for 2D inertia fling (points / ms)
  speed : @ui.Velocity
  /// cancels the pending long-press hold timer
  mut hold_off : () -> Unit
  /// called by Viewer::pdf_key for + / - (multiplies current scale around stage centre)
  mut key_zoom : (Double) -> Unit
  /// called by Viewer::pdf_key for 0 (resets scale to 1.0 around stage centre)
  mut key_reset : () -> Unit
  /// whether keyboard zoom shortcuts apply to this PDF stage now (always fullscreen; hovered when beside a chat)
  mut takes_key : () -> Bool
}

///|
fn PdfZoom::new() -> PdfZoom {
  {
    scale: @signals.signal(pdf_zoom_min, same=fn(a, b) { a == b }),
    pan_x: @motion.Way::new(0.0),
    fingers: Map([]),
    pinch_d0: 0.0,
    pinch_s0: pdf_zoom_min,
    pinch_px0: 0.0,
    pinch_cx0: 0.0,
    pinch_cy0: 0.0,
    pinch_anchor: None,
    pending_anchor: None,
    pinched: false,
    panning: false,
    caught: false,
    selecting: false,
    slid: false,
    down_pointer: false,
    down_x: 0.0,
    down_y: 0.0,
    last_x: 0.0,
    last_y: 0.0,
    speed: @ui.Velocity::new(),
    hold_off: fn() {  },
    key_zoom: fn(_) {  },
    key_reset: fn() {  },
    takes_key: fn() { false },
  }
}

///|
/// The midpoint and distance between the first two active fingers on the PDF stage.
fn PdfZoom::pinch_now(self : PdfZoom) -> (Double, Double, Double) {
  let ps = self.fingers.values().collect()
  if ps.length() < 2 {
    return (0.0, 0.0, 0.0)
  }
  let ((x1, y1), (x2, y2)) = (ps[0], ps[1])
  ((x1 + x2) / 2.0, (y1 + y2) / 2.0, ((x1 - x2) * (x1 - x2) + (y1 - y2) * (y1 - y2)).sqrt())
}

///|
/// The full-stage input overlay over the PDF's scroll list in `holds`: handles two-finger pinch, double-tap /
/// double-click zoom, 2D touch pan + inertia fling, trackpad pinch / Ctrl+Cmd+wheel zoom, horizontal wheel pan, and
/// mouse drag / touch long-press marking (delegated to viewer_pdf_marks.mbt) at any scale.
fn pdf_stage_hand_node(
  holds : @view.View,
  vw : Viewer,
  pdf : @ui.Pdf,
  scroll_y : @view.Scroll,
  place : @view.ListPlace[Int],
  width : () -> Double,
  avail_w : () -> Double,
  page_w_at : (Double) -> Double,
  tall_at : (Int, Double) -> Double,
  gap : () -> Double,
) -> Unit {
  let z = vw.pdf_zoom
  let m = vw.pdf_marks
  let scale_now = fn() { z.scale.untracked() }
  let max_pan_x_at = fn(s : Double) { dmax(0.0, (page_w_at(s) - avail_w()) / 2.0) }
  let clamp_pan_x = fn(px : Double, s : Double) {
    let lim = max_pan_x_at(s)
    dclamp(px, -lim, lim)
  }
  let cur_pan_x = fn(at : Double) { clamp_pan_x(z.pan_x.value_at(at), scale_now()) }
  let page_left_at = fn(s : Double, px : Double) { (avail_w() - page_w_at(s)) / 2.0 + px }

  // Maps a stage-local vertical position `sy` at scale `s` to `(page_index, local_y_in_page)`.
  // `local_y < 0` means inside the unscaled head above page 0; `local_y > tall_at(j, s)` means in the gap under page j.
  let locate_y = fn(sy : Double, s : Double) -> (Int, Double)? {
    guard pdf.pages > 0 && place.sight_live() is Some(st) else { return None }
    let mut j = st.first
    let mut local_y = sy + st.into
    while local_y < 0.0 && j > 0 {
      j -= 1
      local_y += tall_at(j, s) + gap()
    }
    while j < pdf.pages - 1 && local_y >= tall_at(j, s) + gap() {
      local_y -= tall_at(j, s) + gap()
      j += 1
    }
    Some((j, local_y))
  }

  let anchor_at = fn(sy : Double, s : Double) -> PdfZoomAnchor? {
    match locate_y(sy, s) {
      Some((j, local_y)) =>
        if local_y < 0.0 {
          Some(Head(local_y))
        } else {
          let h = tall_at(j, s)
          if local_y <= h {
            Some(Page(j, if h > 0.0 { local_y / h } else { 0.0 }))
          } else {
            Some(Gap(j, local_y - h))
          }
        }
      None => None
    }
  }

  let anchor_y = fn(a : PdfZoomAnchor, s : Double) -> (Int, Double) {
    match a {
      Head(off) => (0, off)
      Page(j, v) => (j, v * tall_at(j, s))
      Gap(j, off) => (j, tall_at(j, s) + off)
    }
  }

  // Maps stage-local (sx, sy) at moment `at` to `(page, u, v, on_page)` for text/area marking.
  let spot_at = fn(sx : Double, sy : Double, at : Double) -> (Int, Double, Double, Bool)? {
    let s = scale_now()
    guard locate_y(sy, s) is Some((j, local_y)) else { return None }
    let w = page_w_at(s)
    let h = tall_at(j, s)
    let left = page_left_at(s, cur_pan_x(at))
    let lx = sx - left
    let on_page = lx >= 0.0 && lx <= w && local_y >= 0.0 && local_y <= h
    let u = pdf_share(if w > 0.0 { lx / w } else { 0.0 })
    let v = pdf_share(if h > 0.0 { local_y / h } else { 0.0 })
    Some((j, u, v, on_page))
  }

  // Maps stage-local (sx, sy) onto a fixed page `pa` (for area framing clamped to the page where it started).
  let area_spot_at = fn(pa : Int, sx : Double, sy : Double, at : Double) -> (Double, Double)? {
    let s = scale_now()
    guard locate_y(sy, s) is Some((j, local_y)) else { return None }
    let w = page_w_at(s)
    let left = page_left_at(s, cur_pan_x(at))
    let u = pdf_share(if w > 0.0 { (sx - left) / w } else { 0.0 })
    let v = if j < pa {
      0.0
    } else if j > pa {
      1.0
    } else {
      let h = tall_at(pa, s)
      pdf_share(if h > 0.0 { local_y / h } else { 0.0 })
    }
    Some((u, v))
  }

  holds.box(fn(hand) {
    let edge = fn(wy : Double) {
      let (_, top, _, high) = hand.placed_window_now()
      let high = if high > 0.0 { high } else { hand.window_h() }
      let speed = if wy < top + pdf_edge_room {
        -pdf_edge_speed * dmin(1.0, (top + pdf_edge_room - wy) / pdf_edge_room)
      } else if wy > top + high - pdf_edge_room {
        pdf_edge_speed * dmin(1.0, (wy - (top + high - pdf_edge_room)) / pdf_edge_room)
      } else {
        0.0
      }
      scroll_y.edge_toward(speed)
    }
    let edge_off = fn() { scroll_y.edge_toward(0.0) }
    let cancel_hold = fn() {
      (z.hold_off)()
      z.hold_off = fn() {  }
    }
    let halt_motion = fn(at : Double) -> Bool {
      let caught_x = z.pan_x.goes_at(at)
      let caught_y = match scroll_y.glides_till() {
        Some(end_t) => at < end_t
        None => false
      }
      if caught_x {
        z.pan_x.put(cur_pan_x(at))
      }
      if caught_y {
        scroll_y.put(scroll_y.at(hand.tree))
      }
      caught_x || caught_y
    }
    let zoom_to_at = fn(target_s : Double, ax : Double, ay : Double, at : Double) {
      guard pdf.pages > 0 else { return }
      let old_s = scale_now()
      let new_s = dclamp(target_s, pdf_zoom_min, pdf_zoom_max)
      if (new_s - old_s).abs() < 1.0e-6 {
        return
      }
      if scroll_y.glides_till() is Some(_) {
        scroll_y.put(scroll_y.at(hand.tree))
      }
      let old_px = cur_pan_x(at)
      let w = avail_w()
      let f = new_s / old_s
      let px_rel = ax - w / 2.0
      let new_px = if new_s <= pdf_zoom_min {
        0.0
      } else {
        clamp_pan_x(px_rel - (px_rel - old_px) * f, new_s)
      }
      let (anchor, anchor_ay) = match z.pending_anchor {
        Some((a, saved_ay)) if place.asking() => (Some(a), saved_ay)
        _ => (anchor_at(ay, old_s), ay)
      }
      z.scale.set(new_s)
      z.pan_x.put(new_px)
      match anchor {
        Some(a) => {
          z.pending_anchor = Some((a, anchor_ay))
          let (j, new_local_y) = anchor_y(a, new_s)
          place.bring(j, offset=new_local_y - anchor_ay)
        }
        None => ()
      }
    }
    let stage_center = fn() -> (Double, Double) {
      let (_, _, hw, hh) = hand.placed_window_now()
      let cw = if hw > 0.0 { hw } else { avail_w() }
      let ch = if hh > 0.0 { hh } else { hand.window_h() }
      (cw / 2.0, ch / 2.0)
    }

    z.takes_key = fn() { !vw.beside || holds.pointer_within() }
    z.key_zoom = fn(factor) {
      let (cx, cy) = stage_center()
      zoom_to_at(scale_now() * factor, cx, cy, hand.cause_at())
    }
    z.key_reset = fn() {
      let (cx, cy) = stage_center()
      zoom_to_at(pdf_zoom_min, cx, cy, hand.cause_at())
    }
    m.locate_x = fn(u) {
      let s = scale_now()
      z.pan_x.put(clamp_pan_x((0.5 - u) * page_w_at(s), s))
    }

    let begin_pinch = fn(at : Double) {
      cancel_hold()
      if z.selecting {
        edge_off()
        m.let_go()
        z.selecting = false
        z.slid = false
      }
      halt_motion(at) |> ignore
      let (cx, cy, dist) = z.pinch_now()
      let s0 = scale_now()
      z.pinch_d0 = dist
      z.pinch_s0 = s0
      z.pinch_px0 = cur_pan_x(at)
      z.pinch_cx0 = cx
      z.pinch_cy0 = cy
      z.pinch_anchor = anchor_at(cy, s0)
      z.pinched = true
      z.panning = false
      hand.twice_forgot()
    }

    let apply_mark_to = fn(sx : Double, sy : Double, at : Double) {
      match m.area_from {
        Some((pa, _, _)) =>
          match area_spot_at(pa, sx, sy, at) {
            Some((u, v)) => vw.pdf_mark_area_to(u, v)
            None => ()
          }
        None =>
          match spot_at(sx, sy, at) {
            Some((j, u, v, _)) => vw.pdf_mark_words_to(j, u, v)
            None => ()
          }
      }
    }

    hand.owns(fn() {
      cancel_hold()
      edge_off()
      z.fingers.clear()
      z.selecting = false
      z.panning = false
      z.pinched = false
      z.slid = false
      z.pending_anchor = None
    })
    |> ignore

    hand
    .over(Is(true))
    .margin(By(fn() { if @sf.pointer_rests() { (0.0, 0.0, @ui.scroll_bar_near, 0.0) } else { (0.0, 0.0, 0.0, 0.0) } }))
    .cursor(Is(Some(IBeam)))
    .wheel_passes()
    .on_wheel_moves(fn(w) {
      let zoom_mod = (w.mods & (@ui.wheel_mod_ctrl | @ui.wheel_mod_cmd | @ui.wheel_mod_pinch)) != 0
      if zoom_mod {
        @ui.keep_zoom_wheel()
        if w.dy != 0.0 {
          let fine = (w.mods & (@ui.wheel_mod_ctrl | @ui.wheel_mod_pinch)) != 0 && w.dy.abs() < desk_pinch_step
          let factor = @dmath.exp(-w.dy * (if fine { desk_pinch_rate } else { desk_wheel_rate }))
          zoom_to_at(scale_now() * factor, w.x, w.y, w.at)
        }
        return true
      }
      let s = scale_now()
      if s > pdf_zoom_min * 1.001 {
        let shift_x = (w.mods & @ui.wheel_mod_shift) != 0 && w.dx == 0.0 && w.dy != 0.0
        if shift_x {
          let old_px = cur_pan_x(w.at)
          let new_px = clamp_pan_x(old_px - w.dy, s)
          z.pan_x.put(new_px)
          return true
        }
        if w.dx != 0.0 {
          let old_px = cur_pan_x(w.at)
          let new_px = clamp_pan_x(old_px - w.dx, s)
          if new_px != old_px {
            z.pan_x.put(new_px)
          }
          // Horizontal-only wheel is consumed here; diagonal wheel also falls through to scroll_y vertically.
          if w.dy == 0.0 {
            return new_px != old_px
          }
        }
      }
      false
    })
    .on_drag(
      fn(d) {
        let at = d.at
        let slop = @ui.touch_slop()
        match d.kind {
          Down => {
            z.fingers[d.finger] = (d.x, d.y)
            if z.fingers.length() == 1 {
              z.down_pointer = @sf.pointer_rests()
              z.caught = halt_motion(at)
              z.pinched = false
              z.panning = false
              z.selecting = false
              z.slid = false
              z.down_x = d.x
              z.down_y = d.y
              z.last_x = d.x
              z.last_y = d.y
              z.speed.reset()
              z.speed.add(at, d.x, d.y)
              cancel_hold()
              if !z.down_pointer {
                let due = at + @ui.long_press_ms
                z.hold_off = viewer_at(hand, due, fn() {
                  z.hold_off = fn() {  }
                  guard z.fingers.length() == 1 && !z.panning && !z.pinched else { return }
                  match spot_at(z.down_x, z.down_y, due) {
                    Some((j, u, v, true)) => {
                      z.selecting = true
                      z.slid = false
                      vw.pdf_mark_hold(j, u, v)
                    }
                    _ => ()
                  }
                })
              }
            } else {
              begin_pinch(at)
            }
          }
          Moved => {
            z.fingers[d.finger] = (d.x, d.y)
            if z.fingers.length() >= 2 {
              let (cx, cy, dist) = z.pinch_now()
              if z.pinch_d0 <= 0.0 && dist > 0.0 {
                z.pinch_d0 = dist
                z.pinch_cx0 = cx
                z.pinch_cy0 = cy
              }
              if z.pinch_d0 > 0.0 && dist > 0.0 {
                let raw_s = z.pinch_s0 * (dist / z.pinch_d0)
                let new_s = dclamp(raw_s, pdf_zoom_min, pdf_zoom_max)
                let f = new_s / z.pinch_s0
                let w = avail_w()
                let px_rel = z.pinch_cx0 - w / 2.0
                let new_px = if new_s <= pdf_zoom_min {
                  0.0
                } else {
                  clamp_pan_x(px_rel - (px_rel - z.pinch_px0) * f + (cx - z.pinch_cx0), new_s)
                }
                z.scale.set(new_s)
                z.pan_x.put(new_px)
                match z.pinch_anchor {
                  Some(a) => {
                    let (j, new_local_y) = anchor_y(a, new_s)
                    place.bring(j, offset=new_local_y - cy)
                  }
                  None => ()
                }
                // Re-anchor when hitting min/max scale so reversing pinch direction has zero dead zone.
                if raw_s < pdf_zoom_min || raw_s > pdf_zoom_max {
                  z.pinch_d0 = dist
                  z.pinch_s0 = new_s
                  z.pinch_px0 = new_px
                  z.pinch_cx0 = cx
                  z.pinch_cy0 = cy
                }
              }
            } else if z.down_pointer {
              let dx0 = d.x - z.down_x
              let dy0 = d.y - z.down_y
              if !z.selecting && dx0 * dx0 + dy0 * dy0 > slop * slop {
                match spot_at(z.down_x, z.down_y, at) {
                  Some((j, u, v, true)) => {
                    z.selecting = true
                    vw.pdf_mark_begin(j, u, v)
                  }
                  _ => ()
                }
              }
              if z.selecting {
                apply_mark_to(d.x, d.y, at)
                edge(d.wy)
              }
              z.last_x = d.x
              z.last_y = d.y
            } else if z.selecting {
              z.slid = true
              apply_mark_to(d.x, d.y, at)
              edge(d.wy)
              z.last_x = d.x
              z.last_y = d.y
            } else if z.pinched && !z.panning {
              // One finger remaining after a pinch: start panning smoothly from where it is now.
              z.panning = true
              z.last_x = d.x
              z.last_y = d.y
              z.speed.reset()
              z.speed.add(at, d.x, d.y)
            } else {
              if !z.panning {
                let dx0 = d.x - z.down_x
                let dy0 = d.y - z.down_y
                if dx0 * dx0 + dy0 * dy0 > slop * slop {
                  cancel_hold()
                  z.panning = true
                  z.last_x = z.down_x
                  z.last_y = z.down_y
                }
              }
              if z.panning {
                let dx = d.x - z.last_x
                let dy = d.y - z.last_y
                z.speed.add(at, d.x, d.y)
                if dx != 0.0 && max_pan_x_at(scale_now()) > 0.0 {
                  z.pan_x.put(clamp_pan_x(cur_pan_x(at) + dx, scale_now()))
                }
                if dy != 0.0 {
                  scroll_y.put(dclamp(scroll_y.at(hand.tree) - dy, 0.0, scroll_y.most()))
                }
                z.last_x = d.x
                z.last_y = d.y
              }
            }
          }
          Up | Off => {
            z.fingers.remove(d.finger)
            if !z.fingers.is_empty() {
              // One of two fingers lifted: pinch ends, remaining finger resumes cleanly on next move.
              z.pinch_d0 = 0.0
              z.pinch_anchor = None
              z.panning = false
              z.speed.reset()
              return
            }
            cancel_hold()
            z.pinch_d0 = 0.0
            z.pinch_anchor = None
            let was_pinched = z.pinched
            let was_selecting = z.selecting
            let was_panning = z.panning
            let was_slid = z.slid
            let was_caught = z.caught
            let was_pointer = z.down_pointer
            z.pinched = false
            z.selecting = false
            z.panning = false
            z.slid = false
            z.caught = false
            if d.kind == Off {
              edge_off()
              if was_selecting {
                m.let_go()
              }
              return
            }
            if was_selecting {
              if was_pointer || (was_slid && (d.x != z.last_x || d.y != z.last_y)) {
                apply_mark_to(d.x, d.y, at)
              }
              edge_off()
              vw.pdf_mark_finish()
              hand.twice_forgot()
              return
            }
            if was_panning {
              let dx = d.x - z.last_x
              let dy = d.y - z.last_y
              z.speed.up(at, d.x, d.y)
              if dx != 0.0 && max_pan_x_at(scale_now()) > 0.0 {
                z.pan_x.put(clamp_pan_x(cur_pan_x(at) + dx, scale_now()))
              }
              if dy != 0.0 {
                scroll_y.put(dclamp(scroll_y.at(hand.tree) - dy, 0.0, scroll_y.most()))
              }
              let (vx, vy) = z.speed.get_at(at)
              let lim = max_pan_x_at(scale_now())
              if lim > 0.0 && vx.abs() > pdf_fling_least_v {
                let cur = cur_pan_x(at)
                let spec = @motion.inertia_to(
                  power=@motion.zoom_fling_ms / 1000.0,
                  time_constant=@motion.zoom_fling_ms,
                  bounce_stiffness=1000000.0,
                  bounce_damping=1000000.0,
                  min=-lim,
                  max=lim,
                )
                z.pan_x.go(cur, spec, at~, velocity=vx * 1000.0)
              }
              if vy.abs() > pdf_fling_least_v {
                match place.sight_live() {
                  Some(st) => {
                    let max_step = st.shows * 1.9
                    let delta = dclamp(-vy * @motion.zoom_fling_ms, -max_step, max_step)
                    if delta.abs() > 1.0 {
                      place.bring(st.first, offset=st.into + delta, glide=true)
                    }
                  }
                  None => ()
                }
              }
              return
            }
            // Tap or click (never pinched, never panned, never stopped a running fling/glide).
            if !was_pinched && !was_caught {
              if m.picked.untracked() is Some(_) {
                m.let_go()
                hand.twice_forgot()
              } else if m.writing.untracked() != "" {
                vw.pdf_note_done()
                hand.twice_forgot()
              } else if hand.twice(d) {
                let target = if scale_now() > pdf_zoom_min * 1.01 {
                  pdf_zoom_min
                } else {
                  pdf_zoom_double_tap
                }
                zoom_to_at(target, d.x, d.y, at)
              } else if @sf.viewer_bar_floats(width()) {
                vw.toggle()
              }
            }
          }
        }
      },
      fingers=2,
      whole=true,
    )
    |> ignore
  })
  |> ignore
}
