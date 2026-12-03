// What Home shows, read from the core's views (client/core-ts src/shapes/schema.ts: ChatsView, ChatDay, ChatItem,
// RowAgent, Person, ListNote; AccountWorkspaces as the `workspaces` topic has them; WorkspaceMarksView) into
// MoonBit, the fields Home draws. A field the view leaves out reads as nothing (""/false/None), as the Android app's
// generated Shapes.kt decode it.

///|
/// A field of the core's JSON, its words, its flag, its number, its items (a field left out reads as nothing), and the
/// workspace a station (`<workspace>/<station>`) is of: the settings' reading, the one for every package above them.
pub using @settings {
  workspace_of,
  field,
  text,
  opt_text,
  flag,
  number,
  items,
}

///|
/// An agent of a row, by what its mark shows: the model's maker, its runtime.
#derive(Eq)
pub(all) struct RowAgent {
  /// its session's key
  key : String
  maker : String
  runtime : String
  text : String
}

///|
/// An agent of a row from the core's `RowAgent`.
pub fn row_agent_of(a : Json) -> RowAgent {
  {
    key: text(Some(a), "key"),
    maker: text(field(Some(a), "maker"), "id"),
    runtime: text(Some(a), "runtime"),
    text: text(Some(a), "agentText"),
  }
}

///|
/// Someone in a chat, as the core names them.
#derive(Eq)
pub(all) struct Person {
  id : String
  email : String
  name : String
  /// what the chat's bar calls them (「你」 for the viewer)
  display : String
  picture : String
  mine : Bool
}

///|
/// A row of the list (ChatItem).
#derive(Eq)
pub(all) struct ChatItem {
  id : String
  session : String
  thread : Double?
  title : String
  unread : Bool
  station : String
  station_name : String
  station_emoji : String
  station_icon : String
  /// block | run | failed
  state : String
  /// alert | wait | busy | done | other, or ""
  tone : String
  state_text : String?
  /// what the core says leads it (need, done, wait, watch, decision, or ""), the lead word of a card's line (奏) and
  /// what follows the lead (watching: the whole line)
  state_lead : String
  state_lead_text : String
  state_rest : String
  /// the message `state_text` is about (a seq in the chat), not one that asks for a decision: opened from the line,
  /// the chat goes to it
  state_about : Double?
  /// a message of the viewer's in it did not go: its state line in red
  unsent : Bool
  decision_text : String?
  last : String?
  /// its last message when the viewer wrote it, by its seq: a chat written in here or elsewhere by them goes ahead
  /// at once, even in a list held still (rows.mbt viewer_moved)
  wrote : Double?
  offline : String?
  /// its station gone for its update: the update's mark in place of the unplugged one
  updating : Bool
  reconnecting : String?
  connect : Bool
  origin_text : String
  /// the kind of connect it came from (slack | feishu: the core's originKind), for its mark
  origin_kind : String
  /// the people in it in words, for a screen reader
  people_text : String
  pending : Bool
  settled : Bool
  /// made and its station there: a finger's swipe left archives it (the core's swipeArchive)
  swipe_archive : Bool
  watch_ask : String?
  /// what its swipe asks before archiving it (keeping watch, at work, or waiting on work it started: the core's swipeAsk)
  swipe_ask : String?
  /// lastActiveAt in words (3 分钟前), and as its day and time (its row's time's tip)
  ago : String
  full : String
  agents : Array[RowAgent]
  people : Array[Person]
  creator : String
  /// pinned to the list's top (None: a station from before pins), kept from the archive too
  pinned : Bool?
  /// the viewer kept it out of the archive (保留), pinned or not
  kept : Bool
  /// Personal list visibility (None: a station from before hiding).
  hidden : Bool?
  /// Personal notification setting (None: a station from before muting).
  muted : Bool?
  /// the key a chat asked for here went by before its station made it ("" for none): its row is the same row
  /// throughout
  client_key : String
  /// the chat an agent opened it from (chat_create): the way back there, a link only
  opener : Opener?
  /// what its menu offers besides the list's own, as its page's "…" (the core's mayShare, mayPublish, slackUrl, slackApp,
  /// feishuUrl): shared with the viewer's other workspaces, a picture of it, it in Slack or Feishu ("" none)
  may_share : Bool
  may_publish : Bool
  /// its menu's 迁移到其他 station (the core's mayMove): the viewer one of the workspace's owners and admins
  may_move : Bool
  /// its latest move to another station failed or was refused (the core's `moveFailed`): target id, name, error, at
  move_failed : (String, String, String, Double)?
  slack_url : String
  slack_app : String
  feishu_url : String
  comma_url : String
  comma_app : String
  /// its column on the board for the viewer, as the core works it out (client/core-ts chat-stage.ts): wait, watch, run;
  /// "" ended (待收口)
  stage : String
  /// the chats it leads still at work, in words (1 个子会话进行中), "" none
  subchats : String
  /// an agent leads it (chat_create for me): it asks that agent, and the board shows it under it (its `subchats`)
  opener_led : Bool
  /// ended, nothing left in it, read, and started by the viewer: 待收口's 归档已读 puts it away (the core's archiveRead)
  archive_read : Bool
  /// Chat classification: Some(name) = named project, Some("") = cross-project/other, None = unclassified.
  project : String?
  /// Locked by a member (agent will not auto-reclassify).
  project_locked : Bool
  /// Up to 3 reusable short tags.
  tags : Array[String]
  /// Optional basic color dot label ("red" | "orange" | "yellow" | "green" | "blue" | "purple").
  color : String?
}

///|
/// The chat an agent opened a chat from (the core's Opener): where it is, as its list names it, and what it is to the
/// chat it opened in words (由「…」创建); `archived` with what says so (已归档).
#derive(Eq)
pub(all) struct Opener {
  chat : ChatRef
  text : String
  archived : Bool
  note : String
  led : Bool
}

///|
/// A chat a chat's agent opened (the core's OpenedChat): where it is, as its list names it, where it stands (its row's
/// mark, what leads its line and the line), and whether it is in its station's archive (with what says so).
#derive(Eq)
pub(all) struct OpenedChat {
  chat : ChatRef
  mark : String
  state_lead : String
  state_text : String
  archived : Bool
  note : String
  led : Bool
  /// its row's mark as a chat list's says it (ChatItem's `tone`: alert, wait, busy; "" none)
  tone : String
  /// a card's line's lead word, drawn bold before the rest (ChatItem's `state_lead_text`)
  state_lead_text : String
  /// what follows the lead in its line (ChatItem's `state_rest`)
  state_rest : String
  /// its last message's line, for its row's second line where it has no state to say ("" none)
  last : String
  /// its station's mark, where its workspace has several (ChatItem's)
  station_emoji : String
  station_icon : String
  /// its agents by their marks (ChatItem's `agents`)
  agents : Array[RowAgent]
}

///|
/// A single `OpenedChat` object from JSON.
pub fn opened_item_of(o : Json?) -> OpenedChat {
  {
    chat: {
      station: text(o, "station"),
      session: text(o, "session"),
      title: text(o, "title"),
      station_name: text(o, "stationName"),
    },
    mark: text(o, "mark"),
    state_lead: text(o, "stateLead"),
    state_text: text(o, "stateText"),
    archived: flag(o, "archived"),
    note: text(o, "note"),
    led: flag(o, "led"),
    tone: text(o, "tone"),
    state_lead_text: text(o, "stateLeadText"),
    state_rest: text(o, "stateRest"),
    last: text(field(o, "last"), "preview"),
    station_emoji: text(o, "stationEmoji"),
    station_icon: text(o, "stationIcon"),
    agents: items(o, "agents").map(row_agent_of),
  }
}

///|
/// A chat's `opened`, as the core gives it.
pub fn opened_of(v : Json?) -> Array[OpenedChat] {
  items(v, "opened").map(fn(j) { opened_item_of(Some(j)) })
}

///|
/// A sub-chat or opened chat matched by `chatSubchats`: its `OpenedChat` fields plus optional single-line message
/// excerpt (`found_text` / `found_marks`) when matched by message body.
#derive(Eq)
pub(all) struct SubchatHit {
  opened : OpenedChat
  found_text : String
  found_marks : Array[(Int, Int)]
}

///|
/// Filtered sub-chats view (`chatSubchats` topic).
#derive(Eq)
pub(all) struct SubchatsSearchView {
  items : Array[SubchatHit]
  words : Array[String]
  reading : Bool
}

///|
/// Parameters for the `chatSubchats` topic: parent chat station/session and search query `q`.
pub fn subchats_search_params(r : ChatRef, q : String) -> Map[String, Json] {
  let m = chat_params(r)
  m["q"] = Json::string(q)
  m
}

///|
/// Parses a `chatSubchats` topic value into `SubchatsSearchView`.
pub fn subchats_search_view(v : Json?) -> SubchatsSearchView? {
  match v {
    Some(Object(_)) => {
      let hits = items(v, "items").map(fn(j) {
        let o = Some(j)
        {
          opened: opened_item_of(o),
          found_text: text(o, "foundText"),
          found_marks: marks_of(o, "foundMarks"),
        }
      })
      let words = items(v, "words").map(fn(w) {
        match w {
          String(s) => s
          _ => ""
        }
      })
      Some({ items: hits, words, reading: flag(v, "reading") })
    }
    _ => None
  }
}

///|
/// A single `Opener` object from JSON.
fn opener_item(o : Json?) -> Opener {
  {
    chat: { station: text(o, "station"), session: text(o, "session"), title: text(o, "title"), station_name: "" },
    text: text(o, "text"),
    archived: flag(o, "archived"),
    note: text(o, "note"),
    led: flag(o, "led"),
  }
}

///|
/// A chat's or a row's `opener`, as the core gives it.
pub fn opener_of(v : Json?) -> Opener? {
  let o = field(v, "opener")
  match o {
    Some(Object(_)) => Some(opener_item(o))
    _ => None
  }
}

///|
/// A chat's led parent chain (`openers`), root first, ending with its direct opener.
pub fn openers_of(v : Json?) -> Array[Opener] {
  items(v, "openers").filter_map(fn(j) {
    match j {
      Object(_) => Some(opener_item(Some(j)))
      _ => None
    }
  })
}

///|
/// A day or project group of the list with its heading (今天, 昨天, 已固定, or a project group).
#derive(Eq)
pub(all) struct ChatDay {
  /// Stable key: in time mode equals `label`; in project group mode equals `group.key`.
  key : String
  label : String
  /// "" in time mode; "project" | "unclassified" in project group mode.
  group_kind : String
  /// Project name for group_kind == "project", None otherwise.
  group_project : String?
  /// Full count across all chats in this group (even beyond the current list window).
  chat_count : Int
  running_count : Int
  alert_count : Int
  asking_count : Int
  unread_count : Int
  /// Time sub-group boundaries inside `items` for project groups: `(item_index, day_label)` ascending. Empty in flat mode.
  day_breaks : Array[(Int, String)]
  items : Array[ChatItem]
}

///|
/// What a list with no rows to show says in their place (ListNote).
pub(all) struct ListNote {
  reading : Bool
  text : String?
  failing : Array[String]
  empty : Bool
}

///|
/// A workspace's chats as Home lists them (ChatsView).
///|
#derive(Eq)
pub(all) struct InterruptedChat {
  key : String
  thread : Int?
  title : String
}

///|
#derive(Eq)
pub(all) struct InterruptedStation {
  station : String
  station_name : String
  count : Int
  chats : Array[InterruptedChat]
}

///|
pub(all) struct ChatsView {
  stations : Int
  days : Array[ChatDay]
  /// agents | people: whose pictures lead the rows
  leading : String
  note : ListNote?
  /// while what changed since the app was last with the stations is still coming: what the mark at the list's top
  /// says (正在同步, 正在同步 · 还剩 12 个对话)
  syncing : String?
  /// stations with turns cut off by a non-update restart awaiting manual resume or dismissal
  interrupted : Array[InterruptedStation]
  /// Workspace has at least one non-rig station advertising the `projects` feature.
  projects : Bool
  /// Workspace has at least one online non-rig non-viewer station advertising `projects`.
  projects_writable : Bool
  /// True when this view came from `groups` (groupBy="project") rather than `days`.
  grouped : Bool
}

///|
pub fn person_of(p : Json) -> Person {
  let shown = field(Some(p), "shown")
  {
    id: text(Some(p), "id"),
    email: text(Some(p), "email"),
    name: text(shown, "name"),
    display: text(shown, "display"),
    picture: text(shown, "picture"),
    mine: flag(shown, "mine"),
  }
}

///|
pub fn chat_item(v : Json) -> ChatItem {
  let s = Some(v)
  let time = field(field(s, "time"), "lastActiveAt")
  {
    id: text(s, "id"),
    session: text(s, "session"),
    thread: match field(s, "thread") {
      Some(Number(n, ..)) => Some(n)
      _ => None
    },
    title: text(s, "title"),
    unread: flag(s, "unread"),
    station: text(s, "station"),
    station_name: text(s, "stationName"),
    station_emoji: text(s, "stationEmoji"),
    station_icon: text(s, "stationIcon"),
    state: text(s, "state"),
    tone: text(s, "tone"),
    state_text: opt_text(s, "stateText"),
    state_lead: text(s, "stateLead"),
    state_lead_text: text(s, "stateLeadText"),
    state_rest: text(s, "stateRest"),
    state_about: match field(s, "stateAbout") {
      Some(Number(n, ..)) => Some(n)
      _ => None
    },
    unsent: flag(s, "unsent"),
    decision_text: opt_text(field(s, "decision"), "text"),
    last: opt_text(field(s, "last"), "preview"),
    wrote: match (field(s, "last"), flag(field(field(s, "last"), "by"), "mine")) {
      (Some(_) as l, true) =>
        match field(l, "seq") {
          Some(Number(n, ..)) => Some(n)
          _ => None
        }
      _ => None
    },
    offline: opt_text(s, "offline"),
    updating: flag(s, "updating"),
    reconnecting: opt_text(s, "reconnecting"),
    connect: field(s, "connect") is Some(String(_)),
    origin_text: text(s, "originText"),
    origin_kind: text(s, "originKind"),
    people_text: text(s, "peopleText"),
    pending: flag(s, "pending"),
    settled: flag(s, "settled"),
    swipe_archive: flag(s, "swipeArchive"),
    watch_ask: opt_text(field(s, "watch"), "ask"),
    swipe_ask: opt_text(s, "swipeAsk"),
    ago: text(time, "ago"),
    full: text(time, "full"),
    agents: items(s, "agents").map(row_agent_of),
    people: items(s, "people").map(person_of),
    creator: text(field(s, "creator"), "id"),
    pinned: match field(s, "pinned") {
      Some(True) => Some(true)
      Some(False) => Some(false)
      _ => None
    },
    kept: flag(s, "kept"),
    hidden: match field(s, "hidden") {
      Some(True) => Some(true)
      Some(False) => Some(false)
      _ => None
    },
    muted: match field(s, "muted") {
      Some(True) => Some(true)
      Some(False) => Some(false)
      _ => None
    },
    client_key: text(s, "clientKey"),
    opener: opener_of(s),
    may_share: flag(s, "mayShare"),
    may_publish: flag(s, "mayPublish"),
    may_move: flag(s, "mayMove"),
    move_failed: match field(s, "moveFailed") {
      Some(Object(_)) as mf => Some((text(mf, "to"), text(mf, "toName"), text(mf, "error"), number(mf, "at")))
      _ => None
    },
    slack_url: text(s, "slackUrl"),
    slack_app: text(s, "slackApp"),
    feishu_url: text(s, "feishuUrl"),
    comma_url: text(s, "commaUrl"),
    comma_app: text(s, "commaApp"),
    stage: text(s, "stage"),
    subchats: text(s, "subchats"),
    opener_led: flag(field(s, "opener"), "led"),
    archive_read: flag(s, "archiveRead"),
    project: match field(s, "project") {
      Some(String(p)) => Some(p)
      _ => None
    },
    project_locked: flag(s, "projectLocked"),
    tags: items(s, "tags").filter_map(fn(t) {
      match t {
        String(s) => Some(s)
        _ => None
      }
    }),
    color: opt_text(s, "color"),
  }
}

///|
/// A row as its station's state makes it (the `chats` list's `stations`: said once for a station, not on each of its
/// rows; client/core-ts views.ts `stationOn`, which this follows): offline, it is not swiped away; gone for its update,
/// its second line says so unless it needs the viewer. The row as it is while its station says nothing of it.
fn station_on(item : ChatItem, station : Json?) -> ChatItem {
  let offline = opt_text(station, "offline")
  let reconnecting = opt_text(station, "reconnecting")
  if offline is None && reconnecting is None {
    return item
  }
  let item = match offline {
    Some(_) => { ..item, offline, swipe_archive: false, swipe_ask: None }
    None => item
  }
  let item = match reconnecting {
    Some(_) => { ..item, reconnecting }
    None => item
  }
  if !flag(station, "updating") {
    return item
  }
  if item.state_lead == "need" {
    { ..item, updating: true }
  } else {
    { ..item, updating: true, state_text: offline, state_lead: "", state_lead_text: "", state_rest: "", state_about: None }
  }
}

///|
/// The chats' list made here, not read from the core's `chats` topic (a test's). The topic is read through chats_of,
/// worked out once for each version of it.
pub fn chats_view_made(v : Json) -> ChatsView {
  chats_view(v)
}

///|
/// The chats' list as the core gives it: for chats_of alone (chats_read).
fn chats_view(v : Json) -> ChatsView {
  let stations = stations_said(v)
  chats_view_by(v, fn(j) { station_on(chat_item(j), stations.get(text(Some(j), "station"))) })
}

///|
/// The list's stations that say something of each of their rows (station_on), by address.
fn stations_said(v : Json) -> Map[String, Json] {
  let out : Map[String, Json] = Map([])
  for s in items(Some(v), "stations") {
    if field(Some(s), "offline") is Some(_) || field(Some(s), "reconnecting") is Some(_) {
      out[text(Some(s), "station")] = s
    }
  }
  out
}

///|
/// The chats' list as the core gives it, each row read by `item` (chats_read's: read again only as it changed).
fn chats_view_by(v : Json, item : (Json) -> ChatItem) -> ChatsView {
  let s = Some(v)
  let note = match field(s, "note") {
    Some(Object(_)) as n =>
      Some({
        reading: flag(n, "reading"),
        text: opt_text(n, "text"),
        failing: items(n, "failing").map(fn(f) { text(Some(f), "text") }),
        empty: flag(n, "empty"),
      })
    _ => None
  }
  let grouped = field(s, "groups") is Some(Array(_))
  let days = if grouped {
    items(s, "groups").map(fn(g) {
      let gs = Some(g)
      let row_items = items(gs, "items").map(item)
      let label = text(gs, "label")
      let key = match text(gs, "key") {
        "" => label
        k => k
      }
      let day_breaks : Array[(Int, String)] = []
      for b in items(gs, "dayBreaks") {
        let lbl = text(Some(b), "label")
        if lbl != "" {
          day_breaks.push((number(Some(b), "at").to_int(), lbl))
        }
      }
      {
        key,
        label,
        group_kind: text(gs, "kind"),
        group_project: match field(gs, "project") {
          Some(String(p)) => Some(p)
          _ => None
        },
        chat_count: match field(gs, "chatCount") {
          Some(Number(n, ..)) => n.to_int()
          _ => row_items.length()
        },
        running_count: number(gs, "runningCount").to_int(),
        alert_count: number(gs, "alertCount").to_int(),
        asking_count: number(gs, "askingCount").to_int(),
        unread_count: number(gs, "unreadCount").to_int(),
        day_breaks,
        items: row_items,
      }
    })
  } else {
    items(s, "days").map(fn(d) {
      let label = text(Some(d), "label")
      let row_items = items(Some(d), "items").map(item)
      {
        key: label,
        label,
        group_kind: "",
        group_project: None,
        chat_count: row_items.length(),
        running_count: 0,
        alert_count: 0,
        asking_count: 0,
        unread_count: 0,
        day_breaks: [],
        items: row_items,
      }
    })
  }
  {
    stations: items(s, "stations").length(),
    days,
    leading: match text(s, "leading") {
      "" => "agents"
      l => l
    },
    note,
    syncing: opt_text(s, "syncing"),
    interrupted: items(s, "interrupted").filter_map(fn(x) {
      let v = Some(x)
      let station = text(v, "station")
      let count = number(v, "count").to_int()
      if station == "" || count <= 0 {
        return None
      }
      let chats : Array[InterruptedChat] = items(v, "chats").filter_map(fn(c) {
        let cv = Some(c)
        let key = text(cv, "key")
        if key == "" {
          return None
        }
        let thread = match field(cv, "thread") {
          Some(Number(n, ..)) => Some(n.to_int())
          _ => None
        }
        Some({ key, thread, title: text(cv, "title") })
      })
      Some({ station, station_name: text(v, "stationName"), count, chats })
    }),
    projects: flag(s, "projects"),
    projects_writable: flag(s, "projectsWritable"),
    grouped,
  }
}

///|
/// A workspace the viewer is in, and the account they are in it by.
#derive(Eq)
pub(all) struct Workspace {
  id : String
  name : String
  emoji : String
  icon : String
  email : String
}

///|
/// Every account's workspaces, each once (`workspaces`: AccountWorkspaces), and whether every account has answered.
pub fn workspaces_of(v : Json?) -> (Array[Workspace], Bool, Bool) {
  // (the same value as the last read, as the core's deltas keep what they do not touch: what was made of it, not read
  // again at every read of the workspace in view, a few each frame)
  match (v, workspaces_made.val) {
    (Some(j), Some((was, made))) if physical_equal(j, was) => return made
    _ => ()
  }
  let made = workspaces_read(v)
  if v is Some(j) {
    workspaces_made.val = Some((j, made))
  }
  made
}

///|
// kept across runs: made of the value it is kept with alone, the same whichever run reads it
/// What workspaces_of made last, with the value it read.
let workspaces_made : Ref[(Json, (Array[Workspace], Bool, Bool))?] = Ref(None)

///|
// kept across runs: cleared in reset
/// Station counts last seen per workspace ID in `workspaces` payloads, kept in a side table so `Workspace` fields stay
/// unchanged while Home's top bar knows before `chats` arrives whether the filter button will show.
let workspace_stations_known : Map[String, Int] = Map([])

///|
/// Known station count for workspace `ws` from the latest `workspaces` payload (0 if unknown).
pub fn workspace_stations_hint(ws : String) -> Int {
  workspace_stations_known.get(ws).unwrap_or(0)
}

///|
/// Every account's workspaces as workspaces_of says them, read out of the `workspaces` value.
fn workspaces_read(v : Json?) -> (Array[Workspace], Bool, Bool) {
  let all : Array[Workspace] = []
  let mut answered = true
  let mut invited = false
  match v {
    Some(Array(accounts)) if !accounts.is_empty() =>
      for a in accounts {
        let s = Some(a)
        if !flag(s, "loaded") && field(s, "error") is None {
          answered = false
        }
        if items(s, "invitations").length() > 0 {
          invited = true
        }
        let email = text(field(s, "account"), "email")
        for w in items(s, "workspaces") {
          let id = text(Some(w), "id")
          let mut seen_ws = false
          for x in all {
            if x.id == id {
              seen_ws = true
              break
            }
          }
          if id != "" && !seen_ws {
            workspace_stations_known[id] = count(Some(w), "stations")
            all.push({
              id,
              name: text(Some(w), "name"),
              emoji: text(Some(w), "emoji"),
              icon: text(Some(w), "icon"),
              email,
            })
          }
        }
      }
    _ => answered = false
  }
  (all, answered, invited)
}

///|
/// Light then: a number's value as an Int (counts in the marks).
pub fn count(v : Json?, key : String) -> Int {
  number(v, key).to_int()
}

///|
/// Java's String.hashCode, over UTF-16 units, as the Android app picks a person's colour by it.
pub fn java_hash(s : String) -> Int {
  let mut h = 0
  for i in 0..<s.length() {
    h = h * 31 + s.at(i).to_int()
  }
  h
}

///|
/// The first line of some words that has any: what a one-line event shows of them.
pub fn first_line(words : String) -> String {
  for l in words.split("\n") {
    let s = l.trim(chars=" \t").to_owned()
    if s != "" {
      return s
    }
  }
  ""
}

///|
/// The station this machine is, as its host says (its station's cloud.json),
/// read once it is one; "" where it is none (or one uninstalled, taken out of its workspace, or one that only runs
/// tasks), asked again (one 添加这台 Mac adds, known without the app opened again).
pub fn this_machine() -> String {
  match machine_here.val {
    Some(h) => h
    None => {
      let raw = @hostapi.app_said("local_station")
      let v = @json.parse(raw) catch { _ => Json::null() }
      let ws = field(Some(v), "workspace")
      // (not one taken away from here, its data kept, nor one that only runs tasks: the settings' local_station_id)
      let gone = flag(Some(v), "uninstalled") || flag(ws, "removed") || flag(ws, "rig")
      let h = if !gone && text(ws, "id") != "" && text(ws, "station") != "" {
        text(ws, "id") + "/" + text(ws, "station")
      } else {
        ""
      }
      if h != "" {
        machine_here.val = Some(h)
      }
      h
    }
  }
}

///|
/// Whether `screen` of `station` is this machine's own display (its `desktop` screen): seen
/// from here it would only show itself, a window inside a window inside a window, and driven from here it would drive
/// the very pointer driving it. A browser's tab or a simulator of this machine is a screen of its own, and is not this.
pub fn own_screen(station : String, screen : String) -> Bool {
  (screen == "desktop" || screen.has_prefix("desktop:")) && station != "" && station == this_machine()
}

///|
/// The station this machine is, as read once it is one (this_machine).
pub let machine_here : Ref[String?] = Ref(None)
