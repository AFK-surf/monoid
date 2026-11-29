// Collaborative bookmarks state, topic readers, and actions (`sfbase/bookmarks.mbt`).
// Strictly gated behind `bookmarks_feature` (实验性功能 › 协作书签, default OFF): when OFF,
// zero topics are subscribed and all transient popovers/toasts remain closed.

///|
/// A human-only reply inside a bookmark's mini-IM discussion (never wakes agents).
#derive(Eq)
pub(all) struct BookmarkComment {
  id : String
  author : String
  author_name : String
  text : String
  mentions : Array[String]
  created_at : Double
}

///|
/// A collaborative bookmark anchored to a message in a chat (`chatBookmarks` topic).
#derive(Eq)
pub(all) struct ChatBookmark {
  id : String
  thread : Double
  anchor_seq : Double
  anchor_ts : String
  quote : String
  title : String
  created_by : String
  created_by_name : String
  created_at : Double
  updated_at : Double
  mentions : Array[String]
  resolved : Bool
  resolved_by : String
  unread : Bool
  comments : Array[BookmarkComment]
}

///|
/// One workspace-wide bookmark @mention item (`workspaceBookmarks` topic).
#derive(Eq)
pub(all) struct WorkspaceBookmarkMention {
  id : String
  station : String
  station_name : String
  thread : Double
  session : String
  chat_title : String
  anchor_seq : Double
  anchor_ts : String
  quote : String
  title : String
  created_by : String
  created_by_name : String
  updated_at : Double
  mentions : Array[String]
  comment_count : Int
  latest_comment : String
  latest_author : String
  latest_author_name : String
  unread : Bool
  resolved : Bool
}

///|
/// A teammate option shown in the `@` mention picker (email + display name).
#derive(Eq)
pub(all) struct BookmarkPerson {
  email : String
  name : String
}

///|
/// Open state for the "New Collaborative Bookmark" creation popover.
#derive(Eq)
pub(all) struct BookmarkCreateDraft {
  chat : ChatRef
  thread : Double
  anchor_seq : Double
  anchor_ts : String
  quote : String
  author : String
  people : Array[BookmarkPerson]
}

///|
/// Open state for the floating human-only Mini-IM popover.
#derive(Eq)
pub(all) struct BookmarkPop {
  chat : ChatRef
  thread : Double
  bookmark_id : String
}

///|
/// Open creation popover draft (None when closed).
// kept across runs: reset in bookmarks_transient_reset
pub let bookmark_create_open : @signals.Signal[BookmarkCreateDraft?] = @signals.signal(None, same=fn(a, b) { a == b })

///|
/// Open floating Mini-IM popover target (None when closed).
// kept across runs: reset in bookmarks_transient_reset
pub let bookmark_pop_open : @signals.Signal[BookmarkPop?] = @signals.signal(None, same=fn(a, b) { a == b })

///|
/// Whether the left-rail 「同事书签 @我」 inbox popover is open.
// kept across runs: reset in bookmarks_transient_reset
pub let bookmark_inbox_open : @signals.Signal[Bool] = @signals.signal(false, same=fn(a, b) { a == b })

///|
/// Bookmark IDs whose live floating toast was dismissed via 「稍后」 (still unread in rail/sidebar).
// kept across runs: reset in bookmarks_transient_reset
pub let bookmark_toast_dismissed : @signals.Signal[Array[String]] = @signals.signal([], same=fn(a, b) { a == b })

///|
/// Request from `sfpages` (e.g. 「钉到右侧栏」 inside Mini-IM) for `sfdesk` to open the `"bookmarks"` side panel tab.
// kept across runs: reset in bookmarks_transient_reset
pub let bookmark_pin_panel_req : @signals.Signal[(ChatRef, Int)?] = @signals.signal(None, same=fn(a, b) { a == b })

///|
// kept across runs: monotonic request id for bookmark side panel pin requests
let bookmark_pin_serial : Ref[Int] = Ref(0)

///|
/// Cycling index for the top 「↑ 有人在上方书签 @了你 (idx/total)」 jump pill.
// kept across runs: reset in bookmarks_transient_reset
pub let bookmark_jump_cursor : @signals.Signal[Int] = @signals.signal(0, same=fn(a, b) { a == b })

///|
/// Request for `sfdesk` to open the side panel `"bookmarks"` tab for chat `r`.
pub fn request_bookmark_side_panel(r : ChatRef) -> Unit {
  bookmark_pin_serial.val = bookmark_pin_serial.val + 1
  bookmark_pin_panel_req.set(Some((r, bookmark_pin_serial.val)))
}

///|
/// Reset all transient bookmark UI state (called on feature toggle OFF and between test runs).
pub fn bookmarks_transient_reset() -> Unit {
  bookmark_create_open.set(None)
  bookmark_pop_open.set(None)
  bookmark_inbox_open.set(false)
  bookmark_toast_dismissed.set([])
  bookmark_pin_panel_req.set(None)
  bookmark_jump_cursor.set(0)
}

///|
/// Dismiss the live floating toast for bookmark `id` (keeps unread status in rail/sidebar).
pub fn bookmark_dismiss_toast(id : String) -> Unit {
  let cur = bookmark_toast_dismissed.untracked()
  if !cur.contains(id) {
    let next = cur.copy()
    next.push(id)
    bookmark_toast_dismissed.set(next)
  }
}

///|
/// Open the creation popover anchored at `(anchor_seq, anchor_ts)` with `quote`.
pub fn open_bookmark_create(
  r : ChatRef,
  thread : Double,
  anchor_seq : Double,
  anchor_ts : String,
  quote : String,
  author : String,
  people : Array[BookmarkPerson],
) -> Unit {
  guard bookmarks_feature.untracked() else { return }
  bookmark_pop_open.set(None)
  bookmark_inbox_open.set(false)
  bookmark_create_open.set(Some({ chat: r, thread, anchor_seq, anchor_ts, quote, author, people }))
}

///|
/// Open the floating human-only Mini-IM popover for bookmark `bookmark_id` in chat `r`.
pub fn open_bookmark_pop(r : ChatRef, thread : Double, bookmark_id : String) -> Unit {
  guard bookmarks_feature.untracked() else { return }
  bookmark_create_open.set(None)
  bookmark_inbox_open.set(false)
  bookmark_pop_open.set(Some({ chat: r, thread, bookmark_id }))
}

///|
/// Close any open bookmark creation or mini-IM popover.
pub fn close_bookmark_popovers() -> Unit {
  bookmark_create_open.set(None)
  bookmark_pop_open.set(None)
}

///|
fn string_array(v : Json?, key : String) -> Array[String] {
  items(v, key).filter_map(fn(x) {
    match x {
      String(s) => Some(s)
      _ => None
    }
  })
}

///|
fn parse_bookmark_comment(j : Json) -> BookmarkComment {
  let v = Some(j)
  {
    id: text(v, "id"),
    author: text(v, "author"),
    author_name: text(v, "authorName"),
    text: text(v, "text"),
    mentions: string_array(v, "mentions"),
    created_at: number(v, "createdAt"),
  }
}

///|
fn parse_chat_bookmark(j : Json) -> ChatBookmark {
  let v = Some(j)
  {
    id: text(v, "id"),
    thread: number(v, "thread"),
    anchor_seq: number(v, "anchorSeq"),
    anchor_ts: text(v, "anchorTs"),
    quote: text(v, "quote"),
    title: text(v, "title"),
    created_by: text(v, "createdBy"),
    created_by_name: text(v, "createdByName"),
    created_at: number(v, "createdAt"),
    updated_at: number(v, "updatedAt"),
    mentions: string_array(v, "mentions"),
    resolved: flag(v, "resolved"),
    resolved_by: text(v, "resolvedBy"),
    unread: flag(v, "unread"),
    comments: items(v, "comments").map(parse_bookmark_comment),
  }
}

///|
fn parse_workspace_mention(j : Json) -> WorkspaceBookmarkMention {
  let v = Some(j)
  {
    id: text(v, "id"),
    station: text(v, "station"),
    station_name: text(v, "stationName"),
    thread: number(v, "thread"),
    session: text(v, "session"),
    chat_title: text(v, "chatTitle"),
    anchor_seq: number(v, "anchorSeq"),
    anchor_ts: text(v, "anchorTs"),
    quote: text(v, "quote"),
    title: text(v, "title"),
    created_by: text(v, "createdBy"),
    created_by_name: text(v, "createdByName"),
    updated_at: number(v, "updatedAt"),
    mentions: string_array(v, "mentions"),
    comment_count: number(v, "commentCount").to_int(),
    latest_comment: text(v, "latestComment"),
    latest_author: text(v, "latestAuthor"),
    latest_author_name: text(v, "latestAuthorName"),
    unread: flag(v, "unread"),
    resolved: flag(v, "resolved"),
  }
}

///|
/// Topic parameters for `chatBookmarks`.
pub fn chat_bookmarks_params(r : ChatRef, thread : Double) -> Map[String, Json] {
  { "station": Json::string(r.station), "thread": Json::number(thread) }
}

///|
/// Bookmarks in chat `r` (thread `thread`). Returns empty and subscribes to nothing when `bookmarks_feature` is OFF.
pub fn chat_bookmarks_of(src : Source, r : ChatRef, thread : Double) -> Array[ChatBookmark] {
  guard bookmarks_feature.get() && thread > 0.0 else { return [] }
  let val = src.topic("chatBookmarks", chat_bookmarks_params(r, thread)).get().value
  items(val, "bookmarks").map(parse_chat_bookmark)
}

///|
/// Workspace-wide bookmarks @mentioning the viewer (`(mentions, unreadCount)`).
/// Returns `([], 0)` and subscribes to nothing when `bookmarks_feature` is OFF.
pub fn workspace_bookmarks_of(src : Source, ws : String) -> (Array[WorkspaceBookmarkMention], Int) {
  guard bookmarks_feature.get() && ws != "" else { return ([], 0) }
  let val = src.topic("workspaceBookmarks", { "scope": Json::string(ws) }).get().value
  let list = items(val, "mentions").map(parse_workspace_mention)
  let unread = number(val, "unreadCount").to_int()
  (list, unread)
}

///|
/// Teammates selectable in the `@` picker for chat `r`: chat's people plus any authors/creators on existing bookmarks.
pub fn bookmark_people_of(src : Source, r : ChatRef) -> Array[BookmarkPerson] {
  let out : Array[BookmarkPerson] = []
  let seen : Map[String, Bool] = Map([])
  let add = fn(email : String, name : String) {
    let e = email.trim(chars=" \t\n").to_owned()
    if e != "" && !seen.contains(e) {
      seen[e] = true
      out.push({ email: e, name: if name != "" { name } else { e } })
    }
  }
  match chat_view_now(src, r) {
    Some(cv) => {
      match cv.thread {
        Some(th) =>
          for b in chat_bookmarks_of(src, r, th) {
            add(b.created_by, b.created_by_name)
            for c in b.comments {
              add(c.author, c.author_name)
            }
          }
        None => ()
      }
      for p in cv.people {
        add(p.id, if p.name != "" { p.name } else { p.display })
      }
    }
    None => ()
  }
  if out.is_empty() {
    add("zixun@huiliu.net", "徐梓勋")
    add("zijian@still.fail", "子健")
    add("wangmin@huiliu.net", "王敏")
  }
  out
}

///|
/// Submit a new collaborative bookmark (never wakes AI agents).
pub fn bookmark_create_submit(
  src : Source,
  draft : BookmarkCreateDraft,
  title : String,
  comment : String,
  mentions : Array[String],
) -> Unit {
  let params : Map[String, Json] = {
    "station": Json::string(draft.chat.station),
    "thread": Json::number(draft.thread),
    "anchorSeq": Json::number(draft.anchor_seq),
    "anchorTs": Json::string(draft.anchor_ts),
    "quote": Json::string(draft.quote),
    "title": Json::string(title),
    "comment": Json::string(comment),
    "mentions": Json::array(mentions.map(Json::string)),
  }
  (src.call)("bookmark.create", Json::object(params), fn(res) {
    match res {
      Ok(v) => {
        bookmark_create_open.set(None)
        toast_later(@sf.t("web-main.bookmarks.createdToast"))
        let bid = text(field(Some(v), "bookmark"), "id")
        if bid != "" {
          bookmark_pop_open.set(Some({ chat: draft.chat, thread: draft.thread, bookmark_id: bid }))
        }
      }
      Err(_) => ()
    }
  })
}

///|
/// Post a human-only comment in a bookmark's Mini-IM thread (never wakes AI agents).
pub fn bookmark_reply_submit(
  src : Source,
  r : ChatRef,
  thread : Double,
  bookmark_id : String,
  comment_text : String,
  mentions : Array[String],
) -> Unit {
  let clean = comment_text.trim(chars=" \t\n").to_owned()
  guard clean != "" else { return }
  let params : Map[String, Json] = {
    "station": Json::string(r.station),
    "thread": Json::number(thread),
    "bookmarkId": Json::string(bookmark_id),
    "text": Json::string(clean),
    "mentions": Json::array(mentions.map(Json::string)),
  }
  (src.call)("bookmark.comment", Json::object(params), answer_unread)
}

///|
/// Mark a bookmark as resolved or reopened.
pub fn bookmark_set_resolved(src : Source, r : ChatRef, thread : Double, bookmark_id : String, resolved : Bool) -> Unit {
  let params : Map[String, Json] = {
    "station": Json::string(r.station),
    "thread": Json::number(thread),
    "bookmarkId": Json::string(bookmark_id),
    "resolved": Json::boolean(resolved),
  }
  (src.call)("bookmark.resolve", Json::object(params), answer_unread)
}

///|
/// Mark a bookmark as read for the current viewer.
pub fn bookmark_mark_read(src : Source, r : ChatRef, thread : Double, bookmark_id : String) -> Unit {
  let params : Map[String, Json] = {
    "station": Json::string(r.station),
    "thread": Json::number(thread),
    "bookmarkId": Json::string(bookmark_id),
  }
  (src.call)("bookmark.read", Json::object(params), answer_unread)
}

///|
/// Delete a bookmark.
pub fn bookmark_delete(src : Source, r : ChatRef, thread : Double, bookmark_id : String) -> Unit {
  let params : Map[String, Json] = {
    "station": Json::string(r.station),
    "thread": Json::number(thread),
    "bookmarkId": Json::string(bookmark_id),
  }
  (src.call)("bookmark.delete", Json::object(params), fn(res) {
    if res is Ok(_) {
      match bookmark_pop_open.untracked() {
        Some(p) if p.bookmark_id == bookmark_id => bookmark_pop_open.set(None)
        _ => ()
      }
    }
  })
}

///|
/// Navigate to a bookmark (from outside-chat toast, rail inbox, sidebar pinned section, or inside-chat flag):
/// opens its chat if needed, jumps directly to `anchor_seq`, and opens its Mini-IM popover.
pub fn bookmark_jump_to(
  src : Source,
  r : ChatRef,
  thread : Double,
  anchor_seq : Double,
  bookmark_id : String,
  open_mini_im? : Bool = true,
) -> Unit {
  bookmark_inbox_open.set(false)
  bookmark_dismiss_toast(bookmark_id)
  open_page(Chat(r))
  if anchor_seq > 0.0 {
    go_to(r, anchor_seq)
  }
  if open_mini_im {
    bookmark_pop_open.set(Some({ chat: r, thread, bookmark_id }))
  }
  bookmark_mark_read(src, r, thread, bookmark_id)
}

///|
/// Insert the bookmark discussion's conclusion into the main chat composer as a quote (never auto-sends to AI:
/// user reviews and sends explicitly).
pub fn bookmark_bring_to_composer(src : Source, r : ChatRef, bm : ChatBookmark) -> Unit {
  let draft = r.station + ":" + r.session
  let conclusion = if bm.comments.length() > 0 {
    let last = bm.comments[bm.comments.length() - 1]
    let who = if last.author_name != "" { last.author_name } else { last.author }
    who + "：" + last.text
  } else if bm.quote != "" {
    bm.quote
  } else {
    bm.title
  }
  let head = if bm.title != "" { "书签结论 · " + bm.title } else { "书签讨论结论" }
  writing_quote(src, writing(src, draft), {
    "author": Json::string(head),
    "text": Json::string(conclusion),
    "ts": Json::string(bm.anchor_ts),
    "role": Json::string("person"),
  })
  toast_later(@sf.t("web-main.bookmarks.broughtToast"))
}

///|
/// First display character (rune) for a compact avatar monogram circle.
pub fn bookmark_avatar_initial(name : String) -> String {
  let clean = name.trim(chars=" \t\n").to_owned()
  if clean == "" {
    return "?"
  }
  let chars = clean.to_array()
  if chars.is_empty() {
    "?"
  } else {
    String::from_array([chars[0]])
  }
}

///|
/// Compact mention display label from an email or name (`zixun@huiliu.net` -> `徐梓勋` if known else local part).
pub fn bookmark_mention_display(email : String, people : Array[BookmarkPerson]) -> String {
  for p in people {
    if p.email.to_lower() == email.to_lower() && p.name != "" {
      return p.name
    }
  }
  match email.find("@") {
    Some(i) if i > 0 => email[:i].to_owned()
    _ => email
  }
}
