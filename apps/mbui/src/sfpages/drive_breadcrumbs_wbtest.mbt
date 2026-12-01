///|
fn breadcrumb_reset() -> Unit {
  @sfbase.reset()
  reset()
  @sf.set_language(None)
  @sf.set_words(@sfbase.fill)
}

///|
test "Windows home breadcrumbs preserve the station's folder names and paths" {
  breadcrumb_reset()
  let way = way_of({ "home": "C:/Users/lin/", "path": "c:\\USERS\\LIN\\MySrc/Docs", "crumbs": [] })
  assert_eq(way, [
    (@sf.t("web-pages.drive.home"), "C:/Users/lin/"),
    ("MySrc", "c:\\USERS\\LIN\\MySrc"),
    ("Docs", "c:\\USERS\\LIN\\MySrc/Docs"),
  ])
}

///|
test "a sibling with the same prefix starts at the Windows drive" {
  breadcrumb_reset()
  let way = way_of({ "home": "C:/Users/lin/", "path": "C:\\Users\\Linus\\src" })
  assert_eq(way, [
    ("C:\\", "C:\\"),
    ("Users", "C:\\Users"),
    ("Linus", "C:\\Users\\Linus"),
    ("src", "C:\\Users\\Linus\\src"),
  ])
}

///|
test "Unix names keep literal backslashes and respect case" {
  breadcrumb_reset()
  let home = @sf.t("web-pages.drive.home")
  assert_eq(way_of({ "home": "/home/Lin", "path": "/home/Lin/a\\b" }), [(home, "/home/Lin"), ("a\\b", "/home/Lin/a\\b")])
  assert_eq(way_of({ "home": "/home/Lin", "path": "/home/lin" }), [("/", "/"), ("home", "/home"), ("lin", "/home/lin")])
}

///|
test "a Unix root home keeps the root link in its subfolders" {
  breadcrumb_reset()
  assert_eq(way_of({ "home": "/", "path": "/" }), [(@sf.t("web-pages.drive.home"), "/")])
  assert_eq(way_of({ "home": "/", "path": "/etc/service" }), [("/", "/"), ("etc", "/etc"), ("service", "/etc/service")])
}

///|
test "the picker uses the station's supplied breadcrumbs" {
  breadcrumb_reset()
  let way = way_of({
    "home": "C:/Users/lin/",
    "path": "C:\\Users\\lin\\src",
    "crumbs": [{ "name": "Source folder", "path": "C:\\src" }],
  })
  assert_eq(way, [("Source folder", "C:\\src")])
}

///|
test "a Windows share is one root and its folder links keep their spelling" {
  breadcrumb_reset()
  let way = way_of({ "home": "C:/Users/lin/", "path": "\\\\server\\share\\Team/Docs/" })
  assert_eq(way, [
    ("\\\\server\\share\\", "\\\\server\\share\\"),
    ("Team", "\\\\server\\share\\Team"),
    ("Docs", "\\\\server\\share\\Team/Docs/"),
  ])
}
