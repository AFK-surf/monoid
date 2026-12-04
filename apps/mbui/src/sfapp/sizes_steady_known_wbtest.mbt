// What draws and still steps or jolts in these tests (mbui's sizes_steady.mbt: a height or a place in one frame, a
// speed off the frames round it, a dead stop, a turn back again soon), a file at a time: how many a Tester made in
// it may show. Each only falls: a jolt mended takes its file's number down, and a file at 0 leaves the list.
// Note: menu_node_wbtest.mbt itself is at 0; panel_live* tests create their Tester via menu_tester at menu_node_wbtest.mbt:13.

///|
fn init {
  @ui.sizes_steady_known([
    ("src/sfapp/home_wbtest.mbt", 1),
    ("src/sfapp/menu_node_wbtest.mbt", 1),
    ("src/sfapp/tape.mbt", 1),
  ])
}
