// ＋'s recent photos (recent.mbt latest_photos), as the Android app's RecentPhotosTest checks Attach.kt's `latest`.

///|
let recent_now : Int64 = 1_792_245_000L

///|
fn photo(id : Int64, added : Int64, modified : Int64, taken : Int64) -> @hostapi.GalleryPhoto {
  { id, src: "content://media/external/images/media/\{id}", added, modified, taken, video: false }
}

///|
fn ranked(photos : Array[@hostapi.GalleryPhoto], n? : Int = 30) -> Array[Int64] {
  latest_photos(photos, recent_now, n).map(fn(p) { p.id })
}

///|
test "recent photos: newest first by their times" {
  let now = recent_now
  let photos = [photo(1, now - 3600, now - 3600, -1), photo(2, now - 60, now - 60, now - 60), photo(3, now - 600, -1, -1)]
  assert_eq(ranked(photos), [2L, 3L, 1L])
}

///|
test "recent photos: a time in milliseconds is the seconds it means" {
  // saved a year ago by an app that wrote when in milliseconds: behind a screenshot of a minute ago
  let now = recent_now
  let photos = [photo(1, (now - 31_536_000L) * 1000L, now - 31_536_000L, -1), photo(2, now - 60, now - 60, now - 60)]
  assert_eq(ranked(photos), [2L, 1L])
}

///|
test "recent photos: a time ahead of now is left out" {
  let now = recent_now
  let photos = [photo(1, now + 30L * 86_400L, now - 86_400L * 400L, -1), photo(2, now - 60, -1, -1)]
  assert_eq(ranked(photos), [2L, 1L])
}

///|
test "recent photos: when it came into the gallery ranks it" {
  // taken long ago, put in the gallery a moment ago (synced down): as new as when it came
  let now = recent_now
  let photos = [photo(1, now - 10, now - 10, now - 86_400L * 900L), photo(2, now - 60, now - 60, now - 60)]
  assert_eq(ranked(photos), [1L, 2L])
}

///|
test "recent photos: a picture just saved comes before those whose other times only say they are newer" {
  let now = recent_now
  // a screenshot of an hour ago whose time taken is written in the phone's time zone as if it were UTC (8 hours
  // ahead), an old photo the gallery wrote to a moment ago, a picture another app saved a minute ago
  let shot = photo(1, now - 3600, now - 3600, now + 7L * 3600L)
  let touched = photo(2, now - 86_400L * 400L, now - 5, now - 86_400L * 400L)
  let saved = photo(3, now - 60, now - 60, -1)
  assert_eq(ranked([shot, touched, saved]), [3L, 1L, 2L])
}

///|
test "recent photos: the same time by id, and no more than asked" {
  let now = recent_now
  let photos : Array[@hostapi.GalleryPhoto] = []
  for i in 1..=40 {
    photos.push(photo(i.to_int64(), now - 5, -1, -1))
  }
  photos.push(photo(99, -1, -1, -1))
  let want : Array[Int64] = []
  for i = 40; i >= 11; i = i - 1 {
    want.push(i.to_int64())
  }
  assert_eq(ranked(photos), want)
}

///|
/// The strip over `n` photos of the gallery (all of it read), across a phone, 添加 n 个 under it while some are chosen;
/// the tiles tapped to `tapped`.
fn strip_tester(
  n : Int,
  tapped : Array[Int],
  w? : Double = 430.0,
  access? : @hostapi.GalleryAccess = Whole,
) -> @ui.Tester {
  recent_reset()
  recent.access.set(access)
  for i in 1..=n {
    recent.photos.push(photo(i.to_int64(), recent_now - i.to_int64(), -1, -1))
  }
  let t = @ui.Tester::new(
    fn(c) { c.with_theme(@sf.ui_theme(), fn() { @ui.old_views_here(c) }) },
    tree=fn(root) {
      root.box(fn(v) {
        recent_strip_node(v, fn(i) { tapped.push(i) })
        v.show(fn() { recent.chosen.length() > 0 }, at_once=true, fn(a) { recent_adding_node(a, fn(_) {  }, fn() {  }, false) })
      })
      |> ignore
    },
    // (wide enough for its first tiles whole, the strip on its words' line: recent_in)
    w~,
    platform=2,
  )
  t.draw()
  t
}

///|
/// Where tile `i` of the strip is (0 the camera): its start and top, the row as far in as recent_in has it, a tile 108
/// wide and 8 apart.
fn strip_tile(i : Int) -> (Double, Double) {
  let (side, top) = recent_in(false)
  (side + i.to_double() * recent_step, top)
}

///|
test "recent photos: a tap puts one in alone; its ring chooses it, then a tap anywhere on a tile, numbered in turn" {
  let tapped = []
  let t = strip_tester(4, tapped)
  let src = fn(i : Int) { recent.photos[i - 1].src }
  let corner = attach_block_corner(false)
  let ring_center = recent_mark_in(corner) + recent_mark_side / 2.0
  // none chosen: a tap on a photo is it alone
  let (x1, y1) = strip_tile(1)
  t.tap(x1 + 40.0, y1 + 90.0)
  assert_eq(tapped, [1])
  assert_eq(recent.chosen.length(), 0)
  // its ring in its top end corner chooses it
  let (x2, y2) = strip_tile(2)
  t.tap(x2 + recent_tile_w - ring_center, y2 + ring_center)
  assert_eq(recent.chosen.copy(), [src(2)])
  // some chosen: a tap anywhere on a tile chooses it, or not
  let (x3, y3) = strip_tile(3)
  t.tap(x3 + 40.0, y3 + 90.0)
  assert_eq(recent.chosen.copy(), [src(2), src(3)])
  assert_eq(tapped, [1])
  // each numbered in the order chosen, in its ring
  let ring_at = fn(i : Int) {
    let (x, _) = strip_tile(i)
    x + recent_tile_w - recent_mark_in(corner) - recent_mark_side
  }
  match (t.rect_of("1"), t.rect_of("2")) {
    (Some((a, _, aw, _)), Some((b, _, bw, _))) => {
      assert_true(a >= ring_at(2) && a + aw <= ring_at(2) + recent_mark_side)
      assert_true(b >= ring_at(3) && b + bw <= ring_at(3) + recent_mark_side)
    }
    _ => fail("the chosen are not numbered")
  }
  t.tap(x2 + 40.0, y2 + 90.0)
  assert_eq(recent.chosen.copy(), [src(3)])
  // the camera is still the camera
  let (x0, y0) = strip_tile(0)
  t.tap(x0 + 40.0, y0 + 60.0)
  assert_eq(tapped, [1, 0])
  recent_reset()
}

///|
test "recent photos: 添加 n 个 stands where the tiles under the strip were, while some are chosen" {
  let tapped = []
  let t = strip_tester(3, tapped)
  let corner = attach_block_corner(false)
  let ring_center = recent_mark_in(corner) + recent_mark_side / 2.0
  let (x1, y1) = strip_tile(1)
  t.tap(x1 + recent_tile_w - ring_center, y1 + ring_center)
  let (x2, y2) = strip_tile(2)
  t.tap(x2 + 40.0, y2 + 90.0)
  assert_eq(recent.chosen.length(), 2)
  // under the strip (its tiles as far down as recent_in has them, 12 under), as high as the tiles: pressed, they go and
  // none is chosen
  t.tap(195.0, recent_in(false).1 + recent_tile_h + 12.0 + recent_add_h / 2.0)
  assert_eq(recent.chosen.length(), 0)
  assert_eq(tapped, [])
  recent_reset()
}

///|
/// The strip's tiles where they are drawn now, in its order (0 the camera, 1… the photos, the asking tile last).
fn strip_tiles(t : @ui.Tester) -> Array[(Double, Double, Double, Double)] {
  t.all(Button).filter(fn(b) { b.rect.1 < recent_tile_h }).map(fn(b) { b.rect })
}

///|
/// What a finger's drag across the strip glides for after it is let go, over by then.
let strip_glide_over_ms : Double = 3000.0

///|
/// The strip dragged across from `x0` to `x1` by a finger on its tiles, its glide let run out.
fn strip_dragged(t : @ui.Tester, x0 : Double, x1 : Double) -> Unit {
  let y = recent_in(false).1 + recent_tile_h / 2.0
  t.drag(x0, y, x1, y, steps=20)
  t.run_for(strip_glide_over_ms)
}

///|
/// Whether `r` (start, top, width, height) lies across the screen `w` wide, whole.
fn across_screen(r : (Double, Double, Double, Double), w : Double) -> Bool {
  r.0 >= 0.0 && r.0 + r.2 <= w
}

///|
test "recent photos: across a small screen the strip scrolls to its later photos and its last tile, none cut off" {
  @sf.set_words(@sfbase.fill)
  let w = 380.0
  let tapped = []
  // the camera, 8 photos and 选择更多照片: far wider than the screen
  let t = strip_tester(8, tapped, w~, access=Chosen)
  let src = fn(i : Int) { recent.photos[i - 1].src }
  let corner = attach_block_corner(false)
  let ring_center = recent_mark_in(corner) + recent_mark_side / 2.0
  assert_eq(strip_tiles(t).length(), 10)
  assert_eq(t.audit(), [])
  // dragged on till its 4th and 5th photos are across the screen
  strip_dragged(t, 300.0, 100.0)
  let tiles = strip_tiles(t)
  assert_true(across_screen(tiles[4], w) && across_screen(tiles[5], w))
  assert_eq(t.audit(), [])
  // the 4th, tapped, is it alone
  let (x4, y4, _, _) = tiles[4]
  t.tap(x4 + 40.0, y4 + 90.0)
  assert_eq(tapped, [4])
  // the 5th's ring chooses it, numbered in it, on the screen
  let (x5, y5, _, _) = tiles[5]
  let ring_x = x5 + recent_tile_w - recent_mark_in(corner) - recent_mark_side
  t.tap(x5 + recent_tile_w - ring_center, y5 + ring_center)
  assert_eq(recent.chosen.copy(), [src(5)])
  match t.rect_of("1") {
    Some((a, _, aw, _) as r) => {
      assert_true(a >= ring_x && a + aw <= ring_x + recent_mark_side)
      assert_true(across_screen(r, w))
    }
    None => fail("the chosen is not numbered")
  }
  assert_eq(t.audit(), [])
  // dragged on to its end: 选择更多照片 on the screen, its words drawn there, and pressed
  strip_dragged(t, 360.0, 20.0)
  strip_dragged(t, 360.0, 20.0)
  let more = strip_tiles(t)[9]
  assert_true(across_screen(more, w))
  match t.rect_of(@sf.t("android-chat.attach.recent.more")) {
    Some(r) => assert_true(across_screen(r, w))
    None => fail("选择更多照片 is not drawn")
  }
  assert_eq(t.audit(), [])
  let (xm, ym, mw, mh) = more
  t.tap(xm + mw / 2.0, ym + mh / 2.0)
  assert_true(tapped.contains(-1))
  recent_reset()
}

///|
test "recent photos: with none to show, a small screen's strip is the camera and 显示最近照片" {
  @sf.set_words(@sfbase.fill)
  let w = 380.0
  let tapped = []
  let t = strip_tester(0, tapped, w~, access=Refused)
  let tiles = strip_tiles(t)
  assert_eq(tiles.length(), 2)
  assert_true(across_screen(tiles[0], w) && across_screen(tiles[1], w))
  match t.rect_of(@sf.t("android-chat.attach.recent.allow")) {
    Some(r) => assert_true(across_screen(r, w))
    None => fail("显示最近照片 is not drawn")
  }
  assert_eq(t.audit(), [])
  let (x, y, tw, th) = tiles[1]
  t.tap(x + tw / 2.0, y + th / 2.0)
  assert_eq(tapped, [-1])
  recent_reset()
}

///|
test "recent photos: the floating strip decodes a tall screenshot whole (image_px_most, cut from its top), others as high as drawn" {
  recent_reset()
  recent.access.set(Whole)
  let tall : @hostapi.GalleryPhoto = { ..photo(1, recent_now - 1, -1, -1), src: "tall.png" }
  let wide : @hostapi.GalleryPhoto = { ..photo(2, recent_now - 2, -1, -1), src: "wide.png" }
  let clip : @hostapi.GalleryPhoto = { ..photo(3, recent_now - 3, -1, -1), src: "clip.png", video: true }
  let t = @ui.Tester::new(
    fn(c) { c.with_theme(@sf.ui_theme(), fn() { @ui.old_views_here(c) }) },
    tree=fn(root) { root.box(fn(v) { recent_floating_strip_node(v, fn(_) {  }, fn() { 0.0 }) }) |> ignore },
    w=390.0,
    platform=2,
  )
  t.add_image("tall.png", 1179, 2556)
  t.add_image("wide.png", 1600, 1200)
  t.add_image("clip.png", 1170, 2535)
  // (read once the host has them)
  recent.photos.replace([tall, wide, clip])
  t.draw()
  t.run_for(@ui.move_most_ms)
  let asked = fn(src : String) {
    let sizes = t.image_loads().filter(fn(l) { l.0 == src }).map(fn(l) { l.1 })
    sizes[sizes.length() - 1]
  }
  // the tall one cut from its top (tile_start_crop) and so let decode up to image_px_most: as long as it is drawn,
  // its whole width across the tile (104 × 2 pixels wide, 2556 / 1179 of that long), not cut to the tile's height
  let tile_px = (recent_floating_h * 2.0).ceil().to_int()
  assert_true(tile_start_crop("tall.png") is Some(_))
  assert_true(asked("tall.png") >= (recent_floating_w * 2.0 * 2556.0 / 1179.0).to_int(), msg="\{Repr(t.image_loads())}")
  // the others as high as the tile is drawn (a video's still stays centred)
  assert_eq(asked("wide.png"), tile_px)
  assert_eq(asked("clip.png"), tile_px)
  // each photo with no scrim under it: its soft shadow outside it
  let shadows = fn(blur : Double) {
    t.drawn_instances().filter(fn(a) { a.length() > 13 && a[5] == 2.0 && a[12] == 1.0 && a[7] == blur }).length()
  }
  assert_eq(shadows(recent_floating_shadow.0), 3, msg=t.drawn_instances_text())
  assert_eq(t.audit(), [])
  recent_reset()
}
