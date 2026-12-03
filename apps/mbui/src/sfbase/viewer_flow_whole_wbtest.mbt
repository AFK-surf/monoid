///|
/// Flow `f` given `parts` as Viewer::read_on gives them: the whole size known, each part's bytes counted, then taken.
fn flow_read(f : Flow, parts : Array[String]) -> Unit {
  let all = parts.map(fn(p) { @utf8.encode(p) })
  f.total = all.fold(init=0, fn(n, b) { n + b.length() }).to_double()
  for b in all {
    f.got += b.length().to_double()
    f.take(b)
  }
}

///|
test "a text read in parts copied whole as it was read: its line ends as the file has them, the last ended or not" {
  let f = Flow::new()
  flow_read(f, ["a\nb", "\nc"])
  assert_true(f.whole() && f.whole_pickable())
  assert_eq(f.whole_text(), "a\nb\nc", msg="the last line not ended")
  let g = Flow::new()
  flow_read(g, ["a\n", "b\n"])
  assert_eq(g.whole_text(), "a\nb\n", msg="the last line ended")
  let h = Flow::new()
  flow_read(h, ["a\r\n", "b\r\n"])
  assert_eq(h.whole_text(), "a\r\nb\r\n", msg="CRLF as it came")
  assert_eq(h.lines, ["a", "b"], msg="shown without its CR, as before")
}

///|
test "a text read in parts bigger than show_limit is never picked whole, and keeps none of its words twice" {
  let f = Flow::new()
  f.total = (show_limit + 1).to_double()
  f.got = 4.0
  f.take(@utf8.encode("a\nb\n"))
  assert_false(f.whole_pickable())
  assert_eq(f.whole_text(), "")
}

///|
test "a text read in parts whose size was said bigger than show_limit at first is never picked whole, though said smaller later" {
  let f = Flow::new()
  f.total = (show_limit + 1).to_double()
  f.got = 6.0
  f.take(@utf8.encode("first\n"))
  f.total = 11.0
  f.got = 11.0
  f.take(@utf8.encode("last\n"))
  assert_true(f.whole())
  assert_false(f.whole_pickable(), msg="its first part not kept: never all of it")
}
