///|
test "opening brackets keep ink, carets and selection in the same cells" {
  for (words, advances, pens) in [
    ("《「书", [16.0, 8.0, 16.0], [0.0, 8.0, 24.0]),
    ("《「『书", [16.0, 8.0, 8.0, 16.0], [0.0, 8.0, 16.0, 32.0]),
  ] {
    let t = spaced_view(words)
    t.words_spaced_here()
    t.draw()
    assert_eq(glyph_xs(t), pens)
    let tl = layout_text(words, 16.0, 400, 200.0, true)
    assert_eq(tl.shaped.adv, advances)
    assert_eq(tl.caret(1), (16.0, 0))
    assert_eq(tl.offset_at(7.0, 8.0), 0)
    assert_eq(tl.offset_at(12.0, 8.0), 1)
    let r = { ..kept_rich([plain(words)]), size: 16.0 }
    let lay = layout_rich(r, 200.0)
    assert_eq(lay.adv, advances)
    assert_eq(lay.rects(0, 1)[0].2, 16.0)
    assert_eq(lay.pre, rich_prep(r, one=false).pre)
    for c, pen in pens {
      assert_eq(lay.xs[c] + lay.pre[c], pen)
    }
  }
}

///|
test "mixed lines keep the paragraph's fallback ascent when only Latin fits on the first line" {
  let _ = Tester::new(fn(_) {  }, w=400.0, h=100.0, text=(
    #|{"m":[14,400,0],"r":[10,3,17,17,5,0]}
  ))
  let words = "Hello world 欢迎"
  let wide = layout_text(words, 14.0, 400, 400.0, true)
  let narrow = layout_text(words, 14.0, 400, 90.0, true)
  assert_eq(wide.line_start.length(), 1)
  assert_eq(narrow.line_start, [0, 12])
  assert_eq(wide.ascent, 17.0)
  assert_eq(narrow.ascent, wide.ascent)
  assert_eq(narrow.line_h, wide.line_h)
}

///|
test "counting lines during balance matches laying out every probe" {
  t_spaced_here()
  for words in [
    "abcdef ghijkl mnop q",
    "我读《「书」》然后再读一次。",
    "Hello 欢迎 abc   def 你好",
    "one\r\ntwo three four\n\n",
    "longwordwithoutbreaks",
    "مرحبا hello 世界",
  ] {
    for width in [36.0, 59.5, 74.0, 111.0] {
      let laid = fn(w : Double) { layout_text(words, 12.0, 400, w, true) }
      let greedy = laid(width)
      let mut best = greedy
      let lines = greedy.line_start.length()
      if lines >= 2 {
        let mut lo = greedy.w / lines.to_double()
        let mut hi = greedy.w
        for _ in 0..<balance_steps {
          let mid = (lo + hi) / 2.0
          let probe = laid(mid)
          if probe.line_start.length() == lines {
            hi = mid
            best = probe
          } else {
            lo = mid
          }
          if hi - lo < 0.5 {
            break
          }
        }
      }
      greedy.shaped.clear_lays()
      let got = layout_words(words, 12.0, 400, width, true, balance=true, line=0.0, spacing=0.0, style=0)
      assert_eq(got.line_start, best.line_start)
      assert_eq(got.line_end, best.line_end)
      assert_eq(got.line_w, best.line_w)
      assert_eq(got.xs, best.xs)
      assert_eq((got.w, got.h), (best.w, best.h))
    }
  }
}

///|
test "three plain layouts stay cached and a hit moves ahead of the least recently used" {
  t_spaced_here()
  let laid = fn(w : Double) { layout_text("abcdefghijklmno", 10.0, 400, w, true) }
  let wide = laid(80.0)
  let medium = laid(40.0)
  let narrow = laid(25.0)
  assert_true(physical_equal(wide, laid(80.0)))
  let _ = laid(15.0)
  assert_true(physical_equal(wide, laid(80.0)))
  assert_true(physical_equal(narrow, laid(25.0)))
  assert_false(physical_equal(medium, laid(40.0)))
  clear_shapes()
  assert_true(wide.shaped.lays.is_empty())
}

///|
test "cache thinning drops old frames while keeping recent and current entries" {
  t_spaced_here()
  let oldest = layout_text("old", 10.0, 400, 100.0, false)
  let old = rich_kept_of(kept_rich([plain("old")]))
  text_frame()
  let recent = rich_kept_of(kept_rich([plain("recent")]))
  let recent_shape = shape("recent", 10.0, 400)
  text_frame()
  let now = rich_kept_of(kept_rich([plain("now")]))
  rich_kept_thin()
  shapes_thin()
  assert_true(oldest.shaped.lays.is_empty())
  assert_true(physical_equal(shape("recent", 10.0, 400), recent_shape))
  assert_true(physical_equal(rich_kept_of(recent.r), recent))
  assert_true(physical_equal(rich_kept_of(now.r), now))
  assert_false(physical_equal(rich_kept_of(old.r), old))
}

///|
test "an ellipsis alone reuses its measurement and fitting words use none" {
  t_spaced_here()
  let full = layout_text("hello", 16.0, 400, 100.0, false)
  let mut calls = 0
  let lay = fn(s : String, keep_tabular : Bool) {
    calls = calls + 1
    layout_text(s, 16.0, 400, 100.0, false, keep_tabular~)
  }
  assert_true(physical_equal(ellipsized("hello", full, full.w, lay), full))
  assert_eq(calls, 0)
  assert_eq(ellipsized("hello", full, 1.0, lay).text, "…")
  assert_eq(calls, 1)
}

///|
test "the page renderer uses the same opening bracket pens as plain text" {
  let style = { ..PageStyle::default(), size: 16.0, indent: 0.0, margin_x: 0.0 }
  let t = Tester::new(fn(c) {
    c.page(paginate([Para("《「『书")], 200.0, 120.0, style~), 0) |> ignore
  }, w=200.0, h=120.0)
  t.words_spaced_here()
  t.draw()
  assert_eq(glyph_xs(t), [0.0, 8.0, 16.0, 32.0])
}

///|
test "explicit prewarming retries the shifted glyph phase at the same origin" {
  let asked : Array[Int] = []
  let t = Tester::new(fn(_) {  }, w=360.0, h=120.0, scale=1.0)
  t.words_spaced_here()
  let words = "《「『一二三四五六七"
  let look = { ..@view.words_plain, size: 15.0, line: 22.0, wrap: false }
  let ox = 0.25
  let tl = layout_words(words, 15.0, look.weight, 1.0e9, false, balance=false,
    line=22.0, spacing=view_spacing(1.0, look), style=view_words_style())
  glyphs_ahead()
  let want = expected_phased_keys(tl.shaped.keys, fn(c) { tl.pen_x(c) }, ox, 1.0, 1.0)
  assert_true(want.length() >= 8)
  assert_true(want != expected_phased_keys(tl.shaped.keys, fn(c) { tl.xs[c] }, ox, 1.0, 1.0))
  fake_ahead.val = Some(asked)
  let _ = words_ahead(words, look, ox, 1.0)
  words_ahead_flush()
  asked.clear()
  let _ = words_ahead(words, look, ox, 1.0)
  words_ahead_flush()
  fake_ahead.val = None
  assert_eq(asked, want)
}
