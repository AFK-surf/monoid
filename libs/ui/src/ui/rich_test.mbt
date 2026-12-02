// The fake host makes Latin 5 px wide at size 10 (6 in the code face), CJK
// 10, lines round(1.42 × size) high.

///|
fn rich_view(
  runs : Array[@ui.Run],
  w : Double,
  on_link? : (String) -> Unit = fn(_) {  },
  code_scale? : Double = 1.0,
) -> @ui.Tester {
  @ui.Tester::new(
    fn(c) {
      c.column(w=Px(w), fn() {
        c.rich(runs, size=10.0, code_scale~, on_link~, pressed_bg=0x11223344L)
        |> ignore
      })
      |> ignore
    },
    w=300.0,
    h=300.0,
  )
}

///|
test "a paragraph of runs wraps as one text: a word across runs stays whole" {
  // "cd" bold and "ef" plain make one word, kept on one line
  let t = rich_view(
    [@ui.plain("ab "), @ui.bold("cd"), @ui.plain("ef 你好世界")],
    30.0,
  )
  assert_eq(t.lines_of("ab"), ["ab ", "cdef ", "你好世", "界"])
}

///|
test "Chinese and Latin mixed across styled runs break where UAX #14 allows" {
  let t = rich_view(
    [
      @ui.plain("这是"),
      @ui.italic("italic"),
      @ui.plain("和"),
      @ui.strike("struck"),
      @ui.plain("，「引用」好"),
    ],
    60.0,
  )
  let lines = t.lines_of("这是")
  // nothing is lost or doubled, a word in a run never splits, the comma
  // stays with the word before it, the opening bracket with the one after
  assert_eq(lines.join(""), "这是italic和struck，「引用」好")
  assert_eq(lines, ["这是italic和", "struck，「引", "用」好"])
}

///|
test "a code run has room either side of its words, on its ground" {
  let t = rich_view([@ui.plain("a "), @ui.code("x"), @ui.plain(" b")], 200.0)
  // the code face's x is 6 wide, and 3 of room either side
  let rs = t.run_rects("x")
  assert_eq(rs.length(), 1)
  assert_eq(rs[0].2, 12.0)
  // its ground is drawn behind it
  let grounds = t
    .drawn_rects()
    .filter(fn(r) { r.4 == 0x7676801FL })
  assert_eq(grounds.length(), 1)
  assert_eq(grounds[0].2, 12.0)
}

///|
test "a larger run makes its line taller; the runs share a baseline" {
  let t = rich_view([@ui.plain("small "), @ui.span("BIG", scale=2.0)], 200.0)
  let (_, _, _, h) = t.rect_of("small").unwrap()
  // the paragraph's lines are 14, the big run's 28
  assert_eq(h, 28.0)
  let glyphs = t.drawn_glyphs()
  // the fake glyphs hang 10 above the baseline: all on one
  let y0 = glyphs[0].1
  assert_true(glyphs.iter().all(fn(g) { g.1 == y0 }))
}

///|
test "a link is tapped, held it shows pressed, and it says where it leads" {
  let went = []
  let t = rich_view(
    [@ui.plain("read "), @ui.link("the docs", "https://example.com/docs"), @ui.plain(" now")],
    200.0,
    on_link=fn(href) { went.push(href) },
  )
  let (x, y, w, h) = t.run_rects("the docs")[0]
  t.press_at(x + w / 2.0, y + h / 2.0)
  assert_true(t.drawn_rects().iter().any(fn(r) { r.4 == 0x11223344L }))
  t.release(x + w / 2.0, y + h / 2.0)
  t.frame()
  assert_eq(went, ["https://example.com/docs"])
  // the words around it lead nowhere
  t.tap_run("now")
  assert_eq(went.length(), 1)
}

///|
test "a link in runs one after another (a reference's @ and its title) is one link: pressed whole, tapped once, told once" {
  let went = []
  let told = []
  let rect : Ref[(Double, Double, Double, Double)?] = Ref(None)
  let t = @ui.Tester::new(
    fn(c) {
      c.column(w=Px(200.0), fn() {
        c.rich(
          [
            @ui.plain("see "),
            @ui.span("@", link="x://c", color=0xFF0000FFL),
            @ui.span("Title", link="x://c"),
            @ui.plain(" end"),
          ],
          size=10.0,
          on_link=fn(href) { went.push(href) },
          on_link_shown=Some(fn(href, words, id) {
            told.push((href, words))
            rect.val = c.rect_of(id)
          }),
          pressed_bg=0x11223344L,
        )
        |> ignore
      })
      |> ignore
    },
    w=300.0,
    h=300.0,
  )
  assert_true(told.length() >= 1 && told.iter().all(fn(l) { l == ("x://c", "@Title") }), msg="\{Repr(told)}")
  // where it is: round both, from its @ (what hangs by it lines up there)
  t.frame()
  let (ax, _, _, _) = t.run_rects("@")[0]
  let (x, y, w, h) = t.run_rects("Title")[0]
  guard rect.val is Some((rx, _, rw, _)) else { fail("no rect") }
  assert_true((rx - ax).abs() < 0.5 && (rx + rw - (x + w)).abs() < 0.5, msg="\{Repr(rect.val)} @ at \{ax}, title to \{x + w}")
  t.press_at(x + w / 2.0, y + h / 2.0)
  // its @ on the same ground as its title
  assert_eq(t.drawn_rects().filter(fn(r) { r.4 == 0x11223344L }).length(), 2)
  t.release(x + w / 2.0, y + h / 2.0)
  t.frame()
  assert_eq(went, ["x://c"])
}

///|
test "a link that wraps is one target on each of its lines" {
  let went = []
  let t = rich_view(
    [@ui.plain("go "), @ui.link("one two three", "x://y"), @ui.plain(" end")],
    40.0,
    on_link=fn(href) { went.push(href) },
  )
  let rs = t.run_rects("one two three")
  assert_true(rs.length() >= 2)
  let (x, y, w, h) = rs[rs.length() - 1]
  t.tap(x + w / 2.0, y + h / 2.0)
  assert_eq(went, ["x://y"])
}

///|
test "strikethrough and the layout's offsets, carets and rects" {
  let t = rich_view([@ui.plain("ab"), @ui.strike("cd"), @ui.plain("\nef")], 200.0)
  // the line through "cd": 10 wide
  assert_true(t.drawn_rects().iter().any(fn(r) { r.2 == 10.0 && r.3 == 1.0 }))
  let (rl, _, _) = t.rich_of("ab").unwrap()
  assert_eq(rl.line_count(), 2)
  assert_eq(rl.offset_at(12.0, 3.0), 2)
  assert_eq(rl.offset_at(100.0, 20.0), 7)
  let (x, top, h) = rl.caret(5)
  assert_eq((x, top, h), (0.0, 14.0, 14.0))
  // a selection over the break: a rect on each line
  assert_eq(rl.rects(1, 6), [(5.0, 0.0, 15.0, 14.0), (0.0, 14.0, 5.0, 14.0)])
  assert_eq(rl.run_at(2), 1)
}

///|
test "max_lines: a paragraph cut after that many lines, the last ending in an ellipsis, the runs before kept" {
  let t = @ui.Tester::new(
    fn(c) {
      c.column(w=Px(60.0), fn() {
        c.rich(
          [@ui.plain("ab "), @ui.bold("cd"), @ui.plain(" ef gh ij kl mn op")],
          size=10.0,
          max_lines=1,
        )
        |> ignore
        c.rich([@ui.plain("xy "), @ui.bold("zw")], size=10.0, max_lines=1)
        |> ignore
      })
      |> ignore
    },
    w=300.0,
    h=300.0,
  )
  let lines = t.lines_of("ab")
  assert_eq(lines.length(), 1)
  assert_true(lines[0].has_prefix("ab cd ef"))
  assert_true(lines[0].has_suffix("…"))
  // the bold run is where it was
  assert_eq(t.run_rects("cd").length(), 1)
  // what fits is not cut
  assert_eq(t.lines_of("xy"), ["xy zw"])
}

///|
test "on one line: cut with an ellipsis where its column is narrower, as Ctx::text's words; whole again where it has the room" {
  let w = Ref(60.0)
  let t = @ui.Tester::new(
    fn(c) {
      c.column(w=Px(w.val), fn() {
        c.rich([@ui.plain("ab "), @ui.bold("cd"), @ui.plain(" ef gh ij kl mn op")], size=10.0, wrap=false) |> ignore
        c.rich([@ui.plain("xy "), @ui.bold("zw")], size=10.0, wrap=false) |> ignore
      })
      |> ignore
    },
    w=300.0,
    h=300.0,
  )
  let lines = t.lines_of("ab")
  assert_eq(lines.length(), 1)
  assert_true(lines[0].has_prefix("ab cd ef"))
  assert_true(lines[0].has_suffix("…"))
  match t.rich_of("ab") {
    Some((rl, _, _)) => assert_true(rl.w <= 60.0, msg="\{rl.w} wide in 60")
    None => fail("no ab")
  }
  // the bold run is where it was
  assert_eq(t.run_rects("cd").length(), 1)
  // what fits is not cut
  assert_eq(t.lines_of("xy"), ["xy zw"])
  // the column wide enough: all of it
  w.val = 200.0
  t.frame()
  assert_eq(t.lines_of("ab"), ["ab cd ef gh ij kl mn op"])
}

///|
test "on one line: its line breaks spaces, as Ctx::text's, and never wider than its column, whatever its alignment" {
  let t = @ui.Tester::new(
    fn(c) {
      c.column(w=Px(60.0), align=AStart, fn() {
        c.rich([@ui.plain("ab\ncd"), @ui.bold(" ef\n\n gh ij kl mn op")], size=10.0, wrap=false) |> ignore
        c.text("pq\nrs tu vw xy zz yy", size=10.0, wrap=false) |> ignore
      })
      |> ignore
    },
    w=300.0,
    h=300.0,
  )
  let lines = t.lines_of("ab")
  assert_eq(lines.length(), 1)
  assert_true(lines[0].has_prefix("ab cd ef"), msg=lines[0])
  assert_true(lines[0].has_suffix("…"), msg=lines[0])
  match t.rich_of("ab") {
    Some((rl, _, _)) => assert_true(rl.w <= 60.0, msg="\{rl.w} wide in 60")
    None => fail("no ab")
  }
  let plain = t.lines_of("pq")
  assert_eq(plain.length(), 1)
  assert_true(plain[0].has_prefix("pq rs"), msg=plain[0])
  assert_true(plain[0].has_suffix("…"), msg=plain[0])
}

///|
test "on one line with its breaks kept (code shown as written): a line each, as wide as the widest" {
  let t = @ui.Tester::new(
    fn(c) {
      c.sideways("code", fn() {
        c.rich([@ui.span("let a = 1\nlet bb = a + a + a + a + a + a", mono=true)], size=10.0, wrap=false, breaks=true)
        |> ignore
        c.text("x = 1\ny = 2", size=10.0, wrap=false, breaks=true) |> ignore
      })
      |> ignore
    },
    w=60.0,
    h=300.0,
  )
  assert_eq(t.lines_of("let a").length(), 2)
  assert_eq(t.lines_of("x = 1").length(), 2)
  match t.rich_of("let a") {
    Some((rl, _, _)) => assert_true(rl.w > 60.0, msg="\{rl.w}: cut")
    None => fail("no code")
  }
}

///|
test "the same words in runs whose ranges moved (as many runs): drawn in the runs as they are now" {
  let red = 0xFF0000FFL
  let ink = 0x000000FFL
  let runs = @signals.signal([@ui.span("ab", color=red), @ui.plain("cd")])
  let t = @ui.Tester::new(
    fn(c) {
      // in a box of its own size, laid out as before: only the paragraph's runs change
      c.box(w=Px(200.0), h=Px(40.0), fn() { c.rich(runs.get(), size=10.0, color=ink) |> ignore }) |> ignore
    },
    w=300.0,
    h=100.0,
  )
  t.frame()
  let colors = fn() {
    let g = t.drawn_glyphs().copy()
    g.sort_by(fn(a, b) { a.0.compare(b.0) })
    g.map(fn(x) { x.2 })
  }
  assert_eq(colors(), [red, red, ink, ink])
  // the red one word on: still two runs, the same words
  runs.set([@ui.span("abc", color=red), @ui.plain("d")])
  t.frame()
  assert_eq(colors(), [red, red, red, ink])
  // and back, shorter
  runs.set([@ui.span("a", color=red), @ui.plain("bcd")])
  t.frame()
  assert_eq(colors(), [red, ink, ink, ink])
}

///|
test "a paragraph cut after its max_lines, drawn again in later frames as it was: its cut kept with its layout" {
  let red = 0xFF0000FFL
  let t = @ui.Tester::new(
    fn(c) {
      c.column(w=Px(60.0), fn() {
        c.rich([@ui.plain("ab "), @ui.span("cd", color=red), @ui.plain(" ef gh ij kl mn op")], size=10.0, max_lines=1)
        |> ignore
      })
      |> ignore
    },
    w=300.0,
    h=300.0,
  )
  let first = t.drawn_glyphs().map(fn(g) { g.2 })
  // frames after: the layout kept, the runs it was cut into with it (the ellipsis a run of its own)
  t.frame()
  t.frame()
  assert_eq(t.drawn_glyphs().map(fn(g) { g.2 }), first)
  assert_eq(first.filter(fn(k) { k == red }).length(), 2)
  assert_true(t.lines_of("ab")[0].has_suffix("…"))
}

///|
test "a label's ground: its own room, height and corner, and room after it off the ground" {
  let label : @ui.Ground = { room: 0.6, height: 2.0, corner: 0.5, after: 0.4 }
  let t = rich_view(
    [@ui.span("ab", bg=0x11111111L, ground=Some(label)), @ui.plain("cd "), @ui.span("ef", bg=0x22222222L)],
    200.0,
  )
  // "ab" is 10 wide: 6 of room either side on its ground and 4 after it, so "cd" starts 26 in
  let (ax, _, aw, _) = t.run_rects("ab")[0]
  let (cx, _, _, _) = t.run_rects("cd")[0]
  assert_eq(aw, 26.0)
  assert_eq(cx - ax, 26.0)
  let grounds = t.drawn_rects().filter(fn(r) { r.4 == 0x11111111L })
  assert_eq(grounds.length(), 1)
  // 22 wide (not under the room after it), 20 high, centred where a code run's ground beside it is
  let (gx, gy, gw, gh, _) = grounds[0]
  assert_eq((gx, gw, gh), (ax, 22.0, 20.0))
  let (_, py, _, ph, _) = t.drawn_rects().filter(fn(r) { r.4 == 0x22222222L })[0]
  assert_true((gy + gh / 2.0 - (py + ph / 2.0)).abs() < 0.001)
}

///|
test "a label is one thing: a line breaks before it, not within it, where it fits on a line" {
  let label : @ui.Ground = { room: 0.6, height: 2.0, corner: 0.5, after: 0.0 }
  // "aaaa " 25, the label 25 and 6 of room either side: 62 in 50
  let t = rich_view([@ui.plain("aaaa "), @ui.span("bb cc", bg=0x11111111L, ground=Some(label))], 50.0)
  assert_eq(t.lines_of("aaaa"), ["aaaa ", "bb cc"])
  let grounds = t.drawn_rect_corners().filter(fn(r) { r.4 == 0x11111111L })
  assert_eq(grounds.length(), 1)
  assert_eq(grounds[0].5, (5.0, 5.0, 5.0, 5.0))
}

///|
test "a label wider than a line breaks within it, its ground torn where it goes on" {
  let label : @ui.Ground = { room: 0.6, height: 2.0, corner: 0.5, after: 0.0 }
  let t = rich_view([@ui.span("aaaa bbbb cccc", bg=0x11111111L, ground=Some(label))], 50.0)
  // 6 of room and "aaaa bbbb" is 51: on three lines
  assert_eq(t.lines_of("aaaa"), ["aaaa ", "bbbb ", "cccc"])
  // each piece torn on a side, drawn as its outline, not a rounded box
  assert_eq(t.drawn_rects().filter(fn(r) { r.4 == 0x11111111L }).length(), 0)
}

///|
test "consecutive pill runs sharing link, bg, and ground draw one unified capsule without splitting across lines" {
  let pill : @ui.Ground = { room: 0.5, height: 1.6, corner: 0.8, after: 0.0 }
  let icon : @ui.InlineDrawing = { width: 1.0, height: 0.9, baseline: 0.75, paths: [], words: [] }
  let href = "https://app.example.com/o/ws/st/c-1?service=job_1"
  let t = rich_view(
    [
      @ui.plain("open "),
      @ui.span("", drawing=Some(icon), link=href, bg=0x224488FFL, ground=Some(pill)),
      @ui.span("Panel", link=href, bg=0x224488FFL, ground=Some(pill)),
      @ui.span(":8080", link=href, bg=0x224488FFL, ground=Some(pill)),
    ],
    220.0,
  )
  // All three runs draw as one continuous rounded capsule rect: 5 (left room) + 10 (icon) + 25 (Panel) + 25 (:8080) + 5 (right room) = 70.
  let grounds = t.drawn_rects().filter(fn(r) { r.4 == 0x224488FFL })
  assert_eq(grounds.length(), 1)
  let (gx, _, gw, _, _) = grounds[0]
  let (sx, _, sw, _) = t.run_rects(":8080")[0]
  assert_eq((gx, gw), (25.0, 70.0))
  assert_true(gx + gw >= sx + sw - 0.5, msg="pill rect (\{gx}, \{gw}) covers icon + Panel + :8080")
}

///|
/// A mark 10 wide (at size 10) of no text of its own, as a link's trailing ↗ is.
fn trailing_mark() -> @ui.InlineDrawing {
  { width: 1.0, height: 0.9, baseline: 0.75, paths: [], words: [] }
}

///|
test "a capsule of many runs goes to the next line whole where it fits there, its leading mark with it" {
  let pill : @ui.Ground = { room: 0.5, height: 1.6, corner: 0.8, after: 0.0 }
  let href = "https://app.example.com/o/ws/st/c-1?service=job_1"
  // "aaaa " 25, then the capsule: 5 of room, the mark 10, "Panel" 25, ":80" 15, 5 of room = 60; 85 in 70
  let t = rich_view(
    [
      @ui.plain("aaaa "),
      @ui.span("", drawing=Some(trailing_mark()), link=href, bg=0x224488FFL, ground=Some(pill)),
      @ui.span("Panel", link=href, bg=0x224488FFL, ground=Some(pill)),
      @ui.span(":80", link=href, bg=0x224488FFL, ground=Some(pill)),
    ],
    70.0,
  )
  assert_eq(t.lines_of("aaaa"), ["aaaa ", "Panel:80"])
  let (rl, _, _) = t.rich_of("aaaa").unwrap()
  // the mark (the capsule's first cluster) on the second line with its words, not left at the end of the first
  assert_eq(rl.line_of[rl.run_c0[1]], 1)
  assert_eq(rl.line_of[rl.run_c0[2]], 1)
  // one capsule, whole, on the second line
  let grounds = t.drawn_rects().filter(fn(r) { r.4 == 0x224488FFL })
  assert_eq(grounds.length(), 1)
  assert_eq((grounds[0].0, grounds[0].2), (0.0, 60.0))
}

///|
test "a link's trailing mark stays on its link's line, where it would not fit there alone" {
  let href = "https://example.com/docs"
  // "aaaa bbbb" 45 fills the line, the mark (10) after it past its end: it stays with \"bbbb\"
  let t = rich_view(
    [@ui.plain("aaaa "), @ui.span("bbbb", link=href), @ui.span("", drawing=Some(trailing_mark()), link=href)],
    45.0,
  )
  let (rl, _, _) = t.rich_of("bbbb").unwrap()
  let mark = rl.run_c0[2]
  assert_eq(rl.line_of[mark], rl.line_of[mark - 1])
  // and before Chinese words that may start a line anywhere: still with the link, they on the next line
  let t2 = rich_view(
    [@ui.span("bbbb", link=href), @ui.span("", drawing=Some(trailing_mark()), link=href), @ui.plain("你好")],
    35.0,
  )
  let (rl2, _, _) = t2.rich_of("bbbb").unwrap()
  assert_eq(rl2.line_of[rl2.run_c0[1]], 0)
  assert_eq(t2.lines_of("bbbb"), ["bbbb", "你好"])
}

///|
test "a caret and a selection at a link's end take its trailing mark with the link" {
  let href = "https://example.com/docs"
  let t = rich_view(
    [@ui.span("bbbb", link=href), @ui.span("", drawing=Some(trailing_mark()), link=href), @ui.plain(" cc")],
    200.0,
  )
  let (rl, _, _) = t.rich_of("bbbb").unwrap()
  // the link 20, its mark 10: a caret at the link's end after the mark
  assert_eq(rl.caret(4).0, 30.0)
  // " cc" selected: from the mark's right edge on, the mark not in it
  assert_eq(rl.rects(4, 7), [(30.0, 0.0, 15.0, 14.0)])
  // the link selected: the mark in it
  assert_eq(rl.rects(0, 4), [(0.0, 0.0, 30.0, 14.0)])
  // at the paragraph's end too
  let t2 = rich_view([@ui.span("bbbb", link=href), @ui.span("", drawing=Some(trailing_mark()), link=href)], 200.0)
  let (rl2, _, _) = t2.rich_of("bbbb").unwrap()
  assert_eq(rl2.caret(4).0, 30.0)
}

///|
test "right to left words ending in a link with a trailing mark: laid out, the mark beside its link" {
  let href = "https://example.com/docs"
  for words in ["مرحبا ", "שלום "] {
    let t = rich_view(
      [@ui.plain(words), @ui.span("docs", link=href), @ui.span("", drawing=Some(trailing_mark()), link=href)],
      200.0,
    )
    let (rl, _, _) = t.rich_of("docs").unwrap()
    assert_true(rl.lv.length() > 0)
    let mark = rl.run_c0[2]
    // left to right "docs" in its right-to-left line: the mark right after its "s"
    assert_eq(rl.xs[mark], rl.xs[mark - 1] + rl.adv[mark - 1])
    // wrapped where the mark would start a line of its own: no line of only it, nothing out of bounds
    let t2 = rich_view(
      [@ui.plain(words), @ui.span("docs", link=href), @ui.span("", drawing=Some(trailing_mark()), link=href)],
      rl.xs[mark] - rl.xs[mark - 4] + 1.0,
    )
    let (rl2, _, _) = t2.rich_of("docs").unwrap()
    let mark2 = rl2.run_c0[2]
    assert_eq(rl2.line_of[mark2], rl2.line_of[mark2 - 1])
  }
}

///|
test "an RTL title inside a multi-run capsule keeps its padding on the visual outer edges" {
  let g : @ui.Ground = { height: 1.5, corner: 0.75, room: 1.0, after: 0.0 }
  let href = "https://app.example.com/o/w/s/c?service=j1"
  let t = rich_view(
    [
      @ui.plain("See "),
      @ui.span("", drawing=Some(trailing_mark()), link=href, bg=0x224488FFL, ground=Some(g)),
      @ui.span("שלום", link=href, bg=0x224488FFL, ground=Some(g)),
    ],
    200.0,
  )
  let (rl, _, _) = t.rich_of("See").unwrap()
  let c_start = rl.run_c0[1]
  let c_end = rl.run_c1[2]
  // Collect clusters in visual order by x
  let cs : Array[Int] = Array::makei(c_end - c_start, fn(i) { c_start + i })
  cs.sort_by(fn(a, b) { rl.xs[a].compare(rl.xs[b]) })
  let v_first = cs[0]
  let v_last = cs[cs.length() - 1]
  // Visual leftmost has room (10.0) before its glyph; interior clusters have no pill room; visual rightmost has room after.
  assert_eq(rl.pre[v_first], 10.0, msg="left outer padding")
  for i in 1..<cs.length() {
    let c = cs[i]
    assert_eq(rl.pre[c], 0.0, msg="no interior left padding at visual index \{i}")
  }
  // Visual gaps between adjacent glyphs inside the RTL title are all uniform (glyph width, no room inside).
  let mut min_w = 1.0e9
  let mut max_w = 0.0
  for i in 1..<(cs.length() - 1) {
    let w = rl.adv[cs[i]]
    if w < min_w { min_w = w }
    if w > max_w { max_w = w }
  }
  assert_true((max_w - min_w).abs() < 0.01, msg="interior glyph advances uniform: min=\{min_w} max=\{max_w}")
  assert_true(rl.adv[v_last] >= max_w + 9.5, msg="right outer padding on visual last cluster: \{rl.adv[v_last]} vs \{max_w}")
}

///|
test "bidi selection rects include trailing external arrow with the link and exclude it from following text" {
  let href = "https://example.com/docs"
  // "مرحبا " (0..6), "docs" (6..10), trailing mark (starts=10, lens=0), " cc" (10..13)
  let t = rich_view(
    [
      @ui.plain("مرحبا "),
      @ui.span("docs", link=href),
      @ui.span("", drawing=Some(trailing_mark()), link=href),
      @ui.plain(" cc"),
    ],
    200.0,
  )
  let (rl, _, _) = t.rich_of("docs").unwrap()
  assert_true(rl.lv.length() > 0)
  let mark = rl.run_c0[2]
  let docs_x0 = rl.xs[rl.run_c0[1]]
  let mark_x1 = rl.xs[mark] + rl.adv[mark]
  // Selecting "docs" [6, 10) covers both "docs" and its trailing mark.
  let docs_rects = rl.rects(6, 10)
  assert_eq(docs_rects.length(), 1)
  assert_eq(docs_rects[0].0, docs_x0)
  assert_eq(docs_rects[0].0 + docs_rects[0].2, mark_x1)
  // Selecting " cc" [10, 13) starts after the trailing mark and excludes it.
  let after_rects = rl.rects(10, 13)
  assert_eq(after_rects.length(), 1)
  assert_eq(after_rects[0].0, mark_x1)
  assert_eq(after_rects[0].2, 15.0)
  // Also verify with RTL text following the link ("مرحبا [docs](…) عالم").
  let t2 = rich_view(
    [
      @ui.plain("مرحبا "),
      @ui.span("docs", link=href),
      @ui.span("", drawing=Some(trailing_mark()), link=href),
      @ui.plain(" عالم"),
    ],
    200.0,
  )
  let (rl2, _, _) = t2.rich_of("docs").unwrap()
  let mark2 = rl2.run_c0[2]
  let docs2_rects = rl2.rects(6, 10)
  assert_eq(docs2_rects.length(), 1)
  assert_eq(docs2_rects[0].0 + docs2_rects[0].2, rl2.xs[mark2] + rl2.adv[mark2])
  let after2_rects = rl2.rects(10, 15)
  assert_eq(after2_rects.length(), 1)
  assert_true(after2_rects[0].0 + after2_rects[0].2 <= rl2.xs[rl2.run_c0[1]] + 0.01)
}

///|
test "RTL capsule leading globe stays non-trailing after bidi padding shift so caret and selection include it" {
  let g : @ui.Ground = { height: 1.5, corner: 0.75, room: 1.0, after: 0.0 }
  let href = "https://app.example.com/o/w/s/c?service=j1"
  // Full RTL paragraph: "مرحبا " (0..6) + [globe] (starts=6, lens=0) + "שלום" (6..10)
  let t = rich_view(
    [
      @ui.plain("مرحبا "),
      @ui.span("", drawing=Some(trailing_mark()), link=href, bg=0x224488FFL, ground=Some(g)),
      @ui.span("שלום", link=href, bg=0x224488FFL, ground=Some(g)),
    ],
    200.0,
  )
  let (rl, _, _) = t.rich_of("שלום").unwrap()
  let globe = rl.run_c0[1]
  // Confirm bidi padding shift actually moved left_room off the leading globe (zeroing pre[globe]).
  assert_eq(rl.pre[globe], 0.0)
  assert_true(rl.lv[globe] % 2 == 1)
  // Caret at offset 6 (capsule start) must sit BEFORE the leading globe (its RTL right edge), not skip past it.
  assert_eq(rl.caret(6).0, rl.xs[globe] + rl.adv[globe])
  // Selecting "مرحبا " [0, 6) excludes the leading globe; selecting "שלום" [6, 10) includes the whole capsule with globe.
  let before_rects = rl.rects(0, 6)
  assert_eq(before_rects.length(), 1)
  assert_true(before_rects[0].0 >= rl.xs[globe] + rl.adv[globe] - 0.01)
  let cap_rects = rl.rects(6, 10)
  assert_eq(cap_rects.length(), 1)
  assert_eq(cap_rects[0].0 + cap_rects[0].2, rl.xs[globe] + rl.adv[globe])
}

///|
test "cut_rich drops dangling zero-length drawings at the cut offset before ellipsis" {
  let g : @ui.Ground = { height: 1.5, corner: 0.75, room: 0.5, after: 0.0 }
  let href = "https://app.example.com/o/w/s/c?service=j1"
  let runs = [
    @ui.span("", drawing=Some(trailing_mark()), link=href, bg=0x224488FFL, ground=Some(g)),
    @ui.span("Panel", link=href, bg=0x224488FFL, ground=Some(g)),
    @ui.span("", drawing=Some(trailing_mark()), link=href, bg=0x224488FFL, ground=Some(g)),
    @ui.span("", drawing=Some(trailing_mark()), link=href, bg=0x224488FFL, ground=Some(g)),
    @ui.span(":8080", link=href, bg=0x224488FFL, ground=Some(g)),
  ]
  // Capsule width: 5 (left room) + 10 (globe) + 25 (Panel) + 10 (sep) + 10 (dot) + 25 (:8080) + 5 (right room) = 90.
  // At max_w = 70 (fits globe + Panel + sep + dot + "…", not ":8080"), truncation right after "Panel" must drop the
  // dangling divider and dot drawings so only the leading globe remains.
  let t = @ui.Tester::new(
    fn(c) {
      c.column(w=Px(70.0), fn() {
        c.rich(runs, size=10.0, max_lines=1) |> ignore
      })
      |> ignore
    },
    w=300.0,
    h=300.0,
  )
  let (rl, _, _) = t.rich_of("Panel").unwrap()
  // (wrapped: the capsule fits its line without its divider, dot and status (rich_pill_cut), its title whole; no
  // divider or dot left drawn before the end of it)
  let drawn_marks = Array::makei(rl.keys.length(), fn(c) { c }).filter(fn(c) { rl.keys[c] == -2 }).length()
  assert_eq(drawn_marks, 1, msg="only the leading globe drawing should remain, not dangling sep/dot")
  for c in rl.run_c0[1]..<rl.run_c1[1] {
    assert_true(rl.keys[c] >= 0, msg="its title whole")
  }
  // Also when truncating right before a capsule's leading globe: no dangling globe before "…".
  let runs2 = [
    @ui.plain("Hello "),
    @ui.span("", drawing=Some(trailing_mark()), link=href, bg=0x224488FFL, ground=Some(g)),
    @ui.span("Panel", link=href, bg=0x224488FFL, ground=Some(g)),
  ]
  let t2 = @ui.Tester::new(
    fn(c) {
      c.column(w=Px(55.0), fn() {
        c.rich(runs2, size=10.0, max_lines=1) |> ignore
      })
      |> ignore
    },
    w=300.0,
    h=300.0,
  )
  let (rl2, _, _) = t2.rich_of("Hello").unwrap()
  assert_eq(rl2.text, "Hello…")
  assert_eq(rl2.drawings.filter(fn(d) { d is Some(_) }).length(), 0)
}

///|
/// A capsule as a service link's: a mark, a title, a divider mark and a status, one ground.
fn capsule_runs(title : String, status : String) -> Array[@ui.Run] {
  let pill : @ui.Ground = { room: 0.5, height: 1.6, corner: 0.8, after: 0.0 }
  let href = "https://app.example.com/o/ws/st/c-1?service=job_1"
  [
    @ui.span("", drawing=Some(trailing_mark()), link=href, bg=0x224488FFL, ground=Some(pill)),
    @ui.span(title, link=href, bg=0x224488FFL, ground=Some(pill)),
    @ui.span("", drawing=Some(trailing_mark()), link=href, bg=0x224488FFL, ground=Some(pill)),
    @ui.span(status, scale=0.8, link=href, bg=0x224488FFL, ground=Some(pill)),
  ]
}

///|
test "a capsule wider than a whole line cuts its title with an ellipsis and keeps its marks and status, within the line" {
  // "see " 20, then the capsule: 5 of room, a mark 10, "Panelpanelpanel" 75, a mark 10, ":8080" 20 (at 0.8), 5 of
  // room = 125: wider than a line of 70
  let t = rich_view([@ui.plain("see ")] + capsule_runs("Panelpanelpanel", ":8080"), 70.0)
  let (rl, _, _) = t.rich_of("see").unwrap()
  let c0 = rl.run_c0[1]
  let c1 = rl.run_c1[4]
  // on a line of its own, whole: one ground, no wider than the line
  for c in c0..<c1 {
    assert_eq(rl.line_of[c], 1)
  }
  let grounds = t.drawn_rects().filter(fn(r) { r.4 == 0x224488FFL })
  assert_eq(grounds.length(), 1, msg="one ground, not torn across lines")
  assert_true(grounds[0].2 <= 70.0 + 0.01, msg="the capsule (\{grounds[0].2}) within the line's 70")
  assert_true(rl.line_w[1] <= 70.0 + 0.01)
  // its marks and its status kept whole and drawn
  assert_eq(rl.adv[rl.run_c0[1]], 15.0, msg="the leading mark and the capsule's room before it")
  assert_eq(rl.adv[rl.run_c0[3]], 10.0, msg="the divider")
  for c in rl.run_c0[4]..<rl.run_c1[4] {
    assert_true(rl.keys[c] >= 0 && rl.adv[c] > 0.0, msg="status cluster \{c} drawn")
  }
  // its title cut: a head kept, an ellipsis after it, the rest as wide as nothing and not drawn
  let ell = {
    let e = rich_view([@ui.plain("…")], 100.0)
    let (el, _, _) = e.rich_of("…").unwrap()
    el.keys[0]
  }
  let tc0 = rl.run_c0[2]
  let tc1 = rl.run_c1[2]
  let mut ells = 0
  let mut hidden = 0
  let mut head = 0
  for c in tc0..<tc1 {
    if rl.keys[c] == ell {
      ells += 1
      assert_eq(hidden, 0, msg="the ellipsis before the cut clusters")
    } else if rl.keys[c] < 0 {
      assert_eq(rl.adv[c], 0.0)
      hidden += 1
    } else {
      assert_eq(ells, 0, msg="the kept head before the ellipsis")
      head += 1
    }
  }
  assert_eq(ells, 1)
  assert_true(head >= 1 && hidden >= 1, msg="head \{head}, cut \{hidden}")
  // every offset of its words where it was: copied and selected as written
  assert_eq(rl.len, "see Panelpanelpanel:8080".length())
  assert_eq(rl.starts[tc1 - 1], "see Panelpanel".length() + "pane".length())
}

///|
test "a right to left title cut in a capsule wider than a whole line: laid out, within the line" {
  let t = rich_view([@ui.plain("see ")] + capsule_runs("שלוםשלוםשלוםשלום", ":80"), 70.0)
  let (rl, _, _) = t.rich_of("see").unwrap()
  let grounds = t.drawn_rects().filter(fn(r) { r.4 == 0x224488FFL })
  assert_eq(grounds.length(), 1)
  assert_true(grounds[0].2 <= 70.0 + 0.01, msg="the capsule (\{grounds[0].2}) within the line's 70")
  let mut hidden = 0
  for c in rl.run_c0[2]..<rl.run_c1[2] {
    if rl.keys[c] < 0 {
      hidden += 1
    }
  }
  assert_true(hidden >= 1)
  for c in rl.run_c0[4]..<rl.run_c1[4] {
    assert_true(rl.keys[c] >= 0 && rl.adv[c] > 0.0, msg="status cluster \{c} drawn")
  }
}

///|
test "a capsule that fits keeps its title whole" {
  let t = rich_view([@ui.plain("see ")] + capsule_runs("Panel", ":80"), 200.0)
  let (rl, _, _) = t.rich_of("see").unwrap()
  for c in rl.run_c0[2]..<rl.run_c1[2] {
    assert_true(rl.keys[c] >= 0 && rl.adv[c] == 5.0)
  }
}

///|
test "a capsule's ground is centred on its words' ink middle and drawn within its line" {
  let t = rich_view([@ui.plain("see ")] + capsule_runs("Panel", ":80"), 200.0)
  let (rl, _, _) = t.rich_of("see").unwrap()
  let grounds = t.drawn_rects().filter(fn(r) { r.4 == 0x224488FFL })
  assert_eq(grounds.length(), 1)
  let (_, gy, _, gh, _) = grounds[0]
  let l = rl.line_of[rl.run_c0[2]]
  let base = rl.line_y[l] + rl.line_base[l]
  assert_true(((gy + gh / 2.0) - (base - @ui.ink_middle("Panel", 10.0))).abs() < 0.01, msg="centre \{gy + gh / 2.0}, base \{base}")
  assert_true(gh > 0.0 && gh <= 16.0, msg="no taller than its ground's 1.6 em: \{gh}")
  assert_true(gy >= rl.line_y[l] - 0.01 && gy + gh <= rl.line_y[l] + rl.line_h[l] + 0.01, msg="ground \{gy}+\{gh} in line \{rl.line_y[l]}+\{rl.line_h[l]}")
}

///|
test "ink_middle: CJK words by the em box's centre, others by half a cap height, as optical_shift_y centres them" {
  assert_true((@ui.ink_middle("集群监控", 10.0) - 3.8).abs() < 1.0e-9)
  assert_true((@ui.ink_middle(":5173", 10.0) - 3.575).abs() < 1.0e-9)
  assert_true((@ui.ink_middle("", 20.0) - 7.15).abs() < 1.0e-9)
}

///|
test "a right to left capsule with no status cut to its line: no cluster narrower than nothing, none drawn over another" {
  let pill : @ui.Ground = { room: 0.5, height: 1.6, corner: 0.8, after: 0.0 }
  let href = "https://app.example.com/o/ws/st/c-1?service=job_1"
  let t = rich_view(
    [
      @ui.plain("see "),
      @ui.span("", drawing=Some(trailing_mark()), link=href, bg=0x224488FFL, ground=Some(pill)),
      @ui.span("שלוםשלוםשלוםשלום", link=href, bg=0x224488FFL, ground=Some(pill)),
    ],
    50.0,
  )
  let (rl, _, _) = t.rich_of("see").unwrap()
  let c0 = rl.run_c0[1]
  let c1 = rl.run_c1[2]
  let mut hidden = 0
  for c in c0..<c1 {
    assert_true(rl.adv[c] >= 0.0, msg="cluster \{c}'s advance \{rl.adv[c]}")
    if rl.keys[c] < 0 {
      hidden += 1
    }
  }
  assert_true(hidden >= 1, msg="its title cut")
  // (the clusters drawn, in their visual order: each where the one before it ends, or after)
  let shown : Array[Int] = []
  for c in c0..<c1 {
    if rl.adv[c] > 0.0 {
      shown.push(c)
    }
  }
  shown.sort_by(fn(a, b) { rl.xs[a].compare(rl.xs[b]) })
  for i in 1..<shown.length() {
    let (p, c) = (shown[i - 1], shown[i])
    assert_true(rl.xs[p] + rl.adv[p] <= rl.xs[c] + 0.01, msg="\{p} over \{c}")
  }
  let grounds = t.drawn_rects().filter(fn(r) { r.4 == 0x224488FFL })
  assert_eq(grounds.length(), 1)
  assert_true(grounds[0].2 <= 50.0 + 0.01, msg="the capsule (\{grounds[0].2}) within the line's 50")
}

///|
test "max_lines over a capsule rich_lines cut: the capsule kept as it was cut, one ellipsis, its status kept" {
  let ell = {
    let e = rich_view([@ui.plain("…")], 100.0)
    let (el, _, _) = e.rich_of("…").unwrap()
    el.keys[0]
  }
  let drawn = fn(t : @ui.Tester, s : String) -> (Int, Int, Int) {
    let (rl, _, _) = t.rich_of(s).unwrap()
    let mut dots = 0
    let mut letters = 0
    let mut digits = 0
    for c in 0..<rl.keys.length() {
      if rl.keys[c] == ell {
        dots += 1
      } else if rl.keys[c] >= 0 && rl.cu[c] >= 97 && rl.cu[c] <= 122 {
        letters += 1
      } else if rl.keys[c] >= 0 && rl.cu[c] >= 48 && rl.cu[c] <= 57 {
        digits += 1
      }
    }
    (dots, letters, digits)
  }
  let para = fn(runs : Array[@ui.Run]) {
    @ui.Tester::new(
      fn(c) {
        c.column(w=Px(70.0), fn() { c.rich(runs, size=10.0, max_lines=1) |> ignore }) |> ignore
      },
      w=300.0,
      h=300.0,
    )
  }
  // (the cut capsule starts its line, words after it: kept as rich_lines cut it, its status with it, no second
  // ellipsis after it)
  let t = para(capsule_runs("Panelpanelpanel", ":8080") + [@ui.plain(" and more words after it")])
  let (dots, letters, digits) = drawn(t, "Panel")
  assert_eq(dots, 1, msg="one ellipsis drawn, the capsule's own")
  assert_true(letters < "anelpanelpanel".length(), msg="the title not drawn whole: \{letters} letters")
  assert_eq(digits, 4, msg="its status kept")
  // (words before it on the line: cut before it, one ellipsis)
  let t2 = para([@ui.plain("see ")] + capsule_runs("Panelpanelpanel", ":8080") + [@ui.plain(" and more")])
  let (dots2, letters2, _) = drawn(t2, "see")
  assert_eq(dots2, 1, msg="one ellipsis drawn")
  assert_true(letters2 < 3 + "anelpanelpanel".length(), msg="the title not drawn whole: \{letters2} letters")
}

///|
test "a line with a capsule is as high as one of words alone: the capsule fits in it, never grows it" {
  let plain = rich_view([@ui.plain("see Panel")], 200.0)
  let (pl, _, _) = plain.rich_of("see").unwrap()
  let t = rich_view([@ui.plain("see ")] + capsule_runs("Panel", ":80"), 200.0)
  let (rl, _, _) = t.rich_of("see").unwrap()
  assert_eq(rl.line_h.length(), 1)
  assert_eq(rl.line_h[0], pl.line_h[0])
  assert_eq(rl.line_base[0], pl.line_base[0])
  let grounds = t.drawn_rects().filter(fn(r) { r.4 == 0x224488FFL })
  assert_eq(grounds.length(), 1)
  let (_, gy, _, gh, _) = grounds[0]
  assert_true(gy >= rl.line_y[0] - 0.01 && gy + gh <= rl.line_y[0] + rl.line_h[0] + 0.01, msg="ground \{gy}+\{gh}")
}

///|
test "a capsule too narrow for its title's first cluster and an ellipsis with its status: the status goes, not torn" {
  // the capsule: 5 of room, a mark 10, "Panelpanel" 50, a mark 10, ":8080" 20, 5 of room = 100; in 40 not even
  // room, mark, "P", "…" and the rest (65) fit: without its divider and status, room, mark, "P…" and room (30) do
  let t = rich_view(capsule_runs("Panelpanel", ":8080"), 40.0)
  let (rl, _, _) = t.rich_of("Panelpanel").unwrap()
  let grounds = t.drawn_rects().filter(fn(r) { r.4 == 0x224488FFL })
  assert_eq(grounds.length(), 1, msg="one ground, not torn")
  assert_true(grounds[0].2 <= 40.0 + 0.01, msg="within the line's 40: \{grounds[0].2}")
  for c in rl.run_c0[2]..<rl.run_c1[3] {
    assert_true(rl.keys[c] < 0 && rl.adv[c] == 0.0, msg="divider and status cluster \{c} gone")
  }
  assert_true(rl.keys[rl.run_c0[1]] >= 0 && rl.adv[rl.run_c0[1]] > 0.0, msg="the title's first cluster kept")
  for c in rl.run_c0[0]..<rl.run_c1[3] {
    assert_eq(rl.line_of[c], 0)
  }
}

///|
test "a struck status raised in its capsule: its line struck through where its glyphs are, raised with them" {
  let pill : @ui.Ground = { room: 0.5, height: 1.6, corner: 0.8, after: 0.0 }
  let href = "https://app.example.com/o/ws/st/c-1?service=job_1"
  let t = rich_view(
    [
      @ui.span("", drawing=Some(trailing_mark()), link=href, bg=0x224488FFL, ground=Some(pill)),
      @ui.span("Panel", link=href, bg=0x224488FFL, ground=Some(pill)),
      @ui.span(":80", scale=0.8, strike=true, color=0x0A0B0CFFL, link=href, bg=0x224488FFL, ground=Some(pill)),
      @ui.plain(" "),
      @ui.span(":80", scale=0.8, strike=true, color=0x0D0E0FFFL),
    ],
    300.0,
  )
  let raised = t.drawn_rects().filter(fn(r) { r.4 == 0x0A0B0CFFL })
  let flat = t.drawn_rects().filter(fn(r) { r.4 == 0x0D0E0FFFL })
  assert_eq(raised.length(), 1)
  assert_eq(flat.length(), 1)
  let rise = @ui.ink_middle("Panel", 10.0) - @ui.ink_middle(":80", 8.0)
  assert_true(((flat[0].1 - raised[0].1) - rise).abs() < 0.51, msg="raised by \{flat[0].1 - raised[0].1}, its glyphs by \{rise}")
}
