// What a finger hides, for a loupe (loupe.mbt): where a finger reads, and a node showing the frame larger.

///|
test "a node magnifying (View::magnifies): what the frame drew round its point, larger, in it; none once it says none" {
  let at = @signals.signal(Some((200.0, 275.0, 2.0)), same=fn(a, b) { a == b })
  let t = Tester::new(fn(_c) {  }, w=400.0, h=400.0)
  set_view_app(fn(root) {
    root.box(fn(b) { b.over(Is(true)).ground(Is(0xFFFFFFFFL)) |> ignore }) |> ignore
    root.box(fn(b) {
      b.over(Is(true)).offset(Is((190.0, 270.0))).width(Is(Some(20.0))).height(Is(Some(10.0))).ground(Is(0x336699FFL))
      |> ignore
    })
    |> ignore
    root.box(fn(l) {
      l
      .over(Is(true))
      .width(Is(Some(120.0)))
      .height(Is(Some(48.0)))
      .radius(Is(24.0))
      .ground(Is(0xFFFFFFFFL))
      .magnifies(By(fn() { at.get() }))
      |> ignore
    })
    |> ignore
  })
  t.draw()
  let copied = fn() {
    let c = g()
    let out = []
    for k in 0..<c.ninst {
      let q = k * inst_size
      if c.inst[q + 2] == 40.0 && c.inst[q + 3] == 20.0 {
        out.push(c.inst[q] + 20.0)
      }
    }
    out
  }
  // (about the node's middle: its own middle where the point was)
  assert_eq(copied(), [60.0])
  at.set(None)
  t.frame_at(t.time() + frame_period_default)
  assert_eq(copied(), [])
}

///|
test "where a finger reads: none unless it drags what needs seeing" {
  let t = Tester::new(fn(c) { c.box(w=Fill(1.0), h=Fill(1.0), fn() {  }) |> ignore }, w=400.0, h=400.0, platform=2)
  t.press_at(100.0, 100.0)
  assert_eq(finger_reads(), None)
  t.release(100.0, 100.0)
}

///|
test "a node magnifying shows words inked by the adaptive glass under them, in their own ink" {
  let t = Tester::new(fn(_c) {  }, w=300.0, h=400.0)
  set_view_app(fn(root) {
    root.box(fn(b) { b.over(Is(true)).ground(Is(0xFFFFFFFFL)) |> ignore }) |> ignore
    root.box(fn(bar) {
      bar
      .over(Is(true))
      .offset(Is((20.0, 280.0)))
      .width(Is(Some(260.0)))
      .height(Is(Some(48.0)))
      .radius(Is(24.0))
      .glass(Is(Some(Glass::liquid())))
      |> ignore
      bar.box(fn(w) { w.offset(Is((16.0, 14.0))).words(Is("words in glass"), ink=0x222222FFL) |> ignore }) |> ignore
    })
    |> ignore
    root.box(fn(l) {
      l
      .over(Is(true))
      .offset(Is((20.0, 150.0)))
      .width(Is(Some(124.0)))
      .height(Is(Some(48.0)))
      .radius(Is(24.0))
      .ground(Is(0xFFFFFFFFL))
      .magnifies(Is(Some((70.0, 304.0, 1.35))))
      |> ignore
    })
    |> ignore
  })
  t.draw()
  let c = g()
  let mut inked = 0
  let mut shown = 0
  for k in 0..<c.ninst {
    let q = k * inst_size
    let a = c.inst
    let inside = a[q] >= 20.0 && a[q] <= 144.0 && a[q + 1] >= 150.0 && a[q + 1] <= 198.0
    if a[q + 5] == 7.0 && !inside {
      inked = inked + 1
    }
    if a[q + 5] == 1.0 && inside {
      shown = shown + 1
    }
  }
  // (the bar's words inked by its glass, those of them round the point shown larger in the loupe as glyphs)
  assert_true(inked > 0, msg="the bar's words inked by its glass")
  assert_true(shown > 0, msg="the bar's words magnified in the loupe")
}

///|
test "a finger on a selection handle follows the dragged cursor boundary, not the finger" {
  let f = Field::new(text="注意有必要的生态库 hello world")
  let t = Tester::new(fn(_c) {  }, w=390.0, h=400.0, platform=2, pointing=Finger, native=Finger)
  set_view_app(fn(root) {
    root.box(fn(box) {
      box.over(Is(true)).offset(Is((20.0, 300.0))).width(Is(Some(340.0))) |> ignore
      field(box, f, label="字", font_size=17.0, max_lines=4) |> ignore
    })
    |> ignore
  })
  t.draw()
  t.press_at(80.0, 312.0)
  t.run_for(long_press_ms + 20.0)
  t.release(80.0, 312.0)
  t.draw()
  let st = f.st
  assert_true(st.sel_on)
  let line_h = match st.tl {
    Some(tl) => tl.line_h
    None => 0.0
  }
  let middle = st.sel_ay - line_h / 2.0
  let start_x = st.sel_ax
  // (the start's handle, its ball's middle a radius left of and under its tip; the finger near its foot)
  let (hx, hy) = (st.sel_ax - handle_r, st.sel_ay + handle_r + 10.0)
  t.press_at(hx, hy)
  t.draw()
  assert_eq(finger_reads(), Some((start_x, middle)))
  // dragging far left and off the line clamps the start boundary to 0 and keeps the loupe on it, not the finger
  t.move_to(2.0, hy + 60.0)
  t.draw()
  assert_eq(st.sel().0, 0)
  assert_eq(finger_reads(), Some((st.ox, middle)))
  // dragging right past the end boundary clamps to end - 1 and keeps the loupe on that boundary
  t.move_to(350.0, hy - 80.0)
  t.draw()
  let tl = st.tl.unwrap()
  let (clamped_x, _) = st.place_of(tl, st.sel().0)
  assert_eq(finger_reads(), Some((st.ox + clamped_x, middle)))
  t.release(350.0, hy - 80.0)
  t.draw()
  assert_eq(finger_reads(), None)
  // the end handle likewise follows its boundary, not the finger
  let end_x = st.sel_bx
  let (ex, ey) = (st.sel_bx + handle_r, st.sel_by + handle_r + 6.0)
  t.press_at(ex, ey)
  t.draw()
  assert_eq(finger_reads(), Some((end_x, middle)))
  t.move_to(380.0, ey + 50.0)
  t.draw()
  let (tail_x, _) = st.place_of(tl, st.sel().1)
  assert_eq(finger_reads(), Some((st.ox + tail_x, middle)))
  t.release(380.0, ey + 50.0)
  t.draw()
  assert_eq(finger_reads(), None)
}

///|
test "caret handle drag and word drag keep the loupe on the cursor even when the finger leaves the text" {
  let f = Field::new(text="hello\nworld")
  let t = Tester::new(fn(_c) {  }, w=390.0, h=400.0, platform=2, pointing=Finger, native=Finger)
  set_view_app(fn(root) {
    root.box(fn(box) {
      box.over(Is(true)).offset(Is((20.0, 260.0))).width(Is(Some(300.0))) |> ignore
      field(box, f, label="字", font_size=17.0, max_lines=4) |> ignore
    })
    |> ignore
  })
  t.draw()
  // tap inside line 0 to raise the caret handle
  t.tap(40.0, 270.0)
  t.draw()
  let st = f.st
  assert_true(st.handle_on)
  let tl = st.tl.unwrap()
  let (cx0, cl0) = st.place_of(tl, st.caret)
  let mid0 = st.oy + (cl0.to_double() + 0.5) * tl.line_h
  // touch the caret handle slightly off-center horizontally and below the tip
  let (hx, hy) = (st.handle_x + 6.0, st.handle_y + handle_r + 6.0)
  t.press_at(hx, hy)
  t.draw()
  assert_eq(finger_reads(), Some((st.ox + cx0, mid0)))
  // drag finger far to the right of short line 0 and far above the field: loupe stays at line 0's end
  t.move_to(350.0, hy - 120.0)
  t.draw()
  let (cx1, cl1) = st.place_of(tl, st.caret)
  assert_eq(cl1, 0)
  assert_eq(finger_reads(), Some((st.ox + cx1, st.oy + 0.5 * tl.line_h)))
  // drag finger far below line 1: loupe moves to line 1's center and never leaves the line
  t.move_to(350.0, hy + 120.0)
  t.draw()
  let (cx2, cl2) = st.place_of(tl, st.caret)
  assert_eq(cl2, 1)
  assert_eq(finger_reads(), Some((st.ox + cx2, st.oy + 1.5 * tl.line_h)))
  t.release(350.0, hy + 120.0)
  t.draw()
  assert_eq(finger_reads(), None)
  // long-press word drag also anchors on the moving selection cursor, not raw finger coordinates
  t.press_at(35.0, 270.0)
  t.run_for(long_press_ms + 20.0)
  t.draw()
  let (wx0, wl0) = st.place_of(tl, st.caret)
  assert_eq(finger_reads(), Some((st.ox + wx0, st.oy + (wl0.to_double() + 0.5) * tl.line_h)))
  t.move_to(360.0, 380.0)
  t.draw()
  let (wx1, wl1) = st.place_of(tl, st.caret)
  assert_eq(finger_reads(), Some((st.ox + wx1, st.oy + (wl1.to_double() + 0.5) * tl.line_h)))
  t.release(360.0, 380.0)
  t.draw()
  assert_eq(finger_reads(), None)
}

///|
test "dragging a caret handle in a scrolling single-line field keeps the loupe on the scrolled caret on the same frame" {
  let f = Field::new(text="abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ")
  let t = Tester::new(fn(_c) {  }, w=300.0, h=200.0, platform=2, pointing=Finger, native=Finger)
  set_view_app(fn(root) {
    root.box(fn(box) {
      box.over(Is(true)).offset(Is((20.0, 80.0))).width(Is(Some(140.0))) |> ignore
      field(box, f, label="字", font_size=16.0, max_lines=1) |> ignore
    })
    |> ignore
  })
  t.draw()
  t.tap(40.0, 90.0)
  t.draw()
  let st = f.st
  assert_true(st.handle_on)
  let (hx, hy) = (st.handle_x, st.handle_y + handle_r + 4.0)
  t.press_at(hx, hy)
  t.draw()
  // drag past the right edge so the field scrolls horizontally on this frame
  t.move_to(260.0, hy)
  t.draw()
  let tl = st.tl.unwrap()
  assert_true(st.scroll_x > 0.0, msg="expected horizontal scroll when dragging past right edge")
  let (cx, cl) = st.place_of(tl, st.caret)
  let expected_x = st.ox + cx
  let expected_y = st.oy + (cl.to_double() + 0.5) * tl.line_h
  assert_eq(finger_reads(), Some((expected_x, expected_y)))
  assert_true(expected_x <= 160.0 + 0.5, msg="loupe must stay inside the scrolled field box")
  t.release(260.0, hy)
  t.draw()
  assert_eq(finger_reads(), None)
}

///|
test "dragging a caret handle in a vertically scrolling multi-line field keeps the loupe on the scrolled caret" {
  let f = Field::new(text="line one\nline two\nline three\nline four\nline five")
  let t = Tester::new(fn(_c) {  }, w=300.0, h=260.0, platform=2, pointing=Finger, native=Finger)
  set_view_app(fn(root) {
    root.box(fn(box) {
      box.over(Is(true)).offset(Is((20.0, 80.0))).width(Is(Some(180.0))) |> ignore
      field(box, f, label="字", font_size=16.0, max_lines=2) |> ignore
    })
    |> ignore
  })
  t.draw()
  t.tap(40.0, 90.0)
  t.draw()
  let st = f.st
  assert_true(st.handle_on)
  let (hx, hy) = (st.handle_x, st.handle_y + handle_r + 4.0)
  t.press_at(hx, hy)
  t.draw()
  // drag well below the 2-line viewport so the field scrolls vertically to line 4
  t.move_to(260.0, hy + 140.0)
  t.draw()
  let tl = st.tl.unwrap()
  assert_true(st.scroll > 0.0, msg="expected vertical scroll when dragging past bottom of 2-line field")
  let (cx, cl) = st.place_of(tl, st.caret)
  let expected_x = st.ox + cx
  let expected_y = st.oy + (cl.to_double() + 0.5) * tl.line_h
  assert_eq(finger_reads(), Some((expected_x, expected_y)))
  assert_true(expected_y >= 80.0 && expected_y <= 80.0 + 2.0 * tl.line_h + 1.0, msg="loupe y must stay inside visible field lines")
  t.release(260.0, hy + 140.0)
  t.draw()
  assert_eq(finger_reads(), None)
}

///|
test "legacy Ctx::editor handle drag and word drag also follow the cursor, not the finger" {
  let f = Field::new(text="hello world")
  let t = Tester::new(
    fn(c) { c.editor("field", font_size=16.0, field=f) |> ignore },
    w=300.0,
    h=200.0,
    platform=2,
    pointing=Finger,
    native=Finger,
  )
  t.tap(30.0, 15.0)
  t.draw()
  let st = f.st
  assert_true(st.handle_on)
  let (hx, hy) = (st.handle_x, st.handle_y + handle_r + 4.0)
  t.press_at(hx, hy)
  t.draw()
  t.move_to(280.0, hy + 100.0)
  t.draw()
  let tl = st.tl.unwrap()
  let (cx, cl) = st.place_of(tl, st.caret)
  assert_eq(finger_reads(), Some((st.ox + cx, st.oy + (cl.to_double() + 0.5) * tl.line_h)))
  t.release(280.0, hy + 100.0)
  t.draw()
  assert_eq(finger_reads(), None)
}

///|
test "a node magnifying leaves out a field's handles, over everything as a window of their own" {
  let f = Field::new(text="注意有必要的生态库 hello world")
  let t = Tester::new(fn(_c) {  }, w=390.0, h=400.0, platform=2, pointing=Finger, native=Finger)
  set_view_app(fn(root) {
    root.box(fn(box) {
      box.over(Is(true)).offset(Is((20.0, 300.0))).width(Is(Some(340.0))) |> ignore
      field(box, f, label="字", font_size=17.0, max_lines=4) |> ignore
    })
    |> ignore
    root.box(fn(l) {
      l
      .over(Is(true))
      .offset(Is((20.0, 150.0)))
      .width(Is(Some(124.0)))
      .height(Is(Some(48.0)))
      .radius(Is(24.0))
      .ground(Is(0xFFFFFFFFL))
      .magnifies(By(fn() { finger_reads().map(fn(p) { (p.0, p.1 + 12.0, 1.35) }) }))
      |> ignore
    })
    |> ignore
  })
  t.draw()
  t.press_at(80.0, 312.0)
  t.run_for(long_press_ms + 20.0)
  t.release(80.0, 312.0)
  t.draw()
  let st = f.st
  let (hx, hy) = (st.sel_ax - handle_r, st.sel_ay + handle_r)
  t.press_at(hx, hy)
  t.draw()
  let c = g()
  let mut glyphs = 0
  let mut drops = 0
  for k in 0..<c.ninst {
    let q = k * inst_size
    let a = c.inst
    if a[q + 1] >= 150.0 && a[q + 1] <= 198.0 {
      if a[q + 5] == 1.0 {
        glyphs = glyphs + 1
      }
      // (a drop's circle or its corner, its 18 or 9 across larger by the zoom)
      if a[q + 5] == 0.0 && ((a[q + 2] - 2.0 * handle_r * 1.35).abs() < 0.5 || (a[q + 2] - handle_r * 1.35).abs() < 0.5) {
        drops = drops + 1
      }
    }
  }
  // (read a little lower, the drops' tops in it if they were copied)
  assert_true(glyphs > 0, msg="the field's words magnified")
  assert_eq(drops, 0, msg="no handle's drop in the loupe")
  t.release(hx, hy)
  t.draw()
}
