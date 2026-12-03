// The list catching up on what changed while away, as a node of the window's tree (sync_key's).

///|
/// sync_key as a node in `parent`: the list catching up on what changed while away, `side` across, while `syncing()`
/// says what it is (its tip and what it is read out as; None once all is here). Only once it has gone on later_ms, from
/// the moment it began (a moment's catching up shows nothing): the refresh mark (`mark` across, in the grey of what
/// says nothing of it) turning evenly, a turn each sync_turn_ms, by the clock as each frame is drawn. Once
/// all is here, from that moment: the mark goes on from where it is and as fast as it turns, slowing to rest where it
/// looks as upright (sync_rest), its arrows drawn back along their strokes, then the tick drawn as a hand ticks; there
/// sync_done_ms, then it fades (sync_out_ms). Faded in over @motion.presence_in_ms as it comes; laid nowhere, nothing of it
/// made, once it has faded out.
#callsite(autofill(loc))
pub fn sync_key_node(
  parent : @view.View,
  tips : @sf.TipLayer,
  side : Double,
  mark : Double,
  syncing : () -> String?,
  delay_ms? : Double = @sf.later_ms,
  grace_until? : () -> Double = fn() { 0.0 },
  along_row? : Bool = false,
  loc~ : SourceLoc,
) -> Unit {
  let mount = fn(host : @view.View, render_slot : (@view.View, @signals.Signal[String], () -> Bool, @motion.NodeWay, @motion.NodeWay, @motion.NodeWay, @signals.Signal[(SyncRest, Double)?]) -> Unit) {
    // (what it said last while it went on: its words once all is here)
    let said = @signals.signal(@signals.untracked(syncing).unwrap_or(""))
    // (gone on later_ms: shown; shown once: its tick at its end)
    let waited = @signals.signal(false)
    let seen = @signals.signal(false)
    // (all here: where it rests from, from when; held till its tick has stood)
    let rest : @signals.Signal[(SyncRest, Double)?] = @signals.signal(None)
    let held = @signals.signal(false)
    let resting = @motion.NodeWay::new(0.0)
    let back = @motion.NodeWay::new(0.0)
    let ticked = @motion.NodeWay::new(0.0)
    let off_wait : Ref[() -> Unit] = Ref(fn() {  })
    let off_held : Ref[() -> Unit] = Ref(fn() {  })
    host.reacts(fn() { syncing() is Some(_) }, fn(on) {
      let at = host.cause_at()
      (off_wait.val)()
      off_wait.val = fn() {  }
      if on {
        (off_held.val)()
        off_held.val = fn() {  }
        held.set(false)
        rest.set(None)
        resting.put(0.0)
        back.put(0.0)
        ticked.put(0.0)
        // (a time nothing waits for, as a toast's on screen: what is idle is idle while it goes on; delay_ms <= 0 shows immediately)
        let wait_ms = @sf.dmax(delay_ms, grace_until() - at)
        if wait_ms <= 0.0 {
          waited.set(true)
          seen.set(true)
        } else {
          off_wait.val = host.at_moment(
            at + wait_ms,
            fn() {
              waited.set(true)
              seen.set(true)
            },
            later=true,
          )
        }
      } else {
        waited.set(false)
        if @signals.untracked(fn() { seen.get() }) {
          // (from where it turns now, as fast, to rest; the arrows drawn back as it nearly is, then the tick)
          let r = sync_rest(at)
          let settle = r.ms * sync_rest_gone
          rest.set(Some((r, at)))
          held.set(true)
          resting.go(host, 1.0, @motion.tween_to(duration=r.ms, ease=fn(s) { r.ease(s) }))
          back.go(host, 1.0, @motion.tween(sync_back_ms, ease=InOut, delay=settle))
          ticked.go(host, 1.0, @motion.tween(sync_tick_ms, ease=Out, delay=settle + sync_back_ms * 0.6))
          off_held.val = host.at_moment(at + settle + sync_back_ms + sync_tick_ms + sync_done_ms, fn() {
            held.set(false)
            seen.set(false)
          })
        }
      }
    })
    host.reacts(syncing, fn(s) {
      match s {
        Some(words) => said.set(words)
        None => ()
      }
    })
    host.owns(fn() {
      (off_wait.val)()
      (off_held.val)()
    })
    |> ignore
    let shown = fn() { waited.get() || held.get() }
    render_slot(host, said, shown, resting, back, ticked, rest)
  }
  let build_mark = fn(
    m : @view.View,
    rest : @signals.Signal[(SyncRest, Double)?],
    resting : @motion.NodeWay,
    back : @motion.NodeWay,
    ticked : @motion.NodeWay,
  ) {
    m.width(Is(Some(mark))).height(Is(Some(mark))) |> ignore
    // (the mark turning, brought to rest, its arrows drawn back: in its middle, turned about it)
    m.box(fn(a) {
      a
      .over(Is(true))
      .width(Is(Some(mark)))
      .height(Is(Some(mark)))
      .shapes(By(fn() {
        let gone = back.shown(a)
        if gone >= 1.0 {
          []
        } else if gone > 0.0 {
          @sf.icon_shapes(@sf.icon_traced_data("refresh", fn(i, pts) { sync_drawn_back(i, pts, 1.0 - gone) }), mark / 24.0, 0x000000FFL)
        } else {
          match @sf.icon_numbers("refresh") {
            Some(d) => @sf.icon_shapes(d, mark / 24.0, 0x000000FFL)
            None => []
          }
        }
      }))
      .tint(By(fn() { @sf.theme().p.muted }))
      .turn(By(fn() {
        match rest.get() {
          None => sync_turned(a.cycle(sync_turn_ms))
          Some((r, _)) => {
            let s = resting.shown(a)
            if s < 1.0 {
              r.from + (r.to - r.from) * s
            } else {
              0.0
            }
          }
        }
      }))
      |> ignore
    })
    |> ignore
    // (the tick, drawn on as a hand ticks)
    m.box(fn(c) {
      c
      .over(Is(true))
      .width(Is(Some(mark)))
      .height(Is(Some(mark)))
      .shapes(By(fn() {
        let drawn = ticked.shown(c)
        if drawn <= 0.0 {
          []
        } else if drawn < 1.0 {
          @sf.icon_shapes(@sf.icon_traced_data("check", fn(_, pts) { [@sf.stroke_from_start(pts, drawn)] }), mark / 24.0, 0x000000FFL)
        } else {
          match @sf.icon_numbers("check") {
            Some(d) => @sf.icon_shapes(d, mark / 24.0, 0x000000FFL)
            None => []
          }
        }
      }))
      .tint(By(fn() { @sf.theme().p.muted }))
      |> ignore
    })
    |> ignore
  }
  if along_row {
    mount(parent, fn(host, said, shown, resting, back, ticked, rest) {
      // (real app roots set `transitions_only()`: bridge `shown` into a transition scoped to `host` so
      // `host.show(along_row=true)` smoothly glides width/gap/opacity instead of snapping in one frame)
      let shown_on = @signals.signal(@signals.untracked(shown))
      host.reacts(shown, fn(on) { @view.transition(within=host, fn() { shown_on.set(on) }) }, at_start=false)
      // (come_across: smooth width, gap, opacity, and travel-axis clip managed by the framework)
      host.show(along_row=true, fn() { shown_on.get() }, loc~, fn(k) {
        k
        .width(Is(Some(side)))
        .height(Is(Some(side)))
        .shrink(Is(0.0))
        .radius(Is(side / 2.0))
        .lines_up(Is(Some(Middle)))
        .lies_along(Is(Middle))
        .says(By(fn() { Some(@view.said(Status, label=said.get())) }))
        |> ignore
        k.box(fn(m) { build_mark(m, rest, resting, back, ticked) }) |> ignore
        ignore(@sf.tip_node(tips, k, fn() { said.get() }, side=Bottom, within=true))
      })
    })
  } else {
    parent.box(made_for=loc, fn(k) {
      mount(k, fn(k, said, shown, resting, back, ticked, rest) {
        let fade = @motion.NodeWay::new(if delay_ms <= 0.0 && @signals.untracked(syncing) is Some(_) { 1.0 } else { 0.0 })
        // (there while it shows or fades out: nothing of it made, nothing read of the clock for it, once it has faded)
        let there = @signals.signal(false)
        let off_there : Ref[() -> Unit] = Ref(fn() {  })
        k.reacts(shown, fn(on) {
          (off_there.val)()
          off_there.val = fn() {  }
          if on {
            there.set(true)
            fade.go_ms(k, 1.0, @motion.presence_in_ms)
          } else if @signals.untracked(fn() { there.get() }) {
            // (fading out only from where it showed: nothing waited for where it never did)
            fade.go(k, 0.0, @motion.tween(sync_out_ms, ease=Leave))
            off_there.val = k.at_moment(k.cause_at() + sync_out_ms, fn() { there.set(false) })
          }
        })
        k.owns(fn() { (off_there.val)() }) |> ignore
        k
        .width(Is(Some(side)))
        .height(Is(Some(side)))
        .shrink(Is(0.0))
        .radius(Is(side / 2.0))
        .lines_up(Is(Some(Middle)))
        .lies_along(Is(Middle))
        .alpha(By(fn() { @sf.dmin(1.0, fade.shown(k)) }))
        .laid_nowhere(By(fn() { !there.get() }))
        .says(By(fn() { Some(@view.said(Status, label=said.get())) }))
        |> ignore
        k.show(at_once=true, fn() { there.get() }, fn(m) { build_mark(m, rest, resting, back, ticked) })
        // (no control, it takes no press: its tip shown by the pointer within it, as it is placed)
        ignore(@sf.tip_node(tips, k, fn() { said.get() }, side=Bottom, within=true))
      })
    })
    |> ignore
  }
}

///|
fn sync_turned(k : Double) -> Double {
  k * 2.0 * 3.141592653589793
}

///|
fn sync_turning() -> Double {
  2.0 * 3.141592653589793 / sync_turn_ms
}

///|
#derive(Eq)
priv struct SyncRest {
  ms : Double
  from : Double
  speed : Double
  to : Double
}

///|
fn sync_rest(now : Double) -> SyncRest {
  let pi = 3.141592653589793
  let p = now / sync_turn_ms
  let k = p - p.floor()
  let from = sync_turned(k)
  let speed = sync_turning()
  let mut to = (from / pi).ceil() * pi
  while to <= from || speed * sync_settle_least > 3.0 * (to - from) {
    to = to + pi
  }
  let even = if speed > 0.0 { 2.0 * (to - from) / speed } else { sync_settle_most }
  let ms = @sf.dmin(sync_settle_most, @sf.dmax(sync_settle_least, even))
  { ms, from, speed, to }
}

///|
fn SyncRest::ease(self : SyncRest, s : Double) -> Double {
  let lead = if self.to > self.from { self.ms * self.speed / (self.to - self.from) } else { 0.0 }
  let s2 = s * s
  let s3 = s2 * s
  (s3 - 2.0 * s2 + s) * lead + (3.0 * s2 - 2.0 * s3)
}

///|
fn sync_drawn_back(part : Int, pts : Array[Double], left : Double) -> Array[Array[Double]] {
  if part % 2 == 0 {
    [@sf.stroke_from_start(pts, left)]
  } else {
    [
      @sf.stroke_from_start([pts[2], pts[3], pts[0], pts[1]], left),
      @sf.stroke_from_start([pts[2], pts[3], pts[4], pts[5]], left),
    ]
  }
}

///|
let sync_turn_ms : Double = 1400.0

///|
let sync_settle_least : Double = 150.0

///|
let sync_settle_most : Double = 700.0

///|
let sync_rest_gone : Double = 0.8

///|
let sync_done_ms : Double = 1000.0

///|
let sync_back_ms : Double = 180.0

///|
let sync_tick_ms : Double = 240.0

///|
let sync_out_ms : Double = 400.0
