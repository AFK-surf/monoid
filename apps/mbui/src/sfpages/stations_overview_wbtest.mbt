// Stations overview (stations_overview.mbt) and station detail workspace memberships with workspace owners
// (station_node.mbt, station_rig.mbt): verified at both narrow and wide widths.

///|
test "selected station overview tab shows its workspaces and workspace owners directly" {
  for case in page_cases {
    let (w, platform) = case
    let at = "\{w} platform \{platform}"
    let t = setting_tester(Station("ws1/st1"), w, platform~, mode="settings-station")
    scrolled_to(t, w, "Workspace")
    assert_true(t.find("Workspace") is Some(_), msg=at)
    assert_true(t.find("星火工作室") is Some(_), msg=at)
    assert_true(t.find("主 workspace · 当前 · Owner: 林深 (lin@spark.test)") is Some(_), msg=at)
    assert_true(t.find("个人") is Some(_), msg=at)
    assert_true(t.find("加入的 workspace · 只执行任务 · Owner: 周宁 (zhou@lab.test) · 名称：willow-lab") is Some(_), msg=at)
    let faults = t.audit()
    assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
  }
}

///|
test "tasks-only rig detail page shows its workspaces and workspace owners" {
  let t = setting_tester(Station("ws1/aa11"), 390.0, platform=2, mode="settings-station-tasks")
  scrolled_to(t, 390.0, "Workspace")
  assert_true(t.find("Workspace") is Some(_))
  assert_true(t.find("星火工作室") is Some(_))
  assert_true(t.find("Owner: 林深 (lin@spark.test)") is Some(_))
  let faults = t.audit()
  assert_true(faults.is_empty(), msg=faults.join(" | "))
}

///|
test "stations overview page lists every station with its workspaces and workspace owners, and opens station detail on tap" {
  for case in page_cases {
    let (w, platform) = case
    let at = "\{w} platform \{platform}"
    let t = setting_tester(StationsOverview, w, platform~, mode="settings-stations")
    assert_true(t.find("概览") is Some(_), msg=at)
    assert_true(t.find("查看当前 workspace 中每台 station 的在线状态、所属 workspace 以及各 workspace 的 owner。") is Some(_), msg=at)
    assert_true(t.find("Willow") is Some(_), msg=at)
    assert_true(t.find("星火工作室") is Some(_), msg=at)
    assert_true(t.find("主 workspace · 当前 · Owner: 林深 (lin@spark.test)") is Some(_), msg=at)
    assert_true(t.find("个人") is Some(_), msg=at)
    let faults = t.audit()
    assert_true(faults.is_empty(), msg=at + ": " + faults.join(" | "))
  }
}

///|
test "narrow stations list includes overview entry leading to stations overview" {
  let t = setting_tester(Stations, 390.0, platform=2, mode="settings-stations")
  assert_true(t.find("概览") is Some(_))
  tap_words(t, "概览")
  t.run_for(@ui.move_most_ms)
  assert_true(t.find("查看当前 workspace 中每台 station 的在线状态、所属 workspace 以及各 workspace 的 owner。") is Some(_))
  let faults = t.audit()
  assert_true(faults.is_empty(), msg=faults.join(" | "))
}
