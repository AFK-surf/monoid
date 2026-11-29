// The window thread's journal and the hangs found in it (journal.mbt): what is kept, where an interval closes, the
// three rules, and that a Tester's own clock finds none.

///|
fn journal_scene(c : Ctx) -> Unit {
  c.box(w=Fill(1.0), h=Fill(1.0), fn() { c.text("日志", wrap=false) |> ignore }) |> ignore
}

///|
/// A Tester begun, its journal emptied, the work clock the test's from 1000 ms.
fn journal_start() -> (Tester, Ref[Double]) {
  let t = Tester::new(journal_scene)
  journal_reset()
  let clock = Ref(1000.0)
  set_work_clock(Some(fn() { clock.val }))
  (t, clock)
}

///|
test "under a Tester's own clock its frames and events are journaled, and take no time: no hang" {
  let t = Tester::new(journal_scene)
  t.draw()
  view_event_said(fn() {  }, fn() {  }, what="touch-up")
  t.frame(ms=first_frame_ms)
  t.frame(ms=first_frame_ms)
  assert_eq(hangs(), [])
  let j = journal()
  assert_true(j.any(fn(e) { e is Work({ what: Frame(_), .. }) }), msg=Repr(j).to_string())
  assert_true(j.any(fn(e) { e is Boundary(Presented, _) }))
  // (an event of no time is folded, as what comes often)
  assert_true(j.any(fn(e) { e is Work({ what: Small(_, _), .. }) }))
}

///|
test "one piece of work at least the stall's length is a hang, closed as the thread goes idle" {
  let (_, clock) = journal_start()
  defer set_work_clock(None)
  let told : Array[Hang] = []
  hangs_told(Some(fn(h) { told.push(h) }))
  view_event_said(fn() {  }, fn() { clock.val += 60.0 }, what="touch-up")
  assert_eq(told.length(), 1)
  let h = told[0]
  assert_eq(h.trigger, Stall)
  assert_eq(h.sealed_by, Idle)
  assert_true(h.startup)
  assert_eq(h.contributors, [{ what: Event("touch-up"), start: 1000.0, end: 1060.0, notes: [] }])
  assert_eq(h.stall_ms, 60.0)
  assert_eq(hangs(), told)
  // (its line names its rule and what made it, nothing of what the event carried)
  assert_true(h.said().has_prefix("trigger=stall sealed=idle phase=startup active=60ms stall=60ms "), msg=h.said())
  assert_true(h.said().contains("by: touch-up 60ms"), msg=h.said())
}

///|
test "what a piece went on, by part, kept with it the longest first: in its hang's line and JSON, a part under 1 ms not" {
  let (_, clock) = journal_start()
  defer set_work_clock(None)
  let told : Array[Hang] = []
  hangs_told(Some(fn(h) { told.push(h) }))
  view_event_said(fn() {  }, fn() {
    @hostapi.work_part(fn() { "core topic chats value" }, fn() { clock.val += 20.0 })
    @hostapi.work_part(fn() { "core topic chat delta" }, fn() { clock.val += 0.5 })
    @hostapi.work_part(fn() { "part a.mbt:1" }, fn() { clock.val += 30.0 })
    @hostapi.work_part(fn() { "core topic chats value" }, fn() { clock.val += 15.0 })
  }, what="messages")
  assert_eq(told.length(), 1)
  let w = told[0].contributors[0]
  assert_eq(w.notes, [("core topic chats value", 35.0), ("part a.mbt:1", 30.0)])
  assert_true(told[0].said().contains("messages 65.5ms on core topic chats value 35ms, part a.mbt:1 30ms"), msg=told[0].said())
  let json = told[0].json().stringify()
  assert_true(json.contains("\"parts\":[{\"part\":\"core topic chats value\",\"ms\":35}"), msg=json)
  // (the next piece begins with none)
  view_event_said(fn() {  }, fn() { clock.val += 60.0 }, what="touch-up")
  assert_eq(told[1].contributors[0].notes, [])
}

///|
test "an event and the frame it asked for, each under the budget, together over it: a late frame" {
  let (_, clock) = journal_start()
  defer set_work_clock(None)
  // the event asks for a frame (h_request_frame): the interval waits on it from then, not closed as the event ends
  view_event_said(fn() {  }, fn() {
    clock.val += 15.0
    h_request_frame()
  }, what="key")
  assert_eq(journal_dirty_at.val, 1015.0)
  assert_false(journal().any(fn(e) { e is Boundary(_, _) }))
  journal_work(Frame({ tree: 0.0, messages: 0.0, build: 12.0, layout: 1.0, paint: 1.0, nodes: 3, insts: 9, made: 0, let_go: 0, laid: 0, measured: 0, passes: 0, again: "", bindings: 0, why: "built" }), 1020.0, 1034.0)
  journal_work(Present, 1034.0, 1035.0)
  journal_seal(Presented, 1035.0)
  let h = hangs()
  assert_eq(h.length(), 1, msg=Repr(h).to_string())
  assert_eq(h[0].trigger, LateFrame)
  assert_eq(h[0].sealed_by, Presented)
  assert_eq(h[0].start, 1000.0)
  assert_eq(h[0].work_ms, 30.0)
  assert_eq(h[0].contributors.map(fn(w) { w.what.name() }), ["key", "frame", "present"])
}

///|
test "a frame whose work is under its budget is no hang, however long since it was asked for" {
  let (_, _) = journal_start()
  defer set_work_clock(None)
  journal_dirty_at.val = 1000.0
  journal_work(Frame({ tree: 0.0, messages: 0.0, build: 8.0, layout: 1.0, paint: 1.0, nodes: 3, insts: 9, made: 0, let_go: 0, laid: 0, measured: 0, passes: 0, again: "", bindings: 0, why: "" }), 1200.0, 1210.0)
  journal_work(Present, 1210.0, 1211.0)
  journal_seal(Presented, 1211.0)
  assert_eq(hangs(), [])
}

///|
test "closed with no frame, one piece at least the budget is blocking work; under it, none" {
  let (_, clock) = journal_start()
  defer set_work_clock(None)
  view_event_said(fn() {  }, fn() { clock.val += 20.0 }, what="host")
  assert_eq(hangs(), [])
  view_event_said(fn() {  }, fn() { clock.val += 30.0 }, what="messages")
  let h = hangs()
  assert_eq(h.length(), 1)
  assert_eq(h[0].trigger, Blocking)
  assert_eq(h[0].contributors.map(fn(w) { w.what.name() }), ["messages"])
}

///|
test "short events are folded, their count and work kept, and still count toward a frame's budget" {
  let (_, _) = journal_start()
  defer set_work_clock(None)
  for i in 0..<40 {
    let s = 1000.0 + i.to_double()
    journal_work(Event("touch-move"), s, s + 0.5)
  }
  journal_work(Frame({ tree: 0.0, messages: 0.0, build: 4.0, layout: 0.0, paint: 1.0, nodes: 1, insts: 1, made: 0, let_go: 0, laid: 0, measured: 0, passes: 0, again: "", bindings: 0, why: "" }), 1040.0, 1045.0)
  journal_seal(Presented, 1045.0)
  let j = journal()
  assert_eq(j[0], Work({ what: Small(40, 20.0), start: 1000.0, end: 1039.5, notes: [] }))
  let h = hangs()
  assert_eq(h.length(), 1)
  assert_eq(h[0].trigger, LateFrame)
  assert_eq((h[0].small, h[0].small_ms, h[0].work_ms), (40, 20.0, 25.0))
}

///|
test "a frame's interval closes as it is presented; asked for again as it ends, the next is waited on from there" {
  let (t, clock) = journal_start()
  defer set_work_clock(None)
  t.draw()
  let j = journal()
  assert_true(j.any(fn(e) { e is Boundary(Presented, 1000.0) }), msg=Repr(j).to_string())
  // a frame asked for between frames: waited on from then
  clock.val = 1100.0
  h_request_frame()
  assert_eq(journal_dirty_at.val, 1100.0)
  t.draw()
  // presented: none waited on, unless the frame asked for another as it ran
  assert_true(journal_dirty_at.val < 0.0 || journal_dirty_at.val == 1100.0, msg=journal_dirty_at.val.to_string())
}

///|
test "an interval whose beginning the ring let go judges no budget, and says what it lost" {
  let (_, _) = journal_start()
  defer set_work_clock(None)
  for i in 0..<(journal_cap + 10) {
    let s = 1000.0 + i.to_double() * 2.0
    journal_work(Present, s, s + 0.02)
  }
  journal_seal(Presented, 1000.0 + (journal_cap + 10).to_double() * 2.0)
  assert_eq(hangs(), [])
  assert_eq(journal().length(), journal_cap)
}

///|
test "the app hidden closes its interval, and what it did while shown is said" {
  let (t, clock) = journal_start()
  defer set_work_clock(None)
  let said : Array[HangSummary] = []
  hang_summary_told(Some(fn(s) { said.push(s) }))
  view_event_said(fn() {  }, fn() { clock.val += 60.0 }, what="touch-up")
  t.draw()
  clock.val += 1000.0
  view_event_said(fn() {  }, fn() { journal_hidden.val = true }, what="app-state")
  assert_eq(said.length(), 1)
  assert_eq(said[0].stalls, 1)
  assert_eq(said[0].frames, 1)
  assert_eq(said[0].shown_ms, 1060.0)
  assert_true(journal().any(fn(e) { e is Boundary(Hidden, _) }))
}

///|
test "every frame presented is counted by what it waited on, a finger's moves and a layout before it told apart" {
  let (_, clock) = journal_start()
  defer set_work_clock(None)
  let said : Array[HangSummary] = []
  hang_summary_told(Some(fn(s) { said.push(s) }))
  // (the bands written out are the bounds')
  for i in 0..<frame_band_ms.length() {
    assert_eq((frame_band(frame_band_ms[i] - 0.5), frame_band(frame_band_ms[i])), (i, i + 1))
  }
  assert_eq(journal_bands.length(), 4 * (frame_band_ms.length() + 1))
  let frame = fn(start : Double, ms : Double, laid : Bool) {
    journal_laid.val = laid
    journal_work(Frame({ tree: 0.0, messages: 0.0, build: ms, layout: 0.0, paint: 0.0, nodes: 1, insts: 1, made: 0, let_go: 0, laid: 0, measured: 0, passes: 0, again: "", bindings: 0, why: "" }), start, start + ms)
    journal_seal(Presented, start + ms)
    journal_dirty_at.val = -1.0
  }
  // nothing moved, nothing laid out: 3 ms; 9 ms (over 120 a second's budget and no hang); 30 ms (a hang as well)
  frame(1000.0, 3.0, false)
  frame(1100.0, 9.0, false)
  frame(1200.0, 30.0, false)
  assert_eq(hangs().length(), 1)
  // a finger's move of 5 ms that asks for a frame of 6 ms laying out: 11 ms waited, under a hang's 24
  clock.val = 1300.0
  view_event_said(fn() {  }, fn() {
    clock.val += 5.0
    h_request_frame()
  }, what="touch-move")
  frame(1305.0, 6.0, true)
  // (the frame after it had no move of its own)
  frame(1400.0, 2.0, true)
  assert_eq(hangs().length(), 1)
  clock.val = 2000.0
  view_event_said(fn() {  }, fn() { journal_hidden.val = true }, what="app-state")
  assert_eq(said.length(), 1)
  assert_eq(said[0].still, [1, 0, 1, 0, 0, 1])
  assert_eq(said[0].still_laid, [1, 0, 0, 0, 0, 0])
  assert_eq(said[0].moved, [0, 0, 0, 0, 0, 0])
  assert_eq(said[0].moved_laid, [0, 0, 1, 0, 0, 0])
  let j = said[0].json().stringify()
  assert_true(j.contains("\"frames_by_ms\":{") && j.contains("\"bounds\":[4,8,12,16,24]"), msg=j)
  assert_true(j.contains("\"still\":[1,0,1,0,0,1]") && j.contains("\"moved_laid\":[0,0,1,0,0,0]"), msg=j)
  // (counted from none again once said)
  frame(2100.0, 3.0, false)
  clock.val = 3000.0
  view_event_said(fn() {  }, fn() { journal_hidden.val = true }, what="app-state")
  assert_eq(said[1].still, [1, 0, 0, 0, 0, 0])
  assert_eq(said[1].moved_laid, [0, 0, 0, 0, 0, 0])
}

///|
test "of a frame's why, the code it names alone: no key of what is shown" {
  assert_eq(
    journal_places("the clock read at @mbui/src/sf:motion.mbt:12:3-12:20 (row:chat-01HX, told at page.mbt:40)"),
    " @mbui/src/sf:motion.mbt:12:3-12:20 page.mbt:40",
  )
  assert_eq(journal_places("what it read changed"), "")
}

///|
test "a hang as JSON: its rule, times from its start, each contributor's kind and a frame's parts" {
  let (_, _) = journal_start()
  defer set_work_clock(None)
  journal_work(Frame({ tree: 1.0, messages: 2.0, build: 50.0, layout: 3.0, paint: 4.0, nodes: 7, insts: 8, made: 0, let_go: 0, laid: 0, measured: 0, passes: 0, again: "", bindings: 0, why: "built a.mbt:1" }), 1000.0, 1060.0)
  journal_seal(Presented, 1061.0)
  let j = hangs()[0].json().stringify()
  assert_true(j.contains("\"trigger\":\"stall\""), msg=j)
  assert_true(j.contains("\"kind\":\"frame\"") && j.contains("\"build_ms\":50") && j.contains("\"why\":\"built a.mbt:1\""), msg=j)
}

///|
test "many short parts of a kind, each under 1 ms (0.1 at least), summed: what a burst of messages went on is kept" {
  let (_, clock) = journal_start()
  defer set_work_clock(None)
  let told : Array[Hang] = []
  hangs_told(Some(fn(h) { told.push(h) }))
  view_event_said(fn() {  }, fn() {
    for _ in 0..<200 {
      @hostapi.work_part(fn() { "core topic chat delta" }, fn() { clock.val += 0.3 })
    }
  }, what="messages")
  assert_eq(told.length(), 1)
  assert_eq(told[0].contributors[0].notes.length(), 1)
  let (part, ms) = told[0].contributors[0].notes[0]
  assert_eq(part, "core topic chat delta")
  assert_true(ms > 59.9 && ms < 60.1, msg=ms.to_string())
}

///|
test "a hang says what the app showed as its interval was sealed, not what it shows as it is told; none said, no page" {
  let (_, clock) = journal_start()
  defer set_work_clock(None)
  let told : Array[Hang] = []
  hangs_told(Some(fn(h) { told.push(h) }))
  // (none said yet: its JSON has no page, its line none)
  view_event_said(fn() {  }, fn() { clock.val += 60.0 }, what="touch-up")
  assert_eq(told[0].page, "")
  assert_false(told[0].json().stringify().contains("\"page\""), msg=told[0].json().stringify())
  assert_false(told[0].said().contains("page="), msg=told[0].said())
  journal_shows("Home")
  journal_shows("Chat")
  // a frame asked for while Chat shows, the page changed as the frame runs (its work under way), sealed after
  view_event_said(fn() {  }, fn() {
    clock.val += 15.0
    h_request_frame()
  }, what="key")
  journal_work(Frame({ tree: 0.0, messages: 0.0, build: 40.0, layout: 1.0, paint: 1.0, nodes: 3, insts: 9, made: 0, let_go: 0, laid: 0, measured: 0, passes: 0, again: "", bindings: 0, why: "" }), 1080.0, 1122.0)
  journal_shows("Setting Usage")
  journal_seal(Presented, 1123.0)
  assert_eq(told.length(), 2)
  assert_eq(told[1].page, "Setting Usage")
  // (what a gate held and sends later says the one sealed under, whatever shows by then)
  journal_shows("Home")
  assert_eq(told[1].page, "Setting Usage")
  let j = told[1].json().stringify()
  assert_true(j.contains("\"page\":\"Setting Usage\""), msg=j)
  assert_true(told[1].said().contains("phase=startup page=Setting Usage active="), msg=told[1].said())
  assert_eq(journal_shown(), "Home")
}

///|
test "a hang says how the app laid out what it showed and the window's size as its interval was sealed; none said, none" {
  let (_, clock) = journal_start()
  defer set_work_clock(None)
  let told : Array[Hang] = []
  hangs_told(Some(fn(h) { told.push(h) }))
  view_event_said(fn() {  }, fn() { clock.val += 60.0 }, what="touch-up")
  let none = told[0].json().stringify()
  assert_false(none.contains("\"arranged\"") || none.contains("\"window_w\""), msg=none)
  assert_false(told[0].said().contains("arranged=") || told[0].said().contains("window="), msg=told[0].said())
  journal_arranged("Medium", 600.0, 900.0)
  view_event_said(fn() {  }, fn() { clock.val += 60.0 }, what="touch-up")
  // (told again as the window changes: the one said as the next is sealed)
  journal_arranged("Large", 1280.4, 800.0)
  assert_eq((told[1].arranged, told[1].window_w, told[1].window_h), ("Medium", 600.0, 900.0))
  let j = told[1].json().stringify()
  assert_true(j.contains("\"arranged\":\"Medium\"") && j.contains("\"window_w\":600") && j.contains("\"window_h\":900"), msg=j)
  assert_true(told[1].said().contains(" arranged=Medium window=600x900 active="), msg=told[1].said())
  view_event_said(fn() {  }, fn() { clock.val += 60.0 }, what="touch-up")
  assert_true(told[2].said().contains(" arranged=Large window=1280x800 active="), msg=told[2].said())
}

///|
test "the summary's counts by what was shown add up to its counts in all, and are counted from none once said" {
  let (t, clock) = journal_start()
  defer set_work_clock(None)
  let said : Array[HangSummary] = []
  hang_summary_told(Some(fn(s) { said.push(s) }))
  // a frame before any name is said: under ""
  t.draw()
  journal_shows("Home")
  // a stall, closed idle; an event of 30 ms asking for a frame: a late frame, and the frame counted
  view_event_said(fn() {  }, fn() { clock.val += 60.0 }, what="touch-up")
  view_event_said(fn() {  }, fn() {
    clock.val += 30.0
    h_request_frame()
  }, what="key")
  t.draw()
  t.draw()
  journal_shows("Chat")
  // blocking work, closed idle; a frame
  view_event_said(fn() {  }, fn() { clock.val += 30.0 }, what="messages")
  t.draw()
  journal_shows("Home")
  t.draw()
  clock.val += 1000.0
  view_event_said(fn() {  }, fn() { journal_hidden.val = true }, what="app-state")
  assert_eq(said.length(), 1)
  let s = said[0]
  assert_eq((s.stalls, s.late, s.blocking), (1, 1, 1))
  let sum = fn(k : Int) { s.by_page.fold(init=0, fn(n, p) { n + [p.1, p.2, p.3, p.4][k] }) }
  assert_eq((sum(0), sum(1), sum(2), sum(3)), (s.frames, s.stalls, s.late, s.blocking))
  assert_eq(s.by_page.map(fn(p) { p.0 }), ["", "Home", "Chat"])
  assert_eq(s.by_page[1].2, 1)
  assert_eq(s.by_page[1].3, 1)
  assert_eq(s.by_page[2].4, 1)
  let j = s.json().stringify()
  assert_true(j.contains("\"by_page\":{\"\":[") && j.contains("\"Chat\":["), msg=j)
  // (counted from none again once said, the one shown now first)
  t.draw()
  clock.val += 1000.0
  view_event_said(fn() {  }, fn() { journal_hidden.val = true }, what="app-state")
  assert_eq(said[1].by_page.map(fn(p) { p.0 }), ["Home"])
  assert_eq(said[1].by_page[0].1, said[1].frames)
}

///|
test "past 32 names what the app shows is other; a run begun again keeps none" {
  let (_, _) = journal_start()
  defer set_work_clock(None)
  for i in 0..<32 {
    journal_shows("Page \{i}")
    assert_eq(journal_shown(), "Page \{i}")
  }
  journal_shows("Page thirtythree")
  assert_eq(journal_shown(), "other")
  journal_shows("Page 0")
  assert_eq(journal_shown(), "Page 0")
  journal_shows("Page thirtyfour")
  assert_eq(journal_shown(), "other")
  shown_counts[shown_slot.val * 4] += 1
  journal_reset()
  assert_eq(journal_shown(), "")
  assert_eq(shown_names, [])
  assert_true(shown_counts.iter().all(fn(k) { k == 0 }))
  journal_shows("Chat")
  assert_eq(journal_shown(), "Chat")
}

///|
test "what the window's tree took as a frame brought it is that frame's (FramePerf's tree_ms), as the journal has it, none of the old view's build, layout or paint" {
  let (t, clock) = journal_start()
  defer set_work_clock(None)
  let wide = @signals.signal(100.0)
  set_view_app(fn(root) {
    root.box(fn(b) {
      b
      .width(
        By(fn() {
          let w = wide.get()
          // (each time it is worked out: 7 ms by the work clock)
          clock.val += 7.0
          Some(w)
        }),
      )
      .height(Is(Some(20.0)))
      |> ignore
    })
    |> ignore
  })
  t.draw()
  let laid_before = view_app.val.unwrap().work().laid
  wide.set(200.0)
  t.frame()
  let p = t.frame_perf()
  // (worked out again as the frame brought the tree, before the old view's own work: its 7 ms the tree's)
  assert_eq(p.tree_ms, 7.0)
  assert_eq(p.build_ms + p.layout_ms + p.paint_ms, 0.0)
  assert_eq(p.tree_laid, view_app.val.unwrap().work().laid - laid_before)
  assert_true(p.tree_laid > 0, msg=Repr(p).to_string())
  // (the journal's frame says the same of it)
  let trees = journal().filter_map(fn(e) {
    match e {
      Work({ what: Frame(f), .. }) => Some(f.tree)
      _ => None
    }
  })
  assert_eq(trees.last(), Some(7.0))
}

///|
/// A run of six nodes in the window's tree begun (Tester::new) and drawn: what its first frame's perf says of the tree's
/// nodes laid out and the steps' time.
fn perf_first_frame() -> (Int, Double) {
  let t = Tester::new(journal_scene)
  set_view_app(fn(root) {
    for i in 0..<6 {
      root.box(fn(b) { b.width(Is(Some(10.0 + i.to_double()))).height(Is(Some(20.0))) |> ignore }) |> ignore
    }
  })
  let first : Ref[(Int, Double)?] = Ref(None)
  t.each_frame(
    Some(fn() {
      if first.val is None {
        let p = t.frame_perf()
        first.val = Some((p.tree_laid, p.input_ms))
      }
    }),
  )
  t.draw()
  t.each_frame(None)
  first.val.unwrap()
}

///|
test "a run begun again takes nothing of the run before's into its first frame's perf: no steps' time, its tree's nodes laid out counted from none" {
  let (laid, input) = perf_first_frame()
  assert_true(laid >= 3, msg="nodes laid out by the first frame: \{laid}")
  assert_eq(input, 0.0)
  // (as a run before left them: its steps' time no frame took yet, its tree's count of nodes laid out at 3)
  perf_tree.laid_at = 3
  perf_tree.input_since = 5.0
  assert_eq(perf_first_frame(), (laid, 0.0))
}

///|
test "what the drawing side did is said with the summary where its host said any, and counted from none once said" {
  let (t, clock) = journal_start()
  defer set_work_clock(None)
  gpu_dropped_seen.val = 0
  let said : Array[HangSummary] = []
  hang_summary_told(Some(fn(s) { said.push(s) }))
  t.draw()
  // (a Tester's host knows no GPU time and drops no frame: nothing of it said)
  clock.val += 1000.0
  view_event_said(fn() {  }, fn() { journal_hidden.val = true }, what="app-state")
  assert_eq(said.length(), 1)
  assert_eq(said[0].gpu.timed, 0)
  assert_false(said[0].json().stringify().contains("\"gpu\""), msg=said[0].json().stringify())
  // a host that does: frames drawn in 5, 12 and 30 ms of the GPU's, two never drawn
  t.draw()
  gpu_frames_count(5.0, 0)
  gpu_frames_count(12.0, 1)
  gpu_frames_count(30.0, 2)
  clock.val += 1000.0
  view_event_said(fn() {  }, fn() { journal_hidden.val = true }, what="app-state")
  assert_eq(said.length(), 2)
  assert_eq(said[1].gpu, {
    timed: 3,
    over_120: 2,
    over_60: 1,
    over_hang: 1,
    worst_ms: 30.0,
    dropped: 2,
  })
  let j = said[1].json().stringify()
  assert_true(
    j.contains(
      "\"gpu\":{\"frames\":3,\"over_8ms\":2,\"over_16ms\":1,\"over_24ms\":1,\"worst_ms\":30,\"dropped\":2,\"by_page\":{\"\" :[3,2,1,1,30,2]}}".replace(old="\"\" :[", new="\"\":["),
    ),
    msg=j,
  )
  // (counted from none once said)
  t.draw()
  clock.val += 1000.0
  view_event_said(fn() {  }, fn() { journal_hidden.val = true }, what="app-state")
  assert_eq(said[2].gpu.timed, 0)
  assert_eq(said[2].gpu.dropped, 0)
}

///|
test "per-piece thread cpu time is kept in notes and ui_hang JSON even below 1ms when wall >= 4ms, and omitted when unavailable" {
  let (_, clock) = journal_start()
  defer set_work_clock(None)
  let cpu = Ref(10.0)
  thread_cpu_clock.val = Some(fn() { cpu.val })
  defer { thread_cpu_clock.val = None }
  let told : Array[Hang] = []
  hangs_told(Some(fn(h) { told.push(h) }))
  // wall = 20ms, cpu = 0.3ms (< journal_floor_ms 1.0ms): preemption case must still record "cpu": 0.3
  view_event_said(fn() {  }, fn() {
    clock.val += 20.0
    cpu.val += 0.3
    h_request_frame()
  }, what="touch-move")
  journal_work(
    Frame({ tree: 0.0, messages: 0.0, build: 10.0, layout: 0.0, paint: 0.0, nodes: 1, insts: 1, made: 0, let_go: 0, laid: 0, measured: 0, passes: 0, again: "", bindings: 0, why: "" }),
    1020.0,
    1030.0,
    cpu_ms=9.4,
  )
  journal_seal(Presented, 1030.0)
  journal_dirty_at.val = -1.0
  assert_eq(told.length(), 1)
  let w0 = told[0].contributors[0]
  assert_eq(w0.notes, [("cpu", 0.3)])
  let j = told[0].json().stringify()
  assert_true(j.contains("\"cpu\":0.3"), msg=j)
  assert_true(j.contains("\"cpu\":9.4"), msg=j)
  // default fake-clock mode (thread_cpu_clock = None -> -1.0): no "cpu" field emitted
  thread_cpu_clock.val = None
  view_event_said(fn() {  }, fn() { clock.val += 60.0 }, what="touch-up")
  assert_eq(told.length(), 2)
  assert_eq(told[1].contributors[0].notes, [])
  assert_false(told[1].json().stringify().contains("\"cpu\""), msg=told[1].json().stringify())
}

///|
test "frame_late populates late_to_screen in HangSummary and late_ms/gpu_ms/gpu_dropped on Frame contributor" {
  let (t, clock) = journal_start()
  defer set_work_clock(None)
  gpu_dropped_seen.val = 0
  let said : Array[HangSummary] = []
  let told : Array[Hang] = []
  hang_summary_told(Some(fn(s) { said.push(s) }))
  hangs_told(Some(fn(h) { told.push(h) }))
  journal_shows("Chat")
  // Frame with late=2.5ms (<4), no hang
  t.frame_late(2.5)
  t.frame(ms=first_frame_ms)
  // Frame with late=12.4ms (8..16) and GPU 28.5ms (new GPU-only hang)
  t.frame_late(12.4)
  gpu_frames_count(28.5, 0)
  t.frame(ms=first_frame_ms)
  // Frame with same 28.5ms GPU value (deduplicated: no second GPU-only hang) and late=26.2ms (>=24)
  t.frame_late(26.2)
  gpu_frames_count(28.5, 0)
  t.frame(ms=first_frame_ms)
  // Frame with dropped delta=1 triggers GPU-only hang even with same gms
  t.frame_late(0.0)
  gpu_frames_count(28.5, 1)
  t.frame(ms=first_frame_ms)
  assert_eq(told.length(), 2)
  let j0 = told[0].json().stringify()
  assert_true(j0.contains("\"late_ms\":12.4"), msg=j0)
  assert_true(j0.contains("\"gpu_ms\":28.5"), msg=j0)
  assert_true(j0.contains("\"gpu_only\":true"), msg=j0)
  let j1 = told[1].json().stringify()
  assert_true(j1.contains("\"gpu_dropped\":1"), msg=j1)
  assert_true(j1.contains("\"gpu_only\":true"), msg=j1)
  clock.val += 1000.0
  view_event_said(fn() {  }, fn() { journal_hidden.val = true }, what="app-state")
  assert_eq(said.length(), 1)
  let sj = said[0].json().stringify()
  assert_true(
    sj.contains("\"late_to_screen\":{\"bounds\":[4,8,16,24],\"counts\":[1,0,1,0,1],\"worst_ms\":26.2}"),
    msg=sj,
  )
  assert_true(sj.contains("\"by_page\":{\"Chat\":[3,3,3,3,28.5,1]}"), msg=sj)
}

///|
test "long session auto-flushes HangSummary every 10 minutes and preserves current page name" {
  let (t, clock) = journal_start()
  defer set_work_clock(None)
  let said : Array[HangSummary] = []
  hang_summary_told(Some(fn(s) { said.push(s) }))
  journal_shows("Home")
  t.draw()
  assert_eq(said.length(), 0)
  // Advance 9 minutes: no roll yet
  clock.val += 540000.0
  t.draw()
  assert_eq(said.length(), 0)
  // Advance past 10 minutes: rolls summary and resets counts while preserving "Home"
  clock.val += 70000.0
  t.draw()
  assert_eq(said.length(), 1)
  assert_eq(said[0].frames, 3)
  assert_eq(said[0].by_page.map(fn(p) { p.0 }), ["Home"])
  assert_eq(journal_shown(), "Home")
  // Subsequent frame starts a fresh window under "Home"
  clock.val += 1000.0
  t.draw()
  clock.val += 1000.0
  view_event_said(fn() {  }, fn() { journal_hidden.val = true }, what="app-state")
  assert_eq(said.length(), 2)
  assert_eq(said[1].frames, 1)
  assert_eq(said[1].by_page.map(fn(p) { p.0 }), ["Home"])
}

///|
test "mem_peak_mb is sampled into HangSummary JSON and omitted when host reports <= 0" {
  let (t, clock) = journal_start()
  defer set_work_clock(None)
  let said : Array[HangSummary] = []
  hang_summary_told(Some(fn(s) { said.push(s) }))
  // Default FakeHost returns -1.0 -> omitted
  t.draw()
  clock.val += 1000.0
  view_event_said(fn() {  }, fn() { journal_hidden.val = true }, what="app-state")
  assert_false(said[0].json().stringify().contains("\"mem_peak_mb\""), msg=said[0].json().stringify())
  // With sampled memory values, peak is emitted and reset between windows
  let mem = Ref(128.4)
  mem_mb_clock.val = Some(fn() { mem.val })
  defer { mem_mb_clock.val = None }
  t.draw()
  mem.val = 256.7
  clock.val += 1000.0
  view_event_said(fn() {  }, fn() { journal_hidden.val = true }, what="app-state")
  assert_true(said[1].json().stringify().contains("\"mem_peak_mb\":256.7"), msg=said[1].json().stringify())
}

///|
test "after_build callbacks are wrapped in work_part with sanitized key names" {
  let clock = Ref(1000.0)
  let t = Tester::new(fn(c) {
    c.box(w=Fill(1.0), h=Fill(1.0), fn() { c.text("x", wrap=false) |> ignore }) |> ignore
    c.after_build("menu-bar", fn() { clock.val += 15.0 })
    c.after_build("tell/secret-id-123", fn() { clock.val += 12.0 })
  })
  journal_reset()
  set_work_clock(Some(fn() { clock.val }))
  defer set_work_clock(None)
  let told : Array[Hang] = []
  hangs_told(Some(fn(h) { told.push(h) }))
  t.draw()
  assert_eq(told.length(), 1)
  let j = told[0].json().stringify()
  assert_true(j.contains("\"part\":\"after menu-bar\",\"ms\":15"), msg=j)
  assert_true(j.contains("\"part\":\"after tell\",\"ms\":12"), msg=j)
  assert_false(j.contains("secret-id-123"), msg=j)
}

///|
test "display_hz is emitted in Hang and HangSummary JSON when host reports a positive rate, and omitted when 0" {
  let (t, clock) = journal_start()
  defer set_work_clock(None)
  let hangs_said : Array[Hang] = []
  let summaries : Array[HangSummary] = []
  hangs_told(Some(fn(h) { hangs_said.push(h) }))
  hang_summary_told(Some(fn(s) { summaries.push(s) }))
  // default fake host returns 0.0: omitted from both JSON payloads
  t.draw()
  view_event_said(fn() {  }, fn() { clock.val += 60.0 }, what="touch-down")
  clock.val += 1000.0
  view_event_said(fn() {  }, fn() { journal_hidden.val = true }, what="app-state")
  assert_eq(hangs_said.length(), 1)
  assert_eq(summaries.length(), 1)
  assert_false(hangs_said[0].json().stringify().contains("\"display_hz\""), msg=hangs_said[0].json().stringify())
  assert_false(summaries[0].json().stringify().contains("\"display_hz\""), msg=summaries[0].json().stringify())
  // host reports 119.88 Hz: rounded to 120 in both Hang and HangSummary JSON
  t.fake.display_hz = 119.88
  t.draw()
  view_event_said(fn() {  }, fn() { clock.val += 60.0 }, what="touch-down")
  clock.val += 1000.0
  view_event_said(fn() {  }, fn() { journal_hidden.val = true }, what="app-state")
  assert_eq(hangs_said.length(), 2)
  assert_eq(summaries.length(), 2)
  assert_true(hangs_said[1].json().stringify().contains("\"display_hz\":120"), msg=hangs_said[1].json().stringify())
  assert_true(summaries[1].json().stringify().contains("\"display_hz\":120"), msg=summaries[1].json().stringify())
}

///|
test "present contributor records present/host sub-part separately from frame notes" {
  let t = Tester::new(fn(c) { c.text("present parts") |> ignore })
  t.draw()
  let told : Array[Hang] = []
  hangs_told(Some(fn(h) { told.push(h) }))
  t.fake.present_ms = 60.0
  t.draw()
  assert_eq(told.length(), 1)
  let present_c = told[0].contributors.filter(fn(w) { w.what == Present })
  assert_eq(present_c.length(), 1)
  assert_eq(present_c[0].notes.length(), 1)
  assert_eq(present_c[0].notes[0].0, "present/host")
  assert_eq(journal_ms(present_c[0].notes[0].1), 60.0)
  let j = told[0].json().stringify()
  assert_true(j.contains("\"part\":\"present/host\",\"ms\":60"), msg=j)
}

///|
test "paint glyphs telemetry records exact cache-miss ms on full and paint-only frames, zero on all-hit, no bleed" {
  let label = @signals.signal("")
  let ink = @signals.signal(0xFF111111L)
  let t = Tester::tree(fn(root) {
    root.box(fn(b) {
      b.words(By(fn() { label.get() })).ink(By(fn() { ink.get() })) |> ignore
    })
    |> ignore
  })
  let find_frame_notes = fn() -> Array[(String, Double)] {
    let entries = journal()
    let mut i = entries.length() - 1
    while i >= 0 {
      match entries[i] {
        Work({ what: Frame(_), notes, .. }) => return notes
        _ => ()
      }
      i -= 1
    }
    []
  }
  // 1. Full frame with 3 distinct glyph misses ("a", "b", "c") at 4.0 ms each => 12.0 ms.
  t.fake.glyph_ms = 4.0
  label.set("abc")
  t.draw()
  let n1 = find_frame_notes()
  let pg1 = n1.filter(fn(p) { p.0 == "paint glyphs" })
  assert_eq(pg1.length(), 1, msg="expected paint glyphs note on full frame")
  assert_eq(journal_ms(pg1[0].1), 12.0)

  // 2. All-hit frame (changing ink repaints the same already-cached glyphs): no "paint glyphs" note and no bleed.
  t.clock_frame()
  ink.set(0xFF222222L)
  t.clock_frame()
  let n2 = find_frame_notes()
  let pg2 = n2.filter(fn(p) { p.0 == "paint glyphs" })
  assert_eq(pg2.length(), 0, msg="expected no paint glyphs on all-hit frame")

  // 3. Standalone repaint frame (`paint_frame`, alone=true) after evicting atlas: re-rasterizes 3 glyphs => 12.0 ms.
  let alone_before = paints_alone.val
  glyphs_forget()
  ink.set(0xFF333333L)
  t.clock_frame()
  assert_eq(paints_alone.val - alone_before, 1, msg=t.built_why())
  let n3 = find_frame_notes()
  let pg3 = n3.filter(fn(p) { p.0 == "paint glyphs" })
  assert_eq(pg3.length(), 1, msg="expected paint glyphs note on paint-only frame")
  assert_eq(journal_ms(pg3[0].1), 12.0)

  // 4. Subsequent frame with 2 new glyphs ("d", "e") => 8.0 ms (no bleed from previous 12.0 ms).
  label.set("abcde")
  t.draw()
  let n4 = find_frame_notes()
  let pg4 = n4.filter(fn(p) { p.0 == "paint glyphs" })
  assert_eq(pg4.length(), 1, msg="expected paint glyphs note on incremental frame")
  assert_eq(journal_ms(pg4[0].1), 8.0)
}

///|
test "background app-state transitions emit one summary, isolate 27-min messages, report real background stalls separately, and resume cleanly" {
  let clock = Ref(1000.0)
  let slow_frame = Ref(false)
  let t = Tester::new(fn(c) {
    journal_scene(c)
    if slow_frame.val {
      clock.val += 30.0
    }
  })
  journal_reset()
  set_work_clock(Some(fn() { clock.val }))
  defer set_work_clock(None)
  let hangs_said : Array[Hang] = []
  let summaries : Array[HangSummary] = []
  hangs_told(Some(fn(h) { hangs_said.push(h) }))
  hang_summary_told(Some(fn(s) { summaries.push(s) }))
  journal_shows("Chat")
  // Foreground active (3 = shown | front)
  view_event_said(fn() {  }, fn() { on_app_state(3) }, what="app-state")
  clock.val += 5.0
  t.clock_frame()
  assert_eq(summaries.length(), 0)
  // 1. Falling edge 3 -> 0 emits exactly 1 summary; subsequent hidden states 4 -> 0 emit no duplicate summaries
  clock.val += 100.0
  view_event_said(fn() {  }, fn() { on_app_state(0) }, what="app-state")
  assert_eq(summaries.length(), 1)
  assert_eq(summaries[0].frames, 1)
  clock.val += 100.0
  view_event_said(fn() {  }, fn() { on_app_state(4) }, what="app-state")
  clock.val += 100.0
  view_event_said(fn() {  }, fn() { on_app_state(0) }, what="app-state")
  assert_eq(summaries.length(), 1)

  // 2. Background messages over 27 minutes (1,620,000 ms), each 10ms and requesting a frame:
  //    never splice into a single interval, zero false hangs, zero summary roll
  for i in 0..<6 {
    ignore(i)
    clock.val += 270000.0
    view_event_said(fn() {  }, fn() {
      clock.val += 10.0
      h_request_frame()
    }, what="messages")
  }
  assert_eq(hangs_said.length(), 0)
  assert_eq(summaries.length(), 1)

  // 3. Real single-piece background hangs (60ms Stall and 30ms Blocking) are reported independently
  //    without polluting shown_ms / work_ms / by_page of the next foreground summary
  clock.val += 10000.0
  view_event_said(fn() {  }, fn() { clock.val += 60.0 }, what="messages")
  assert_eq(hangs_said.length(), 1)
  assert_eq(hangs_said[0].trigger, Stall)
  assert_eq(hangs_said[0].sealed_by, Hidden)
  assert_true(hangs_said[0].end - hangs_said[0].start < 100.0)

  clock.val += 10000.0
  view_event_said(fn() {  }, fn() { clock.val += 30.0 }, what="messages")
  assert_eq(hangs_said.length(), 2)
  assert_eq(hangs_said[1].trigger, Blocking)
  assert_eq(hangs_said[1].sealed_by, Hidden)
  assert_true(hangs_said[1].end - hangs_said[1].start < 100.0)

  // 5. Return to foreground (3): first frame timed normally without background shown_ms/work_ms bleed,
  //    and subsequent real slow frame is reported normally
  clock.val += 10000.0
  let fg_start = clock.val
  view_event_said(fn() {  }, fn() { on_app_state(3) }, what="app-state")
  clock.val += 5.0
  t.clock_frame()
  assert_eq(hangs_said.length(), 2)
  // Real slow foreground frame (30ms)
  slow_frame.val = true
  clock.val += 16.0
  t.clock_frame()
  slow_frame.val = false
  assert_eq(hangs_said.length(), 3)
  assert_eq(hangs_said[2].trigger, LateFrame)
  // Hide again: summary must only cover the foreground window since fg_start (not the 27-min background span)
  clock.val += 100.0
  let fg_end = clock.val
  view_event_said(fn() {  }, fn() { on_app_state(0) }, what="app-state")
  assert_eq(summaries.length(), 2)
  assert_true(summaries[1].shown_ms <= fg_end - fg_start + 1.0, msg="shown_ms=\{summaries[1].shown_ms}")
  assert_eq(summaries[1].frames, 2)
  assert_eq(summaries[1].stalls, 0)
  assert_eq(summaries[1].blocking, 0)
  assert_eq(summaries[1].late, 1)
}

///|
test "synchronous hide during frame closes cleanly in journal_frame_ended and emits summary" {
  let clock = Ref(1000.0)
  let hide_this_frame = Ref(false)
  let t = Tester::new(fn(c) {
    c.text("sync hide") |> ignore
    if hide_this_frame.val {
      hide_this_frame.val = false
      on_app_state(0)
    }
  })
  journal_reset()
  set_work_clock(Some(fn() { clock.val }))
  defer set_work_clock(None)
  let summaries : Array[HangSummary] = []
  hang_summary_told(Some(fn(s) { summaries.push(s) }))
  view_event_said(fn() {  }, fn() { on_app_state(3) }, what="app-state")
  clock.val += 10.0
  t.clock_frame()
  assert_eq(summaries.length(), 0)
  // Hide synchronously inside the next frame's build
  hide_this_frame.val = true
  clock.val += 16.0
  t.clock_frame()
  assert_eq(summaries.length(), 1)
  assert_eq(summaries[0].frames, 2)
  assert_false(journal_hidden.val)
  assert_true(journal_away.val)
}

///|
test "falling-edge hide preserves pending visible-interval stall in HangSummary" {
  let (_, clock) = journal_start()
  defer set_work_clock(None)
  let hangs_said : Array[Hang] = []
  let summaries : Array[HangSummary] = []
  hangs_told(Some(fn(h) { hangs_said.push(h) }))
  hang_summary_told(Some(fn(s) { summaries.push(s) }))
  view_event_said(fn() {  }, fn() { on_app_state(3) }, what="app-state")
  // Visible 60ms message asks for a frame, then app hides before that frame draws
  view_event_said(fn() {  }, fn() {
    clock.val += 60.0
    h_request_frame()
  }, what="messages")
  assert_eq(hangs_said.length(), 0)
  clock.val += 10.0
  view_event_said(fn() {  }, fn() { on_app_state(0) }, what="app-state")
  assert_eq(hangs_said.length(), 1)
  assert_eq(hangs_said[0].trigger, Stall)
  assert_eq(hangs_said[0].sealed_by, Hidden)
  assert_eq(summaries.length(), 1)
  assert_eq(summaries[0].stalls, 1)
}

///|
test "frame_hidden off-screen window frame does not pollute visible multi-window HangSummary" {
  let clock = Ref(1000.0)
  let slow = Ref(false)
  let t = Tester::new(fn(c) {
    journal_scene(c)
    if slow.val {
      clock.val += 60.0
    }
  })
  journal_reset()
  set_work_clock(Some(fn() { clock.val }))
  defer set_work_clock(None)
  let hangs_said : Array[Hang] = []
  let summaries : Array[HangSummary] = []
  hangs_told(Some(fn(h) { hangs_said.push(h) }))
  hang_summary_told(Some(fn(s) { summaries.push(s) }))
  journal_shows("Main")
  view_event_said(fn() {  }, fn() { on_app_state(3) }, what="app-state")
  clock.val += 5.0
  t.clock_frame()
  // Simulate hidden window (presenting=0) building an off-screen frame with a 60ms stall while another window is visible
  let hidden_flag = Ref(true)
  let h = @hostapi.host()
  let prev_hidden = h.frame_hidden
  h.frame_hidden = Some(fn() { hidden_flag.val })
  defer { h.frame_hidden = prev_hidden }
  slow.val = true
  clock.val += 16.0
  t.clock_frame()
  slow.val = false
  hidden_flag.val = false
  assert_eq(hangs_said.length(), 1)
  assert_eq(hangs_said[0].trigger, Stall)
  assert_eq(hangs_said[0].sealed_by, Hidden)
  // Hide app and verify foreground summary excludes the hidden-window frame and stall
  clock.val += 20.0
  view_event_said(fn() {  }, fn() { on_app_state(0) }, what="app-state")
  assert_eq(summaries.length(), 1)
  assert_eq(summaries[0].frames, 1)
  assert_eq(summaries[0].stalls, 0)
  assert_eq(summaries[0].by_page, [("Main", 1, 0, 0, 0)])
}

///|
test "stale cached slow GPU sample from background is ignored on first foreground frame, new sample counted" {
  let (t, clock) = journal_start()
  defer set_work_clock(None)
  let gpu_val = Ref(-1.0)
  let h = @hostapi.host()
  let prev_gpu = h.gpu_ms
  h.gpu_ms = fn() { gpu_val.val }
  defer { h.gpu_ms = prev_gpu }
  let hangs_said : Array[Hang] = []
  let summaries : Array[HangSummary] = []
  hangs_told(Some(fn(h) { hangs_said.push(h) }))
  hang_summary_told(Some(fn(s) { summaries.push(s) }))
  view_event_said(fn() {  }, fn() { on_app_state(3) }, what="app-state")
  clock.val += 5.0
  t.clock_frame()
  // Go to background and record a cached 30.0ms GPU sample
  clock.val += 10.0
  view_event_said(fn() {  }, fn() { on_app_state(0) }, what="app-state")
  assert_eq(summaries.length(), 1)
  gpu_val.val = 30.0
  clock.val += 16.0
  t.clock_frame()
  // Return to foreground: host still returns cached 30.0ms -> must be ignored (no gpu.timed, no fake LateFrame)
  clock.val += 100.0
  view_event_said(fn() {  }, fn() { on_app_state(3) }, what="app-state")
  clock.val += 16.0
  t.clock_frame()
  assert_eq(hangs_said.length(), 0)
  clock.val += 10.0
  view_event_said(fn() {  }, fn() { on_app_state(0) }, what="app-state")
  assert_eq(summaries.length(), 2)
  assert_eq(summaries[1].gpu.timed, 0)
  assert_eq(summaries[1].gpu.over_hang, 0)
  // Return again with a fresh 31.0ms GPU sample -> counted and triggers LateFrame
  clock.val += 100.0
  view_event_said(fn() {  }, fn() { on_app_state(3) }, what="app-state")
  gpu_val.val = 31.0
  clock.val += 16.0
  t.clock_frame()
  assert_eq(hangs_said.length(), 1)
  assert_eq(hangs_said[0].trigger, LateFrame)
  clock.val += 10.0
  view_event_said(fn() {  }, fn() { on_app_state(0) }, what="app-state")
  assert_eq(summaries.length(), 3)
  assert_eq(summaries[2].gpu.timed, 1)
  assert_eq(summaries[2].gpu.over_hang, 1)
}

///|
test "off-screen hidden window frame preserves pending visible-window stall interval" {
  let (t, clock) = journal_start()
  defer set_work_clock(None)
  let summaries : Array[HangSummary] = []
  hang_summary_told(Some(fn(s) { summaries.push(s) }))
  t.clock_frame()
  view_event_said(fn() {  }, fn() {
    clock.val += 60.0
    h_request_frame()
  }, what="visible-input")
  let h = @hostapi.host()
  let old = h.frame_hidden
  defer { h.frame_hidden = old }
  h.frame_hidden = Some(fn() { true })
  t.clock_frame()
  h.frame_hidden = old
  t.clock_frame()
  on_app_state(0)
  assert_eq(summaries.length(), 1)
  assert_eq(summaries[0].stalls, 1)
}

///|
test "foreground no-sample clears stale GPU cache and background fast sample resets slow-frame dedup" {
  let (_, _) = journal_start()
  defer set_work_clock(None)
  // Case 1: async host invalidates old sample (-1.0) after resume, then publishes a new 30.0ms sample
  on_app_state(0)
  gpu_frames_count(30.0, 0)
  on_app_state(3)
  gpu_frames_count(-1.0, 0)
  gpu_frames_count(30.0, 0)
  assert_eq(gpu_frames_take().timed, 1)
  ignore(gpu_frame_consume())
  // Case 2: background slow sample (30.0) followed by background fast sample (6.0), then fresh foreground 30.0
  on_app_state(0)
  gpu_frames_count(30.0, 0)
  gpu_frames_count(6.0, 0)
  on_app_state(3)
  gpu_frames_count(30.0, 0)
  let (_, _, slow2) = gpu_frame_consume()
  assert_true(slow2)
}

///|
test "hidden main window does not skew visible sibling window's journal tree-work baseline" {
  let t = Tester::new(fn(_c) {  })
  t.check_looks(false)
  t.set_windows_in_process(true)
  set_view_app(fn(root) {
    root.box(fn(b) { b.words(Is("main")) |> ignore }) |> ignore
  })
  set_window_tree(fn(_wid, _) {
    fn(root) {
      for i in 0..<12 {
        root.box(fn(b) { b.words(Is(i.to_string())) |> ignore }) |> ignore
      }
    }
  })
  let wid = window_open_here("sibling")
  let h = @hostapi.host()
  let old = h.frame_hidden
  defer { h.frame_hidden = old }
  h.frame_hidden = Some(fn() { current_window_id() == 0 })
  t.clock_frame(ms=first_frame_ms)
  t.clock_frame(ms=first_frame_ms)
  let get_laid = fn() {
    let laid = Ref(0)
    t.in_window(wid, fn() {
      if view_app.val is Some(tree) { laid.val = tree.work().laid }
    })
    laid.val
  }
  let before = get_laid()
  t.clock_frame(ms=first_frame_ms)
  let expected = get_laid() - before
  let logs = journal().filter_map(fn(e) {
    match e {
      Work({ what: Frame(f), .. }) => Some(f.laid)
      _ => None
    }
  })
  assert_eq(expected, 0)
  assert_eq(logs[logs.length() - 1], expected)
}

///|
test "svg raster telemetry records first raster, skips cache hits, attributes image_decode_ahead, and does not bleed" {
  let clock = Ref(1000.0)
  let show_svg = Ref(false)
  let t = Tester::new(
    fn(c) {
      if show_svg.val {
        c.image("mem:svg_tel", w=Px(40.0), h=Px(40.0), fade=false) |> ignore
      }
    },
    w=100.0,
    h=100.0,
  )
  journal_reset()
  set_work_clock(Some(fn() { clock.val }))
  defer set_work_clock(None)
  let last_frame_notes = fn() -> Array[(String, Double)] {
    let entries = journal()
    let mut i = entries.length() - 1
    while i >= 0 {
      match entries[i] {
        Work({ what: Frame(_), notes, .. }) => return notes
        _ => ()
      }
      i -= 1
    }
    []
  }
  let last_event_notes = fn() -> Array[(String, Double)] {
    let entries = journal()
    let mut i = entries.length() - 1
    while i >= 0 {
      match entries[i] {
        Work({ what: Event(_), notes, .. }) => return notes
        _ => ()
      }
      i -= 1
    }
    []
  }
  let svg_bytes = @utf8.encode("<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'/>")
  add_vector_image("mem:svg_tel", svg_bytes, fn(_d, _px) {
    clock.val += 7.5
    Some((2, 2, FixedArray::make(16, b'\xFF')))
  })
  // 1. First rasterization in a frame records "svg raster" = 7.5 ms
  show_svg.val = true
  t.clock_frame()
  let n1 = last_frame_notes().filter(fn(p) { p.0 == "svg raster" })
  assert_eq(n1.length(), 1, msg="expected svg raster note on first draw")
  assert_eq(journal_ms(n1[0].1), 7.5)

  // 2. Subsequent frame with cached decode records nothing (no bleed)
  t.clock_frame()
  let n2 = last_frame_notes().filter(fn(p) { p.0 == "svg raster" })
  assert_eq(n2.length(), 0, msg="expected no svg raster note on cached frame")

  // 3. image_decode_ahead path attributes "svg raster" to the current event
  add_vector_image("mem:svg_ahead", svg_bytes, fn(_d, _px) {
    clock.val += 5.5
    Some((2, 2, FixedArray::make(16, b'\xFF')))
  })
  view_event_said(fn() {  }, fn() { image_decode_ahead("mem:svg_ahead", 64.0) }, what="decode-ahead")
  let n3 = last_event_notes().filter(fn(p) { p.0 == "svg raster" })
  assert_eq(n3.length(), 1, msg="expected svg raster note on image_decode_ahead event")
  assert_eq(journal_ms(n3[0].1), 5.5)

  // 4. Next frame has no bleed from image_decode_ahead
  t.clock_frame()
  let n4 = last_frame_notes().filter(fn(p) { p.0 == "svg raster" })
  assert_eq(n4.length(), 0, msg="expected no svg raster bleed into next frame")
}

///|
test "gif frame telemetry records unmade frame decodes, skips cached frames, and does not bleed across frames" {
  let two_frame_gif = Bytes::from_array([
    b'G', b'I', b'F', b'8', b'9', b'a', b'\x02', b'\x00', b'\x01', b'\x00', b'\x80', b'\x00', b'\x00',
    b'\xFF', b'\x00', b'\x00', b'\x00', b'\x00', b'\xFF',
    b'\x21', b'\xF9', b'\x04', b'\x00', b'\x0A', b'\x00', b'\x00', b'\x00', b'\x2C', b'\x00', b'\x00', b'\x00', b'\x00',
    b'\x02', b'\x00', b'\x01', b'\x00', b'\x00', b'\x02', b'\x02', b'\x04', b'\x0A', b'\x00',
    b'\x21', b'\xF9', b'\x04', b'\x00', b'\x0A', b'\x00', b'\x00', b'\x00', b'\x2C', b'\x00', b'\x00', b'\x00', b'\x00',
    b'\x02', b'\x00', b'\x01', b'\x00', b'\x00', b'\x02', b'\x02', b'\x4C', b'\x0A', b'\x00', b'\x3B',
  ])
  let clock = Ref(1000.0)
  let step = Ref(3.0)
  let t = Tester::new(
    fn(c) { c.image("mem:gif_tel", w=Px(20.0), h=Px(10.0), fade=false) |> ignore },
    w=100.0,
    h=100.0,
    images=[("mem:gif_tel", 2, 1), ("mem:gif_tel#0", 2, 1), ("mem:gif_tel#1", 2, 1)],
  )
  journal_reset()
  set_work_clock(Some(fn() {
    let v = clock.val
    clock.val += step.val
    v
  }))
  defer set_work_clock(None)
  let last_frame_notes = fn() -> Array[(String, Double)] {
    let entries = journal()
    let mut i = entries.length() - 1
    while i >= 0 {
      match entries[i] {
        Work({ what: Frame(_), notes, .. }) => return notes
        _ => ()
      }
      i -= 1
    }
    []
  }
  let last_event_notes = fn() -> Array[(String, Double)] {
    let entries = journal()
    let mut i = entries.length() - 1
    while i >= 0 {
      match entries[i] {
        Work({ what: Event(_), notes, .. }) => return notes
        _ => ()
      }
      i -= 1
    }
    []
  }
  // 1. add_image decodes frame 0 eagerly -> records "gif frame" = 3.0 ms
  view_event_said(fn() {  }, fn() { add_image("mem:gif_tel", two_frame_gif) }, what="add-gif")
  let n0 = last_event_notes().filter(fn(p) { p.0 == "gif frame" })
  assert_eq(n0.length(), 1, msg="expected gif frame note when frame 0 is decoded")
  assert_eq(journal_ms(n0[0].1), 3.0)

  // 2. First painted frame shows frame 0 (cached) and pre-decodes next frame 1 (unmade) -> records "gif frame" = 3.0 ms
  t.clock_frame()
  let n1 = last_frame_notes().filter(fn(p) { p.0 == "gif frame" })
  assert_eq(n1.length(), 1, msg="expected gif frame note when frame 1 is decoded")
  assert_eq(journal_ms(n1[0].1), 3.0)

  // 3. Subsequent frames hit cached frames 0 and 1 -> no "gif frame" note, no bleed
  t.clock_frame()
  let n2 = last_frame_notes().filter(fn(p) { p.0 == "gif frame" })
  assert_eq(n2.length(), 0, msg="expected no gif frame note on cached frame")
  let frame_delay_ms = 100.0 // 10 centiseconds per frame in two_frame_gif
  t.run_for(frame_delay_ms)
  let n3 = last_frame_notes().filter(fn(p) { p.0 == "gif frame" })
  assert_eq(n3.length(), 0, msg="expected no gif frame note when advancing to cached frame 1")
}

///|
test "paint_frame and looks_frame reset probe_msgs_ms so journal_frame never reports stale messages or negative build_ms" {
  let ink = @signals.signal(0xFF111111L)
  let t = Tester::tree(fn(root) {
    root.box(fn(b) {
      b.words(Is("探针")).ink(By(fn() { ink.get() })) |> ignore
    })
    |> ignore
  })
  // Disable looks_check so looks_looked does not run a reference frame_body_drawn and overwrite probe_msgs_ms before journal_frame reads it.
  t.check_looks(false)
  t.draw()
  // Settle initial frame so subsequent clock_frame without changes takes looks_frame.
  t.clock_frame()
  journal_reset()
  let last_frame = fn() -> (Double, Double)? {
    let entries = journal()
    let mut i = entries.length() - 1
    while i >= 0 {
      match entries[i] {
        Work({ what: Frame(f), .. }) => return Some((f.messages, f.build))
        _ => ()
      }
      i -= 1
    }
    None
  }
  // 1. Simulate a prior frame_body having left non-zero probe_msgs_ms, then trigger paint_frame.
  let paints_before = paints_alone.val
  probe_msgs_ms.val = 3.5
  ink.set(0xFF222222L)
  t.clock_frame()
  assert_eq(paints_alone.val - paints_before, 1, msg=t.built_why())
  match last_frame() {
    Some((msgs, build)) => {
      assert_eq(msgs, 0.0, msg="paint_frame must reset probe_msgs_ms")
      assert_eq(build, 0.0, msg="paint_frame build_ms must not go negative")
    }
    None => fail("expected Frame entry after paint_frame")
  }
  // 2. Simulate stale probe_msgs_ms again, then trigger looks_frame.
  let looks_before = looks_frames.val
  probe_msgs_ms.val = 2.7
  t.clock_frame()
  assert_eq(looks_frames.val - looks_before, 1, msg=t.built_why())
  match last_frame() {
    Some((msgs, build)) => {
      assert_eq(msgs, 0.0, msg="looks_frame must reset probe_msgs_ms")
      assert_eq(build, 0.0, msg="looks_frame build_ms must not go negative")
    }
    None => fail("expected Frame entry after looks_frame")
  }
}
