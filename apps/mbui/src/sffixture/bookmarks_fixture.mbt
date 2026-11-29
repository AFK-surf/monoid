// Stateful fixture store for collaborative bookmarks (`chatBookmarks` & `workspaceBookmarks` topics +
// `bookmark.create / comment / resolve / read / delete` calls). Strictly isolated from AI chat entries/outbox.

///|
priv struct FxBookmarkComment {
  id : String
  author : String
  author_name : String
  text : String
  mentions : Array[String]
  created_at : Double
}

///|
priv struct FxBookmark {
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
  created_at : Double
  mut updated_at : Double
  mentions : Array[String]
  mut resolved : Bool
  mut resolved_by : String
  mut unread : Bool
  comments : Array[FxBookmarkComment]
}

///|
priv struct FxBookmarksState {
  items : Array[FxBookmark]
  mut serial : Int
}

///|
// kept across runs: keyed per fixture_id(f)
let fixture_bookmarks_store : Map[Int, FxBookmarksState] = Map([])

///|
fn fx_bookmark_seed() -> FxBookmarksState {
  {
    serial: 10,
    items: [
      {
        id: "bm-1",
        station: "ws1/st1",
        station_name: "Willow",
        thread: 7.0,
        session: "s-c1",
        chat_title: "整理发布清单",
        anchor_seq: 11.0,
        anchor_ts: "ts11",
        quote: "做完了：列表、跳到最新的按钮、加载更早的消息都好了，截图也换了。",
        title: "上线前复核：虚拟列表与截图口径",
        created_by: "qilyu1225@gmail.com",
        created_by_name: "吕启",
        created_at: 1795974000000.0,
        updated_at: 1795974900000.0,
        mentions: ["lin@example.com", "zixun@huiliu.net"],
        resolved: false,
        resolved_by: "",
        unread: true,
        comments: [
          {
            id: "bmc-1",
            author: "qilyu1225@gmail.com",
            author_name: "吕启",
            text: "@林 @徐梓勋 确认一下虚拟列表默认估高 90px 和深色模式截图，老机器快速滑动会不会跳动？",
            mentions: ["lin@example.com", "zixun@huiliu.net"],
            created_at: 1795974000000.0,
          },
          {
            id: "bmc-2",
            author: "zixun@huiliu.net",
            author_name: "徐梓勋",
            text: "刚在真机压测过 2000 条消息，估高 90px + 实测高度缓存后零抖动，我可以把结论带回主对话让 AI 补进发布说明。",
            mentions: ["qilyu1225@gmail.com", "lin@example.com"],
            created_at: 1795974900000.0,
          },
        ],
      },
      {
        id: "bm-2",
        station: "ws1/st1",
        station_name: "Willow",
        thread: 7.0,
        session: "s-c1",
        chat_title: "整理发布清单",
        anchor_seq: 8.0,
        anchor_ts: "ts8",
        quote: "高度先按 90 估，量过一次就记住。深色模式我一起看。要不要把旧的截图也一起换掉？",
        title: "旧截图替换范围确认",
        created_by: "zijian@still.fail",
        created_by_name: "子健",
        created_at: 1795973200000.0,
        updated_at: 1795973800000.0,
        mentions: ["lin@example.com"],
        resolved: false,
        resolved_by: "",
        unread: true,
        comments: [
          {
            id: "bmc-3",
            author: "zijian@still.fail",
            author_name: "子健",
            text: "@林 建议这次先只更新首页和聊天页截图，避免卡住今晚的发版窗口。",
            mentions: ["lin@example.com"],
            created_at: 1795973200000.0,
          },
        ],
      },
      {
        id: "bm-3",
        station: "ws1/st1",
        station_name: "Willow",
        thread: 7.0,
        session: "s-c1",
        chat_title: "整理发布清单",
        anchor_seq: 4.0,
        anchor_ts: "ts4",
        quote: "第二屏的插画可以再小一点，参考这张：https://example.com/review/42",
        title: "第二屏插画尺寸已对齐",
        created_by: "wangmin@huiliu.net",
        created_by_name: "王敏",
        created_at: 1795971000000.0,
        updated_at: 1795972100000.0,
        mentions: ["lin@example.com"],
        resolved: true,
        resolved_by: "lin@example.com",
        unread: false,
        comments: [
          {
            id: "bmc-4",
            author: "wangmin@huiliu.net",
            author_name: "王敏",
            text: "已按 85% 比例同步调整并验收通过。",
            mentions: [],
            created_at: 1795971000000.0,
          },
        ],
      },
    ],
  }
}

///|
fn fx_bookmarks_state(f : Fixture) -> FxBookmarksState {
  let id = fixture_id(f)
  match fixture_bookmarks_store.get(id) {
    Some(st) => st
    None => {
      let st = fx_bookmark_seed()
      fixture_bookmarks_store[id] = st
      st
    }
  }
}

///|
fn fx_bookmark_comment_json(c : FxBookmarkComment) -> Json {
  {
    "id": Json::string(c.id),
    "author": Json::string(c.author),
    "authorName": Json::string(c.author_name),
    "text": Json::string(c.text),
    "mentions": Json::array(c.mentions.map(Json::string)),
    "createdAt": Json::number(c.created_at),
  }
}

///|
fn fx_bookmark_item_json(b : FxBookmark) -> Json {
  {
    "id": Json::string(b.id),
    "thread": Json::number(b.thread),
    "anchorSeq": Json::number(b.anchor_seq),
    "anchorTs": Json::string(b.anchor_ts),
    "quote": Json::string(b.quote),
    "title": Json::string(b.title),
    "createdBy": Json::string(b.created_by),
    "createdByName": Json::string(b.created_by_name),
    "createdAt": Json::number(b.created_at),
    "updatedAt": Json::number(b.updated_at),
    "mentions": Json::array(b.mentions.map(Json::string)),
    "resolved": Json::boolean(b.resolved),
    "resolvedBy": if b.resolved_by != "" { Json::string(b.resolved_by) } else { Json::null() },
    "unread": Json::boolean(b.unread),
    "comments": Json::array(b.comments.map(fx_bookmark_comment_json)),
  }
}

///|
fn fx_bookmark_mention_json(b : FxBookmark) -> Json {
  let latest = if b.comments.length() > 0 { Some(b.comments[b.comments.length() - 1]) } else { None }
  {
    "id": Json::string(b.id),
    "station": Json::string(b.station),
    "stationName": Json::string(b.station_name),
    "thread": Json::number(b.thread),
    "session": Json::string(b.session),
    "chatTitle": Json::string(b.chat_title),
    "anchorSeq": Json::number(b.anchor_seq),
    "anchorTs": Json::string(b.anchor_ts),
    "quote": Json::string(b.quote),
    "title": Json::string(b.title),
    "createdBy": Json::string(b.created_by),
    "createdByName": Json::string(b.created_by_name),
    "updatedAt": Json::number(b.updated_at),
    "mentions": Json::array(b.mentions.map(Json::string)),
    "commentCount": Json::number(b.comments.length().to_double()),
    "latestComment": Json::string(match latest { Some(c) => c.text; None => "" }),
    "latestAuthor": Json::string(match latest { Some(c) => c.author; None => b.created_by }),
    "latestAuthorName": Json::string(match latest { Some(c) => c.author_name; None => b.created_by_name }),
    "unread": Json::boolean(b.unread),
    "resolved": Json::boolean(b.resolved),
  }
}

///|
/// Read handler for `chatBookmarks` and `workspaceBookmarks` topics in fixture runs.
pub fn fixture_bookmarks_topic(f : Fixture, name : String, params : Map[String, Json]) -> Json? {
  let st = fx_bookmarks_state(f)
  match name {
    "chatBookmarks" => {
      let station = match params.get("station") {
        Some(String(s)) => s
        _ => ""
      }
      let thread = match params.get("thread") {
        Some(Number(n, ..)) => n
        _ => 0.0
      }
      let matched = st.items.filter(fn(b) { (station == "" || b.station == station) && b.thread == thread })
      Some({ "bookmarks": Json::array(matched.map(fx_bookmark_item_json)) })
    }
    "workspaceBookmarks" => {
      let viewer = "lin@example.com"
      let mentions : Array[Json] = []
      let mut unread = 0
      for b in st.items {
        if b.mentions.contains(viewer) || b.unread {
          mentions.push(fx_bookmark_mention_json(b))
          if b.unread && !b.resolved {
            unread += 1
          }
        }
      }
      Some({
        "mentions": Json::array(mentions),
        "unreadCount": Json::number(unread.to_double()),
      })
    }
    _ => None
  }
}

///|
fn fx_json_strings(p : Json?, key : String) -> Array[String] {
  items(p, key).filter_map(fn(x) {
    match x {
      String(s) if s != "" => Some(s)
      _ => None
    }
  })
}

///|
/// Stateful mutation handler for `bookmark.*` operations in fixture runs (never touches chat entries or outbox).
pub fn fixture_bookmarks_call(f : Fixture, name : String, params : Json) -> Result[Json, Json]? {
  let p = Some(params)
  let st = fx_bookmarks_state(f)
  match name {
    "bookmark.create" => {
      st.serial += 1
      let id = "bm-" + st.serial.to_string()
      let station = match text(p, "station") {
        "" => "ws1/st1"
        s => s
      }
      let thread = number(p, "thread")
      let anchor_seq = number(p, "anchorSeq")
      let anchor_ts = text(p, "anchorTs")
      let quote = text(p, "quote")
      let title = text(p, "title")
      let comment = text(p, "comment").trim(chars=" \t\n").to_owned()
      let mentions = fx_json_strings(p, "mentions")
      let now = 1795975000000.0 + st.serial.to_double() * 1000.0
      let comments : Array[FxBookmarkComment] = []
      if comment != "" {
        st.serial += 1
        comments.push({
          id: "bmc-" + st.serial.to_string(),
          author: "lin@example.com",
          author_name: "林",
          text: comment,
          mentions: mentions.copy(),
          created_at: now,
        })
      }
      let bm : FxBookmark = {
        id,
        station,
        station_name: "Willow",
        thread: if thread > 0.0 { thread } else { 7.0 },
        session: "s-c1",
        chat_title: "整理发布清单",
        anchor_seq,
        anchor_ts,
        quote,
        title,
        created_by: "lin@example.com",
        created_by_name: "林",
        created_at: now,
        updated_at: now,
        mentions,
        resolved: false,
        resolved_by: "",
        unread: false,
        comments,
      }
      st.items.insert(0, bm)
      f.changed()
      Some(Ok({ "bookmark": fx_bookmark_item_json(bm) }))
    }
    "bookmark.comment" => {
      let bid = text(p, "bookmarkId")
      let body = text(p, "text").trim(chars=" \t\n").to_owned()
      let mentions = fx_json_strings(p, "mentions")
      for b in st.items {
        if b.id == bid {
          st.serial += 1
          let now = 1795975000000.0 + st.serial.to_double() * 1000.0
          let c : FxBookmarkComment = {
            id: "bmc-" + st.serial.to_string(),
            author: "lin@example.com",
            author_name: "林",
            text: body,
            mentions,
            created_at: now,
          }
          b.comments.push(c)
          for m in mentions {
            if !b.mentions.contains(m) {
              b.mentions.push(m)
            }
          }
          b.updated_at = now
          b.unread = false
          f.changed()
          return Some(Ok({ "comment": fx_bookmark_comment_json(c), "bookmark": fx_bookmark_item_json(b) }))
        }
      }
      Some(Err({ "code": "not_found", "message": "书签不存在" }))
    }
    "bookmark.resolve" => {
      let bid = text(p, "bookmarkId")
      let resolved = flag(p, "resolved")
      for b in st.items {
        if b.id == bid {
          b.resolved = resolved
          b.resolved_by = if resolved { "lin@example.com" } else { "" }
          if resolved {
            b.unread = false
          }
          f.changed()
          return Some(Ok({ "bookmark": fx_bookmark_item_json(b) }))
        }
      }
      Some(Err({ "code": "not_found", "message": "书签不存在" }))
    }
    "bookmark.read" => {
      let bid = text(p, "bookmarkId")
      for b in st.items {
        if b.id == bid {
          b.unread = false
          f.changed()
          return Some(Ok({ "ok": true }))
        }
      }
      Some(Ok({ "ok": true }))
    }
    "bookmark.delete" => {
      let bid = text(p, "bookmarkId")
      for i, b in st.items {
        if b.id == bid {
          st.items.remove(i) |> ignore
          f.changed()
          return Some(Ok({ "ok": true }))
        }
      }
      Some(Ok({ "ok": true }))
    }
    _ => None
  }
}

///|
/// Demo teammates for bookmark fixture creation popover.
pub fn fixture_bookmark_people() -> Array[@sfbase.BookmarkPerson] {
  [
    { email: "zixun@huiliu.net", name: "徐梓勋" },
    { email: "zijian@still.fail", name: "子健" },
    { email: "wangmin@huiliu.net", name: "王敏" },
    { email: "ana@example.com", name: "Ana" },
  ]
}
