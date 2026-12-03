// A PDF's pages zoomed (pdf_stage_node's): laid out as much larger than fitted as the viewer's zoom (Viewer's
// `pdf_zoom`, mbui's @motion.Zoom over the stage) goes to, each row wider than the stage scrolled across with the others
// (Scroll::across, as code's rows are), up and down by the page's list as ever: one finger is the list's or the row's at
// every scale, by their own feel. What zooms is what zooms a picture: two fingers (View::on_pinch), a double tap of a
// finger, the wheel with ⌃ or ⌘ or a trackpad's pinch (Viewer::wheeled), + − 0 (viewer_zoom_key). Each says the zoom from
// its point on the stage: the rows laid out at once at the scale it goes to, the list and the rows scrolled so what was
// under that point is under it there (pdf_zoom_from); a glide drawn on its way there as the zoom has it, the stage drawn
// that much smaller or larger about the point it went from (pdf_zoom_drawn), so a glide lays nothing out as it goes.

///|
/// A PDF's zoom: the stage its own picture (fitted at 1, edge to edge), up to pdf_zoom_most times as large.
fn pdf_zoom() -> @motion.Zoom {
  @motion.Zoom::new(margin=fn(_) { 0.0 }, enlarge=true, min_scale=fn(fit) { fit }, max_scale=fn(fit) {
    fit * pdf_zoom_most
  })
}

///|
/// How much larger than fitted a PDF's pages zoom to at most.
let pdf_zoom_most : Double = 5.0

///|
/// The most pixels a PDF's page is decoded to on its longer side, zoomed: four pages of A4 so about 160 MB, within the
/// pictures' budget (ui's image_budget, 192 MB) with what else shows.
let pdf_page_px_most : Int = 3600

///|
/// How much larger than fitted zoom `z`'s pages are laid out (told as it changes): where a glide goes, else where it is.
fn pdf_laid_scale(z : @motion.Zoom) -> Double {
  z.told()
  if z.gliding {
    z.g_to[0]
  } else {
    z.scale
  }
}

///|
/// How many pixels a PDF's page `w` wide as laid out (points, `ps` pixels a point) is asked at: as drawn fitted;
/// zoomed, as many more, at most pdf_page_px_most.
fn pdf_page_px(w : Double, ps : Double, zoomed : Bool) -> Int {
  let px = (w * ps).ceil().to_int()
  if zoomed && px > pdf_page_px_most {
    pdf_page_px_most
  } else {
    px
  }
}

///|
/// Where a point `y` down from the top of block `first` of a PDF's list lies (`first`, `into`: what the list has in
/// sight, View::scrolls_window's Sight; the point `into + y` down that block's top), its `count` pages `tall(j)` high
/// and `gap` apart: the block it is in, and how far down it (less than 0: in the head, over the first page).
fn pdf_spot(first : Int, y : Double, count : Int, tall : (Int) -> Double, gap : Double) -> (Int, Double) {
  let block = fn(j : Int) { tall(j) + (if j < count - 1 { gap } else { 0.0 }) }
  let mut j = first
  let mut at = y
  while at < 0.0 && j > 0 {
    j -= 1
    at += block(j)
  }
  while j < count - 1 && at >= block(j) {
    at -= block(j)
    j += 1
  }
  (j, at)
}

///|
/// A point `y` down block `j` laid out at the scale its page was `was` tall at, laid out where it is `now` tall: on the
/// page, as far down it as a share of it; in the gap under it or the head over it (neither zoomed), as far from it.
fn pdf_spot_now(y : Double, was : Double, now : Double) -> Double {
  if y < 0.0 {
    y
  } else if y <= was {
    if was > 0.0 {
      y * now / was
    } else {
      0.0
    }
  } else {
    now + (y - was)
  }
}

///|
/// The zoom's glide drawn at `t` (a binding's moment: View::drawn_while): how much larger than laid out the stage is
/// drawn, and how far it is moved, so it grows about `at` (the point its command went from, where it is laid out).
fn pdf_zoom_drawn(z : @motion.Zoom, laid : Double, at : (Double, Double), t : Double) -> (Double, Double, Double) {
  let r = if laid > 0.0 { z.scale_at(t) / laid } else { 1.0 }
  (r, (1.0 - r) * at.0, (1.0 - r) * at.1)
}
