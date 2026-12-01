// Shared UI helpers for safe-mode unprotected station hints and banners across new chat, model picker, station,
// and station profiles pages. All decisions come from the core's unified `safeModeBlock` object
// (`{ reason: "unprotected" | "tooOld", canManage: Bool, canProtect?: Bool }`), never re-derived in pages.

///|
fn safe_mode_block_is_old(block : Json?) -> Bool {
  text(block, "reason") == "tooOld"
}

///|
fn safe_mode_block_can_manage(block : Json?) -> Bool {
  flag(block, "canManage")
}

///|
fn safe_mode_block_can_protect(block : Json?) -> Bool {
  flag(block, "canProtect")
}

///|
/// Concise hint text for the new-chat page and model picker when the target station is unprotected in safe mode.
fn safe_mode_model_hint(block : Json?) -> String {
  let old = safe_mode_block_is_old(block)
  let manage = safe_mode_block_can_manage(block)
  if old && manage {
    @sf.t("web-pages.stations.unprotected.modelHintTooOld")
  } else if old {
    @sf.t("web-pages.stations.unprotected.modelHintTooOldMember")
  } else if manage {
    @sf.t("web-pages.stations.unprotected.modelHint")
  } else {
    @sf.t("web-pages.stations.unprotected.modelHintMember")
  }
}

///|
/// Banner title for an unprotected station's detail page or profiles page.
fn safe_mode_banner_title(block : Json?) -> String {
  if safe_mode_block_is_old(block) {
    @sf.t("web-pages.stations.unprotected.bannerTitleTooOld")
  } else {
    @sf.t("web-pages.stations.unprotected.bannerTitle")
  }
}

///|
/// Banner body for an unprotected station's detail page or profiles page.
fn safe_mode_banner_body(block : Json?) -> String {
  let old = safe_mode_block_is_old(block)
  let manage = safe_mode_block_can_manage(block)
  if old && manage {
    @sf.t("web-pages.stations.unprotected.bannerBodyTooOld")
  } else if old {
    @sf.t("web-pages.stations.unprotected.bannerBodyTooOldMember")
  } else if manage {
    @sf.t("web-pages.stations.unprotected.bannerBody")
  } else {
    @sf.t("web-pages.stations.unprotected.bannerBodyMember")
  }
}

///|
/// Compact inline hint for the new-chat page and model picker popover/sheet.
/// Owners and admins get a single >=44pt press target that jumps straight to Settings › Security;
/// plain members see read-only guidance asking a workspace admin to update/protect it.
fn safe_mode_inline_hint_node(
  parent : @view.View,
  block : () -> Json?,
  on_open_security : () -> Unit,
  compact? : Bool = false,
) -> Unit {
  parent.pick(fn() { safe_mode_block_can_manage(block()) }, at_once=true, fn(host, manage) {
    if manage {
      @sf.ripple_button_node(host, fn() { safe_mode_model_hint(block()) }, on_open_security, fn(b, state) {
        @sf.style_node(b, fn() { if compact { sm_inline_btn_compact } else { sm_inline_btn } })
        @sf.hover_ground_node(b, lit=Some(fn() { state.hovered() || state.pressed() || state.focus_shown() }))
        @sf.words_node(b, fn() { safe_mode_model_hint(block()) }, fn() { if compact { sm_inline_words_compact } else { sm_inline_words } })
        |> ignore
        @sf.words_node(b, fn() { @sf.t("web-pages.stations.unprotected.toSecurity") }, fn() { sm_inline_link })
        |> ignore
        By(fn() { @ui.tree_theme().radii.xl })
      })
      |> ignore
    } else {
      host.box(fn(b) {
        @sf.style_node(b, fn() { if compact { sm_inline_box_compact } else { sm_inline_box } })
        @sf.words_node(b, fn() { safe_mode_model_hint(block()) }, fn() { if compact { sm_inline_words_compact } else { sm_inline_words } })
        |> ignore
      })
      |> ignore
    }
  })
}

///|
/// Top status banner card on an unprotected station's own detail page or profiles page.
/// Explains that cross-station account sharing and remote tasks are paused, with a direct action to
/// protect (when owner on a signing device and not too old) or jump to Settings › Security (for owners/admins).
fn safe_mode_banner_card_node(
  parent : @view.View,
  core : Core,
  here : () -> Here,
  station_id : () -> String,
  station_name : () -> String,
  block : () -> Json?,
) -> Unit {
  parent.pick(fn() { (safe_mode_block_can_manage(block()), safe_mode_block_can_protect(block())) }, at_once=true, fn(host, caps) {
    let (manage, can_protect) = caps
    @sf.page_card_node(host, footed=manage, fn(k) {
      @sf.card_lines_node(k, fn() { safe_mode_banner_title(block()) }, note=fn() { safe_mode_banner_body(block()) })
      if manage {
        @sf.card_foot_node(k, fn(f) {
          if can_protect {
            let joining = fn() { is_doing(core, ["lock.joinStation"], [("workspace", here().workspace), ("station", station_id())]) }
            @sf.button_node(
              f,
              fn() { @sf.t("web-pages.security.joinShort") },
              fn() {
                join_dialog(core, @signals.untracked(here).workspace, @signals.untracked(station_id), @signals.untracked(station_name))
              },
              tone=Primary,
              busy=joining,
              disabled=joining,
              card_words=true,
            )
            |> ignore
            @sf.button_node(
              f,
              fn() { @sf.t("web-pages.stations.unprotected.toSecurity") },
              fn() { (core.push)(Security) },
              tone=Ghost,
              card_words=true,
            )
            |> ignore
          } else {
            @sf.button_node(
              f,
              fn() { @sf.t("web-pages.stations.unprotected.toSecurity") },
              fn() { (core.push)(Security) },
              tone=Primary,
              card_words=true,
            )
            |> ignore
          }
        })
      }
    })
  })
}

///|
// kept across runs: a value (no field of it changes)
let sm_inline_btn : @ui.Style = @ui.css("w=Full px=S3 py=S2 mb=S2 min_h=S11 gap=S1 radius=Xl bg=A(Warn,O10) align=AStart")

///|
// kept across runs: a value (no field of it changes)
let sm_inline_box : @ui.Style = @ui.css("w=Full px=S3 py=S2 mb=S2 radius=Xl bg=A(Warn,O10)")

///|
// kept across runs: a value (no field of it changes)
let sm_inline_btn_compact : @ui.Style = @ui.css("w=Full px=S2_5 py=S2 min_h=S11 gap=S1 radius=Xl bg=A(Warn,O10) align=AStart")

///|
// kept across runs: a value (no field of it changes)
let sm_inline_box_compact : @ui.Style = @ui.css("w=Full px=S2_5 py=S2 radius=Xl bg=A(Warn,O10)")

///|
// kept across runs: a value (no field of it changes)
let sm_inline_words : @ui.TextStyle = @ui.text_style(size=Ui, leading=L5, color=Fg, wrap=true, w=Full)

///|
// kept across runs: a value (no field of it changes)
let sm_inline_words_compact : @ui.TextStyle = @ui.text_style(size=Meta, leading=L4, color=Fg, wrap=true, w=Full)

///|
// kept across runs: a value (no field of it changes)
let sm_inline_link : @ui.TextStyle = @ui.text_style(size=Meta, weight=Medium, color=AccentText, wrap=true, w=Full)
