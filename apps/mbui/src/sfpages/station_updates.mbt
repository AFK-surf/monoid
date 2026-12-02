// The newer releases of a workspace's stations that wait for a person, offered as the app's own newer build is (the
// user, 2026-11-14: 「用户有 station 要更新并且没有开自动更新的情况下，应该也像客户端更新一样提示，点击有弹窗列出需要更新的
// station，可以分别决定更新」): the core's `stationUpdates` (an owner's or admin's, of the stations that do not update
// themselves), a key beside the app's update on 中屏 and 大屏 (sfdesk side_node.mbt) and on Home's bar on 小屏 (sfapp
// home_node.mbt), the app's own update mark, and pressed, their dialog: a row a station, dense (the user, 2026-11-14:
// 「信息密度太低，更新提示用跟 app 更新一样的图标」): its name, what runs and what is out, and 更新 at its end; under
// way how far, failed why and 重试. Each updated on its own.

///|
/// What the core says of workspace `ws`'s stations whose newer release waits for this person (its `stationUpdates`),
/// None till it is answered.
pub fn station_updates_now(core : Core, ws : String) -> Json? {
  (core.topic)("stationUpdates", { "scope": str(ws) }).get().value
}

///|
/// What their key says (2 台 station 有新版本; 1 台 station 正在更新 while all of them are under way): "" while none is
/// listed, and the key not shown.
pub fn station_updates_said(core : Core, ws : String) -> String {
  text(station_updates_now(core, ws), "labelText")
}

///|
/// The dialog of workspace `ws`'s stations whose newer release waits (a sheet from the foot on 小屏), over what is open:
/// one card, the app's own newer build first where one is offered too (app_update_row_node), a row a station
/// (station_update_row_node); a station updated, or turned to update itself, leaves it, and
/// with the last gone it closes.
pub fn station_updates_dialog(src : @sfbase.Source, core : Core, ws : String) -> Unit {
  let listed = fn() { items(station_updates_now(core, ws), "items") }
  let updatable = fn() {
    listed().filter(fn(it) {
      let station = text(Some(it), "station")
      flag(Some(it), "canUpdate") && !is_doing(core, ["software.update"], [("station", station), ("id", "station")])
    })
  }
  let app_queued = @signals.signal(false)
  let app_has_action = fn() {
    match @sfbase.update_as_row() {
      Some((_, _, action)) => action != ""
      None => false
    }
  }
  let app_actionable = fn() { !app_queued.get() && !@sfbase.update.checking.get() && app_has_action() }
  let run_app = fn() {
    if @sfbase.stale_build_now() {
      @sfbase.stale_build_action(src)
    } else {
      @sfbase.update_go(src)
    }
  }
  // (更新 where the app's own is among them, else the core's Station 更新)
  let title = fn() {
    if @sfbase.update_as_row() is Some(_) {
      @sf.t("desktop.update.update")
    } else {
      text(station_updates_now(core, ws), "titleText")
    }
  }
  @sf.panel_nodes(
    @signals.untracked(title),
    fn(v, close) {
      // (closed once none is left: none listed as it opened is none it closes for)
      let had = Ref(@signals.untracked(listed).length() > 0 || @signals.untracked(@sfbase.update_as_row) is Some(_))
      v.reacts(fn() { listed().length() > 0 || @sfbase.update_as_row() is Some(_) }, fn(some) {
        if some {
          had.val = true
        } else if had.val {
          close()
        }
      })
      // (its rows straight under the title, no card of their own: nothing in them stands in a corner to be concentric with)
      v.box(fn(g) {
        @sf.style_node(g, fn() { station_updates_block })
        // (the app's own newer build first, where one is offered too: one dialog for both)
        g.show(fn() { @sfbase.update_as_row() is Some(_) }, fn(r) { app_update_row_node(r, src) })
        g.each(listed, fn(it) { text(Some(it), "station") }, fn(row, it) {
          station_update_row_node(row, core, fn() { Some(it.get()) })
        })
      })
      |> ignore
    },
    foot=fn(f, _) {
      @sf.button_node(
        f,
        fn() { @sf.t("web-pages.stationUpdates.updateAll") },
        fn() {
          let stations = updatable()
          let do_app = app_actionable()
          if stations.is_empty() {
            if do_app {
              run_app()
            }
            return
          }
          if do_app {
            app_queued.set(true)
            let left = Ref(stations.length())
            for it in stations {
              software_call(core, text(Some(it), "station"), "software.update", [("id", str("station"))], after=fn() {
                left.val -= 1
                if left.val == 0 {
                  app_queued.set(false)
                  if app_has_action() {
                    run_app()
                  }
                }
              })
            }
          } else {
            for it in stations {
              software_call(core, text(Some(it), "station"), "software.update", [("id", str("station"))])
            }
          }
        },
        tone=Primary,
        disabled=fn() { updatable().is_empty() && !app_actionable() },
      )
      |> ignore
    },
    from=Unanchored,
    live=fn() { (title(), "", "") },
  )
}

///|
/// A station of the dialog in `row`, `it` as the core lists it (StationUpdate): its name and what runs and what is out
/// on one line (under it, under way where it is; failed, what it said, or why the press failed here); at its end 更新 (重试 once failed),
/// under way how far where its station says. Not pressed again while its update is asked.
fn station_update_row_node(row : @view.View, core : Core, it : () -> Json?) -> Unit {
  let station = text(@signals.untracked(it), "station")
  let busy = fn() { is_doing(core, ["software.update"], [("station", station), ("id", "station")]) }
  let update = fn() { software_call(core, station, "software.update", [("id", str("station"))]) }
  @sf.item_row_node(row, fn(r) {
    @sf.row_lines_node(
      r,
      fn(h) {
        h.box(fn(n) {
          @sf.style_node(n, fn() { sw_name_line.then(sw_name_grow).then(su_name_baseline) }, in_row=true)
          n.min_width(Is(Some(0.0))) |> ignore
          @sf.words_node(n, fn() { text(it(), "name") }, fn() { sw_name }) |> ignore
          // (what runs and what is out on the same line: dense, the user, 2026-11-14 「信息密度有点低」)
          @sf.words_node(n, fn() { text(it(), "versionText") }, fn() { su_version }) |> ignore
        })
        |> ignore
        h.pick(fn() { text(it(), "state") }, fn(e, state) {
          @sf.style_node(e, fn() { sw_rest })
          match state {
            "updating" =>
              e.show(fn() { field(it(), "percent") is Some(Number(_, ..)) }, fn(bar) {
                bar.width(Is(Some(sw_progress_w))) |> ignore
                @sf.progress_node(bar, fn() { Some(number(it(), "percent") / 100.0) }, fn() { @ui.tree_theme().line }, fn() {
                  @sf.theme().p.accent
                })
                |> ignore
              })
            "failed" =>
              @sf.button_node(e, fn() { @sf.t("common.retry") }, update, disabled=fn() { busy() || !flag(it(), "canUpdate") })
              |> ignore
            _ =>
              @sf.button_node(e, fn() { @sf.t("web-main.versions.update") }, update, tone=Primary, disabled=fn() {
                busy() || !flag(it(), "canUpdate")
              })
              |> ignore
          }
        })
      },
      fn(u) {
        u.show(fn() { text(it(), "detail") != "" || software_failed.get(station) is Some(_) }, fn(w) {
          @sf.words_node(
            w,
            fn() {
              match software_failed.get(station) {
                Some(why) => why
                None => text(it(), "detail")
              }
            },
            fn() { if text(it(), "state") == "failed" || software_failed.get(station) is Some(_) { sw_failed_line } else { sw_note } },
          )
          |> ignore
        })
      },
    )
  })
}

///|
/// The dialog's rows: the room a part of a dialog has over them (composer_ref's ref_block's), their words out at the
/// title's edge (the rows' own room in at their sides taken back); the foot below carries its own top room.
// kept across runs: a value (no field of it changes)
let station_updates_block : @ui.Style = @ui.style(pt=S3_5, mx=@sf.room_of(-@sf.text_in))

///|
/// The app's own newer build as a row of the dialog in `row` (sfbase's update_as_row): 当前客户端 (the user,
/// 2026-11-14: 「你直接叫当前客户端不行么」); at its end what the person's word does
/// (更新, 重启更新: update_go), while it comes how far; how it stands under it.
fn app_update_row_node(row : @view.View, src : @sfbase.Source) -> Unit {
  let now = fn() { @sfbase.update_as_row().unwrap_or(("", None, "")) }
  @sf.item_row_node(row, fn(r) {
    @sf.row_lines_node(
      r,
      fn(h) {
        h.box(fn(n) {
          @sf.style_node(n, fn() { sw_name_line.then(sw_name_grow) }, in_row=true)
          n.min_width(Is(Some(0.0))) |> ignore
          @sf.words_node(n, fn() { @sf.t("web-pages.stationUpdates.app") }, fn() { sw_name }) |> ignore
        })
        |> ignore
        h.pick(fn() { now().2 != "" }, fn(e, pressed) {
          @sf.style_node(e, fn() { sw_rest })
          if pressed {
            @sf.button_node(
              e,
              fn() { now().2 },
              fn() { if @sfbase.stale_build_now() { @sfbase.stale_build_action(src) } else { @sfbase.update_go(src) } },
              tone=Primary,
            )
            |> ignore
          } else {
            e.show(fn() { now().1 is Some(_) }, fn(bar) {
              bar.width(Is(Some(sw_progress_w))) |> ignore
              @sf.progress_node(bar, fn() { now().1.unwrap_or(None) }, fn() { @ui.tree_theme().line }, fn() {
                @sf.theme().p.accent
              })
              |> ignore
            })
          }
        })
      },
      // (how it stands on a line of its own under its name, as a station's under way: whole however long, wrapping
      // where the row is narrow)
      fn(u) { @sf.words_node(u, fn() { now().0 }, fn() { sw_note }) |> ignore },
    )
  })
}

///|
/// What runs and what is out, beside a row's name: muted, cut short where the row has not the room.
// kept across runs: a value (no field of it changes)
let su_version : @ui.TextStyle = sw_version.then(@ui.text_style(w=Cut))

///|
/// A row's name and its versions (a smaller size) on one baseline, not centred on each other's heights: digits beside a
/// bolder, larger name stood high when centred.
// kept across runs: a value (no field of it changes)
let su_name_baseline : @ui.Style = @ui.css("align=ABaseline")
