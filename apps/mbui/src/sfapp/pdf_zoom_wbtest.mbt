// PDF preview zooming across touch (Android, iOS) and pointer/keyboard (macOS, Windows, Linux) platforms.

///|
/// Double-taps (or double-clicks) at `(x, y)` on `t`, spaced by half of double_tap_ms.
fn pdf_double_tap(t : @ui.Tester, x : Double, y : Double) -> Unit {
  t.tap(x, y)
  t.advance(@ui.double_tap_ms / 2.0)
  t.tap(x, y)
  t.draw()
}

///|
test "Android and iOS: two-finger pinch zooms PDF pages round the midpoint without toggling bars or selecting text" {
  for platform in [2, 1] {
    let at = "platform=\{platform}"
    let (t, v, x0, y0, w0, h0) = pdf_marks_tester(platform~, w=390.0)
    let awake = v.awake
    // Track the page fraction originally under the initial pinch midpoint (195, 300)
    let u0 = (195.0 - x0) / w0
    let v0 = (300.0 - y0) / h0
    // Two-finger pinch out: distance doubles 100 -> 200, midpoint shifts +50 horizontally (195 -> 245)
    t.touch(0, 145.0, 300.0)
    t.draw()
    t.touch(4, 245.0, 300.0)
    t.draw()
    t.touch(5, 345.0, 300.0)
    t.draw()
    t.touch(6, 345.0, 300.0)
    t.draw()
    t.touch(2, 145.0, 300.0)
    t.draw()
    assert_true((v.pdf_zoom.scale.get() - 2.0).abs() < 0.01, msg="\{at}: expected scale 2.0, got \{v.pdf_zoom.scale.get()}")
    let after = t.drawn_images()[0]
    assert_true(
      (after[2] - w0 * 2.0).abs() < 1.5 && (after[3] - h0 * 2.0).abs() < 1.5,
      msg="\{at}: expected 2x page (\{w0 * 2.0}x\{h0 * 2.0}), got \{after[2]}x\{after[3]}",
    )
    let anchored_x = after[0] + u0 * after[2]
    let anchored_y = after[1] + v0 * after[3]
    assert_true(
      (anchored_x - 245.0).abs() < 2.0 && (anchored_y - 300.0).abs() < 2.0,
      msg="\{at}: pinched point drifted to (\{anchored_x}, \{anchored_y}), expected (245, 300)",
    )
    assert_eq(v.awake, awake, msg="\{at}: pinch must not toggle floating bar")
    assert_true(v.pdf_marks.picked.get() is None, msg="\{at}: pinch must not pick words")
    assert_eq(t.audit(), [], msg="\{at}: zero audit faults while zoomed")

    // Pinch back in past minimum (distance 200 -> 50) clamps cleanly at 1.0 and re-centres horizontally
    t.touch(0, 95.0, 300.0)
    t.draw()
    t.touch(4, 295.0, 300.0)
    t.draw()
    t.touch(5, 145.0, 300.0)
    t.draw()
    t.touch(6, 145.0, 300.0)
    t.draw()
    t.touch(2, 95.0, 300.0)
    t.draw()
    assert_true((v.pdf_zoom.scale.get() - 1.0).abs() < 0.001, msg="\{at}: clamped at 1.0")
    let reset = t.drawn_images()[0]
    assert_true((reset[2] - w0).abs() < 1.0 && (reset[0] - x0).abs() < 1.0, msg="\{at}: back to fitted width and centre")
  }
}

///|
test "Android and iOS: double-tap zooms PDF to 2.5x around the tapped spot, second double-tap resets to 1.0x" {
  for platform in [2, 1] {
    let at = "platform=\{platform}"
    let (t, v, x0, y0, w0, h0) = pdf_marks_tester(platform~, w=390.0)
    let (tx, ty) = (110.0, 260.0)
    let u0 = (tx - x0) / w0
    let v0 = (ty - y0) / h0
    pdf_double_tap(t, tx, ty)
    assert_true(
      (v.pdf_zoom.scale.get() - @sfbase.pdf_zoom_double_tap).abs() < 0.01,
      msg="\{at}: double-tap scale \{v.pdf_zoom.scale.get()}",
    )
    let zoomed = t.drawn_images()[0]
    assert_true((zoomed[2] - w0 * 2.5).abs() < 1.5, msg="\{at}: expected 2.5x width \{w0 * 2.5}, got \{zoomed[2]}")
    let mapped_x = zoomed[0] + u0 * zoomed[2]
    let mapped_y = zoomed[1] + v0 * zoomed[3]
    assert_true(
      (mapped_x - tx).abs() < 2.0 && (mapped_y - ty).abs() < 2.0,
      msg="\{at}: tapped point moved to (\{mapped_x}, \{mapped_y}), expected (\{tx}, \{ty})",
    )
    // Wait for double-tap window to reset, then double-tap back to 1.0x
    t.run_for(@ui.double_tap_ms + 20.0)
    pdf_double_tap(t, tx, ty)
    assert_true((v.pdf_zoom.scale.get() - 1.0).abs() < 0.001, msg="\{at}: second double-tap resets to 1.0")
    let reset = t.drawn_images()[0]
    assert_true((reset[2] - w0).abs() < 1.0 && (reset[0] - x0).abs() < 1.0, msg="\{at}: width and centre restored")
    t.assert_idle()
  }
}

///|
test "Android: zoomed PDF pans 2D with one finger, clamps at horizontal edges, flings to rest, and long-press selects words" {
  let (t, v, _x0, _y0, w0, _h0) = pdf_marks_tester(platform=2, w=390.0)
  pdf_double_tap(t, 195.0, 300.0)
  let p0 = t.drawn_images()[0]
  assert_true((p0[2] - w0 * 2.5).abs() < 1.5)
  // Pan far right (exposing the left edge of the page): must clamp at x == 0.0
  t.drag(40.0, 300.0, 380.0, 300.0)
  t.run_for(pdf_fling_over_ms)
  let left_edge = t.drawn_images()[0]
  assert_true(left_edge[0].abs() < 1.5, msg="left edge clamped to 0.0, got \{left_edge[0]}")
  t.assert_idle()
  // Pan far left (exposing the right edge of the page): right edge must clamp at 390.0
  t.drag(360.0, 300.0, 10.0, 300.0)
  t.run_for(pdf_fling_over_ms)
  t.drag(360.0, 300.0, 10.0, 300.0)
  t.run_for(pdf_fling_over_ms)
  let right_edge = t.drawn_images()[0]
  assert_true(
    (right_edge[0] + right_edge[2] - 390.0).abs() < 1.5,
    msg="right edge clamped to 390.0, got \{right_edge[0] + right_edge[2]}",
  )
  // Pan back right + scroll up slightly so page 0's first line is squarely inside the viewport
  t.drag(40.0, 300.0, 380.0, 300.0)
  t.run_for(pdf_fling_over_ms)
  t.drag(195.0, 200.0, 195.0, 500.0)
  t.run_for(pdf_fling_over_ms)
  let zpage = t.drawn_images()[0]
  // Long-press over "first" on the zoomed page 0
  let hx = zpage[0] + 130.0 / 600.0 * zpage[2]
  let hy = zpage[1] + 100.0 / 800.0 * zpage[3]
  assert_true(hx > 0.0 && hx < 390.0 && hy > 0.0 && hy < 844.0, msg="target (\{hx}, \{hy}) inside viewport")
  t.touch(0, hx, hy)
  t.run_for(@ui.long_press_ms + tap_hold_extra_ms)
  t.touch(2, hx, hy)
  t.draw()
  match v.pdf_marks.picked.get() {
    Some(what) => assert_eq(@sfbase.pdf_words_of(v.pdf_marks.doc, what), "first")
    None => fail("long-press at zoom failed to pick word at (\{hx}, \{hy}) on \{Repr(zpage)}")
  }
  assert_true(t.find("复制") is Some(_), msg="selection bar shown after zoomed long-press")
  assert_eq(t.audit(), [], msg="zero audit faults after zoomed selection")
}

///|
test "Android: pinch on page 2 anchors page 2 in place without jumping back to page 1" {
  let (t, v, _x0, _y0, _w0, _h0) = pdf_marks_tester(platform=2, w=390.0)
  // Scroll down so page 2 (index 1) is squarely visible
  t.drag(195.0, 650.0, 195.0, 100.0)
  t.run_for(pdf_fling_over_ms)
  let imgs = t.drawn_images()
  assert_true(imgs.length() >= 2, msg="page 2 visible after scroll")
  let p1 = imgs[1]
  // Pick a pinch midpoint well inside page 2
  let cy = p1[1] + p1[3] * 0.4
  assert_true(cy > 100.0 && cy < 740.0, msg="page 2 midpoint \{cy} inside viewport")
  let u0 = (195.0 - p1[0]) / p1[2]
  let v0 = (cy - p1[1]) / p1[3]
  t.touch(0, 145.0, cy)
  t.draw()
  t.touch(4, 245.0, cy)
  t.draw()
  t.touch(5, 345.0, cy)
  t.draw()
  t.touch(6, 345.0, cy)
  t.draw()
  t.touch(2, 145.0, cy)
  t.draw()
  assert_true((v.pdf_zoom.scale.get() - 2.0).abs() < 0.01)
  // Locate the zoomed page whose width is 2x p1[2] and whose anchored spot is near cy
  let matched = t
    .drawn_images()
    .filter(fn(im) {
      (im[2] - p1[2] * 2.0).abs() < 2.0 &&
      (im[0] + u0 * im[2] - 245.0).abs() < 3.0 &&
      (im[1] + v0 * im[3] - cy).abs() < 3.0
    })
  assert_true(
    matched.length() >= 1,
    msg="page 2 did not stay anchored at (245, \{cy}); drawn=\{Repr(t.drawn_images().map(fn(im) { (im[0], im[1], im[2], im[3]) }))}",
  )
}

///|
test "Desktop (macOS, Windows, Linux): trackpad pinch, Ctrl/Cmd+wheel, Shift+wheel pan, double-click, + / - / 0 keys, and zoomed mouse drag selection" {
  for platform in [0, 3, 5] {
    let at = "platform=\{platform}"
    let (t, v, x0, y0, w0, h0) = pdf_marks_tester(platform~, w=1280.0)
    // Trackpad pinch zooms in and keeps wheel from browser/window zoom
    t.wheel_with(640.0, 350.0, 0.0, -40.0, @ui.wheel_mod_ctrl | @ui.wheel_mod_pinch)
    t.draw()
    assert_true(t.wheel_kept(), msg="\{at}: zoom wheel kept")
    let s1 = v.pdf_zoom.scale.get()
    assert_true(s1 > 1.3, msg="\{at}: trackpad pinch zoomed in (\{s1})")
    assert_true((t.drawn_images()[0][2] - w0 * s1).abs() < 1.5, msg="\{at}: page width matches scale")

    // Plain vertical wheel scrolls vertically without changing scale
    let y_before = t.drawn_images()[0][1]
    t.wheel_with(640.0, 350.0, 0.0, 120.0, 0)
    t.run_for(pdf_fling_over_ms)
    assert_true((v.pdf_zoom.scale.get() - s1).abs() < 0.001, msg="\{at}: plain wheel kept scale")
    assert_true(t.drawn_images()[0][1] < y_before, msg="\{at}: plain wheel scrolled down")

    // Cmd+wheel zooms further in, Shift+wheel pans horizontally when wider than viewport
    t.wheel_with(640.0, 350.0, 0.0, -300.0, @ui.wheel_mod_cmd)
    t.draw()
    let s2 = v.pdf_zoom.scale.get()
    assert_true(s2 > s1, msg="\{at}: Cmd+wheel zoomed further in (\{s2} > \{s1})")
    let x_before_pan = t.drawn_images()[0][0]
    t.wheel_with(640.0, 350.0, 0.0, 120.0, @ui.wheel_mod_shift)
    t.draw()
    assert_true(t.drawn_images()[0][0] < x_before_pan, msg="\{at}: Shift+wheel panned horizontally")

    // Keyboard 0 resets to 1.0, = zooms in by viewer_zoom_step, - zooms back
    t.key(@ui.key_of_char('0'))
    t.draw()
    assert_true((v.pdf_zoom.scale.get() - 1.0).abs() < 0.001, msg="\{at}: 0 key resets to 1.0")
    t.key(@ui.key_of_char('='))
    t.draw()
    assert_true((v.pdf_zoom.scale.get() - @sf.viewer_zoom_step).abs() < 0.001, msg="\{at}: = key zooms in")
    t.key(@ui.key_of_char('-'))
    t.draw()
    assert_true((v.pdf_zoom.scale.get() - 1.0).abs() < 0.001, msg="\{at}: - key zooms out")

    // Double-click over the first line of text zooms to 2.5x keeping the line under the pointer, and mouse drag selects words accurately at zoom
    // Scroll back to top first so line 1 of page 0 is visible
    t.wheel_with(640.0, 350.0, 0.0, -400.0, 0)
    t.run_for(pdf_fling_over_ms)
    let p_top = t.drawn_images()[0]
    let (click_x, click_y) = (p_top[0] + 150.0 / 600.0 * p_top[2], p_top[1] + 100.0 / 800.0 * p_top[3])
    pdf_double_tap(t, click_x, click_y)
    assert_true((v.pdf_zoom.scale.get() - @sfbase.pdf_zoom_double_tap).abs() < 0.01, msg="\{at}: double-click zooms")
    let zp = t.drawn_images()[0]
    // Drag across "first page" on the zoomed page
    let sx0 = zp[0] + 100.5 / 600.0 * zp[2]
    let sx1 = zp[0] + 199.5 / 600.0 * zp[2]
    let sy = zp[1] + 100.0 / 800.0 * zp[3]
    assert_true(
      sx0 > 0.0 && sx1 < 1280.0 && sy > 0.0 && sy < 844.0,
      msg="\{at}: zoomed line visible (\{sx0}..\{sx1}, \{sy}) on zp=\{Repr(zp)}",
    )
    t.drag(sx0, sy, sx1, sy)
    assert_eq(@sfbase.pdf_words_of(v.pdf_marks.doc, v.pdf_marks.picked.get().unwrap()), "first page", msg="\{at}: zoomed mouse drag")

    // While editing a note, + / - / 0 keys must type into the note instead of changing zoom
    t.tap_text("批注")
    let s_editing = v.pdf_zoom.scale.get()
    t.key(@ui.key_of_char('0'))
    t.key(@ui.key_of_char('='))
    t.draw()
    assert_true((v.pdf_zoom.scale.get() - s_editing).abs() < 0.001, msg="\{at}: keys do not zoom while writing note")
    t.key(@ui.key_escape)
    t.draw()
    ignore((x0, y0, h0))
    assert_eq(t.audit(), [], msg="\{at}: zero audit faults")
  }
}

///|
test "Desktop wide: zoomed PDF stays clipped clear of doc_notes_side_node and note open keeps clean audit" {
  let (t, v, x, y, w, h) = pdf_marks_tester(w=1280.0)
  pdf_note_made(t, x, y, w, h, said="改短一点")
  t.draw()
  // Zoom in past 2.5x using fine trackpad pinch steps (< desk_pinch_step) and pan horizontally
  for _ in 0..<3 {
    t.wheel_with(400.0, 350.0, 0.0, -40.0, @ui.wheel_mod_ctrl | @ui.wheel_mod_pinch)
  }
  t.draw()
  assert_true(v.pdf_zoom.scale.get() > 2.5, msg="expected scale > 2.5, got \{v.pdf_zoom.scale.get()}")
  t.wheel_with(400.0, 350.0, 0.0, 180.0, @ui.wheel_mod_shift)
  t.draw()
  // Side notes column stays unobstructed and clickable
  t.tap_text("改短一点")
  assert_eq(v.pdf_marks.writing.get(), v.pdf_notes()[0].id, msg="note card remains clickable beside zoomed PDF")
  assert_eq(t.audit(), [], msg="zero audit faults with zoomed PDF beside notes column")
}

///|
test "PDF page decode cap upgrades on zoom and stays bounded by stage_max_px()" {
  for (platform, scale) in [(2, 3.0), (0, 2.0)] {
    new_run()
    let src = fixture("chat-preview-pdf")
    preview_src.val = Some(src)
    let w = if platform == 2 { 390.0 } else { 1280.0 }
    let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w~, h=844.0, scale~, platform~)
    open_chat({ station: "ws1/st1", session: "s-c1", title: "整理发布清单", station_name: "Willow" })
    t.draw()
    t.run_for(@ui.move_most_ms)
    let max_pdf_px = fn() {
      let mut best = 0
      for item in t.image_loads() {
        if item.0.has_prefix("pdf:") && item.1 > best {
          best = item.1
        }
      }
      best
    }
    let before = max_pdf_px()
    assert_true(before > 0, msg="platform=\{platform}: initial PDF decode recorded")
    // Zoom in to 5x
    if platform == 2 {
      t.touch(0, 145.0, 300.0)
      t.draw()
      t.touch(4, 195.0, 300.0)
      t.draw()
      t.touch(5, 395.0, 300.0)
      t.draw()
      t.touch(6, 395.0, 300.0)
      t.draw()
      t.touch(2, 145.0, 300.0)
      t.draw()
    } else {
      t.wheel_with(640.0, 350.0, 0.0, -600.0, @ui.wheel_mod_cmd)
      t.draw()
    }
    let after = max_pdf_px()
    assert_true(after > before, msg="platform=\{platform}: zoom upgraded decode px (\{before} -> \{after})")
    assert_true(
      after <= @sfbase.stage_max_px(),
      msg="platform=\{platform}: decode px \{after} stayed <= stage_max_px \{@sfbase.stage_max_px()}",
    )
  }
}

///|
test "Beside-chat PDF tab zooms via wheel and double-click, and ignores stray keys when pointer is on the chat side" {
  let t = beside_tester()
  @sfbase.open_preview("ws1/st1", "s-c1", made_file("设计说明.pdf"), beside=true)
  t.run_for(@ui.move_most_ms)
  let imgs0 = t.drawn_images().filter(fn(im) { im[2] > 150.0 })
  assert_true(imgs0.length() > 0, msg="PDF page drawn in beside-chat tab")
  let p0 = imgs0[0]
  let (cx, cy) = (p0[0] + p0[2] / 2.0, p0[1] + 120.0)
  // Pointer on the chat side (left half): '=' key must not zoom the beside PDF tab
  t.move_to(120.0, 300.0)
  t.key(@ui.key_of_char('='))
  t.draw()
  let after_stray = t.drawn_images().filter(fn(im) { im[2] > 150.0 })[0]
  assert_true((after_stray[2] - p0[2]).abs() < 1.0, msg="stray key on chat side did not zoom PDF tab")
  // Trackpad pinch over the PDF tab zooms it
  t.wheel_with(cx, cy, 0.0, -40.0, @ui.wheel_mod_ctrl | @ui.wheel_mod_pinch)
  t.draw()
  let after_wheel = t.drawn_images().filter(fn(im) { im[2] > 150.0 })[0]
  assert_true(after_wheel[2] > p0[2] * 1.3, msg="trackpad pinch zoomed beside PDF tab: \{p0[2]} -> \{after_wheel[2]}")
  // Double-click over the PDF tab resets back to 1.0x
  pdf_double_tap(t, cx, cy)
  let after_reset = t.drawn_images().filter(fn(im) { im[2] > 150.0 })[0]
  assert_true((after_reset[2] - p0[2]).abs() < 1.5, msg="double-click reset beside PDF tab: \{after_reset[2]} vs \{p0[2]}")
  let faults = t.audit().filter(fn(f) { !f.contains("edge_node.mbt") })
  assert_eq(faults, [], msg="zero audit faults in beside-chat PDF tab: \{Repr(faults)}")
}
