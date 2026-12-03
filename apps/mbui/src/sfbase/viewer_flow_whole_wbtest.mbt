///|
test "a text read in parts copied whole as the file has it: each line ended, the last one ended or not" {
  let f = Flow::new()
  f.take(@utf8.encode("a\n"))
  f.take(@utf8.encode("b\n"))
  assert_eq(flow_whole_text(f), "a\nb\n")
  let g = Flow::new()
  g.take(@utf8.encode("a\nb"))
  assert_eq(flow_whole_text(g), "a\nb")
}
