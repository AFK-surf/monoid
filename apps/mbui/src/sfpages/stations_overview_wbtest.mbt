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
    assert_true(t.find("此 station 属于以下 workspace；完整模式下的管理员可管理它，只执行任务模式下仅按批准运行任务") is Some(_), msg=at)
    assert_true(t.find("星火工作室") is Some(_), msg=at)
    assert_true(t.find("主 workspace · 当前 · Owner: 林深 (lin@spark.test)") is Some(_), msg=at)
    assert_true(t.find("个人") is Some(_), msg=at)
    assert_true(t.find("加入的 workspace · Owner: 周宁 (zhou@lab.test)") is Some(_), msg=at)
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
    // Actually tap Willow's station row and verify it opens station detail.
    tap_words(t, "Willow")
    t.run_for(@ui.move_most_ms)
    assert_true(app.nav.top() == Setting(Station("ws1/st1")), msg=at + ": tapping station row opens its detail route")
    assert_true(t.find("查看当前 workspace 中每台 station 的在线状态、所属 workspace 以及各 workspace 的 owner。") is None, msg=at + ": left overview page")
    let after_faults = t.audit()
    assert_true(after_faults.is_empty(), msg=at + " after tap: " + after_faults.join(" | "))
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

///|
test "stations_overview_summary counts stations homed here and shared elsewhere plus shared rigs" {
  let stations : Array[Json] = [
    { "id": "st-home-shared", "online": true, "joined": false },
    { "id": "st-home-only", "online": false, "joined": false },
  ]
  let rigs : Array[Json] = [
    { "id": "rig-shared", "reached": true },
  ]
  let ws_view : Json = {
    "station_memberships": [
      { "id": "st-home-shared", "workspaces": [{ "workspace_name": "Home", "home": true, "here": true }, { "workspace_name": "Lab", "home": false }] },
      { "id": "st-home-only", "workspaces": [{ "workspace_name": "Home", "home": true, "here": true }] },
      { "id": "rig-shared", "workspaces": [{ "workspace_name": "Other", "home": true }, { "workspace_name": "Home", "home": false, "here": true }] },
    ],
  }
  assert_eq(stations_overview_summary(stations, rigs, ws_view=Some(ws_view)), "2/3 在线 · 2 台跨 workspace")
}

///|
test "offline station blocked pending safe mode still shows its Workspace memberships for managers" {
  let t = setting_tester(Station("ws1/st1"), 390.0, platform=2, mode="settings-station-unprotected-blocked", h=900.0)
  scrolled_to(t, 390.0, "Workspace")
  assert_true(t.find("Workspace") is Some(_))
  assert_true(t.find("星火工作室") is Some(_))
  assert_true(t.find("主 workspace · 当前 · Owner: 林深 (lin@spark.test)") is Some(_))
  let faults = t.audit()
  assert_true(faults.is_empty(), msg=faults.join(" | "))
}

///|
test "older cloud unavailable memberships shows explicit unavailable notice instead of partial list" {
  let msg = "当前云端版本暂不支持查看完整的所属 workspace 与 owner 信息"
  let over = fn(base : Source) -> Source {
    {
      ..base,
      topic_read: fn(name, params) {
        if name == "memberships" {
          {
            value: Some({
              "manages": true,
              "loading": false,
              "canJoin": true,
              "unavailable": Json::string(msg),
              "workspaces": [{ "workspace": "ws1", "name": "星火工作室", "home": true, "here": true, "line": "主 workspace" }],
            }),
            error: None,
            version: 1,
          }
        } else {
          base.topic(name, params).get().snapshot()
        }
      },
    }
  }
  let t_st = setting_tester(Station("ws1/st1"), 390.0, platform=2, mode="settings-station", over~)
  scrolled_to(t_st, 390.0, "Workspace")
  assert_true(t_st.find(msg) is Some(_))
  assert_true(t_st.find("Owner:") is None)
  let faults_st = t_st.audit()
  assert_true(faults_st.is_empty(), msg=faults_st.join(" | "))

  let t_ov = setting_tester(StationsOverview, 390.0, platform=2, mode="settings-stations", over~)
  assert_true(t_ov.find(msg) is Some(_))
  assert_true(t_ov.find("Owner:") is None)
  let faults_ov = t_ov.audit()
  assert_true(faults_ov.is_empty(), msg=faults_ov.join(" | "))
}
