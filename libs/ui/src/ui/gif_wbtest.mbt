// A GIF that moves made a frame at a time as each is wanted (gif.mbt): each frame made the same bytes as all decoded at
// once, whenever and from wherever in its loop it is first shown; the decoder and png_of the same as those they replaced
// (kept here as they were, to compare with).

///|
/// `indices` LZW-coded as a GIF's image data (its sub-blocks, terminated) into `out`, codes from `min_code` + 1 bits.
fn lzw_coded(indices : Array[Int], min_code : Int, out : Array[Byte]) -> Unit {
  let clear = 1 << min_code
  let end = clear + 1
  let table : Map[Int, Int] = Map([])
  let mut size = min_code + 1
  let mut next = end + 1
  let mut acc = 0
  let mut bits = 0
  let bytes : Array[Byte] = []
  let emit = fn(code : Int) {
    acc = acc | (code << bits)
    bits = bits + size
    while bits >= 8 {
      bytes.push((acc & 0xFF).to_byte())
      acc = acc >> 8
      bits = bits - 8
    }
  }
  emit(clear)
  let mut cur = indices[0]
  for i in 1..<indices.length() {
    let k = indices[i]
    let key = cur * 256 + k
    match table.get(key) {
      Some(c) => cur = c
      None => {
        emit(cur)
        if next < 4096 {
          table[key] = next
          next = next + 1
          if next > (1 << size) && size < 12 {
            size = size + 1
          }
        } else {
          emit(clear)
          table.clear()
          size = min_code + 1
          next = end + 1
        }
        cur = k
      }
    }
  }
  emit(cur)
  emit(end)
  if bits > 0 {
    bytes.push((acc & 0xFF).to_byte())
  }
  let mut at = 0
  while at < bytes.length() {
    let n = imin(255, bytes.length() - at)
    out.push(n.to_byte())
    for i in at..<(at + n) {
      out.push(bytes[i])
    }
    at = at + n
  }
  out.push(b'\x00')
}

///|
/// A frame of a GIF made here: its rect, how it is left once shown, its transparent index (-1: none), how long it stays
/// (hundredths of a second), its own colour table's size (0: the global one's), whether it is interlaced, and its
/// indices (by `index`, at each of its pixels).
priv struct MadeFrame {
  x : Int
  y : Int
  w : Int
  h : Int
  disposal : Int
  transparent : Int
  delay : Int
  local_colors : Int
  interlaced : Bool
  index : (Int, Int) -> Int
}

///|
/// A GIF 8 by 6 of 4 colours whose frames are each of the ways a frame is drawn: whole; a rect inside the screen with
/// a transparent index, cleared once shown (2); a rect with its own colours, interlaced, the canvas put back once shown
/// (3); a strip interlaced with another transparent index, left (0); a rect past the screen's right edge put back (3),
/// saying under 20 ms (so 100); a rect of its own 2 colours, cleared (2). They end at 100, 150, 220, 250, 350 and 430 ms.
fn many_ways_gif() -> Bytes {
  let frames : Array[MadeFrame] = [
    { x: 0, y: 0, w: 8, h: 6, disposal: 1, transparent: -1, delay: 10, local_colors: 0, interlaced: false, index: fn(x, y) { (x + y) % 4 } },
    { x: 2, y: 1, w: 4, h: 3, disposal: 2, transparent: 0, delay: 5, local_colors: 0, interlaced: false, index: fn(x, y) { (x * y) % 4 } },
    { x: 1, y: 2, w: 5, h: 3, disposal: 3, transparent: -1, delay: 7, local_colors: 8, interlaced: true, index: fn(x, y) { (x + 2 * y) % 8 } },
    { x: 0, y: 0, w: 3, h: 6, disposal: 0, transparent: 1, delay: 3, local_colors: 0, interlaced: true, index: fn(x, y) { (x + 3 * y) % 4 } },
    { x: 6, y: 3, w: 4, h: 3, disposal: 3, transparent: -1, delay: 1, local_colors: 0, interlaced: false, index: fn(x, y) { (3 * x + y) % 4 } },
    { x: 3, y: 0, w: 2, h: 2, disposal: 2, transparent: -1, delay: 8, local_colors: 2, interlaced: false, index: fn(x, y) { (x + y) % 2 } },
  ]
  let out : Array[Byte] = []
  for b in [b'G', b'I', b'F', b'8', b'9', b'a'] {
    out.push(b)
  }
  let u16 = fn(v : Int) {
    out.push((v & 0xFF).to_byte())
    out.push((v >> 8).to_byte())
  }
  u16(8)
  u16(6)
  // (a global table of 4 colours)
  out.push(b'\x81')
  out.push(b'\x00')
  out.push(b'\x00')
  for c in [0x102030, 0xF04010, 0x20C040, 0x3050E0] {
    out.push((c >> 16).to_byte())
    out.push(((c >> 8) & 0xFF).to_byte())
    out.push((c & 0xFF).to_byte())
  }
  for f in frames {
    out.push(b'\x21')
    out.push(b'\xF9')
    out.push(b'\x04')
    out.push(((f.disposal << 2) | (if f.transparent >= 0 { 1 } else { 0 })).to_byte())
    u16(f.delay)
    out.push((if f.transparent >= 0 { f.transparent } else { 0 }).to_byte())
    out.push(b'\x00')
    out.push(b'\x2C')
    u16(f.x)
    u16(f.y)
    u16(f.w)
    u16(f.h)
    let bits = if f.local_colors == 8 { 3 } else if f.local_colors == 4 { 2 } else { 1 }
    let lf = (if f.local_colors > 0 { 0x80 | (bits - 1) } else { 0 }) | (if f.interlaced { 0x40 } else { 0 })
    out.push(lf.to_byte())
    for c in 0..<f.local_colors {
      out.push(((c * 37 + 11) & 0xFF).to_byte())
      out.push(((c * 91 + 5) & 0xFF).to_byte())
      out.push(((200 - c * 23) & 0xFF).to_byte())
    }
    let min_code = if f.local_colors == 8 { 3 } else { 2 }
    out.push(min_code.to_byte())
    let indices = []
    for y in interlace_rows(f.h, f.interlaced) {
      for x in 0..<f.w {
        indices.push((f.index)(x, y))
      }
    }
    lzw_coded(indices, min_code, out)
  }
  out.push(b'\x3B')
  Bytes::from_array(out)
}

///|
/// Which of `key`'s frames each picture drawn is (by the drawlist): its index, or -1 where it is `key` itself.
fn frames_drawn(t : Tester, key : String, n : Int) -> Array[Int] {
  let out = []
  for l in t.drawlist().split("\n") {
    if !l.has_prefix("image ") {
      continue
    }
    if l.contains("\"\{key}\"") {
      out.push(-1)
    }
    for k in 0..<n {
      if l.contains("\"\{key}#\{k}\"") {
        out.push(k)
      }
    }
  }
  out
}

///|
/// Which of moving image `m`'s frames are made.
fn made_of(m : GifCycle) -> Array[Bool] {
  Array::makei(m.made.length(), fn(i) { m.made[i] })
}

///|
/// A Tester showing GIF `key` while `shown` says so, twice: two pictures of it, of two sizes.
fn shown_twice(key : String, shown : Ref[Bool]) -> Tester {
  Tester::new(
    fn(c) {
      if shown.val {
        c.image(key, w=Px(16.0), h=Px(12.0), fade=false) |> ignore
        c.image(key, w=Px(40.0), h=Px(30.0), fade=false) |> ignore
      }
    },
    w=100.0,
    h=100.0,
  )
}

///|
/// The clock run on to the middle of frame `k`'s turn of moving image `m` (the next such moment), less `short`.
fn run_to_frame(t : Tester, m : GifCycle, k : Int, short : Double) -> Unit {
  let length = m.ends[m.ends.length() - 1]
  let from = if k == 0 { 0.0 } else { m.ends[k - 1] }
  let mid = (from + m.ends[k]) / 2.0 - short
  let at = t.time() - (t.time() / length).floor() * length
  let mut d = mid - at
  while d <= 0.0 {
    d = d + length
  }
  t.run_for(d)
}

fn gif_frame_encoded(w : Int, h : Int, rgba : FixedArray[Byte]) -> Bytes {
  match raw_premul_of(w, h, rgba) {
    Some(raw) => raw
    None => png_of(w, h, rgba)
  }
}

///|
/// What GIF `key` shows now (both of its pictures), held to the frame its loop is at and to the bytes that frame has
/// decoded with all the others at once (`eager`).
fn holds_frame(t : Tester, key : String, eager : GifFrames, k : Int) -> Unit raise {
  let m = moving_images.get(key).unwrap()
  let length = m.ends[m.ends.length() - 1]
  let at = t.time() - (t.time() / length).floor() * length
  assert_eq(moving_frame(m, at / length), k)
  assert_eq(frames_drawn(t, key, m.keys.length()), [k, k])
  assert_eq(image_data.get(m.keys[k]), Some(gif_frame_encoded(eager.w, eager.h, eager.frames[k])))
}

///|
test "a GIF's frames made as each is wanted: the same bytes as all decoded at once, first shown mid-loop, on into the next" {
  let data = many_ways_gif()
  let eager = gif_frames(data).unwrap()
  assert_eq(eager.frames.length(), 6)
  assert_eq(eager.delays, [100.0, 50.0, 70.0, 30.0, 100.0, 80.0])
  let shown = Ref(false)
  let t = shown_twice("mem:ways", shown)
  add_image("mem:ways", data)
  t.draw()
  let m = moving_images.get("mem:ways").unwrap()
  // (handed over: its first frame alone, encoded as MBRAWPRE)
  assert_eq(made_of(m), [true, false, false, false, false, false])
  let f0 = gif_frame_encoded(eager.w, eager.h, eager.frames[0])
  assert_true(f0.length() >= 16 && is_raw_premul(f0))
  assert_eq(image_data.get("mem:ways"), Some(f0))
  // first shown in frame 2's turn: it and the next made, the frames on the way to it decoded only
  run_to_frame(t, m, 2, a_moment_short)
  shown.val = true
  t.draw()
  assert_eq(made_of(m), [true, false, true, true, false, false])
  assert_true(!image_data.contains("mem:ways#1"))
  t.run_for(a_moment_on)
  holds_frame(t, "mem:ways", eager, 2)
  // each turn after it, past its end into the next lap
  for k in [3, 4, 5, 0, 1, 2, 3] {
    run_to_frame(t, m, k, 0.0)
    holds_frame(t, "mem:ways", eager, k)
  }
  // a whole loop shown: every frame made, its decoder let go
  assert_eq(made_of(m), [true, true, true, true, true, true])
  assert_eq(m.unmade, 0)
  assert_true(m.decoder is None)
}

///|
test "a GIF first shown at its last frame: the decoder past all the others, begun again for the next lap" {
  let data = many_ways_gif()
  let eager = gif_frames(data).unwrap()
  let shown = Ref(false)
  let t = shown_twice("mem:last", shown)
  add_image("mem:last", data)
  t.draw()
  let m = moving_images.get("mem:last").unwrap()
  run_to_frame(t, m, 5, a_moment_short)
  shown.val = true
  t.draw()
  assert_eq(made_of(m), [true, false, false, false, false, true])
  assert_eq(m.decoder.unwrap().decoded, 6)
  t.run_for(a_moment_on)
  holds_frame(t, "mem:last", eager, 5)
  for k in [0, 1, 2, 3, 4, 5, 0] {
    run_to_frame(t, m, k, 0.0)
    holds_frame(t, "mem:last", eager, k)
  }
  assert_true(m.decoder is None)
}

///|
/// GIF `key` shown by `t` from the middle of frame `k`'s turn, a moment short of it, held to that frame a moment on, and
/// put away again.
fn shown_once(t : Tester, shown : Ref[Bool], key : String, eager : GifFrames, k : Int) -> Unit raise {
  run_to_frame(t, moving_images.get(key).unwrap(), k, a_moment_short)
  shown.val = true
  t.draw()
  t.run_for(a_moment_on)
  holds_frame(t, key, eager, k)
  shown.val = false
  t.draw()
}

///|
test "a GIF scrolled away and shown again later, behind and ahead of where its decoder is: each time the frame of then" {
  let data = many_ways_gif()
  let eager = gif_frames(data).unwrap()
  let shown = Ref(false)
  let t = shown_twice("mem:back", shown)
  add_image("mem:back", data)
  t.draw()
  let m = moving_images.get("mem:back").unwrap()
  // shown at 3 (3 and 4 made: its decoder at 5), then away for laps
  shown_once(t, shown, "mem:back", eager, 3)
  assert_eq(m.decoder.unwrap().decoded, 5)
  t.run_for(away)
  // shown again at 1, behind it: begun again (1 and 2 made)
  shown_once(t, shown, "mem:back", eager, 1)
  assert_eq(made_of(m), [true, true, true, true, true, false])
  assert_eq(m.decoder.unwrap().decoded, 3)
  t.run_for(away * 2.0)
  // and at 5, ahead of it: the last made, its decoder let go
  shown_once(t, shown, "mem:back", eager, 5)
  assert_true(m.decoder is None)
  // (all made now: shown anywhere, the same)
  shown_once(t, shown, "mem:back", eager, 2)
}

///|
test "a GIF past gif_moving_budget streams: plays every frame across laps while keeping only frame 0 and the active window" {
  let data = many_ways_gif()
  let eager = gif_frames(data).unwrap()
  let shown = Ref(false)
  let t = shown_twice("mem:stream", shown)
  gif_moving_budget.val = 50
  add_image("mem:stream", data)
  t.draw()
  let m = moving_images.get("mem:stream").unwrap()
  assert_true(m.streaming)
  assert_eq(made_of(m), [true, false, false, false, false, false])
  run_to_frame(t, m, 0, a_moment_short)
  shown.val = true
  t.draw()
  t.run_for(a_moment_on)
  for k in [0, 1, 2, 3, 4, 5, 0, 1, 2] {
    if k != 0 || t.time() > m.ends[0] {
      run_to_frame(t, m, k, 0.0)
    }
    holds_frame(t, "mem:stream", eager, k)
    g().trim_images()
    let next = (k + 1) % m.keys.length()
    let mut made_n = 0
    for j in 0..<m.keys.length() {
      if m.made[j] {
        made_n = made_n + 1
      }
      if j != 0 && j != k && j != next {
        assert_true(!m.made[j], msg="frame \{j} kept at k=\{k}")
        assert_true(!image_data.contains(m.keys[j]), msg="data \{j} kept at k=\{k}")
        assert_true(!image_cache.contains(m.keys[j]), msg="cache \{j} kept at k=\{k}")
      }
    }
    assert_true(made_n <= 3, msg="made_n=\{made_n} at k=\{k}")
  }
  // hidden: every frame past 0 and the decoder are let go
  shown.val = false
  t.draw()
  t.frame()
  g().trim_images()
  assert_eq(made_of(m), [true, false, false, false, false, false])
  assert_eq(gif_expanded_bytes.val, 0)
  assert_true(m.decoder is None)
  // shown again mid-loop: resumes cleanly
  run_to_frame(t, m, 3, a_moment_short)
  shown.val = true
  t.draw()
  t.run_for(a_moment_on)
  holds_frame(t, "mem:stream", eager, 3)
}

///|
/// A GIF of `w` by `h` with `count` frames (100 ms each, 1 by 1 sub-rect alternating red and blue).
fn many_frames_gif(w : Int, h : Int, count : Int) -> Bytes {
  let out : Array[Byte] = [
    b'G', b'I', b'F', b'8', b'9', b'a',
    (w & 0xFF).to_byte(), ((w >> 8) & 0xFF).to_byte(),
    (h & 0xFF).to_byte(), ((h >> 8) & 0xFF).to_byte(),
    b'\x80', b'\x00', b'\x00',
    b'\xFF', b'\x00', b'\x00', b'\x00', b'\x00', b'\xFF',
  ]
  for k in 0..<count {
    let code = if k % 2 == 0 { b'\x44' } else { b'\x4C' }
    for b in [
      b'\x21', b'\xF9', b'\x04', b'\x00', b'\x0A', b'\x00', b'\x00', b'\x00',
      b'\x2C', b'\x00', b'\x00', b'\x00', b'\x00', b'\x01', b'\x00', b'\x01', b'\x00', b'\x00',
      b'\x02', b'\x02', code, b'\x01', b'\x00',
    ] {
      out.push(b)
    }
  }
  out.push(b'\x3B')
  Bytes::from_array(out)
}

///|
test "a GIF over 16M total pixels with a moderate frame size streams under the default budget" {
  // 500 x 500 x 65 = 16.25M pixels (> 16M gif_moving_most), single frame 250K (<= 4M gif_streaming_frame_most)
  let data = many_frames_gif(500, 500, 65)
  assert_eq(gif_frame_count(data), 65)
  assert_true(gif_frames(data) is None)
  let shown = Ref(false)
  let t = shown_twice("mem:over16m", shown)
  add_image("mem:over16m", data)
  t.draw()
  let m = moving_images.get("mem:over16m").unwrap()
  assert_true(m.streaming)
  assert_eq(m.keys.length(), 65)
  assert_true(m.made[0])
  assert_true(!m.made[1])
  // single frame over 4M pixels (4000 x 4000 x 2 = 32M total) is still shown still
  let huge = many_frames_gif(4000, 4000, 2)
  add_image("mem:huge-frame", huge)
  assert_true(!moving_images.contains("mem:huge-frame"))
}

///|
test "GIF frames decoded as before: a frame of each way drawn, and cut short anywhere" {
  let data = many_ways_gif()
  let now = gif_frames(data).unwrap()
  let before = gif_frames_before(data).unwrap()
  assert_eq((now.w, now.h, now.delays), (before.w, before.h, before.delays))
  assert_true(now.frames == before.frames)
  for l in 0..=data.length() {
    let cut = Bytes::from_array(Array::makei(l, fn(i) { data[i] }))
    let a = gif_frames(cut).map(fn(g) { (g.w, g.h, g.delays, g.frames) })
    let b = gif_frames_before(cut).map(fn(g) { (g.w, g.h, g.delays, g.frames) })
    assert_true(a == b, msg="cut at \{l}")
  }
}

///|
/// Builds a multi-frame GIF with 256-colour global table (min_code=8), full-frame & clipped sub-rects,
/// disposal 0/2/3, transparent and opaque frames, and interlaced/non-interlaced frames to exercise run-based LZW.
fn rich_lzw_gif(w : Int, h : Int) -> Bytes {
  let out : Array[Byte] = [
    b'G', b'I', b'F', b'8', b'9', b'a',
    (w & 0xFF).to_byte(), ((w >> 8) & 0xFF).to_byte(),
    (h & 0xFF).to_byte(), ((h >> 8) & 0xFF).to_byte(),
    b'\xF7', b'\x00', b'\x00', // global colour table, 256 entries
  ]
  for k in 0..<256 {
    out.push(((k * 37) & 0xFF).to_byte())
    out.push(((k * 73 + 17) & 0xFF).to_byte())
    out.push(((k * 109 + 53) & 0xFF).to_byte())
  }
  let emit_frame = fn(
    fx : Int,
    fy : Int,
    fw : Int,
    fh : Int,
    disposal : Int,
    transparent : Int,
    interlaced : Bool,
    seed : Int,
  ) {
    let gce_flags = ((disposal & 7) << 2) | (if transparent >= 0 { 1 } else { 0 })
    for b in [
      b'\x21', b'\xF9', b'\x04', gce_flags.to_byte(), b'\x05', b'\x00',
      (if transparent >= 0 { transparent } else { 0 }).to_byte(), b'\x00',
      b'\x2C',
      (fx & 0xFF).to_byte(), ((fx >> 8) & 0xFF).to_byte(),
      (fy & 0xFF).to_byte(), ((fy >> 8) & 0xFF).to_byte(),
      (fw & 0xFF).to_byte(), ((fw >> 8) & 0xFF).to_byte(),
      (fh & 0xFF).to_byte(), ((fh >> 8) & 0xFF).to_byte(),
      (if interlaced { b'\x40' } else { b'\x00' }),
      b'\x08', // min_code = 8 (clear=256, end=257)
    ] {
      out.push(b)
    }
    // Simple valid LZW encoder (9..12-bit codes; emits deferred clear after staying full at 4096 for 256 codes so both
    // the full-table stop-inserting path and post-full-table clear reset are exercised).
    let block : Array[Byte] = []
    let mut acc = 0
    let mut bits = 0
    let push_code = fn(code : Int, size : Int) {
      acc = acc | (code << bits)
      bits = bits + size
      while bits >= 8 {
        block.push((acc & 0xFF).to_byte())
        acc = acc >> 8
        bits = bits - 8
        if block.length() == 255 {
          out.push(b'\xFF')
          for b in block {
            out.push(b)
          }
          block.clear()
        }
      }
    }
    let clear = 256
    let end = 257
    let mut size = 9
    let mut next = 258
    let mut full_codes = 0
    let dict : Map[Int, Int] = Map([])
    push_code(clear, size)
    let total = fw * fh
    let mut prev = -1
    for i in 0..<total {
      // High-entropy transitions mixed with short runs so 192x128 hits next == 4096 (full table + clear reset)
      let px = if seed == 6 {
        ((i * 73 + (i / 19) * 37 + (i % 13) * 19) ^ (i >> 3)) & 0xFF
      } else {
        let run_band = (i / 13) + seed
        if i % 17 < 10 { (run_band * 7) & 0xFF } else { ((i * 29 + seed * 13) & 0xFF) }
      }
      if prev < 0 {
        prev = px
      } else {
        let key = (prev << 8) | px
        match dict.get(key) {
          Some(c) => prev = c
          None => {
            push_code(prev, size)
            if next < 4096 {
              dict[key] = next
              next = next + 1
              if next > (1 << size) && size < 12 {
                size = size + 1
              }
            } else {
              full_codes = full_codes + 1
              if full_codes >= 256 {
                push_code(clear, size)
                dict.clear()
                size = 9
                next = 258
                full_codes = 0
              }
            }
            prev = px
          }
        }
      }
    }
    if prev >= 0 {
      push_code(prev, size)
    }
    push_code(end, size)
    if bits > 0 {
      block.push((acc & 0xFF).to_byte())
    }
    if !block.is_empty() {
      out.push(block.length().to_byte())
      for b in block {
        out.push(b)
      }
    }
    out.push(b'\x00')
  }
  // Frame 0: full opaque frame (disposal 1)
  emit_frame(0, 0, w, h, 1, -1, false, 1)
  // Frame 1: transparent sub-rect extending past right & bottom edges (clipped, disposal 2)
  emit_frame(w / 2, h / 2, w, h, 2, 0, false, 2)
  // Frame 2: interlaced transparent full frame (disposal 3)
  emit_frame(0, 0, w, h, 3, 7, true, 3)
  // Frame 3: opaque full frame after disposal 3 restore (disposal 2 full clear)
  emit_frame(0, 0, w, h, 2, -1, false, 4)
  // Frame 4: sub-rect starting completely right of canvas (fx >= w)
  emit_frame(w + 4, 0, 8, 8, 1, -1, false, 5)
  // Frame 5: full high-entropy opaque frame (disposal 1) exercising 4096 full LZW table + deferred clear
  emit_frame(0, 0, w, h, 1, -1, false, 6)
  out.push(b'\x3B')
  Bytes::from_array(out)
}

///|
test "GIF fast LZW + MBRAWPRE parity on 256-colour full 4096 LZW table, clipped rects, interlaced, disposal 0..3, truncation, and edge cases" {
  let (w, h) = (192, 128)
  let data = rich_lzw_gif(w, h)
  let now = gif_frames(data).unwrap()
  let before = gif_frames_before(data).unwrap()
  assert_eq((now.w, now.h, now.delays), (before.w, before.h, before.delays))
  assert_eq(now.frames.length(), 6)
  for k in 0..<now.frames.length() {
    assert_true(now.frames[k] == before.frames[k], msg="frame \{k} pixel mismatch")
    // Verify binary-alpha premul invariant on every pixel (A==0 -> RGB==0, else A==255)
    let f = now.frames[k]
    for p = 0; p < f.length(); p = p + 4 {
      let a = f[p + 3]
      assert_true(a == b'\x00' || a == b'\xFF', msg="frame \{k} non-binary alpha at \{p}")
      if a == b'\x00' {
        assert_true(f[p] == b'\x00' && f[p + 1] == b'\x00' && f[p + 2] == b'\x00')
      }
    }
  }
  // Verify Frame 5 (full 4096-entry LZW table + clear reset) decoded to exact source pixels, not just decoder parity
  let f5 = now.frames[5]
  for i in 0..<(w * h) {
    let px = ((i * 73 + (i / 19) * 37 + (i % 13) * 19) ^ (i >> 3)) & 0xFF
    let r = ((px * 37) & 0xFF).to_byte()
    let g = ((px * 73 + 17) & 0xFF).to_byte()
    let b = ((px * 109 + 53) & 0xFF).to_byte()
    let o = i * 4
    assert_eq((f5[o], f5[o + 1], f5[o + 2], f5[o + 3]), (r, g, b, b'\xFF'))
  }

  let assert_gif_parity = fn(g : Bytes, label : String) -> Unit raise {
    match (gif_frames(g), gif_frames_before(g)) {
      (None, None) => ()
      (Some(a), Some(b)) => {
        assert_eq((a.w, a.h, a.delays), (b.w, b.h, b.delays), msg="\{label}: meta")
        assert_eq(a.frames.length(), b.frames.length(), msg="\{label}: frame count")
        for k in 0..<a.frames.length() {
          assert_true(a.frames[k] == b.frames[k], msg="\{label}: frame \{k}")
        }
      }
      _ => fail("\{label}: Some/None mismatch")
    }
  }

  // Prefix truncation + deterministic byte mutation parity on rich_lzw_gif (smaller 32x24 to test every length)
  let small_rich = rich_lzw_gif(32, 24)
  for cut in 0..<=small_rich.length() {
    let prefix = small_rich[:cut].to_owned()
    assert_gif_parity(prefix, "rich truncation \{cut}")
  }
  let mut rng = 0x1234567
  for trial in 0..<48 {
    let mut_buf = FixedArray::makei(small_rich.length(), fn(i) { small_rich[i] })
    for _ in 0..<4 {
      rng = (rng * 1103515245 + 12345) & 0x7FFFFFFF
      let idx = 13 + (rng % (small_rich.length() - 13))
      rng = (rng * 1103515245 + 12345) & 0x7FFFFFFF
      mut_buf[idx] = ((rng >> 16) & 0xFF).to_byte()
    }
    let mutated = Bytes::from_array(mut_buf[:])
    assert_gif_parity(mutated, "mutation trial \{trial}")
  }

  // Adversarial / boundary cases: min_code=2, min_code=11, global_len=0 with no local table,
  // local table smaller than code (ci >= colours), fy >= h, and invalid code > next.
  let edge_gifs : Array[(String, Bytes)] = [
    // min_code = 2 (clear=4, end=5), 2x2 opaque
    (
      "min_code=2",
      Bytes::from_array([
        b'G', b'I', b'F', b'8', b'9', b'a', 2, 0, 2, 0, 0x81, 0, 0,
        255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0,
        0x2C, 0, 0, 0, 0, 2, 0, 2, 0, 0,
        2, 3, 0x44, 0x8C, 0x51, 0, 0x3B,
      ]),
    ),
    // min_code = 11 (clear=2048, end=2049, 12-bit codes) with 2-colour global table (exercises ci >= colours)
    (
      "min_code=11_and_ci_ge_colours",
      Bytes::from_array([
        b'G', b'I', b'F', b'8', b'9', b'a', 2, 0, 2, 0, 0x80, 0, 0,
        10, 20, 30, 40, 50, 60,
        0x2C, 0, 0, 0, 0, 2, 0, 2, 0, 0,
        11, 8, 0x00, 0x08, 0x00, 0x01, 0x00, 0x02, 0x01, 0x80, 0, 0x3B,
      ]),
    ),
    // global_len = 0, no local colour table
    (
      "global_len=0_no_lct",
      Bytes::from_array([
        b'G', b'I', b'F', b'8', b'9', b'a', 2, 0, 2, 0, 0x00, 0, 0,
        0x2C, 0, 0, 0, 0, 2, 0, 2, 0, 0,
        2, 2, 0x44, 0x01, 0, 0x3B,
      ]),
    ),
    // fy >= h (sub-rect completely below canvas)
    (
      "fy_ge_h",
      Bytes::from_array([
        b'G', b'I', b'F', b'8', b'9', b'a', 4, 0, 4, 0, 0x80, 0, 0,
        255, 0, 0, 0, 255, 0,
        0x2C, 0, 0, 8, 0, 2, 0, 2, 0, 0,
        2, 2, 0x44, 0x01, 0, 0x3B,
      ]),
    ),
    // invalid code > next (first code after clear is 7 > next=6 for min_code=2)
    (
      "invalid_code_gt_next",
      Bytes::from_array([
        b'G', b'I', b'F', b'8', b'9', b'a', 2, 0, 2, 0, 0x80, 0, 0,
        255, 0, 0, 0, 255, 0,
        0x2C, 0, 0, 0, 0, 2, 0, 2, 0, 0,
        2, 2, 0x3C, 0x00, 0, 0x3B,
      ]),
    ),
  ]
  for pair in edge_gifs {
    let (label, g) = pair
    assert_gif_parity(g, "edge \{label}")
  }
}

///|
test "png_of: the same bytes as the one it replaced, one pixel, a few, none, and rows of more than one deflate block" {
  let mut seed = 7
  for size in [(1, 1), (3, 2), (5, 0), (200, 100), (300, 300)] {
    let (w, h) = size
    let rgba = FixedArray::make(w * h * 4, b'\x00')
    for i in 0..<rgba.length() {
      seed = (seed * 1103515245 + 12345) & 0x7FFFFFFF
      rgba[i] = ((seed >> 16) & 0xFF).to_byte()
    }
    assert_true(png_of(w, h, rgba) == png_of_before(w, h, rgba), msg="\{w} by \{h}")
  }
  // (all 255: Adler-32's sums at their largest between remainders)
  let full = FixedArray::make(300 * 300 * 4, b'\xFF')
  assert_true(png_of(300, 300, full) == png_of_before(300, 300, full))
}

///|
/// png_of as it was (till 2026-11-11), to compare with: byte by byte into arrays, CRC-32 a bit at a time.
fn png_of_before(w : Int, h : Int, rgba : FixedArray[Byte]) -> Bytes {
  let out : Array[Byte] = []
  let u32 = fn(a : Array[Byte], v : Int) {
    a.push(((v >> 24) & 0xFF).to_byte())
    a.push(((v >> 16) & 0xFF).to_byte())
    a.push(((v >> 8) & 0xFF).to_byte())
    a.push((v & 0xFF).to_byte())
  }
  let chunk = fn(kind : String, body : Array[Byte]) {
    u32(out, body.length())
    let start = out.length()
    for ch in kind {
      out.push(ch.to_int().to_byte())
    }
    out.append(body)
    let mut crc = 0xFFFFFFFFU
    for i in start..<out.length() {
      crc = crc ^ out[i].to_uint()
      for _ in 0..<8 {
        crc = if (crc & 1U) != 0U { 0xEDB88320U ^ (crc >> 1) } else { crc >> 1 }
      }
    }
    u32(out, (crc ^ 0xFFFFFFFFU).reinterpret_as_int())
  }
  for b in [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] {
    out.push(b.to_byte())
  }
  let head : Array[Byte] = []
  u32(head, w)
  u32(head, h)
  for b in [8, 6, 0, 0, 0] {
    head.push(b.to_byte())
  }
  chunk("IHDR", head)
  let raw : Array[Byte] = []
  for y in 0..<h {
    raw.push(b'\x00')
    for x in 0..<(w * 4) {
      raw.push(rgba[y * w * 4 + x])
    }
  }
  let z : Array[Byte] = [b'\x78', b'\x01']
  let mut at = 0
  while at < raw.length() || at == 0 {
    let n = imin(raw.length() - at, 65535)
    z.push((if at + n >= raw.length() { 1 } else { 0 }).to_byte())
    z.push((n & 0xFF).to_byte())
    z.push((n >> 8).to_byte())
    z.push((n.lnot() & 0xFF).to_byte())
    z.push(((n.lnot() >> 8) & 0xFF).to_byte())
    for i in at..<(at + n) {
      z.push(raw[i])
    }
    at = at + n
    if n == 0 {
      break
    }
  }
  let mut a = 1
  let mut b = 0
  for v in raw {
    a = (a + v.to_int()) % 65521
    b = (b + a) % 65521
  }
  u32(z, (b << 16) | a)
  chunk("IDAT", z)
  chunk("IEND", [])
  Bytes::from_array(out)
}

///|
/// gif_frames as it was (till 2026-11-11), to compare with: its sub-blocks joined into an array, its indices pushed
/// into another, the canvas copied whole for each frame.
fn gif_frames_before(data : Bytes) -> GifFrames? {
  guard gif_screen(data) is Some((w, h, start)) else { return None }
  let count = gif_frame_count(data)
  if count == 0 || count > gif_moving_most / (w * h) {
    return None
  }
  let n = data.length()
  let u8 = fn(i : Int) { gif_u8(data, i) }
  let u16 = fn(i : Int) { u8(i) | (u8(i + 1) << 8) }
  let global : Array[Int] = []
  if (u8(10) & 0x80) != 0 {
    for k in 0..<((start - 13) / 3) {
      global.push((u8(13 + 3 * k) << 16) | (u8(13 + 3 * k + 1) << 8) | u8(13 + 3 * k + 2))
    }
  }
  let canvas = FixedArray::make(w * h * 4, b'\x00')
  let frames : Array[FixedArray[Byte]] = []
  let delays : Array[Double] = []
  let mut delay = 0.0
  let mut transparent = -1
  let mut disposal = 0
  let sub_blocks = fn(p : Int, each : (Int, Int) -> Unit) -> Int {
    let mut p = p
    while p < n && data[p] != b'\x00' {
      let len = data[p].to_int()
      each(p + 1, len)
      p = p + len + 1
    }
    p + 1
  }
  let extension = fn(at : Int) {
    let p = at + 1
    if u8(at) == 0xF9 && u8(p) >= 4 {
      let f = u8(p + 1)
      disposal = (f >> 2) & 7
      delay = u16(p + 2).to_double() * 10.0
      transparent = if (f & 1) != 0 { u8(p + 4) } else { -1 }
    }
  }
  let image = fn(at : Int) {
    let fx = u16(at + 1)
    let fy = u16(at + 3)
    let fw = u16(at + 5)
    let fh = u16(at + 7)
    let lf = u8(at + 9)
    let mut p = at + 10
    let table = if (lf & 0x80) != 0 {
      let size = 1 << ((lf & 7) + 1)
      let t = []
      for k in 0..<size {
        t.push((u8(p + 3 * k) << 16) | (u8(p + 3 * k + 1) << 8) | u8(p + 3 * k + 2))
      }
      p = p + 3 * size
      t
    } else {
      global
    }
    let interlaced = (lf & 0x40) != 0
    let min_code = u8(p)
    let lzw : Array[Byte] = []
    sub_blocks(p + 1, fn(s, len) {
      for k in 0..<len {
        if s + k < n {
          lzw.push(data[s + k])
        }
      }
    })
    |> ignore
    let indices = lzw_decode_before(lzw, min_code, fw * fh)
    let before = if disposal == 3 { Some(canvas.copy()) } else { None }
    let rows = interlace_rows(fh, interlaced)
    for r in 0..<fh {
      let y = fy + rows[r]
      if y >= h {
        continue
      }
      for x in 0..<fw {
        let k = r * fw + x
        if k >= indices.length() {
          break
        }
        let ci = indices[k]
        if ci == transparent || ci >= table.length() || fx + x >= w {
          continue
        }
        let rgb = table[ci]
        let o = (y * w + fx + x) * 4
        canvas[o] = ((rgb >> 16) & 0xFF).to_byte()
        canvas[o + 1] = ((rgb >> 8) & 0xFF).to_byte()
        canvas[o + 2] = (rgb & 0xFF).to_byte()
        canvas[o + 3] = b'\xFF'
      }
    }
    frames.push(canvas.copy())
    delays.push(if delay < 20.0 { gif_least_ms } else { delay })
    if disposal == 2 {
      for y in fy..<imin(fy + fh, h) {
        for x in fx..<imin(fx + fw, w) {
          let o = (y * w + x) * 4
          for c in 0..<4 {
            canvas[o + c] = b'\x00'
          }
        }
      }
    } else if before is Some(was) {
      was.blit_to(canvas, len=canvas.length())
    }
    delay = 0.0
    transparent = -1
    disposal = 0
  }
  gif_blocks(data, start, extension, image)
  Some({ w, h, frames, delays })
}

///|
/// lzw_decode as it was (gif_frames_before's).
fn lzw_decode_before(data : Array[Byte], min_code : Int, most : Int) -> Array[Int] {
  let out : Array[Int] = []
  if min_code < 2 || min_code > 11 {
    return out
  }
  let clear = 1 << min_code
  let end = clear + 1
  let prefix = FixedArray::make(4096, -1)
  let suffix = FixedArray::make(4096, 0)
  let first = FixedArray::make(4096, 0)
  for k in 0..<clear {
    suffix[k] = k
    first[k] = k
  }
  let mut size = min_code + 1
  let mut next = end + 1
  let mut prev = -1
  let mut bits = 0
  let mut acc = 0
  let stack = FixedArray::make(4097, 0)
  let mut i = 0
  while i < data.length() && out.length() < most {
    acc = acc | (data[i].to_int() << bits)
    bits = bits + 8
    i = i + 1
    while bits >= size && out.length() < most {
      let code = acc & ((1 << size) - 1)
      acc = acc >> size
      bits = bits - size
      if code == clear {
        size = min_code + 1
        next = end + 1
        prev = -1
        continue
      }
      if code == end {
        return out
      }
      let known = code < next
      if !known && (code != next || prev < 0) {
        return out
      }
      let mut c = if known { code } else { prev }
      let mut top = 0
      if !known {
        stack[top] = first[prev]
        top = top + 1
      }
      while c >= 0 && top < 4097 {
        stack[top] = suffix[c]
        top = top + 1
        c = prefix[c]
      }
      let head = stack[top - 1]
      while top > 0 && out.length() < most {
        top = top - 1
        out.push(stack[top])
      }
      if prev >= 0 && next < 4096 {
        prefix[next] = prev
        suffix[next] = head
        first[next] = first[prev]
        next = next + 1
        if next == (1 << size) && size < 12 {
          size = size + 1
        }
      }
      prev = code
    }
  }
  out
}

///|
/// A moment into a frame's turn after it is first shown, and how far short of the middle of its turn it is shown from.
let a_moment_on : Double = 10.0

///|
let a_moment_short : Double = 5.0

///|
/// How long a GIF is put away before it is shown again: more than two of its loops.
let away : Double = 1000.0

///|
test "re-handing identical GIF bytes via add_image or image_bytes preserves decoded frames and textures" {
  let data = many_ways_gif()
  let shown = Ref(true)
  let t = shown_twice("mem:same-gif", shown)
  add_image("mem:same-gif", data)
  t.draw()
  let m = moving_images.get("mem:same-gif").unwrap()
  for k in [0, 1, 2, 3, 4, 5] {
    run_to_frame(t, m, k, 0.0)
  }
  assert_eq(made_of(m), [true, true, true, true, true, true])
  let loads_before = t.image_loads().length()
  let expanded_before = gif_expanded_bytes.val
  assert_true(expanded_before > 0)
  // Fresh Bytes copy with identical contents (exercises content equality, not just physical_equal)
  let copy = Bytes::from_array(Array::makei(data.length(), fn(i) { data[i] }))
  add_image("mem:same-gif", copy)
  t.draw()
  assert_eq(made_of(moving_images.get("mem:same-gif").unwrap()), [true, true, true, true, true, true])
  assert_eq(gif_expanded_bytes.val, expanded_before)
  assert_eq(t.image_loads().length(), loads_before)
  // Different bytes still replace and invalidate
  add_image("mem:same-gif", b"\x89PNG still")
  assert_true(!moving_images.contains("mem:same-gif"))
  assert_eq(gif_expanded_bytes.val, 0)
}

///|
test "moving_key bucket change requests host decodes only for want and next (no N-frame decode storm)" {
  let data = many_frames_gif(4, 4, 20)
  let box_px = Ref(16.0)
  let t = Tester::new(
    fn(c) { c.image("mem:storm", w=Px(box_px.val), h=Px(box_px.val), fade=false) |> ignore },
    w=300.0,
    h=300.0,
    finish=false,
  )
  add_image("mem:storm", data)
  t.draw()
  let m = moving_images.get("mem:storm").unwrap()
  // Decode and finish every frame at the initial small bucket (16pt * 2 = 32px)
  for k in 0..<20 {
    run_to_frame(t, m, k, 0.0)
    for e in image_cache.get(m.keys[k]).unwrap_or([]) {
      if e.state == 0 {
        t.finish(1, e.id)
      }
    }
    let next = (k + 1) % 20
    for e in image_cache.get(m.keys[next]).unwrap_or([]) {
      if e.state == 0 {
        t.finish(1, e.id)
      }
    }
  }
  assert_true(made_of(m).iter().all(fn(x) { x }))
  // Jump to frame 10 and jump display size into a larger bucket (150pt * 2 = 300px)
  run_to_frame(t, m, 10, a_moment_short)
  let loads_before = t.image_loads().length()
  box_px.val = 150.0
  t.draw()
  let added_loads = t.image_loads().length() - loads_before
  // Must only issue host decodes for want (10) and next (11), never all 20 frames
  assert_true(added_loads <= 2, msg="expected <= 2 host loads on bucket resize, got \{added_loads}")
  // Every non-(10, 11) frame must have zero pending (state == 0) decodes
  for i in 0..<20 {
    if i != 10 && i != 11 {
      let pending = image_cache.get(m.keys[i]).unwrap_or([]).filter(fn(e) { e.state == 0 }).length()
      assert_eq(pending, 0, msg="unexpected decode started for frame \{i}")
    }
  }
}

///|
/// A GIF of `w` by `h` with `count` full-canvas frames (100 ms each, disposal 1) so each frame has `cost_px = w * h`.
fn full_rect_frames_gif(w : Int, h : Int, count : Int) -> Bytes {
  let out : Array[Byte] = [
    b'G', b'I', b'F', b'8', b'9', b'a',
    (w & 0xFF).to_byte(), ((w >> 8) & 0xFF).to_byte(),
    (h & 0xFF).to_byte(), ((h >> 8) & 0xFF).to_byte(),
    b'\x80', b'\x00', b'\x00',
    b'\xFF', b'\x00', b'\x00', b'\x00', b'\x00', b'\xFF',
  ]
  for k in 0..<count {
    let idx = Array::makei(w * h, fn(i) { (i + k) & 1 })
    for b in [
      b'\x21', b'\xF9', b'\x04', b'\x04', b'\x0A', b'\x00', b'\x00', b'\x00',
      b'\x2C', b'\x00', b'\x00', b'\x00', b'\x00',
      (w & 0xFF).to_byte(), ((w >> 8) & 0xFF).to_byte(),
      (h & 0xFF).to_byte(), ((h >> 8) & 0xFF).to_byte(),
      b'\x00', b'\x02',
    ] {
      out.push(b)
    }
    lzw_coded(idx, 2, out)
  }
  out.push(b'\x3B')
  Bytes::from_array(out)
}

///|
test "GifCycle::make_budgeted disposal-2 full-canvas jump (incl oversized rect + prior leaves==3) and disposal-3 skip are bit-exact" {
  let (w, h) = (64, 48)
  let data = rich_lzw_gif(w, h)
  let eager = gif_frames(data).unwrap()
  assert_eq(eager.frames.length(), 6)
  // Verify every frame target k=0..5 from a fresh GifCycle matches eager byte-for-byte
  for target in 0..<6 {
    forget_image("mem:jump")
    assert_true(add_gif("mem:jump", data))
    let m = moving_images.get("mem:jump").unwrap()
    let spent = Ref(0)
    assert_eq(m.make_budgeted(target, spent, 1_000_000, false), target)
    assert_eq(
      image_data.get(m.keys[target]),
      Some(gif_frame_encoded(eager.w, eager.h, eager.frames[target])),
      msg="target=\{target} mismatch",
    )
    // In rich_lzw_gif: frame 2 is disposal 3 (skipped when target > 2) and frame 3 is disposal 2 full-canvas clear
    // (so jumping to target 4 or 5 jumps directly to frame 4, skipping frames 1, 2, 3!).
    if target == 3 {
      // Skips frame 2 (disposal 3): only frames 1 and 3 decoded
      assert_eq(
        spent.val,
        m.frame_meta[1].cost_px + m.frame_meta[3].cost_px,
        msg="expected disposal-3 frame 2 to be skipped",
      )
    } else if target == 4 {
      // Jumps directly past disposal-2 full-canvas frame 3: only frame 4 decoded
      assert_eq(spent.val, m.frame_meta[4].cost_px, msg="expected disposal-2 full-canvas jump past frame 3")
    } else if target == 5 {
      // Jumps directly past frame 3: only frames 4 and 5 decoded
      assert_eq(
        spent.val,
        m.frame_meta[4].cost_px + m.frame_meta[5].cost_px,
        msg="expected disposal-2 full-canvas jump to frame 4..5",
      )
    }
    // Verify decoder `at` stays synchronized with `next_at` after direct decode / skip / jump
    match m.decoder {
      Some(d) => assert_eq(d.at, m.frame_meta[target].next_at)
      None => ()
    }
    forget_image("mem:jump")
  }
  // Edge case: frame 0 leaves==3, frame 1 has oversized disposal-2 rect (fw > w, fh > h), jump straight to frame 2.
  let out : Array[Byte] = [
    b'G', b'I', b'F', b'8', b'9', b'a',
    b'\x04', b'\x00', b'\x04', b'\x00',
    b'\x80', b'\x00', b'\x00',
    b'\xFF', b'\x00', b'\x00', b'\x00', b'\xFF', b'\x00',
  ]
  let emit = fn(fx : Int, fy : Int, fw : Int, fh : Int, disp : Int, fill : Int) {
    for b in [
      b'\x21', b'\xF9', b'\x04', ((disp & 7) << 2).to_byte(), b'\x0A', b'\x00', b'\x00', b'\x00',
      b'\x2C',
      (fx & 0xFF).to_byte(), ((fx >> 8) & 0xFF).to_byte(),
      (fy & 0xFF).to_byte(), ((fy >> 8) & 0xFF).to_byte(),
      (fw & 0xFF).to_byte(), ((fw >> 8) & 0xFF).to_byte(),
      (fh & 0xFF).to_byte(), ((fh >> 8) & 0xFF).to_byte(),
      b'\x00', b'\x02',
    ] {
      out.push(b)
    }
    lzw_coded(Array::make(fw * fh, fill), 2, out)
  }
  emit(0, 0, 4, 4, 3, 0) // frame 0: disposal 3 (sets leaves == 3)
  emit(0, 0, 6, 7, 2, 1) // frame 1: oversized disposal 2 (fw=6 > w=4, fh=7 > h=4) -> clears_canvas == true
  emit(1, 1, 2, 2, 1, 1) // frame 2: small rect over cleared canvas
  out.push(b'\x3B')
  let edge_data = Bytes::from_array(out)
  let edge_eager = gif_frames_before(edge_data).unwrap()
  assert_true(add_gif("mem:jump-edge", edge_data))
  let me = moving_images.get("mem:jump-edge").unwrap()
  assert_true(me.frame_meta[1].clears_canvas)
  let edge_spent = Ref(0)
  assert_eq(me.make_budgeted(2, edge_spent, 1_000_000, false), 2)
  assert_eq(edge_spent.val, 4) // only 2x2 frame 2 decoded, skipped frame 1 despite prior leaves == 3
  assert_eq(image_data.get(me.keys[2]), Some(gif_frame_encoded(edge_eager.w, edge_eager.h, edge_eager.frames[2])))
  forget_image("mem:jump-edge")
}

///|
test "per-frame GIF decode pixel budget spreads catch-up, publishes intermediate frame fail-open, and prices sub-rects" {
  // Small 1x1 sub-rect GIF on 8x8 canvas is priced by clipped rect area (1 px), not full canvas (64 px)
  let sub_data = many_frames_gif(8, 8, 4)
  assert_true(add_gif("mem:sub-cost", sub_data))
  assert_eq(moving_images.get("mem:sub-cost").unwrap().frame_meta[1].cost_px, 1)
  forget_image("mem:sub-cost")

  let data = full_rect_frames_gif(8, 8, 12)
  let eager = gif_frames(data).unwrap()
  let playing = Ref(false)
  let t = Tester::new(
    fn(c) {
      c.image("mem:budget", w=Px(16.0), h=Px(16.0), fade=false, still=!playing.val) |> ignore
    },
    w=100.0,
    h=100.0,
  )
  add_image("mem:budget", data)
  // Warm up frame 0 as a still image so the first animated draw runs strictly 1 frame without an owed image_done frame.
  t.draw()
  let m = moving_images.get("mem:budget").unwrap()
  assert_eq(m.decoder.unwrap().decoded, 1)
  // Budget = 128 px (2 frames of 8x8 = 64 px per paint). Jump mid-loop to frame 9 (10 frames away).
  gif_frame_pixel_budget.val = 128
  run_to_frame(t, m, 9, a_moment_short)
  let frame_before = t.ctx().frame_no
  playing.val = true
  t.draw()
  // Each drawn frame decodes only 2 frames (budget=128 / 64 px), publishes its intermediate frame fail-open, and
  // leaves frame 9 unmade while scheduling the next catch-up wake.
  let frames_drawn = t.ctx().frame_no - frame_before
  assert_true(frames_drawn >= 1 && frames_drawn <= 3)
  assert_true(!m.made[9])
  assert_true(m.made[2])
  assert_eq(image_data.get(m.keys[2]), Some(gif_frame_encoded(eager.w, eager.h, eager.frames[2])))
  assert_eq(m.decoder.unwrap().decoded, 1 + 2 * frames_drawn)
  assert_true(t.ctx().wake_at > t.time())
  // Subsequent frames finish catching up and render exact bytes of frame 9
  for _ in 0..<8 {
    if m.made[9] {
      break
    }
    t.run_for(gif_budget_wake_ms)
  }
  assert_true(m.made[9])
  assert_eq(image_data.get(m.keys[9]), Some(gif_frame_encoded(eager.w, eager.h, eager.frames[9])))
}

///|
test "per-frame GIF budget guarantees forward progress on single frame > budget without wake spin and yields to shooting through moving_key" {
  let data = full_rect_frames_gif(8, 8, 6)
  let shown = Ref(false)
  let t = Tester::new(
    fn(c) {
      if shown.val {
        c.image("mem:oversize-budget", w=Px(16.0), h=Px(16.0), fade=false) |> ignore
      }
    },
    w=100.0,
    h=100.0,
  )
  add_image("mem:oversize-budget", data)
  t.draw()
  let m = moving_images.get("mem:oversize-budget").unwrap()
  gif_frame_pixel_budget.val = 32
  run_to_frame(t, m, 2, a_moment_short)
  shown.val = true
  t.draw()
  // Advance frames until both frame 2 (want) and frame 3 (next) are made
  for _ in 0..<6 {
    if m.made[2] && m.made[3] {
      break
    }
    t.run_for(gif_budget_wake_ms)
  }
  assert_true(m.made[2] && m.made[3], msg="single-frame > budget must still make want and next")
  // Once want and next are made, wake_at must match the frame turn end (not a 1ms catch-up spin)
  t.draw()
  assert_true(t.ctx().wake_at - t.time() > 2.0, msg="unexpected catch-up wake spin after want+next made")
  // Deterministic snapshot (`shooting.val = true`) through `moving_key` bypasses budget without polluting `gif_pixels_spent`
  let data3 = full_rect_frames_gif(8, 8, 12)
  let shoot_shown = Ref(false)
  let t3 = Tester::new(
    fn(c) {
      if shoot_shown.val {
        c.image("mem:shoot-budget", w=Px(16.0), h=Px(16.0), fade=false) |> ignore
      }
    },
    w=100.0,
    h=100.0,
  )
  add_image("mem:shoot-budget", data3)
  t3.draw()
  let m3 = moving_images.get("mem:shoot-budget").unwrap()
  gif_frame_pixel_budget.val = 32
  run_to_frame(t3, m3, 10, a_moment_short)
  shoot_shown.val = true
  shooting.val = true
  t3.draw()
  shooting.val = false
  assert_true(m3.made[10], msg="shooting through moving_key must bypass budget cap")
  assert_eq(t3.ctx().gif_pixels_spent, 0, msg="shooting must not pollute ctx.gif_pixels_spent")
}

///|
test "decode slower than playback advances displayed frame fail-open without freezing and converges across wrap-around" {
  let data = full_rect_frames_gif(8, 8, 10)
  let eager = gif_frames(data).unwrap()
  let playing = Ref(false)
  let t = Tester::new(
    fn(c) {
      c.image("mem:slow-cpu", w=Px(16.0), h=Px(16.0), fade=false, still=!playing.val) |> ignore
    },
    w=100.0,
    h=100.0,
  )
  add_image("mem:slow-cpu", data)
  t.draw()
  let m = moving_images.get("mem:slow-cpu").unwrap()
  // Budget = 64 px (strictly 1 frame per paint). Playback steps 150ms (> 100ms frame delay) every paint so want
  // advances faster than decode: fail-open publishing must keep advancing displayed frames instead of freezing on 0.
  gif_frame_pixel_budget.val = 64
  run_to_frame(t, m, 6, a_moment_short)
  playing.val = true
  let slow_step_ms = m.ends[0] * 1.5
  let mut max_made_past_zero = 0
  let mut saw_intermediate_published = false
  for _ in 0..<12 {
    t.draw()
    for k in 1..<10 {
      if m.made[k] && k > max_made_past_zero {
        max_made_past_zero = k
      }
    }
    if m.made[1] && !m.made[6] {
      saw_intermediate_published = true
    }
    t.run_for(slow_step_ms)
  }
  assert_true(saw_intermediate_published, msg="paused catch-up must publish intermediate frame fail-open")
  assert_true(max_made_past_zero >= 8, msg="slow-decode GIF froze instead of progressing: max_made=\{max_made_past_zero}")
  // Every published frame matches eager decode bit-for-bit
  for k in 0..<10 {
    if m.made[k] {
      assert_eq(image_data.get(m.keys[k]), Some(gif_frame_encoded(eager.w, eager.h, eager.frames[k])))
    }
  }
}

///|
test "multiple animated GIFs sharing frame budget never starve later GIFs" {
  let data_a = full_rect_frames_gif(8, 8, 10)
  let data_b = full_rect_frames_gif(8, 8, 10)
  let playing = Ref(false)
  let t = Tester::new(
    fn(c) {
      c.image("mem:fair-a", w=Px(16.0), h=Px(16.0), fade=false, still=!playing.val) |> ignore
      c.image("mem:fair-b", w=Px(16.0), h=Px(16.0), fade=false, still=!playing.val) |> ignore
    },
    w=100.0,
    h=100.0,
  )
  add_image("mem:fair-a", data_a)
  add_image("mem:fair-b", data_b)
  t.draw()
  let ma = moving_images.get("mem:fair-a").unwrap()
  let mb = moving_images.get("mem:fair-b").unwrap()
  // Tight 64 px budget (1 frame total): GIF A exhausts budget on every paint, yet GIF B must still decode 1 frame/paint.
  gif_frame_pixel_budget.val = 64
  run_to_frame(t, ma, 8, a_moment_short)
  let frame_before = t.ctx().frame_no
  playing.val = true
  t.draw()
  let frames_drawn = t.ctx().frame_no - frame_before
  assert_true(frames_drawn >= 1 && frames_drawn <= 3)
  assert_eq(ma.decoder.unwrap().decoded, 1 + frames_drawn)
  assert_eq(mb.decoder.unwrap().decoded, 1 + frames_drawn)
  assert_true(ma.made[1], msg="GIF A must publish its guaranteed frame")
  assert_true(mb.made[1], msg="GIF B must not be starved by GIF A exhausting the shared budget")
}

///|
test "GifCycle::make_budgeted matches gif_frames_before byte-for-byte across all truncation lengths" {
  let data = many_ways_gif()
  for l in 0..=data.length() {
    let cut = Bytes::from_array(Array::makei(l, fn(i) { data[i] }))
    let before = gif_frames_before(cut)
    forget_image("mem:trunc")
    let added = add_gif("mem:trunc", cut)
    match before {
      None => assert_true(!added, msg="trunc \{l}: expected non-GIF / <2 frames")
      Some(b) =>
        if b.frames.length() < 2 {
          assert_true(!added, msg="trunc \{l}: <2 frames should not register GifCycle")
        } else {
          assert_true(added, msg="trunc \{l}: expected GifCycle")
          let m = moving_images.get("mem:trunc").unwrap()
          assert_eq(m.keys.length(), b.frames.length(), msg="trunc \{l}: frame count mismatch")
          let last = b.frames.length() - 1
          let spent = Ref(0)
          assert_eq(m.make_budgeted(last, spent, 1_000_000, false), last, msg="trunc \{l}: make_budgeted")
          assert_eq(
            image_data.get(m.keys[last]),
            Some(gif_frame_encoded(b.w, b.h, b.frames[last])),
            msg="trunc \{l}: last frame pixel mismatch",
          )
        }
    }
    forget_image("mem:trunc")
  }
}

///|
test "alternating normal and disposal-3 frames with 1.5x frame budget still publish intermediate frames fail-open" {
  // 8x8 full-canvas frames (64 px each): odd frames disposal 1, even frames (>0) disposal 3; budget = 96 (1.5 frames).
  let (w, h) = (8, 8)
  let out : Array[Byte] = [
    b'G', b'I', b'F', b'8', b'9', b'a',
    w.to_byte(), b'\x00', h.to_byte(), b'\x00',
    b'\x80', b'\x00', b'\x00',
    b'\xFF', b'\x00', b'\x00', b'\x00', b'\x00', b'\xFF',
  ]
  for k in 0..<8 {
    let disp = if k > 0 && k % 2 == 0 { 3 } else { 1 }
    let idx = Array::makei(w * h, fn(i) { (i + k) & 1 })
    for b in [
      b'\x21', b'\xF9', b'\x04', ((disp & 7) << 2).to_byte(), b'\x0A', b'\x00', b'\x00', b'\x00',
      b'\x2C', b'\x00', b'\x00', b'\x00', b'\x00',
      w.to_byte(), b'\x00', h.to_byte(), b'\x00',
      b'\x00', b'\x02',
    ] {
      out.push(b)
    }
    lzw_coded(idx, 2, out)
  }
  out.push(b'\x3B')
  let data = Bytes::from_array(out)
  let eager = gif_frames_before(data).unwrap()
  assert_true(add_gif("mem:alt-disp3", data))
  let m = moving_images.get("mem:alt-disp3").unwrap()
  // Paint 1: decodes frame 1 (64 px <= 96), looks ahead past disposal-3 frame 2 to frame 3 (64 > remaining 32),
  // breaks BEFORE apply_leaves(), and publishes frame 1 bit-exact!
  let got1 = m.make_budgeted(7, Ref(0), 96, false)
  assert_eq(got1, 1)
  assert_true(m.made[1])
  assert_eq(image_data.get(m.keys[1]), Some(gif_frame_encoded(w, h, eager.frames[1])))
  // Paint 2: skips disposal-3 frame 2, decodes frame 3, publishes frame 3 bit-exact!
  let got2 = m.make_budgeted(7, Ref(0), 96, false)
  assert_eq(got2, 3)
  assert_true(m.made[3])
  assert_eq(image_data.get(m.keys[3]), Some(gif_frame_encoded(w, h, eager.frames[3])))
  // Paint 3 & 4: reaches frame 5 then target frame 7 bit-exact!
  assert_eq(m.make_budgeted(7, Ref(0), 96, false), 5)
  assert_eq(m.make_budgeted(7, Ref(0), 96, false), 7)
  assert_true(m.made[7])
  assert_eq(image_data.get(m.keys[7]), Some(gif_frame_encoded(w, h, eager.frames[7])))
  forget_image("mem:alt-disp3")
}

///|
/// GIF `key` shown fading in (an old view's picture, else a node of the window's tree's), streaming: the alpha each
/// frame past the first is drawn at as its turn begins, over two laps.
fn frames_faded_in(old : Bool, key : String) -> Array[(Int, Double)] raise {
  let data = many_ways_gif()
  let shown = Ref(false)
  let t = if old {
    Tester::new(
      fn(c) {
        if shown.val {
          c.image(key, w=Px(40.0), h=Px(30.0)) |> ignore
        }
      },
      w=100.0,
      h=100.0,
    )
  } else {
    let t = Tester::new(fn(_c) {  }, w=100.0, h=100.0)
    set_view_app(fn(root) {
      root.box(fn(n) {
        n.width(Is(Some(40.0))).height(Is(Some(30.0))).image(Is(Some((key, "", 4096)))).image_fades(Is(true)) |> ignore
      })
      |> ignore
    })
    t
  }
  gif_moving_budget.val = 50
  add_image(key, data)
  t.draw()
  let m = moving_images.get(key).unwrap()
  shown.val = true
  t.draw()
  t.run_for(image_fade_ms)
  let out = []
  for _ in 0..<2 {
    for k in 1..<m.keys.length() {
      // (a moment into its turn: decoded a turn ahead, but fading in from then were it to fade)
      run_to_frame(t, m, k, 0.0)
      let from = m.ends[k - 1]
      let length = m.ends[m.ends.length() - 1]
      let at = t.time() - (t.time() / length).floor() * length
      t.run_for(from + 1.0 - at + (if at > from + 1.0 { length } else { 0.0 }))
      assert_eq(frames_drawn(t, key, m.keys.length()), [k])
      for i in t.drawn_images() {
        out.push((k, i[8]))
      }
      g().trim_images()
    }
  }
  forget_image(key)
  out
}

///|
test "a GIF's frames are drawn whole as each turn comes, never fading in over nothing" {
  for old in [true, false] {
    let faded = frames_faded_in(old, if old { "mem:fade-old" } else { "mem:fade-tree" })
    assert_eq(faded.length(), 10, msg="old=\{old}")
    for f in faded {
      assert_eq(f.1, 1.0, msg="old=\{old}: frame \{f.0} drawn at \{f.1}")
    }
  }
}

///|
test "animated GIFs inside a scrolls list damage only their own rects without rebuilding list groups or triggering whole-window redraws" {
  let gif_a = many_frames_gif(8, 6, 6)
  let gif_b = many_frames_gif(8, 6, 6)
  let s = @view.Scroll::list()
  let t = Tester::new(fn(_c) {  }, w=1280.0, h=800.0)
  set_view_app(fn(root) {
    root.box(fn(col) {
      col
      .width(Is(Some(960.0)))
      .height(Is(Some(760.0)))
      .scrolls(s, fn(body) {
        for i in 0..<12 {
          body.box(fn(row) {
            row.height(Is(Some(140.0))).ground(Is(if i % 2 == 0 { 0xF5F5F7FFL } else { 0xFFFFFFFFL })).row(Is(true)) |> ignore
            row.box(fn(w) { w.words(Is("chat message row \{i}")) |> ignore }) |> ignore
            if i == 1 {
              row.box(fn(img) {
                img.width(Is(Some(160.0))).height(Is(Some(120.0))).image(Is(Some(("mem:chat-gif-a", "", 512)))).image_fades(Is(false)) |> ignore
              })
              |> ignore
            } else if i == 3 {
              row.box(fn(img) {
                img.width(Is(Some(160.0))).height(Is(Some(120.0))).image(Is(Some(("mem:chat-gif-b", "", 512)))).image_fades(Is(false)) |> ignore
              })
              |> ignore
            }
          })
          |> ignore
        }
      })
      |> ignore
    })
    |> ignore
  })
  add_image("mem:chat-gif-a", gif_a)
  add_image("mem:chat-gif-b", gif_b)
  t.draw()
  let m_a = moving_images.get("mem:chat-gif-a").unwrap()
  let frame_ms = m_a.ends[0]
  // Warm up row caches with looks_check enabled so Tester verifies keep_rows matches built-whole identically.
  t.run_for(frame_ms)
  t.run_for(frame_ms)
  // Disable looks_check for damage measurement: looks_looked flattens ride_spans on painted-alone frames before
  // h_present, which alternates flat vs grouped units only inside Tester's debug pass.
  t.check_looks(false)
  t.advance(frame_ms)
  t.frame()
  let groups_before = ride_groups_made.val
  let mut max_share = 0.0
  let mut whole_count = 0
  // Step directly across each GIF frame boundary and inspect every tick frame
  for _k in 1..<m_a.keys.length() {
    t.advance(frame_ms)
    t.frame()
    if presented_share.val > max_share {
      max_share = presented_share.val
    }
    if presented.why() == 5 {
      whole_count = whole_count + 1
    }
  }
  let groups_added = ride_groups_made.val - groups_before
  // Re-enable looks_check and verify scrolling a list with live GIFs still matches built-whole identically.
  t.check_looks(true)
  t.wheel(400.0, 300.0, -80.0)
  t.run_for(frame_ms)
  forget_image("mem:chat-gif-a")
  forget_image("mem:chat-gif-b")
  assert_eq(whole_count, 0, msg="GIF ticks triggered \{whole_count} whole-window redraws (max_share=\{max_share}, groups_added=\{groups_added})")
  assert_true(max_share < 0.06, msg="GIF ticks damaged \{max_share} of window (expected < 0.06; groups_added=\{groups_added})")
  assert_eq(groups_added, 0, msg="GIF ticks rebuilt \{groups_added} host groups")
}

///|
test "tree image moving_key matches draw_image decode_size and max_px without duplicate host bucket decodes" {
  let data = many_frames_gif(8, 6, 6)
  let t = Tester::new(fn(_c) {  }, w=400.0, h=400.0, scale=2.0)
  set_view_app(fn(root) {
    root.box(fn(img) {
      // Drawn at 240x135 (2x => 480px -> bucket 512), but image_for is 300x169 (2x => 600px -> bucket 1024),
      // matching image_reveal_node in a narrow chat pane.
      img
      .width(Is(Some(240.0)))
      .height(Is(Some(135.0)))
      .image_for(Is((300.0, 169.0)))
      .image(Is(Some(("mem:bucket-gif", "", 600))))
      .image_fades(Is(false))
      |> ignore
    })
    |> ignore
  })
  add_image("mem:bucket-gif", data)
  t.draw()
  let m = moving_images.get("mem:bucket-gif").unwrap()
  for k in 1..<6 {
    run_to_frame(t, m, k, 0.0)
  }
  // Every animated frame key (#1..#5) must be decoded into strictly 1 bucket (not both 512 and 1024).
  let mut multi_bucket = 0
  for k in 1..<6 {
    let entries = image_cache.get(m.keys[k]).unwrap_or([])
    if entries.length() > 1 {
      multi_bucket = multi_bucket + 1
    }
  }
  forget_image("mem:bucket-gif")
  assert_eq(multi_bucket, 0, msg="\{multi_bucket} GIF frames decoded at multiple buckets due to moving_key vs draw_image px mismatch")
}

///|
test "multiple animated GIFs with cached want respect shared gif_frame_pixel_budget when prefetching next" {
  let keys = ["mem:mg-0", "mem:mg-1", "mem:mg-2", "mem:mg-3", "mem:mg-4"]
  let t = Tester::new(
    fn(c) {
      for k in keys {
        c.image(k, w=Px(16.0), h=Px(16.0), fade=false) |> ignore
      }
    },
    w=200.0,
    h=200.0,
  )
  // 14 frames * 100 ms = 1400 ms cycle, so at t=1000 ms frame 10 is want, 11 is prefetched, and 12..13 are still unmade.
  for k in keys {
    add_image(k, full_rect_frames_gif(4, 4, 14))
  }
  // Warm up want and next for all 5 GIFs
  t.draw()
  let m0 = moving_images.get(keys[0]).unwrap()
  let len = m0.ends[m0.ends.length() - 1]
  let at = t.time() - (t.time() / len).floor() * len
  let mut cur = 0
  while cur + 1 < m0.ends.length() && m0.ends[cur] <= at {
    cur = cur + 1
  }
  let target_next = (cur + 2) % m0.keys.length()
  assert_true(m0.made[(cur + 1) % m0.keys.length()], msg="expected next frame \{cur + 1} already made after warm-up")
  assert_false(m0.made[target_next], msg="expected frame \{target_next} unmade before stepping")
  // Now constrain budget to 16 px (1 frame per paint) and step forward 1 GIF frame delay so want=cur+1 is already made,
  // while next=target_next is unmade for all 5 GIFs. `t.stepped()` avoids Tester's extra looks-compare verification repaint
  // so exactly one paint executes.
  let frame_ms = m0.ends[0]
  gif_frame_pixel_budget.val = 16
  t.advance(frame_ms)
  t.stepped()
  t.frame()
  let mut next_made = 0
  for k in keys {
    if moving_images.get(k).unwrap().made[target_next] {
      next_made = next_made + 1
    }
  }
  for k in keys {
    forget_image(k)
  }
  // Only 1 GIF should prefetch target_next in that single frame (not all 5 blowing past the 16 px budget)
  assert_eq(next_made, 1, msg="expected 1 GIF next prefetch under 16px budget, got \{next_made}")
}

///|
test "returning to a streaming GIF mid-loop does not fast-forward through intermediate catch-up frames" {
  let data = full_rect_frames_gif(8, 8, 20)
  let shown = Ref(true)
  let t = Tester::new(
    fn(c) {
      if shown.val {
        c.image("mem:switch-gif", w=Px(16.0), h=Px(16.0), fade=false) |> ignore
      }
    },
    w=100.0,
    h=100.0,
  )
  gif_moving_budget.val = 50
  add_image("mem:switch-gif", data)
  t.draw()
  let m = moving_images.get("mem:switch-gif").unwrap()
  assert_true(m.streaming)
  let frame_ms = m.ends[0]
  // Simulate switching away to another chat: hide GIF so trim_gif_frames drops its streaming decoder & frames.
  shown.val = false
  t.draw()
  g().trim_images()
  assert_true(m.decoder is None)
  // Advance to mid-loop (frame 15 of 20) while away.
  run_to_frame(t, m, 15, a_moment_short)
  // Constrain catch-up budget to 2 frames (128 px) per paint, simulating a real streaming GIF catching up over ~8 vsyncs.
  gif_frame_pixel_budget.val = 128
  shown.val = true
  // Track every distinct frame displayed across one frame delay (100 ms) of catch-up.
  let seen_frames : Array[Int] = []
  let prev_hook = frame_hook.val
  frame_hook.val = Some(fn() {
    for k in frames_drawn(t, "mem:switch-gif", m.keys.length()) {
      if !seen_frames.contains(k) {
        seen_frames.push(k)
      }
    }
  })
  t.draw()
  t.run_for(frame_ms)
  frame_hook.val = prev_hook
  // Count how many intermediate catch-up frames (strictly between 0 and 15) were flashed on screen or uploaded to host.
  let mut flashed_intermediate = 0
  for k in seen_frames {
    if k > 0 && k < 15 {
      flashed_intermediate = flashed_intermediate + 1
    }
  }
  let mut uploaded_intermediate = 0
  for k in 1..<15 {
    if image_cache.contains(m.keys[k]) {
      uploaded_intermediate = uploaded_intermediate + 1
    }
  }
  let seen_s = seen_frames.map(fn(x) { x.to_string() }).join(",")
  forget_image("mem:switch-gif")
  assert_eq(flashed_intermediate, 0, msg="fast-forwarded through \{flashed_intermediate} intermediate frames on return: \{seen_s}")
  assert_eq(uploaded_intermediate, 0, msg="uploaded \{uploaded_intermediate} throwaway intermediate catch-up frames to host")
}

///|
test "steady playback hitch on a streaming GIF holds previous ready frame without snapping back to frame 0 or tripping check_looks" {
  let data = full_rect_frames_gif(8, 8, 20)
  let t = Tester::new(
    fn(c) { c.image("mem:hitch-gif", w=Px(16.0), h=Px(16.0), fade=false) |> ignore },
    w=100.0,
    h=100.0,
  )
  gif_moving_budget.val = 50
  add_image("mem:hitch-gif", data)
  t.draw()
  let m = moving_images.get("mem:hitch-gif").unwrap()
  assert_true(m.streaming)
  let frame_ms = m.ends[0]
  // Play steadily into mid-loop (frame 6 -> 7, with next frame 8 ready in cache).
  run_to_frame(t, m, 6, a_moment_short)
  t.run_for(frame_ms)
  let before = frames_drawn(t, "mem:hitch-gif", m.keys.length())
  assert_true(!before.is_empty() && !before.contains(0), msg="expected mid-loop frame before hitch")
  // Constrain budget to 1 frame/paint and jump 3 GIF frame intervals in one vsync with default check_looks(true):
  // must keep showing the most recent ready mid-loop frame instead of snapping back to frame 0 or mismatching looks.
  gif_frame_pixel_budget.val = 64
  t.advance(frame_ms * 3.0)
  t.frame()
  let after = frames_drawn(t, "mem:hitch-gif", m.keys.length())
  let after_s = after.map(fn(x) { x.to_string() }).join(",")
  forget_image("mem:hitch-gif")
  assert_true(!after.is_empty(), msg="expected a frame drawn after hitch")
  assert_false(after.contains(0), msg="snapped back to frame 0 mid-loop after a steady-playback hitch: \{after_s}")
}
