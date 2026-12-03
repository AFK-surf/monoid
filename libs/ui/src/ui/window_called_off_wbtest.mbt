// What went up last in the window, as what acts as the hand lets go reads it (View::window_called_off): one finger let
// go alone, not; called off by the system, or joined by another finger while it was down, so.

///|
test "a touch let go alone is no touch called off; one called off, or joined by another finger, is" {
  let seen : Array[Bool] = []
  let t = Tester::new(fn(_c) {  }, w=300.0, h=300.0, platform=1)
  set_view_app(fn(root) {
    root.box(fn(b) {
      b.width(Is(Some(300.0))).height(Is(Some(300.0))) |> ignore
      b.reacts(fn() { b.window_held() }, at_start=false, fn(down) {
        if !down {
          seen.push(b.window_called_off())
        }
      })
    })
    |> ignore
  })
  t.draw()
  // let go alone
  t.touch_raw(0, 1, 100.0, 100.0, t.time())
  t.draw()
  t.touch_raw(2, 1, 100.0, 100.0, t.time())
  t.draw()
  // called off
  t.touch_raw(0, 1, 100.0, 100.0, t.time())
  t.draw()
  t.touch_raw(3, 1, 100.0, 100.0, t.time())
  t.draw()
  // another finger down and up while it is down, then it let go
  t.touch_raw(0, 1, 100.0, 100.0, t.time())
  t.draw()
  t.touch_raw(0, 2, 200.0, 200.0, t.time())
  t.draw()
  t.touch_raw(2, 2, 200.0, 200.0, t.time())
  t.draw()
  t.touch_raw(2, 1, 100.0, 100.0, t.time())
  t.draw()
  // alone again: what came before forgotten
  t.touch_raw(0, 1, 100.0, 100.0, t.time())
  t.draw()
  t.touch_raw(2, 1, 100.0, 100.0, t.time())
  t.draw()
  assert_eq(seen, [false, true, true, false])
}
