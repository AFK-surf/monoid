// A book a reader shows (reader_column_node) as a drag over all of it copies it, none of it laid out: what ⌘A copies
// of it picked whole (@ui.words_select_all, @ui.words_copied). Each paragraph as the node drawing it has it: a plain
// text's blocks as reader_chunk_node draws them, a Markdown file's as md_block_node and what it makes draw them.

///|
/// Book `book` as a drag over all of it copies it (@ui.words_copied): its words and their HTML, its blocks in their
/// order; a plain text's with its lines set in as `indent` says (ReaderStyle's).
fn reader_copied(book : Book, indent : Bool) -> (String, String) {
  let out : Array[@ui.WordsCopied] = []
  let ids = Ref(0)
  for k, chunk in book.chunks {
    if book.markdown {
      md_copied_blocks(core_blocks(book.parts.get(k).unwrap_or([]), book.text), out, None, ids)
    } else {
      let start = book.starts[k]
      let runs = reader_headings([@ui.plain(render_chunk(chunk, start, book.heads, indent))], chunk, start, book.heads, indent)
      out.push({ shape: None, runs, text: md_runs_text(runs) })
    }
  }
  @ui.words_copied(out)
}

///|
/// Runs `runs`' words, one after another: the words a node drawing them shows.
fn md_runs_text(runs : Array[@ui.Run]) -> String {
  let sb = StringBuilder()
  for r in runs {
    sb.write_string(r.text)
  }
  sb.to_string()
}

///|
/// Inline words `xs` as the pieces md_inlines_runs makes of them in a reader (no screens, chats, paths or services
/// named; no find's marks), `bold` where drawn in a heading's weight.
fn md_copied_runs(xs : Array[MdInline], bold : Bool) -> Array[@ui.Run] {
  let out : Array[@ui.Run] = []
  runs_of(xs, out, bold, false, false, "", 0L, 0L, Map([]), Map([]), false)
  out
}

///|
/// One more of what stands for a node a block's paragraphs are copied as one of (a list's item, a block of code, a
/// quote: @ui.WordsShape's), none of the tree's.
fn md_copied_id(ids : Ref[Int]) -> @view.NodeId {
  ids.val = ids.val + 1
  { at: -ids.val, gen: -1 }
}

///|
/// Blocks `blocks` as md_blocks_node draws them, copied into `out`: each paragraph what the nearest block holding it
/// says it is (`within`: a list's item, a quote; none, a paragraph) where it says nothing of itself (a heading, a block
/// of code, a table's cell); a rule none.
fn md_copied_blocks(
  blocks : Array[MdBlock],
  out : Array[@ui.WordsCopied],
  within : @ui.WordsShape?,
  ids : Ref[Int],
) -> Unit {
  for b in blocks {
    match b {
      Paragraph(xs) => {
        let runs = md_copied_runs(xs, false)
        out.push({ shape: within, runs, text: md_runs_text(runs) })
      }
      Heading(level, xs) => {
        let runs = md_copied_runs(xs, true)
        out.push({ shape: Some(Heading(level)), runs, text: md_runs_text(runs) })
      }
      MdBlock::Quote(bs) => md_copied_blocks(bs, out, Some(@ui.WordsShape::Quote(md_copied_id(ids))), ids)
      List(l) => md_copied_list(l, 1, out, ids)
      CodeBlock(_, code, _) =>
        out.push({ shape: Some(@ui.WordsShape::Code(md_copied_id(ids))), runs: [@ui.span(code, mono=true)], text: code })
      MathBlock(source, drawing) => {
        let runs = md_copied_runs([Formula(source, drawing)], false)
        out.push({ shape: within, runs, text: md_runs_text(runs) })
      }
      Rule => ()
      Table(t) => {
        ids.val = ids.val + 1
        let table = ids.val
        let rows = [t.head] + t.rows
        for r, row in rows {
          for c, cell in row {
            let runs = md_copied_runs(cell, false)
            out.push({ shape: Some(Cell(table, r, c, r == 0)), runs, text: md_runs_text(runs) })
          }
        }
      }
    }
  }
}

///|
/// List `l`, `depth` deep (from 1), as md_list_node draws it, copied into `out`: each item's paragraphs that item at
/// that depth, numbered as the list is (0 bulleted); a list in an item a level deeper.
fn md_copied_list(l : MdList, depth : Int, out : Array[@ui.WordsCopied], ids : Ref[Int]) -> Unit {
  for i, item in l.items {
    let number = if l.ordered { l.start + i } else { 0 }
    let shape = Some(@ui.WordsShape::Item(depth, number, md_copied_id(ids)))
    for b in item.blocks {
      match b {
        List(sub) => md_copied_list(sub, depth + 1, out, ids)
        _ => md_copied_blocks([b], out, shape, ids)
      }
    }
  }
}
