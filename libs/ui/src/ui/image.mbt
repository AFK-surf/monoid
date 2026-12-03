// Images: decoded by the host to the size they are shown at (rounded up to
// a power of two, so a few sizes serve every layout), kept while used and
// dropped least recently used first once they take more than the budget.

///|
#derive(Eq, Debug)
pub(all) enum Fit {
  /// fills the box, cropping what sticks out
  FitCover
  /// fills the box, placing the vertical crop at 0 (top) to 1 (bottom), centred across
  FitCoverAt(Double)
  /// fills the box, placing the crop across at 0 (left) to 1 (right) and down at 0 (top) to 1 (bottom): only the side
  /// that is cut is moved by its own, so (0, 0) shows a picture from its start whichever way it is cut
  FitCoverFrom(Double, Double)
  /// shows all of it inside the box
  FitContain
  /// stretched to the box
  FitFill
}

///|
priv struct ImageEntry {
  id : Int
  mut px : Int // the long side it was asked for (0: drawn again since, shown only until that drawing is ready)
  mut state : Int // 0 decoding, 1 ready, -1 failed
  mut w : Double
  mut h : Double
  mut ow : Double
  mut oh : Double
  mut used : Int // the frame it was last drawn
  mut ready_at : Double
  // a sharper decode of a picture already shown (a smaller one was ready when this was asked for): that one's ready_at,
  // its fade gone on with as this takes its place, not started again from nothing
  follows : Double?
  // its fade in (image_fade_ms from ready_at), told once as it is first drawn fading (Ctx::moving)
  mover : Mover
  mut fade_told : Bool
}

///|
/// An image fading in is at rest image_fade_ms after it was ready.
fn ImageEntry::rest_at(self : ImageEntry, now : Double, frame : Int) -> Double {
  ignore(now)
  ignore(frame)
  self.ready_at + image_fade_ms
}

///|
/// What moves, as Ctx::moving is told it (Moving).
fn ImageEntry::as_moving(self : ImageEntry) -> Moving {
  Moving::new(fn(now, frame) { self.rest_at(now, frame) })
}

///|
/// Decodes by source, smallest first.
let image_cache : Map[String, Array[ImageEntry]] = Map([])

///|
// kept across runs: each decode in image_cache by its host's number, and its source (a host numbers each anew, never one
// let go of again), gone with it (image_dropped, Tester's reset)
let image_by_id : Map[Int, (String, ImageEntry)] = Map([])

///|
// kept across runs: the bytes of the ready decodes in image_cache (each w·h·4 as it is ready, image_dropped's taken off):
// what Ctx::trim_images holds to its budget, told as they change, not added up each frame (Tester's reset)
let image_bytes : Ref[Double] = Ref(0.0)

///|
/// Decode `e` of `src` put in image_cache: known by its number, its bytes counted where it is ready already (else as
/// it comes to be, ImageEntry::poll).
fn image_added(src : String, e : ImageEntry) -> Unit {
  image_by_id[e.id] = (src, e)
  if e.state == 1 {
    image_bytes.val = image_bytes.val + e.w * e.h * 4.0
  }
}

///|
/// Decode `e` let go of from image_cache (its host's freed by what lets it go): its number and its bytes with it.
fn image_dropped(e : ImageEntry) -> Unit {
  match image_by_id.get(e.id) {
    Some((_, x)) if physical_equal(x, e) => image_by_id.remove(e.id)
    _ => ()
  }
  image_bytes.val = image_bytes.val - e.w * e.h * 4.0
}

///|
/// Whether a named picture's current decodes are ready, still coming, or failed. An exact source wins over a suffix
/// or prefix; an incomplete name matching more than one picture is an error, not whichever the map happens to visit.
/// Old decodes with px=0 only stand in while a replacement is drawn and do not make the replacement ready.
fn named_image_state(name : String) -> (Int, Array[String]) {
  let named = []
  if image_cache.contains(name) {
    named.push(name)
  } else {
    for src, _ in image_cache {
      if src.has_prefix(name) || src.has_suffix(name) {
        named.push(src)
      }
    }
  }
  if named.length() > 1 {
    named.sort()
    return (-2, named)
  }
  if named.is_empty() {
    return (0, named)
  }
  let mut pending = false
  let mut failed = false
  let mut ready = false
  for e in image_cache[named[0]] {
    if e.px > 0 {
      if e.state == 0 {
        pending = true
      } else if e.state < 0 {
        failed = true
      } else {
        ready = true
      }
    }
  }
  (if pending { 0 } else if failed { -1 } else if ready { 1 } else { 0 }, named)
}

///|
/// Encoded images the app handed over (thumbnails from the core, say), by
/// the key views show them by.
let image_data : Map[String, Bytes] = Map([])

///|
/// A vector picture's own renderer when the code that supplies the picture has one, by its source.
let image_vector_drawers : Map[String, (Bytes, Int) -> (Int, Int, FixedArray[Byte])?] = Map([])

///|
/// Decoded bytes kept before unused images are dropped.
let image_budget : Double = 192.0 * 1024.0 * 1024.0

///|
// kept across runs: scratch the host writes into before each read, read at once: nothing is carried in it
let image_info_out : FixedArray[Double] = FixedArray::make(4, 0.0)

///|
/// Hands over an encoded image (JPEG, PNG, HEIC, WebP…) to show as `key`.
pub fn Ctx::image_bytes(self : Ctx, key : String, data : Bytes) -> Unit {
  ignore(self)
  add_image(key, data)
}

///|
/// Hands over an encoded image to show as `key`, from outside a frame (a
/// core call's answer). Keys starting `mem:` show nothing until given.
pub fn add_image(key : String, data : Bytes) -> Unit {
  let changed = image_bytes_changed(key, data)
  // Fast path: identical bytes already registered under `key` (SVG drawers set `changed = true`, `forget_image` clears
  // both maps; only test-only global budget tweaks between identical `add_image` calls would skip reclassification).
  if !changed && (moving_images.contains(key) || image_data.contains(key)) {
    image_bytes_here(key)
    return
  }
  image_vector_drawers.remove(key)
  // (a GIF handed over as it before: its frames let go of)
  moving_forget(key)
  // a GIF that moves: its frames each a picture (gif.mbt)
  if !add_gif(key, data) {
    image_data[key] = data
  }
  image_bytes_here(key)
  if changed {
    image_cache_renew(key)
  }
}

///|
/// Whether `data` handed over as `key` (add_image, Ctx::image_bytes) changes what it shows: other bytes than those it
/// was handed before (the same ones, as an old view hands them over each frame, are not decoded again), a vector
/// renderer of its own let go of, or a picture decoded from elsewhere by that name before (a file, a URL).
fn image_bytes_changed(key : String, data : Bytes) -> Bool {
  if image_vector_drawers.contains(key) {
    return true
  }
  // (a GIF that moves: the bytes it was made from; its first frame's PNG in image_data is made anew each time)
  let prev = match moving_images.get(key) {
    Some(m) => Some(m.data)
    None => image_data.get(key)
  }
  match prev {
    Some(old) => !(physical_equal(old, data) || old == data)
    None => image_cache.contains(key)
  }
}

///|
/// The decodes of `key` made from what it showed before let go of, as other bytes are handed over for it: one still
/// coming or failed at once, one ready kept only to stand in (px 0, as redraw_vector_pictures has it) until a decode of
/// the new bytes is ready (image_done lets it go then), so no frame shows nothing between them; what was read back of
/// its pixels with them. Its decodes' state told, so what draws it asks for a decode of the new bytes.
fn image_cache_renew(key : String) -> Unit {
  vector_parsed_remove(key)
  pixels_forget(key)
  match image_cache.get(key) {
    Some(list) => {
      for e in list {
        if e.state != 1 {
          h_image_free(e.id)
          image_dropped(e)
        }
      }
      list.retain(fn(e) { e.state == 1 })
      for e in list {
        e.px = 0
      }
      if list.is_empty() {
        image_cache.remove(key)
      }
    }
    None => ()
  }
  @signals.start_batch()
  let said = image_said(key)
  said.bytes.set(true)
  said.decodes.set(said.decodes.untracked() + 1)
  sizes_told(key, said)
  @signals.end_batch()
}

///|
/// Hands over a vector picture with the renderer that belongs to it. Other pictures continue to use the app's
/// renderer; if this renderer declines the bytes, the app's gets the same chance as for any other picture.
pub fn add_vector_image(
  key : String,
  data : Bytes,
  draw : (Bytes, Int) -> (Int, Int, FixedArray[Byte])?,
) -> Unit {
  // (decoded before: drawn again, its renderer or its bytes others now)
  let changed = image_cache.contains(key)
  // (a GIF handed over as it before: its frames let go of, gif.mbt)
  moving_forget(key)
  image_data[key] = data
  image_vector_drawers[key] = draw
  image_bytes_here(key)
  if changed {
    image_cache_renew(key)
  }
}

///|
/// Encodes a premultiplied sRGB RGBA8888 pixel buffer into the `MBRAWPRE` binary wire format:
/// 8-byte ASCII magic `"MBRAWPRE"`, LE uint32 `w`, LE uint32 `h`, followed by `w * h * 4` tight top-down bytes.
/// Returns `None` if dimensions are out of `1..=16384` or `premul_rgba` is too short.
pub fn raw_premul_of(w : Int, h : Int, premul_rgba : FixedArray[Byte]) -> Bytes? {
  if w <= 0 || h <= 0 || w > 16384 || h > 16384 {
    return None
  }
  let n64 = w.to_int64() * h.to_int64() * 4L
  if n64 > premul_rgba.length().to_int64() {
    return None
  }
  let n = n64.to_int()
  let out = FixedArray::make(16 + n, b'\x00')
  out[0] = b'M'
  out[1] = b'B'
  out[2] = b'R'
  out[3] = b'A'
  out[4] = b'W'
  out[5] = b'P'
  out[6] = b'R'
  out[7] = b'E'
  out[8] = (w & 0xFF).to_byte()
  out[9] = ((w >> 8) & 0xFF).to_byte()
  out[10] = ((w >> 16) & 0xFF).to_byte()
  out[11] = ((w >> 24) & 0xFF).to_byte()
  out[12] = (h & 0xFF).to_byte()
  out[13] = ((h >> 8) & 0xFF).to_byte()
  out[14] = ((h >> 16) & 0xFF).to_byte()
  out[15] = ((h >> 24) & 0xFF).to_byte()
  premul_rgba.blit_to(out, len=n, dst_offset=16)
  // `out` is freshly allocated and never mutated after this point, so zero-copy reinterpret avoids a second
  // full-buffer allocation and memcpy on wasm-gc/js (where Bytes::from_array lacks unique-ref copy elision) while
  // matching native's zero-copy elision.
  Some(out.unsafe_reinterpret_as_bytes())
}

///|
priv enum VectorPictures {
  VecNone
  VecStraight((Bytes, Int) -> (Int, Int, FixedArray[Byte])?)
  VecPremul((Bytes, Int) -> (Int, Int, FixedArray[Byte])?)
  VecParsedPremul((Bytes) -> ((Int) -> (Int, Int, FixedArray[Byte])?)?)
}

///|
// kept across runs: set once as the app starts (its main), what draws vector pictures for every run after
let vector_pictures : Ref[VectorPictures] = Ref(VecNone)

///|
let vector_parsed_max_entries : Int = 4

///|
let vector_parsed_max_bytes : Int = 512 * 1024

///|
// kept across runs: bounded LRU of parsed vector documents (<= 4 entries, <= 512 KB input), cleared on Tester reset
let vector_parsed_cache : Map[String, (Bytes, (Int) -> (Int, Int, FixedArray[Byte])?)] = Map([])

///|
// kept across runs: LRU key order for vector_parsed_cache (most recently used at end), shrunk on eviction/clear
let vector_parsed_order : Ref[Array[String]] = Ref([])

///|
fn vector_parsed_remove(key : String) -> Unit {
  if vector_parsed_cache.contains(key) {
    vector_parsed_cache.remove(key)
    for i in 0..<vector_parsed_order.val.length() {
      if vector_parsed_order.val[i] == key {
        vector_parsed_order.val.remove(i) |> ignore
        break
      }
    }
  }
}

///|
fn vector_parsed_clear() -> Unit {
  vector_parsed_cache.clear()
  vector_parsed_order.val = []
}

///|
fn vector_parsed_touch(key : String) -> Unit {
  let n = vector_parsed_order.val.length()
  if n > 0 && vector_parsed_order.val[n - 1] == key {
    return
  }
  for i in 0..<n {
    if vector_parsed_order.val[i] == key {
      vector_parsed_order.val.remove(i) |> ignore
      break
    }
  }
  vector_parsed_order.val.push(key)
}

///|
fn vector_parsed_lookup(src : String, data : Bytes) -> ((Int) -> (Int, Int, FixedArray[Byte])?)? {
  match vector_parsed_cache.get(src) {
    Some((cached_bytes, draw)) if physical_equal(cached_bytes, data) => {
      vector_parsed_touch(src)
      return Some(draw)
    }
    _ => ()
  }
  // Reuse parsed SVG documents across distinct `mem:` keys holding identical bytes (e.g. Chat tile -> Viewer).
  // Cache has at most `vector_parsed_max_entries` (4) entries and is cleared on `redraw_vector_pictures()`.
  let mut hit : ((Int) -> (Int, Int, FixedArray[Byte])?)? = None
  for k, v in vector_parsed_cache {
    let (cached_bytes, draw) = v
    if physical_equal(cached_bytes, data) || (cached_bytes.length() == data.length() && cached_bytes == data) {
      vector_parsed_touch(k)
      hit = Some(draw)
      break
    }
  }
  match hit {
    Some(draw) => {
      // Register `src -> (data, draw)` so subsequent bucket upgrades on `src` hit O(1) physical_equal instead of
      // re-scanning up to 4 × 512 KB entries, and any stale entry previously under `src` is replaced immediately.
      vector_parsed_insert(src, data, draw)
      Some(draw)
    }
    None => None
  }
}

///|
fn vector_parsed_insert(key : String, data : Bytes, draw : (Int) -> (Int, Int, FixedArray[Byte])?) -> Unit {
  if data.length() > vector_parsed_max_bytes {
    return
  }
  if vector_parsed_cache.contains(key) {
    vector_parsed_cache[key] = (data, draw)
    vector_parsed_touch(key)
    return
  }
  while vector_parsed_order.val.length() >= vector_parsed_max_entries {
    let oldest = vector_parsed_order.val.remove(0)
    vector_parsed_cache.remove(oldest)
  }
  vector_parsed_cache[key] = (data, draw)
  vector_parsed_order.val.push(key)
}

///|
/// Sets what draws vector pictures (SVG) handed over as bytes (`add_image`, `Ctx::image_bytes`) as straight RGBA.
pub fn set_vector_pictures(draw : (Bytes, Int) -> (Int, Int, FixedArray[Byte])?) -> Unit {
  vector_parsed_clear()
  vector_pictures.val = VecStraight(draw)
}

///|
/// Sets what draws vector pictures (SVG) handed over as bytes as premultiplied RGBA (`MBRAWPRE` fast path).
pub fn set_vector_pictures_premul(draw : (Bytes, Int) -> (Int, Int, FixedArray[Byte])?) -> Unit {
  vector_parsed_clear()
  vector_pictures.val = VecPremul(draw)
}

///|
/// Sets what parses vector pictures (SVG) handed over as bytes into a reusable premultiplied rasterizer
/// (cached in a bounded LRU across bucket upgrades, encoded via `MBRAWPRE`).
pub fn set_vector_pictures_parsed(parse : (Bytes) -> ((Int) -> (Int, Int, FixedArray[Byte])?)?) -> Unit {
  vector_parsed_clear()
  vector_pictures.val = VecParsedPremul(parse)
}

///|
/// An encoded picture as the host decodes it: a vector one drawn here at `px` on its longer side (PNG for straight-alpha
/// drawers, `MBRAWPRE` for premultiplied drawers).
fn host_bytes(src : String, data : Bytes, px : Int) -> Bytes {
  if looks_like_svg(data) {
    match image_vector_drawers.get(src) {
      Some(draw) => {
        let t0 = @hostapi.work_began()
        match draw(data, px) {
          Some((w, h, rgba)) => {
            let out = png_of(w, h, rgba)
            if t0 >= 0.0 {
              @hostapi.work_took("svg raster", @hostapi.work_began() - t0)
            }
            return out
          }
          None => ()
        }
      }
      None => ()
    }
    match vector_pictures.val {
      VecParsedPremul(parse) => {
        let t0 = @hostapi.work_began()
        let draw_opt = match vector_parsed_lookup(src, data) {
          Some(draw) => Some(draw)
          None =>
            match parse(data) {
              Some(draw) => {
                vector_parsed_insert(src, data, draw)
                Some(draw)
              }
              None => None
            }
        }
        match draw_opt {
          Some(draw) =>
            match draw(px) {
              Some((w, h, premul)) =>
                match raw_premul_of(w, h, premul) {
                  Some(out) => {
                    if t0 >= 0.0 {
                      @hostapi.work_took("svg raster", @hostapi.work_began() - t0)
                    }
                    return out
                  }
                  None => ()
                }
              None => ()
            }
          None => ()
        }
      }
      VecPremul(draw) => {
        let t0 = @hostapi.work_began()
        match draw(data, px) {
          Some((w, h, premul)) =>
            match raw_premul_of(w, h, premul) {
              Some(out) => {
                if t0 >= 0.0 {
                  @hostapi.work_took("svg raster", @hostapi.work_began() - t0)
                }
                return out
              }
              None => ()
            }
          None => ()
        }
      }
      VecStraight(draw) => {
        let t0 = @hostapi.work_began()
        match draw(data, px) {
          Some((w, h, rgba)) => {
            let out = png_of(w, h, rgba)
            if t0 >= 0.0 {
              @hostapi.work_took("svg raster", @hostapi.work_began() - t0)
            }
            return out
          }
          None => ()
        }
      }
      VecNone => ()
    }
  }
  data
}

///|
/// Draws the vector pictures handed over again, as what draws them can draw more of them now (a font it lacked come):
/// each shown as it was until its new drawing is ready (followed on from, not faded in again).
pub fn redraw_vector_pictures() -> Unit {
  vector_parsed_clear()
  @signals.start_batch()
  for src, d in image_data {
    guard looks_like_svg(d) else { continue }
    pixels_forget(src)
    match image_cache.get(src) {
      Some(list) => {
        for e in list {
          if e.state == -1 {
            h_image_free(e.id)
            image_dropped(e)
          }
        }
        list.retain(fn(e) { e.state != -1 })
        for e in list {
          e.px = 0
        }
      }
      None => ()
    }
    let said = image_said(src)
    said.decodes.set(said.decodes.untracked() + 1)
    sizes_told(src, said)
  }
  @signals.end_batch()
}

///|
/// An `<svg` near the start of the bytes, or gzip's magic (an .svgz).
fn looks_like_svg(data : Bytes) -> Bool {
  if data.length() >= 2 && data[0] == b'\x1F' && data[1] == b'\x8B' {
    return true
  }
  let n = if data.length() < 1024 { data.length() } else { 1024 }
  for i in 0..<(n - 3) {
    if data[i] == b'<' && data[i + 1] == b's' && data[i + 2] == b'v' && data[i + 3] == b'g' {
      return true
    }
  }
  false
}

///|
/// Whether an image was handed over as `key` (add_image, Ctx::image_bytes): what one made from its key needs make only
/// once (a Tester starts without any).
pub fn has_image(key : String) -> Bool {
  image_data.contains(key)
}

///|
fn bucket(px : Double) -> Int {
  let mut b = 64
  while b.to_double() < px && b < 8192 {
    b = b * 2
  }
  b
}

///|
fn ImageEntry::poll(self : ImageEntry, now : Double) -> Unit {
  if self.state == 0 {
    let st = h_image_info(self.id, image_info_out)
    if st == 1 {
      self.w = image_info_out[0]
      self.h = image_info_out[1]
      image_bytes.val = image_bytes.val + self.w * self.h * 4.0
      self.ow = image_info_out[2]
      self.oh = image_info_out[3]
      self.ready_at = self.follows.unwrap_or(now)
    }
    self.state = st
  }
}

///|
/// The decode of `src` to show at `px` pixels on the long side: the one
/// of that bucket once ready, else, while it decodes (started here if
/// none at least that big is coming), the smallest ready one bigger than
/// it, or the biggest ready one smaller. (A much bigger decode is not kept to draw small: the
/// GPU's bilinear sample of a texture without mipmaps, shrunk several
/// times over, is jagged.)
fn Ctx::image_for(self : Ctx, src : String, px : Double) -> ImageEntry? {
  image_entry_for(src, px, self.frame_no, self.clock)
}

///|
/// Ctx::image_for's decode of `src` at `px`, by whoever asks: what asks it marked as using it as of frame `used`, a
/// decode it starts done as of `at` where the host has it done at once (the moment it was asked: a build's clock, a
/// node's moment).
fn image_entry_for(src : String, px : Double, used : Int, at : Double) -> ImageEntry? {
  image_entry_for_opts(src, px, used, at, track=true)
}

///|
/// Starts or refreshes a decode of `src` at `px` without subscribing to its decode signal (used to pre-decode the next
/// animated GIF frame so its background completion does not trigger a spurious mid-turn repaint).
fn Ctx::image_prefetch(self : Ctx, src : String, px : Double) -> Unit {
  image_entry_for_opts(src, px, self.frame_no, self.clock, track=false) |> ignore
}

///|
/// Read-only check for an already-ready decode of `src` in `image_cache`: never starts a host decode and never
/// subscribes to `image_decodes_read`, touching `e.used` only when a ready stand-in entry is found.
fn Ctx::image_ready_cached(self : Ctx, src : String, px : Double) -> Bool {
  match image_cache.get(src) {
    Some(list) => {
      let want = bucket(px)
      let mut good : ImageEntry? = None
      let mut bigger : ImageEntry? = None
      let mut smaller : ImageEntry? = None
      for e in list {
        if e.state == 1 {
          if e.px == want {
            good = Some(e)
            break
          } else if e.px > want {
            if bigger is None {
              bigger = Some(e)
            }
          } else {
            smaller = Some(e)
          }
        }
      }
      let r = if good is Some(_) { good } else if bigger is Some(_) { bigger } else { smaller }
      match r {
        Some(e) => {
          e.used = self.frame_no
          built_used(fn() { e.used = g().frame_no })
          true
        }
        None => false
      }
    }
    None => false
  }
}

///|
fn image_entry_for_opts(src : String, px : Double, used : Int, at : Double, track~ : Bool) -> ImageEntry? {
  // (followed: which of its decodes is ready changes as the host says one is, or failed)
  if track {
    image_decodes_read(src)
  }
  // bytes still on their way: nothing to load yet
  if src.has_prefix("mem:") && !image_data.contains(src) {
    return None
  }
  let want = bucket(px)
  let list = match image_cache.get(src) {
    Some(l) => l
    None => {
      let l = []
      image_cache[src] = l
      l
    }
  }
  let mut good : ImageEntry? = None
  let mut bigger : ImageEntry? = None
  let mut smaller : ImageEntry? = None
  let mut pending = false
  let mut failed = false
  // (a decode is ready, or failed, as the host's word that it is says, at that word's moment: image_decoded; never as a
  // frame happens to look)
  for e in list {
    if e.state == -1 {
      failed = true
      continue
    }
    if e.state == 0 {
      // (one coming at least as big: waited for, as it will be drawn from (once ready, it stands in while one of this
      // size decodes))
      if e.px >= want {
        pending = true
      }
    } else if e.px == want {
      good = Some(e)
    } else if e.px > want {
      if bigger is None {
        bigger = Some(e)
      }
    } else {
      smaller = Some(e)
    }
  }
  let fallback = if bigger is Some(_) { bigger } else { smaller }
  if good is None && !pending && !failed {
    let id = match image_data.get(src) {
      Some(d) => h_image_load_bytes(host_bytes(src, d, want), want, src)
      None =>
        if src.has_prefix("pdf:") {
          pdf_page_load(src, want)
        } else {
          h_image_load(src, want)
        }
    }
    let e = {
      id,
      px: want,
      state: 0,
      w: 0.0,
      h: 0.0,
      ow: 0.0,
      oh: 0.0,
      used,
      ready_at: 0.0,
      follows: fallback.map(fn(f) { f.ready_at }),
      mover: Mover::new(),
      fade_told: false,
    }
    // smallest first
    let mut k = 0
    while k < list.length() && list[k].px < want {
      k = k + 1
    }
    list.insert(k, e)
    image_added(src, e)
    // (done at once, as the host decoded it, or failed, while asked: so at the moment it was asked, this build's, said
    // as a word of the host's that it is done is, image_decoded)
    image_done(src, e, at)
    if e.state == 1 {
      good = Some(e)
    }
  }
  let r = if good is Some(_) { good } else { fallback }
  match r {
    Some(e) => {
      e.used = used
      built_used(fn() { e.used = g().frame_no })
    }
    None => ()
  }
  r
}

///|
/// Whether a decode of the image at `src` is ready, of any size (what Ctx::image_ready finds once one is asked: that
/// size's, or one standing in for it), followed as the host's word on its decodes comes (image_decoded), asking for
/// none: what waits for a picture a build asked for reads it so, between frames.
pub fn image_any_ready(src : String) -> Bool {
  image_decodes_read(src)
  match image_cache.get(src) {
    Some(list) => list.iter().any(fn(e) { e.state == 1 })
    None => false
  }
}

///|
/// Whether the image at `src` is still coming at `px` on its long side (its bytes on their way, or a decode of it that
/// large not ready yet and not failed): a shot waits for it (shot.mbt).
fn image_awaited(src : String, px : Double) -> Bool {
  image_decodes_read(src)
  if src.has_prefix("mem:") && !image_data.contains(src) {
    return true
  }
  let want = bucket(px)
  match image_cache.get(src) {
    Some(list) => {
      let mut coming = false
      for e in list {
        if e.state == 1 && e.px == want {
          return false
        }
        if e.state == 0 && e.px >= want {
          coming = true
        }
      }
      coming
    }
    None => false
  }
}

///|
/// The original's size in pixels, once any decode of it is ready.
fn image_size(src : String) -> (Double, Double)? {
  // (followed, by this picture alone: what reads its size worked out again as it is first known or changes, read
  // only: image_decoded)
  image_said(src).size.get()
}

///|
/// How many pixels on its long side `src` is decoded at to be shown in a box `bw` × `bh` at `fit`: the box's long
/// side, unless the picture covers the box and its proportions are known: then its own long side as it is drawn,
/// cropped. (A wide screenshot covering a square tile is as tall as the tile and several times as wide: decoded at the
/// tile's side it would be stretched several times over, blurred.)
fn Ctx::image_px(self : Ctx, src : String, bw : Double, bh : Double, fit : Fit) -> Double {
  match (fit, image_size(src)) {
    (FitCover | FitCoverAt(_) | FitCoverFrom(_, _), Some((ow, oh))) if ow > 0.0 && oh > 0.0 && bw > 0.0 && bh > 0.0 =>
      dmax(ow, oh) * dmax(bw / ow, bh / oh) * self.scale
    _ => dmax(bw, bh) * self.scale
  }
}

///|
/// Drops images not drawn this frame, least recently drawn first, until
/// what is kept fits `budget`.
fn Ctx::trim_images_to(self : Ctx, budget : Double) -> Unit {
  images_said_trim()
  // (the frames of GIFs that move made past their first, by their own budget: gif.mbt)
  trim_gif_frames(self.frame_no, budget=if budget == 0.0 { 0 } else { gif_frames_budget.val })
  let mut total = image_bytes.val
  if total <= budget {
    return
  }
  let all : Array[(String, ImageEntry)] = []
  for src, list in image_cache {
    for e in list {
      if e.used < self.frame_no && e.state != 0 {
        all.push((src, e))
      }
    }
  }
  all.sort_by(fn(a, b) { a.1.used.compare(b.1.used) })
  for item in all {
    if total <= budget {
      break
    }
    let (src, e) = item
    total = total - e.w * e.h * 4.0
    h_image_free(e.id)
    image_dropped(e)
    match image_cache.get(src) {
      Some(list) => {
        list.retain(fn(x) { x.id != e.id })
        if list.length() == 0 {
          image_cache.remove(src)
          image_forget(src)
        }
      }
      None => ()
    }
  }
}

///|
/// Drops images not drawn this frame, least recently drawn first, until
/// what is kept fits the budget.
fn Ctx::trim_images(self : Ctx) -> Unit {
  self.trim_images_to(image_budget)
}

///|
/// Drops all decoded images and animated GIF frames not used in the current frame (memory warning / background entry),
/// preserving everything currently shown on screen.
fn Ctx::trim_images_pressure(self : Ctx) -> Unit {
  if self.frame_no <= 0 {
    return
  }
  self.trim_images_to(0.0)
}

///|
/// An image from `src` (a file path, an http(s) URL, or a key given to
/// image_bytes). With one side Auto it keeps the image's proportions
/// (until the image is known that side is 0); `bg` shows until it has
/// loaded, and it fades in. With `matte`, the image is composited over `bg` before either is cut to its rounded edge;
/// the background remains in any part the image does not fill (as around a letterboxed video).
pub fn Ctx::image(
  self : Ctx,
  src : String,
  w? : Size = Auto,
  h? : Size = Auto,
  fit? : Fit = FitCover,
  radius? : Double = 0.0,
  bg? : Int64 = 0xE5E5EAFFL,
  fade? : Bool = true,
  still? : Bool = false,
  matte? : Bool = false,
) -> Int {
  let i = self.alloc_part(kind_image, true, false)
  let n = self.nodes[i]
  n.fade = fade
  n.matte = matte
  // a GIF that moves held at its first frame (gif.mbt)
  n.still = still
  // (its frame is picked as it is painted, after the build: what is built kept as it was drawn (a part, a list's row)
  // reads here when its next frame comes, so it is built again then and moves with nothing else changing)
  match moving_images.get(src) {
    Some(m) if !still && part_building() => ignore(self.loop_at(m.ends[m.ends.length() - 1], m.ends))
    _ => ()
  }
  n.text = src
  n.w = w
  n.h = h
  n.fit = fit
  n.radius = radius
  n.bg = bg
  i
}

///|
/// Whether `src` is decoded, ready to show `px` pixels on its long side (its decode started here where it is not): a
/// picture put in another's place keeps that one until this is, with no frame of nothing between.
pub fn Ctx::image_ready(self : Ctx, src : String, px : Double) -> Bool {
  match self.image_for(src, px) {
    Some(e) => e.state == 1
    None => false
  }
}

///|
/// Its size in the layout: proportional when one side is free.
fn image_leaf_size(
  n : Node,
  w : Double,
  wm : @flex.MeasureMode,
  h : Double,
  hm : @flex.MeasureMode,
) -> (Double, Double) {
  let (ow, oh) = match image_size(n.text) {
    Some(s) => s
    None => return (if wm == Exactly { w } else { 0.0 }, if hm == Exactly { h } else { 0.0 })
  }
  let ratio = if oh > 0.0 { ow / oh } else { 1.0 }
  if wm == Exactly && hm == Exactly {
    (w, h)
  } else if wm == Exactly {
    (w, w / ratio)
  } else if hm == Exactly {
    (h * ratio, h)
  } else {
    // its pixels at the screen's scale, no bigger than the room given
    let mut iw = ow / g().scale
    let mut ih = oh / g().scale
    if wm == AtMost && iw > w {
      ih = ih * w / iw
      iw = w
    }
    if hm == AtMost && ih > h {
      iw = iw * h / ih
      ih = h
    }
    (iw, ih)
  }
}

///|
fn Ctx::paint_image(self : Ctx, i : Int, n : Node, alpha : Double) -> Unit {
  // a stream's picture (Ctx::stream)
  if self.paint_stream(i, n, alpha) {
    return
  }
  let before = self.ninst
  match picture_at.get(i) {
    // drawn at a rect of its own (Ctx::picture)
    Some((x, y, w, h, max_px)) =>
      self.draw_image(
        n.text,
        n.x + x,
        n.y + y,
        w,
        h,
        FitFill,
        n.radius,
        alpha,
        fade=n.fade,
        max_px~,
        ground=n.bg,
        matte=n.matte,
        frame=if n.matte { Some((n.x, n.y, n.fw, n.fh)) } else { None },
      )
    None => {
      let shown = self.moving_src(n)
      self.draw_image(
        shown,
        n.x,
        n.y,
        n.fw,
        n.fh,
        n.fit,
        n.radius,
        alpha,
        fade=n.fade && moving_fades(n.text),
        ground=n.bg,
        matte=n.matte,
      )
    }
  }
  // (its corners each its own, where it was drawn: its ground's, its picture's)
  for k = before; k < self.ninst; k = k + 1 {
    self.corners_on(k, n)
  }
}

///|
/// What a picture node shows now: a GIF that moves the frame of its loop at this frame's time (Ctx::loop_at: as long as
/// its frames' lengths summed, a frame of the window as its next frame comes), unless held still; any other its source.
/// Every frame of it made is asked for at the size it is shown, the next made a turn ahead of its own, so each is
/// decoded before its turn; one not yet is stood in for by the last one before it that is (never a frame of nothing
/// between them).
fn Ctx::moving_src(self : Ctx, n : Node) -> String {
  if n.still {
    return n.text
  }
  self.moving_key(n.text, n.fw, n.fh, n.fit)
}

///|
/// What picture `src` shows now drawn `bw` by `bh` as `fit` fits it (Ctx::moving_src's, an old view's or a node's): a
/// GIF that moves the frame of its loop at this frame's time, the frame woken for as its turn comes (Ctx::loop_at),
/// made as it is first wanted and the one after it with it (GifCycle::make: so the host has that one decoded by its
/// turn), each frame made asked for at the size it is shown (one with no bytes yet never: its key is no picture the host
/// could find) and one not decoded yet stood in for by the last before it that is; any other `src`.
fn Ctx::moving_key(self : Ctx, src : String, bw : Double, bh : Double, fit : Fit) -> String {
  self.moving_key_for(src, bw, bh, fit, 8192, None)
}

///|
fn Ctx::moving_key_for(
  self : Ctx,
  src : String,
  bw : Double,
  bh : Double,
  fit : Fit,
  max_px : Int,
  decode_size : (Double, Double)?,
) -> String {
  match moving_images.get(src) {
    Some(m) => {
      // A live animated GIF inside a `ListRiding` list keeps each row's own host group header instead of collapsing
      // the entire list into a single host group that rebuilds on every GIF tick.
      if list_riding.val is Some(_) {
        list_riding_moving_gif.val = true
      }
      // (drawn this frame: its frames kept while it is, trim_gif_frames)
      m.last_used = self.frame_no
      let (dw, dh) = decode_size.unwrap_or((bw, bh))
      let px = dmin(self.image_px(m.keys[0], dw, dh, fit), max_px.to_double())
      let px = if px <= 0.0 { 256.0 } else { px }
      let length = m.ends[m.ends.length() - 1]
      let want = moving_frame(m, self.loop_at(length, m.ends) / length)
      let next = (want + 1) % m.keys.length()
      let want_delay = if want == 0 { m.ends[0] } else { m.ends[want] - m.ends[want - 1] }
      let cu_key = m.keys[0]
      let (last_used_at, cu_at0, cu_shown0) = gif_catch_up.get(cu_key).unwrap_or((-1.0, -1.0, -1))
      let mut catch_up_at = cu_at0
      let mut catch_up_shown = cu_shown0
      if last_used_at < 0.0 ||
        self.clock < last_used_at ||
        self.clock - last_used_at > dmax(want_delay, 250.0) {
        catch_up_at = -1.0
        catch_up_shown = -1
      }
      // (made as it is painted, bounded by the per-frame pixel decode budget so large GIF catch-up never stalls the UI
      // thread; every visible GIF is guaranteed >=1 frame per paint for fairness, paused catch-up publishes its furthest
      // rendered frame fail-open so slow CPUs never freeze, and deterministic `shooting` snapshots bypass the cap without
      // polluting `gif_pixels_spent`)
      let unbounded = shooting.val
      let budget = gif_frame_pixel_budget.val
      let spent = Ref(self.gif_pixels_spent)
      let want_was_made = m.made[want]
      let got = if want_was_made {
        want
      } else {
        m.make_budgeted(want, spent, budget, unbounded)
      }
      let want_made = got == want
      if want_made {
        catch_up_at = -1.0
        catch_up_shown = -1
        if next != want && !m.made[next] {
          let next_cost = m.frame_meta[next].cost_px
          // When `want` was already cached AND nothing has spent the shared frame budget yet (`spent.val == 0`), allow
          // `next` to take one guaranteed frame even if a single frame exceeds `budget`; once the shared budget has
          // been consumed by earlier GIFs in the same paint, defer remaining `next` prefetches to subsequent frames so
          // N visible GIFs do not bypass the shared budget together.
          if unbounded || budget <= 0 || (want_was_made && spent.val == 0) || (spent.val < budget && next_cost <= budget - spent.val) {
            let next_got = m.make_budgeted(next, spent, budget, unbounded)
            if next_got != next {
              self.wake_in(gif_budget_wake_ms, later=true)
            }
          } else {
            self.wake_in(gif_budget_wake_ms, later=true)
          }
        }
      } else {
        // During catch-up (e.g. returning from another chat after `trim_gif_frames` evicted the streaming decoder), do
        // not upload intermediate frames to the host on every vsync so the GIF holds the most recent already-ready
        // frame (or frame 0 if intermediate frames were evicted) instead of fast-forwarding at 60-120 fps; only promote
        // an intermediate frame for fail-open display if catch-up stalls past 500 ms (and never faster than the GIF's
        // own frame cadence thereafter).
        if catch_up_at < 0.0 || self.clock < catch_up_at {
          catch_up_at = self.clock
          catch_up_shown = -1
        }
        let fail_open_ms = if catch_up_shown < 0 {
          dmax(want_delay, 500.0)
        } else {
          dmax(want_delay, 100.0)
        }
        if got >= 0 && m.made[got] && self.clock - catch_up_at >= fail_open_ms {
          catch_up_shown = got
          catch_up_at = self.clock
          self.image_prefetch(m.keys[got], px)
        }
        if m.streaming && catch_up_shown >= 0 && m.made[catch_up_shown] {
          m.frame_used[catch_up_shown] = self.frame_no
        }
        self.wake_in(gif_budget_wake_ms, later=true)
      }
      gif_catch_up[cu_key] = (self.clock, catch_up_at, catch_up_shown)
      if !unbounded {
        self.gif_pixels_spent = spent.val
      }
      if m.streaming {
        if want_made {
          m.frame_used[want] = self.frame_no
        }
        if want_made && m.made[next] {
          m.frame_used[next] = self.frame_no
        }
      }
      // Request host decode only for `want` (tracked) and `next` (prefetch once `want` is made); never storm host
      // decodes for all N frames or prefetch `next` while still catching up to `want`.
      let want_ready = if m.made[want] {
        self.image_ready(m.keys[want], px)
      } else {
        false
      }
      if want_made && next != want && m.made[next] {
        self.image_prefetch(m.keys[next], px)
      }
      if want_ready {
        m.keys[want]
      } else {
        let mut best = -1
        for i = want - 1; i >= 0; i = i - 1 {
          if m.made[i] && self.image_ready_cached(m.keys[i], px) {
            best = i
            break
          }
        }
        if best >= 0 {
          if m.streaming {
            m.frame_used[best] = self.frame_no
          }
          m.keys[best]
        } else {
          src
        }
      }
    }
    None => src
  }
}

///|
/// Whether picture `src` fades in as it is decoded: not a GIF that moves. Each of its frames is a picture of its own,
/// decoded just before its turn (again on each lap where it streams, or where its decode was let go of) and shown for
/// less than image_fade_ms, with nothing of the frame before it under it: faded in, every frame shows washed out.
fn moving_fades(src : String) -> Bool {
  !moving_images.contains(src)
}

///|
/// How long an image takes to fade in once it is decoded (ms).
pub let image_fade_ms : Double = 150.0

///|
/// Draws the image from `src` in the box (x, y, w, h), loading it at the
/// size of the box; `ground` under it until it is in (decoded, faded in), never under it once it is: its edge's
/// pixels, partly covered by it, would show that through as a rim round it. A `matte` is instead composited into the
/// same image before its edge is cut. `frame`, when given, is the box in which a picture and matte are drawn.
fn Ctx::draw_image(
  self : Ctx,
  src : String,
  bx : Double,
  by : Double,
  bw : Double,
  bh : Double,
  fit : Fit,
  radius : Double,
  alpha : Double,
  fade? : Bool = true,
  max_px? : Int = 8192,
  ground? : Int64 = 0L,
  matte? : Bool = false,
  frame? : (Double, Double, Double, Double)? = None,
  decode_size? : (Double, Double)? = None,
) -> Unit {
  let (gx, gy, gw, gh) = frame.unwrap_or((bx, by, bw, bh))
  let grounded = (ground & 0xFFL) != 0L && gw > 0.0 && gh > 0.0
  // a side still 0 waits for the image's proportions: load it anyway,
  // small if it has no size yet at all
  let (dw, dh) = decode_size.unwrap_or((bw, bh))
  let px = dmin(self.image_px(src, dw, dh, fit), max_px.to_double())
  let px = if px <= 0.0 { 256.0 } else { px }
  let found = self.image_for(src, px)
  // The failed pictures this frame actually needed (frame_failed_images). A good decode at the requested size makes
  // an older failed decode irrelevant; a smaller fallback does not stand in for the requested resolution.
  if !shooting.val {
    let needs_decode = match found {
      Some(e) => e.px != bucket(px)
      None => true
    }
    if needs_decode {
      match image_cache.get(src) {
        Some(list) =>
          for e in list {
            if e.state < 0 && !frame_failed_images.contains(e.id) {
              frame_failed_images.push(e.id)
            }
          }
        None => ()
      }
    }
  }
  let e = match found {
    Some(e) => e
    None => {
      if shooting.val && image_awaited(src, px) {
        shot_waits.val = true
      }
      if grounded {
        self.emit_rect(gx, gy, gw, gh, radius, ground, 0.0, 0L, alpha)
      }
      return
    }
  }
  if bw <= 0.0 || bh <= 0.0 || (matte && (gw <= 0.0 || gh <= 0.0)) {
    return
  }
  // (in a shot: whole, and one still decoding there waited for)
  if shooting.val && image_awaited(src, px) {
    shot_waits.val = true
  }
  let fade = if fade && !shooting.val {
    dclamp((self.now_before(e.ready_at + image_fade_ms) - e.ready_at) / image_fade_ms, 0.0, 1.0)
  } else {
    1.0
  }
  if grounded && fade < 1.0 && !matte {
    self.emit_rect(bx, by, bw, bh, radius, ground, 0.0, 0L, alpha)
  }
  if fade < 1.0 && !e.fade_told {
    e.fade_told = true
    self.moving(e.mover, e.as_moving(), what="image \"\{src}\" fading in")
  }
  let (x, y, w, h, u0, v0, du, dv) = match fit {
    FitFill => (bx, by, bw, bh, 0.0, 0.0, 1.0, 1.0)
    FitCover | FitCoverAt(_) | FitCoverFrom(_, _) => {
      // The part of the image the box shows, placed across and down by fit (Fit::cover_from).
      let k = dmax(bw / e.w, bh / e.h)
      let du = bw / k / e.w
      let dv = bh / k / e.h
      let (across, down) = fit.cover_from()
      (bx, by, bw, bh, (1.0 - du) * across, (1.0 - dv) * down, du, dv)
    }
    FitContain => {
      let k = dmin(bw / e.w, bh / e.h)
      let w = e.w * k
      let h = e.h * k
      (bx + (bw - w) / 2.0, by + (bh - h) / 2.0, w, h, 0.0, 0.0, 1.0, 1.0)
    }
  }
  if w <= 0.0 || h <= 0.0 {
    return
  }
  if matte {
    // Draw the whole frame once. UVs outside the fitted picture say where its matte shows; the shader composites the
    // picture over the matte before the frame's own and enclosing clips cover their edges.
    self.push_inst(
      gx, gy, gw, gh, radius, 4.0, 0.0, 0.0, 0xFFFFFFFFL, alpha,
      u0 + (gx - x) * du / w, v0 + (gy - y) * dv / h, gw * du / w, gh * dv / h,
    )
    let base = (self.ninst - 1) * inst_size
    self.inst[base + 8] = ((ground >> 24) & 0xFFL).to_double() / 255.0
    self.inst[base + 9] = ((ground >> 16) & 0xFFL).to_double() / 255.0
    self.inst[base + 10] = ((ground >> 8) & 0xFFL).to_double() / 255.0
    self.inst[base + 21] = (ground & 0xFFL).to_double() / 255.0
    self.inst[base + 22] = 1.0
    self.inst[base + 23] = fade
  } else {
    self.push_inst(
      x, y, w, h, radius, 4.0, 0.0, 0.0, 0xFFFFFFFFL, alpha * fade, u0, v0, du,
      dv,
    )
  }
  self.inst[(self.ninst - 1) * inst_size + 20] = e.id.to_double()
}

///|
/// What is said of a picture (by its source) as the host's words about its decodes come (image_decoded): its size once
/// one is ready (told where it is new: what lays it out follows it), and its decodes' states (told as one is ready or
/// fails: what draws it, waits for it or asks whether it is ready follows it). That picture's alone.
priv struct ImageSaid {
  size : @signals.Signal[(Double, Double)?]
  decodes : @signals.Signal[Int]
  /// whether its bytes are here to decode (always, but for a `mem:` key before they are handed over: add_image)
  bytes : @signals.Signal[Bool]
  /// how its decode to each size followed stands, by bucket (decode_state)
  sizes : Map[Int, @signals.Signal[DecodeState]]
}

///|
/// How the decode of a picture to one size (bucket) stands: coming (or not yet started), done, or failed (it, or one
/// at least as large: pixels_for's). Told as the host's word on one of its decodes comes (image_done).
#derive(Eq)
priv enum DecodeState {
  DecodeComing
  DecodeDone
  DecodeFailed
}

///|
// kept across runs: what is said of the pictures kept, gone with them (image_forget, Tester's reset)
let images_said : Map[String, ImageSaid] = Map([])

///|
fn image_said(src : String) -> ImageSaid {
  match images_said.get(src) {
    Some(s) => s
    None => {
      let s = {
        size: @signals.signal(None, same=fn(a, b) { a == b }),
        decodes: @signals.signal(0),
        bytes: @signals.signal(!src.has_prefix("mem:") || image_data.contains(src), same=fn(a, b) { a == b }),
        sizes: {},
      }
      images_said[src] = s
      s
    }
  }
}

///|
/// Whether something follows what is said of a picture.
fn ImageSaid::watched(self : ImageSaid) -> Bool {
  if self.size.watched() || self.decodes.watched() || self.bytes.watched() {
    return true
  }
  for _, s in self.sizes {
    if s.watched() {
      return true
    }
  }
  false
}

///|
/// Read where what is built follows the states of `src`'s decodes (one ready, or failed).
fn image_decodes_read(src : String) -> Unit {
  image_said(src).decodes.get() |> ignore
}


///|
/// The bytes of the picture `key` handed over (add_image): said to be here, where something follows whether they are
/// (a node waiting on its pixels, whose decode could not start before them: tree_image_pixels).
fn image_bytes_here(key : String) -> Unit {
  match images_said.get(key) {
    Some(s) => s.bytes.set(true)
    None => ()
  }
}

///|
/// How the decode of `src` to the size `want` (a bucket) stands, as its cache has it now.
fn decode_state_now(src : String, want : Int) -> DecodeState {
  match image_cache.get(src) {
    Some(list) =>
      if list.iter().any(fn(e) { e.state == 1 && e.px == want }) {
        DecodeDone
      } else if arr_any(list, fn(e) { e.state == -1 && e.px >= want }) {
        DecodeFailed
      } else {
        DecodeComing
      }
    None => DecodeComing
  }
}

///|
/// How the decode of `src` to the size `want` (a bucket) stands, followed: told as it changes (sizes_told).
fn decode_state(src : String, want : Int) -> @signals.Signal[DecodeState] {
  let said = image_said(src)
  match said.sizes.get(want) {
    Some(s) => s
    None => {
      let s = @signals.signal(decode_state_now(src, want), same=fn(a, b) { a == b })
      said.sizes[want] = s
      s
    }
  }
}

///|
/// The states of `src`'s decodes to the sizes followed, told as its cache now has them (one done or failed, as the host
/// says; or let go to be drawn again).
fn sizes_told(src : String, said : ImageSaid) -> Unit {
  for want, s in said.sizes {
    s.set(decode_state_now(src, want))
  }
}

///|
/// What is said of the picture `src`, let go with its decodes: unless something follows it still (its signal, the one it
/// reads, kept for it).
fn image_forget(src : String) -> Unit {
  match images_said.get(src) {
    Some(s) if !s.watched() && !image_cache.contains(src) => images_said.remove(src)
    _ => ()
  }
}

///|
/// What is said of the pictures no longer kept and followed by nothing (one read of a picture never decoded, say).
fn images_said_trim() -> Unit {
  let gone = []
  for src, s in images_said {
    if !s.watched() && !image_cache.contains(src) {
      gone.push(src)
    }
  }
  for src in gone {
    images_said.remove(src)
  }
}

///|
/// Decode `e` of `src` (in its cache already) as the host has it at `at`: where it is done (ready, or failed), so as of
/// then, and said: that picture's size where it is ready (told where it is new), its decodes' state told.
fn image_done(src : String, e : ImageEntry, at : Double) -> Unit {
  if e.state == 0 {
    e.poll(at)
  } else if e.state == 1 {
    // Host re-notified an already-ready image (e.g. GL context lost & recreated with a smaller texture cap or failure).
    image_bytes.val = image_bytes.val - e.w * e.h * 4.0
    let old_w = e.w
    let old_h = e.h
    let st = h_image_info(e.id, image_info_out)
    if st == 1 {
      e.w = image_info_out[0]
      e.h = image_info_out[1]
      e.ow = image_info_out[2]
      e.oh = image_info_out[3]
      image_bytes.val = image_bytes.val + e.w * e.h * 4.0
      if e.w != old_w || e.h != old_h {
        pixels_forget(src)
      }
    } else if st < 0 {
      e.w = 0.0
      e.h = 0.0
      e.state = st
      pixels_forget(src)
    } else {
      // Transient st == 0 while still ready: restore image_bytes accounting and keep current ready entry intact.
      image_bytes.val = image_bytes.val + e.w * e.h * 4.0
      return
    }
  }
  if e.state == 0 {
    return
  }
  // (its size and its decodes' state told as one: what reads both sees both, never one)
  let said = image_said(src)
  // (a decode of what it showed before, ready now (px 0, only standing in): its size no longer this picture's)
  let current = e.state == 1 && e.px > 0
  // (a decode of what it shows now ready: what stood in for it, of what it showed before, let go of)
  if current && image_cache.get(src) is Some(list) && list.iter().any(fn(x) { x.px == 0 }) {
    for x in list {
      if x.px == 0 {
        h_image_free(x.id)
        image_dropped(x)
      }
    }
    list.retain(fn(x) { x.px != 0 })
  }
  @signals.start_batch()
  if current {
    said.size.set(Some((e.ow, e.oh)))
  }
  said.decodes.set(said.decodes.untracked() + 1)
  sizes_told(src, said)
  @signals.end_batch()
}

///|
/// The host said decode `id` is done (or could not be), at `at` (its word's moment): it is ready then (its fade from
/// then, or on from the one it follows), and its picture's size told, that picture's alone, where it is new.
fn image_decoded(id : Int, at : Double) -> Unit {
  match image_by_id.get(id) {
    Some((src, e)) => image_done(src, e, at)
    None => ()
  }
}

///|
/// Failed decodes the frame painted last needed, by the host's image id (Ctx::image): not every failed decode still in
/// the cache, those of pictures no longer in the frame not among them.
// kept across runs: emptied as each frame is painted (frame_paint)
let frame_failed_images : Array[Int] = []

///|
/// Whether Ctx::image_ready would say `src` is ready, asking for no decode and marking none used: a decode of it of any
/// size ready (the one it would draw, or one standing in for it), its bytes here where they are handed over. Followed
/// as the host's word on its decodes comes (image_decoded). What a node of the window's tree reads (View::image_ready).
fn image_ready_asking_none(src : String) -> Bool {
  image_decodes_read(src)
  if src.has_prefix("mem:") && !image_data.contains(src) {
    return false
  }
  match image_cache.get(src) {
    Some(list) => list.iter().any(fn(e) { e.state == 1 })
    None => false
  }
}

///|
/// The image handed over as `key` (add_image, Ctx::image_bytes) let go of: its bytes and every decode of it the host
/// holds, so what draws it shows nothing more (a picture drawn again under another key, the one before no longer
/// shown: a tile of a page each time it changes). What is told of it goes once nothing follows it.
pub fn forget_image(key : String) -> Unit {
  // (a GIF that moves: each of its frames with it, its first too, and what it is made from)
  moving_forget(key)
  pixels_forget(key)
  vector_parsed_remove(key)
  image_data.remove(key)
  image_vector_drawers.remove(key)
  match image_cache.get(key) {
    Some(list) => {
      for e in list {
        h_image_free(e.id)
        image_dropped(e)
      }
      image_cache.remove(key)
    }
    None => ()
  }
  image_forget(key)
}

///|
/// Where a covering fit places its crop, across and down (0 the start, 1 the end; 0.5 its middle).
fn Fit::cover_from(self : Fit) -> (Double, Double) {
  match self {
    FitCoverAt(y) => (0.5, dclamp(y, 0.0, 1.0))
    FitCoverFrom(x, y) => (dclamp(x, 0.0, 1.0), dclamp(y, 0.0, 1.0))
    _ => (0.5, 0.5)
  }
}

///|
/// A decode of the image at `src` at `px` on its long side asked for ahead of what draws it (a page waiting to come in
/// with it: what it waits for is read by image_decoding), where none of it is asked for yet and its bytes are here: as a
/// build asks one, at the window's clock, once what reads it now is over (@signals.after_computing), so what the host
/// says of it at once is told outside that read. Followed, as image_decoding is.
pub fn image_decode_ahead(src : String, px : Double) -> Unit {
  image_decodes_read(src)
  if image_cache.get(src) is Some(list) && !list.is_empty() {
    return
  }
  if src.has_prefix("mem:") && !image_data.contains(src) {
    return
  }
  guard !images_ahead.contains(src) else { return }
  images_ahead[src] = true
  @signals.after_computing(fn() {
    images_ahead.remove(src)
    image_entry_for(src, px, g().frame_no, g().clock) |> ignore
  })
}

///|
/// The images whose decode image_decode_ahead asked for, till it is asked of the host.
// kept across runs: each taken off as its decode is asked, within the read that put it there
let images_ahead : Map[String, Bool] = Map([])

///|
/// Whether a decode of the image at `src` has been asked for (a build drew it) and none of it is ready yet, nor has one
/// failed: what waits for a picture a build asked for reads it so (image_any_ready's other side), followed as the host's
/// word on its decodes comes. False of one no build asked for: nothing is coming of it to wait for.
pub fn image_decoding(src : String) -> Bool {
  image_decodes_read(src)
  if images_ahead.contains(src) {
    return true
  }
  match image_cache.get(src) {
    Some(list) => list.iter().any(fn(e) { e.state == 0 }) && !list.iter().any(fn(e) { e.state != 0 })
    None => false
  }
}
