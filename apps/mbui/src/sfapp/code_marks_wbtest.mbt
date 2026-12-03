// Line numbers, picking, quoting, and noting for code and text files in the viewer (viewer_lines_marks.mbt):
// exact 1-based line ranges, non-selectable line-number gutter, the pick bar (引用 / 批注 / 复制), draft-backed notes
// beside the code on wide stages or behind a foot bar on narrow stages, and persistence across reopen.

///|
let code_marks_sample : Array[String] = [
  "// 列表的行按真实高度排，没量过的先按估计的高度占位",
  "export function moved(rows: number[], at: number, n: number): number[] {",
  "  const out = rows.slice(0, at);",
  "  for (let i = 0; i < n; i++) out.push(-1);",
  "  return out.concat(rows.slice(at));",
  "}",
  "",
  "export const estimate = 66;",
]

///|
test "lines_span_of says the exact 1-based lines of where a pick begins and ends, repeated words included" {
  let count = code_marks_sample.length()
  let at = fn(k : Int) { code_marks_sample[k] }
  // (where line k begins in the row's words: its lines joined by "\n")
  let start = fn(k : Int) {
    let mut n = 0
    for j in 0..<k {
      n += code_marks_sample[j].length() + 1
    }
    n
  }
  // `out` is on lines 3, 4 and 5: picked on line 5 it is line 5, not the first line that has it
  let out5 = start(4) + code_marks_sample[4].find("out").unwrap()
  assert_eq(@sfbase.lines_span_of(count, at, 0, out5, 0, out5 + 3), (5, 5))
  // from inside line 3 to inside line 5
  assert_eq(@sfbase.lines_span_of(count, at, 0, start(2) + 2, 0, start(4) + 8), (3, 5))
  // across the blank line 7, to the end of line 8
  assert_eq(@sfbase.lines_span_of(count, at, 0, start(5), 0, start(7) + code_marks_sample[7].length()), (6, 8))
  // begun on line 2's "\n", ended just past line 4's: lines 3 to 4
  assert_eq(@sfbase.lines_span_of(count, at, 0, start(2) - 1, 0, start(4)), (3, 4))
  // Mark encoding/decoding round-trip and rejection of malformed or foreign marks
  let mark = @sfbase.lines_mark_of((3, 5))
  assert_eq(@sfbase.lines_where_of(mark), Some((3, 5)))
  assert_eq(@sfbase.lines_where_of("x" + mark, from=1), Some((3, 5)))
  assert_eq(@sfbase.lines_where_of("5,3"), None)
  assert_eq(@sfbase.lines_where_of("0,2"), None)
  assert_eq(@sfbase.lines_where_of("md:1,2"), None)
  // Gutter formatting pads right-aligned to the digit count
  assert_eq(@sfbase.lines_gutter_text(0, 2, 2), "\u20071\n\u20072")
  assert_eq(@sfbase.lines_gutter_text(8, 10, 2), "\u20079\n10")
}

///|
fn code_marks_tester(w? : Double = 1280.0, platform? : Int = 0) -> (@ui.Tester, Viewer) {
  let t = preview_tester("code", w~, platform~)
  t.run_for(@ui.move_most_ms)
  (t, viewer.get().unwrap())
}

///|
fn code_draft_quotes() -> Array[Json] {
  @sfbase.writing(preview_src.val.unwrap(), "ws1/st1:s-c1").quotes.get().filter(fn(q) { text(Some(q), "role") == "file" })
}

///|
test "code viewer shows pinned non-selectable line numbers and wide-stage 批注 persists via chat draft" {
  let (t, v) = code_marks_tester()
  let src = preview_src.val.unwrap()
  t.draw()
  // Line-number gutter is drawn for lines 1..8
  assert_true(t.find("\u20071\n\u20072") is Some(_), msg="line-number gutter drawn")
  let (x, y, w, h) = md_words_at(t, "export const estimate = 66;")
  t.drag(x + 1.0, y + h / 2.0, x + w - 1.0, y + h / 2.0)
  t.frame()
  // Picked text contains only code, never the line numbers
  assert_eq(@ui.picked_now().map(fn(p) { p.text }), Some("export const estimate = 66;"))
  assert_true(t.find("引用") is Some(_) && t.find("批注") is Some(_) && t.find("复制") is Some(_), msg="the bar")
  t.tap_text("批注")
  let quotes = code_draft_quotes()
  assert_eq(quotes.length(), 1, msg="in the draft at once")
  assert_eq(text(Some(quotes[0]), "author"), "list.ts 第 8 行")
  assert_eq(text(Some(quotes[0]), "text"), "export const estimate = 66;")
  assert_true(text(Some(quotes[0]), "mark").has_prefix("lines:"), msg="where: \{text(Some(quotes[0]), "mark")}")
  t.type_text("改成常量配置")
  let (kx, ky, kw, kh) = t.get(Button, label="完成").rect
  t.tap(kx + kw / 2.0, ky + kh / 2.0)
  t.draw()
  assert_eq(text(Some(code_draft_quotes()[0]), "comment"), "改成常量配置")
  assert_eq(v.lines_notes().map(fn(x) { (x.lines, x.comment) }), [((8, 8), "改成常量配置")])
  assert_true(t.find("1 条标注") is Some(_), msg="side column head")
  assert_true(t.find("第 8 行") is Some(_) && t.find("改成常量配置") is Some(_), msg="side column card")
  // Highlight mark covers line 8 in row 0
  let marks = v.lines_row_marks(0, code_marks_sample.length(), fn(k) { code_marks_sample[k] })
  assert_eq(marks.length(), 1, msg="line highlighted in runs_marks")
  // Back to chat keeps quote; reopening restores note & highlight
  let file = v.file
  t.tap_text("回到输入框发送")
  t.run_for(@ui.move_most_ms)
  assert_true(viewer.get() is None, msg="closed back to chat")
  assert_eq(code_draft_quotes().length(), 1, msg="still in draft")
  @sfbase.open_preview("ws1/st1", "s-c1", file, beside=false, steps=InChat(Some(1.0), "s-c1"))
  t.frame()
  t.run_for(@ui.move_most_ms)
  t.draw()
  let v = viewer.get().unwrap()
  assert_eq(v.lines_notes().map(fn(x) { (x.lines, x.comment) }), [((8, 8), "改成常量配置")], msg="restored on reopen")
  assert_true(t.find("改成常量配置") is Some(_), msg="card listed again")
  // Removing quote from draft removes note from viewer
  @sfbase.writing_unquote(src, @sfbase.writing(src, "ws1/st1:s-c1"), text(Some(code_draft_quotes()[0]), "id"))
  t.draw()
  assert_eq(v.lines_notes().length(), 0, msg="gone with its quote")
}

///|
test "code viewer 清除标注 removes this file's line notes while keeping other draft quotes" {
  let (t, v) = code_marks_tester()
  let src = preview_src.val.unwrap()
  let draft = @sfbase.writing(src, "ws1/st1:s-c1")
  @sfbase.writing_quote(src, draft, { "author": Json::string("Willow"), "text": Json::string("别的引用"), "role": Json::string("agent") })
  let (x, y, w, h) = md_words_at(t, "const out = rows.slice(0, at);")
  t.drag(x + 1.0, y + h / 2.0, x + w - 1.0, y + h / 2.0)
  t.frame()
  t.tap_text("批注")
  t.type_text("检查边界")
  let (kx, ky, kw, kh) = t.get(Button, label="完成").rect
  t.tap(kx + kw / 2.0, ky + kh / 2.0)
  t.draw()
  assert_eq(code_draft_quotes().length(), 1)
  t.tap_text("清除标注")
  t.draw()
  assert_eq(code_draft_quotes().length(), 0)
  assert_eq(draft.quotes.get().length(), 1, msg="other quote kept")
  assert_eq(v.lines_notes().length(), 0)
}

///|
test "code viewer 引用 puts exact line range into draft immediately and releases selection" {
  let (t, _) = code_marks_tester()
  let (x, y, w, h) = md_words_at(t, "export const estimate = 66;")
  t.drag(x + 1.0, y + h / 2.0, x + w - 1.0, y + h / 2.0)
  t.frame()
  t.tap_text("引用")
  t.run_for(@ui.move_most_ms)
  t.draw()
  let file_quotes = code_draft_quotes()
  assert_eq(file_quotes.length(), 1)
  assert_eq(text(Some(file_quotes[0]), "author"), "list.ts 第 8 行")
  assert_eq(text(Some(file_quotes[0]), "comment"), "")
  assert_eq(@ui.picked_now(), None)
}

///|
test "Markdown 源码 shows line numbers and supports line notes" {
  let (t, v) = md_marks_tester()
  v.set_source(true)
  t.frame()
  t.run_for(@ui.move_most_ms)
  t.draw()
  assert_true(t.find("\u20071\n\u20072") is Some(_), msg="line-number gutter in Markdown source")
  let (x, y, w, h) = md_words_at(t, "- 版本号和更新说明")
  t.drag(x + 1.0, y + h / 2.0, x + w - 1.0, y + h / 2.0)
  t.frame()
  t.tap_text("批注")
  t.type_text("补充版本号规则")
  let (kx, ky, kw, kh) = t.get(Button, label="完成").rect
  t.tap(kx + kw / 2.0, ky + kh / 2.0)
  t.draw()
  assert_eq(v.lines_notes().map(fn(n) { (n.lines, n.comment) }), [((3, 3), "补充版本号规则")])
  assert_eq(text(Some(code_draft_quotes()[0]), "author"), "说明.md 第 3 行")
}

///|
test "code viewer narrow stage shows foot bar and opens notes in a sheet; Markdown 源码 gets line notes too" {
  let (t, v) = code_marks_tester()
  let (x, y, w, h) = md_words_at(t, "export const estimate = 66;")
  t.drag(x + 1.0, y + h / 2.0, x + w - 1.0, y + h / 2.0)
  t.frame()
  t.tap_text("批注")
  t.type_text("太小")
  let (kx, ky, kw, kh) = t.get(Button, label="完成").rect
  t.tap(kx + kw / 2.0, ky + kh / 2.0)
  t.resize(390.0, 844.0)
  t.run_for(@ui.move_most_ms)
  t.draw()
  assert_true(t.find("1 条标注") is Some(_) && t.find("去发送") is Some(_), msg="foot bar on narrow stage")
  assert_true(t.find("回到输入框发送") is None, msg="no side column on narrow stage")
  t.tap_text("1 条标注")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("第 8 行") is Some(_), msg="sheet row")
  t.tap_text("太小")
  t.run_for(@ui.move_most_ms)
  assert_eq(v.lines_marks.writing.get(), v.lines_notes()[0].id, msg="sheet row opened note")
  t.type_text("了")
  let (kx, ky, kw, kh) = t.get(Button, label="完成").rect
  t.tap(kx + kw / 2.0, ky + kh / 2.0)
  assert_eq(v.lines_notes()[0].comment, "太小了")
}

///|
test "code viewer on phone: finger hold picks code words and notes them" {
  let (t, v) = code_marks_tester(w=390.0, platform=2)
  let (x, y, _, h) = md_words_at(t, "export const estimate = 66;")
  t.press_at(x + 4.0, y + h / 2.0)
  t.run_for(@ui.long_press_ms + md_hold_extra_ms)
  t.release(x + 4.0, y + h / 2.0)
  t.frame()
  assert_true(@ui.picked_now().map(fn(p) { p.finger }) == Some(true), msg="finger pick")
  t.tap_text("批注")
  t.type_text("改一下")
  let (kx, ky, kw, kh) = t.get(Button, label="完成").rect
  t.tap(kx + kw / 2.0, ky + kh / 2.0)
  t.draw()
  assert_eq(v.lines_notes().length(), 1)
  assert_true(t.find("1 条标注") is Some(_) && t.find("去发送") is Some(_), msg="foot bar")
}

///|
test "code viewer multi-line selection quotes exact line range and Escape clears selection or finishes note" {
  let (t, v) = code_marks_tester()
  let (x1, y1, _, h1) = md_words_at(t, "const out = rows.slice(0, at);")
  let (x2, y2, w2, h2) = md_words_at(t, "return out.concat(rows.slice(at));")
  t.drag(x1 + 1.0, y1 + h1 / 2.0, x2 + w2 - 1.0, y2 + h2 / 2.0)
  t.frame()
  assert_true(@ui.picked_now() is Some(_), msg="multi-line selection active")
  // (the gutter's numbers are not picked with the lines beside them)
  assert_true(@ui.picked_now().map(fn(p) { p.text.contains("\u2007") || p.text.contains("\n4\n") }) == Some(false))
  t.tap_text("批注")
  assert_eq(text(Some(code_draft_quotes()[0]), "author"), "list.ts 第 3–5 行")
  t.type_text("合并循环")
  // Escape finishes the active note
  t.key(@ui.key_escape)
  t.draw()
  assert_eq(v.lines_marks.writing.get(), "", msg="Escape finished note")
  assert_eq(v.lines_notes().map(fn(n) { (n.lines, n.comment) }), [((3, 5), "合并循环")])
  assert_true(t.find("第 3–5 行") is Some(_), msg="range shown in side card")
  // No new layout audit errors introduced on the code stage with gutter and side notes
  let faults = t.audit().filter(fn(f) { f.contains("viewer_stage_node") || f.contains("viewer_lines_marks") })
  assert_eq(faults, [], msg="no layout faults in code viewer: " + faults.join("; "))
}

///|
test "code viewer: Cmd+A selects all code without line numbers, copies full text, clears on Escape, and yields to focused note field" {
  let (t, v) = code_marks_tester()
  t.draw()
  assert_true((t.edit_can() & @hostapi.text_menu_select_all) != 0, msg="Select All enabled in code viewer")
  t.key(@ui.key_code_select_all, mods=@ui.mod_cmd)
  t.draw()
  let want = code_marks_sample.join("\n")
  assert_eq(t.ctx().selected_text(), want)
  assert_false(t.ctx().selected_text().contains("\u2007"), msg="gutter numbers excluded")
  t.key(@ui.key_code_copy, mods=@ui.mod_cmd)
  assert_eq(t.clipboard(), want)
  // Escape clears selection while keeping the code viewer open.
  t.key(@ui.key_escape)
  t.draw()
  assert_eq(t.ctx().selected_text(), "")
  assert_true(viewer.get() is Some(_), msg="first Escape only cleared selection")
  // While editing a note field, Cmd+A selects the note input text instead of the code.
  let (x, y, w, h) = md_words_at(t, "export const estimate = 66;")
  t.drag(x + 1.0, y + h / 2.0, x + w - 1.0, y + h / 2.0)
  t.frame()
  t.tap_text("批注")
  t.type_text("note text")
  t.key(@ui.key_code_select_all, mods=@ui.mod_cmd)
  t.draw()
  assert_eq(v.lines_marks.note.selection(), (0, 9), msg="Cmd+A selects focused note field")
  assert_eq(t.ctx().selected_text(), "")
}

///|
test "a long log read in parts: Cmd+A reads on to its end, then picks all of it" {
  let t = named_tester("logs/build.log")
  let reads = fn() { fix_fetches.filter(fn(f) { f.0 == "file.open" && field(Some(f.1), "kept") is None }).length() }
  assert_eq(reads(), 1, msg="its first part alone")
  assert_false(t.ctx().field_focused())
  assert_true((t.edit_can() & @hostapi.text_menu_select_all) != 0, msg="offered: it reads on")
  t.key(@ui.key_code_select_all, mods=@ui.mod_cmd)
  t.run_for(@ui.move_most_ms)
  assert_true(reads() > 1, msg="read on to its end")
  assert_true(@ui.picked_is_all())
  let all = t.ctx().selected_text()
  assert_true(all.has_suffix("\n"), msg="its last line ended, as the file has it")
  let lines = all.split("\n").map(fn(l) { l.to_owned() }).to_array()
  assert_eq(lines.length(), 12001)
  assert_eq(lines[0], "[build] 第 1 行：编译 src/module_1.mbt 完成，用时 1 ms")
  assert_eq(lines[11999], "[build] 第 12000 行：编译 src/module_69.mbt 完成，用时 1 ms")
}

///|
test "a long log read in parts: a read that fails while Cmd+A reads on says so at the stage's foot, where 正在读取 stood, till the next press" {
  let t = named_tester("logs/build.log")
  @sffixture.fix_named_refused.val = Some("断了")
  let failed = "无法载入：断了"
  let at_foot = fn() { t.locate(failed).filter(fn(p) { p.1 > 600.0 }) }
  t.key(@ui.key_code_select_all, mods=@ui.mod_cmd)
  t.run_for(@ui.move_most_ms)
  assert_false(@ui.picked_is_all(), msg="nothing picked: not all of it could be read")
  assert_eq(t.locate("正在读取"), [], msg="reading no more said")
  assert_eq(at_foot().length(), 1, msg="the failure said at the foot: \{Repr(t.locate(failed))}")
  assert_eq(t.edit_can() & @hostapi.text_menu_select_all, 0, msg="Select All offered no more")
  // a press in it: said no more at the foot (its head still says it)
  t.tap(200.0, 400.0)
  t.run_for(@ui.move_most_ms)
  assert_eq(at_foot(), [], msg="said till the next press")
}

///|
test "code viewer wide: a whole file's bar stands at the foot as with no notes where its notes stand beside it" {
  let (t, _) = code_marks_tester()
  let (x, y, w, h) = md_words_at(t, "export const estimate = 66;")
  let ys = fn() { t.locate(@sf.t("common.copy")).map(fn(p) { p.1 }) }
  t.tap(x + 1.0, y + h / 2.0)
  t.key(@ui.key_code_select_all, mods=@ui.mod_cmd)
  t.run_for(@ui.move_most_ms)
  assert_true(@ui.picked_is_all())
  let none = ys()
  assert_eq(none.length(), 1, msg="its bar: \{Repr(none)}")
  t.key(@ui.key_escape)
  t.draw()
  // a note, listed beside the code
  t.drag(x + 1.0, y + h / 2.0, x + w - 1.0, y + h / 2.0)
  t.frame()
  t.tap_text("批注")
  t.type_text("改成常量配置")
  let (kx, ky, kw, kh) = t.get(Button, label="完成").rect
  t.tap(kx + kw / 2.0, ky + kh / 2.0)
  t.draw()
  assert_true(t.find("1 条标注") is Some(_), msg="listed beside the code")
  let (x, y, _, h) = md_words_at(t, "export const estimate = 66;")
  t.tap(x + 1.0, y + h / 2.0)
  t.key(@ui.key_code_select_all, mods=@ui.mod_cmd)
  t.run_for(@ui.move_most_ms)
  assert_true(@ui.picked_is_all())
  assert_eq(ys(), none, msg="no higher for notes beside it")
}

///|
test "a quote of a long file puts no more than md_quote_most of its words into the draft, cut at a line's end, naming all its lines, and says so" {
  let (t, _) = code_marks_tester()
  let long = Array::makei(400, fn(i) { "[build] 第 \{i + 1} 行：编译完成，用时 \{i % 13} ms" }).join("\n")
  assert_true(long.length() > @sfbase.md_quote_most)
  let (whose, said, _) = @sfbase.md_quote("build.log", (1, 400), "", long, "")
  t.run_for(@ui.move_most_ms)
  assert_eq(whose, "build.log 第 1–400 行", msg="all its lines named")
  assert_true(said.length() <= @sfbase.md_quote_most + 1, msg="\{said.length()}")
  assert_true(said.has_suffix("\n…"), msg="cut at a line's end")
  let kept = said.unsafe_substring(start=0, end=said.length() - 1)
  assert_true(long.has_prefix(kept), msg="its first lines as they are")
  assert_true(@sfbase.toast_words().has_prefix("引用太长"), msg="said: \{@sfbase.toast_words()}")
  // a short one: whole, nothing said
  let short = "export const estimate = 66;"
  assert_eq(@sfbase.md_quote("list.ts", (8, 8), "", short, "").1, short)
}
