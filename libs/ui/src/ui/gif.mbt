// GIFs that move: decoded here (not by a host, whose decoders give a still's first frame), each frame as the screen
// shows it then (its canvas after the frames before it, as their disposal leaves it), with how long it stays. An
// image handed over as a GIF of more than one frame (add_image) is shown as its frames in turn, a cycle of their
// lengths (Ctx::loop_at: a frame of each length, the same at any frame rate); `still` holds its first. Handed over, its
// blocks are walked once for how many frames it has and how long each stays, and only its first frame is decoded and
// made a picture (`MBRAWPRE` premultiplied RGBA via `raw_premul_of`, which every host decodes directly without PNG
// checksums or codecs): the rest are each decoded and made as they are
// first wanted (Ctx::moving_key: the frame its loop is at, and the one after it, so the host has that one decoded by its
// turn), by one decoder kept with it till all are made, then let go. When it is made decides only when the work is
// done: which frame shows at a moment is the loop's at that moment, as it was when all were made at once. One whose
// frames come to more pixels than gif_moving_most does not move: its frames are counted by its blocks, none decoded,
// and it is handed over as it is, a still (its first frame, as the host decodes it).

///|
/// A GIF's frames as shown: each its pixels (RGBA, straight, the canvas's rows from the top) and how long it stays (ms).
pub(all) struct GifFrames {
  w : Int
  h : Int
  frames : Array[FixedArray[Byte]]
  delays : Array[Double]
}

///|
/// How long a frame that says none (or under 20 ms, as browsers do) stays.
let gif_least_ms : Double = 100.0

///|
/// The most pixels a GIF that moves keeps all of its frames for (frames × width × height): ≈64 MB as RGBA, which each
/// frame is held as twice once it is made, here (`MBRAWPRE` raw premultiplied RGBA, `raw_premul_of`) and again by the host it
/// is handed to (its decode, and on Android the frame's bytes, kept to decode again). 132 frames of 360 × 734 took a
/// phone's whole Java heap. Past this, a GIF whose single frame fits gif_streaming_frame_most streams instead: only its
/// first frame and the frames wanted this frame (drawn, wanted and next) are kept at a time (trim_gif_frames).
let gif_moving_most : Int = 16_000_000

///|
/// gif_moving_most, but where a test says less.
let gif_moving_budget : Ref[Int] = Ref(gif_moving_most)

///|
/// The most pixels a single frame of a streaming GIF may have (width × height): ≈16 MB as RGBA, so keeping at most
/// four frames at a time stays within the frame budget. A GIF over both gif_moving_most and this is shown still.
let gif_streaming_frame_most : Int = 4_000_000

///|
/// Per-frame UI-thread pixel decode budget for animated GIF catch-up (pixels decoded per frame across all GIFs drawn
/// that frame). Keeps large GIFs from stalling a frame when jumping mid-loop or resuming after eviction while
/// guaranteeing at least one non-skipped frame decodes per paint. Bypassed during deterministic snapshots (`shooting`).
let gif_frame_pixel_budget_most : Int = 2_000_000

///|
/// gif_frame_pixel_budget_most, but where a test says less (<= 0 disables the cap).
let gif_frame_pixel_budget : Ref[Int] = Ref(gif_frame_pixel_budget_most)

///|
/// Whether `data` is a GIF (its signature).
pub fn is_gif(data : Bytes) -> Bool {
  data.length() >= 6 &&
  data[0] == b'G' &&
  data[1] == b'I' &&
  data[2] == b'F' &&
  data[3] == b'8' &&
  (data[4] == b'7' || data[4] == b'9') &&
  data[5] == b'a'
}

///|
/// Byte `i` of `data`, 0 past its end (a GIF cut short reads as zeros).
fn gif_u8(data : Bytes, i : Int) -> Int {
  if i < data.length() {
    data[i].to_int()
  } else {
    0
  }
}

///|
/// GIF `data`'s screen, its width and height, and where its blocks start (after its global colour table); None where it
/// is not one, is cut short before its blocks' start can be read, or its screen is empty or larger than a canvas is made
/// (16 M pixels).
fn gif_screen(data : Bytes) -> (Int, Int, Int)? {
  if !is_gif(data) || data.length() < 13 {
    return None
  }
  let w = gif_u8(data, 6) | (gif_u8(data, 7) << 8)
  let h = gif_u8(data, 8) | (gif_u8(data, 9) << 8)
  // (w > 16 M / h, not w × h > 16 M: 65535 × 65535 is past an Int)
  if w <= 0 || h <= 0 || w > 16_000_000 / h {
    return None
  }
  let flags = gif_u8(data, 10)
  let at = if (flags & 0x80) != 0 { 13 + 3 * (1 << ((flags & 7) + 1)) } else { 13 }
  Some((w, h, at))
}

///|
/// Where the sub-blocks of GIF `data` from `p` end (each its length's byte, then that many; one may run past the end of
/// `data`): where the block after them starts, past their terminator.
fn gif_sub_blocks(data : Bytes, p : Int) -> Int {
  let n = data.length()
  let mut p = p
  while p < n && data[p] != b'\x00' {
    p = p + data[p].to_int() + 1
  }
  p + 1
}

///|
/// Where the block of GIF `data` at `p` ends (the next one starts); -1 where `p` is past its end or what is there is not
/// a block it knows (its trailer, 0x3B, or what is no block).
fn gif_block_end(data : Bytes, p : Int) -> Int {
  if p >= data.length() {
    return -1
  }
  let b = data[p]
  if b == b'\x21' {
    gif_sub_blocks(data, p + 2)
  } else if b == b'\x2C' {
    let lf = gif_u8(data, p + 9)
    let mut q = p + 10
    if (lf & 0x80) != 0 {
      q = q + 3 * (1 << ((lf & 7) + 1))
    }
    // its LZW code size, then its data
    gif_sub_blocks(data, q + 1)
  } else {
    -1
  }
}

///|
/// The blocks of GIF `data` from `p` (gif_screen's), in order until its trailer, a block it does not know or its end:
/// each extension given to `extension` (where its label is), each image to `image` (where its descriptor is). The one
/// walk frames are counted by (gif_frame_count, gif_delays) and decoded by (GifDecoder::next, block by block).
fn gif_blocks(data : Bytes, p : Int, extension : (Int) -> Unit, image : (Int) -> Unit) -> Unit {
  let mut p = p
  while p < data.length() {
    let end = gif_block_end(data, p)
    if end < 0 {
      break
    }
    if data[p] == b'\x21' {
      extension(p + 1)
    } else {
      image(p)
    }
    p = end
  }
}

///|
/// How many frames GIF `data` has, counted by its blocks with none decoded (gif_frames' walk): 0 where it is not one or
/// is cut short before its first.
pub fn gif_frame_count(data : Bytes) -> Int {
  guard gif_screen(data) is Some((_, _, p)) else { return 0 }
  let mut count = 0
  gif_blocks(data, p, fn(_) {  }, fn(_) { count = count + 1 })
  count
}

///|
/// How long each frame of GIF `data` stays (ms), its blocks from `start` walked with none decoded: as its graphic
/// control says, gif_least_ms where that says none or under 20 ms. As many as gif_frame_count.
fn gif_delays(data : Bytes, start : Int) -> Array[Double] {
  let delays = []
  let mut delay = 0.0
  gif_blocks(
    data,
    start,
    fn(at) {
      if gif_u8(data, at) == 0xF9 && gif_u8(data, at + 1) >= 4 {
        delay = (gif_u8(data, at + 3) | (gif_u8(data, at + 4) << 8)).to_double() * 10.0
      }
    },
    fn(_) {
      delays.push(if delay < 20.0 { gif_least_ms } else { delay })
      delay = 0.0
    },
  )
  delays
}

///|
/// Pre-scanned per-frame descriptor metadata collected without LZW decoding.
priv struct GifFrameMeta {
  img_at : Int
  next_at : Int
  disposal : Byte
  transparent : Int
  clears_canvas : Bool
  cost_px : Int
}

///|
/// Scans every frame of GIF `data` from `start` without LZW decoding: delays (ms) and per-frame metadata (image
/// descriptor byte offset, next block offset, disposal, transparent index, whether its disposal unconditionally clears
/// the entire `w` × `h` canvas, and estimated pixel decode cost).
fn gif_scan_frames(
  data : Bytes,
  start : Int,
  w : Int,
  h : Int,
) -> (Array[Double], FixedArray[GifFrameMeta]) {
  let delays : Array[Double] = []
  let metas : Array[GifFrameMeta] = []
  let mut delay = 0.0
  let mut disposal = 0
  let mut transparent = -1
  let canvas_cost = if w > 16_000_000 / h { 16_000_000 } else { w * h }
  let mut p = start
  while p < data.length() {
    let end = gif_block_end(data, p)
    if end < 0 {
      break
    }
    if data[p] == b'\x21' {
      let at = p + 1
      if gif_u8(data, at) == 0xF9 && gif_u8(data, at + 1) >= 4 {
        let f = gif_u8(data, at + 2)
        disposal = (f >> 2) & 7
        delay = (gif_u8(data, at + 3) | (gif_u8(data, at + 4) << 8)).to_double() * 10.0
        transparent = if (f & 1) != 0 { gif_u8(data, at + 5) } else { -1 }
      }
    } else {
      let fx = gif_u8(data, p + 1) | (gif_u8(data, p + 2) << 8)
      let fy = gif_u8(data, p + 3) | (gif_u8(data, p + 4) << 8)
      let fw = gif_u8(data, p + 5) | (gif_u8(data, p + 6) << 8)
      let fh = gif_u8(data, p + 7) | (gif_u8(data, p + 8) << 8)
      let cw = imax(0, imin(fx + fw, w) - fx)
      let ch = imax(0, imin(fy + fh, h) - fy)
      let area = if cw > 0 && ch > 0 {
        if cw > 16_000_000 / ch { 16_000_000 } else { cw * ch }
      } else {
        1
      }
      let cost_px = area + (if disposal == 3 { canvas_cost } else { 0 })
      delays.push(if delay < 20.0 { gif_least_ms } else { delay })
      metas.push({
        img_at: p,
        next_at: end,
        disposal: disposal.to_byte(),
        transparent,
        clears_canvas: disposal == 2 && fx == 0 && fy == 0 && fw >= w && fh >= h,
        cost_px,
      })
      delay = 0.0
      disposal = 0
      transparent = -1
    }
    p = end
  }
  (delays, FixedArray::from_array(metas))
}

///|
/// Writes the 16-byte `MBRAWPRE` header (`"MBRAWPRE"` + LE u32 `w` + LE u32 `h`) into bytes `0..16` of `buf`.
fn gif_write_raw_header(buf : FixedArray[Byte], w : Int, h : Int) -> Unit {
  buf[0] = b'M'
  buf[1] = b'B'
  buf[2] = b'R'
  buf[3] = b'A'
  buf[4] = b'W'
  buf[5] = b'P'
  buf[6] = b'R'
  buf[7] = b'E'
  buf[8] = (w & 0xFF).to_byte()
  buf[9] = ((w >> 8) & 0xFF).to_byte()
  buf[10] = ((w >> 16) & 0xFF).to_byte()
  buf[11] = ((w >> 24) & 0xFF).to_byte()
  buf[12] = (h & 0xFF).to_byte()
  buf[13] = ((h >> 8) & 0xFF).to_byte()
  buf[14] = ((h >> 16) & 0xFF).to_byte()
  buf[15] = ((h >> 24) & 0xFF).to_byte()
}

///|
/// A GIF's frames decoded one at a time, in order, onto its canvas: after `next` or `decode_frame`, the canvas (starting
/// at `header_off`) is the frame it decoded as the screen shows it (RGBA, premultiplied = straight since GIF alpha is
/// binary 0/255, rows from the top). When `header_off == 16`, bytes `0..16` hold the `MBRAWPRE` wire header so frame
/// packing is a single `canvas.copy()` with no redundant zero-fill. What a frame leaves once shown (its disposal) is
/// done as the next one is decoded. Its tables and buffers are made once and kept from frame to frame.
priv struct GifDecoder {
  data : Bytes
  w : Int
  h : Int
  /// where its blocks start (past its global colour table)
  start : Int
  /// byte offset of pixel 0 in `canvas` (16 when carrying an in-place `MBRAWPRE` header, else 0)
  header_off : Int
  /// its global colour table, pre-split into R/G/B byte channels (length 256, `global_len` valid entries)
  global_r : FixedArray[Byte]
  global_g : FixedArray[Byte]
  global_b : FixedArray[Byte]
  global_len : Int
  /// a frame's own colour table, pre-split into R/G/B byte channels (length 256)
  local_r : FixedArray[Byte]
  local_g : FixedArray[Byte]
  local_b : FixedArray[Byte]
  canvas : FixedArray[Byte]
  /// the canvas as it was before a frame of disposal 3 (made as the first such frame comes)
  mut was : FixedArray[Byte]
  /// where the next block starts
  mut at : Int
  /// how many frames it has decoded (the next one's index)
  mut decoded : Int
  /// what the next frame's graphic control says: its transparent index (-1: none), its disposal
  mut transparent : Int
  mut disposal : Int
  /// what the frame decoded last leaves once shown (2: its rect cleared, 3: the canvas as it was before it; else as it
  /// is), and its rect
  mut leaves : Int
  mut lx : Int
  mut ly : Int
  mut lw : Int
  mut lh : Int
  /// the LZW codes' strings: each one's last index, the code before it (-1: none) and its first index
  prefix : FixedArray[Int]
  suffix : FixedArray[Int]
  first : FixedArray[Int]
  /// a code's string, pushed last index first
  stack : FixedArray[Int]
}

///|
/// A decoder of GIF `data`, whose screen is `w` by `h` and blocks start at `start` (gif_screen's), at its first frame.
fn GifDecoder::new(data : Bytes, w : Int, h : Int, start : Int, raw_header? : Bool = false) -> GifDecoder {
  let global_len = (start - 13) / 3
  let global_r = FixedArray::make(256, b'\x00')
  let global_g = FixedArray::make(256, b'\x00')
  let global_b = FixedArray::make(256, b'\x00')
  for k in 0..<global_len {
    global_r[k] = gif_u8(data, 13 + 3 * k).to_byte()
    global_g[k] = gif_u8(data, 13 + 3 * k + 1).to_byte()
    global_b[k] = gif_u8(data, 13 + 3 * k + 2).to_byte()
  }
  let header_off = if raw_header && w <= 16384 && h <= 16384 { 16 } else { 0 }
  let canvas = FixedArray::make(header_off + w * h * 4, b'\x00')
  if header_off == 16 {
    gif_write_raw_header(canvas, w, h)
  }
  {
    data,
    w,
    h,
    start,
    header_off,
    global_r,
    global_g,
    global_b,
    global_len,
    local_r: FixedArray::make(256, b'\x00'),
    local_g: FixedArray::make(256, b'\x00'),
    local_b: FixedArray::make(256, b'\x00'),
    canvas,
    was: FixedArray::make(0, b'\x00'),
    at: start,
    decoded: 0,
    transparent: -1,
    disposal: 0,
    leaves: 0,
    lx: 0,
    ly: 0,
    lw: 0,
    lh: 0,
    prefix: FixedArray::make(4096, -1),
    suffix: FixedArray::make(4096, 0),
    first: FixedArray::make(4096, 0),
    stack: FixedArray::make(4097, 0),
  }
}

///|
/// Clears every pixel of `self.canvas` to zero while preserving its in-place `MBRAWPRE` header when present.
fn GifDecoder::clear_canvas(self : GifDecoder) -> Unit {
  self.canvas.fill(b'\x00')
  if self.header_off == 16 {
    gif_write_raw_header(self.canvas, self.w, self.h)
  }
}

///|
/// Back at the first frame, the canvas empty: to decode a frame before the one it is at.
fn GifDecoder::restart(self : GifDecoder) -> Unit {
  self.clear_canvas()
  self.at = self.start
  self.decoded = 0
  self.transparent = -1
  self.disposal = 0
  self.leaves = 0
}

///|
/// Applies whatever disposal the previously decoded frame left pending (`leaves == 2` or `3`) and clears `leaves`.
fn GifDecoder::apply_leaves(self : GifDecoder) -> Unit {
  let w = self.w
  if self.leaves == 2 {
    let y_end = imin(self.ly + self.lh, self.h)
    let x_end = imin(self.lx + self.lw, w)
    if self.lx < x_end && self.ly < y_end {
      if self.lx == 0 && x_end == w && self.ly == 0 && y_end == self.h {
        self.clear_canvas()
      } else {
        let span = (x_end - self.lx) * 4
        let header_off = self.header_off
        for y in self.ly..<y_end {
          let base = header_off + (y * w + self.lx) * 4
          for i in 0..<span {
            self.canvas.unsafe_set(base + i, b'\x00')
          }
        }
      }
    }
  } else if self.leaves == 3 {
    self.was.blit_to(self.canvas, len=self.canvas.length())
  }
  self.leaves = 0
}

///|
/// Decodes the image descriptor at byte offset `at` directly using its pre-scanned metadata and keeps `self.at`
/// synchronized with `next_at` so `GifDecoder::next` remains consistent if ever interleaved.
fn GifDecoder::decode_frame(
  self : GifDecoder,
  at : Int,
  next_at : Int,
  disposal : Int,
  transparent : Int,
) -> Unit {
  self.apply_leaves()
  self.at = next_at
  self.disposal = disposal
  self.transparent = transparent
  self.draw(at)
  self.decoded = self.decoded + 1
  self.transparent = -1
  self.disposal = 0
}

///|
/// The next frame decoded onto the canvas, after what the one before it leaves is done; false where there is none (its
/// trailer, a block it does not know, or its end: as many as gif_frame_count, by the same walk).
fn GifDecoder::next(self : GifDecoder) -> Bool {
  self.apply_leaves()
  let data = self.data
  while self.at < data.length() {
    let p = self.at
    let end = gif_block_end(data, p)
    if end < 0 {
      break
    }
    self.at = end
    if data[p] == b'\x21' {
      // an extension: a graphic control's transparency and disposal (its delay is gif_delays'); the rest passed over
      if gif_u8(data, p + 1) == 0xF9 && gif_u8(data, p + 2) >= 4 {
        let f = gif_u8(data, p + 3)
        self.disposal = (f >> 2) & 7
        self.transparent = if (f & 1) != 0 { gif_u8(data, p + 6) } else { -1 }
      }
    } else {
      self.draw(p)
      self.decoded = self.decoded + 1
      self.transparent = -1
      self.disposal = 0
      return true
    }
  }
  false
}

///|
/// The image whose descriptor is at `at` drawn onto the canvas, as its graphic control said.
fn GifDecoder::draw(self : GifDecoder, at : Int) -> Unit {
  let data = self.data
  let u16 = fn(i : Int) { gif_u8(data, i) | (gif_u8(data, i + 1) << 8) }
  let fx = u16(at + 1)
  let fy = u16(at + 3)
  let fw = u16(at + 5)
  let fh = u16(at + 7)
  let lf = gif_u8(data, at + 9)
  let mut p = at + 10
  let (tr, tg, tb, colours) = if (lf & 0x80) != 0 {
    let size = 1 << ((lf & 7) + 1)
    for k in 0..<size {
      self.local_r[k] = gif_u8(data, p + 3 * k).to_byte()
      self.local_g[k] = gif_u8(data, p + 3 * k + 1).to_byte()
      self.local_b[k] = gif_u8(data, p + 3 * k + 2).to_byte()
    }
    p = p + 3 * size
    (self.local_r, self.local_g, self.local_b, size)
  } else {
    (self.global_r, self.global_g, self.global_b, self.global_len)
  }
  // what the canvas goes back to once this frame has been shown (disposal 3)
  if self.disposal == 3 {
    if self.was.length() != self.canvas.length() {
      self.was = FixedArray::make(self.canvas.length(), b'\x00')
    }
    self.canvas.blit_to(self.was, len=self.canvas.length())
  }
  self.leaves = self.disposal
  self.lx = fx
  self.ly = fy
  self.lw = fw
  self.lh = fh
  self.lzw_draw(p, fx, fy, fw, fh, (lf & 0x40) != 0, tr, tg, tb, colours)
}

///|
/// Which of the frame's rows each of its lines of data is: in order, or interlaced (every 8th from 0, every 8th from
/// 4, every 4th from 2, every 2nd from 1).
fn interlace_rows(h : Int, interlaced : Bool) -> Array[Int] {
  if !interlaced {
    return Array::makei(h, fn(i) { i })
  }
  let out = []
  for pass in [(0, 8), (4, 8), (2, 4), (1, 2)] {
    let mut y = pass.0
    while y < h {
      out.push(y)
      y = y + pass.1
    }
  }
  out
}

///|
/// An image's LZW-coded colour indices (its code size at `p`, its sub-blocks after it, read where they lie in the GIF)
/// drawn as they come onto the canvas, its rect `fx`, `fy`, `fw` by `fh` (`interlaced`: whether lines are interlaced),
/// in `(tr, tg, tb)`'s first `colours` colours: an index past them, the transparent one, or a pixel off the canvas left
/// as it is. `fw` × `fh` indices at most; where its data ends or is not LZW, the rest of the rect left as it is.
fn GifDecoder::lzw_draw(
  self : GifDecoder,
  p : Int,
  fx : Int,
  fy : Int,
  fw : Int,
  fh : Int,
  interlaced : Bool,
  tr : FixedArray[Byte],
  tg : FixedArray[Byte],
  tb : FixedArray[Byte],
  colours : Int,
) -> Unit {
  let data = self.data
  let n = data.length()
  let min_code = gif_u8(data, p)
  if min_code < 2 || min_code > 11 || fw <= 0 || fh <= 0 {
    return
  }
  let (w, h, canvas, transparent, header_off) = (self.w, self.h, self.canvas, self.transparent, self.header_off)
  let (prefix, suffix, first, stack) = (self.prefix, self.suffix, self.first, self.stack)
  let clear = 1 << min_code
  let end = clear + 1
  for k in 0..<clear {
    prefix.unsafe_set(k, -1)
    suffix.unsafe_set(k, k)
    first.unsafe_set(k, k)
  }
  let mut size = min_code + 1
  let mut mask = (1 << size) - 1
  let mut max_next = 1 << size
  let mut next = end + 1
  let mut prev = -1
  let mut bits = 0
  let mut acc : UInt64 = 0UL
  // where its data is read: the next byte, and how many are left of the sub-block it is in
  let mut q = p + 1
  let mut left = 0
  // where the next index goes: its line of data `r`, `x` along it; its row's first pixel on the canvas (-1: below it)
  // and how many of its pixels are on the canvas
  let rows = if interlaced { interlace_rows(fh, true) } else { [] }
  let mut r = 0
  let mut x = 0
  let across = if fx < w { imin(fw, w - fx) } else { 0 }
  let mut o = if !interlaced {
    if fy < h { header_off + (fy * w + fx) * 4 } else { -1 }
  } else {
    let y = fy + rows[0]
    if y < h { header_off + (y * w + fx) * 4 } else { -1 }
  }
  while r < fh {
    while bits < size {
      if left >= 4 && q + 4 <= n && bits <= 32 {
        let b0 = data.unsafe_get(q).to_uint64()
        let b1 = data.unsafe_get(q + 1).to_uint64()
        let b2 = data.unsafe_get(q + 2).to_uint64()
        let b3 = data.unsafe_get(q + 3).to_uint64()
        acc = acc | ((b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) << bits)
        q = q + 4
        left = left - 4
        bits = bits + 32
        break
      }
      if left == 0 {
        if q >= n || data.unsafe_get(q) == b'\x00' {
          return
        }
        left = data.unsafe_get(q).to_int()
        q = q + 1
      }
      if q >= n {
        return
      }
      acc = acc | (data.unsafe_get(q).to_uint64() << bits)
      q = q + 1
      left = left - 1
      bits = bits + 8
    }
    while bits >= size && r < fh {
      let code = acc.to_int() & mask
      acc = acc >> size
      bits = bits - size
      if code < clear {
        if o >= 0 && x < across && code != transparent && code < colours {
          let k = o + x * 4
          canvas.unsafe_set(k, tr.unsafe_get(code))
          canvas.unsafe_set(k + 1, tg.unsafe_get(code))
          canvas.unsafe_set(k + 2, tb.unsafe_get(code))
          canvas.unsafe_set(k + 3, b'\xFF')
        }
        x = x + 1
        if x == fw {
          x = 0
          r = r + 1
          if r < fh {
            let y = if !interlaced { fy + r } else { fy + rows[r] }
            o = if y < h { header_off + (y * w + fx) * 4 } else { -1 }
          }
        }
        if prev >= 0 && next < 4096 {
          prefix.unsafe_set(next, prev)
          suffix.unsafe_set(next, code)
          first.unsafe_set(next, first.unsafe_get(prev))
          next = next + 1
          if next == max_next && size < 12 {
            size = size + 1
            mask = (1 << size) - 1
            max_next = 1 << size
          }
        }
        prev = code
        continue
      }
      if code == clear {
        size = min_code + 1
        mask = (1 << size) - 1
        max_next = 1 << size
        next = end + 1
        prev = -1
        continue
      }
      if code == end {
        return
      }
      let known = code < next
      if !known && (code != next || prev < 0) {
        return
      }
      // the code's string, pushed last index first, then given out in order
      let mut c = if known { code } else { prev }
      let mut top = 0
      if !known {
        stack.unsafe_set(top, first.unsafe_get(prev))
        top = top + 1
      }
      while c >= 0 && top < 4097 {
        stack.unsafe_set(top, suffix.unsafe_get(c))
        top = top + 1
        c = prefix.unsafe_get(c)
      }
      let head = stack.unsafe_get(top - 1)
      while top > 0 && r < fh {
        if o >= 0 && x < across {
          let run = imin(top, across - x)
          let mut k = o + x * 4
          let end_top = top - run
          if transparent < 0 {
            while top > end_top {
              top = top - 1
              let ci = stack.unsafe_get(top)
              if ci < colours {
                canvas.unsafe_set(k, tr.unsafe_get(ci))
                canvas.unsafe_set(k + 1, tg.unsafe_get(ci))
                canvas.unsafe_set(k + 2, tb.unsafe_get(ci))
                canvas.unsafe_set(k + 3, b'\xFF')
              }
              k = k + 4
            }
          } else {
            while top > end_top {
              top = top - 1
              let ci = stack.unsafe_get(top)
              if ci != transparent && ci < colours {
                canvas.unsafe_set(k, tr.unsafe_get(ci))
                canvas.unsafe_set(k + 1, tg.unsafe_get(ci))
                canvas.unsafe_set(k + 2, tb.unsafe_get(ci))
                canvas.unsafe_set(k + 3, b'\xFF')
              }
              k = k + 4
            }
          }
          x = x + run
        } else {
          let skip = imin(top, fw - x)
          top = top - skip
          x = x + skip
        }
        if x == fw {
          x = 0
          r = r + 1
          if r < fh {
            let y = if !interlaced { fy + r } else { fy + rows[r] }
            o = if y < h { header_off + (y * w + fx) * 4 } else { -1 }
          }
        }
      }
      if prev >= 0 && next < 4096 {
        prefix.unsafe_set(next, prev)
        suffix.unsafe_set(next, head)
        first.unsafe_set(next, first.unsafe_get(prev))
        next = next + 1
        if next == max_next && size < 12 {
          size = size + 1
          mask = (1 << size) - 1
          max_next = 1 << size
        }
      }
      prev = code
    }
  }
}

///|
/// The frames of GIF `data`, all decoded, or None where it is not one, is cut short before its first frame, or its
/// frames come to more pixels than gif_moving_most (counted first: then none is decoded).
pub fn gif_frames(data : Bytes) -> GifFrames? {
  guard gif_screen(data) is Some((w, h, start)) else { return None }
  let delays = gif_delays(data, start)
  let count = delays.length()
  // (count × w × h > gif_moving_most, said so that it is never past an Int)
  if count == 0 || count > gif_moving_most / (w * h) {
    return None
  }
  let d = GifDecoder::new(data, w, h, start)
  let frames : Array[FixedArray[Byte]] = []
  while d.next() {
    frames.push(d.canvas.copy())
  }
  Some({ w, h, frames, delays })
}

///|
/// A GIF that moves, handed over (add_image): each frame's key (`key#<n>`, its pixels as `MBRAWPRE` premultiplied RGBA
/// — falling back to PNG when either side exceeds 16384 — that the host decodes as any picture) and when in its cycle it
/// ends (ms, the frames' lengths summed); which frames are made (their bytes in image_data), and the decoder that makes
/// the rest, let go once none is left.
priv struct GifCycle {
  keys : Array[String]
  ends : Array[Double]
  made : FixedArray[Bool]
  mut unmade : Int
  mut decoder : GifDecoder?
  /// what it was handed over as, its screen and where its blocks start (gif_screen's): a decoder made again from them
  /// where its frames are wanted again after they were let go of (trim_gif_frames)
  data : Bytes
  w : Int
  h : Int
  start : Int
  /// whether each frame packs directly into `MBRAWPRE` via an in-place 16-byte header on `decoder.canvas`
  raw_header : Bool
  /// pre-scanned per-frame image descriptor offsets, GCE metadata, and decode cost for O(1) disposal-2/3 skipping
  frame_meta : FixedArray[GifFrameMeta]
  /// the frame of the window it was last drawn in (Ctx::moving_key)
  mut last_used : Int
  /// the bytes of each frame made (`MBRAWPRE` or fallback PNG), 0 where it is not: those past the first counted in
  /// gif_expanded_bytes
  frame_bytes : FixedArray[Int]
  /// whether its frames together pass gif_moving_budget: only frame 0 and the frames used this frame are kept
  streaming : Bool
  /// the frame of the window each frame was last drawn, wanted or pre-decoded in (used when streaming)
  frame_used : FixedArray[Int]
}

///|
/// The GIFs that move, by the key they were handed over as.
let moving_images : Map[String, GifCycle] = Map([])

///|
/// Per-GIF catch-up pacing state keyed by `m.keys[0]`: `(last_used_at, catch_up_at, catch_up_shown)` kept outside
/// `GifCycle` to avoid changing its struct layout in `decls.h`.
// kept across runs: cleared by moving_reset, moving_forget, and trim_gif_frames
let gif_catch_up : Map[String, (Double, Double, Int)] = Map([])

///|
/// The bytes of the frames of the GIFs that move made past each one's first (what trim_gif_frames holds to its budget).
let gif_expanded_bytes : Ref[Int] = Ref(0)

///|
/// How many bytes of frames made past their first the GIFs that move keep: past it, those of GIFs not drawn this frame
/// (drawn longest ago first) let go of, made again from their GIF as each is wanted again. Each one's first is kept (a
/// still of it: what stands in for a frame not decoded yet, never a frame of nothing).
let gif_frames_budget_most : Int = 64 * 1024 * 1024

///|
/// gif_frames_budget_most, but where a test says less.
let gif_frames_budget : Ref[Int] = Ref(gif_frames_budget_most)

///|
/// Next-frame wake delay (ms) when per-frame GIF decode budgeting defers catch-up or next-frame prefetching.
let gif_budget_wake_ms : Double = 1.0

///|
/// Every GIF that moves let go of, and what is counted of them (Tester's reset).
fn moving_reset() -> Unit {
  moving_images.clear()
  gif_catch_up.clear()
  gif_expanded_bytes.val = 0
  gif_frames_budget.val = gif_frames_budget_most
  gif_moving_budget.val = gif_moving_most
  gif_frame_pixel_budget.val = gif_frame_pixel_budget_most
}

///|
/// Frame `k` of it (made) let go of: its bytes, its host's decodes of it and what is said of it,
/// what was read back of it; made again as it is wanted again (GifCycle::make).
fn GifCycle::unmake(self : GifCycle, k : Int) -> Unit {
  guard self.made[k] else { return }
  let fk = self.keys[k]
  image_data.remove(fk)
  match image_cache.get(fk) {
    Some(list) => {
      for e in list {
        h_image_free(e.id)
        image_dropped(e)
      }
      image_cache.remove(fk)
    }
    None => ()
  }
  image_forget(fk)
  pixels_forget(fk)
  self.made[k] = false
  self.unmade = self.unmade + 1
  if k > 0 {
    gif_expanded_bytes.val = gif_expanded_bytes.val - self.frame_bytes[k]
  }
  self.frame_bytes[k] = 0
  self.frame_used[k] = -1
}

///|
/// The GIF that moves handed over as `key` let go of, where there is one: each of its frames (GifCycle::unmake) and
/// what it is made from. What is handed over as `key` again (another GIF, a still, a vector picture) or `key` forgotten
/// (forget_image) lets go of it first, so none of its frames is left behind under a key nothing names any more.
fn moving_forget(key : String) -> Unit {
  guard moving_images.get(key) is Some(m) else { return }
  for k in 0..<m.keys.length() {
    m.unmake(k)
  }
  m.decoder = None
  gif_catch_up.remove(m.keys[0])
  moving_images.remove(key)
}

///|
/// The frames made past their first of the GIFs that move held to gif_frames_budget: for each streaming GIF, every
/// frame past its first not used in `frame_no` is let go of (and its decoder once it is not drawn); then, if past
/// gif_frames_budget, of those not drawn in `frame_no`, the one drawn longest ago first, all of its frames past its
/// first let go of and its decoder with them (made again from its bytes as one is wanted again: GifCycle::make).
fn trim_gif_frames(frame_no : Int, budget? : Int = gif_frames_budget.val) -> Unit {
  for _, m in moving_images {
    if m.streaming {
      for k in 1..<m.keys.length() {
        if m.made[k] && m.frame_used[k] < frame_no {
          m.unmake(k)
        }
      }
      if m.last_used < frame_no {
        m.decoder = None
        gif_catch_up.remove(m.keys[0])
      }
    }
  }
  guard gif_expanded_bytes.val > budget else { return }
  let all : Array[GifCycle] = []
  for _, m in moving_images {
    if m.last_used < frame_no {
      all.push(m)
    }
  }
  all.sort_by(fn(a, b) { a.last_used.compare(b.last_used) })
  for m in all {
    if gif_expanded_bytes.val <= budget {
      break
    }
    for k in 1..<m.keys.length() {
      m.unmake(k)
    }
    m.decoder = None
    gif_catch_up.remove(m.keys[0])
  }
}

///|
/// `data` handed over as `key` when it is a GIF of more than one frame: its frames each a picture of its own, its first
/// made now and under `key` too (what a still shows), the rest as each is first wanted (GifCycle::make); past
/// gif_moving_budget it streams (keeping only its first frame and the frames used in the current frame) as long as a
/// single frame fits gif_streaming_frame_most. False when it is not a moving GIF or exceeds both caps, handed over as
/// it is.
fn add_gif(key : String, data : Bytes) -> Bool {
  guard gif_screen(data) is Some((w, h, start)) else { return false }
  let (delays, frame_meta) = gif_scan_frames(data, start, w, h)
  let count = delays.length()
  if count < 2 {
    return false
  }
  // (count × w × h > gif_moving_budget, said so that it is never past an Int)
  let streaming = count > gif_moving_budget.val / (w * h)
  if streaming && w > gif_streaming_frame_most / h {
    return false
  }
  let keys = []
  let ends = []
  let mut t = 0.0
  for k, d in delays {
    keys.push(key + "#" + k.to_string())
    t = t + d
    ends.push(t)
  }
  let raw_header = w <= 16384 && h <= 16384
  let m : GifCycle = {
    keys,
    ends,
    made: FixedArray::make(count, false),
    unmade: count,
    decoder: Some(GifDecoder::new(data, w, h, start, raw_header~)),
    data,
    w,
    h,
    start,
    raw_header,
    frame_meta,
    last_used: -1,
    frame_bytes: FixedArray::make(count, 0),
    streaming,
    frame_used: FixedArray::make(count, -1),
  }
  moving_images[key] = m
  m.make(0)
  image_data[key] = image_data[keys[0]]
  true
}

///|
/// Packs `d.canvas` (`MBRAWPRE` when `d.header_off == 16`, else fallback PNG) and publishes frame `idx` into
/// `image_data`, updating `made`/`unmade`/`gif_expanded_bytes` and releasing `self.decoder` once all frames are made.
fn GifCycle::publish_frame(self : GifCycle, idx : Int, d : GifDecoder) -> Unit {
  if self.made[idx] {
    return
  }
  let encoded = if d.header_off == 16 {
    d.canvas.copy().unsafe_reinterpret_as_bytes()
  } else {
    png_of(d.w, d.h, d.canvas)
  }
  image_data[self.keys[idx]] = encoded
  self.frame_bytes[idx] = encoded.length()
  if idx > 0 {
    gif_expanded_bytes.val = gif_expanded_bytes.val + encoded.length()
  }
  self.made[idx] = true
  self.unmade = self.unmade - 1
  if self.unmade == 0 {
    self.decoder = None
  }
  image_bytes_here(self.keys[idx])
}

///|
/// Advances `self`'s decoder toward frame `k`, skipping intermediate frames whose disposal makes them bit-identically
/// invisible to `k` (`disposal == 2` full-canvas clear and `disposal == 3` restore-previous) and capping extra catch-up
/// work to `budget` pixels per frame when `!unbounded && budget > 0`:
/// - Every call is guaranteed at least one non-skipped frame (`local_decoded == 0`) so multiple visible GIFs never
///   starve each other even when an earlier GIF exhausts the shared frame budget.
/// - When catch-up pauses at the budget boundary, the furthest rendered intermediate frame (`last_rendered`) is
///   published into `image_data` (fail-open slow-motion progress so decode-slower-than-playback GIFs never freeze on
///   frame 0 and non-streaming GIFs converge without restarting).
/// Returns `k` when target frame `k` is made, `last_rendered` (`0 <= got < k`) when paused after publishing an
/// intermediate frame, or `-1` if paused without publishing a new frame.
fn GifCycle::make_budgeted(
  self : GifCycle,
  k : Int,
  spent : Ref[Int],
  budget : Int,
  unbounded : Bool,
) -> Int {
  if self.made[k] {
    return k
  }
  let t0 = @hostapi.work_began()
  let d = match self.decoder {
    Some(d) => d
    None => {
      let d = GifDecoder::new(self.data, self.w, self.h, self.start, raw_header=self.raw_header)
      self.decoder = Some(d)
      d
    }
  }
  if d.decoded > k + 1 {
    d.restart()
  }
  // Bit-exact jump past the last intermediate frame that unconditionally clears the entire canvas after itself.
  if d.decoded < k {
    let mut c = k - 1
    while c >= d.decoded {
      if self.frame_meta[c].clears_canvas {
        d.clear_canvas()
        d.leaves = 0
        d.at = self.frame_meta[c].next_at
        d.decoded = c + 1
        break
      }
      c = c - 1
    }
  }
  let count = self.frame_meta.length()
  let bounded = !unbounded && budget > 0
  let mut local_decoded = 0
  let mut last_rendered = -1
  let mut completed = true
  while d.decoded < k + 1 && d.decoded < count {
    // Stop before clobbering `d.canvas` via a disposal-3 skip if this GIF already used its guaranteed frame and the
    // shared frame budget is full, keeping `last_rendered` intact for fail-open intermediate publishing.
    if bounded && local_decoded > 0 && spent.val >= budget {
      completed = false
      break
    }
    let j = d.decoded
    let fm = self.frame_meta[j]
    // Bit-exact skip of intermediate disposal-3 frames: after applying any pending disposal from j - 1, decoding j
    // and restoring `was` leaves the canvas unchanged even for truncated or invalid LZW streams.
    if j < k && fm.disposal == b'\x03' {
      // Look ahead past consecutive disposal-3 skips before mutating `d.canvas` via `apply_leaves()`: if the next
      // non-skipped frame will not fit in the remaining budget, break now so `last_rendered` stays intact to publish.
      if bounded && local_decoded > 0 {
        let mut next_j = j + 1
        while next_j < k && next_j < count && self.frame_meta[next_j].disposal == b'\x03' {
          next_j = next_j + 1
        }
        if next_j < count && self.frame_meta[next_j].cost_px > budget - spent.val {
          completed = false
          break
        }
      }
      d.apply_leaves()
      d.at = fm.next_at
      d.decoded = j + 1
      last_rendered = -1
      continue
    }
    let cost = fm.cost_px
    if bounded && local_decoded > 0 && cost > budget - spent.val {
      completed = false
      break
    }
    d.decode_frame(fm.img_at, fm.next_at, fm.disposal.to_int(), fm.transparent)
    last_rendered = j
    local_decoded = local_decoded + 1
    if bounded {
      spent.val = if cost > budget - spent.val { budget } else { spent.val + cost }
    }
  }
  if !completed {
    if last_rendered >= 0 && !self.made[last_rendered] {
      self.publish_frame(last_rendered, d)
    }
    if t0 >= 0.0 {
      @hostapi.work_took("gif frame", @hostapi.work_began() - t0)
    }
    return last_rendered
  }
  self.publish_frame(k, d)
  if t0 >= 0.0 {
    @hostapi.work_took("gif frame", @hostapi.work_began() - t0)
  }
  k
}

///|
/// Frame `k` made, where it is not yet: its decoder taken on to it (the frames on the way decoded onto its canvas, not
/// made; begun again from the first where it is past it, or made again from its GIF where it was let go of:
/// trim_gif_frames), its pixels packed as `MBRAWPRE` premultiplied RGBA8888 (GIF alpha is binary 0/255 so straight ==
/// premultiplied, avoiding UI-thread PNG checksums and host PNG decoding; falls back to `png_of` if either side exceeds
/// 16384), put in image_data, and said to be here. The decoder let go once every frame is made.
fn GifCycle::make(self : GifCycle, k : Int) -> Unit {
  ignore(self.make_budgeted(k, Ref(0), 0, true))
}

///|
/// Which frame of a moving image is shown at `phase` (0 … 1) of its cycle.
fn moving_frame(m : GifCycle, phase : Double) -> Int {
  let t = phase * m.ends[m.ends.length() - 1]
  for k, e in m.ends {
    if t < e {
      return k
    }
  }
  m.ends.length() - 1
}

///|
/// RGBA pixels (straight) as a PNG, stored, not compressed: what a host decodes as any picture.
fn png_of(w : Int, h : Int, rgba : FixedArray[Byte]) -> Bytes {
  @pixels.png(w, h, rgba)
}
