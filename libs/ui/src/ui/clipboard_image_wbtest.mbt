// Vector pictures (SVG) copied to the clipboard are rasterized to PNG so native clipboards accept them.

///|
test "clipboard_set_image rasterizes opaque SVG via VecParsedPremul, reuses parsed cache, and outputs valid PNG" {
  let parse_calls : Ref[Int] = Ref(0)
  let draw_px : Array[Int] = []
  set_vector_pictures_parsed(fn(data) {
    ignore(data)
    parse_calls.val += 1
    Some(fn(px) {
      draw_px.push(px)
      let w = 2
      let h = 2
      // 4 opaque pixels: red, green, blue, white
      Some(
        (
          w,
          h,
          FixedArray::from_array([
            b'\xff', b'\x00', b'\x00', b'\xff',
            b'\x00', b'\xff', b'\x00', b'\xff',
            b'\x00', b'\x00', b'\xff', b'\xff',
            b'\xff', b'\xff', b'\xff', b'\xff',
          ]),
        ),
      )
    })
  })
  let t = Tester::new(fn(_) { () }, w=200.0, h=200.0)
  let h = @hostapi.host()
  let prev = h.clipboard_set_image
  let got : Array[Bytes] = []
  h.clipboard_set_image = fn(b) {
    got.push(b)
    prev(b)
  }
  let svg = b"<svg xmlns='http://www.w3.org/2000/svg' width='600' height='400'/>"
  // Pre-populate parsed cache as viewing a Mermaid chart does.
  ignore(host_bytes("mem:mermaid/c1", svg, 1024))
  assert_eq(parse_calls.val, 1)
  assert_true(clipboard_set_image(svg, natural_side=600.0))
  // Reused the cached parsed SVG without re-parsing and without adding an empty key.
  assert_eq(parse_calls.val, 1)
  assert_false(vector_parsed_cache.contains(""))
  assert_eq(draw_px, [1024, 1200])
  assert_eq(got.length(), 1)
  assert_true(@pixels.is_png(got[0]), msg="expected PNG bytes on clipboard")
  match @pixels.decode_png(got[0]) {
    Some((w, h_px, rgba)) => {
      assert_eq((w, h_px), (2, 2))
      assert_eq(
        (rgba[0], rgba[1], rgba[2], rgba[3]),
        (b'\xff', b'\x00', b'\x00', b'\xff'),
      )
      assert_eq(
        (rgba[4], rgba[5], rgba[6], rgba[7]),
        (b'\x00', b'\xff', b'\x00', b'\xff'),
      )
      assert_eq(
        (rgba[8], rgba[9], rgba[10], rgba[11]),
        (b'\x00', b'\x00', b'\xff', b'\xff'),
      )
      assert_eq(
        (rgba[12], rgba[13], rgba[14], rgba[15]),
        (b'\xff', b'\xff', b'\xff', b'\xff'),
      )
    }
    None => fail("clipboard PNG failed to decode")
  }
  // Natural side above cap clamps to 4096; unknown natural side defaults to 2048.
  assert_true(clipboard_set_image(svg, natural_side=5000.0))
  assert_true(clipboard_set_image(svg))
  assert_eq(draw_px, [1024, 1200, 4096, 2048])
  h.clipboard_set_image = prev
  t.draw()
  set_vector_pictures(fn(_, _) { None })
}

///|
test "clipboard_set_image preserves alpha for translucent SVG, rejects unrasterizable SVG, and passes raster through" {
  let t = Tester::new(fn(_) { () }, w=200.0, h=200.0)
  let h = @hostapi.host()
  let prev = h.clipboard_set_image
  let got : Array[Bytes] = []
  h.clipboard_set_image = fn(b) {
    got.push(b)
    prev(b)
  }
  // Premultiplied translucent red (straight (255, 0, 0, 128) -> premul (128, 0, 0, 128)) + transparent pixel.
  set_vector_pictures_premul(fn(_, _) {
    Some(
      (
        2,
        1,
        FixedArray::from_array([
          b'\x80', b'\x00', b'\x00', b'\x80',
          b'\x00', b'\x00', b'\x00', b'\x00',
        ]),
      ),
    )
  })
  let svg = b"<svg xmlns='http://www.w3.org/2000/svg' width='2' height='1'/>"
  assert_true(clipboard_set_image(svg, natural_side=2.0))
  assert_eq(got.length(), 1)
  assert_true(@pixels.is_png(got[0]))
  match @pixels.decode_png(got[0]) {
    Some((w, h_px, rgba)) => {
      assert_eq((w, h_px), (2, 1))
      assert_eq(
        (rgba[0], rgba[1], rgba[2], rgba[3]),
        (b'\xff', b'\x00', b'\x00', b'\x80'),
      )
      assert_eq(
        (rgba[4], rgba[5], rgba[6], rgba[7]),
        (b'\x00', b'\x00', b'\x00', b'\x00'),
      )
    }
    None => fail("translucent clipboard PNG failed to decode")
  }
  // Unrasterizable SVG returns false without touching host clipboard.
  set_vector_pictures(fn(_, _) { None })
  assert_false(clipboard_set_image(svg))
  assert_eq(got.length(), 1)
  // Empty bytes return false.
  assert_false(clipboard_set_image(b""))
  assert_eq(got.length(), 1)
  // Raster bytes (JPEG) pass through unchanged.
  let jpg = b"\xff\xd8\xff\xe0fake-jpeg"
  assert_true(clipboard_set_image(jpg))
  assert_eq(got.length(), 2)
  assert_eq(got[1], jpg)
  // Ctx::copy_image also rasterizes SVG via VecStraight.
  set_vector_pictures(fn(_, _) {
    Some((1, 1, FixedArray::from_array([b'\x12', b'\x34', b'\x56', b'\xff'])))
  })
  g().copy_image(svg)
  assert_eq(got.length(), 3)
  assert_true(@pixels.is_png(got[2]))
  match @pixels.decode_png(got[2]) {
    Some((w, h_px, rgba)) => {
      assert_eq((w, h_px), (1, 1))
      assert_eq(
        (rgba[0], rgba[1], rgba[2], rgba[3]),
        (b'\x12', b'\x34', b'\x56', b'\xff'),
      )
    }
    None => fail("Ctx::copy_image SVG PNG failed to decode")
  }
  h.clipboard_set_image = prev
  t.draw()
  set_vector_pictures(fn(_, _) { None })
}
