///|
test "a long native stack leaves the halt's words and source in the failure summary" {
  let reason = "the selected tab should be visible"
  let source = "  at tabs_test.mbt:4:3-4:22@example"
  let stack = Array::makei(15, fn(i) { "    at frame\{i} (???:0)" })
  let noise = Array::makei(20, fn(i) { "step \{i}" })
  let halt = [reason, source, reason, "PanicError"]
  let end = ["    ...", "Aborted (core dumped)"]
  let detail = ended_words(noise + halt + stack + end)
  assert_eq(detail.length(), 12)
  assert_eq(detail[2:].to_owned(), halt + stack[:4].to_owned() + end)
}

///|
test "a short stack stays whole and ordinary long output keeps its final lines" {
  let stack = Array::makei(6, fn(i) { "    at frame\{i}" })
  let short = ["the tab is missing", "PanicError"] + stack
  assert_eq(ended_words(short), short)
  let ordinary = Array::makei(20, fn(i) { "    at step \{i}" })
  assert_eq(ended_words(ordinary), ordinary[8:].to_owned())
}

///|
test "plan_parts splits oversized files into balanced chunks and launches largest files first" {
  let tests : Map[String, Array[String]] = Map([
    ("small_wbtest.mbt", Array::makei(4, fn(i) { "s\{i}" })),
    ("exact_wbtest.mbt", Array::makei(12, fn(i) { "e\{i}" })),
    ("usage_wbtest.mbt", Array::makei(17, fn(i) { "u\{i}" })),
    ("accounts_wbtest.mbt", Array::makei(72, fn(i) { "a\{i}" })),
  ])
  let rest = [
    "src/sfpages/small_wbtest.mbt",
    "src/sfpages/exact_wbtest.mbt",
    "src/sfpages/usage_wbtest.mbt",
    "src/sfpages/accounts_wbtest.mbt",
    "src/sfpages/no_tests.mbt",
  ]
  let lines = plan_parts(tests, 4, 12, rest)
  assert_eq(lines, [
    "0 accounts_wbtest.mbt:0-12",
    "1 accounts_wbtest.mbt:12-24",
    "2 accounts_wbtest.mbt:24-36",
    "3 accounts_wbtest.mbt:36-48",
    "4 accounts_wbtest.mbt:48-60",
    "5 accounts_wbtest.mbt:60-72",
    "6 usage_wbtest.mbt:0-8",
    "7 usage_wbtest.mbt:8-17",
    "8 exact_wbtest.mbt:0-12",
    "9 small_wbtest.mbt:0-4",
  ])
  // Unchunked (chunk = 0) preserves input order; jobs = 1 merges everything into one driver argument.
  assert_eq(plan_parts(tests, 4, 0, rest), [
    "0 small_wbtest.mbt:0-4",
    "1 exact_wbtest.mbt:0-12",
    "2 usage_wbtest.mbt:0-17",
    "3 accounts_wbtest.mbt:0-72",
  ])
  assert_eq(plan_parts(tests, 1, 12, rest), [
    "0 small_wbtest.mbt:0-4/exact_wbtest.mbt:0-12/usage_wbtest.mbt:0-17/accounts_wbtest.mbt:0-72",
  ])
}

///|
test "aggregate_times sums split file chunks and sorts descending with deterministic tie-breaking" {
  let summed = aggregate_times([
    ("accounts_wbtest.mbt", 28),
    ("usage_wbtest.mbt", 18),
    ("accounts_wbtest.mbt", 31),
    ("small_wbtest.mbt", 0),
    ("alpha_wbtest.mbt", 0),
    ("usage_wbtest.mbt", 17),
  ])
  assert_eq(summed, [
    ("accounts_wbtest.mbt", 59),
    ("usage_wbtest.mbt", 35),
    ("alpha_wbtest.mbt", 0),
    ("small_wbtest.mbt", 0),
  ])
}
