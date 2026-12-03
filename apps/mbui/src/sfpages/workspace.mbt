// Choosing a workspace, making one and answering an invitation, in every tier (the web's cloud/workspace.tsx
// WorkspaceSwitcher, NewWorkspaceDialog; still.fail apps/android settings/screens/Workspaces.kt WorkspacesSheet,
// NewWorkspaceSheet): the workspaces, the one in use checked, what the others have waiting at their end, the
// invitations waiting (加入 `invitation.accept`, 忽略 `invitation.decline`), another account signed in, a new one.
// A new workspace: its name, the account it is made by when more than one is signed in, the invite code once
// still.fail cloud asks for one (`workspace.create`). Joined or made, it is the one in view, at its top. Shown by the
// library's panel (opened from what the frame gives: a sheet with a finger, beside it or in the window's middle with
// a mouse).

///|
/// The new workspace as it is filled in: its name, the account chosen ("" the first), its code, whether one was asked
/// for, being made, why it could not be (the error's code and its words), each a signal (what its nodes bind read
/// them); what closes it once made (the core's answer's, read by none of them). And the invitation being answered (+id
/// joining, -id ignoring).
priv struct NewWorkspace {
  name : @ui.Field
  code : @ui.Field
  owner : @signals.Signal[String]
  asked : @signals.Signal[Bool]
  creating : @signals.Signal[Bool]
  error_code : @signals.Signal[String]
  error : @signals.Signal[String]
  mut close : () -> Unit
  responding : @signals.Signal[String]
}

///|
// kept across runs: put back by workspace_reset (reset)
let new_ws : NewWorkspace = {
  name: @ui.Field::new(),
  code: @ui.Field::new(),
  owner: @signals.signal("", same=fn(a, b) { a == b }),
  asked: @signals.signal(false, same=fn(a, b) { a == b }),
  creating: @signals.signal(false, same=fn(a, b) { a == b }),
  error_code: @signals.signal("", same=fn(a, b) { a == b }),
  error: @signals.signal("", same=fn(a, b) { a == b }),
  close: fn() {  },
  responding: @signals.signal("", same=fn(a, b) { a == b }),
}

///|
fn workspace_reset() -> Unit {
  new_ws_cleared()
  new_ws.responding.set("")
  ws_menu.set(false)
}

///|
/// The new workspace's fields as they are before it opens.
fn new_ws_cleared() -> Unit {
  new_ws.name.set("")
  new_ws.code.set("")
  new_ws.owner.set("")
  new_ws.asked.set(false)
  new_ws.creating.set(false)
  new_ws.error_code.set("")
  new_ws.error.set("")
  new_ws.close = fn() {  }
}

///|
/// The workspace `ws` the one in view, at its top (the prefs' `workspace`: the rail's switch, the list's row), once
/// what its Home opens on is answered, switch_wait_ms at most (sfbase's switch_workspace_to).
pub fn switch_workspace(src : Source, ws : String, closes? : () -> Unit = fn() {  }) -> Unit {
  @sfbase.switch_workspace_to(src, ws, closes~)
}

// ── the workspaces ─────────────────────────────────────────────────────

///|
/// The workspace sheet; compact headings may request a content-sized panel instead of the usual tall list. What it
/// holds nodes of the window's tree, made once as it opens (@sf.panel_nodes), each bound to what the core says now.
pub fn open_workspaces(src : Source, from : @sf.Anchor, compact? : Bool = false, along? : @ui.Along = Start) -> Unit {
  workspace_panel(src, from, compact, along, None)
}

///|
priv struct WorkspaceDrag {
  opener : @view.View
  rows : Map[String, (@view.View, () -> Unit)]
  over : @signals.Signal[String?]
}

///|
fn WorkspaceDrag::row_at(self : WorkspaceDrag, x : Double, y : Double) -> String? {
  for id, row in self.rows {
    if row.0.seen_place() is Some({ seen: Some((left, top, w, h)), .. }) &&
      x >= left && x < left + w && y >= top && y < top + h {
      return Some(id)
    }
  }
  None
}

///|
/// Claim a downward touch on the Home button. The panel owns the rows for this drag.
pub fn workspace_pull_node(button : @view.View, src : Source) -> Unit {
  let active : Ref[WorkspaceDrag?] = Ref(None)
  button.claims(@sf.menu_pull_down)
  .on_drag(fn(d) {
    match d.kind {
      Down => {
        let drag : WorkspaceDrag = { opener: button, rows: {}, over: @signals.signal(None) }
        active.val = Some(drag)
        workspace_panel(src, @sf.Anchor::Node(button), false, End, Some(drag))
      }
      Moved =>
        if active.val is Some(drag) {
          let next = drag.row_at(d.wx, d.wy)
          if drag.over.untracked() != next {
            drag.over.set(next)
            if next is Some(_) {
              @ui.haptic(TextHandleMove)
            }
          }
        }
      // (let go over a row of the list still open: that row's; anywhere else: the list closed. Called off (another
      // finger, something presented over it, the system's cancel) or let go once the list was closed meanwhile: nothing
      // done, what is open left as it is, never closing what was presented over it)
      Up | Off => if active.val is Some(drag) {
        active.val = None
        drag.over.set(None)
        let picked = if d.kind == Up && drag.row_at(d.wx, d.wy) is Some(id) { drag.rows.get(id) } else { None }
        drag.rows.clear()
        if d.kind == Up && @sf.presented_from(@sf.Anchor::Node(button)) {
          match picked {
            Some((_, pick)) => pick()
            None => @sf.close_presented()
          }
        }
      }
    }
  }) |> ignore
}

///|
fn workspace_panel(src : Source, from : @sf.Anchor, compact : Bool, along : @ui.Along, drag : WorkspaceDrag?) -> Unit {
  @sf.panel_nodes(
    @sf.t("android-misc.workspace.sheet.title"),
    fn(v, close) { workspaces_list(v, src, close, compact~, drag~) },
    from~,
    along~,
    tall=if compact { 0.0 } else { workspaces_tall },
    // (as tall as what it holds up to its share: a few workspaces leave no room empty under them; not drawn taller by
    // its top, which would open that room again: more than its share holds scroll in it)
    hugs=true,
    popover=true,
  )
}

///|
let workspaces_tall : Double = 0.7

///|
/// The list in node `v` (the panel's body's): the invitations waiting over it (not scrolled with it: what asks for an
/// answer stays in sight), then the workspaces in the core's order, the one
/// in use checked where it stands (never lifted to the top: which is in use changes nothing of where
/// each row is, the owner, 2026-11-21: 「workspace 会到处跑」), then signing in another account and a new one; each
/// block made as the core lists it and let go as it lists it no more, what it says bound to what the core says of it
/// now. As tall as what it holds up to a share of the window, the list scrolls in it (@sf.panel_list_node), its foot
/// staying under it: more workspaces than the share holds are reached by scrolling, not cut off. Nothing while none is in view (the prefs not
/// read yet).
fn workspaces_list(v : @view.View, src : Source, close : () -> Unit, compact~ : Bool, drag~ : WorkspaceDrag?) -> Unit {
  if drag is Some(d) { v.continue_drag_from(d.opener) }
  // (what each workspace has waiting, as the one in use's marks say it)
  let marks_now = fn() {
    match @sfbase.workspace_in_view(src).0 {
      Some(_) => field(src.topic("workspaceMarks", @sfbase.marks_asked()).get().value, "workspaces")
      None => None
    }
  }
  // (a workspace pressed to switch to: the list as it was at the press held from then till the sheet is gone, the one
  // in use, the workspaces in their order and what they have waiting, however the switch changes them meanwhile: what
  // the press put up is part of the screen as it was, sfbase's switch_workspace_to. Opened again, made anew: as it is
  // then)
  let held : @signals.Signal[(Workspace?, Array[Workspace], Json?, Array[Workspace])?] = @signals.signal(None)
  let hold = fn() {
    if held.untracked() is None {
      let (now, all, _, _) = @signals.untracked(fn() { @sfbase.workspace_in_view(src) })
      held.set(Some((now, all, @signals.untracked(marks_now), @signals.untracked(fn() { @sfbase.workspaces_hidden(src) }))))
    }
  }
  let in_view = fn() -> (Workspace?, Array[Workspace]) {
    match held.get() {
      Some((now, all, _, _)) => (now, all)
      None => {
        let (now, all, _, _) = @sfbase.workspace_in_view(src)
        (now, all)
      }
    }
  }
  let in_use_id = fn() {
    match in_view().0 {
      Some(w) => w.id
      None => ""
    }
  }
  let marks = fn() {
    match held.get() {
      Some((_, _, m, _)) => m
      None => marks_now()
    }
  }
  // (those hidden on this device: under 已隐藏的 workspace at the foot, each shown again by its end's button)
  let hidden = fn() -> Array[Workspace] {
    match held.get() {
      Some((_, _, _, h)) => h
      None => @sfbase.workspaces_hidden(src)
    }
  }
  let blocks = fn() -> Array[String] {
    let (now, all) = in_view()
    guard now is Some(_) else { return [] }
    all.map(fn(x) { x.id })
  }
  let block = fn(b : @view.View, id : String) {
    let find = fn() -> Workspace? {
      let xs = in_view().1
      for i = 0; i < xs.length(); i = i + 1 {
        if xs[i].id == id {
          return Some(xs[i])
        }
      }
      None
    }
    // (listed no more, it closes its way down the list showing what it showed last, not a blank row: as the
    // transfers' list keeps its last as it goes (#5160's `last`), a row's own)
    let seen : Ref[Workspace] = Ref(
      @signals.untracked(find).unwrap_or({ id, name: "", emoji: "", icon: "", email: "" }),
    )
    let w = fn() {
      match find() {
        Some(x) => {
          seen.val = x
          x
        }
        None => seen.val
      }
    }
    let in_use = fn() { in_use_id() == id }
    let pick = fn() {
      if @signals.untracked(in_use) {
        close()
      } else {
        hold()
        switch_workspace(src, id, closes=close)
      }
    }
    if drag is Some(d) {
      d.rows[id] = (b, pick)
      // (a row of the same workspace made again while this one leaves keeps its place)
      b.owns(fn() { if d.rows.get(id) is Some((row, _)) && row.id() == b.id() { d.rows.remove(id) } }) |> ignore
    }
    let lit = fn() { drag is Some(d) && d.over.get() == Some(id) }
    @sfbase.workspace_row_node(
      b,
      fn() { w().name },
      fn() { w().email },
      checked=in_use,
      lead=fn(l) { ws_mark_node(l, w) },
      // (what the one in use has waiting is on its own screen: the others' alone)
      after=fn(r) { ws_mark_counts_node(r, fn() { if in_use() { Json::null() } else { field(marks(), id).unwrap_or(Json::null()) } }) },
      lit~,
      menu=fn(x, y, by_hold) { ws_row_menu(b, src, id, @signals.untracked(w).name, in_use, x, y, by_hold) },
      pick,
    )
  }
  v.show(fn() { in_view().0 is Some(_) }, fn(h) {
    @sf.style_node(h, fn() { ws_list_row })
    ws_invitations_node(h, src, close)
  })
  if compact {
    v.box(fn(list) {
      @sf.style_node(list, fn() { ws_list_compact })
      // (each block in a box of no padding of its own: what comes and goes down a column closes its way to none of
      // what it holds, its padding not)
      list.each(blocks, fn(k) { k }, fn(row, k) { row.box(fn(b) { block(b, k.untracked()) }) |> ignore })
    })
    |> ignore
  } else {
    // (as tall as its rows where the panel's share has the room for them, scrolling past that)
    v.box(fn(room) {
      @sf.style_node(room, fn() { ws_list })
      // (giving way to its foot where the panel's share has not the room for all its rows: it scrolls then)
      room.shrink(Is(1.0)).min_height(Is(Some(0.0))) |> ignore
      @sf.panel_list_node(
        room,
        blocks,
        fn(r, k) {
          r.box(fn(b) {
            @sf.style_node(b, fn() { ws_list_row })
            block(b, k)
          })
          |> ignore
        },
        est=ws_block_est,
      )
      |> ignore
    })
    |> ignore
  }
  // (down the panel's column: making its way in as a workspace comes into view, closing it as none is)
  v.show(fn() { in_view().0 is Some(_) }, fn(foot) {
    @sf.style_node(foot, fn() { ws_foot })
    // (those hidden on this device, over the line: pressed, switched to as any row is; its end shows it again here)
    foot.show(fn() { hidden().length() > 0 }, fn(h) {
      @sfbase.workspace_label_node(h, fn() { @sf.t("android-misc.workspace.hidden") })
      h.each(hidden, fn(x) { x.id }, fn(row, x) {
        let id = x.untracked().id
        let w = fn() { x.get() }
        @sfbase.workspace_row_node(
          row,
          fn() { w().name },
          fn() { w().email },
          lead=fn(l) { ws_mark_node(l, w) },
          end=fn(e) {
            @sf.button_node(e, fn() { @sf.t("android-misc.workspace.show") }, fn() { @sfbase.workspace_hide(src, id, false) })
            |> ignore
          },
          fn() {
            hold()
            switch_workspace(src, id, closes=close)
          },
        )
      })
    })
    // (a line between the list and what follows it, where the list's rows' grounds reach: there is always the one in
    // use over it and these under it, so it is never one of two side by side nor at an end)
    foot.box(fn(r) {
      @sf.style_node(r, fn() { ws_rule_in.then(@sf.panel_card_out_node(r)) })
      @sf.panel_rule_node(r)
    })
    |> ignore
    @sfbase.workspace_row_node(
      foot,
      fn() { @sf.t("android-misc.workspace.addAccount") },
      fn() { @sf.t("android-misc.workspace.addAccount.sub") },
      icon="log-in",
      fn() {
        close()
        (src.sign_in)()
      },
    )
    // (in place of the list: one over another is not stacked)
    @sfbase.workspace_row_node(foot, fn() { @sf.t("android-misc.workspace.new") }, fn() { "" }, icon="plus", fn() {
      close()
      open_new_workspace(src)
    })
  })
}

///|
/// The menu of workspace `id`'s row `row`, titled its `name` (asked at `x`, `y` in the window; `by_hold`: by a finger
/// held on it, the menu then from the row, felt as it opens): 在此设备上隐藏, it gone from the list then; none for the
/// one in use, which navigation always shows.
fn ws_row_menu(
  row : @view.View,
  src : Source,
  id : String,
  name : String,
  in_use : () -> Bool,
  x : Double,
  y : Double,
  by_hold : Bool,
) -> Unit {
  guard !@signals.untracked(in_use) else { return }
  let from = if by_hold {
    let (rx, ry, rw, rh) = row.placed_window_now()
    @sf.Beside::At(rx, ry, rw, rh)
  } else {
    @sf.at_point(x, y)
  }
  if by_hold {
    @sf.menu_held_node()
  }
  @sf.menu(
    [Some(@sf.menu_item_of(@sf.t("android-misc.workspace.hide"), fn() { @sfbase.workspace_hide(src, id, true) }, icon="eye-off"))],
    from~,
    title=name,
  )
}

///|
/// How tall a block of the list is taken to be before it is first laid out.
let ws_block_est : Double = 64.0

///|
/// A workspace's mark (`w`'s, as it is now) in `parent`: the library's (@sfbase.workspace_mark_node), its mark else its
/// first letter.
fn ws_mark_node(parent : @view.View, w : () -> Workspace) -> Unit {
  @sfbase.workspace_mark_node(parent, fn() { w().emoji }, fn() { w().icon }, fn() { w().name })
}

///|
/// What a workspace has waiting, after its name, in `parent` as `mark` (its marks) says it now: the chats its person
/// takes part in that went wrong, and those where it is their turn (waiting on them or unread), each its mark
/// (chat_mark_node: red, blue) and how many, 8 apart; read out as what it says (MarkCounts' contentDescription).
fn ws_mark_counts_node(parent : @view.View, mark : () -> Json) -> Unit {
  let m = fn() { Some(mark()) }
  parent.show(fn() { text(m(), "tone") != "" }, fn(box) {
    @sf.style_node(box, fn() { ws_counts }, in_row=true)
    // (as tall as the row's first line, its marks across its middle: on that line, whatever is under it)
    box.height(By(fn() {
      box.words_redone() |> ignore
      Some(@sf.node_sp(box, @ui.tree_theme().text_size(Ui).1))
    }))
    |> ignore
    box.says(By(fn() { Some(@view.said(Text, label=text(m(), "label"))) })) |> ignore
    let mark_count = fn(tone : String, keys : Array[String]) {
      let n = fn() { keys.fold(init=0, fn(n, x) { n + @sfbase.count(m(), x) }) }
      box.show(fn() { n() > 0 }, fn(c) {
        @sf.style_node(c, fn() { ws_count }, in_row=true)
        chat_mark_node(c, fn() { tone })
        @sf.words_node(c, fn() { "\{n()}" }, fn() { ws_count_words }) |> ignore
      })
    }
    mark_count("alert", ["alert"])
    mark_count("done", ["wait", "unread"])
  })
}

///|
/// The list: the room it scrolls in, down to the line over its foot (what it holds past that faded out towards it,
/// @sf.panel_list_node: a row there half shown says there is more).
// kept across runs: a value (no field of it changes)
let ws_list : @ui.Style = @ui.css("w=Full")

///|
/// A row of the list, across it.
// kept across runs: a value (no field of it changes)
let ws_list_row : @ui.Style = @ui.css("w=Full")

///|
// kept across runs: a value (no field of it changes)
let ws_list_compact : @ui.Style = @ui.css("w=Full pb=S1")

///|
/// Signing in another account and a new one: under a line from the list (@sf.panel_rule_node: its own room over and under
/// it), 8 over the foot.
// kept across runs: a value (no field of it changes)
let ws_foot : @ui.Style = @ui.css("w=Full pb=S2")

///|
/// The line over the foot: as far as the list's rows' grounds reach.
// kept across runs: a value (no field of it changes)
let ws_rule_in : @ui.Style = @ui.css("w=Full")

///|
// kept across runs: a value (no field of it changes)
let ws_counts : @ui.Style = @ui.css("row gap=S2 align=ACenter")

///|
// kept across runs: a value (no field of it changes)
let ws_count : @ui.Style = @ui.css("row gap=S1 align=ACenter")

///|
// kept across runs: a value (no field of it changes)
let ws_count_words : @ui.TextStyle = @ui.text_style(size=Meta, color=Muted, wrap=false, leading=Font)

// ── the invitations ────────────────────────────────────────────────────

///|
/// The invitations waiting for any account signed in, each with the account it is for (the rail's ＋ shows them too).
pub fn invitations_waiting(src : Source) -> Array[(Json?, Json)] {
  let out : Array[(Json?, Json)] = []
  match src.topic("workspaces", {}).get().value {
    Some(Array(a)) =>
      for e in a {
        for i in items(Some(e), "invitations") {
          out.push((field(Some(e), "account"), i))
        }
      }
    _ => ()
  }
  out
}

///|
/// Who invited the viewer where (an invitation's line).
pub fn invited_you(inv : Json) -> String {
  let iv = Some(inv)
  @sf.t("android-misc.invite.invitedYou", args=[
    (
      "inviter",
      match text(iv, "inviter") {
        "" => @sf.t("android-misc.invite.someone")
        w => w
      },
    ),
    ("name", text(iv, "name")),
  ])
}

///|
/// The invitations in the list in node `b`, under 邀请: who invited the viewer where, the account it is for, 加入 and
/// 忽略; each made as the core lists it, let go as it lists it no more. 加入 done, `close` first.
fn ws_invitations_node(b : @view.View, src : Source, close : () -> Unit) -> Unit {
  let pending_src = fn() { invitations_waiting(src) }
  // (invitations arriving or answered while the workspaces panel is open open/close smoothly inside this block so
  // rows below in the panel list never jump)
  let shown_pending = @signals.signal(@signals.untracked(pending_src), same=fn(a, b) { a == b })
  b.reacts(
    pending_src,
    fn(next) {
      if !@view.answering_now() {
        @view.transition(within=b.transitions_root(), fn() { shown_pending.set(next) })
      } else {
        shown_pending.set(next)
      }
    },
    at_start=false,
  )
  let pending = fn() { shown_pending.get() }
  b.show(fn() { pending().length() > 0 }, fn(l) { @sfbase.workspace_label_node(l, fn() { @sf.t("android-misc.invite.label") }) })
  // (each in a box of no padding of its own: what comes and goes down a column closes its way to none of what it
  // holds, its padding not)
  b.each(pending, fn(p) { text(Some(p.1), "id") }, fn(row, p) {
    let id = text(Some(p.untracked().1), "id")
    let answer = fn(join : Bool) {
      if new_ws.responding.get() == "" {
        let (account, inv) = p.get()
        answer_invitation(src, account, id, join, text(Some(inv), "name"), if join { close } else { fn() {  } })
      }
    }
    @sfbase.invitation_line_node(
      row,
      fn() { invited_you(p.get().1) },
      fn() { text(p.get().0, "email") },
      fn() { answer(true) },
      fn() { answer(false) },
      joining=fn() { new_ws.responding.get() == "+" + id },
      ignoring=fn() { new_ws.responding.get() == "-" + id },
    )
  })
}

///|
/// An invitation joined (its workspace the one in view, what showed it closed as that is done: `joined`) or ignored, said and
/// felt so once done; why not, said so and felt as refused.
pub fn answer_invitation(src : Source, account : Json?, id : String, join : Bool, name : String, joined : () -> Unit) -> Unit {
  if src.read_only {
    toast_later(read_only_words)
    return
  }
  new_ws.responding.set((if join { "+" } else { "-" }) + id)
  let params : Json = { "account": Json::string(text(account, "sub")), "id": Json::string(id) }
  (src.call)(if join { "invitation.accept" } else { "invitation.decline" }, params, fn(r) {
    new_ws.responding.set("")
    match r {
      Ok(v) => {
        @ui.haptic(Confirm)
        if join {
          switch_workspace(src, text(Some(v), "id"), closes=joined)
          toast_later(@sf.t("web-pages.workspace.joined", args=[("name", name)]))
        } else {
          toast_later(@sf.t("web-pages.workspace.ignored"))
        }
      }
      Err(e) => {
        @ui.haptic(Reject)
        toast_later(
          @sf.t(if join { "web-pages.cloud.joinFailed" } else { "web-pages.workspace.ignoreFailed" }, args=[
            ("error", error_words(e)),
          ]),
        )
      }
    }
  })
}

// ── a new workspace ────────────────────────────────────────────────────

///|
/// A new workspace (NewWorkspaceDialog), empty, its name's field taking what is typed as it opens: in the window's
/// middle (a sheet with a finger). What it holds nodes of the window's tree, made once as it opens (@sf.panel_nodes).
pub fn open_new_workspace(src : Source) -> Unit {
  new_ws_cleared()
  @sf.panel_nodes(
    @sf.t("web-pages.workspace.create"),
    fn(v, close) { new_workspace_body(v, src, close) },
    from=Unanchored,
    description=@sf.t("web-pages.workspace.createLead"),
    foot=fn(v, close) { new_workspace_foot(v, src, close) },
    gone=fn() { if !new_ws.creating.get() { new_ws_cleared() } },
  )
}

///|
/// A new workspace opened with `name` and `code` typed in it, and what still.fail cloud said of the last try where
/// `error_code` is one (its words as make_workspace says them, the code's field shown for one of an invite code's): the
/// fixture's new-workspace screens (sfapp's open_fixture_src).
pub fn new_workspace_put(src : Source, name~ : String, code~ : String, error_code~ : String) -> Unit {
  open_new_workspace(src)
  new_ws.name.set(name)
  new_ws.code.set(code)
  if error_code != "" {
    new_ws.error_code.set(error_code)
    new_ws.error.set(landing_error_words({ "code": Json::string(error_code) }))
    if invite_error_key(error_code) is Some(_) {
      new_ws.asked.set(true)
    }
  }
}

///|
/// The account it is made by: the one chosen, else the first signed in.
fn new_ws_owner(src : Source) -> (Array[Json], String) {
  let accounts = match src.topic("accounts", {}).get().value {
    Some(Array(a)) => a
    _ => []
  }
  let cur_owner = new_ws.owner.get()
  let mut matched_acc : Json? = None
  for i = 0; i < accounts.length(); i = i + 1 {
    if text(Some(accounts[i]), "sub") == cur_owner {
      matched_acc = Some(accounts[i])
      break
    }
  }
  let owner = match matched_acc {
    Some(a) => text(Some(a), "sub")
    None =>
      match accounts.get(0) {
        Some(a) => text(Some(a), "sub")
        None => ""
      }
  }
  (accounts, owner)
}

///|
/// Made, if it can be (a name, an account, nothing being made).
fn new_ws_create(v : @view.View, src : Source, close : () -> Unit) -> Unit {
  let (_, owner) = new_ws_owner(src)
  let name = new_ws.name.text().trim(chars=" \n\t").to_owned()
  let code = new_ws.code.text().trim(chars=" \n\t").to_owned()
  if name != "" && owner != "" && !new_ws.creating.get() {
    new_ws.close = close
    make_workspace(v, src, owner, name, code)
  }
}

///|
/// What it holds in node `v` (the panel's body's): 名称 (Enter makes it; the keys its own as a dialog in the window's
/// middle opens), 所属账号 among several accounts, 邀请码 once asked for (what is wrong with it under it, else what it is
/// for), what else went wrong; each as it is now.
fn new_workspace_body(v : @view.View, src : Source, close : () -> Unit) -> Unit {
  let accounts = fn() { new_ws_owner(src).0 }
  let wants_code = fn() { invite_error_key(new_ws.error_code.get()) is Some(_) }
  let code = fn() { new_ws.code.text().trim(chars=" \n\t").to_owned() }
  @sf.field_node(v, fn() { @sf.t("web-pages.settings.workspace.name") }, fn(b) {
    let f = @sf.input_node(b, new_ws.name, placeholder=@sf.t("web-pages.workspace.namePlaceholder"), submitted=fn(_) {
      new_ws_create(v, src, close)
    })
    // (its first field: it has the keys as it opens, however it is shown, as the old one asked for them till it had them)
    @sf.panel_opens_in_node(f)
  })
  v.show(fn() { accounts().length() > 1 }, fn(s) {
    @sf.field_node(s, fn() { @sf.t("web-pages.workspace.owner") }, fn(b) {
      @sf.one_of_node(
        b,
        fn() { new_ws_owner(src).1 },
        fn() { accounts().map(fn(a) { (text(Some(a), "sub"), text(Some(a), "email")) }) },
        fn(x) { new_ws.owner.set(x) },
        label=fn() { @sf.t("web-pages.workspace.owner") },
      )
    })
  })
  v.show(fn() { new_ws.asked.get() || wants_code() }, fn(s) {
    @sf.field_node(
      s,
      fn() { @sf.t("web-pages.cloud.inviteCode") },
      fn(b) {
        @sf.input_node(b, new_ws.code, placeholder="XXXX-XXXX-XXXX", submitted=fn(_) {
          if code() != "" {
            new_ws_create(v, src, close)
          }
        })
        |> ignore
      },
      hint=fn() { @sf.t("web-pages.workspace.codeHint", args=[("name", @sf.product())]) },
      error=fn() { if wants_code() && code() != "" { new_ws.error.get() } else { "" } },
    )
  })
  v.show(fn() { new_ws.error.get() != "" && !wants_code() }, fn(s) {
    @sf.words_node(s, fn() { new_ws.error.get() }, fn() { new_ws_failed }) |> ignore
  })
}

///|
/// Its foot in node `v`: 取消 and 新建 (waiting while it is made, not pressed while nothing is named).
fn new_workspace_foot(v : @view.View, src : Source, close : () -> Unit) -> Unit {
  let name = fn() { new_ws.name.text().trim(chars=" \n\t").to_owned() }
  @sf.button_node(v, fn() { @sf.t("common.cancel") }, fn() {
    close()
    new_ws_cleared()
  }, tone=Ghost)
  |> ignore
  @sf.button_node(
    v,
    fn() { @sf.t("web-pages.workspace.createAction") },
    fn() { new_ws_create(v, src, close) },
    tone=Primary,
    busy=fn() { new_ws.creating.get() },
    disabled=fn() { name() == "" },
  )
  |> ignore
}

///|
/// What else went wrong (fieldError: the meta's size, red).
// kept across runs: a value (no field of it changes)
let new_ws_failed : @ui.TextStyle = @ui.text_style(size=Meta, color=Danger, w=Full)

///|
/// Makes it (`workspace.create`): the one in view once made, what showed it closed; else why, and the code's field
/// once one is wanted (sent every time: still.fail cloud looks at it only for an account not let in yet).
fn make_workspace(view : @view.View, src : Source, owner : String, name : String, code : String) -> Unit {
  if src.read_only {
    toast_later(read_only_words)
    return
  }
  let params : Map[String, Json] = { "account": Json::string(owner), "name": Json::string(name) }
  if code != "" {
    params["invite_code"] = Json::string(code)
  }
  new_ws.creating.set(true)
  new_ws.error.set("")
  new_ws.error_code.set("")
  (src.call)("workspace.create", Json::object(params), fn(r) {
    new_ws.creating.set(false)
    match r {
      Ok(v) => {
        let close = new_ws.close
        new_ws_cleared()
        switch_workspace(src, text(Some(v), "id"), closes=close)
      }
      Err(e) => {
        let apply = fn() {
          new_ws.error_code.set(text(Some(e), "code"))
          new_ws.error.set(landing_error_words(e))
          if invite_error_key(new_ws.error_code.get()) is Some(_) {
            new_ws.asked.set(true)
          }
        }
        if view.alive() {
          @view.transition(within=view.transitions_root(), apply)
        } else {
          apply()
        }
      }
    }
  })
}

// ── on the rail ────────────────────────────────────────────────────────

///|
/// Whether the ＋'s menu is open (the frame holds the sidebar out while it is; the ＋ lit while it is).
// kept across runs: put back by workspace_reset (reset)
let ws_menu : @signals.Signal[Bool] = @signals.signal(false, same=fn(a, b) { a == b })

///|
pub fn workspace_menu_open() -> Bool {
  ws_menu.get()
}

///|
/// The ＋ over the workspaces at the rail's foot pressed (sfdesk's rail_node), `from` it: its menu (a menu of the
/// presenters', beside it on every screen: @sf.menu): 新建 workspace, 添加另一个账号, then the invitations waiting, each
/// joined or ignored. Modal as every menu is: a press on the ＋ while it is open is one outside it, which closes it.
pub fn workspace_add_pressed(src : Source, from~ : @sf.Beside) -> Unit {
  let chose = fn(go : () -> Unit) {
    fn() {
      ws_menu.set(false)
      go()
    }
  }
  let items : Array[@sf.MenuItem?] = [
    Some(@sf.menu_item_of(@sf.t("web-pages.workspace.create"), chose(fn() { open_new_workspace(src) }), icon="plus")),
    Some(@sf.menu_item_of(@sf.t("web-pages.workspace.addAccount"), chose(fn() { (src.sign_in)() }), icon="user-plus")),
  ]
  let pending = invitations_waiting(src)
  if pending.length() > 0 {
    items.push(None)
    items.push(Some(@sf.menu_item_of(@sf.t("web-pages.workspace.invitations"), fn() {  }, heading=true)))
    for p in pending {
      let iv = Some(p.1)
      let id = text(iv, "id")
      let name = text(iv, "name")
      let inviter = match text(iv, "inviter") {
        "" => @sf.t("web-pages.cloud.someone")
        x => x
      }
      items.push(
        Some(
          @sf.menu_item_of(
            @sf.t("web-pages.workspace.invitedYou", args=[("inviter", inviter), ("name", name)]),
            fn() {  },
            heading=true,
          ),
        ),
      )
      items.push(
        Some(@sf.menu_item_of(@sf.t("web-pages.cloud.join"), chose(fn() { answer_invitation(src, p.0, id, true, name, fn() {  }) }))),
      )
      items.push(
        Some(
          @sf.menu_item_of(@sf.t("web-pages.workspace.ignore"), chose(fn() { answer_invitation(src, p.0, id, false, name, fn() {  }) })),
        ),
      )
    }
  }
  ws_menu.set(true)
  // (closed with nothing chosen: back, Escape, a press outside it, the ＋ too)
  @sf.menu(items, from~, gone=fn() { ws_menu.set(false) })
}
