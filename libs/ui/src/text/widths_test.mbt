///|
test "width_runs: marks among Latin letters narrow, beside CJK full width" {
  // ASCII alone: as it is
  assert_eq(@text.width_runs("it's really you"), [(0, 15, false)])
  // no CJK: the whole line narrow
  assert_eq(@text.width_runs("confirm it\u{2019}s really you"), [(0, 23, true)])
  assert_eq(@text.width_runs("Loading\u{2026}"), [(0, 8, true)])
  // CJK only, its marks beside it: as it is
  assert_eq(@text.width_runs("他说\u{201C}你好\u{201D}"), [(0, 6, false)])
  // quotes round Latin words inside Chinese: full width, as Chinese sets them
  assert_eq(@text.width_runs("我喜欢\u{201C}Hello\u{201D}这个词"), [(0, 13, false)])
  assert_eq(@text.width_runs("加载中\u{2026}"), [(0, 4, false)])
  // a closing quote as its opening one, an apostrophe as its neighbours
  assert_eq(@text.width_runs("你\u{201C}A\u{201D} ok"), [(0, 7, false)])
  assert_eq(@text.width_runs("\u{2018}好\u{2019} it\u{2019}s"), [(0, 4, false), (4, 8, true)])
  // both in one line: cut where it changes
  assert_eq(@text.width_runs("通行密钥 it\u{2019}s ok"), [(0, 5, false), (5, 12, true)])
  assert_eq(@text.width_runs("it\u{2019}s 好"), [(0, 4, true), (4, 6, false)])
}

///|
test "width_runs: Han beyond the first plane is CJK, emoji neutral" {
  // 𠀀 (U+20000) after a quote: the quote full width
  assert_eq(@text.width_runs("\u{2019}\u{20000}"), [(0, 3, false)])
  // an emoji is neither: the quote among Latin letters narrow
  assert_eq(@text.width_runs("a\u{2019}\u{1F600}b"), [(0, 5, true)])
}

///|
test "width_runs: an apostrophe within a word closes no quote" {
  // 他说‘I don’t know’。: the quotes full width beside 说 and 。, the apostrophe in don’t narrow
  assert_eq(@text.width_runs("他说\u{2018}I don\u{2019}t know\u{2019}\u{3002}"), [
    (0, 3, false),
    (3, 15, true),
    (15, 17, false),
  ])
  assert_eq(@text.width_runs("I\u{2019}m O\u{2019}Brien"), [(0, 11, true)])
}

///|
test "width_runs: a prime after a digit where no quote is open is narrow, a quote closed after one as its opening" {
  // 身高5’10”左右: both primes narrow, though 左 is beside the double one
  assert_eq(@text.width_runs("身高5\u{2019}10\u{201D}左右"), [(0, 2, false), (2, 7, true), (7, 9, false)])
  // 他说“答案是5”, 他说‘身高5’: the closing quotes close the open ones, full width as they are
  assert_eq(@text.width_runs("他说\u{201C}答案是5\u{201D}"), [(0, 8, false)])
  assert_eq(@text.width_runs("他说\u{2018}身高5\u{2019}"), [(0, 7, false)])
}

///|
test "width_runs: a hard line break bounds what a mark takes its width from" {
  // the ellipsis ends its line among Latin letters: narrow, whatever the next line starts with
  assert_eq(@text.width_runs("Python\u{2026}\n很好"), [(0, 8, true), (8, 10, false)])
  assert_eq(@text.width_runs("中文\n\u{2026}ok"), [(0, 3, false), (3, 6, true)])
  assert_eq(@text.width_runs("好\u{2028}\u{2026}"), [(0, 2, false), (2, 3, true)])
  assert_eq(@text.width_runs("ok\u{2026}\r\n好"), [(0, 5, true), (5, 6, false)])
  // a quote open where a line ends closes none on the next
  assert_eq(@text.width_runs("你\u{201C}A\n\u{201D}ok"), [(0, 2, false), (2, 7, true)])
}
