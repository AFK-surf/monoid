// A file of the drive coming down (download_chip_node): told a new share, its fill goes there as each frame is
// painted, from where it is, its chip as wide all along.

///|
test "a file coming down told a new share: its chip's fill goes there as each frame is painted, as wide as the share at its end" {
  let percent = @signals.signal(20, same=fn(a, b) { a == b })
  let t = @ui.Tester::new(fn(_c) {  }, w=400.0, h=300.0)
  t.check_looks(false)
  @ui.set_view_app(fn(root) {
    root.box(fn(h) {
      h.width(Is(Some(300.0))).height(Is(Some(200.0))) |> ignore
      h.box(fn(c) {
        c.width(Is(Some(120.0))) |> ignore
        download_chip_node(c, fn() { percent.get() })
      })
      |> ignore
    })
    |> ignore
  })
  t.draw()
  // (the fill: the accent at 20%; the chip's ground, the rect it starts at, as high)
  let fill = fn() { t.drawn_rects().filter(fn(r) { (r.4 & 0xFFL) == 51L }) }
  let first = fill()
  assert_eq(first.length(), 1, msg="\{Repr(t.drawn_rects())}")
  let ground = t.drawn_rects().filter(fn(r) { r.0 == first[0].0 && r.3 == first[0].3 && r.4 != first[0].4 })
  assert_eq(ground.length(), 1, msg="\{Repr(t.drawn_rects())}")
  let whole = ground[0].2
  assert_true((first[0].2 - whole * 0.2).abs() < 0.01, msg="\{Repr(first)} of \{whole}")
  // (told 60%: its fill told to go there, from where it is, with zero flex relayout)
  percent.set(60)
  t.draw()
  t.tree_frames_from_now()
  let end = t.time() + chip_fill_ms
  let widths : Array[Double] = []
  while t.time() < end {
    let w = t.wanted_after()
    if w == @double.infinity {
      break
    }
    t.frame_at(if w <= t.time() { t.next_frame_time() } else { t.display_frame(w) })
    match fill() {
      [r] => if !widths.contains(r.2) { widths.push(r.2) }
      f => widths.push(-f.length().to_double())
    }
  }
  t.frame_at(t.display_frame(end))
  for f in t.tree_frames() {
    assert_eq(f.laid, 0, msg="download_chip fill animation relaid out: \{Repr(f)}")
  }
  let ascending = widths.length() > 3 &&
    Array::makei(widths.length() - 1, fn(k) { widths[k] < widths[k + 1] }).iter().all(fn(b) { b })
  assert_true(ascending, msg="\{Repr(widths)}")
  match fill() {
    [r] => assert_true((r.2 - whole * 0.6).abs() < 0.01, msg="\{Repr(r)} of \{whole}")
    f => fail("\{Repr(f)}")
  }
}

///|
test "download_chip_node in an unconstrained row holds constant width across 0% -> 5% -> 50% -> 100% at 1.0x..1.8x with zero relayout and no fixed_outgrown" {
  for platform in [0, 2] {
    for scale in [1.0, 1.3, 1.8] {
      let percent = @signals.signal(0, same=fn(a, b) { a == b })
      let t = @ui.Tester::new(fn(_c) {  }, w=400.0, h=120.0, platform~)
      t.check_looks(false)
      t.latin_advances(rs_real_latin, rs_real_latin_bold)
      t.set_font_scale(scale)
      @ui.set_view_app(fn(root) {
        @ui.set_tree_theme(@sf.ui_theme_now)
        root.box(fn(row) {
          row.row(Is(true)).width(Is(Some(320.0))).gap(Is(8.0)).lines_up(Is(Some(Middle))) |> ignore
          row.box(fn(name) {
            name.grow(Is(1.0)).shrink(Is(1.0)).min_width(Is(Some(0.0))) |> ignore
            @sf.words_node(name, fn() { "archive.zip" }, fn() { @ui.text_style(size=Ui, color=Fg, wrap=false, w=Cut) }) |> ignore
          })
          |> ignore
          download_chip_node(row, fn() { percent.get() })
        })
        |> ignore
      })
      t.draw()
      let chip_rect = fn() {
        let fills = t.drawn_rects().filter(fn(r) { (r.4 & 0xFFL) == 51L })
        let f = fills[0]
        let grounds = t.drawn_rects().filter(fn(r) { r.0 == f.0 && r.3 == f.3 && r.4 != f.4 })
        grounds[0]
      }
      let g0 = chip_rect()
      let name0 = t.rect_of("archive.zip").unwrap()
      for p in [0, 5, 11, 50, 88, 100, 3] {
        percent.set(p)
        t.draw()
        assert_true(t.find("\{p}%") is Some(_), msg="platform=\{platform} scale=\{scale} p=\{p}: label missing")
        let g = chip_rect()
        let name = t.rect_of("archive.zip").unwrap()
        assert_true(
          (g.0 - g0.0).abs() < 0.01 && (g.2 - g0.2).abs() < 0.01,
          msg="platform=\{platform} scale=\{scale} p=\{p}: chip moved from (\{g0.0}, \{g0.2}) to (\{g.0}, \{g.2})",
        )
        assert_true(
          (name.0 - name0.0).abs() < 0.01 && (name.2 - name0.2).abs() < 0.01,
          msg="platform=\{platform} scale=\{scale} p=\{p}: sibling shifted from (\{name0.0}, \{name0.2}) to (\{name.0}, \{name.2})",
        )
        assert_eq(t.audit(), [], msg="platform=\{platform} scale=\{scale} p=\{p}")
        assert_eq(t.fixed_outgrown(), [], msg="platform=\{platform} scale=\{scale} p=\{p}: fixed_outgrown")
      }
      // 5% -> 100% animation must run with zero flex relayout even inside an unconstrained row
      percent.set(5)
      t.draw()
      percent.set(100)
      t.draw()
      t.tree_frames_from_now()
      t.run_for(chip_fill_ms + 32.0)
      for f in t.tree_frames() {
        assert_eq(f.laid, 0, msg="platform=\{platform} scale=\{scale}: 5%->100% animation relaid out: \{Repr(f)}")
      }
      t.set_font_scale(1.0)
    }
  }
}
