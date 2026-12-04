// The chats' lists (sidebar.mbt's) as nodes of the window's tree: 全部, 我参与的 and 监控中 side by side on one track,
// slid from one to another as the filter changes, each as the core's `chats` view lists it now: its days under their
// headings, a row each (chat_row_node), each line made only while it shows (View::scrolls_window); while it is read the
// rows to come, what is wrong over them, an empty list's words. While the hand is on a list its rows keep their places
// (sfbase's held_order).

///|
/// What the frame gives the lists made once (ListsFrame's, as they are now): the room over them and at their foot, how
/// far down what is over them covers their box (`under`), their ground, what stands at a list's top before its words and
/// rows (`before`) and after its words (`after`), each said for a list's filter and its view; the lists on the track
/// after the three, and which of all of them is shown; where the lists stand; whether they are in view (`watched`: what
/// changes meanwhile comes and goes; not while another page is over them, the list as it is come back to).
pub(all) struct ListsNodeFrame {
  top : () -> Double
  under : () -> Double
  foot : () -> Double
  ground : () -> Int64
  before : (String, ChatsView?) -> Array[NodePart]
  after : (String, ChatsView?) -> Array[NodePart]
  others : Array[(@view.View) -> Unit]
  shown : () -> Int
  at : @sf.ListAt
  watched : () -> Bool
  section_rows : () -> (Int, Int)
  section_chrome_bottom : () -> Double
  section_chrome_suppress : () -> Bool
}

///|
/// Something a frame puts in a list made once (ListPart's): its key among the list's lines, what makes it.
pub(all) struct NodePart {
  key : String
  make : (@view.View) -> Unit
}

///|
/// The chats' lists of the workspace in view (`workspace`) in node `v`, as `frame` says: the track the filter slides,
/// a list's width a step (the theme's slide), the lists on it each its whole width. Tips in `tips`, pictures asked for
/// on `stint`.
pub fn chats_lists_node(
  v : @view.View,
  src : Source,
  workspace : () -> Workspace?,
  frame : ListsNodeFrame,
  tips : @sf.TipLayer,
  stint : () -> Int,
  keep_rows? : () -> Bool = fn() { false },
  clip_inset? : () -> (Double, Double),
  sticky_docked? : @signals.Signal[(Bool, Bool)],
) -> Unit {
  // (as large as what holds it gives it: over all of it, its frame's)
  v.clips(Is(true)) |> ignore
  // a chat archived from its row: its 撤销 offered there toast_action_ms, as a toast's, then over (archived_here: its
  // line leaves the list, RowsMotion::undo_over); timed here, where a row's block made again does not take it along
  let undo_due = Ref(fn() {  })
  v.owns(fn() {
    (undo_due.val)()
    undo_due.val = fn() {  }
  })
  |> ignore
  v.reacts(fn() { archived_here.get().map(fn(a) { a.n }) }, fn(n) {
    (undo_due.val)()
    undo_due.val = fn() {  }
    guard n is Some(n) else { return }
    undo_due.val = v.at_moment(
      v.cause_at() + @sf.toast_action_ms,
      fn() {
        match archived_here.untracked() {
          Some(a) if a.n == n && !a.undone => archived_here.set(None)
          _ => ()
        }
      },
      later=true,
    )
  })
  // the search's page open over them (search.mbt: from a list's field, or by ⌘K laid out Small): the lists up and away
  // under it
  let away = search_away_node(v)
  // (another workspace's lists another track, in its place at once: no way down the column, nor along the track from
  // where the one before stood; each made standing at its own filter)
  v.switch_by(fn() { workspace().map(fn(w) { w.id }) }, fn(p, id) {
    guard id is Some(id) else { return }
    // (a list's width a step: the theme's slide, a Move as long as it goes, from as wide as the lists are as it is said;
    // made at the filter shown as the workspace comes, so it slides only as the filter changes in it)
    // (at rest the one shown alone drawn; sliding from one to another, those from the one it came from till it is there)
    let at = @motion.NodeWay::new(@signals.untracked(frame.shown).to_double())
    let rest : @signals.Signal[Int] = @signals.signal(@signals.untracked(frame.shown))
    let due = Ref(fn() {  })
    p.reacts(frame.shown, fn(k) {
      if @view.answering_now() {
        (due.val)()
        due.val = fn() {  }
        at.put(k.to_double())
        rest.set(k)
        return
      }
      let (_, _, w, _) = p.laid_window_now()
      at.go(p, k.to_double(), @sf.theme().chat_list.slide.per_unit(w))
      (due.val)()
      due.val = p.at_moment(at.end(), fn() { rest.set(k) })
    }, at_start=false)
    p.owns(fn() {
      (due.val)()
      due.val = fn() {  }
    })
    |> ignore
    p
    .grow(Is(1.0))
    .min_height(Is(Some(0.0)))
    // (gone by half way, what the search finds coming in after: never the lists' words and its seen one over another)
    .alpha(By(fn() { dmax(0.0, 1.0 - 2.0 * away()) }))
    .offset(By(fn() { (0.0, -search_list_rise * away()) }))
    |> ignore
    match clip_inset {
      Some(ins) =>
        p.margin(By(fn() {
          let (top_cut, foot_cut) = ins()
          (0.0, -top_cut, 0.0, -foot_cut)
        }))
        |> ignore
      None => ()
    }
    let all = list_filters.length() + frame.others.length()
    // (which of the lists have been shown in this workspace: what is made of them is kept from then)
    let shown_once : Array[@signals.Signal[Bool]] = Array::makei(all, fn(i) {
      @signals.signal(@signals.untracked(frame.shown) == i)
    })
    p.reacts(frame.shown, fn(k) {
      if k >= 0 && k < all {
        shown_once[k].set(true)
      }
    })
    // (the filter's menu opened: the three lists read and made by the time one is picked, kept from then)
    let opened_before = filter_menu_opened.untracked()
    p.reacts(fn() { filter_menu_opened.get() }, fn(n) {
      if n > opened_before {
        for k in 0..<list_filters.length() {
          if list_filters[k] != "hidden" { shown_once[k].set(true) }
        }
      }
    })
    // Release optimistic-hidden stations once core stops listing them so a subsequent restart shows the card again.
    p.reacts(
      fn() -> Array[String]? {
        if !@sfbase.restart_interrupted_gone.is_empty() {
          match @sfbase.chats_of(src, id, "all").0 {
            Some(v) => Some(v.interrupted.map(fn(item) { item.station }))
            None => None
          }
        } else {
          None
        }
      },
      fn(stations) {
        guard stations is Some(stations) else { return }
        if @sfbase.restart_interrupted_gone.is_empty() {
          return
        }
        let listed : Map[String, Bool] = Map([])
        for station in stations {
          listed[station] = true
        }
        if @sfbase.restart_interrupted_gone.keys().any(fn(k) { !listed.contains(k) }) {
          @sfbase.restart_interrupted_gone.retain(fn(k, _) { listed.contains(k) })
        }
      },
    )
    // Key each chat list lane by its effective ListQuery scroll key inside a memoized computed so:
    // (1) unchanged chat updates (thing/renamed/message) trigger 0 extra bindings when projects is off,
    // (2) cold-start projects: false -> true with an unchanged query never rebuilds the pane,
    // (3) switching groupBy or project/tag filters cleanly isolates scroll/motion/held_order with 0 extra wrapper nodes.
    let lane_items = @signals.computed(fn(_) {
      Array::makei(all, fn(i) {
        let k = if i < list_filters.length() {
          @sfbase.pane_scroll_key(src, id, list_filters[i])
        } else {
          "other/" + i.to_string()
        }
        (i, k)
      })
    })
    let lane_docked : Array[@signals.Signal[(Bool, Bool)]] = match sticky_docked {
      Some(sd) => {
        let arr = Array::makei(list_filters.length(), fn(_) {
          @signals.signal((false, false), same=fn(a, b) { a == b })
        })
        p.reacts(
          fn() {
            let k = (frame.shown)()
            if k >= 0 && k < arr.length() {
              arr[k].get()
            } else {
              (false, false)
            }
          },
          fn(d) { sd.set(d) },
        )
        p.owns(fn() { sd.set((false, false)) }) |> ignore
        arr
      }
      None => []
    }
    p.each(at_once=true, fn() { lane_items.get() }, fn(item) { item.1 }, fn(lane, item_sig) {
      let (i, key) = item_sig.untracked()
      lane
      .over(Is(true))
      .shift(By(fn() { (i.to_double() - at.shown(lane), 0.0) }))
      // (out of view: no taller than nothing, so its list makes none of its rows; its height back as it comes)
      .max_height(By(fn() {
        let (a, b) = ((frame.shown)(), rest.get())
        if i < (if a < b { a } else { b }) || i > (if a < b { b } else { a }) {
          Some(0.0)
        } else {
          None
        }
      }))
      .clips(Is(true))
      // (read out only while it is the list shown: one slid off to a side, or on its way off, is out of view, its rows
      // none a screen reader is to read, and none of what changes as the filter does)
      .hides(By(fn() { (frame.shown)() != i }))
      |> ignore
      // (made once it is shown, or as the filter's menu opens (what it would show read by the time one is picked),
      // kept from then while the workspace is: each row only while it is in view; where it is scrolled to its list's
      // own, kept by the list's key: list_scroll)
      // (at once: a list made as it is first shown, or as the filter's menu opens, takes no way down the lane)
      lane.show(fn() { shown_once[i].get() }, at_once=true, fn(l) {
        l.grow(Is(1.0)).min_height(Is(Some(0.0))) |> ignore
        if i < list_filters.length() {
          let lane_sd = if i < lane_docked.length() { Some(lane_docked[i]) } else { None }
          chats_pane_node(l, src, id, list_filters[i], key, frame, fn() { (frame.shown)() == i }, tips, stint, keep_rows, sticky_docked?=lane_sd)
        } else {
          (frame.others[i - list_filters.length()])(l)
        }
      })
    })
  })
}

///|
/// One of the lists (chats_pane's) of workspace `id` filtered by `filter` in node `v`: its states (being read, failing,
/// empty) and its days under the room `frame` keeps over them; `current`, the one shown.
/// Isolates `scroll`, `held_order`, `viewer_moved`, and `RowsMotion` by the full query cache key so switching grouping
/// or project/tag filters never leaks stale group headers, scroll positions, or hover-held order.
///|
/// One-shot exact key diff projected before a group collapse/expand toggle and consumed once by `scrolls_window`'s `laid`.
priv struct CurtainPlan {
  come : Map[String, Bool]
  go : Map[String, Bool]
  curtain : Map[String, Bool]
}

///|
/// Project the exact visible `"sub/..."`, `"r/..."`, and `"gmore/..."` keys in grouped mode for a given collapse predicate `is_collapsed`.
fn grouped_visible_curtain_keys(
  cur_days : Array[ChatDay],
  mlines : Array[String],
  active_row_key : String,
  gone_item : (String) -> ChatItem?,
  is_collapsed : (String) -> Bool,
) -> Map[String, Bool] {
  let day_by_key : Map[String, ChatDay] = Map([])
  for d in cur_days {
    day_by_key[d.key] = d
  }
  let vis : Map[String, Bool] = Map([])
  let mut cur_gkey = ""
  let mut cur_collapsed = false
  let flush_gmore = fn(gk : String, col : Bool) {
    if gk != "" && !col {
      match day_by_key.get(gk) {
        Some(d) if d.chat_count > d.items.length() => vis["gmore/" + gk] = true
        _ => ()
      }
    }
  }
  for lk in mlines {
    if lk.has_prefix("h/") {
      flush_gmore(cur_gkey, cur_collapsed)
      cur_gkey = lk.exact_view(start=2).to_owned()
      cur_collapsed = is_collapsed(cur_gkey)
    } else if lk.has_prefix("sub/") {
      if !cur_collapsed {
        vis[lk] = true
      }
    } else if lk.has_prefix("r/") {
      if !cur_collapsed || lk == active_row_key || gone_item(lk) is Some(_) {
        vis[lk] = true
      }
    }
  }
  flush_gmore(cur_gkey, cur_collapsed)
  vis
}

///|
fn active_row_key_in(cur_days : Array[ChatDay], cur_open : ChatRef?) -> String {
  match cur_open {
    Some(r) => {
      for d in cur_days {
        for it in d.items {
          if @sfbase.row_is(it, r) {
            return "r/" + @sfbase.row_name(it)
          }
        }
      }
      ""
    }
    None => ""
  }
}

///|
fn chats_pane_node(
  v : @view.View,
  src : Source,
  id : String,
  filter : String,
  key : String,
  frame : ListsNodeFrame,
  current : () -> Bool,
  tips : @sf.TipLayer,
  stint : () -> Int,
  keep_rows : () -> Bool,
  sticky_docked? : @signals.Signal[(Bool, Bool)],
) -> Unit {
  let query = fn() { @sfbase.pane_list_query(src, id, filter) }
  let pane_grouped = @signals.untracked(fn() { query().group_by == "project" })
  let read = fn() { @sfbase.chats_of_query(src, id, query()) }
  let scroll = list_scroll(key)
  let curtain_plan : Ref[CurtainPlan?] = Ref(None)
  let curtain_plan_gen : Ref[Int] = Ref(0)
  // (the open chat's row kept in its collapsed group, and each row so kept or let go of until when it makes its way:
  // opening another chat lets it go as a row gone does, not at once)
  let collapsed_kept : Ref[String] = Ref("")
  let kept_moves : Map[String, Double] = Map([])
  let kept_moving = fn(k : String) {
    match kept_moves.get(k) {
      Some(until) => v.cause_at() < until
      None => false
    }
  }
  // (the open chat as the collapsed groups keep it: told in a transition as another opens only when grouped and a
  // collapsed group is actually affected, avoiding synchronous pointer-phase layout on ordinary tab switches)
  let kept_open : @signals.Signal[ChatRef?] = @signals.signal(@signals.untracked(open_chat))
  // (while the hand is on the list or it glides, its rows keep their places; a row the viewer moved goes at once)
  let held = fn() { v.pointed_in() || scroll.in_hand() || scroll.goes_on() }
  // its days in the order shown, and its rows by their names: worked out once as what is read, or the hand on it,
  // changes (held_order), what its lines and rows read
  let ordered : @signals.Signal[Array[ChatDay]] = @signals.signal([])
  let chat_in_collapsed = fn(ref_opt : ChatRef?) -> Bool {
    guard ref_opt is Some(chat_ref) else { return false }
    for d in ordered.untracked() {
      if @sfbase.group_collapsed(src, id, d.key) {
        for it in d.items {
          if @sfbase.row_is(it, chat_ref) {
            return true
          }
        }
      }
    }
    false
  }
  v.reacts(
    fn() { open_chat() },
    fn(r) {
      let old = kept_open.untracked()
      let grouped = @signals.untracked(fn() { query().group_by == "project" })
      let needs_transition = grouped && (collapsed_kept.val != "" || chat_in_collapsed(old) || chat_in_collapsed(r))
      if needs_transition {
        @view.transition(within=v, fn() { kept_open.set(r) })
      } else {
        kept_open.set(r)
      }
    },
    at_start=false,
  )
  // (by name, each row told only as its own chat changes, comes or goes: one row's words changed wake no other row)
  let rows : @signals.KeyedList[String, ChatItem] = @signals.keyed_list(same=fn(a, b) { physical_equal(a, b) || a == b })
  // (its days' lines by their keys, told only as a row or a day comes, goes or moves: not as a row's words change)
  let day_lines : @signals.Signal[Array[String]] = @signals.signal([])
  // (how many times the order shown has been said: what follows it told as it changes)
  let revision : @signals.Signal[Int] = @signals.signal(0)
  let seen : Ref[Array[ChatDay]] = Ref([])
  let stamp = Ref(0)
  // A count alone helps diagnose the work of opening a list, without recording any chat's name or contents.
  let recorded_rows = Ref(-1)
  // what of its rows and days comes, goes and goes ahead of others as the list changes while it is watched (ListRows'):
  // its lines as last shown, the rows going still among them (each after the line it came after, as it was), each
  // line coming or going and since when; told by a number as they change
  let motion = RowsMotion::new()
  // (the order last said and whether the hand held it then: let go with nothing new, what was held back is put in its
  // place quietly, RowsMotion::said)
  let said_stamp = Ref(-1)
  let said_hold = Ref(false)
  v.reacts(
    fn() {
      // (the core's days, a new array each time they change: told by a number as they do)
      // (and whether what changed since the app was last with the stations is still coming in: ChatsView's syncing)
      let (days, syncing) = match read().0 {
        Some(view) => (view.days, view.syncing is Some(_))
        None => ([], false)
      }
      // Keep rows already on screen during the push. A chat opened before the first frame still has Home under it.
      if !physical_equal(days, seen.val) && (seen.val.is_empty() || !keep_rows()) {
        seen.val = days
        stamp.val += 1
      }
      // (and its page's stay on top: what changed while it was off the top said as it is put back there, RowsMotion::said;
      // and whether it is the core's answer now or what it said before it was let go of: chats_live_query)
      (stamp.val, held(), stint(), @sfbase.chats_live_query(src, id, query()), syncing)
    },
    fn(at) {
      let days = seen.val
      let hold = at.1 && !@sfbase.viewer_moved(key, days)
      // (only whether it is still catching up changed: nothing of its rows to say again, what comes next told by it)
      if at.0 == said_stamp.val &&
        hold == said_hold.val &&
        at.2 == motion.stint &&
        (!at.3 || motion.had) {
        motion.syncing = at.4
        return
      }
      // (the hand let go of the list (gone to the chat beside it) with nothing come meanwhile: the order it held back
      // put in place quietly, no row seen to run off and back for the hand leaving; what comes while it is away, as ever)
      let let_go = at.0 == said_stamp.val && said_hold.val && !hold
      said_stamp.val = at.0
      said_hold.val = hold
      let shown = @sfbase.held_order(key, days, hold)
      let by_name : Map[String, ChatItem] = Map([])
      let names : Array[String] = []
      for d in shown {
        for item in d.items {
          let name = @sfbase.row_name(item)
          if !by_name.contains(name) {
            names.push(name)
          }
          by_name[name] = item
        }
      }
      let lines = day_keys(shown)
      if @hostapi.perf_recording() && by_name.length() != recorded_rows.val {
        recorded_rows.val = by_name.length()
        @hostapi.perf_line("chat-list: filter=\{filter} rows=\{recorded_rows.val}")
      }
      curtain_plan.val = None
      motion.said(
        v,
        lines,
        by_name,
        @signals.untracked(current),
        @signals.untracked(current) && @signals.untracked(frame.watched) && !let_go,
        at.2,
        @sfbase.chats_window_asked_query(id, @signals.untracked(query)),
        at.3,
        at.4,
      )
      let apply = fn() {
        ordered.set(shown)
        rows.reset(names, by_name)
        day_lines.set(lines)
        revision.set(revision.untracked() + 1)
      }
      if motion.watched {
        @view.transition(within=v, apply)
      } else {
        apply()
      }
    },
  )
  let days = fn() { ordered.get() }
  // its lines' keys before its days (its room under the bar, what the frame puts at its top, its states) and whether
  // its days follow: worked out anew as what is read changes, what follows it told only where these do, not as a row's
  // words or state do
  let lead_lines = @signals.computed(fn(_) {
    let (view, _) = read()
    let out = ["top"]
    if search_tucked(view) {
      out.push("search")
    }
    for p in (frame.before)(filter, view) {
      out.push("part/" + p.key)
    }
    match view {
      None => {
        if !@sfbase.first_page_waits.get() {
          out.push("wait")
        }
        (out, false)
      }
      Some(v) => {
        match v.note {
          Some(n) if v.days.length() == 0 && (n.reading || n.failing.length() > 0) =>
            if !@sfbase.first_page_waits.get() {
              out.push("wait")
            }
          _ => ()
        }
        match v.note {
          Some(n) if n.empty && v.days.length() == 0 => out.push("empty")
          _ => ()
        }
        for p in (frame.after)(filter, Some(v)) {
          out.push("part/" + p.key)
        }
        (out, true)
      }
    }
  })
  let more = @signals.computed(fn(_) { @sfbase.chats_more_query(src, id, query()) })
  // (a window made taller: the list told the first window of it, where it holds fewer and the core has more; it never
  // shrinks)
  let held_rows = @signals.computed(fn(_) { @sfbase.chats_held(read().0) })
  v.reacts(fn() { (v.window_h(), more.get(), held_rows.get()) }, fn(at) {
    @sfbase.chats_window_for_query(src, id, @signals.untracked(query), at.0, at.2, at.1)
  })
  let is_grouped = @signals.computed(fn(_) {
    match read().0 {
      Some(vw) => vw.grouped
      None => false
    }
  })
  let arm_curtain = fn(next_collapsed : (String) -> Bool) {
    let cur_days = @signals.untracked(days)
    let mlines = @signals.untracked(fn() { motion.lines(day_lines.get()) })
    let active_rk = active_row_key_in(cur_days, @signals.untracked(open_chat))
    let before = grouped_visible_curtain_keys(
      cur_days,
      mlines,
      active_rk,
      fn(k) { motion.gone_item(k) },
      fn(gk) { @signals.untracked(fn() { @sfbase.group_collapsed(src, id, gk) }) },
    )
    let after = grouped_visible_curtain_keys(
      cur_days,
      mlines,
      active_rk,
      fn(k) { motion.gone_item(k) },
      next_collapsed,
    )
    let come : Map[String, Bool] = Map([])
    let go : Map[String, Bool] = Map([])
    let curtain : Map[String, Bool] = Map([])
    for k, _ in after {
      if !before.contains(k) {
        come[k] = true
        curtain[k] = true
      }
    }
    for k, _ in before {
      if !after.contains(k) {
        go[k] = true
        curtain[k] = true
      }
    }
    curtain_plan_gen.val += 1
    if !curtain.is_empty() {
      curtain_plan.val = Some({ come, go, curtain })
    } else {
      curtain_plan.val = None
    }
  }
  let disarm_curtain_later = fn() {
    let my_gen = curtain_plan_gen.val
    // Clear any unqueried offscreen keys once the list's set-out flush has run (matching `transition_run`'s double flush),
    // so a subsequent non-collapse transition (e.g. `kept_open`) can never mistake leftover keys for a curtain.
    @signals.after_flush(fn() {
      @signals.after_flush(fn() {
        if curtain_plan_gen.val == my_gen {
          curtain_plan.val = None
        }
      })
    })
  }
  let on_toggle_collapse = fn(gk : String) {
    arm_curtain(fn(k) {
      let cur = @signals.untracked(fn() { @sfbase.group_collapsed(src, id, k) })
      if k == gk { !cur } else { cur }
    })
    @view.transition(within=v, fn() {
      @sfbase.toggle_group_collapsed(src, id, gk)
    })
    disarm_curtain_later()
  }
  let on_set_all_collapsed = fn(collapsed : Bool) {
    arm_curtain(fn(_) { collapsed })
    @view.transition(within=v, fn() {
      @sfbase.set_all_groups_collapsed(src, id, collapsed)
    })
    disarm_curtain_later()
  }
  let hook_token = Ref(0)
  v.reacts(fn() { (current(), is_grouped.get()) }, fn(st) {
    if st.0 && st.1 {
      if hook_token.val != 0 {
        @sfbase.unregister_grouped_collapse_hook(id, hook_token.val)
      }
      hook_token.val = @sfbase.register_grouped_collapse_hook(
        id,
        fn() { @sfbase.all_groups_collapsed(src, id, days().map(fn(d) { d.key })) },
        on_set_all_collapsed,
      )
    } else if hook_token.val != 0 {
      let tok = hook_token.val
      hook_token.val = 0
      @sfbase.unregister_grouped_collapse_hook(id, tok)
    }
  })
  v.owns(fn() {
    if hook_token.val != 0 {
      let tok = hook_token.val
      hook_token.val = 0
      @sfbase.unregister_grouped_collapse_hook(id, tok)
    }
  })
  |> ignore
  // its lines' keys: those before its days, its visible days (collapse applied AFTER held_order), optional load_more, its foot
  let keys = fn() {
    let (lead, has_days) = lead_lines.get()
    let out = lead.copy()
    if has_days {
      if !is_grouped.get() {
        out.append(motion.lines(day_lines.get()))
      } else {
        // Walk `motion.lines(day_lines.get())` so archived-undo rows stay visible in grouped mode too.
        // Keep the currently active chat visible even when its project group is collapsed.
        let cur_days = days()
        let day_by_key : Map[String, ChatDay] = Map([])
        for d in cur_days {
          day_by_key[d.key] = d
        }
        let active_row_key = active_row_key_in(cur_days, kept_open.get())
        let mlines = motion.lines(day_lines.get())
        let mut cur_gkey = ""
        let mut cur_collapsed = false
        let mut any_collapsed = false
        let mut kept_now = ""
        let mut prev_listed = false
        let prev_kept = collapsed_kept.val
        let flush_gmore = fn(gk : String, col : Bool) {
          if gk != "" && !col {
            match day_by_key.get(gk) {
              Some(d) if d.chat_count > d.items.length() =>
                out.push("gmore/" + gk)
              _ => ()
            }
          }
        }
        for lk in mlines {
          if lk.has_prefix("h/") {
            flush_gmore(cur_gkey, cur_collapsed)
            cur_gkey = lk.exact_view(start=2).to_owned()
            cur_collapsed = @sfbase.group_collapsed(src, id, cur_gkey)
            if cur_collapsed {
              any_collapsed = true
            }
            out.push(lk)
          } else if lk.has_prefix("sub/") {
            if !cur_collapsed {
              out.push(lk)
            }
          } else if lk.has_prefix("r/") {
            if cur_collapsed && lk == active_row_key {
              kept_now = lk
            }
            if lk == prev_kept {
              prev_listed = true
            }
            if !cur_collapsed || lk == active_row_key || motion.gone_item(lk) is Some(_) {
              out.push(lk)
            }
          } else {
            out.push(lk)
          }
        }
        flush_gmore(cur_gkey, cur_collapsed)
        if kept_now != prev_kept {
          let until = v.cause_at() + @ui.move_most_ms
          kept_moves.clear()
          // (the one kept before goes as its group hides it again; one gone from the list is RowsMotion's)
          if prev_kept != "" && prev_listed {
            kept_moves[prev_kept] = until
          }
          if kept_now != "" {
            kept_moves[kept_now] = until
          }
          collapsed_kept.val = kept_now
        }
        // Reachability when any group is collapsed and more rows remain beyond the current window (a subsequent page
        // can land exclusively inside collapsed groups without growing visible keys, so near_foot alone cannot advance).
        if more.get() > 0 && any_collapsed {
          out.push("load_more")
        }
      }
    }
    out.push("foot")
    out
  }
  // (each row's chat by its name, as the days have it now: what reads it told only as that row's chat changes)
  let item_of = fn(name : String) -> ChatItem? { rows.get(name) }
  // (the shown one's rows: those an archived chat's neighbour is looked for in — matching collapsed visibility)
  v.reacts(
    fn() {
      let cur = current()
      let rev = revision.get()
      let grp = is_grouped.get()
      let open = open_chat()
      let collapsed_flags : Array[Bool] = []
      if cur && grp {
        for d in @signals.untracked(days) {
          collapsed_flags.push(@sfbase.group_collapsed(src, id, d.key))
        }
      }
      (cur, rev, grp, open, collapsed_flags)
    },
    fn(_) {
      if @signals.untracked(current) {
        let grp = @signals.untracked(fn() { is_grouped.get() })
        let cur_open = @signals.untracked(open_chat)
        let vis : Array[ChatItem] = []
        for d in @signals.untracked(days) {
          if !grp || !@signals.untracked(fn() { @sfbase.group_collapsed(src, id, d.key) }) {
            vis.append(d.items)
          } else {
            match cur_open {
              Some(r) =>
                for it in d.items {
                  if @sfbase.row_is(it, r) {
                    vis.push(it)
                    break
                  }
                }
              None => ()
            }
          }
        }
        listed.val = vis
        match @signals.untracked(read).0 {
          Some(view) => @sfbase.open_listed(view)
          None => ()
        }
      }
    },
  )
  // Prewarm shaping and subpixel glyph rasterization for upcoming offscreen rows after a drawn frame
  // without creating View nodes or scheduling extra frames.
  let warm_queued : Ref[Bool] = Ref(false)
  let warm_env : Ref[String] = Ref("")
  let warmed : Set[String] = Set([])
  v.owns(fn() {
    warm_queued.val = false
    warm_env.val = ""
    warmed.clear()
  })
  |> ignore
  v.reacts(
    fn() {
      (
        current(),
        revision.get(),
        v.words_scale(),
        @sfbase.first_page_waits.get(),
        @sfbase.first_splash_leaving.get(),
      )
    },
    fn(_) {
      if !@signals.untracked(current) ||
        @signals.untracked(fn() { @sfbase.first_page_waits.get() || @sfbase.first_splash_leaving.get() }) ||
        warm_queued.val {
        return
      }
      warm_queued.val = true
      @ui.after_drawn_frame(fn() {
        warm_queued.val = false
        if !v.alive() ||
          !@signals.untracked(current) ||
          @signals.untracked(fn() { @sfbase.first_page_waits.get() || @sfbase.first_splash_leaving.get() }) ||
          !@ui.words_ahead_able() {
          return
        }
      @signals.untracked(fn() {
        let (list_x, _, list_w, list_h) = v.laid_window_now()
        if list_w <= 0.0 || list_h <= 0.0 {
          return
        }
        let words_scale = v.words_scale()
        let theme = @sf.theme()
        let l = theme.chat_list
        let env_key = "\{id}|\{filter}|\{list_x}|\{list_w}|\{words_scale}|\{theme.dark}"
        if warm_env.val != env_key || warmed.length() > 256 {
          warm_env.val = env_key
          warmed.clear()
        }
        let row_pad = match frame.at {
          Whole => @sf.phone_row_in.px()
          Side | Tape => @sf.band_pad_in(frame.at)
        }
        let base_x = list_x + @sf.list_line_in(frame.at) + row_pad
        let marked_x = base_x + row_mark_w() + row_mark_gap()
        let heading_x = list_x +
          (match frame.at {
            Whole => @ui.Space::S5.px()
            Side | Tape => @sf.list_line_in(frame.at) + @sf.heading_in_at(frame.at)
          })
        let top_cov = (frame.top)()
        let scroll_y = scroll.drawn(v.tree)
        let row_h = dmax(1.0, l.row_h)
        let vis_start = dmax(0.0, (scroll_y - top_cov) / row_h).to_int()
        let vis_count = dmax(1.0, (list_h - top_cov) / row_h).to_int()
        let start = if vis_start + vis_count > 2 { vis_start + vis_count - 2 } else { 0 }
        let heading_look = @ui.style_words(l.heading_words)
        let heading_tab = @ui.style_tabular(l.heading_words)
        let mut idx = 0
        let mut count = 0
        for d in days() {
          if count >= 20 {
            break
          }
          let mut day_warmed = false
          for item in d.items {
            let cur = idx
            idx = idx + 1
            if cur < start {
              continue
            }
            if count >= 20 {
              break
            }
            if !day_warmed {
              day_warmed = true
              let hk = "h/" + d.label
              if !warmed.contains(hk) {
                warmed.insert(hk)
                @ui.words_ahead(d.label, heading_look, heading_x, words_scale, tabular=heading_tab) |> ignore
              }
            }
            let rk = "r/" + @sfbase.row_name(item)
            if warmed.contains(rk) {
              continue
            }
            warmed.insert(rk)
            count = count + 1
            let title_text = if item.hidden == Some(true) {
              item.title + " · " + @sf.t("web-main.filter.hidden")
            } else {
              item.title
            }
            let title_style = if item.unread { l.title_unread } else { l.title }
            let title_ox = if @sfbase.row_tone(item) != "" { marked_x } else { base_x }
            @ui.words_ahead(
              title_text,
              @ui.style_words(title_style),
              title_ox,
              words_scale,
              tabular=@ui.style_tabular(title_style),
            )
            |> ignore
            let state = match item.state_text {
              Some(s) => Some(s)
              None => item.decision_text
            }
            match state {
              Some(st) => {
                let lead = @sfbase.row_lead(item)
                let turn = lead == "decision" || lead == "need"
                let st_style = if item.unsent {
                  l.state_alert
                } else if turn {
                  l.state_turn
                } else {
                  l.state_quiet
                }
                match lead {
                  "need" | "done" | "archive" | "wait" | "watch" =>
                    if item.state_rest != "" {
                      @ui.words_ahead(
                        item.state_rest,
                        @ui.style_words(st_style),
                        marked_x,
                        words_scale,
                        tabular=@ui.style_tabular(st_style),
                      )
                      |> ignore
                    }
                  "decision" if item.state_lead_text != "" && st.has_prefix(item.state_lead_text) => {
                    let lead_style = st_style.then(l.state_lead)
                    let lead_w = @ui.words_ahead(
                      item.state_lead_text,
                      @ui.style_words(lead_style),
                      base_x,
                      words_scale,
                      tabular=@ui.style_tabular(lead_style),
                    )
                    let rest = st.clamped_view(start=item.state_lead_text.length()).to_owned()
                    @ui.words_ahead(
                      rest,
                      @ui.style_words(st_style),
                      base_x + lead_w,
                      words_scale,
                      tabular=@ui.style_tabular(st_style),
                    )
                    |> ignore
                  }
                  _ =>
                    @ui.words_ahead(
                      st,
                      @ui.style_words(st_style),
                      base_x,
                      words_scale,
                      tabular=@ui.style_tabular(st_style),
                    )
                    |> ignore
                }
              }
              None =>
                match item.last {
                  Some(last) if last != "" =>
                    @ui.words_ahead(
                      last,
                      @ui.style_words(l.last),
                      base_x,
                      words_scale,
                      tabular=@ui.style_tabular(l.last),
                    )
                    |> ignore
                  _ => ()
                }
            }
          }
        }
        @ui.words_ahead_flush()
      })
    })
  })
  let lead = fn() {
    match read().0 {
      Some(view) => view.leading
      None => "agents"
    }
  }
  // Pure-alpha presence fade-in when real chat days replace a visible `"wait"` skeleton (zero displacement, no RowsMotion bounce).
  let list_is_waiting = fn() {
    match read().0 {
      None => true
      Some(vw) =>
        match vw.note {
          Some(n) if vw.days.length() == 0 && (n.reading || n.failing.length() > 0) => true
          _ => false
        }
    }
  }
  let list_has_days = fn() {
    match read().0 {
      Some(vw) => vw.days.length() > 0
      None => false
    }
  }
  let list_fade = @motion.NodeWay::new(1.0)
  let saw_wait = Ref(@signals.untracked(fn() { list_is_waiting() && !@sfbase.first_page_waits.get() }))
  v.reacts(
    fn() { (list_is_waiting(), list_has_days(), @sfbase.first_page_waits.get()) },
    fn(st) {
      let (waiting, has_days, first_waits) = st
      if first_waits {
        saw_wait.val = false
      } else if waiting {
        saw_wait.val = true
      } else if saw_wait.val && has_days {
        saw_wait.val = false
        list_fade.go_from(v, 0.05, 1.0, @motion.tween(@motion.presence_in_ms, ease=Out))
      }
    },
    at_start=false,
  )
  v.grow(Is(1.0)).min_height(Is(Some(0.0))).alpha(By(fn() { list_fade.shown(v) })) |> ignore
  // (a chat's row in line `line`, its key as it is now (`key`: "r/" and its name, another's as the row is taken for
  // another, View::scrolls_window's reused): as its chat is now, the last it was where it is gone from the list (its
  // archive's 撤销 offered in its line, made again as that is scrolled back to))
  let row_line = fn(line : @view.View, key : () -> String) {
    let name = fn() { key().exact_view(start=2).to_owned() }
    let found = match @signals.untracked(fn() { item_of(name()) }) {
      Some(i) => Some(i)
      None => motion.gone_item(@signals.untracked(key))
    }
    guard found is Some(first) else { return }
    // (looked up once as its key or the days change, not by each of what of the row reads it: the last it was where it
    // is gone)
    // (what reads it woken only where the row comes out otherwise: a row its station's state makes anew at each change
    // of the list, offline or reconnecting, is the same row)
    let now = @signals.computed(
      fn(was : ChatItem?) {
        match item_of(name()) {
          Some(i) => i
          None => was.unwrap_or(first)
        }
      },
      same=fn(a, b) { physical_equal(a, b) || a == b },
    )
    let item = fn() { now.get() }
    let on = fn() {
      match open_chat() {
        Some(r) => @sfbase.row_is(item(), r)
        None => false
      }
    }
    // (gone from the list: its line closing its room where it was (the list's `goes`), drawn as it was; archived from
    // it, its line kept, the row's own node showing its tray there, till that is over and its room closes so)
    let show_proj : (() -> Bool)? = if @signals.untracked(fn() { @sfbase.workspace_projects_on(src, id) }) {
      Some(fn() {
        @sfbase.workspace_projects_on(src, id) &&
        !read().0.map_or(false, fn(vw) { vw.grouped }) &&
        @sfbase.project_filter_of(id) == All
      })
    } else {
      None
    }
    chat_row_node(
      line,
      src,
      tips,
      item,
      @signals.untracked(lead),
      on,
      frame.at,
      stint,
      list_ground=frame.ground,
      more=true,
      kept=fn() { motion.kept_line(key()) },
      show_project?=show_proj,
    )
    |> ignore
  }
  // (an archive's 撤销 over, or another's said: the line of the one before leaves)
  v.reacts(fn() { archived_here.get().map(fn(a) { a.n }) }, fn(_) { motion.undo_over(v, archived_here.untracked()) }, at_start=false)
  // (its bar along its right, clear of what is over its top and at its foot: the band, the bars)
  let list_place : @view.ListPlace[String] = @view.ListPlace::new()
  list_place.set_curtain(fn(k) {
    match curtain_plan.val {
      Some(p) if p.curtain.contains(k) => {
        p.curtain.remove(k)
        true
      }
      _ => false
    }
  })
  // Boundary heading keys & outgoing push-out state for desktop/medium docked stacks (updated only when the boundary
  // or single outgoing straddling heading changes so crisp 0.5pt hairlines and pre-clip fades ride with zero relayout
  // and O(1) signal fan-out).
  let top_edge_key : @signals.Signal[String?] = @signals.signal(None, same=fn(a, b) { a == b })
  let bot_edge_key : @signals.Signal[String?] = @signals.signal(None, same=fn(a, b) { a == b })
  let top_push_key : @signals.Signal[String?] = @signals.signal(None, same=fn(a, b) { a == b })
  let top_push_by : @signals.Signal[Double] = @signals.signal(0.0, same=fn(a, b) { a == b })
  let bot_push_key : @signals.Signal[String?] = @signals.signal(None, same=fn(a, b) { a == b })
  let bot_push_by : @signals.Signal[Double] = @signals.signal(0.0, same=fn(a, b) { a == b })
  let top_fade_span = @ui.Space::S3_5.px() - @ui.Space::S1.px()
  let bot_fade_span = @ui.Space::S1_5.px()
  let push_alpha_of = fn(key_fn : () -> String) -> () -> Double {
    fn() {
      let cur = key_fn()
      if top_push_key.get() == Some(cur) {
        // Heading has pt = S3_5 (14pt); dissolve foreground completely S1 (4pt) before glyphs hit top_edge
        let a = 1.0 - top_push_by.get() / top_fade_span
        if a <= 0.0 { 0.0 } else if a >= 1.0 { 1.0 } else { a }
      } else if bot_push_key.get() == Some(cur) {
        // Heading has >=7pt below glyphs (pb = S1 + descender room); dissolve over S1_5 (6pt) before hitting bottom_edge
        let a = 1.0 - bot_push_by.get() / bot_fade_span
        if a <= 0.0 { 0.0 } else if a >= 1.0 { 1.0 } else { a }
      } else {
        1.0
      }
    }
  }
  // Register virtualized bidirectional section stacking ONLY in project-grouped mode so flat mode keeps
  // zero extra nodes, zero extra bindings, and zero NodeId shift.
  if pane_grouped {
    list_place.set_sections(
      fn(k) { k.has_prefix("h/") },
      tail=fn(k) { k == "load_more" || k == "foot" },
      top_edge=frame.top,
      bottom_edge=frame.foot,
      rows=frame.section_rows,
      air=fn(_) { 0.0 },
      chrome=fn(host, read_chrome) {
        section_chrome_node(
          host,
          read_chrome,
          frame,
          days,
          fn() { is_grouped.get() },
          list_place,
          top_edge_key,
          bot_edge_key,
          top_push_key,
          top_push_by,
          bot_push_key,
          bot_push_by,
          sticky_docked?,
        )
      },
    )
  }
  let on_press_group_heading = fn(gk : String) {
    match list_place.section_state("h/" + gk) {
      Above | Below => list_place.bring_section("h/" + gk, glide=true)
      Flow | Active => on_toggle_collapse(gk)
    }
  }
  v.scrolls_window(
    scroll,
    keys,
    est=@signals.untracked(fn() { @sf.theme().chat_list.row_h }),
    bar=@ui.tree_scroll_bar(),
    top_covered=frame.top,
    bar_clear=fn() { ((frame.top)(), (frame.foot)()) },
    place=list_place,
    // (what comes, goes or goes ahead of others as the list changes while it is watched makes its way, the list's own:
    // RowsMotion says which; kept_moving handles a collapsed group's kept active chat; one-shot CurtainPlan covers
    // exact projected collapse/expand row diffs)
    comes=fn(k) {
      if motion.comes(k) || kept_moving(k) {
        true
      } else {
        match curtain_plan.val {
          Some(p) if p.come.contains(k) => {
            p.come.remove(k)
            true
          }
          _ => false
        }
      }
    },
    // (and a part at its top a person's act took away (a restart's card let go of, in a transition): closing its room
    // as it goes, the rows under it not jumping up into it; one the data took away goes at once, outside a transition)
    goes=fn(k) {
      if motion.goes(k) || kept_moving(k) || k.has_prefix("part/") {
        true
      } else {
        match curtain_plan.val {
          Some(p) if p.go.contains(k) => {
            p.go.remove(k)
            true
          }
          _ => false
        }
      }
    },
    reorders=fn(k) { motion.moves(k) },
    // scrolled to within a screen of its foot while the core has more of its rows: its window a step more, the rows
    // added coming into the list it holds. A screen, not a screen and a half: its first window is what its room shows
    // and a screen more (sfbase's first_window), its foot a screen and a little below at rest, which a screen and a
    // half would have grown the moment it opened
    near_foot=(1.0, fn() { more.get() > 0 }, fn() {
      @sfbase.chats_grow_query(src, id, @signals.untracked(query), @signals.untracked(fn() { held_rows.get() }), @signals.untracked(fn() { more.get() }))
    }),
    fn(b, k) {
    b.box(fn(line) {
      @sf.style_node(line, fn() { @sf.list_line(frame.at) })
      match k {
        "top" => line.height(By(fn() { Some((frame.top)() + @sf.theme().chat_list.top_in) })) |> ignore
        "foot" =>
          line.height(By(fn() {
            let base = (frame.foot)() + @sf.list_foot_in(frame.at)
            if pane_grouped && frame.at == Whole {
              Some(dmax(base, (frame.section_chrome_bottom)() + whole_group_pill_min_h + whole_group_pill_foot_gap))
            } else {
              Some(base)
            }
          }))
          |> ignore
        "search" => {
          let tucked = @signals.computed(fn(_) { search_tucked(read().0) })
          let reveal_at = fn(cover : () -> Double) {
            if !tucked.get() {
              1.0
            } else {
              let band = @sf.theme().chat_list
              let vis_bottom = (frame.top)() + band.top_in + band.band_h - scroll.drawn(line.tree)
              let emerged = vis_bottom - cover()
              if emerged <= 0.5 {
                0.0
              } else if emerged >= 22.5 {
                1.0
              } else {
                (emerged - 0.5) / 22.0
              }
            }
          }
          let reveal = match frame.at {
            Whole => {
              let revealed = @signals.computed(fn(_) { reveal_at(frame.under) })
              fn() { revealed.get() }
            }
            Side | Tape => {
              let revealed = @signals.computed(fn(_) { reveal_at(frame.top) })
              fn() { revealed.get() }
            }
          }
          let field = search_field_node(line, frame.at, reveal~)
          // the list's first time with its rows: the search tucked over them out of view, the first line after it at the
          // foot of what covers the list (frame.under: a phone's top bar, not the room under it; a side column's band,
          // the room over the list), there once scrolled to (Scroll::tucks: as far as the room over the list and the
          // field's line come to past that foot)
          scroll.tucks(
            field,
            fn() {
              match frame.at {
                Side | Tape => (frame.top)()
                Whole => (frame.under)()
              }
            },
            kept=fn() { tucked.get() },
          )
        }
        "wait" => list_waiting_node(line, src, read, frame.at, tips, stint)
        "empty" => list_empty_node(line, read, filter, frame.at, unread=fn() { query().unread })
        "load_more" =>
          @sf.action_box_node(line, fn() { @sf.t("web-pages.projects.load_more") }, fn(_) {
            @sfbase.chats_grow_query(src, id, @signals.untracked(query), @signals.untracked(fn() { held_rows.get() }), @signals.untracked(fn() { more.get() }))
          }, fn(r) {
            r.row(Is(true)).lines_up(Is(Some(Middle))).padding(Is((proj_pad_x, proj_s2, proj_pad_x, proj_s2))) |> ignore
            @sf.words_node(r, fn() { @sf.t("web-pages.projects.load_more") }, fn() { proj_summary_words }) |> ignore
          })
          |> ignore
        _ if k.has_prefix("gmore/") => {
          let gkey = k.exact_view(start=6).to_owned()
          let day_of = fn() {
            let ds = days()
            for i = 0; i < ds.length(); i = i + 1 {
              if ds[i].key == gkey {
                return Some(ds[i])
              }
            }
            None
          }
          @sf.action_box_node(line, fn() { @sf.t("web-pages.projects.load_more") }, fn(_) {
            match @signals.untracked(day_of) {
              Some(d) =>
                match d.group_kind {
                  "project" =>
                    match d.group_project {
                      Some(p) if p != "" => @sfbase.set_project_filter(id, Named(p))
                      _ => ()
                    }
                  "unclassified" | "cross" => @sfbase.set_project_filter(id, Unclassified)
                  _ => ()
                }
              None => ()
            }
          }, fn(r) {
            r.row(Is(true)).lines_up(Is(Some(Middle))).padding(Is((proj_pad_x, proj_s1_5, proj_pad_x, proj_s1_5))) |> ignore
            @sf.words_node(
              r,
              fn() {
                match day_of() {
                  Some(d) => {
                    let rem = d.chat_count - d.items.length()
                    if rem > 0 { @sf.t("web-main.projects.group_more", args=[("n", rem.to_string())]) } else { "" }
                  }
                  None => ""
                }
              },
              fn() { proj_summary_words },
            )
            |> ignore
          })
          |> ignore
        }
        _ if k.has_prefix("part/") => {
          let part = k.exact_view(start=5).to_owned()
          let (view, _) = @signals.untracked(read)
          let parts = (frame.before)(filter, view) + (frame.after)(filter, view)
          for i = 0; i < parts.length(); i = i + 1 {
            if parts[i].key == part {
              (parts[i].make)(line)
              break
            }
          }
        }
        _ if k.has_prefix("h/") =>
          if !pane_grouped {
            @sf.list_heading_node(line, fn() { k.exact_view(start=2).to_owned() }, frame.at)
          } else {
            if frame.at != Whole {
              line.sticky_section().ground(By(frame.ground)) |> ignore
              sticky_heading_rules_node(line, fn() { k }, top_edge_key, bot_edge_key)
            }
            list_day_or_group_heading_node(
              line,
              src,
              id,
              fn() { k.exact_view(start=2).to_owned() },
              days,
              fn() { is_grouped.get() },
              frame.at,
              tips,
              on_press_group_heading,
              push_alpha?=if frame.at != Whole { Some(push_alpha_of(fn() { k })) } else { None },
            )
          }
        _ if k.has_prefix("sub/") => {
          let rest = k.exact_view(start=4)
          let lbl = match rest.find("\u{1}") {
            Some(idx) => {
              let after = rest.exact_view(start=idx + 1)
              match after.find("\u{1}") {
                Some(idx2) => after.exact_view(end=idx2).to_owned()
                None => after.to_owned()
              }
            }
            None => rest.to_owned()
          }
          list_group_day_sub_heading_node(line, lbl, frame.at)
        }
        // (a row of the list's, or one archived from it whose line is kept, its 撤销 there)
        _ => row_line(line, fn() { k })
      }
    })
    |> ignore
  },
    // (a chat's row, and a day's heading, as it no more shows, taken by the next of its kind to come to show: its key
    // that one's, not made and let go as the list is scrolled; one gone, as it was, not)
    reused=fn(k) {
      if k.has_prefix("r/") && motion.gone_item(k) is None {
        Some(0)
      } else if k.has_prefix("h/") {
        Some(1)
      } else {
        None
      }
    },
    make_reused=fn(b, key) {
      b.box(fn(line) {
        @sf.style_node(line, fn() { @sf.list_line(frame.at) })
        if b.reused_kind() == Some(1) {
          if !pane_grouped {
            @sf.list_heading_node(line, fn() { key().exact_view(start=2).to_owned() }, frame.at)
          } else {
            if frame.at != Whole {
              line.sticky_section().ground(By(frame.ground)) |> ignore
              sticky_heading_rules_node(line, key, top_edge_key, bot_edge_key)
            }
            list_day_or_group_heading_node(
              line,
              src,
              id,
              fn() { key().exact_view(start=2).to_owned() },
              days,
              fn() { is_grouped.get() },
              frame.at,
              tips,
              on_press_group_heading,
              push_alpha?=if frame.at != Whole { Some(push_alpha_of(key)) } else { None },
            )
          }
        } else {
          row_line(line, key)
        }
      })
      |> ignore
    },
  )
  |> ignore
}

///|
/// A list read the first time, or with no rows to show while it waits on a station or cannot read one (list_waiting's)
/// in `v`: the rows to come in their bones, what is wrong over them in red, as many as the theme's chats' list has them.
fn list_waiting_node(
  v : @view.View,
  src : Source,
  read : () -> (ChatsView?, String?),
  at : @sf.ListAt,
  tips : @sf.TipLayer,
  stint : () -> Int,
) -> Unit {
  let note = fn() {
    match read().0 {
      Some(v) => v.note
      None => None
    }
  }
  let reading = fn() {
    match note() {
      Some(n) => n.reading
      None => true
    }
  }
  @sf.waiting_node(
    v,
    fn(s) {
      let l = @sf.theme().chat_list
      let n = if @signals.untracked(reading) { l.waiting_rows } else { l.waiting_noted }
      for i in 0..<n {
        let item = sample_chat(i)
        chat_row_node(s, src, tips, fn() { item }, "agents", fn() { false }, at, stint, more=i + 1 < n) |> ignore
      }
    },
    error=fn() { read().1.unwrap_or("") },
    note=fn() {
      // Suppress the skeleton breathing cycle while the whole page is hidden behind the first-page splash so
      // `waiting_node` does not tick 120 hidden skeleton nodes every frame during cold-start loading.
      let hidden = @sfbase.first_page_waits.get()
      match note() {
        Some(nt) => { reading: !hidden && nt.reading, text: nt.text.unwrap_or(@sf.t("common.reading")), failing: nt.failing }
        None => { reading: !hidden, text: @sf.t("common.reading"), failing: [] }
      }
    },
  )
}

///|
/// A list with nothing in it (list_empty's) in `v`: across the whole screen, the phone's illustration and what to do (a
/// new chat; with no station, the stations); in a side column (`at`), the sidebar's words (with no station, its link to
/// them).
fn list_empty_node(
  v : @view.View,
  read : () -> (ChatsView?, String?),
  filter : String,
  at : @sf.ListAt,
  unread? : () -> Bool = fn() { false },
) -> Unit {
  let stations = fn() {
    match read().0 {
      Some(v) => v.stations
      None => 0
    }
  }
  v.switch_by(fn() {
    if at != Whole {
      if unread() { 3 } else { 0 }
    } else if stations() == 0 && filter == "all" && !unread() {
      1
    } else if unread() {
      4
    } else {
      2
    }
  }, fn(p, which) {
    match which {
      0 =>
        p.box(fn(b) {
          @sf.style_node(b, fn() { said_box })
          match filter {
            "mine" => @sf.words_node(b, fn() { @sf.t("web-main.sidebar.noneMine") }, fn() { said_words }) |> ignore
            "watching" => @sf.words_node(b, fn() { @sf.t("web-main.sidebar.noneWatching") }, fn() { said_words }) |> ignore
            "hidden" => @sf.words_node(b, fn() { @sf.t("web-main.filter.hiddenEmpty") }, fn() { said_words }) |> ignore
            _ =>
              b.switch_by(fn() { stations() > 0 }, fn(q, some) {
                if some {
                  @sf.words_node(q, fn() { @sf.t("web-main.sidebar.none") }, fn() { said_words }) |> ignore
                } else {
                  @sf.note_link_node(q, fn() { @sf.t("web-main.sidebar.noStation.before") }, fn() {
                    @sf.t("web-main.sidebar.noStation.link")
                  }, fn() { open_page(Place("stations")) })
                }
              })
          }
        })
        |> ignore
      1 =>
        p.box(fn(b) {
          @sf.style_node(b, fn() { empty_first })
          @sf.drawable_node(b, if @sf.theme().dark { "illus_no_station_dark" } else { "illus_no_station" }, illustration_w) |> ignore
          @sf.words_node(b, fn() { @sf.t("android-settings.station.first") }, fn() { empty_title }) |> ignore
          @sf.words_node(b, fn() { @sf.t("android-settings.station.firstNote") }, fn() { empty_note }) |> ignore
        })
        |> ignore
      3 =>
        p.box(fn(b) {
          @sf.style_node(b, fn() { said_box })
          @sf.words_node(b, fn() { @sf.t("web-main.filter.unreadEmpty") }, fn() { said_words }) |> ignore
        })
        |> ignore
      4 =>
        p.box(fn(b) {
          @sf.style_node(b, fn() { empty_box })
          @sf.drawable_node(b, if @sf.theme().dark { "illus_new_chat_dark" } else { "illus_new_chat" }, illustration_w) |> ignore
          @sf.words_node(b, fn() { @sf.t("web-main.filter.unreadEmpty") }, fn() { empty_words }) |> ignore
        })
        |> ignore
      _ =>
        p.box(fn(b) {
          @sf.style_node(b, fn() { empty_box })
          @sf.drawable_node(b, if @sf.theme().dark { "illus_new_chat_dark" } else { "illus_new_chat" }, illustration_w) |> ignore
          match filter {
            "mine" => @sf.words_node(b, fn() { @sf.t("android-chat.home.empty.mine") }, fn() { empty_words }) |> ignore
            "watching" =>
              @sf.words_node(b, fn() { @sf.t("android-chat.home.empty.watching") }, fn() { empty_words }) |> ignore
            "hidden" => @sf.words_node(b, fn() { @sf.t("web-main.filter.hiddenEmpty") }, fn() { empty_words }) |> ignore
            _ => {
              @sf.words_node(b, fn() {
                @sf.t(if stations() > 1 { "android-chat.home.empty.many" } else { "android-chat.home.empty.one" })
              }, fn() { empty_note })
              |> ignore
              @sf.action_box_node(b, fn() { @sf.t("android-chat.newChat") }, fn(_) { open_page(NewChat) }, fn(k) {
                @sf.words_node(k, fn() { @sf.t("android-chat.newChat") }, fn() { empty_link }) |> ignore
              })
              |> ignore
            }
          }
        })
        |> ignore
    }
  })
}


///|
/// Where each list made once is scrolled to, by its key (its workspace's and filter's): kept while the app runs, the
/// same as it is left and come back to.
// kept across runs: put back as a run begins (sidebar_reset)
let list_scrolls : Map[String, @view.Scroll] = Map([])

///|
// kept across runs: put back as a run begins (sidebar_reset)
let list_scroll_order : Array[String] = []

///|
let list_scroll_max : Int = 32

///|
/// Each of the lists made once at its top (what is tucked over its rows in view): as a recording's list at its top
/// (sfapp's tape: listTop) has it.
pub fn lists_top() -> Unit {
  for _, s in list_scrolls {
    s.put(0.0)
  }
}

///|
/// List `key`'s scroll (list_scrolls'), made the first time it is asked for, with bounded LRU eviction (max 32).
fn list_scroll(key : String) -> @view.Scroll {
  match list_scrolls.get(key) {
    Some(s) => {
      match list_scroll_order.search(key) {
        Some(idx) => {
          list_scroll_order.remove(idx) |> ignore
          list_scroll_order.push(key)
        }
        None => list_scroll_order.push(key)
      }
      s
    }
    None => {
      let s = @view.Scroll::list()
      list_scrolls[key] = s
      list_scroll_order.push(key)
      while list_scroll_order.length() > list_scroll_max {
        let oldest = list_scroll_order.remove(0)
        list_scrolls.remove(oldest)
      }
      s
    }
  }
}

///|
/// Whether a list as `view` says has the search at its top (sidebar.mbt's lines'): out of view till the list is pulled
/// down past its first row (Telegram's; asked 2026-11-14, a mouse's as a finger's, ⌘K beside it), while it has rows to
/// look in; not where the system's glass has a search of its own (sfdesk's chats.mbt sidebar_glass).
fn search_tucked(view : ChatsView?) -> Bool {
  if @sf.native_able() {
    return false
  }
  match view {
    Some({ note: Some({ empty: true, .. }), .. }) => false
    None => false
    Some(_) => true
  }
}

///|
/// What of a list's lines comes, goes and moves among them by data as it changes while it is watched, its list's own
/// way (View::scrolls_window's `comes`, `goes`, `reorders`: the column's one way, the framework's): a row or a day new
/// to it comes where it is, its room opening; one gone closes its room where it was, drawn as it was; one gone ahead of
/// others closes where it was and opens where it is now, in the same way (the user, 2026-10-31: 「原地缩下去再从目标点挤出
/// 来更合理」). What this keeps is only what the list cannot
/// know: whether a change is one it is watched through (not the first time it has rows, nor the list not shown, nor
/// one its page took back from the stack's shelf: a new stint), the lines that come there at once all the same (a
/// page more's, after the last it had; a row archived here come back), and the rows archived from their row whose
/// line is kept (their 撤销 offered there) till that is over.
priv struct RowsMotion {
  mut last : Array[String]
  mut last_items : Map[String, ChatItem]
  mut had : Bool
  // (the page's stay on top it was last said in: Nav's stint)
  mut stint : Int
  // (how many rows it held as it was last said: rows held grown within a window asked past that, a page more came)
  mut held : Int
  // (whether its last change was said while it is watched: what came, went or moved by it makes its way)
  mut watched : Bool
  // (the lines new to it by its last change that are there at once all the same)
  quiet : Set[String]
  // (rows gone from it that were archived from their rows (archived_here's): kept among its lines, each after the line
  // it came after, as it was, while their 撤销 is offered; their line closing as a row gone does once that is over
  // (undo_over: `closed`), or the list's again as their chat comes back)
  undo_lines : Map[String, (ChatItem?, String)]
  closed : Set[String]
  told : @signals.Signal[Int]
  // (whether it was catching up as it was last said: what the stations bring in then, the last of it too, is there at
  // once)
  mut syncing : Bool
}

///|
fn RowsMotion::new() -> RowsMotion {
  {
    last: [],
    last_items: {},
    had: false,
    stint: 0,
    held: 0,
    watched: false,
    quiet: Set([]),
    undo_lines: {},
    closed: Set([]),
    told: @signals.signal(0),
    syncing: false,
  }
}

///|
/// The days `days` as lines (a heading, optional time sub-headings inside project groups, and its rows each),
/// by their stable collision-free keys (`d.key`).
fn day_keys(days : Array[ChatDay]) -> Array[String] {
  let out = []
  for d in days {
    out.push("h/" + d.key)
    let mut bi = 0
    let seen_sub : Map[String, Int] = Map([])
    for i, item in d.items {
      while bi < d.day_breaks.length() && d.day_breaks[bi].0 < i {
        bi += 1
      }
      if bi < d.day_breaks.length() && d.day_breaks[bi].0 == i {
        let lbl = d.day_breaks[bi].1
        if lbl != "" {
          let n = seen_sub.get(lbl).unwrap_or(0)
          seen_sub[lbl] = n + 1
          let sk = if n == 0 {
            "sub/" + d.key + "\u{1}" + lbl
          } else {
            "sub/" + d.key + "\u{1}" + lbl + "\u{1}" + @sfbase.row_name(item)
          }
          out.push(sk)
        }
        bi += 1
      }
      out.push("r/" + @sfbase.row_name(item))
    }
  }
  out
}

///|
/// Crisp 0.5pt optical boundary hairlines glued directly to a desktop/medium sticky heading row:
/// draws a bottom hairline only when this heading is the bottom-most top-docked row, and a top hairline only when this
/// heading is the top-most bottom-docked row (zero double lines, zero relayout, zero sizes_steady drift).
fn sticky_heading_rules_node(
  line : @view.View,
  key : () -> String,
  top_edge_key : @signals.Signal[String?],
  bot_edge_key : @signals.Signal[String?],
) -> Unit {
  line.box(fn(bot_line) {
    bot_line
    .over(Is(true), edges=(Some(0.0), None, Some(0.0), Some(0.0)))
    .height(Is(Some(0.5)))
    .ground(By(fn() { @sf.theme().p.line }))
    .alpha(By(fn() { if top_edge_key.get() == Some(key()) { 1.0 } else { 0.0 } }))
    .points(Is(false))
    |> ignore
  })
  |> ignore
  line.box(fn(top_line) {
    top_line
    .over(Is(true), edges=(Some(0.0), Some(0.0), Some(0.0), None))
    .height(Is(Some(0.5)))
    .ground(By(fn() { @sf.theme().p.line }))
    .alpha(By(fn() { if bot_edge_key.get() == Some(key()) { 1.0 } else { 0.0 } }))
    .points(Is(false))
    |> ignore
  })
  |> ignore
}

///|
let whole_group_pill_min_h : Double = 44.0

///|
let whole_group_pill_foot_gap : Double = 8.0

///|
/// List-owned overlay chrome for grouped sticky sections:
/// - `Side | Tape`: opaque `[0, top_edge]` top-band mask when top headings are docked (prevents rows from peeking
///   behind the sidebar top band while leaving `scroll = 0` and tucked search untouched), and publishes boundary heading
///   keys for crisp 0.5pt sticky-row hairlines (zero floating pills over chat rows).
/// - `Whole`: persistent bottom-left Apple iOS 26 Liquid Glass floating group switcher pill above the bottom tab bar,
///   always visible while grouped (including at `scroll = 0` and continuously across scrolls) and suppressed only by
///   shell overlays (`frame.section_chrome_suppress()`), with a full >=44pt touch target; tapping opens the native
///   group-jump sheet/menu.
fn section_chrome_node(
  host : @view.View,
  read_chrome : () -> @view.SectionChrome[String],
  frame : ListsNodeFrame,
  days : () -> Array[ChatDay],
  is_grouped : () -> Bool,
  list_place : @view.ListPlace[String],
  top_edge_key : @signals.Signal[String?],
  bot_edge_key : @signals.Signal[String?],
  top_push_key : @signals.Signal[String?],
  top_push_by : @signals.Signal[Double],
  bot_push_key : @signals.Signal[String?],
  bot_push_by : @signals.Signal[Double],
  sticky_docked? : @signals.Signal[(Bool, Bool)],
) -> Unit {
  match frame.at {
    Side | Tape => {
      host.reacts(
        fn() {
          if !is_grouped() {
            (None, None, None, None, false, false)
          } else {
            let c = read_chrome()
            let td = c.top_edge > 0.0 && (c.top_stack_h > 0.0 || c.active is Some(_))
            let bd = c.bottom_edge > 0.0 && c.bot_stack_h > 0.0
            (c.top_edge_key, c.bot_edge_key, c.top_push, c.bot_push, td, bd)
          }
        },
        fn(state) {
          let (te_k, be_k, tp, bp, td, bd) = state
          top_edge_key.set(te_k)
          bot_edge_key.set(be_k)
          match sticky_docked {
            Some(sd) => sd.set((td, bd))
            None => ()
          }
          // Write `by` before `key` on `Some` (and clear `key` before resetting `by` on `None`) so a newly pushed
          // heading never briefly evaluates with the previous heading's `by`.
          match tp {
            Some((k, by)) => {
              top_push_by.set(by)
              top_push_key.set(Some(k))
            }
            None => {
              top_push_key.set(None)
              top_push_by.set(0.0)
            }
          }
          match bp {
            Some((k, by)) => {
              bot_push_by.set(by)
              bot_push_key.set(Some(k))
            }
            None => {
              bot_push_key.set(None)
              bot_push_by.set(0.0)
            }
          }
        },
      )
      match sticky_docked {
        Some(sd) => host.owns(fn() { sd.set((false, false)) }) |> ignore
        None => ()
      }
      // Mask the soft-fade region [0, top_edge] behind the top band once any section reaches or docks at top_edge
      // (+1pt into the heading's 14pt solid top padding so fractional DPI/zoom/Tape insets never open a 1px crack).
      // On the translucent peeking glass drawer, the outer `lists` clip cuts `[0, top_inset]` so `cap` paints only
      // `[top_inset, top_edge + 1]` in `frame.ground` (drawer glass surface tone) at 100% alpha (via `sticky_docked`).
      host.box(fn(cap) {
        cap
        .over(Is(true), edges=(Some(0.0), Some(0.0), Some(0.0), None))
        .height(By(fn() {
          let c = read_chrome()
          Some(
            if is_grouped() && c.top_edge > 0.0 && (c.top_stack_h > 0.0 || c.active is Some(_)) {
              c.top_edge + 1.0
            } else {
              0.0
            },
          )
        }))
        .ground(By(frame.ground))
        .points(Is(false))
        |> ignore
      })
      |> ignore
      // Matching bottom-band mask for the bottom-stacked state when a foot band is present (zero extra nodes when
      // bottom_edge == 0; covers stacked headers only since bottom has no `active` sentinel and lists_foot_node is opaque).
      host.show(at_once=true, fn() { is_grouped() && read_chrome().bottom_edge > 0.0 }, fn(fcap) {
        fcap
        .over(Is(true), edges=(Some(0.0), None, Some(0.0), Some(0.0)))
        .height(By(fn() {
          let c = read_chrome()
          Some(if c.bot_stack_h > 0.0 && c.bottom_edge > 0.0 { c.bottom_edge + 1.0 } else { 0.0 })
        }))
        .ground(By(frame.ground))
        .points(Is(false))
        |> ignore
      })
    }
    Whole => {
      // Geometry constants for the persistent bottom-left Liquid Glass floating group switcher pill:
      // aligned flush with the bottom Liquid Glass tab bar's left inset (`22pt`), sitting cleanly above the tab bar
      // (`frame.section_chrome_bottom()`), with a single-layer `>= 44pt` Liquid Glass capsule directly on the button
      // so `Tree::covered_under` holds across row seams (zero `apart:` faults) and every touch gets a full 44pt target.
      let pill_left_inset = 22.0
      let pill_min_h = whole_group_pill_min_h
      let pill_vpad = 8.0
      let menu_serial : @signals.Signal[Int] = @signals.signal(0, same=fn(a, b) { a == b })
      let own_menu_drawn = fn() {
        let s = menu_serial.get()
        s != 0 && @sf.presented_drawn_of(s)
      }
      let pill_live = @signals.computed(fn(_) {
        is_grouped() && !days().is_empty() && !(frame.section_chrome_suppress)()
      })
      host
      .lies_along(Is(End))
      .lines_up(Is(Some(Start)))
      .padding(By(fn() {
        (pill_left_inset, 0.0, pill_left_inset, dmax(0.0, (frame.section_chrome_bottom)()))
      }))
      |> ignore
      host.show(fn() { pill_live.get() || own_menu_drawn() }, at_once=true, fn(slot) {
        slot
        .alpha(By(fn() { if pill_live.get() { 1.0 } else { 0.0 } }))
        .shrink(Is(1.0))
        .min_width(Is(Some(0.0)))
        |> ignore
        let active_day = fn() -> ChatDay? {
          let ds = days()
          if ds.is_empty() {
            return None
          }
          let c = read_chrome()
          match c.active {
            Some(k) if k.has_prefix("h/") => {
              let gk = k.exact_view(start=2).to_owned()
              let mut found = -1
              for i, d in ds {
                if d.key == gk {
                  found = i
                  break
                }
              }
              if found >= 0 {
                if found + 1 < ds.length() && !c.next_top.is_inf() && c.next_top <= c.top_edge + 4.0 {
                  Some(ds[found + 1])
                } else {
                  Some(ds[found])
                }
              } else {
                Some(ds[0])
              }
            }
            _ => Some(ds[0])
          }
        }
        let name_label = fn() { active_day().map_or("", fn(d) { d.label }) }
        let count_label = fn() { active_day().map_or("", fn(d) { d.chat_count.to_string() }) }
        let a11y_label = fn() {
          let nm = name_label()
          let cnt = count_label()
          if nm == "" { "" } else if cnt == "" { nm } else { nm + " " + cnt }
        }
        let btn = @sf.action_box_node(
          slot,
          a11y_label,
          fn(anchor) {
            let cur_days = @signals.untracked(days)
            guard !cur_days.is_empty() else { return }
            let cur_key = @signals.untracked(fn() { active_day().map(fn(d) { d.key }) })
            let items : Array[@sf.MenuItem?] = cur_days.map(fn(d) {
              let hk = "h/" + d.key
              let item_label = d.label + "  " + d.chat_count.to_string()
              Some(
                @sf.menu_item_of(
                  item_label,
                  fn() { list_place.bring_section(hk, glide=true) },
                  chosen=cur_key == Some(d.key),
                ),
              )
            })
            @signals.start_batch()
            @sf.menu(items, from=Node(anchor), along=Start, side=Top)
            menu_serial.set(@sf.last_presented())
            @signals.end_batch()
          },
          fn(pill) {
            @sf.glass_capsule_node(pill, min_height=Some(pill_min_h), radius=Some(999.0), interactive=true, trigger=true)
            .row(Is(true))
            .lines_up(Is(Some(Middle)))
            .gap(Is(6.0))
            .padding(Is((15.0, pill_vpad, 12.0, pill_vpad)))
            .min_width(Is(Some(pill_min_h)))
            .max_width(Is(Some(220.0)))
            .shrink(Is(1.0))
            |> ignore
            @sf.words_node(pill, name_label, fn() { proj_group_heading_style })
            .cuts(Is(true))
            .allow_ellipsis(Is(true))
            .shrink(Is(1.0))
            .min_width(Is(Some(0.0)))
            |> ignore
            @sf.words_node(pill, count_label, fn() { proj_row_count }).shrink(Is(0.0)) |> ignore
            @sf.icon_node(pill, "chevron-down", 13.0, By(fn() { @sf.theme().p.muted })).shrink(Is(0.0)) |> ignore
          },
        )
        btn
        .presses(By(fn() { pill_live.get() }))
        .hides(By(fn() { !pill_live.get() }))
        |> ignore
      })
    }
  }
}

///|
/// A project group header's name (Level 1): keeps `size=Meta` to match `proj_row_count` (exact vertical alignment on
/// every tier, including `home_wbtest`'s 小屏 alignment check) while using `Semibold Fg` so it clearly dominates
/// Level-2 time sub-headings (`Caption Medium Muted`) below it.
// kept across runs: immutable style
let proj_group_heading_style : @ui.TextStyle = @ui.text_style(size=Meta, weight=Semibold, color=Fg, wrap=false, w=Cut)

///|
/// A time sub-heading inside a project group (Level 2): softer, more compact muted caption aligned with chat titles.
// kept across runs: immutable style
let proj_sub_day_style : @ui.TextStyle = @ui.text_style(size=Caption, weight=Medium, color=Muted, wrap=false, w=Cut)

///|
/// Render a compact non-interactive time sub-heading (`今天`, `昨天`, `已固定`, ...) inside an expanded project group.
fn list_group_day_sub_heading_node(line : @view.View, label : String, at : @sf.ListAt) -> Unit {
  line.box(fn(h) {
    @sf.style_node(h, fn() { @ui.style(pt=S1_5, pb=S0_5).then(@sf.list_row_in(at)) })
    @sf.words_node(h, fn() { label }, fn() { proj_sub_day_style })
    .cuts(Is(true))
    .allow_ellipsis(Is(true))
    |> ignore
  })
  |> ignore
}

///|
/// How big a project group header's chevron is.
let group_chevron : Double = 12.0

///|
/// Render either a plain time-mode day heading (`@sf.list_heading_node`) or an interactive collapsible project group header.
/// The header is a pressable row over its chats, so it lines up with them, not with a time heading (20 in on both sides
/// across the whole screen): its name as far in as their titles (`@sf.list_row_in`), its chevron centred in the column
/// their last marks stand in (`@sf.list_end_column`).
fn list_day_or_group_heading_node(
  line : @view.View,
  src : Source,
  ws : String,
  gkey : () -> String,
  days : () -> Array[ChatDay],
  grouped : () -> Bool,
  at : @sf.ListAt,
  tips : @sf.TipLayer,
  on_toggle_collapse : (String) -> Unit,
  push_alpha? : () -> Double,
) -> Unit {
  let day_of = fn() {
    let ds = days()
    let gk = gkey()
    for i = 0; i < ds.length(); i = i + 1 {
      if ds[i].key == gk {
        return Some(ds[i])
      }
    }
    None
  }
  line.switch_by(grouped, fn(p, is_grp) {
    if !is_grp {
      @sf.list_heading_node(p, fn() { day_of().map_or(gkey(), fn(d) { d.label }) }, at)
    } else {
      let collapsed = fn() { @sfbase.group_collapsed(src, ws, gkey()) }
      let label = fn() { day_of().map_or(gkey(), fn(d) { d.label }) }
      let count_text = fn() { day_of().map_or("0", fn(d) { d.chat_count.to_string() }) }
      let btn = @sf.action_box_node(
        p,
        fn() { label() + " " + count_text() },
        fn(_) { on_toggle_collapse(@signals.untracked(gkey)) },
        expanded=fn() { !collapsed() },
        disabled?=push_alpha.map(fn(a) { fn() { a() < 0.999 } }),
        fn(row) {
          // (its chevron centred in the rows' end column, where their last marks stand)
          @sf.style_node(row, fn() {
            @sf.theme().chat_list.heading
            .then(@sf.list_row_in(at))
            .then(@sf.list_end_column_in(group_chevron, at))
          })
          row
          .row(Is(true))
          .lines_up(Is(Some(Middle)))
          .gap(Is(proj_s1_5))
          |> ignore
          @sf.words_node(row, label, fn() { proj_group_heading_style })
          .grow(Is(1.0))
          .basis(Is(Some(0.0)))
          .shrink(Is(1.0))
          .min_width(Is(Some(0.0)))
          .cuts(Is(true))
          .allow_ellipsis(Is(true))
          |> ignore
          // Collapsed status marks matching chat_mark_node: busy = yellow spokes, alert = red dot, wait/unread = blue dot.
          row.show(fn() { collapsed() && day_of().map_or(false, fn(d) { d.running_count > 0 }) }, along_row=true, fn(dot) {
            dot.shrink(Is(0.0)) |> ignore
            @sf.spokes_node(dot, 10.0, @sf.mark_yellow) |> ignore
            @sf.tip_node(tips, dot, fn() { day_of().map_or("", fn(d) { d.running_count.to_string() }) }, within=true) |> ignore
          })
          row.show(fn() { collapsed() && day_of().map_or(false, fn(d) { d.alert_count > 0 }) }, along_row=true, fn(dot) {
            dot.width(Is(Some(6.0))).height(Is(Some(6.0))).radius(Is(3.0)).ground(By(fn() { @ui.tree_theme().color(@sf.mark_red) })).shrink(Is(0.0)) |> ignore
            @sf.tip_node(tips, dot, fn() { day_of().map_or("", fn(d) { d.alert_count.to_string() }) }, within=true) |> ignore
          })
          row.show(fn() { collapsed() && day_of().map_or(false, fn(d) { d.asking_count > 0 || d.unread_count > 0 }) }, along_row=true, fn(dot) {
            dot.width(Is(Some(6.0))).height(Is(Some(6.0))).radius(Is(3.0)).ground(By(fn() { @ui.tree_theme().color(@sf.mark_blue) })).shrink(Is(0.0)) |> ignore
          })
          @sf.words_node(row, count_text, fn() { proj_row_count }).shrink(Is(0.0)) |> ignore
          // Single chevron-down rotated -90 deg when collapsed; snaps on reuse/group-change/wake/answering/reduced_motion.
          let target_of = fn(col : Bool) -> Double { if col { -1.5707963267948966 } else { 0.0 } }
          let angle = @motion.NodeWay::new(target_of(@signals.untracked(collapsed)))
          let last_gk = Ref(@signals.untracked(gkey))
          let snap = fn() {
            last_gk.val = @signals.untracked(gkey)
            angle.put(target_of(@signals.untracked(collapsed)))
          }
          row.on_reused(snap)
          row.on_rest(fn() { () }, wake=snap) |> ignore
          row.reacts(
            fn() { (gkey(), collapsed()) },
            fn(st) {
              let (gk, col) = st
              let target = target_of(col)
              if gk != last_gk.val || @view.answering_now() || @signals.untracked(@ui.reduced_motion) {
                last_gk.val = gk
                angle.put(target)
              } else {
                angle.go_ms(row, target, @sf.dur_ms)
              }
            },
            at_start=false,
          )
          let ic = @sf.icon_node(row, "chevron-down", group_chevron, By(fn() { @sf.theme().p.muted }))
          ic.turn(By(fn() { angle.shown(ic) }), drawn=true) |> ignore
        },
      )
      btn.read_from() |> ignore
      match push_alpha {
        Some(a) => btn.alpha(By(a)) |> ignore
        None => ()
      }
      btn.on_menu(fn(m) {
        match @signals.untracked(day_of) {
          Some(d) if d.group_kind == "project" =>
            match d.group_project {
              Some(pname) if pname != "" =>
                @sf.menu(
                  [
                    Some(@sf.menu_item_of(@sf.t("web-main.projects.filter_only_project"), fn() {
                      @sfbase.set_project_filter(ws, Named(pname))
                    })),
                    Some(@sf.menu_item_of(@sf.t("web-main.projects.manage_project"), further=true, fn() {
                      open_page(Setting(@settings.Route::Project(pname)))
                    })),
                  ],
                  from=@sf.at_point(m.wx, m.wy),
                )
              _ => ()
            }
          _ => ()
        }
      })
      |> ignore
    }
  })
}

///|
/// Whether line `key` is one of its days' (a heading or a row): what comes, goes or moves by data; the rest of the
/// list's lines (its room, the search, what the frame puts in it, its states) there and gone at once, as they were,
/// but for a part the frame puts in it going by a person's act (the list's `goes`).
fn day_line(key : String) -> Bool {
  key.has_prefix("r/") || key.has_prefix("h/")
}

///|
/// The list's days now said (their lines `lines`, day_keys', its rows `by_name`) in node `v`'s timeline, `current` whether it is the list in view,
/// `watched` whether it is the list shown, in its page's stay on top `stint`, the window its list was last told it grows
/// to `asked` (chats_window_asked): whether what came, went and went ahead makes its way. What changed while its page was
/// off the top (on 小屏 kept on the stack's shelf at rest, its list said again only as it is taken back: a new stint) is
/// there at once, as on a page made anew; so are the rows a page more brings (its rows held grown within a window asked
/// past what it held, the lines new to it after the last it had), only a chat that arrives coming where it is (the
/// coordinator of the migration's ruling, 2026-11-13: a page more's rows opening one by one, measured as they opened, a
/// fling into them showed the list's ground). `live`: what is said is the core's answer now (sfbase's chats_live), not
/// what it said before the list was let go of; till it is, and as it is first told, nothing of it makes its way.
/// `syncing`: what changed since the app was last with the stations is still coming (ChatsView's syncing): what the
/// stations bring in then, and the batch that ends it, is there at once, but a row archived here from the list.
fn RowsMotion::said(
  self : RowsMotion,
  v : @view.View,
  lines : Array[String],
  by_name : Map[String, ChatItem],
  current : Bool,
  watched : Bool,
  stint : Int,
  asked : Int,
  live : Bool,
  syncing : Bool,
) -> Unit {
  let was = self.last
  let catching_up = syncing || self.syncing
  self.syncing = syncing
  self.quiet.clear()
  // (archived here and come back (撤销, or its archive refused): the list's again, in the line it kept, no way in)
  let mut back = false
  for k in lines {
    if self.undo_lines.contains(k) {
      self.undo_lines.remove(k)
      self.quiet.insert(k)
      back = true
    }
    self.closed.remove(k)
  }
  // (a page more come: more rows held than before, a window past what it held asked)
  let held = by_name.length()
  let paged = held > self.held && asked > self.held
  self.held = held
  // (what the core answers first, and what it said before it was let go of shown till it does (`live` not yet: a
  // workspace or 设置 come back from), is where it is at once: only what changes after its answer is seen to)
  let watched = watched &&
    live &&
    !@view.answering_now() &&
    self.had &&
    !lines.is_empty() &&
    stint == self.stint &&
    (!catching_up || archived_here.untracked() is Some(_))
  self.stint = stint
  self.watched = watched
  if watched && !(was == lines) {
    // (after the last line it had, in a page more that came: there at once)
    match was.last() {
      Some(l) if paged =>
        match lines.search(l) {
          Some(p) =>
            for i in (p + 1)..<lines.length() {
              self.quiet.insert(lines[i])
            }
          None => ()
        }
      _ => ()
    }
    // (archived from its row: its line kept whole after the last line before it that stays, its 撤销 there)
    let here : Set[String] = Set([])
    for k in lines {
      here.insert(k)
    }
    let mut kept_after = ""
    for k in was {
      if !here.contains(k) && k.has_prefix("r/") && !self.undo_lines.contains(k) {
        let name = k.exact_view(start=2).to_owned()
        match archived_here.untracked() {
          Some(a) if a.name == name && !a.undone => {
            self.undo_lines[k] = (self.last_items.get(name), kept_after)
            back = true
          }
          _ => ()
        }
      }
      if here.contains(k) {
        kept_after = k
      }
    }
    // (at rest once its way is over: a Move's longest from its cause)
    let end = v.cause_at() + @ui.move_most_ms
    if end > rows_rest_at.val {
      rows_rest_at.val = end
    }
  }
  if back {
    @view.transition(within=v, fn() { self.told.set(self.told.untracked() + 1) })
  }
  // (archived from its row in the list in view, its line not kept (the list's last row gone with it, or its page not
  // on top as the core said it gone): said in a toast with its 撤销 as from anywhere else, never left unsaid)
  if current {
    match archived_here.untracked() {
      Some(a) if !a.undone => {
        let k = "r/" + a.name
        if was.contains(k) && !lines.contains(k) && !self.undo_lines.contains(k) {
          archived_here.set(None)
          (a.toast)()
        }
      }
      _ => ()
    }
  }
  self.had = self.had || (live && !lines.is_empty())
  self.last = lines
  self.last_items = by_name
}

///|
/// Whether line `key`, come to the list by its last change, comes making its way (View::scrolls_window's `comes`).
fn RowsMotion::comes(self : RowsMotion, key : String) -> Bool {
  self.watched && day_line(key) && !self.quiet.contains(key)
}

///|
/// Whether line `key`, gone from the list, closes its way where it was (View::scrolls_window's `goes`): one archived
/// here whose 撤销 is over, too.
fn RowsMotion::goes(self : RowsMotion, key : String) -> Bool {
  day_line(key) && (self.watched || self.closed.contains(key))
}

///|
/// Whether line `key`, staying among them, makes its way where it moved to by its last change (View::scrolls_window's
/// `reorders`).
fn RowsMotion::moves(self : RowsMotion, key : String) -> Bool {
  self.watched && day_line(key)
}

///|
/// The days' lines `lines` (day_keys') with the rows archived here whose line is kept among them, each after the line
/// it came after (the first, before all).
fn RowsMotion::lines(self : RowsMotion, lines : Array[String]) -> Array[String] {
  self.told.get() |> ignore
  if self.undo_lines.is_empty() {
    return lines
  }
  let out = lines.copy()
  let order = self.undo_lines.to_array()
  order.sort_by(fn(a, b) { a.0.compare(b.0) })
  for g in order {
    let (k, (_, after)) = g
    let mut at = 0
    if after != "" {
      for i, kk in out {
        if kk == after {
          at = i + 1
        }
      }
    }
    out.insert(at, k)
  }
  out
}

///|
/// Whether line `key` is a row archived from it whose line is kept, its 撤销 offered there or its room closing once that
/// is over (its tray shown in it all the while), followed.
fn RowsMotion::kept_line(self : RowsMotion, key : String) -> Bool {
  self.told.get() |> ignore
  self.undo_lines.contains(key) || self.closed.contains(key)
}

///|
/// The lines of rows archived from them whose 撤销 is over (all but the one `here` says, while it is offered): each
/// gone from the list now, its room closing as a row gone does (`goes`), from `v`'s cause's moment.
fn RowsMotion::undo_over(self : RowsMotion, v : @view.View, here : ArchivedHere?) -> Unit {
  let over = self.undo_lines.keys().filter(fn(k) { !(here is Some(a) && "r/" + a.name == k) }).collect()
  if over.is_empty() {
    return
  }
  for k in over {
    self.undo_lines.remove(k)
    self.closed.insert(k)
  }
  let end = v.cause_at() + @ui.move_most_ms
  if end > rows_rest_at.val {
    rows_rest_at.val = end
  }
  @view.transition(within=v, fn() { self.told.set(self.told.untracked() + 1) })
}

///|
/// The chat of row `key` archived here whose line is kept, as it was; None for a row in the list.
fn RowsMotion::gone_item(self : RowsMotion, key : String) -> ChatItem? {
  match @signals.untracked(fn() { self.undo_lines.get(key) }) {
    Some((item, _)) => item
    None => None
  }
}

///|
/// When the rows of the lists made once last set coming, going or ahead of others are at rest (-1: none yet), as a
/// scripted run waits for a list's rows to be in place (a row come in, its room open).
// kept across runs: put back by sidebar_reset
let rows_rest_at : Ref[Double] = Ref(-1.0)

///|
/// When the lists' rows set moving last are at rest (rows_rest_at's).
pub fn rows_rest() -> Double {
  rows_rest_at.val
}
