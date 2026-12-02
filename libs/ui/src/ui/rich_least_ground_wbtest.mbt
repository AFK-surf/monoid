// How narrow words in pieces may wrap (rich.mbt rich_least_w) as their lines break (rich_lines): a run on a ground of
// its own (a file's chip) is kept whole on a line, so it is one piece however many places its words could break at.
// Over the fake host.

///|
test "a chip on a ground of its own is as narrow as its whole line, its words broken nowhere within it" {
  let _ = Tester::new(fn(_) {  }, w=300.0, h=300.0)
  let ground : @text.Ground? = Some({ room: 0.4, height: 1.4, corner: 0.3, after: 0.2 })
  let path = "libs/ui/src/controls/table_node.mbt:152"
  let chip = [@text.span(path, mono=true, scale=0.88, bg=0x0000000FL, ground~)]
  let least = view_runs_least(chip, @view.words_plain, @view.runs_plain, 1.0)
  let line = view_runs_measure(chip, @view.words_plain, @view.runs_plain, -1.0, 1.0).0
  assert_true((least - line).abs() < 0.01)
  // the same words on no ground break at their slashes
  let bare = [@text.span(path, mono=true, scale=0.88)]
  assert_true(view_runs_least(bare, @view.words_plain, @view.runs_plain, 1.0) < least * 0.6)
  // and what is beside the chip still breaks before it and after it
  let beside = [@text.plain("见 "), chip[0], @text.plain(" 第一个分句很长很长")]
  assert_true((view_runs_least(beside, @view.words_plain, @view.runs_plain, 1.0) - least).abs() < 0.01)
}

///|
/// A service capsule as rich text runs: a mark, a title, and (where `status` is not empty) a divider mark and a status,
/// one ground and link.
fn least_capsule(title : String, status : String) -> Array[@text.Run] {
  let ground : @text.Ground? = Some({ room: 0.5, height: 1.6, corner: 0.8, after: 0.0 })
  let mark : @text.InlineDrawing = { width: 1.0, height: 0.9, baseline: 0.75, paths: [], words: [] }
  let link = "https://app.example.com/o/ws/st/c-1?service=job_1"
  let runs = [
    @text.span("", drawing=Some(mark), link~, bg=0x224488FFL, ground~),
    @text.span(title, link~, bg=0x224488FFL, ground~),
  ]
  if status != "" {
    runs.push(@text.span("", drawing=Some(mark), link~, bg=0x224488FFL, ground~))
    runs.push(@text.span(status, scale=0.8, link~, bg=0x224488FFL, ground~))
  }
  runs
}

///|
test "a service capsule is as narrow as its mark, one cluster of its title and an ellipsis, with its status or without" {
  let _ = Tester::new(fn(_) {  }, w=300.0, h=300.0)
  let title = "a service title far wider than any column it is put in"
  for status in [":8080", ""] {
    let runs = least_capsule(title, status)
    let least = view_runs_least(runs, @view.words_plain, @view.runs_plain, 1.0)
    let line = view_runs_measure(runs, @view.words_plain, @view.runs_plain, -1.0, 1.0).0
    // (its title cut to one cluster and an ellipsis, its divider and status gone: far narrower than its line)
    assert_true(least > 0.0 && least < line * 0.25, msg="status \{status}: least \{least} of a line \{line}")
    let short = view_runs_least(least_capsule("ab", ""), @view.words_plain, @view.runs_plain, 1.0)
    assert_true(least <= short + 0.01, msg="status \{status}: least \{least}, a two-letter title's \{short}")
  }
  // with its status or without: as narrow, but for the room after it (its last run's, the status's smaller)
  let with_status = view_runs_least(least_capsule(title, ":8080"), @view.words_plain, @view.runs_plain, 1.0)
  let without = view_runs_least(least_capsule(title, ""), @view.words_plain, @view.runs_plain, 1.0)
  assert_true((with_status - without).abs() <= 0.5 * 15.0 * 0.2 + 0.01, msg="\{with_status} with its status, \{without} without")
}
