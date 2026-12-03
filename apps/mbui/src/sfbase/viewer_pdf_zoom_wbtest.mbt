///|
test "a PDF's page is asked for no more pixels than it is drawn at, zoomed no more than pdf_page_px_most" {
  assert_eq(pdf_page_px(366.0, 3.0, false), 1098)
  assert_eq(pdf_page_px(366.0 * 2.0, 3.0, true), 2196)
  assert_eq(pdf_page_px(944.0 * 5.0, 2.0, true), pdf_page_px_most)
}

///|
test "a point on a PDF's pages zoomed stays as far down its page, or its gap, or the head" {
  let tall = fn(_j : Int) { 100.0 }
  // (40 down the second block's page; from the first block, 150 down its top: 100 page, 12 gap, 38 more)
  assert_eq(pdf_spot(0, 150.0, 3, tall, 12.0), (1, 38.0))
  assert_eq(pdf_spot(2, -20.0, 3, tall, 12.0), (1, 92.0))
  assert_eq(pdf_spot(0, -30.0, 3, tall, 12.0), (0, -30.0))
  assert_eq(pdf_spot_now(38.0, 100.0, 200.0), 76.0)
  assert_eq(pdf_spot_now(106.0, 100.0, 200.0), 206.0)
  assert_eq(pdf_spot_now(-30.0, 100.0, 200.0), -30.0)
}
