// Who spaces Chinese and Japanese words, kept on a run's ENV line ("spaced", envrec.mbt) and set again before a
// Tester made with the run draws its first frame: where a line may end on a mark's empty half (text.mbt's trail)
// depends on it, so a run's words wrap again where they wrapped. Over the fake host: CJK and full-width marks a
// whole em.

///|
fn spaced_env_lines(tape : String) -> Array[String] {
  tape.split("\n").map(l => l.to_owned()).filter(l => l.has_prefix("ENV ")).to_array()
}

///|
test "a tape says who spaces words where someone does, and nothing where nobody does" {
  let t = Tester::new(fn(_) {  }, w=100.0, h=100.0)
  t.words_spaced_here(by_host=true)
  t.start_tape()
  t.draw()
  let by_host = spaced_env_lines(t.tape())
  assert_true(by_host.length() > 0)
  assert_true(by_host[0].contains("\"spaced\":1"))
  t.assert_idle()
  let bare = Tester::new(fn(_) {  }, w=100.0, h=100.0)
  bare.start_tape()
  bare.draw()
  let none = spaced_env_lines(bare.tape())
  assert_true(none.length() > 0)
  assert_false(none[0].contains("\"spaced\""))
  bare.assert_idle()
}

///|
test "a run's spacing is the Tester's before its first frame: a closing mark ends the first line it is laid out in" {
  let first : Array[Array[String]] = []
  let lines_of = fn() {
    let tl = layout_text("一二三。四五", 16.0, 400, 56.0, true)
    let out = []
    for l in 0..<tl.line_start.length() {
      let (a, b) = tl.line_range(l)
      out.push(tl.text.unsafe_substring(start=a, end=b))
    }
    out
  }
  let view = fn(_c : Ctx) {
    if first.is_empty() {
      first.push(lines_of())
    }
  }
  // the host's shaper spaced the words (Core Text's): 。's empty half left out at the line's end, 一二三。 in 56
  let run = "ENV {\"motion\":0,\"glass\":0,\"dark\":0,\"inset\":0,\"spaced\":1}\nDRAWHASH 1 1016 390 844 2 0 0\n"
  let t = Tester::new(view, w=300.0, h=300.0, run~)
  assert_eq(first, [["一二三。", "四五"]])
  t.assert_idle()
  // a run kept before it was said: nobody's, as before (。 never starts a line, so 三 goes with it)
  first.clear()
  let old = "ENV {\"motion\":0,\"glass\":0,\"dark\":0,\"inset\":0}\nDRAWHASH 1 1016 390 844 2 0 0\n"
  let t2 = Tester::new(view, w=300.0, h=300.0, run=old)
  assert_eq(first, [["一二", "三。四", "五"]])
  t2.assert_idle()
}
