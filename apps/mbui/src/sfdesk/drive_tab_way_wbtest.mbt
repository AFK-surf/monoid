// The 文件 tab's way on a Windows station (drive_tab.mbt ftab_trail, ftab_place_in): each step goes where it names.

///|
test "the tab's way on a Windows drive starts at the drive, and each step goes back to that folder" {
  // F:\ opened from the places, then 游戏 › 存档 gone into: dv_absolute writes F:/游戏/存档
  let way = ftab_trail(@sfbase.dv_absolute("F:\\", "游戏/存档"), "C:\\Users\\Lin")
  assert_eq(way.map(fn(w) { w.0 }), ["F:", "游戏", "存档"])
  assert_eq(way.map(fn(w) { w.1 }), ["F:\\", "F:\\游戏", "F:\\游戏\\存档"])
  // each step pressed stays under the drive opened, never a root read on the station's current drive (/F:)
  assert_eq(ftab_place_in("F:\\", way[0].1), ("F:\\", ""))
  assert_eq(ftab_place_in("F:\\", way[1].1), ("F:\\", "游戏"))
  assert_eq(ftab_place_in("F:\\", way[2].1), ("F:\\", "游戏/存档"))
  // the drive itself
  assert_eq(ftab_trail("F:\\", "C:\\Users\\Lin").map(fn(w) { w.1 }), ["F:\\"])
}

///|
test "the tab's way under a Windows home starts at 主目录, its case and separators aside" {
  let home = "C:\\Users\\Lin"
  let way = ftab_trail(@sfbase.dv_absolute("c:\\users\\lin", "Desktop"), home)
  assert_eq(way.map(fn(w) { w.1 }), [home, home + "\\Desktop"])
  assert_eq(ftab_place_in("c:\\users\\lin", way[0].1), ("c:\\users\\lin", ""))
  assert_eq(ftab_place_in("c:\\users\\lin", way[1].1), ("c:\\users\\lin", "Desktop"))
  // reached from C:\ instead: the way still from 主目录, each step under C:\
  let way = ftab_trail(@sfbase.dv_absolute("C:\\", "Users/Lin/Desktop"), home)
  assert_eq(way.map(fn(w) { w.1 }), [home, home + "\\Desktop"])
  assert_eq(ftab_place_in("C:\\", way[1].1), ("C:\\", "Users/Lin/Desktop"))
}

///|
test "the tab's way on macOS and Linux is as before" {
  let way = ftab_trail("/Volumes/盘/a", "/Users/lin")
  assert_eq(way.map(fn(w) { w.1 }), ["/", "/Volumes", "/Volumes/盘", "/Volumes/盘/a"])
  assert_eq(ftab_place_in("/Volumes/盘", "/Volumes/盘/a"), ("/Volumes/盘", "a"))
  assert_eq(ftab_place_in("/Volumes/盘", "/Volumes"), ("/Volumes", ""))
  assert_eq(ftab_place_in("/", "/Volumes"), ("/", "Volumes"))
}
