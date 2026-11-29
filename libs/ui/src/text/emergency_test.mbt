///|
/// Each code unit of `s` a cluster.
fn unit_starts(s : String) -> Array[Int] {
  Array::makei(s.length(), fn(i) { i })
}

///|
test "emergency_break_at: after the rightmost delimiter before where the line overflows" {
  let s = "very_long_snake_case_name"
  // very_long_snake_ | case_name
  assert_eq(@text.emergency_break_at(s, unit_starts(s), 0, 18), 16)
  assert_eq(@text.emergency_break_at(s, unit_starts(s), 0, 12), 10)
  // a line that starts after the last delimiter before its end: where it overflows
  assert_eq(@text.emergency_break_at(s, unit_starts(s), 16, 19), 19)
}

///|
test "emergency_break_at: two of the same delimiter kept whole, the line cut after them" {
  let s = "https://host/path::method"
  // https://host/path:: | method
  assert_eq(@text.emergency_break_at(s, unit_starts(s), 0, 24), 19)
  // :: kept whole: https://host/ | path::
  assert_eq(@text.emergency_break_at(s, unit_starts(s), 0, 18), 13)
  // // kept whole: https: | //
  assert_eq(@text.emergency_break_at(s, unit_starts(s), 0, 7), 6)
  let t = "x==y&&z"
  assert_eq(@text.emergency_break_at(t, unit_starts(t), 0, 6), 6)
  assert_eq(@text.emergency_break_at(t, unit_starts(t), 0, 5), 3)
}

///|
test "emergency_break_at: a delimiter first, then a word's parts, then letters and digits" {
  let s = "com.example.HTTPServerConfig"
  // com.example. | HTTPServerConfig
  assert_eq(@text.emergency_break_at(s, unit_starts(s), 0, 27), 12)
  // no delimiter after the line's start: HTTPServer | Config, HTTP | Server
  assert_eq(@text.emergency_break_at(s, unit_starts(s), 12, 27), 22)
  assert_eq(@text.emergency_break_at(s, unit_starts(s), 12, 20), 16)
  // within an acronym: nowhere but where it overflows
  assert_eq(@text.emergency_break_at(s, unit_starts(s), 12, 15), 15)
  let t = "fooBar_baz"
  assert_eq(@text.emergency_break_at(t, unit_starts(t), 0, 9), 7)
  assert_eq(@text.emergency_break_at(t, unit_starts(t), 0, 5), 3)
}

///|
test "emergency_break_at: between letters and digits" {
  let s = "sha256sum99"
  // sha256sum | 99, sha256 | sum, sha | 256
  assert_eq(@text.emergency_break_at(s, unit_starts(s), 0, 10), 9)
  assert_eq(@text.emergency_break_at(s, unit_starts(s), 0, 8), 6)
  assert_eq(@text.emergency_break_at(s, unit_starts(s), 0, 5), 3)
  let t = "v2beta"
  assert_eq(@text.emergency_break_at(t, unit_starts(t), 0, 4), 2)
}

///|
test "emergency_break_at: nowhere to cut but where it overflows" {
  let s = "这是一个很长的中文句子"
  assert_eq(@text.emergency_break_at(s, unit_starts(s), 0, 6), 6)
  let t = "aaaaaaaaaa"
  assert_eq(@text.emergency_break_at(t, unit_starts(t), 2, 8), 8)
  // clusters of more than one code unit: 𠀀 (two each)
  let u = "\u{20000}\u{20000}\u{20000}"
  assert_eq(@text.emergency_break_at(u, [0, 2, 4], 0, 2), 2)
  // a delimiter before a cluster of two: cut after it
  let v = "ab/\u{1F600}\u{1F600}"
  assert_eq(@text.emergency_break_at(v, [0, 1, 2, 3, 5], 0, 4), 3)
}
