// The splash, starting or failed, is the window's tree's nodes (app_tree's splash_tree): its words, its lines in the
// middle, and the mark; the ground alone till the splash's second where there is nothing to say at once.

///|
/// A failure said in two lines, the second long enough to wrap in a phone's window.
let failed_words : String = "still.fail's core stopped\nIt could not open the place it keeps its accounts in, so nothing of them was read"

///|
/// The home fixture, failed as `fatal` says (None: not failed), its accounts never read.
fn splash_case(fatal : String?) -> Source {
  let base = fixture("home")
  {
    ..base,
    fatal: fn() { fatal },
    topic_read: fn(name, params) {
      if name == "accounts" {
        { value: None, error: None, version: 0 }
      } else {
        base.topic(name, params).get().snapshot()
      }
    },
  }
}

///|
/// What is drawn at `at` after the start on `platform`: the glyphs (their places and colours) and the shapes.
fn splash_drawn(
  fatal : String?,
  at : Double,
  platform? : Int = 2,
) -> (Array[(Double, Double, Int64)], Array[(Double, Double, Double, Double, Double, Int64)]) {
  new_run()
  let src = splash_case(fatal)
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=390.0, h=800.0, platform~)
  t.run_for(at)
  (t.drawn_glyphs(), t.drawn_shapes())
}

///|
/// Whether the window's tree holds words of the splash's size (the theme's meta) as a node's own.
fn tree_says_meta() -> Bool {
  match @ui.view_tree() {
    Some(tree) => tree.styled().iter().any(fn(s) { s.words && s.size == @sf.theme().t.meta })
    None => false
  }
}

///|
test "failed: the splash's words the window's tree's own, on more than two lines, and the mark, from the first frame" {
  let (glyphs, shapes) = splash_drawn(Some(failed_words), 0.0)
  let own = tree_says_meta()
  let lines = glyphs.map(fn(g) { g.1 }).fold(init=[], fn(ys : Array[Double], y) { if ys.contains(y) { ys } else { ys + [y] } })
  // (each glyph of the words, none of their spaces or line breaks)
  let letters = failed_words.iter().filter(fn(ch) { ch != ' ' && ch != '\n' }).count()
  assert_eq(
    (own, glyphs.length() == letters, shapes.length() > 0, lines.length() > 2),
    (true, true, true, true),
    msg="the tree's \{glyphs.length()} glyphs of \{letters}, \{shapes.length()} shapes; lines \{Repr(lines)}",
  )
}

///|
test "starting: desktop stays ground-only before the splash's second while Android shows the mark immediately" {
  let desk_before = splash_drawn(None, splash_label_ms - 50.0, platform=0)
  let desk_after = splash_drawn(None, splash_label_ms + 50.0, platform=0)
  assert_eq(
    (desk_before.0.length(), desk_before.1.length(), desk_after.0.length(), desk_after.1.length() > 0),
    (0, 0, 0, true),
    msg="desktop before \{desk_before.1.length()} shapes, after \{desk_after.1.length()} shapes",
  )
  let has_mark = fn() {
    @ui.view_tree()
    .unwrap()
    .drawn()
    .iter()
    .any(fn(d) { d.w >= 56.0 && d.w < 390.0 && d.h >= 56.0 && d.alpha == 1.0 })
  }
  let and_before = splash_drawn(None, splash_label_ms - 50.0, platform=2)
  let and_before_mark = and_before.1.length() > 0 || has_mark()
  let and_after = splash_drawn(None, splash_label_ms + 50.0, platform=2)
  let and_after_mark = and_after.1.length() > 0 || has_mark()
  let has_bar = @ui.view_tree().unwrap().drawn().iter().any(fn(d) { d.w == 120.0 })
  assert_eq(
    (and_before.0.length(), and_before_mark, and_after.0.length(), and_after_mark, has_bar),
    (0, true, 0, true, false),
    msg="android before mark=\{and_before_mark}, after mark=\{and_after_mark} (bar=\{has_bar})",
  )
}

///|
test "failed, the window's buttons come into the app's top row and go again: from the first frame after each, a press on its top drags the window as they are there, and not once they are gone" {
  new_run()
  let src = splash_case(Some(failed_words))
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=800.0, platform=0, window_inset=false)
  t.frame()
  // (pressed on the top's middle, nothing of the splash there: whether it would drag, and how many drags it made)
  let pressed = fn() {
    let before = t.window_drags()
    let would = t.drags_window_at(640.0, 12.0)
    t.tap(640.0, 12.0)
    (would, t.window_drags() - before)
  }
  let none = pressed()
  t.set_window_inset(true)
  t.frame()
  let there = pressed()
  t.set_window_inset(false)
  t.frame()
  let gone = pressed()
  assert_eq((none, there, gone), ((false, 0), (true, 1), (false, 0)))
}

///|
test "failed, the window drawn at half its points (its content zoomed out), then as it was: the top row that drags it as tall as the window's buttons' band at each, from the first frame after" {
  new_run()
  let src = splash_case(Some(failed_words))
  let t = @ui.Tester::new(fn(c) { view(c, src) }, tree=app_tree(src), w=1280.0, h=800.0, platform=0, window_inset=true)
  t.frame()
  // (a press 40 down: in the band of 56 the window's 28 points take drawn at half, past the band of 28 as it was)
  let pressed = fn() {
    let before = t.window_drags()
    let would = t.drags_window_at(640.0, 40.0)
    t.tap(640.0, 40.0)
    (would, t.window_drags() - before)
  }
  let whole = pressed()
  @ui.set_window_zoom(0.5)
  t.frame()
  let half = pressed()
  @ui.set_window_zoom(1.0)
  t.frame()
  let again = pressed()
  assert_eq((whole, half, again), ((false, 0), (true, 1), (false, 0)))
}

///|
test "failed and starting past the second: nothing of the splash an old view hosted in the window's tree, the mark its own node's picture" {
  let hosts = fn() {
    match @ui.view_tree() {
      Some(tree) => tree.said_order().filter(fn(n) { n.hosted }).length()
      None => -1
    }
  }
  let _ = splash_drawn(Some(failed_words), 0.0)
  let failed = hosts()
  let _ = splash_drawn(None, splash_label_ms + 50.0)
  assert_eq((failed, hosts()), (0, 0))
}
