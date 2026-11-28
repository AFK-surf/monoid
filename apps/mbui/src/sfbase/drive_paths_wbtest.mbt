///|
test "a Unix folder ending in a backslash keeps that character" {
  assert_eq(dv_absolute("/Users/lin/project\\", "notes"), "/Users/lin/project\\/notes")
  assert_eq(dv_root_label([], "/Users/lin/project\\"), "project\\")
}

///|
test "a Windows folder's trailing backslash remains a separator" {
  assert_eq(dv_absolute("C:\\Users\\Lin\\", "notes"), "C:\\Users\\Lin/notes")
  assert_eq(dv_root_label([], "C:\\Users\\Lin\\"), "Lin")
}

///|
test "drive_local_path joins absolute roots and rejects relative roots" {
  assert_eq(drive_local_path("/Users/me/work", "dir/a.txt"), "/Users/me/work/dir/a.txt")
  assert_eq(drive_local_path("/Users/me/work/", "/dir/a.txt"), "/Users/me/work/dir/a.txt")
  assert_eq(drive_local_path("/Users/lin/project\\", "notes"), "/Users/lin/project\\/notes")
  assert_eq(drive_local_path("C:\\Users\\Lin\\", "notes"), "C:\\Users\\Lin/notes")
  assert_eq(drive_local_path("/Users/me/work", ""), "/Users/me/work")
  assert_eq(drive_local_path("relative/root", "a.txt"), "")
}

///|
test "saved_key_drive distinguishes different mtimes for the same file" {
  let k1 = saved_key_drive("ws1/st1", "/data", "sub/a.zip", 1000.0)
  let k2 = saved_key_drive("ws1/st1", "/data", "sub/a.zip", 2000.0)
  assert_true(k1 != k2, msg="mtime change must produce a distinct saved key: \{k1} vs \{k2}")
}

///|
test "forget_saved clears both global saved_paths and all open viewers holding that path" {
  downloads_reset()
  let k1 = saved_key_chat("ws1/st1", "s1", "a.zip")
  let k2 = saved_key_chat("ws1/st1", "s2", "b.zip")
  saved_paths_put(k1, "/Downloads/a.zip")
  saved_paths_put(k2, "/Downloads/b.zip")
  viewer_saved_put(101, "/Downloads/a.zip")
  viewer_saved_put(102, "/Downloads/a.zip")
  viewer_saved_put(103, "/Downloads/b.zip")
  forget_saved("", "/Downloads/a.zip")
  assert_eq(saved_paths.get(k1), None)
  assert_eq(saved_paths.get(k2), Some("/Downloads/b.zip"))
  assert_eq(viewer_saved_at.get(101), None)
  assert_eq(viewer_saved_at.get(102), None)
  assert_eq(viewer_saved_at.get(103), Some("/Downloads/b.zip"))
  downloads_reset()
}

///|
test "Viewer::let_go prevents a late download.saved callback from repopulating viewer_saved_at" {
  downloads_reset()
  let t = @ui.Tester::new(fn(_) {  }, w=800.0, h=600.0, platform=0)
  t.set_reveals(true)
  let pending : Ref[((Result[Json, Json]) -> Unit)?] = Ref(None)
  let base = made_source()
  let src : Source = {
    ..base,
    call: fn(name, _params, done) {
      if name == "download.saved" {
        pending.val = Some(done)
      }
    },
  }
  let f = attachment_of({ "name": "a.zip", "path": "work/a.zip", "size": 128.0 })
  let vw = new_viewer("ws1/st1", "s1", f, None, NoSteps)
  vw.check_saved(src)
  assert_true(pending.val is Some(_), msg="expected download.saved call")
  vw.let_go()
  (pending.val.unwrap())(Ok({ "at": Json::string("/Downloads/a.zip") }))
  assert_eq(viewer_saved_at.get(vw.serial), None)
  assert_eq(vw.saved_path(), "")
  downloads_reset()
}
