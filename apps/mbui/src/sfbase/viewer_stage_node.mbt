// What a viewer's stage shows of a file that is not a picture of its own, a film or a song, nor a widget (Viewer's
// content, as it is told: its kind, its bytes, 源码), as nodes of the window's tree, made once: words read as they come
// (a part at a time, read on as their end comes near), words in the reader (@sf.reader_node), a PDF's pages, a page of
// HTML (a native page of its own), a table, code and text. Each long one is a page's list (View::scrolls_window: a
// block made only while it shows), code's rows scrolled across as one (Scroll::beside). Its words are picked with the
// pointer (@ui.words_picked); a tap on what holds them shows or hides the viewer's bars (Viewer::toggle). Laid out by
// the stage's width (`width`: the window's, or a tab's beside a chat), as the web's are under 640 and over it.

///|
/// What a viewer's stage shows (viewer_stage_node's), as it is told.
#derive(Eq)
priv enum StageShows {
  StageNone
  /// what has come of words read as they come, of a kind
  StageFlow(PKind)
  /// words read in the reader, Markdown or not
  StageReads(Bool)
  StagePdf
  StageHtml
  /// a table, its cells cut at tabs (else commas)
  StageCsv(Bool)
  /// code or words as they are, of a kind
  StageLines(PKind)
}

///|
/// What viewer `vw`'s stage shows now (Viewer::content's choice): what has come of it as it comes; read whole, its
/// kind's (源码 as code: Viewer::set_source).
fn Viewer::stage_shows(self : Viewer) -> StageShows {
  let v = self
  v.source_told.get() |> ignore
  v.flow_told.get() |> ignore
  let kind = v.shown_kind()
  if v.flowing() {
    match (v.flow, kind) {
      (Some(_), Some(k)) => StageFlow(k)
      _ => StageNone
    }
  } else {
    match (kind, v.bytes.get()) {
      (_, Some(_)) if vf_reads(v) => StageReads(kind == Some(KMarkdown))
      (Some(KPdf), Some(_)) => StagePdf
      (Some(KHtml), Some(_)) if !v.source => StageHtml
      (Some(KCsv), Some(_)) if !v.source => StageCsv(@sf.lower(v.name).has_suffix(".tsv"))
      (Some(k), Some(_)) => StageLines(k)
      _ => StageNone
    }
  }
}

///|
/// What viewer `vw` shows of a file read whole or as it comes in node `n` (all of its room, `width()` wide): as
/// StageShows says, made again as that changes. Its words picked with the pointer, a mouse's drag or a finger's hold;
/// where its bar floats, a tap on what holds them (not the reader's, not a page's own) shows or hides it.
pub fn viewer_stage_node(n : @view.View, src : Source, vw : Viewer, width : () -> Double, panel? : Bool = false) -> Unit {
  n.over(Is(true)) |> ignore
  @ui.words_picked(n)
  n.pick(fn() { vw.stage_shows() }, fn(p, shows) {
    p.over(Is(true)) |> ignore
    // (a ground where its bar floats (小屏), under what it shows: a tap on it or on the words over it, the bars come
    // and go; else taking no press, a mouse's press on the words picking them; under them, never round them, so what
    // scrolls takes the wheel and the hand whatever it says) and what it shows over it, the node given back
    let taps = fn() -> @view.View {
      p.box(fn(g) {
        g
        .over(Is(true))
        .presses(By(fn() { @sf.viewer_bar_floats(width()) }))
        .on_press(fn() {
          if !vw.lines_tapped() {
            vw.toggle()
          }
        })
        .cursor(Is(Some(Arrow)))
        .as_ground()
        |> ignore
      })
      |> ignore
      p.box(fn(q) { q.over(Is(true)) |> ignore })
    }
    match shows {
      StageNone => ()
      StageFlow(kind) => {
        let q = taps()
        match vw.flow {
          Some(f) => flow_stage_node(q, n, src, vw, f, kind, width)
          None => ()
        }
      }
      StageReads(markdown) =>
        match vw.bytes.untracked() {
          Some(b) => {
            let file = @sf.blob_file(b, vw.file.name, vw.file.size, mime=vw.mime, save=fn() { vw.save_tree() })
            // (a Markdown file's words marked, its notes beside the reader where it is wide enough, the reader narrowed
            // for them; else at its foot: viewer_md_marks.mbt)
            let notes = markdown
            let side = fn() {
              notes &&
doc_notes_side(width(), vw.md_notes().length())
            }
            let side_room = fn() { if side() { doc_notes_side_room } else { 0.0 } }
            let row = p.box(fn(r) { r.over(Is(true)).row(Is(true)) |> ignore })
            let holds = row.box(fn(h) { h.grow(Is(1.0)).basis(Is(Some(0.0))) |> ignore })
            row.box(fn(g) { g.width(By(fn() { Some(side_room()) })) |> ignore }) |> ignore
            if notes {
              vw.md_marks.src = Some(src)
              p.owns(fn() { vw.md_note_done() }) |> ignore
              @sf.reader_marks(holds, {
                lits: fn(k) { vw.md_lits(k) },
                tapped: fn() { vw.md_tapped() },
                bars: fn(on, set) {
                  vw.md_marks.bars_on = on
                  vw.md_marks.bars_set = set
                },
              })
              |> ignore
            }
            @sf.reader_node(
              holds,
              vw.read_key(),
              file,
              markdown~,
              back_label=fn() { vw.desk_back(src) },
              on_back=fn() { vw.shut_tree() },
              host=if !vw.beside {
                @sf.ReaderHost::OwnPage
              } else if panel {
                @sf.ReaderHost::PanelTab
              } else {
                @sf.ReaderHost::Tab
              },
              width=fn() { width() - side_room() },
              move_beside=if vw.beside {
                None
              } else {
                Some((fn() { beside_offered(vw.file.path, vw.file.name) }, fn() { vw.move_beside(src) }))
              },
              // (Markdown's 源码 in the reader's own bars; in a tab, the tab's tools say it)
              source=if markdown && !vw.beside {
                Some(fn() { vw.set_source(true) })
              } else {
                None
              },
            )
            |> ignore
            if notes {
              md_pick_bar_node(n, vw)
              // (its foot clear of the reader's phone bars: away while they show, a note's card taking them away)
              doc_notes_foot_node(p, vw.md_doc_notes(), side, hidden=fn() { (vw.md_marks.bars_on)() })
              doc_notes_side_node(p, vw.md_doc_notes(), side, fn() { md_side_top }, fn() { md_side_foot })
            }
          }
          None => ()
        }
      StagePdf => {
        pdf_stage_node(taps(), src, vw, width)
      }
      StageHtml => html_stage_node(p, vw, width)
      StageCsv(tab) => {
        csv_stage_node(taps(), vw, tab, width)
      }
      StageLines(kind) => {
        text_stage_node(taps(), n, src, vw, kind, width)
      }
    }
  }, at_once=true)
}

///|
/// How far down a document starts on viewer `vw`'s stage (Viewer::stage_top's): over the whole window, `under` under the
/// system's status bar; in a tab beside a chat, `own` under the tab's tools. As the status bar changes.
fn Viewer::stage_top_node(self : Viewer, under : Double, own : Double) -> Double {
  if self.beside {
    own
  } else {
    (@sf.viewer_host().room)().0 + under
  }
}

///|
/// How far the system's navigation bar reaches over a stage `w` wide's foot (viewer_foot's): none on 小屏.
fn stage_foot_room(w : Double) -> Double {
  if @sf.viewer_bar_floats(w) {
    0.0
  } else {
    (@sf.viewer_host().room)().1
  }
}

///|
/// A note in the middle of a stage in `parent` (Viewer::note's: 24 round it, what it holds 14 apart): `words` as they
/// change, in the body's size, muted, in the middle.
fn stage_note_node(parent : @view.View, words : () -> String) -> Unit {
  parent.box(fn(note) {
    note.over(Is(true)).padding(Is((24.0, 24.0, 24.0, 24.0))).gap(Is(14.0)).lines_up(Is(Some(Middle))).lies_along(Is(Middle)) |> ignore
    note.box(fn(w) {
      w
      .words(By(words))
      .words_look(By(fn() {
        let size = @sf.theme().t.body
        { size, weight: 400, line: @ui.tree_theme().text_line * size, wrap: true, tracking: @view.letters_own, balance: false, max_lines: 0 }
      }))
      .words_centered(Is(true))
      .ink(By(fn() { @sf.theme().p.muted }))
      |> ignore
    })
    |> ignore
  })
  |> ignore
}

// ── a PDF ──────────────────────────────────────────────────────────────

///|
/// A PDF's pages in `parent` (Viewer::pdf_stage's), drawn by the system each as it scrolls near (a page's list, a page
/// a block), as wide as the stage allows: as the web's, 76 down (under the bar), as wide as 1000 less 56 allows, 20
/// apart; under 640, 60 down, 12 round them and between them; on white, raised, a page not drawn yet its shape on the
/// neutral grey. One that cannot be opened, said so.
fn pdf_stage_node(parent : @view.View, src : Source, vw : Viewer, width : () -> Double) -> Unit {
  let pdf = match vw.pdf {
    Some(p) => p
    None =>
      match vw.bytes.untracked() {
        Some(b) => {
          let p = @ui.Pdf::open(b)
          vw.pdf = Some(p)
          @ui.log("preview: \{vw.name}: a PDF of \{p.pages} pages")
          p
        }
        None => return
      }
  }
  if pdf.pages < 0 {
    stage_note_node(parent, fn() {
      pv_fill("android-chat.file.pdf.failed", [("error", if @ui.platform() >= 3 { @sf.t("android-chat.preview.noPdf") } else { "" })])
    })
    return
  }
  let small = fn() { width() <= @sf.viewer_small_w }
  // (the notes at the side where the stage is wide enough: the pages narrowed and moved over for them)
  let m = vw.pdf_marks
  // (the notes are the chat's draft's quotes of this file: where to reach it; a note being written as the stage goes,
  // kept)
  m.src = Some(src)
  parent.owns(fn() { vw.pdf_note_done() }) |> ignore
  let side = fn() { doc_notes_side(width(), vw.pdf_notes().length()) }
  let side_room = fn() { if side() { doc_notes_side_room } else { 0.0 } }
  let page_w = fn() {
    let w = width() - side_room()
    if small() {
      w - 2.0 * pdf_small_in
    } else {
      desk_pdf_width(w)
    }
  }
  let gap = fn() { if small() { pdf_small_in } else { desk_pdf_gap } }
  let keys = Array::makei(pdf.pages, fn(i) { i })
  // (zoomed: as much larger as the zoom lays them out, the rows across as wide as the page and a gap each side of it)
  let z = vw.pdf_zoom
  let laid = fn() { pdf_laid_scale(z) }
  let tall_at = fn(i : Int, k : Double) {
    let (pw, ph) = pdf.sizes[i]
    if pw > 0.0 { page_w() * k * ph / pw } else { page_w() * k * pdf_page_share }
  }
  let tall_of = fn(i : Int) { tall_at(i, laid()) }
  let zoomed_w = fn() { page_w() * laid() }
  let room_w = fn() { width() - side_room() }
  let across_w = fn(k : Double) { dmax(room_w(), page_w() * k + 2.0 * gap()) }
  let place : @view.ListPlace[Int] = @view.ListPlace::new()
  let across = @view.Scroll::across()
  let down = @view.Scroll::list()
  m.locate = fn(page, v) { place.bring(page, offset=v * tall_of(page) - pdf_locate_room) }
  // (the point a glide of the zoom grows about, where it is laid out: its command's)
  let grows_at = @signals.signal((0.0, 0.0))
  let list = parent.box(fn(l) {
    l
    .over(Is(true))
    .scale(
      By(fn() { pdf_zoom_drawn(z, laid(), grows_at.get(), l.drawn_while(fn(t) { z.goes_at(t) })).0 }),
      about=At(0.0, 0.0),
    )
    .offset(By(fn() {
      let (_, x, y) = pdf_zoom_drawn(z, laid(), grows_at.get(), l.drawn_while(fn(t) { z.goes_at(t) }))
      (x, y)
    }))
    |> ignore
  })
  list.scrolls_window(
    down,
    fn() { keys },
    fn(row, i) {
      row
      .padding(By(fn() { (0.0, 0.0, side_room(), 0.0) }))
      .height(By(fn() { Some(tall_of(i) + (if i < pdf.pages - 1 { gap() } else { 0.0 })) }))
      |> ignore
      // (scrolled across with every other row where it is wider than the stage)
      row.box(fn(r) {
        r.width(By(fn() { Some(room_w()) })).height(By(fn() { Some(tall_of(i)) })) |> ignore
        r.scrolls(across.beside(), fn(s) {
          s.box(fn(c) {
            c.width(By(fn() { Some(across_w(laid())) })).lines_up(Is(Some(Middle))) |> ignore
            c.box(fn(page) {
              page
              .width(By(fn() { Some(zoomed_w()) }))
              .height(By(fn() { Some(tall_of(i)) }))
              .ground(Is(0xFFFFFFFFL))
              .shadow(Is((@sf.page_raised.sigma, @sf.page_raised.dy, @sf.page_raised.color)))
              |> ignore
              page.box(fn(img) {
                img
                .grow(Is(1.0))
                .ground(By(fn() { @sf.theme().p.neutral_bg }))
                .image(By(fn() { Some((pdf.page_src(i), "", pdf_page_px(zoomed_w(), img.pixel_scale(), laid() > 1.0))) }))
                |> ignore
              })
              |> ignore
              // (its words picked and marked over the picture)
              pdf_page_marks_node(page, vw, i, pdf.pages, zoomed_w, tall_of, gap, fn() { @sf.viewer_bar_floats(width()) })
            })
            |> ignore
          })
          |> ignore
        })
        |> ignore
      })
      |> ignore
    },
    est=pdf_est,
    place~,
    slop=@ui.touch_slop(),
    bar=@ui.tree_scroll_bar(),
    head=fn(h) {
      h.height(By(fn() { Some(vw.stage_top_node(if small() { page_small_top } else { desk_page_top }, gap())) })) |> ignore
    },
    foot=fn(f) {
      f
      .height(By(fn() {
        Some(
          if vw.beside {
            gap()
          } else if small() {
            pdf_small_in
          } else {
            stage_foot_room(width()) + desk_pdf_foot
          },
        )
      }))
      |> ignore
    },
  )
  |> ignore
  // A zoom told from the point `from` on the stage (where it is drawn), by `say` at `at` (whether it said one): the rows
  // laid out at the scale it goes to, the list and the rows scrolled so what was laid out under `from` is under `to`
  // there; a glide drawn from where it was drawn, growing about `to`. Where the list is asked to be and not there yet
  // (a command before the layout that does the last), from there.
  let asked : Ref[(Int, Double)?] = Ref(None)
  let zoom_from = fn(from : (Double, Double), to : (Double, Double), at : Double, say : () -> Bool) {
    let k0 = laid()
    let (r, ox, oy) = pdf_zoom_drawn(z, k0, grows_at.untracked(), at)
    let (mx, my) = ((from.0 - ox) / r, (from.1 - oy) / r)
    guard say() else { return }
    let k1 = laid()
    grows_at.set(to)
    // across: as far along the page as it was
    let pw = page_w()
    let left = fn(k : Double) { (across_w(k) - pw * k) / 2.0 }
    match across.shown_peers().get(0) {
      Some((_, s)) if pw > 0.0 => {
        let along = (s.at(list.tree) + mx - left(k0)) / (pw * k0)
        s.put(dclamp(left(k1) + along * pw * k1 - to.0, 0.0, dmax(0.0, across_w(k1) - room_w())))
      }
      _ => ()
    }
    // down: as far down its page (or the gap under it, or the head) as it was
    let sight = match asked.val {
      Some(a) if place.asking() => Some(a)
      _ => place.sight_live().map(fn(st) { (st.first, st.into) })
    }
    guard sight is Some((first, into)) else { return }
    // (what it has in sight counted from under what covers its top)
    let edge = @signals.untracked(fn() { down.top_covered() })
    let (j, y) = pdf_spot(first, into + my - edge, pdf.pages, fn(j) { tall_at(j, k0) }, gap())
    let into = pdf_spot_now(y, tall_at(j, k0), tall_at(j, k1)) - (to.1 - edge)
    place.bring(j, offset=into)
    asked.val = Some((j, into))
  }
  // (the zoom told the stage's size: its picture the stage; as it is laid out, and as each input finds it)
  let tell = fn(w : Double, h : Double, at : Double) {
    z.boxed(w, h, at~)
    z.natural(w, h, at~)
  }
  parent.box(fn(o) {
    o
    .over(Is(true))
    .presses(Is(false))
    .by_room(fn(held, room) {
      held.reacts(fn() { (room.width(), room.height()) }, fn(told) {
        match told {
          (w, Some(h)) if w > 0.0 && h > 0.0 => tell(w, h, held.cause_at())
          _ => ()
        }
      })
    })
    |> ignore
  })
  |> ignore
  // two fingers: zoomed round the point between them, moved as it moves
  let pinch : Ref[(Double, Double, Double)] = Ref((0.0, 0.0, 0.0))
  parent.on_pinch(fn(p) {
    tell(p.w, p.h, p.at)
    match p.kind {
      // (a glide on its way taken from where it is drawn, at the first move: zoom_from)
      Down => pinch.val = (p.x, p.y, p.apart)
      Moved => {
        let (px, py, was) = pinch.val
        if was > 0.0 && p.apart > 0.0 {
          zoom_from((px, py), (p.x, p.y), p.at, fn() {
            z.transform(p.x, p.y, p.apart / was, 0.0, 0.0, at=p.at)
            true
          })
        }
        pinch.val = (p.x, p.y, p.apart)
      }
      Up | Off => pinch.val = (0.0, 0.0, 0.0)
    }
  })
  |> ignore
  // a finger's double tap on a page: in to 2.5 times fitted round it, or back (the image's: Zoom::double_tap)
  m.twice = fn(wx, wy, at) {
    let (x0, y0, w, h) = parent.placed_window_now()
    tell(w, h, at)
    let p = (wx - x0, wy - y0)
    zoom_from(p, p, at, fn() {
      z.double_tap(p.0, p.1, at~)
      true
    })
  }
  // the wheel with ⌃ or ⌘, or a trackpad's pinch: zoomed round the pointer (the image's: Viewer::wheeled); any other
  // the list's or the rows'
  parent.box(fn(o) {
    o
    .over(Is(true))
    .wheel_passes()
    .on_wheel_moves(fn(w) {
      guard (w.mods & (@ui.wheel_mod_ctrl | @ui.wheel_mod_cmd | @ui.wheel_mod_pinch)) != 0 else { return false }
      tell(w.w, w.h, w.at)
      zoom_from((w.x, w.y), (w.x, w.y), w.at, fn() {
        vw.wheeled(z, w.x, w.y, w.dx, w.dy, w.mods, w.at)
        true
      })
      true
    })
    |> ignore
  })
  |> ignore
  // + − 0: zoomed round the stage's middle (the image's: viewer_zoom_key), not while a note is written
  let zoom_key = fn(k : @view.Key) {
    guard m.writing.untracked() == "" else { return false }
    let mid = (z.bw / 2.0, z.bh / 2.0)
    let took = Ref(false)
    zoom_from(mid, mid, k.at, fn() {
      took.val = @sf.viewer_zoom_key(z, k.code, k.mods, k.at)
      took.val
    })
    took.val
  }
  doc_notes_foot_node(parent, vw.pdf_doc_notes(), side)
  doc_notes_side_node(
    parent,
    vw.pdf_doc_notes(),
    side,
    fn() { if small() { page_small_top } else { desk_page_top } },
    fn() { if vw.beside { gap() } else { stage_foot_room(width()) + desk_pdf_foot } },
  )
  // (⌘C copies what is picked; Esc lets it go, then closes the note being written)
  parent
  .on_key(fn(k) { vw.pdf_key(k.code, k.mods) || zoom_key(k) })
  |> ignore
}

///|
/// A PDF's page of no size said, as tall for as wide (A4's).
let pdf_page_share : Double = 1.294

///|
/// How far under the stage's top a note opened from the list is brought.
let pdf_locate_room : Double = 120.0

///|
/// How tall a PDF's page is guessed at before it is laid out.
let pdf_est : Double = 400.0

// ── a page ─────────────────────────────────────────────────────────────

///|
/// A page of HTML in `parent` (Viewer::text_stage's): its scripts run, in a page of its own that reaches nothing of the
/// app's (a native page, made once from the file's words), under the bar: 60 under the status bar, wider than 640 76;
/// where this host has no page, said so.
fn html_stage_node(parent : @view.View, vw : Viewer, width : () -> Double) -> Unit {
  let page = match vw.page {
    Some(p) => p
    None => {
      let words = stage_words(vw)
      let head = words.clamped_view(end=if words.length() < 2048 { words.length() } else { 2048 }).to_owned()
      let low = @sf.lower(head)
      let html = if low.contains("<!doctype") || low.contains("<html") {
        words
      } else {
        "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width,initial-scale=1\"><body style=\"margin:0;padding:16px;font-family:system-ui,sans-serif\">" +
        words
      }
      let p = @ui.NativeView::page(html)
      vw.page = Some(p)
      p
    }
  }
  parent.box(fn(b) {
    b
    .over(Is(true))
    .padding(By(fn() {
      (0.0, vw.stage_top_node(if width() <= @sf.viewer_small_w { page_small_top } else { desk_page_top }, 0.0), 0.0, 0.0)
    }))
    |> ignore
    if page.here() {
      // (the viewer's: closed as it is let go, Viewer::let_go)
      @ui.native(b, page, kept=true).grow(Is(1.0)) |> ignore
    } else {
      stage_note_node(b, fn() { pv("android-chat.file.cantPreview") })
    }
  })
  |> ignore
}

///|
/// What viewer `vw`'s file says, decoded once (at most show_limit of it).
fn stage_words(vw : Viewer) -> String {
  match vw.text {
    Some(s) => s
    None => {
      let s = match vw.bytes.untracked() {
        Some(b) => @codec.utf8_text(b, show_limit)
        None => ""
      }
      vw.text = Some(s)
      s
    }
  }
}

// ── code and text ──────────────────────────────────────────────────────

///|
/// Code and words as they are in `parent` (Viewer::text_stage's): in the code face, code in the colours the core says
/// of its language (`code.ink`, the whole as one, then cut at its lines: up to highlight_limit), words and what is past
/// it as they are; a file shown only in part said so over them.
fn text_stage_node(parent : @view.View, stage : @view.View, src : Source, vw : Viewer, kind : PKind, width : () -> Double) -> Unit {
  let words = stage_words(vw)
  let cut = match vw.bytes.untracked() {
    Some(b) if b.length() > show_limit => Some(pv_fill("android-chat.file.cut", [("size", @sf.file_size(show_limit.to_double()))]))
    _ => None
  }
  let lines = words.split("\n").map(fn(s) { s.to_owned() }).to_array()
  let (_, _, language) = preview_kind(vw.name)
  let lang = if kind == KMarkdown || kind == KCsv || kind == KText || words.length() > highlight_limit {
    ""
  } else {
    language
  }
  // (what the core says of its language, asked as it is made: plain till it says)
  let ink = if lang != "" {
    @sf.code_ink_node(parent, fn() { words }, fn() { lang })
  } else {
    fn() { Some(None) }
  }
  let colored = @signals.computed(fn(_) {
    match ink() {
      Some(Some(i)) => runs_by_line(@sf.ink_runs(words, i, @sf.theme().dark))
      _ => []
    }
  })
  let told = @signals.signal(0)
  lines_stage_node(parent, stage, src, vw, kind, width, fn() { lines.length() }, fn(k) { lines[k] }, fn(k) { colored.get().get(k) }, fn() {
    cut
  }, told)
}

///|
/// Code and words in the code face in `parent` (Viewer::lines_stage's), `count()` lines (`line(k)`, coloured as
/// `colored(k)` says, else plain; what they read changes as `told` is), in rows of 60 lines, a row a block of a page's
/// list, so a long file lays out only what is in view; code's rows show a pinned non-selectable line-number gutter on
/// the left and scroll across as one; `cut()`: what it says over them of a file shown only in part, or of reading on
/// that failed. Words picked in the lines can be quoted or noted into the chat's draft with exact 1-based line numbers
/// (viewer_lines_marks.mbt), listed beside the code on wide stages or at its foot on narrow ones (doc_notes_node.mbt).
fn lines_stage_node(
  parent : @view.View,
  stage : @view.View,
  src : Source,
  vw : Viewer,
  kind : PKind,
  width : () -> Double,
  count : () -> Int,
  line : (Int) -> String,
  colored : (Int) -> Array[@ui.Run]?,
  cut : () -> String?,
  told : @signals.Signal[Int],
  near? : (Double, () -> Bool, () -> Unit),
) -> Unit {
  let code = kind != KText && kind != KCsv
  let small = fn() { width() <= @sf.viewer_small_w && !code }
  let side_pad = fn() { if small() { plain_small_side } else { desk_text_side } }
  let height = if code { desk_code_line } else { desk_plain_line }
  let m = vw.lines_marks
  m.src = Some(src)
  m.count = count
  m.line_at = line
  parent.owns(fn() { vw.lines_note_done() }) |> ignore
  let side = fn() { doc_notes_side(width(), vw.lines_notes().length()) }
  let side_room = fn() { if side() { doc_notes_side_room } else { 0.0 } }
  let place : @view.ListPlace[Int] = @view.ListPlace::new()
  m.locate = fn(ln) {
    let idx = md_max(0, ln - 1)
    let row_i = idx / lines_per_row
    let within = (idx % lines_per_row).to_double() * height
    place.bring(row_i, offset=within - pdf_locate_room)
  }
  let digits = fn() {
    let n = count()
    let d = "\{if n > 0 { n } else { 1 }}".length()
    if d < 2 { 2 } else { d }
  }
  let gutter_w = fn(v : @view.View) {
    let w = digits().to_double() * lines_gutter_digit_w + lines_gutter_pad
    w * @sf.node_sp(v, desk_code_size) / desk_code_size
  }
  // (code's rows scrolled across as one: each a scroll beside this one)
  let across = @view.Scroll::across()
  let rows = fn() {
    told.get() |> ignore
    let n = count()
    Array::makei((n + lines_per_row - 1) / lines_per_row, fn(i) { i })
  }
  let shell = parent.box(fn(r) { r.over(Is(true)).row(Is(true)) |> ignore })
  let holds = shell.box(fn(h) { h.grow(Is(1.0)).basis(Is(Some(0.0))).min_width(Is(Some(0.0))) |> ignore })
  shell.box(fn(g) { g.width(By(fn() { Some(side_room()) })) |> ignore }) |> ignore
  holds.scrolls_window(
    @view.Scroll::list(),
    rows,
    fn(row, i) {
      let bounds = fn() -> (Int, Int) {
        told.get() |> ignore
        let n = count()
        let from = i * lines_per_row
        let to = if from + lines_per_row < n { from + lines_per_row } else { n }
        (from, to)
      }
      let words = fn() -> Array[@ui.Run] {
        let (from, to) = bounds()
        let sb = StringBuilder()
        let runs : Array[@ui.Run] = []
        let mut inked = true
        for k in from..<to {
          if k > from {
            sb.write_char('\n')
            runs.push(@ui.span("\n", mono=true))
          }
          let words = line(k)
          sb.write_string(words)
          match colored(k) {
            Some(l) =>
              for span in l {
                runs.push(span)
              }
            None => {
              inked = inked && words == ""
              runs.push(@ui.span(words, mono=true))
            }
          }
        }
        if inked {
          runs
        } else {
          [@ui.span(sb.to_string(), mono=true)]
        }
      }
      let look = fn(w : @view.View) {
        @ui.picked_of(w, lines_row_key(i)) |> ignore
        w
        .words_runs(By(words))
        .runs_marks(By(fn() {
          let (from, to) = bounds()
          vw.lines_row_marks(from, to, line)
        }))
        .words_look(Is({
          size: desk_code_size,
          weight: 400,
          line: height,
          wrap: !code,
          tracking: @view.letters_own,
          balance: false,
          max_lines: 0,
        }))
        .ink(By(fn() { @sf.theme().p.text }))
        // (code unwrapped, each of its lines on its own: an old view's `breaks`)
        .words_breaks(Is(code))
        |> ignore
      }
      if code {
        row.row(Is(true)) |> ignore
        // Pinned line-number gutter: in the code's own face and line (words in pieces), lent a picker that picks none, so
        // a pick over the code neither takes nor copies its numbers (as a quote's card in a message: quote_card_node).
        row.box(fn(g) {
          g
          .width(By(fn() { Some(gutter_w(g)) }))
          .padding(Is((12.0, 0.0, 12.0, 0.0)))
          .lines_up(Is(Some(End)))
          .lends(@view.runs_picker, fn(_) { Is((0, 0)) })
          |> ignore
          g.box(fn(num) {
            num
            .words_runs(By(fn() {
              let (from, to) = bounds()
              [@ui.span(lines_gutter_text(from, to, digits()), mono=true)]
            }))
            .words_look(Is({
              size: desk_code_size,
              weight: 400,
              line: height,
              wrap: false,
              tracking: @view.letters_own,
              balance: false,
              max_lines: 0,
            }))
            .words_breaks(Is(true))
            .ink(By(fn() { @sf.theme().p.muted }))
            |> ignore
          })
          |> ignore
        })
        |> ignore
        row.box(fn(sep) {
          sep.width(Is(Some(@sf.rule_w))).ground(By(fn() { @sf.rule_color() })) |> ignore
        })
        |> ignore
        row.box(fn(body) {
          body.grow(Is(1.0)).basis(Is(Some(0.0))).min_width(Is(Some(0.0))) |> ignore
          // scrolled across, its rows as one
          body.scrolls(across.beside(), fn(s) {
            s.padding(Is((16.0, 0.0, desk_text_side, 0.0))) |> ignore
            s.box(look) |> ignore
          })
          |> ignore
        })
        |> ignore
      } else {
        row.padding(By(fn() { (side_pad(), 0.0, side_pad(), 0.0) })) |> ignore
        row.box(look) |> ignore
      }
    },
    est=lines_est,
    place~,
    slop=@ui.touch_slop(),
    bar=@ui.tree_scroll_bar(),
    near_foot?=near,
    head=fn(h) {
      h.box(fn(top) {
        top.height(By(fn() { Some(vw.stage_top_node(if small() { page_small_top } else if code { 80.0 } else { desk_page_top }, beside_text_top)) }))
        |> ignore
      })
      |> ignore
      h.show(fn() { cut() is Some(_) }, fn(c) { cut_line_node(c, fn() { cut().unwrap_or("") }) })
    },
    foot=fn(f) { f.height(By(fn() { Some(if small() { plain_small_foot } else { desk_text_foot }) })) |> ignore },
  )
  |> ignore
  lines_pick_bar_node(stage, vw)
  doc_notes_foot_node(parent, vw.lines_doc_notes(), side)
  doc_notes_side_node(
    parent,
    vw.lines_doc_notes(),
    side,
    fn() { if small() { page_small_top } else { desk_page_top } },
    fn() { if vw.beside { md_side_foot } else { stage_foot_room(width()) + md_side_foot } },
  )
  parent.on_key(fn(k) { vw.lines_key(k.code, k.mods) }) |> ignore
}

///|
/// Width of one digit and horizontal padding in the code line-number gutter (at desk_code_size = 12).
let lines_gutter_digit_w : Double = 7.8

///|
let lines_gutter_pad : Double = 24.0

///|
/// A block of code or words holds this many lines (lines_stage's 60), and is guessed this tall before it is laid out.
let lines_per_row : Int = 60

///|
let lines_est : Double = 400.0

///|
/// A file shown only in part in `parent` (cut_line's): the warning's words (`words`) on its tint, 20 in and 8 round.
fn cut_line_node(parent : @view.View, words : () -> String) -> Unit {
  parent.box(fn(b) {
    b.padding(Is((20.0, 8.0, 20.0, 8.0))).ground(Is(@sf.alpha(cut_warn, 0.14))) |> ignore
    b.box(fn(w) {
      w
      .words(By(words))
      .words_look(By(fn() {
        let size = @sf.theme().t.meta
        { size, weight: 400, line: @ui.tree_theme().text_line * size, wrap: true, tracking: @view.letters_own, balance: false, max_lines: 0 }
      }))
      .ink(Is(cut_warn))
      |> ignore
    })
    |> ignore
  })
  |> ignore
}

///|
/// The warning's colour (cut_line's).
let cut_warn : Int64 = 0xD9962BFFL

// ── as it comes ────────────────────────────────────────────────────────

///|
/// What has come of words read as they come in `parent` (Viewer::flow_stage's), as a file's words are
/// (lines_stage_node): its lines and the one begun, coloured where they are (code, a piece at a time: flow_ink_node);
/// the next part read as its end comes near (Viewer::read_on); why reading on failed over them.
fn flow_stage_node(parent : @view.View, stage : @view.View, src : Source, vw : Viewer, f : Flow, kind : PKind, width : () -> Double) -> Unit {
  let (_, _, language) = preview_kind(vw.name)
  let told = flow_ink_node(parent, f, if kind == KCode { language } else { "" })
  lines_stage_node(
    parent,
    stage,
    src,
    vw,
    kind,
    width,
    fn() {
      f.parts.get() |> ignore
      f.lines.length() + (if f.tail != "" { 1 } else { 0 })
    },
    fn(k) { if k < f.lines.length() { f.lines[k] } else { f.tail } },
    fn(k) {
      match f.colored.get(k) {
        Some(Some(line)) => Some(line)
        _ => None
      }
    },
    fn() {
      match f.failed.get() {
        Some(e) => Some(@sf.t("web-main.preview.loadFailed", args=[("error", e)]))
        None => None
      }
    },
    told,
    near=(flow_near, fn() {
      f.parts.get() |> ignore
      !f.reading && !f.whole() && f.failed.get() is None
    }, fn() { vw.read_on(src) }),
  )
}

///|
/// How many of its heights from its foot a text shown as it comes reads on (flow_ahead's rows of 60 lines, about).
let flow_near : Double = 10.0

///|
/// Flow `f`'s pieces coloured in node `v` as the core says of the file's language `lang` (Flow::ink's: asked as they
/// come, each once, as `v` reacts; for the theme shown, coloured again as it changes): told as each is coloured (the
/// signal given back, which what reads the colours reads).
fn flow_ink_node(v : @view.View, f : Flow, lang : String) -> @signals.Signal[Int] {
  let told = @signals.signal(0)
  guard lang != "" else { return told }
  v.reacts(
    fn() {
      f.parts.get() |> ignore
      // (each piece not coloured yet: whether the core has said of it)
      let said = f.pieces.map(fn(p) {
        if p.done {
          2
        } else {
          match @sf.code_ink_told(p.words, lang) {
            Some(_) => 1
            None => 0
          }
        }
      })
      (@sf.theme().dark, said)
    },
    fn(now) {
      let dark = now.0
      if f.colored_dark != dark {
        f.colored_dark = dark
        for p in f.pieces {
          if p.done {
            // (its words again, to colour for this theme)
            p.words = f.lines[p.from:p.to].iter().collect().join("\n")
            p.done = false
          }
        }
      }
      let mut coloured = false
      for p in f.pieces {
        guard !p.done else { continue }
        match @signals.untracked(fn() { @sf.code_ink_told(p.words, lang) }) {
          // (asked: plain until the core says)
          None => @sf.code_ink_ask(p.words, lang)
          Some(ink) => {
            match ink {
              Some(ink) =>
                for k, line in runs_by_line(@sf.ink_runs(p.words, ink, dark)) {
                  if p.from + k < p.to {
                    f.colored[p.from + k] = Some(line)
                  }
                }
              None => ()
            }
            p.done = true
            p.words = ""
            coloured = true
          }
        }
      }
      if coloured {
        told.set(told.untracked() + 1)
      }
    },
  )
  told
}

// ── a table ────────────────────────────────────────────────────────────

///|
/// A table in `parent` (csv_table's): a row number, then its columns, each as wide as what it holds (by its characters:
/// 48 to 420, at the size its words are drawn at), the head on the canvas with a hairline under it, 68 down (under the
/// bar); its rows a page's list's blocks, table_rows of them at most, each as tall as its words' line and 8 over and
/// under it; a cell longer than its column cut short with an ellipsis; all of it scrolled across as one where it is
/// wider than the page (each row a scroll beside the head's: Scroll::beside); more, or a file shown only in part, said
/// under them.
fn csv_stage_node(parent : @view.View, vw : Viewer, tab : Bool, width : () -> Double) -> Unit {
  ignore(width)
  let words = stage_words(vw)
  let cut = match vw.bytes.untracked() {
    Some(b) => b.length() > show_limit
    None => false
  }
  let rows = @codec.parse_csv(words, if tab { '\t' } else { ',' }, table_rows + 1)
  guard rows.length() > 0 else { return }
  let head = rows[0]
  let body_n = if rows.length() - 1 > table_rows { table_rows } else { rows.length() - 1 }
  let more = rows.length() - 1 > table_rows
  // (each column's width at the page's 13, in points: as wide again as the words are drawn larger)
  let widths = head.mapi(fn(j, _) {
    let mut most = 0.0
    for r in 0..<(if rows.length() < 201 { rows.length() } else { 201 }) {
      match rows[r].get(j) {
        Some(cell) => {
          let mut w = 0.0
          for ch in cell {
            w = w + (if ch.to_int() < 0x2E80 { 8.4 } else { 15.0 })
          }
          most = dmax(most, dmin(w, 80.0 * 8.4))
        }
        None => ()
      }
    }
    dmax(48.0, dmin(420.0, most + 32.0))
  })
  let number = "\{body_n}".length().to_double() * 8.4 + 36.0
  // (as wide as said at the page's size of words, wider as the system's size of words draws them larger)
  let scaled = fn(v : @view.View, w : Double) { w * @sf.node_sp(v, desk_cell_size) / desk_cell_size }
  let look = fn(weight : Int) -> @view.WordsLook {
    { size: desk_cell_size, weight, line: -desk_cell_share, wrap: false, tracking: @view.letters_own, balance: false, max_lines: 0 }
  }
  let cells = fn(row : @view.View, of : Array[String], weight : Int) {
    row.each(fn() { Array::makei(head.length(), fn(j) { j }) }, fn(j) { j }, fn(c, j) {
      let j = j.untracked()
      c.width(By(fn() { Some(scaled(c, widths[j])) })).padding(Is((16.0, 8.0, 16.0, 8.0))) |> ignore
      c.box(fn(w) {
        w
        .words(Is(of.get(j).unwrap_or("")))
        .words_look(Is(look(weight)))
        .ink(By(fn() { @sf.theme().p.text }))
        // (longer than its column: cut short with an ellipsis, never a glyph cut in half)
        .cuts(Is(true))
        .min_width(Is(Some(0.0)))
        .allow_ellipsis(Is(true))
        |> ignore
      })
      |> ignore
    }, at_once=true)
  }
  // (its number and its cells, scrolled across with every other row: `row` a scroll beside the others)
  let line_of = fn(row : @view.View, across : @view.Scroll, number_of : String, of : Array[String], weight : Int, ground : Bool) {
    row.scrolls(across.beside(), fn(s) {
      s.box(fn(l) {
        l.row(Is(true)) |> ignore
        if ground {
          l.ground(By(fn() { @sf.theme().p.canvas })) |> ignore
        }
        l.box(fn(n) {
          n.width(By(fn() { Some(scaled(n, number)) })).padding(Is((20.0, 8.0, 16.0, 8.0))).lines_up(Is(Some(End))) |> ignore
          n.box(fn(w) {
            w
            .words(Is(number_of))
            .words_look(Is(look(400)))
            .ink(By(fn() { @sf.theme().p.muted }))
            |> ignore
          })
          |> ignore
        })
        |> ignore
        cells(l, of, weight)
      })
      |> ignore
    })
    |> ignore
  }
  let across = @view.Scroll::across()
  let keys = Array::makei(body_n, fn(i) { i })
  parent.scrolls_window(
    @view.Scroll::list(),
    fn() { keys },
    fn(row, i) { line_of(row, across, "\{i + 1}", rows[i + 1], 400, false) },
    est=csv_row_h,
    slop=@ui.touch_slop(),
    bar=@ui.tree_scroll_bar(),
    head=fn(h) {
      h.box(fn(top) { top.height(By(fn() { Some(vw.stage_top_node(desk_table_top, 0.0)) })) |> ignore }) |> ignore
      h.box(fn(row) {
        row.ground(By(fn() { @sf.theme().p.canvas })) |> ignore
        line_of(row, across, "", head, 600, true)
      })
      |> ignore
      h.box(fn(line) { @sf.style_node(line, fn() { @sf.rule_line }) }) |> ignore
    },
    foot=fn(f) {
      if more || cut {
        cut_line_node(f, fn() { pv_fill("android-chat.file.cut.rows", [("n", "\{table_rows}")]) })
      }
      f.box(fn(g) { g.height(Is(Some(csv_foot))) |> ignore }) |> ignore
    },
  )
  |> ignore
}

///|
/// A table's row as it is guessed before it is laid out (its cell's line, 8 over it and under it), its words' line as
/// a share of their size (18 at 13), and what is under its last row.
let csv_row_h : Double = 34.0

///|
let desk_cell_share : Double = 18.0 / 13.0

///|
let csv_foot : Double = 48.0

///|
/// How far under the stage's top and over its foot a Markdown file's notes stand at its side: under the bar every file
/// opened has, as a PDF's pages are.
let md_side_top : Double = desk_page_top

///|
let md_side_foot : Double = 12.0
