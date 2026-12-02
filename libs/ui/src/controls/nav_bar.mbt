// A page's compact bar, the one pushed phone pages (`files_narrow`, `history_node`, `files_page_node`, `service_node`,
// `opened_head_node`, `narrow_shell` new chat) share: a 40pt circular adaptive liquid glass back button
// (`nav_back_circle_node`, matching `narrow_page_node` and `chat_bar_node`) at its start; a centred title (and a line
// under it, `sub`); adaptive liquid glass trailing actions at its end. All three share the same 40pt line at the bar's
// top, with the same `12pt` side inset and `4pt` top pad as `narrow_page_node` so pushed pages never jump horizontally
// or vertically across transitions.

///|
// kept across runs: a value (no field of it changes)
let nav_title_words : @ui.TextStyle = @ui.text_style(size=Title, leading=Font, weight=Semibold, color=Fg, wrap=false)

///|
// kept across runs: a value (no field of it changes)
let nav_sub_words : @ui.TextStyle = @ui.text_style(size=Caption, leading=L4, color=Muted, wrap=false, w=Cut)

///|
/// The compact top bar as nodes in `parent`: a 40pt circular adaptive liquid glass back/dismiss button
/// (`nav_back_circle_node`; omitted when `back()` is empty, with `back()` kept as the `Link` accessible label;
/// `dismiss=true` draws a close `✕` icon for rising modal pages instead of `chevron-left`), `title` centered on the
/// same 40pt line (with optional `sub` below it), 84pt clear of either side, and `trailing` at its end in an adaptive
/// liquid glass pill (when `trailing_pill` is true), on the page's ground below `top` (status bar inset) with
/// `narrow_back_bar_pads` so pushed narrow pages align with `narrow_page_node`.
#callsite(autofill(loc))
pub fn nav_bar_node(
  parent : @view.View,
  back : () -> String,
  title : () -> String,
  on_back : () -> Unit,
  sub? : () -> String = fn() { "" },
  top? : () -> Double = fn() { 0.0 },
  trailing? : (@view.View) -> Unit,
  trailing_shown? : () -> Bool,
  trailing_pill? : Bool = true,
  trailing_pad? : Double = 3.0,
  dismiss? : Bool = false,
  loc~ : SourceLoc,
) -> Unit {
  parent.box(made_for=loc, fn(b) {
    b
    .padding(
      By(fn() {
        let (pad_top, pad_end) = narrow_back_bar_pads(top())
        (nav_bar_x, pad_top, pad_end, nav_bar_foot)
      }),
    )
    .ground(By(fn() { theme().p.bg }))
    |> ignore
    // under the status bar
    b.box(fn(s) { s.height(By(fn() { Some(top()) })) |> ignore }) |> ignore
    b.box(fn(i) {
      i.lines_up(Is(Some(Middle))) |> ignore
      // the title, in the flow: as tall as its line makes the bar
      i.box(fn(col) {
        col
        .padding(Is((nav_title_x, 0.0, nav_title_x, 0.0)))
        .lines_up(Is(Some(Middle)))
        .shrink(Is(1.0))
        .min_width(Is(Some(0.0)))
        .max_width(Is(Some(1.0e9)), within=true)
        |> ignore
        col.box(fn(l) {
          // (no wider than the room between its sides: a long name is cut there, not centred past back and the end)
          l
          .height(Is(Some(nav_line_h)))
          .lies_along(Is(Middle))
          .clips(Is(true))
          .min_width(Is(Some(0.0)))
          .max_width(Is(Some(1.0e9)), within=true)
          |> ignore
          l.box(fn(w) {
            styled_words(w, title, fn() { nav_title_words }).cuts(Is(true)).min_width(Is(Some(0.0))) |> ignore
          })
          |> ignore
        })
        |> ignore
        col.show(fn() { sub() != "" }, fn(s) {
          s.offset(Is((0.0, -4.0))).clips(Is(true)).min_width(Is(Some(0.0))) |> ignore
          styled_words(s, sub, fn() { nav_sub_words }).cuts(Is(true)).min_width(Is(Some(0.0))) |> ignore
        })
      })
      |> ignore
      // back and what is at the end, on the 40pt capsule line at its top
      i.box(fn(e) {
        e.over(Is(true)).row(Is(true)).height(Is(Some(nav_line_h))).lines_up(Is(Some(Middle))) |> ignore
        // (back only where there is somewhere to go: a page with nowhere back, a pane's beside a list, has none, as
        // page_node's Back; a chevron saying nothing would be a press with no name and no way)
        e.show(fn() { back() != "" }, at_once=true, fn(k) { nav_back_circle_node(k, back, on_back, dismiss~) })
        e.box(fn(gap) { gap.grow(Is(1.0)) |> ignore }) |> ignore
        match trailing {
          Some(f) => {
            let draw = fn(t : @view.View) {
              if trailing_pill {
                bar_pill_group_node(t, f, height=nav_line_h, pad=trailing_pad, gap=2.0, adaptive=true) |> ignore
              } else {
                t.row(Is(true)).height(Is(Some(nav_line_h))).lines_up(Is(Some(Middle))) |> ignore
                f(t)
              }
            }
            match trailing_shown {
              Some(shown) => e.show(at_once=true, shown, draw)
              None => draw(e)
            }
          }
          None => ()
        }
      })
      |> ignore
    })
    |> ignore
  })
  |> ignore
}

///|
/// nav_bar_node's room (12 at either end, 4 over, 6 under: matching `narrow_page_node` and `chat_bar_node`'s 40pt
/// circular back bar so pushed narrow pages align pixel-for-pixel across transitions), the title's clear of either
/// side (nav_title_x) and the line back, the title and what is at the end share (40pt matching liquid glass
/// back/trailing capsules).
let nav_bar_x : Double = pg_back_pill_x

///|
let nav_bar_foot : Double = pg_back_foot

///|
let nav_title_x : Double = 84.0

///|
let nav_line_h : Double = pg_back_pill_h
