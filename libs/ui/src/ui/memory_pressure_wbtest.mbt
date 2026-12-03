///|
test "memory_warning and background trim off-screen decoded images while preserving visible ones" {
  let shown : Ref[Array[String]] = Ref(["offscreen.jpg", "visible.jpg"])
  let t = Tester::new(
    fn(c) {
      for src in shown.val {
        c.image(src, w=Px(100.0), h=Px(100.0)) |> ignore
      }
    },
    images=[("offscreen.jpg", 256, 256), ("visible.jpg", 256, 256)],
  )
  t.draw()
  assert_true(image_cache.contains("offscreen.jpg"), msg="offscreen initially decoded")
  assert_true(image_cache.contains("visible.jpg"), msg="visible initially decoded")

  // Hide offscreen.jpg so only visible.jpg is drawn on the current frame.
  shown.val = ["visible.jpg"]
  t.draw()
  assert_true(image_cache.contains("offscreen.jpg"), msg="offscreen stays cached under normal budget")
  assert_true(image_cache.contains("visible.jpg"), msg="visible stays cached")

  // Memory warning on system channel drops offscreen.jpg while keeping visible.jpg.
  t.post(@hostapi.system_channel, "{\"memory_warning\":true}")
  t.draw()
  assert_true(!image_cache.contains("offscreen.jpg"), msg="memory_warning drops off-screen image")
  assert_true(image_cache.contains("visible.jpg"), msg="memory_warning preserves current-frame image")
  assert_eq(image_bytes.val, kept_bytes())

  // Re-show offscreen.jpg, then hide it and transition to background (app_state 0): background trim drops it.
  shown.val = ["offscreen.jpg", "visible.jpg"]
  t.draw()
  assert_true(image_cache.contains("offscreen.jpg"), msg="offscreen re-decoded when shown again")
  shown.val = ["visible.jpg"]
  t.draw()
  assert_true(image_cache.contains("offscreen.jpg"), msg="offscreen cached before background")
  on_app_state(0)
  assert_true(!image_cache.contains("offscreen.jpg"), msg="background entry drops off-screen image")
  assert_true(image_cache.contains("visible.jpg"), msg="background entry preserves current-frame image")
  assert_eq(image_bytes.val, kept_bytes())
}
