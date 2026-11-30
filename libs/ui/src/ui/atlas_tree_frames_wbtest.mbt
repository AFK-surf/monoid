// A window's tree drawn frame after frame (painted alone, its old view not built again): each frame is a frame of the
// atlas's (text_frame), so what an earlier frame drew can be let go of for what comes, and a glyph that found no room
// is drawn once the atlas starts over (none_short), not left out of a still screen. What is drawn again from what was
// kept (an old view hosted in the tree, not built again) keeps its glyphs where they are while the atlas frames go on.

///|
/// Long enough for the frame a glyph short of room asks for (glyphs_short_owed) at any rate a test runs at: 7 a
/// second's 143 ms.
let atlas_owed_ms : Double = 200.0

///|
fn atlas_frames_chars(from : Int, n : Int) -> String {
  let sb = StringBuilder()
  for i in 0..<n {
    sb.write_char(Int::unsafe_to_char(0x4E00 + from + i))
  }
  sb.to_string()
}

///|
fn atlas_frames_tester(words : @signals.Signal[String]) -> Tester {
  let t = Tester::new(fn(_c) {  }, w=400.0, h=850.0, scale=3.0)
  t.check_looks(false)
  let look : @view.WordsLook = {
    size: 16.0,
    weight: 400,
    line: 22.0,
    wrap: true,
    tracking: @view.letters_own,
    balance: false,
    max_lines: 0,
  }
  set_view_app(fn(root) {
    root.box(fn(n) {
      n.width(Is(Some(380.0))).words(By(fn() { words.get() }), ink=0x222222FFL, look~) |> ignore
    })
    |> ignore
  })
  t.draw()
  t
}

///|
test "a window's tree drawn again is a frame of the atlas's, each time" {
  let words = @signals.signal("一二三")
  let t = atlas_frames_tester(words)
  let before = text_cache.frame
  let frames = t.frames
  let alone = paints_alone.val
  for i in 0..<5 {
    words.set(atlas_frames_chars(i * 3, 3))
    t.run_for(atlas_owed_ms)
  }
  // (each of them the tree's alone, its old view not built again: each a frame of the atlas's)
  assert_true(t.frames - frames >= 5, msg="frames drawn \{t.frames - frames}")
  assert_true(paints_alone.val - alone >= 5, msg="painted alone \{paints_alone.val - alone}")
  assert_eq(text_cache.frame - before, t.frames - frames)
}

///|
test "a glyph with no room in an atlas whose shelves are spread over the screen is drawn once it starts over" {
  let words = @signals.signal("")
  let t = atlas_frames_tester(words)
  // (the fake host's atlas, 2048 a side, filled frame after frame: glyphs 18 × 30 pixels, some 6,600 of them)
  for b in 0..<26 {
    words.set(atlas_frames_chars(b * 300, 300))
    t.run_for(atlas_owed_ms)
  }
  // one glyph of every 20 of them on the screen: on every plot, each drawn
  let sb = StringBuilder()
  for i in 0..<390 {
    sb.write_char(Int::unsafe_to_char(0x4E00 + i * 20))
  }
  let spread = sb.to_string()
  words.set(spread)
  t.run_for(atlas_owed_ms)
  assert_eq(t.drawn_glyphs().length(), spread.length())
  // a glyph taller than any shelf comes, every plot drawn from: no room in this frame; drawn once the atlas starts over
  t.glyph_box(6.0, 40.0)
  words.set(spread + "$")
  t.run_for(atlas_owed_ms)
  assert_eq(t.drawn_glyphs().length(), spread.length() + 1)
  assert_true(!glyphs_short_owed(), msg="no frame left owed for a glyph short")
}

///|
test "an old view hosted in the tree, not built again while the tree draws more glyphs than the atlas holds: drawn from where the atlas has its glyphs" {
  let t = Tester::new(fn(_c) {  }, w=400.0, h=300.0)
  t.check_looks(false)
  // (each glyph 500 pixels a side at 2 a point: one to a plot, sixteen plots hold 16)
  t.glyph_box(250.0, 250.0)
  let round = @signals.signal(0, same=fn(a, b) { a == b })
  set_view_app(fn(root) {
    root.lines_up(Is(Some(Start))) |> ignore
    root.box(fn(h) {
      h.width(Is(Some(400.0))).height(Is(Some(100.0))) |> ignore
      old(h, fn(c) { c.text("AB", size=15.0, wrap=false) |> ignore }).grow(Is(1.0)) |> ignore
    })
    |> ignore
    root.box(fn(n) {
      n.words(
        By(fn() { atlas_frames_chars(round.get() * 6, 6) }),
        ink=0x333333FFL,
        look={ size: 15.0, weight: 400, line: 22.0, wrap: false, tracking: @view.letters_own, balance: false, max_lines: 0 },
      )
      |> ignore
    })
    |> ignore
  })
  t.draw()
  for r in 1..=12 {
    round.set(r)
    t.run_for(atlas_owed_ms)
    let c = g()
    let drawn = []
    for k in 0..<c.ninst {
      let b = k * inst_size
      if c.inst[b + 5] == 1.0 && c.inst[b + 1] < 100.0 {
        drawn.push((c.inst[b + 12], c.inst[b + 13]))
      }
    }
    let want = ['A', 'B'].map(fn(ch) {
      match text_cache.glyphs.get(ch.to_int()) {
        Some(gl) => (gl.u, gl.v)
        None => (-1.0, -1.0)
      }
    })
    assert_eq(drawn, want, msg="after \{r * 6} more glyphs")
  }
}
