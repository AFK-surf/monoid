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
/// In-flight `software.update` calls for stations started from this dialog (across open/close cycles).
// kept across runs: emptied by station_updates_reset
let station_updates_in_flight : @signals.Signal[Int] = @signals.signal(0)

///|
/// Whether a "全部更新" press is waiting for all in-flight station updates to settle before updating this app.
// kept across runs: emptied by station_updates_reset
let station_updates_app_queued : @signals.Signal[Bool] = @signals.signal(false)

///|
// kept across runs: emptied by station_updates_reset
let station_updates_watch_core : Ref[Core?] = Ref(None)

///|
fn station_updates_reset() -> Unit {
  station_updates_watch_core.val = None
  station_updates_app_queued.set(false)
  station_updates_in_flight.set(0)
}

///|
fn station_update_call(core : Core, station : String) -> Unit {
  station_updates_in_flight.set(station_updates_in_flight.untracked() + 1)
  software_call(core, station, "software.update", [("id", str("station"))], after=fn() {
    let n = station_updates_in_flight.untracked()
    station_updates_in_flight.set(if n > 0 { n - 1 } else { 0 })
  })
}

///|
fn any_station_updating(core : Core) -> Bool {
  station_updates_in_flight.get() > 0 ||
  is_doing(core, ["software.update"], [("id", "station")]) ||
  is_doing(core, ["software.updateAll"], [])
}

///|
fn app_has_action() -> Bool {
  match @sfbase.update_as_row() {
    Some((_, _, action)) => action != ""
    None => false
  }
}

///|
fn run_app_update(src : @sfbase.Source) -> Unit {
  if @sfbase.stale_build_now() {
    @sfbase.stale_build_action(src)
  } else {
    @sfbase.update_go(src)
  }
}

///|
/// Whether a queued "全部更新" batch has finished waiting on all in-flight station updates and is ready to run the
/// client's own update. Observed from the app root (`sfapp/app.mbt`) so the barrier survives dialog close/reopen.
pub fn station_updates_app_ready() -> Bool {
  if !station_updates_app_queued.get() {
    return false
  }
  match station_updates_watch_core.val {
    Some(core) => !any_station_updating(core)
    None => true
  }
}

///|
/// Complete a queued "全部更新" batch once all in-flight station updates have settled.
pub fn station_updates_finish_app(src : @sfbase.Source) -> Unit {
  if !station_updates_app_queued.untracked() {
    return
  }
  station_updates_app_queued.set(false)
  station_updates_watch_core.val = None
  if app_has_action() {
    run_app_update(src)
  }
}

///|
fn queue_app_after_stations(src : @sfbase.Source, core : Core) -> Unit {
  if station_updates_app_queued.untracked() {
    return
  }
  if !@signals.untracked(fn() { any_station_updating(core) }) {
    if app_has_action() {
      run_app_update(src)
    }
    return
  }
  station_updates_watch_core.val = Some(core)
  station_updates_app_queued.set(true)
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
  let app_actionable = fn() { !station_updates_app_queued.get() && !@sfbase.update.checking.get() && app_has_action() }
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
      let marks = fn() { @sfbase.station_marks(src, ws) }
      v.box(fn(g) {
        @sf.style_node(g, fn() { station_updates_block })
        // (the app's own newer build first, where one is offered too: one dialog for both)
        g.show(fn() { @sfbase.update_as_row() is Some(_) }, fn(r) { app_update_row_node(r, src) })
        g.each(listed, fn(it) { text(Some(it), "station") }, fn(row, it) {
          station_update_row_node(row, core, fn() { Some(it.get()) }, marks)
        })
      })
      |> ignore
    },
    foot=fn(f, _) {
      @sf.button_node(
        f,
        fn() { @sf.t("web-pages.stationUpdates.updateAll") },
        fn() {
          if station_updates_app_queued.untracked() {
            return
          }
          let stations = updatable()
          let do_app = app_actionable()
          for it in stations {
            station_update_call(core, text(Some(it), "station"))
          }
          if do_app {
            queue_app_after_stations(src, core)
          }
        },
        tone=Primary,
        disabled=fn() { station_updates_app_queued.get() || (updatable().is_empty() && !app_actionable()) },
      )
      |> ignore
    },
    from=Unanchored,
    live=fn() { (title(), "", "") },
  )
}

///|
/// A station of the dialog in `row`, `it` as the core lists it (StationUpdate): its station mark leading on the first
/// line, its name, what runs and what is out on its own line below (under it, under way where it is; failed, what it
/// said, or why the press failed here); at its end aligned to the first line 更新 (重试 once failed), under way how far
/// where its station says. Not pressed again while its update is asked.
fn station_update_row_node(
  row : @view.View,
  core : Core,
  it : () -> Json?,
  marks : () -> Array[@sfbase.Station],
) -> Unit {
  let station = text(@signals.untracked(it), "station")
  let busy = fn() { is_doing(core, ["software.update"], [("station", station), ("id", "station")]) }
  let update = fn() { station_update_call(core, station) }
  let mark = fn() { @sfbase.station_mark_in(marks(), station) }
  let has_end = fn() { text(it(), "state") != "updating" || field(it(), "percent") is Some(Number(_, ..)) }
  @sf.item_row_node(row, fn(r) {
    r.lines_up(Is(Some(Start))) |> ignore
    @sf.first_line_node(r, Ui, leading=L6, fn(m) {
      m.width(Is(Some(su_mark_side))) |> ignore
      @sfbase.station_mark_at_node(m, fn() { station }, fn() { mark().0 }, fn() { mark().1 }, @sfbase.StationMarkAt::Row)
    })
    |> ignore
    r.box(fn(col) {
      col.grow(Is(1.0)).shrink(Is(1.0)).min_width(Is(Some(0.0))).gap(Is(su_lines_gap)) |> ignore
      @sf.words_node(col, fn() { text(it(), "name") }, fn() { su_name }) |> ignore
      col.show(fn() { text(it(), "versionText") != "" }, fn(v) {
        @sf.words_node(v, fn() { text(it(), "versionText") }, fn() { su_version }) |> ignore
      })
      col.show(fn() { text(it(), "detail") != "" || software_failed.get(station) is Some(_) }, fn(w) {
        @sf.words_node(
          w,
          fn() {
            match software_failed.get(station) {
              Some(why) => why
              None => text(it(), "detail")
            }
          },
          fn() { if text(it(), "state") == "failed" || software_failed.get(station) is Some(_) { su_failed_line } else { sw_note } },
        )
        |> ignore
      })
    })
    |> ignore
    r.show(has_end, fn(end) {
      end.pick(fn() { text(it(), "state") }, fn(act, state) {
        match state {
          "updating" =>
            @sf.first_line_node(act, Ui, leading=L6, fn(e) {
              @sf.style_node(e, fn() { sw_rest })
              e.show(fn() { field(it(), "percent") is Some(Number(_, ..)) }, fn(bar) {
                bar.width(Is(Some(sw_progress_w))) |> ignore
                @sf.progress_node(bar, fn() { Some(number(it(), "percent") / 100.0) }, fn() { @ui.tree_theme().line }, fn() {
                  @sf.theme().p.accent
                })
                |> ignore
              })
            })
            |> ignore
          "failed" => {
            su_end_button_box(act)
            @sf.button_node(act, fn() { @sf.t("common.retry") }, update, disabled=fn() { busy() || !flag(it(), "canUpdate") })
            |> ignore
          }
          _ => {
            su_end_button_box(act)
            @sf.button_node(act, fn() { @sf.t("web-main.versions.update") }, update, tone=Primary, disabled=fn() {
              busy() || !flag(it(), "canUpdate")
            })
            |> ignore
          }
        }
      })
    })
  })
}

///|
/// The dialog's rows: the room a part of a dialog has over them (composer_ref's ref_block's), their words out at the
/// title's edge (the rows' own room in at their sides taken back); the foot below carries its own top room.
// kept across runs: a value (no field of it changes)
let station_updates_block : @ui.Style = @ui.style(pt=S3_5, mx=@sf.room_of(-@sf.text_in))

///|
/// The app's own newer build as a row of the dialog in `row` (sfbase's update_as_row): its app mark leading on the
/// first line, 当前客户端 (the user, 2026-11-14: 「你直接叫当前客户端不行么」); at its end aligned to the first line
/// what the person's word does (更新, 重启更新: update_go), while it comes how far; how it stands under it.
fn app_update_row_node(row : @view.View, src : @sfbase.Source) -> Unit {
  let now = fn() { @sfbase.update_as_row().unwrap_or(("", None, "")) }
  let has_end = fn() { now().2 != "" || now().1 is Some(_) }
  @sf.item_row_node(row, fn(r) {
    r.lines_up(Is(Some(Start))) |> ignore
    @sf.first_line_node(r, Ui, leading=L6, fn(m) {
      m.width(Is(Some(su_mark_side))) |> ignore
      m.pick(fn() { @sf.theme().dark }, fn(k, dark) {
        @sf.drawable_node(k, if dark { "stillfail_mark_dark" } else { "stillfail_mark" }, su_mark_side) |> ignore
      })
    })
    |> ignore
    r.box(fn(col) {
      col.grow(Is(1.0)).shrink(Is(1.0)).min_width(Is(Some(0.0))).gap(Is(su_lines_gap)) |> ignore
      @sf.words_node(col, fn() { @sf.t("web-pages.stationUpdates.app") }, fn() { su_name }) |> ignore
      // (how it stands on a line of its own under its name, as a station's under way: whole however long, wrapping
      // where the row is narrow)
      col.show(fn() { now().0 != "" }, fn(u) {
        @sf.words_node(u, fn() { now().0 }, fn() { sw_note }) |> ignore
      })
    })
    |> ignore
    r.show(has_end, fn(end) {
      end.pick(fn() { now().2 != "" }, fn(act, pressed) {
        if pressed {
          su_end_button_box(act)
          @sf.button_node(
            act,
            fn() { now().2 },
            fn() { run_app_update(src) },
            tone=Primary,
            disabled=fn() { station_updates_app_queued.get() || @sfbase.update.checking.get() },
          )
          |> ignore
        } else {
          @sf.first_line_node(act, Ui, leading=L6, fn(e) {
            @sf.style_node(e, fn() { sw_rest })
            e.show(fn() { now().1 is Some(_) }, fn(bar) {
              bar.width(Is(Some(sw_progress_w))) |> ignore
              @sf.progress_node(bar, fn() { now().1.unwrap_or(None) }, fn() { @ui.tree_theme().line }, fn() {
                @sf.theme().p.accent
              })
              |> ignore
            })
          })
          |> ignore
        }
      })
    })
  })
}

///|
/// Align a trailing action button vertically to the row's first line (`Ui` / `L6`) without fixing a shorter box height
/// around it (which would trip `fixed_outgrown` against its label on narrow screens).
fn su_end_button_box(act : @view.View) -> Unit {
  @sf.style_node(act, fn() { sw_rest })
  act
  .shrink(Is(0.0))
  .margin(By(fn() {
    act.words_redone() |> ignore
    let th = @ui.tree_theme()
    // (the line at the size its words are drawn at (sp_at's, not linear past 1.03×), and the button as tall as it
    // grows round its label at large sizes of words, not its least)
    let line = @sf.node_sp(act, th.leading(L6).unwrap_or(th.text_size(Ui).1))
    (0.0, (line - dmax(@sf.button_height(), line + 4.0)) / 2.0, 0.0, 0.0)
  }))
  |> ignore
}

///|
/// Leading mark width for each row in the station updates dialog (matches `StationMarkAt::Row`).
let su_mark_side : Double = 16.0

///|
/// Gap between a row's name, version change, and status/error line.
let su_lines_gap : Double = 2.0

///|
/// A row's title (station name or current client): bold, single line, cut short where the row is narrow.
// kept across runs: a value (no field of it changes)
let su_name : @ui.TextStyle = sw_name.then(@ui.text_style(w=Cut))

///|
/// What runs and what is out, on its own line under a station's name: muted, wrapping only where narrow.
// kept across runs: a value (no field of it changes)
let su_version : @ui.TextStyle = sw_note

///|
/// Why a station's update failed, on its own line under its version: metadata size, danger ink.
// kept across runs: a value (no field of it changes)
let su_failed_line : @ui.TextStyle = @ui.text_style(
  size=Meta,
  leading=L5,
  color=Danger,
  dark=@ui.text_patch(color=Over(Danger, A(Fg, O25))),
  w=Full,
)
