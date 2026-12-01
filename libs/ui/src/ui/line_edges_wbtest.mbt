// What a line's edges leave out of Chinese and Japanese words (CSS Text 4's text-spacing-trim, allow-end and
// space-first: text.mbt count_text_lines, rich.mbt rich_lines), marks and code where runs meet (rich_prep), where a
// line with nowhere to break is cut (@text.emergency_break_at), a right-to-left selection's rects and the lines drawn
// through and under Chinese words. Over the fake host: Latin half an em, CJK and full-width marks a whole one.

///|
fn edges_spaced() -> Tester {
  let t = Tester::new(fn(_) {  }, w=300.0, h=300.0)
  t.words_spaced_here()
  t
}

///|
fn edges_lines(tl : TextLayout) -> Array[String] {
  let out = []
  for l in 0..<tl.line_start.length() {
    let (a, b) = tl.line_range(l)
    out.push(tl.text.unsafe_substring(start=a, end=b))
  }
  out
}

///|
test "a closing mark fits at a line's end without its empty half, the line as wide as its ink" {
  let t = edges_spaced()
  // 一二三 48, 。 a whole em after: 64 is past 56, but its ink ends at 56
  let tl = layout_text("一二三。四五", 16.0, 400, 56.0, true)
  assert_eq(edges_lines(tl), ["一二三。", "四五"])
  assert_eq(tl.line_w[0], 56.0)
  assert_eq(tl.w, 56.0)
  // as before where nothing is spaced: 。 never starts a line, so 三 goes with it
  t.words_spaced_here(none=true)
  let bare = layout_text("一二三。四五", 16.0, 400, 56.0, true)
  assert_eq(edges_lines(bare), ["一二", "三。四", "五"])
}

///|
test "words on one line that fit keep their width; a label's closing mark is its own" {
  let _ = edges_spaced()
  assert_eq(layout_text("你好。", 16.0, 400, 300.0, true).w, 48.0)
  assert_eq(layout_text("你好。", 16.0, 400, 300.0, false).w, 48.0)
  assert_eq(layout_text("（好）", 16.0, 400, 300.0, true).w, 48.0)
  // where it fits only without that half: as wide as the room it fits in, still one line
  let tight = layout_text("你好。", 16.0, 400, 40.0, true)
  assert_eq(tight.line_start.length(), 1)
  assert_eq(tight.w, 40.0)
}

///|
test "the eighth of an em before a Latin letter is not at a line's end" {
  let _ = edges_spaced()
  // 三 18 (its eighth after it) ends at 50, its ink at 48
  let tl = layout_text("一二三ab", 16.0, 400, 48.0, true)
  assert_eq(edges_lines(tl), ["一二三", "ab"])
  assert_eq(tl.line_w[0], 48.0)
}

///|
test "a wrapped line starting with an opening mark starts with its ink, its cell inside the line" {
  let _ = edges_spaced()
  let tl = layout_text("一二三四（五）", 16.0, 400, 64.0, true)
  assert_eq(edges_lines(tl), ["一二三四", "（五）"])
  // （ in [0, 8], drawn 8 to the left (its ink, the second half of its em, from 0); 五 right after
  assert_eq(tl.xs[4], 0.0)
  assert_eq(tl.adv_at(4), 8.0)
  assert_eq(tl.pen_x(4), -8.0)
  assert_eq(tl.xs[5], 8.0)
  assert_eq(tl.line_w[1], 40.0)
  // a caret before 五, after （, and a tap on （'s first half
  assert_eq(tl.caret(5), (8.0, 1))
  assert_eq(tl.offset_at(3.0, tl.line_h * 1.5), 4)
  assert_eq(tl.offset_at(6.0, tl.line_h * 1.5), 5)
  // a width probe counts the same lines
  assert_eq(count_text_lines(tl.shaped, tl.text, 64.0, 0.0, []), 2)
}

///|
test "a finger on the left half of the character after a wrapped line's opening mark picks that character's word" {
  let _ = edges_spaced()
  let tl = layout_text("一二三四（五）", 16.0, 400, 64.0, true)
  // 五 in [8, 24] on the second line, （ in [0, 8]: at 0.75 em, 五 (offset 5), not （
  assert_eq(tl.picked_at(12.0, 1, tl.text.length()), 5)
  assert_eq(tl.picked_at(4.0, 1, tl.text.length()), 4)
}

///|
test "an opening mark starting a text or a line after a line break keeps its empty half" {
  let _ = edges_spaced()
  let first = layout_text("（一）", 16.0, 400, 300.0, true)
  assert_eq(first.xs[1], 16.0)
  assert_eq(first.pen_x(0), 0.0)
  let after_break = layout_text("一\n（二）", 16.0, 400, 300.0, true)
  assert_eq(after_break.xs[3], 16.0)
  assert_eq(after_break.lead, [])
}

///|
test "a closing bracket before an ASCII stop its empty half narrower" {
  let _ = edges_spaced()
  assert_eq(shape("（好）,", 16.0, 400).adv, [16.0, 16.0, 8.0, 8.0])
  assert_eq(shape("」.", 16.0, 400).adv, [8.0, 8.0])
  assert_eq(shape("好）!", 16.0, 400).adv, [16.0, 8.0, 8.0])
  // not before a letter, nor an opening bracket before a stop
  assert_eq(shape("好）a", 16.0, 400).adv, [16.0, 16.0, 8.0])
  assert_eq(shape("（,", 16.0, 400).adv, [16.0, 8.0])
}

///|
/// A paragraph of `runs` at 10 points (spaced_rich's), with code on no ground of its own.
fn edges_bare_rich(runs : Array[Run]) -> Rich {
  { ..one_rich(plain("")), runs, code_bg: 0L }
}

///|
test "marks where two runs meet are set closer as within one run" {
  let _ = edges_spaced()
  // 」 before ， across runs: as 「好」，再 in one
  assert_eq(spaced_rich([plain("「好」"), plain("，再")]), spaced_rich([plain("「好」，再")]))
  assert_eq(spaced_rich([plain("「好」"), plain("，再")]), [10.0, 10.0, 5.0, 10.0, 10.0])
  // two opening marks: the second's empty first half, its glyph drawn that much left
  let two = rich_prep({ ..one_rich(plain("")), runs: [plain("《"), plain("「书」")] }, one=false)
  assert_eq(two.adv, [10.0, 5.0, 10.0, 10.0])
  assert_eq(two.pre, [0.0, -5.0, 0.0, 0.0])
  // a closing bracket before an ASCII stop
  assert_eq(spaced_rich([plain("（好）"), plain(".")]), [10.0, 10.0, 5.0, 5.0])
}

///|
test "code on no ground parted from Han beside it by an eighth of the words' em, its own columns a grid" {
  let t = edges_spaced()
  t.words_spaced_here(none=true)
  let bare = rich_prep(edges_bare_rich([plain("运行"), code("pnpm"), plain("安装")]), one=false).adv
  t.words_spaced_here()
  let now = rich_prep(edges_bare_rich([plain("运行"), code("pnpm"), plain("安装")]), one=false)
  let added = []
  for k in 0..<now.adv.length() {
    added.push(now.adv[k] - bare[k])
  }
  // 行|p and m|安: an eighth of 10 after 行 and after m, nothing between p, n, p, m
  assert_eq(added, [0.0, 1.25, 0.0, 0.0, 0.0, 1.25, 0.0, 0.0])
  // the eighths left out where a line ends after them
  assert_eq(now.trail[1], 1.25)
  assert_eq(now.trail[5], 1.25)
  // code on a ground of its own: its room parts it
  let boxed = rich_prep({ ..one_rich(plain("")), runs: [plain("运行"), code("pnpm"), plain("安装")] }, one=false)
  assert_eq(boxed.adv[1], 10.0)
}

///|
test "a paragraph of runs fits a closing mark at its line's end without its empty half, and starts a wrapped line with an opening mark's ink" {
  let _ = edges_spaced()
  let r = { ..one_rich(plain("")), runs: [plain("一二三"), plain("。四五六（七）")] }
  let lay = rich_lines(r, rich_prep(r, one=false), 35.0)
  // 一二三。 fits in 35 (its 。's ink ends at 35), 四五六 next, then （七）
  assert_eq(lay.line_start, [0, 4, 7])
  assert_eq(lay.line_w[0], 35.0)
  // （ starts the third line: its cell [0, 5], drawn 5 to the left, 七 right after it
  assert_eq(lay.xs[7], 0.0)
  assert_eq(lay.adv[7], 5.0)
  assert_eq(lay.pre[7], -5.0)
  assert_eq(lay.xs[8], 5.0)
  // what every width shares is left as it was
  assert_eq(rich_prep(r, one=false).adv[7], 10.0)
}

///|
test "a line with nowhere to break is cut after a delimiter, then between a word's parts, not mid-letter" {
  let _ = Tester::new(fn(_) {  }, w=300.0, h=300.0)
  // ten letters a line: aaaa_|bbbbCcc
  let tl = layout_text("aaaa_bbbbCcc", 10.0, 400, 50.0, true)
  assert_eq(edges_lines(tl), ["aaaa_", "bbbbCcc"])
  let camel = layout_text("aaaaaabbbbCcc", 10.0, 400, 50.0, true)
  assert_eq(edges_lines(camel), ["aaaaaabbbb", "Ccc"])
  // a line that has a break opportunity breaks there as before
  let spaced = layout_text("aaaa bbbb_cccc", 10.0, 400, 50.0, true)
  assert_eq(edges_lines(spaced), ["aaaa ", "bbbb_cccc"])
  // a paragraph of runs, the same
  let r = { ..one_rich(plain("")), runs: [plain("aaaa_"), plain("bbbbCcc")] }
  let lay = rich_lines(r, rich_prep(r, one=false), 50.0)
  assert_eq(lay.line_start, [0, 5])
}

///|
test "a selection across a right-to-left word's edge: a rect for each stretch of it seen together" {
  let t = Tester::new(
    fn(c) { c.column(w=Px(300.0), fn() { c.rich([plain("ab \u{5D0}\u{5D1}\u{5D2}")], size=10.0) |> ignore }) |> ignore },
    w=300.0,
    h=300.0,
  )
  let (lay, _, _) = t.rich_of("ab").unwrap()
  // b and the space at 5 to 15, alef at 25 to 30: gimel and bet between them are not picked
  let rs = lay.rects(1, 4)
  assert_eq(rs.map(fn(r) { (r.0, r.2) }), [(5.0, 10.0), (25.0, 5.0)])
  // left to right only: one rect a line, as before
  let lt = Tester::new(
    fn(c) { c.column(w=Px(300.0), fn() { c.rich([plain("abcd")], size=10.0) |> ignore }) |> ignore },
    w=300.0,
    h=300.0,
  )
  let (ll, _, _) = lt.rich_of("abcd").unwrap()
  assert_eq(ll.rects(1, 3).map(fn(r) { (r.0, r.2) }), [(5.0, 10.0)])
}

///|
test "a line through Chinese words is through their body's middle, a line under them clear of their strokes" {
  let t = Tester::new(
    fn(c) {
      c.column(w=Px(300.0), fn() {
        c.rich(
          [
            span("删除", strike=true),
            plain(" "),
            span("ab", strike=true),
            plain(" "),
            span("下划", underline=true),
            plain(" "),
            span("cd", underline=true),
          ],
          size=20.0,
        )
        |> ignore
      })
      |> ignore
    },
    w=300.0,
    h=300.0,
  )
  t.draw()
  let sc = g().scale
  let (lay, _, oy) = t.rich_of("删除").unwrap()
  let base = oy + lay.line_base[0]
  let th = dmax(1.0, (20.0 / 15.0 * sc).round() / sc)
  // the lines, left to right: through 删除, through ab, under 下划, under cd
  let lines = t.drawn_rects().filter(fn(r) { r.3 == th && r.2 > 0.0 })
  lines.sort_by(fn(p, q) { p.0.compare(q.0) })
  assert_eq(lines.length(), 4)
  let (a, d) = (lay.run_a[0], lay.run_d[0])
  // through 删除: (ascent - descent) / 2 up, held between 0.35 and 0.42 em, above the line through ab (0.27 em up)
  let mid = dmin(dmax((a - d) * 0.5, 7.0), 8.4)
  assert_eq(lines[0].1, glyph_y(base - mid - th / 2.0, sc))
  assert_eq(lines[1].1, glyph_y(base - 20.0 * 0.27 - th / 2.0, sc))
  assert_true(lines[0].1 < lines[1].1)
  // under 下划: 0.18 em down, below the line under cd (0.12 em)
  assert_eq(lines[2].1, glyph_y(base + 20.0 * 0.18, sc))
  assert_eq(lines[3].1, glyph_y(base + 20.0 * 0.12, sc))
  assert_true(lines[2].1 > lines[3].1)
}

///|
fn edges_core_text() -> (Tester, () -> Unit) {
  let t = edges_spaced()
  t.words_spaced_here(by_host=true)
  let host = @hostapi.host()
  let shape_clusters = host.shape
  // Core Text shapes a final 。 half an em narrower than the same glyph in the line.
  host.shape = fn(text, size, weight, style, out) {
    let n = shape_clusters(text, size, weight, style, out)
    if n > 0 && text.has_suffix("。") {
      out[(n - 1) * 4 + 2] -= size * 0.5
    }
    n
  }
  (t, fn() { host.shape = shape_clusters })
}

///|
test "a full stop before a Latin link has its in-line native advance, including across a companion font" {
  let (t, restore) = edges_core_text()
  defer { restore() }
  let link = @text.link("PR #9707", "pr")
  let r = edges_bare_rich([plain("通过。"), plain(""), link])
  fn check() -> Unit raise {
    let p = rich_prep(r)
    let joined = shape("通过。PR #9707", 10.0, 400)
    assert_eq(p.adv[2], 10.0)
    assert_eq(p.adv, joined.adv)
    assert_eq(p.text, "通过。PR #9707")
    assert_eq(p.run_c0[2], 3)
    assert_eq(p.run_of[3], 2)
    let wrap = rich_lines(r, p, 25.0)
    assert_eq(wrap.line_start[1], 3)
    assert_eq(wrap.line_w[0], 25.0)
    assert_eq(shape("通过。", 10.0, 400).adv[2], 5.0)
  }
  check()
  assert_true(face_add(@hostapi.face_ui_cjk, "/fonts/cjk.ttf"))
  face_set_cjk(@hostapi.face_ui, @hostapi.face_ui_cjk, scale=1.0, weight_off=0)
  check()
  let ov : @view.CjkOverride = { face: @hostapi.face_ui_cjk, scale: 1.0, weight_off: 0 }
  assert_eq(shape("通过。PR", 10.0, 400, style=@hostapi.style_mono, cjk_override=Some(ov)).adv[2], 5.0)
  t.words_spaced_here(none=true)
  assert_eq(rich_prep(r, one=false).adv[2], 5.0)
  assert_eq(shape("通过。PR", 10.0, 400).adv[2], 5.0)
}

///|
test "a full stop keeps its inline width before CJK words and symbols in links" {
  let (_, restore) = edges_core_text()
  defer { restore() }
  fn check(label : String) -> Unit raise {
    let text = "通过。" + label
    let r = edges_bare_rich([plain("通过。"), @text.link(label, "pr")])
    let p = rich_prep(r)
    assert_eq(p.adv[2], 10.0, msg=label)
    assert_eq(p.text, text)
    assert_eq(p.run_c0[1], 3)
    assert_eq(p.starts[3], 3)
    assert_eq(p.run_of[3], 1)
    let joined = shape(text, 10.0, 400)
    assert_eq(p.lens, joined.lens)
    assert_eq(p.adv, joined.adv)
    let line = rich_lines(r, p, 300.0)
    let links = rich_link_pieces(r, line, 0.0, 0.0)
    assert_eq(links.length(), 1)
    let (owner, sx, _, ex, _) = links[0]
    assert_eq(owner, 1)
    assert_eq(sx, 30.0)
    assert_eq(ex, line.line_w[0])
    assert_eq(line.offset_at(sx, 0.0), 3)
    assert_eq(line.run_at(3), 1)
    let wrapped = rich_lines(r, p, 25.0)
    assert_eq(wrapped.line_start[1], 3)
    assert_eq(wrapped.line_w[0], 25.0)
  }
  for companion in [false, true] {
    if companion {
      assert_true(face_add(@hostapi.face_ui_cjk, "/fonts/cjk.ttf"))
      face_set_cjk(@hostapi.face_ui, @hostapi.face_ui_cjk, scale=1.0, weight_off=0)
    }
    for label in ["查看详情", "#9707", "(PR)", "📝", "𠀀"] { check(label) }
  }
  let combining = edges_bare_rich([plain("通过。"), @text.link("\u{0301}a", "pr")])
  let sep = rich_prep(combining)
  assert_eq(sep.lens[2], 1)
  assert_eq(sep.starts[sep.run_c0[1]], 3)
  for newline in ["\n", "\r\n", "\u{2028}"] {
    let r = edges_bare_rich([plain("通过。"), @text.link(newline + "PR", "pr")])
    assert_eq(rich_prep(r).adv[2], 5.0)
  }
}

///|
test "reshaping wide ambiguous marks keeps the context after a full stop" {
  let (t, restore) = edges_core_text()
  defer { restore() }
  t.cjk_face_marks()
  let r = edges_bare_rich([plain("A…B通过。"), @text.link("PR", "pr")])
  let p = rich_prep(r)
  assert_eq(p.adv[5], 10.0)
  assert_true(p.adv[1] < 9.5)
  assert_eq(p.adv, shape("A…B通过。PR", 10.0, 400).adv)
  assert_eq(p.run_c0[1], 6)
  assert_eq(p.run_of[6], 1)
  assert_eq(p.starts[6], 6)
  assert_eq(shape("A…B通过。", 10.0, 400).adv[5], 5.0)
  t.words_spaced_here(none=true)
  assert_eq(rich_prep(r, one=false).adv[5], 5.0)
}

///|
test "cached companion font spans keep stop widths for prose and code as spacing changes" {
  let (t, restore) = edges_core_text()
  defer { restore() }
  t.cjk_face_marks()
  assert_true(face_add(@hostapi.face_ui_cjk, "/fonts/cjk.ttf"))
  let ov : @view.CjkOverride = { face: @hostapi.face_ui_cjk, scale: 1.0, weight_off: 0 }
  let code = @hostapi.style_face(@hostapi.face_code)
  fn stop(label : String, style : Int) -> Double {
    shape("A…B通过。#" + label, 10.0, 400, style~, cjk_override=Some(ov)).adv[5]
  }
  // Change the suffix to miss the whole-string cache while reusing the same companion spans.
  assert_eq(stop("one", 0), 10.0)
  assert_eq(stop("two", code), 5.0)
  assert_eq(stop("three", 0), 10.0)
  set_cjk_autospace(false)
  defer { set_cjk_autospace(true) }
  assert_eq(stop("four", 0), 5.0)
  assert_eq(stop("five", code), 5.0)
  set_cjk_autospace(true)
  assert_eq(stop("six", code), 5.0)
  assert_eq(stop("seven", 0), 10.0)
}

///|
test "companion font stop context does not collide in segment cache across quote orders" {
  fn check_pair(quote_first : Bool) -> Unit raise {
    let (_, restore) = edges_core_text()
    defer { restore() }
    assert_true(face_add(@hostapi.face_ui_cjk, "/fonts/cjk.ttf"))
    face_set_cjk(@hostapi.face_ui, @hostapi.face_ui_cjk, scale=1.0, weight_off=0)
    let (quoted, unquoted) = if quote_first {
      (shape("“A通过。”", 10.0, 400), shape("通过。”X", 10.0, 400))
    } else {
      let u = shape("通过。”X", 10.0, 400)
      (shape("“A通过。”", 10.0, 400), u)
    }
    assert_eq(quoted.starts, [0, 1, 2, 3, 4, 5])
    assert_eq(quoted.lens, [1, 1, 1, 1, 1, 1])
    assert_eq(quoted.adv[4], 10.0)
    assert_eq(unquoted.starts, [0, 1, 2, 3, 4])
    assert_eq(unquoted.lens, [1, 1, 1, 1, 1])
  }
  check_pair(true)
  check_pair(false)
}

///|
test "stripped context punctuation does not leak trail or lead onto the next rich run" {
  let (_, restore) = edges_core_text()
  defer { restore() }
  let r = edges_bare_rich([plain("通过。"), @text.link("」，", "pr")])
  let p = rich_prep(r)
  let joined = shape("通过。」，", 10.0, 400)
  assert_eq(p.starts, joined.starts)
  assert_eq(p.lens, joined.lens)
  assert_eq(p.adv, joined.adv)
  assert_eq(p.trail, joined.trail)
  assert_eq(p.lead, joined.lead)
  assert_eq(sparse_at(p.trail, 3), 0.0)
  let wrap = rich_lines(r, p, 25.0)
  let single = edges_bare_rich([plain("通过。」，")])
  let single_wrap = rich_lines(single, rich_prep(single), 25.0)
  assert_true(wrap.line_start[1] < 4)
  assert_eq(wrap.line_start, single_wrap.line_start)
  assert_eq(wrap.line_w, single_wrap.line_w)

  let r2 = edges_bare_rich([plain("通过。"), @text.link("（注）", "pr")])
  let p2 = rich_prep(r2)
  let joined2 = shape("通过。（注）", 10.0, 400)
  assert_eq(p2.starts, joined2.starts)
  assert_eq(p2.lens, joined2.lens)
  assert_eq(p2.adv, joined2.adv)
  assert_eq(p2.trail, joined2.trail)
  assert_eq(p2.lead, joined2.lead)
}
