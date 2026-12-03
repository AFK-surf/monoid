// A chat's composer's history: ↑ from its field's first line (the draft empty or not) puts what the viewer said in
// the chat before in its place, ↓ from its last line what they said after, then the draft again (`composer.recall.*`
// of the keymap; the core's `chat.said.mine` says what they said). What is shown is changed as any words are, each
// message's change kept apart (`edits`, with the draft on the device: `composer.recall`) and sent as shown with the
// draft's files and quotes; the draft itself (its words, its caret, its edits to undo) is kept whole as it is left and
// comes back as it was (Esc, ↓ past the newest, or sent). Nothing of it moves or animates: the words and the box's
// height are there at once.

///|
/// What the composer's foot says of its history (composer_recall_foot_node): nothing to say, the earliest reached, older
/// messages being read, or older ones not on the device while its station is not reached.
#derive(Eq)
priv enum RecallNote {
  Quiet
  Earliest
  Reading
  Offline
}

///|
/// A message of the history: its key (`s:<seq>`, `o:<outbox id>`), its seq (-1: in the outbox), its words as written
/// and when, in words.
priv struct RecallItem {
  key : String
  seq : Int
  text : String
  when : String
}

///|
/// What the composer's foot shows of its history, followed: whether one of its messages shows, when it was said, whether
/// it is changed, whether the draft holds words to go back to, what it says besides, and since when it waits.
#derive(Eq)
priv struct RecallShown {
  on : Bool
  when : String
  edited : Bool
  held : Bool
  note : RecallNote
  since : Double
}

///|
/// A draft's history as its composer has it: what the viewer said, oldest first, as far as read this round (from the
/// draft left till it is back), the one shown (-1: the draft), the changes made to them by key, the draft as it was
/// left, the chat's latest entry as the round began (`ceiling`), whether the first is reached, a read under way and the
/// step it is for (`want`, at `gen`: any other act since makes its answer only kept), and what its foot shows.
priv struct Recall {
  mut items : Array[RecallItem]
  mut at : Int
  mut read : Bool
  edits : Map[String, String]
  mut edits_read : Bool
  mut edits_asking : Bool
  mut kept : @ui.FieldKept?
  mut kept_words : String
  mut ceiling : Int
  mut older_than : Int
  mut round : Int
  /// the draft whose field shows it, while one does (recall_let_go_others)
  mut writing : Writing?
  mut first : Bool
  mut asking : Bool
  mut gen : Int
  mut want : Int
  shown : @signals.Signal[RecallShown]
}

///|
// kept across runs: emptied by composer_recall_reset (composing_node_reset)
let recalls : Map[String, Recall] = Map([])

///|
/// The words a draft is being sent with in place of its own (a message of its history: composer_recall_submit), by its
/// key, read once by what takes it to send (sent_into_chat).
// kept across runs: emptied by composer_recall_reset (composing_node_reset)
let recall_sending : Map[String, String] = Map([])

///|
fn composer_recall_reset() -> Unit {
  recalls.clear()
  recall_sending.clear()
}

///|
fn recall_quiet() -> RecallShown {
  { on: false, when: "", edited: false, held: false, note: Quiet, since: 0.0 }
}

///|
fn recall_of(draft : String) -> Recall {
  match recalls.get(draft) {
    Some(r) => r
    None => {
      let r : Recall = {
        items: [],
        at: -1,
        read: false,
        edits: Map([]),
        edits_read: false,
        edits_asking: false,
        kept: None,
        kept_words: "",
        ceiling: -1,
        older_than: -1,
        round: 0,
        writing: None,
        first: false,
        asking: false,
        gen: 0,
        want: 0,
        shown: @signals.signal(recall_quiet(), same=fn(a, b) { a == b }),
      }
      recalls[draft] = r
      r
    }
  }
}

///|
/// Whether draft `draft`'s field shows a message of its history (not its own words).
fn recall_on(draft : String) -> Bool {
  match recalls.get(draft) {
    Some(r) => r.at >= 0
    None => false
  }
}

///|
/// What the foot of draft `draft`'s composer shows of its history, followed.
fn recall_shown(draft : String) -> RecallShown {
  recall_of(draft).shown.get()
}

///|
/// The words draft `w` goes with as it is sent: those of the message of its history it is sent from where one is
/// (recall_sending), else its own.
fn recall_written(w : Writing) -> String {
  match recall_sending.get(w.key) {
    Some(t) => t
    None => @signals.untracked(fn() { w.text.get() })
  }
}

///|
/// Its foot told what is so now, `note` with it (`since`: when a wait began).
fn recall_tell(r : Recall, note? : RecallNote = Quiet, since? : Double = 0.0) -> Unit {
  let shown = if r.at >= 0 {
    let item = r.items[r.at]
    {
      on: true,
      when: item.when,
      edited: r.edits.contains(item.key),
      held: r.kept_words.trim(chars=" \n\t").to_owned() != "",
      note,
      since,
    }
  } else {
    { ..recall_quiet(), note, since }
  }
  r.shown.set(shown)
}

///|
/// What is changed of the history told to the core, kept with the draft (`composer.recall`).
fn recall_keep(src : Source, w : Writing, r : Recall) -> Unit {
  let edits : Map[String, Json] = Map([])
  for k, v in r.edits {
    edits[k] = Json::string(v)
  }
  (src.call)("composer.recall", { "key": Json::string(w.key), "edits": Json::object(edits) }, @sfbase.answer_unread)
}

///|
/// Whether a key in draft `w`'s field may step through its history now, as nothing that comes before it takes the key:
/// what the input method composes, the `@` or `/` menu open on it, anything presented over it, more than a caret picked.
fn recall_may(w : Writing) -> Bool {
  guard w.field.focused() && !w.field.composing() && !@sf.presenting() else { return false }
  let (anchor, caret) = w.field.selection()
  guard anchor == caret else { return false }
  match @sfbase.refs_at(w.key) {
    Some((start, _)) if !@sfbase.refs_closed(w.key, start) => return false
    _ => ()
  }
  match @sfbase.skills_at(w.key) {
    Some((start, _)) if !@sfbase.skills_closed(w.key, start) => return false
    _ => ()
  }
  true
}

///|
/// Message `i` of the history put in draft `w`'s field (`dir` -1: come to from a newer one, the caret at the end of its
/// first line; 1: from an older one or the draft, at its end): as changed where it was, its one edit to undo back to its
/// words as said; the draft kept whole as it is left.
fn recall_put(w : Writing, r : Recall, i : Int, dir : Int) -> Unit {
  let item = r.items[i]
  if r.at < 0 {
    r.writing = Some(w)
    r.kept = Some(w.field.kept())
    r.kept_words = @signals.untracked(fn() { w.text.get() })
    @sfbase.writing_recalled.insert(w.key)
  }
  let words = r.edits.get(item.key).unwrap_or(item.text)
  let (caret, up) = if dir < 0 { w.field.first_line_end(words) } else { (words.length(), false) }
  let undos = if words != item.text { [(item.text, item.text.length(), item.text.length())] } else { [] }
  @signals.start_batch()
  @sfbase.refs_put(w.key, w.field, words, caret~)
  @sfbase.skills_put(w.key)
  w.field.put(words, caret, upstream=up, undos~)
  r.at = i
  @signals.end_batch()
}

///|
/// Draft `w`'s own words back in its field, as they were left (its caret, its edits to undo and redo); written anew
/// elsewhere meanwhile (another device), those words, the caret at their end. The round over: its messages read again
/// next time, from the chat's latest then; what was changed of them kept.
fn recall_back(w : Writing, r : Recall) -> Unit {
  guard r.at >= 0 else { return }
  let now = @signals.untracked(fn() { w.text.get() })
  @signals.start_batch()
  match r.kept {
    Some(k) if k.text == now => {
      @sfbase.refs_put(w.key, w.field, k.text, caret=k.caret)
      w.field.put_kept(k)
    }
    _ => {
      @sfbase.refs_put(w.key, w.field, now)
      w.field.put(now, now.length())
    }
  }
  @sfbase.skills_put(w.key)
  @sfbase.writing_recalled.remove(w.key)
  r.at = -1
  r.kept = None
  r.writing = None
  r.items = []
  r.read = false
  r.first = false
  r.ceiling = -1
  r.older_than = -1
  r.round += 1
  r.gen += 1
  r.want = 0
  @signals.end_batch()
}

///|
/// The answer to what was asked of the history (`chat.said.mine`) taken in: older messages before those read, a run of
/// the same words where they meet one.
fn recall_took(r : Recall, v : Json?) -> Unit {
  let came = items(v, "items").map(fn(m) {
    let o = Some(m)
    { key: text(o, "key"), seq: if field(o, "seq") is Some(Number(_, ..)) { number(o, "seq").to_int() } else { -1 }, text: text(o, "text"), when: text(o, "when") }
  })
  let had = Set::from_array(r.items.map(fn(x) { x.key }))
  let fresh = came.filter(fn(x) { !had.contains(x.key) })
  // (the newest older one the same words as the oldest read: one)
  match (fresh.last(), r.items.get(0)) {
    (Some(last), Some(head)) if last.text == head.text => fresh.pop() |> ignore
    _ => ()
  }
  for x in came {
    if x.seq >= 0 && (r.older_than < 0 || x.seq < r.older_than) {
      r.older_than = x.seq
    }
  }
  r.items = fresh + r.items
  if r.at >= 0 {
    r.at += fresh.length()
  }
  r.first = flag(v, "first")
  r.ceiling = number(v, "ceiling").to_int()
  r.read = true
}

///|
/// ↑ in draft `w`'s field (chat `station`, thread `thread()`): the message said before the one shown (the draft: the
/// latest), read first where it is not; the earliest shown, said so. True where it took the key.
fn recall_older(src : Source, station : String, thread : () -> Double?, w : Writing, at : Double) -> Bool {
  guard recall_may(w) && w.field.caret_lines().0 else { return false }
  guard thread() is Some(th) else { return false }
  let r = recall_of(w.key)
  r.gen += 1
  r.want = -1
  recall_go_older(src, station, th, w, r, at)
  true
}

///|
/// recall_older's step, again as what it waited for comes.
fn recall_go_older(src : Source, station : String, th : Double, w : Writing, r : Recall, at : Double) -> Unit {
  if !r.edits_read && !r.edits_asking {
    r.edits_asking = true
    (src.call)("composer.recall", { "key": Json::string(w.key) }, fn(res) {
      r.edits_asking = false
      r.edits_read = true
      match res {
        Ok(v) =>
          match field(Some(v), "edits") {
            Some(Object(o)) =>
              for k, x in o {
                match x {
                  String(s) if !r.edits.contains(k) => r.edits[k] = s
                  _ => ()
                }
              }
            _ => ()
          }
        Err(_) => ()
      }
      if r.want == -1 && r.read {
        recall_go_older(src, station, th, w, r, at)
      }
    })
  }
  let target = if r.at < 0 { r.items.length() - 1 } else { r.at - 1 }
  if r.read && target >= 0 {
    // (what was changed of the history read first: the message shown as changed from the start)
    if r.edits_read {
      r.want = 0
      recall_put(w, r, target, -1)
      recall_tell(r)
    }
    return
  }
  if r.read && r.first {
    r.want = 0
    // (at the draft with nothing said before: nothing; at the earliest: said so, where it stays)
    recall_tell(r, note=if r.at >= 0 { Earliest } else { Quiet })
    return
  }
  guard !r.asking else { return }
  // (more to read: what is older than the oldest read, up to the chat as the round began)
  r.asking = true
  let gen = r.gen
  let round = r.round
  let params : Map[String, Json] = { "station": Json::string(station), "thread": Json::number(th) }
  // (older than the oldest it gave, one of a run left out too; it gave only what waits in the outbox: all the chat
  // held as the round began)
  if r.read {
    let before = if r.older_than >= 0 { r.older_than } else { r.ceiling + 1 }
    params["before"] = Json::number(before.to_double())
  }
  if r.ceiling >= 0 {
    params["ceiling"] = Json::number(r.ceiling.to_double())
  }
  recall_tell(r, note=Reading, since=at)
  (src.call)("chat.said.mine", Json::object(params), fn(res) {
    r.asking = false
    // (of a round over: nothing of it)
    guard r.round == round else { return }
    match res {
      Ok(v) => {
        let before = r.items.length()
        recall_took(r, Some(v))
        let none_came = r.items.length() == before
        if flag(Some(v), "waiting") && none_came {
          if r.gen == gen {
            r.want = 0
            recall_tell(r, note=Offline)
          }
          return
        }
        // (an answer to a step given up (typed, turned, left meanwhile): kept, the field as it is)
        if r.gen == gen && r.want == -1 {
          recall_go_older(src, station, th, w, r, at)
        } else {
          recall_tell(r)
        }
      }
      Err(_) =>
        if r.gen == gen {
          r.want = 0
          recall_tell(r, note=Offline)
        }
    }
  })
}

///|
/// ↓ in draft `w`'s field showing a message of its history, its caret on its last line: the message said after it, or
/// past the newest the draft. True where it took the key.
fn recall_newer(w : Writing) -> Bool {
  let r = recall_of(w.key)
  guard r.at >= 0 && recall_may(w) && w.field.caret_lines().1 else { return false }
  r.gen += 1
  r.want = 0
  if r.at + 1 < r.items.length() {
    recall_put(w, r, r.at + 1, 1)
    recall_tell(r)
  } else {
    recall_back(w, r)
    recall_tell(r)
  }
  true
}

///|
/// Esc in draft `w`'s field showing a message of its history: the draft back as it was left (what is changed of the
/// message kept). True where it took the key.
fn recall_escape(w : Writing) -> Bool {
  let r = recall_of(w.key)
  guard r.at >= 0 && w.field.focused() && !w.field.composing() else { return false }
  match @sfbase.refs_at(w.key) {
    Some((start, _)) if !@sfbase.refs_closed(w.key, start) => return false
    _ => ()
  }
  match @sfbase.skills_at(w.key) {
    Some((start, _)) if !@sfbase.skills_closed(w.key, start) => return false
    _ => ()
  }
  recall_back(w, r)
  recall_tell(r)
  true
}

///|
/// The person's edit of draft `w`'s field leaving `now` in it, while it shows a message of its history: kept as that
/// message's change (none where it is its words again, or nothing), never as the draft's words. True where it was so.
fn recall_edited(src : Source, w : Writing, now : String) -> Bool {
  let r = recall_of(w.key)
  guard r.at >= 0 else { return false }
  r.gen += 1
  r.want = 0
  let item = r.items[r.at]
  let had = r.edits.get(item.key)
  if now == item.text || now.trim(chars=" \n\t").to_owned() == "" {
    r.edits.remove(item.key)
  } else {
    r.edits[item.key] = now
  }
  if had != r.edits.get(item.key) {
    recall_keep(src, w, r)
  }
  recall_tell(r)
  true
}

///|
/// Draft `w` sent from the message of its history it shows (composer_submit's, once it goes): the draft back in its
/// field as it was left; what is changed of the history let go of once what is sent is in the chat or its outbox
/// (recall_committed).
fn recall_sent(w : Writing) -> Unit {
  let r = recall_of(w.key)
  recall_back(w, r)
  recall_tell(r)
}

///|
/// What was sent from draft `w`'s history taken into its chat or its outbox: what was changed of the history this
/// round let go of, here and with the draft.
fn recall_committed(src : Source, w : Writing) -> Unit {
  let r = recall_of(w.key)
  if r.edits.is_empty() {
    return
  }
  r.edits.clear()
  recall_keep(src, w, r)
  recall_tell(r)
}

///|
/// A field's history let go of as it is (its node let go: another page, another chat): the draft's own words back in
/// it, as a draft comes back always showing them.
fn recall_let_go(w : Writing) -> Unit {
  match recalls.get(w.key) {
    Some(r) if r.at >= 0 => {
      recall_back(w, r)
      recall_tell(r)
    }
    Some(r) => {
      r.gen += 1
      r.want = 0
    }
    None => ()
  }
}

///|
/// Every draft but `draft` whose field shows a message of its history let go as recall_let_go does (a chat's page come
/// to show: one left showing its history elsewhere comes back to its own words).
fn recall_let_go_others(draft : String) -> Unit {
  let others : Array[Writing] = []
  for k, r in recalls {
    match r.writing {
      Some(w) if k != draft && r.at >= 0 => others.push(w)
      _ => ()
    }
  }
  for w in others {
    recall_let_go(w)
  }
}

///|
/// What the foot of draft `w`'s composer says of its history in `parent` (its row before send): while a message of it
/// shows, when it was said, whether it is changed, Esc's way back where the draft holds words; or the earliest
/// reached, older ones read (once that takes `@sf.later_ms`), or to be read once the station is reached; nothing at all
/// while the draft shows. Said to a screen reader as it changes.
fn composer_recall_foot_node(parent : @view.View, w : Writing) -> Unit {
  let shown = fn() { recall_shown(w.key) }
  let waited = @sf.waited_past_node(parent, fn() { shown().since }, @sf.later_ms, going=fn() { shown().note == Reading })
  let said = fn() {
    let s = shown()
    match s.note {
      Earliest => @sf.t("web-main.composer.recall.first")
      Reading if waited() => @sf.t("web-main.composer.recall.reading")
      Offline => @sf.t("web-main.composer.recall.offline")
      _ =>
        if s.on {
          // (when it was said, where the core says it)
          let parts = [
            if s.when == "" {
              @sf.t("web-main.composer.recall.title")
            } else {
              @sf.t("web-main.composer.recall.at", args=[("time", s.when)])
            },
          ]
          if s.edited {
            parts.push(@sf.t("web-main.composer.recall.edited"))
          }
          if s.held {
            parts.push(@sf.t("web-main.composer.recall.back"))
          }
          parts.join(" · ")
        } else {
          ""
        }
    }
  }
  parent.show(at_once=true, fn() { said() != "" }, fn(n) {
    n
    .shrink(Is(1.0))
    .min_width(Is(Some(0.0)))
    .says(By(fn() { Some(@view.said(Status, label=said())) }))
    |> ignore
    @sf.words_node(n, said, fn() { cc_words }).cuts(Is(true)).allow_ellipsis(Is(true)) |> ignore
  })
  |> ignore
}
